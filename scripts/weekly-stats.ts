import { z } from 'zod';

import { callTokenService, NOTHING_FOR_RUN } from '../src/auth';
import { FIX_RATE_FORMAT } from '../src/fix-rate';
import { summarizeCalls } from '../src/providers';
import type { RoundUsage } from '../src/types';
import type { PrRecords } from './review-stats';

const count = z.int().nonnegative();
const outcomes = z.looseObject({
  posted: count, fixed: count, changed: count, deferred: count, dismissed: count, unanswered: count, unknown: count,
});
const record = z.looseObject({
  pr: z.int().positive(),
  format: z.literal(FIX_RATE_FORMAT),
  counts: z.array(outcomes.extend({ severity: z.string(), specialist: z.string() })),
  calibration: z.array(outcomes.extend({ checkStatus: z.string() })),
});
const olderRecord = z.looseObject({ pr: z.int().positive(), format: z.int().positive().lt(FIX_RATE_FORMAT) });
const entries = z.object({ active: count, retired: count });
const actions = ['written', 'merged', 'moved', 'retired', 'removed', 'used', 'expired', 'capped', 'purged'] as const;
const weekly = z.object({
  rows: z.array(z.union([record, olderRecord])),
  stats: z.object({
    since: z.iso.datetime(),
    entries: z.object({ decision: entries, fact: entries }),
    fix_rate_rows: count,
    activity: z.record(z.string(), z.object({ decision: count.optional(), fact: count.optional() })),
  }),
});

function memoryTable(stats: z.infer<typeof weekly>['stats'], stored: number, historical: number): string {
  return [
    '## Review memory',
    '',
    `Fix-rate records in this report include ${stored} from the store and ${historical} from history. The store holds ${stats.fix_rate_rows} across all PRs.`,
    '',
    `Active and retired entries are current. Activity runs from ${stats.since.slice(0, 10)} through today (UTC).`,
    '',
    `| kind | active | retired now | ${actions.map(action => action === 'used' ? 'store hits' : action).join(' | ')} |`,
    `| --- |${' ---: |'.repeat(actions.length + 2)}`,
    ...(['decision', 'fact'] as const).map(kind => {
      const { active, retired } = stats.entries[kind];
      const counts = actions.map(action => stats.activity[action]?.[kind] ?? 0);
      return `| ${kind} | ${active} | ${retired} | ${counts.join(' | ')} |`;
    }),
    '',
  ].join('\n');
}

/** Only the weekly workflow may make this read. A missing or unusable reply must stop publication. */
export async function weeklyStats(target: string, prs: number[], history: string[]): Promise<{ lines: string[]; memory: string }> {
  const selected = new Set(prs);
  const byPr = new Map<number, string>();
  for (const line of history) {
    if (!line.trim()) continue;
    let row: { format?: unknown; pr?: number } | null;
    try {
      row = JSON.parse(line);
    } catch {
      console.error(`Skipping a line that is not JSON: ${line.slice(0, 80)}`);
      continue;
    }
    if (row?.format === FIX_RATE_FORMAT && row.pr !== undefined && selected.has(row.pr)) byPr.set(row.pr, line);
  }

  try {
    const reply = await callTokenService('weekly-stats', { owner: 'manki-review', repo: 'manki', target, prs }, NOTHING_FOR_RUN, true);
    if (!reply) throw new Error('missing OIDC token (requires id-token: write)');
    if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
    const parsed = weekly.safeParse(reply.data);
    if (!parsed.success) throw new Error(`invalid reply at ${parsed.error.issues[0].path.join('.') || 'root'}`);
    const report = parsed.data;
    if (report.rows.length > report.stats.fix_rate_rows) throw new Error('inconsistent fix-rate row count');
    let stored = 0;
    for (const row of report.rows) {
      if (!selected.delete(row.pr)) throw new Error(`unexpected or duplicate row for PR #${row.pr}`);
      if (row.format !== FIX_RATE_FORMAT) continue;
      byPr.set(row.pr, JSON.stringify(row));
      stored++;
    }
    return { lines: [...byPr.values()], memory: memoryTable(report.stats, stored, byPr.size - stored) };
  } catch (error) {
    throw new Error(`Could not read the weekly statistics store for ${target}: ${error instanceof Error ? error.message : error}`);
  }
}

// Read the stored fields independently of the installed Action's version. A suppression count and its list
// describe the same hides. A candidate, match or citation never proves that a finding was hidden or a fact sent.
const roundMemory = z.object({
  suppressionsApplied: count.optional().catch(undefined),
  suppressed: z.array(z.object({ suppressionId: z.string() })).optional().catch(undefined),
  facts: z.object({
    sent: z.array(z.int().positive()).optional().catch(undefined),
    calls: count.optional().catch(undefined),
  }).optional().catch(undefined),
});
const attempts = z.object({ calls: count });
const usageSummary = attempts.extend({
  failedCalls: count, unpricedCalls: count, estimatedCostUsd: z.number().nonnegative(),
}).refine(u => u.failedCalls + u.unpricedCalls <= u.calls);

