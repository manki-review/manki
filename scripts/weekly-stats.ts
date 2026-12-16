import { z } from 'zod';

import { callTokenService, NOTHING_FOR_RUN } from '../src/auth';
import { FIX_RATE_FORMAT } from '../src/fix-rate';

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
const entries = z.object({ active: count, retired: count });
const actions = ['written', 'merged', 'moved', 'retired', 'removed', 'used', 'expired', 'capped', 'purged'] as const;
const weekly = z.object({
  rows: z.array(record),
  stats: z.object({
    since: z.iso.datetime(),
    entries: z.object({ decision: entries, fact: entries }),
    fix_rate_rows: count,
    activity: z.record(z.string(), z.object({ decision: count.optional(), fact: count.optional() })),
  }),
});

function memoryTable({ stats, rows }: z.infer<typeof weekly>, historical: number): string {
  return [
    '## Review memory',
    '',
    `Fix-rate records in this report include ${rows.length} from the store and ${historical} from history. The store holds ${stats.fix_rate_rows} across all PRs.`,
    '',
    `Active and retired entries are current. Activity runs from ${stats.since.slice(0, 10)} through today (UTC).`,
    '',
    `| kind | active | retired now | ${actions.join(' | ')} |`,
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
    const row = JSON.parse(line);
    if (row.format === FIX_RATE_FORMAT && selected.has(row.pr)) byPr.set(row.pr, line);
  }

  try {
    const reply = await callTokenService('weekly-stats', { owner: 'manki-review', repo: 'manki', target, prs }, NOTHING_FOR_RUN, true);
    if (!reply) throw new Error('missing OIDC token (requires id-token: write)');
    if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
    const parsed = weekly.safeParse(reply.data);
    if (!parsed.success) throw new Error(`invalid reply at ${parsed.error.issues[0].path.join('.') || 'root'}`);
    const report = parsed.data;
    if (report.rows.length > report.stats.fix_rate_rows) throw new Error('inconsistent fix-rate row count');
    for (const row of report.rows) {
      if (!selected.delete(row.pr)) throw new Error(`unexpected or duplicate row for PR #${row.pr}`);
      byPr.set(row.pr, JSON.stringify(row));
    }
    return { lines: [...byPr.values()], memory: memoryTable(report, byPr.size - report.rows.length) };
  } catch (error) {
    throw new Error(`Could not read the weekly statistics store for ${target}: ${error instanceof Error ? error.message : error}`);
  }
}