function totals() {
  return { records: 0, calls: 0, failedCalls: 0, unpricedCalls: 0, estimatedCostUsd: 0, attemptsOnly: 0 };
}

type Totals = ReturnType<typeof totals>;

/** Count one record even if several stages contributed. Keep a bare attempt count apart from successful unpriced calls. */
function addRecord(total: Totals, summaries: unknown[]): void {
  let recorded = false;
  for (const value of summaries) {
    const summary = usageSummary.safeParse(value);
    if (summary.success) {
      const { calls, failedCalls, unpricedCalls, estimatedCostUsd } = summary.data;
      total.calls += calls;
      total.failedCalls += failedCalls;
      total.unpricedCalls += unpricedCalls;
      total.estimatedCostUsd += estimatedCostUsd;
    } else {
      const partial = attempts.safeParse(value);
      if (!partial.success) continue;
      total.calls += partial.data.calls;
      total.attemptsOnly += partial.data.calls;
    }
    recorded = true;
  }
  if (recorded) total.records++;
}

/** The full call list and the per-stage summaries cover the same attempts. Compact records may keep only the latter. */
function roundUsage(usage: RoundUsage | undefined, rankingCalls?: number): unknown[] {
  const memoryStage = (stage: string) => stage === 'memory' || stage?.startsWith('memory_');
  const calls = usage?.llmCalls?.filter(call => memoryStage(call.stage)) ?? [];
  if (calls.length) return [summarizeCalls(calls.map(call => ({ ...call, costUsd: call.costUsd ?? null })))];
  const stages = Object.entries(usage?.perStage ?? {}).filter(([stage]) => memoryStage(stage));
  if (stages.length) return stages.map(([, summary]) => summary);
  if (rankingCalls !== undefined) return [{ calls: rankingCalls }];
  if (usage?.llmCalls || usage?.perStage || usage?.calls === 0) return [{ calls: 0 }];
  return [];
}

/** The same sample as the fix-rate tables, after weeklyStats has chosen one record per PR. */
export function memoryUsage(prs: PrRecords[], lines: string[]): string {
  const rounds = totals();
  const merges = totals();
  let hidden = 0;
  let facts = 0;
  let sendLists = 0;
  let completed = 0;
  let undecoded = 0;
  for (const pr of prs) {
    undecoded += pr.undecodedRounds;
    for (const round of pr.rounds) {
      completed++;
      const memory = roundMemory.safeParse(round.memory).data;
      hidden += memory?.suppressionsApplied ?? memory?.suppressed?.length ?? 0;
      if (memory?.facts?.sent) {
        facts += memory.facts.sent.length;
        sendLists++;
      }
      addRecord(rounds, roundUsage(round.usage, memory?.facts?.calls));
    }
  }
  for (const line of lines) addRecord(merges, [JSON.parse(line).memory?.usage]);

  const row = (label: string, total: Totals, expected?: number) => {
    const coverage = expected === undefined ? '-' : `${total.records}/${expected}`;
    if (!total.records) return `| ${label} | ${coverage} | - | - | - | - | - |`;
    const { calls, failedCalls, unpricedCalls, attemptsOnly, estimatedCostUsd } = total;
    const usd = calls && calls === failedCalls + unpricedCalls + attemptsOnly ? '-' : estimatedCostUsd.toFixed(4);
    return `| ${label} | ${coverage} | ${calls} | ${failedCalls} | ${unpricedCalls} | ${attemptsOnly} | ${usd} |`;
  };
  return [
    '### Memory use in the merged PR sample',
    '',
    'The sample can span more or less than a week. Shadow selections contribute ranking calls but no hides or sends. Incomplete rounds are excluded.',
    '',
    '| Recorded findings hidden by memory | Facts sent | Completed rounds with a send list | Undecoded round records |',
    '| ---: | ---: | ---: | ---: |',
    `| ${hidden} | ${sendLists ? facts : '-'} | ${sendLists}/${completed} | ${undecoded} |`,
    '',
    '| Memory model calls | Records with counts | Calls | Failed | Unpriced | Attempts only | Estimated USD |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    row('Completed rounds', rounds, completed),
    row('Merges', merges, prs.length),
    row('Total recorded', {
      records: rounds.records + merges.records,
      calls: rounds.calls + merges.calls,
      failedCalls: rounds.failedCalls + merges.failedCalls,
      unpricedCalls: rounds.unpricedCalls + merges.unpricedCalls,
      attemptsOnly: rounds.attemptsOnly + merges.attemptsOnly,
      estimatedCostUsd: rounds.estimatedCostUsd + merges.estimatedCostUsd,
    }),
    '',
    'Estimates cover priced calls only. Unpriced calls succeeded without a price. “Attempts only” counts calls without outcome and cost details. A dash means the figure is unavailable.',
    '',
    'The merge count covers every merged PR in the sample. A merge without a completed review round records no usage, so its costs are unknown.',
    '',
  ].join('\n');
}
