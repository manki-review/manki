/** Offline review memory report. See docs/ram-report.md for the inputs and denominators. */
import { createReadStream } from 'fs';
import { createInterface } from 'readline';
import { parseArgs } from 'util';
import { z } from 'zod';

import { parseModelSpec } from '../src/providers/model-registry';

const GIB = 1024 ** 3;
const ROLES = ['main', 'cli', 'mcp', 'search', 'symbols', 'hook', 'git', 'analyzer', 'other'] as const;
const ANALYSIS_MODES = ['worker', 'inline', 'fallback'] as const;
const SCHEDULE_MODES = ['shadow', 'guarded'] as const;
const sourceId = z.int().positive();

// Counts the optional parts the current parse replaced with null, which reads as a missing measurement.
let malformedParts = 0;
const part = <T extends z.ZodType>(schema: T) => schema.nullish().catch(() => {
  malformedParts++;
  return null;
});
const reading = part(z.number().nonnegative());

// Read just the fields used here. History can span releases and record capacity cuts.
const memory = z.object({
  samples: reading, missedSamples: reading, rssByteSeconds: reading, sampledMs: reading, maxGapMs: reading,
  profile: part(z.object({
    analysis: part(z.object({
      mode: part(z.enum(ANALYSIS_MODES)), durationMs: reading, leadMs: reading, waitMs: reading, parentBytes: reading, workerPeakBytes: reading,
    })),
    toolSessions: part(z.object({ shared: reading, fallback: reading, registrationMs: reading })),
    searches: part(z.array(z.object({ queueMs: reading, elapsedMs: reading, workerPeakBytes: reading })).max(128)),
    checkSchedule: part(z.object({
      mode: z.enum(SCHEDULE_MODES), questions: reading, eligible: reading, started: reading, answered: reading,
      failed: reading, cancelled: reading, peak: reading,
      checks: part(z.array(z.object({ eligibleMs: reading, startMs: reading, guardedMs: reading, claimsFirstMs: reading })).max(128)),
    })),
    samplingMs: reading, roleByteSeconds: part(z.partialRecord(z.enum(ROLES), reading)),
    largest: part(z.object({ bytes: reading })),
    proportional: part(z.object({ bytes: reading, missing: reading, atMs: reading })),
  })),
  peak: part(z.object({
    atMs: reading, treeBytes: reading, cliProcesses: reading, heapBytes: reading, externalBytes: reading,
    roles: part(z.partialRecord(z.enum(ROLES), z.object({ bytes: reading }))),
    largest: part(z.object({ bytes: reading, role: z.enum(ROLES) })),
  })),
  cgroup: part(z.object({
    scope: z.enum(['root', 'nested', 'none']), limitBytes: reading, startBytes: reading,
    peakSampledBytes: reading, peakBytes: reading, peakAtStartBytes: reading,
    isolated: part(z.boolean()), anonBytes: reading, fileBytes: reading,
    events: part(z.object({ oomKill: reading })),
  })),
});
const call = z.object({
  startMs: reading, elapsedMs: reading, failed: z.boolean().optional(),
  toolSteps: part(z.array(z.object({ tool: z.string(), durationMs: reading }))),
});
const check = z.object({ status: z.string(), reused: z.boolean().optional() });
const round = z.object({
  meta: z.object({
    mankiCommit: z.string().regex(/^[a-f0-9]{40}$/).catch('').optional(),
    mankiVersion: z.string().regex(/^\d+(?:\.\d+){0,2}(?:[-+][\w.-]+)?$/).catch('').optional(),
    round: reading, incomplete: z.boolean().optional(), outcome: z.string().optional(),
    omitted: z.array(z.string()).optional(), compacted: z.array(z.string()).optional(),
    runSummary: part(memory.extend({ peakCliProcesses: reading, runId: reading, runAttempt: reading })),
  }),
  planner: part(z.object({ source: z.string() })),
  models: part(z.object({
    planner: z.string().optional(), judge: z.string(), refuterPair: z.string().optional(), dedup: z.string().optional(),
    fallbacks: z.array(z.object({ fallbackModel: z.string() })).optional(),
  })),
  routing: part(z.object({ reviewers: z.array(z.object({ provider: z.string() })) })),
  runner: part(z.object({
    memoryBytes: reading, memoryLimitBytes: reading, peakMemoryBytes: reading, peakCliProcesses: reading, memory: part(memory),
  })),
  usage: part(z.object({ wallClockMs: reading, llmCalls: part(z.array(call)) })),
  diff: part(z.object({ lines: reading })),
  slicing: part(z.object({ files: z.array(z.number()) })),
  comparisons: part(z.array(check.extend({ kind: z.string() }))),
  prClaims: part(z.object({ claims: part(z.array(check)) })),
  fixes: part(z.object({ fixes: part(z.array(check)) })),
  sweeps: part(z.array(check)),
  secondReads: part(z.object({ reads: z.array(check), reused: z.boolean().optional() })),
});

const workflow = z.strictObject({
  sourceId: sourceId.nullable(),
  conclusion: z.enum(['success', 'failure', 'timed_out', 'cancelled', 'unknown']),
  oomKilled: z.boolean().optional(),
  toolFailures: z.int().nonnegative().optional(),
  truncatedResults: z.int().nonnegative().optional(),
});
type Workflow = z.infer<typeof workflow>;
type Lines = AsyncIterable<string> | Iterable<string>;

async function inventory(lines: Lines) {
  const runs = new Map<number, Workflow>();
  const counts = { runs: 0, noRecord: 0, cancelled: 0, timedOut: 0, failed: 0, confirmedMemoryKills: 0, unknownExits: 0 };
  let line = 0;
  for await (const text of lines) {
    line++;
    if (!text.trim()) continue;
    const run = workflow.safeParse(json(text));
    if (!run.success) throw new Error(`Invalid workflow inventory on line ${line}`);
    const { sourceId, conclusion, oomKilled } = run.data;
    if (sourceId === null) counts.noRecord++;
    else {
      if (runs.has(sourceId)) throw new Error(`Duplicate inventory sourceId on line ${line}`);
      runs.set(sourceId, run.data);
    }
    counts.runs++;
    if (conclusion === 'cancelled') counts.cancelled++;
    if (conclusion === 'timed_out') counts.timedOut++;
    if (conclusion === 'failure') counts.failed++;
    if (oomKilled) counts.confirmedMemoryKills++;
    else if (conclusion === 'failure' || conclusion === 'unknown') counts.unknownExits++;
  }
  return { runs, counts };
}

function provider(model: string) {
  try {
    return parseModelSpec(model).provider;
  } catch {
    return 'unknown';
  }
}

/** Returns the providers the round's stages were set up with, or null when the record does not name them all. */
function configuredProviders({ planner, models, routing }: z.infer<typeof round>) {
  if (!planner || !models || !routing?.reviewers.length) return null;
  // The record names the planner's model even when no planner was called.
  const plannerRan = planner.source === 'planner' || planner.source === 'heuristic_fallback';
  const specs = [
    plannerRan ? models.planner : undefined, models.judge, models.refuterPair, models.dedup,
    ...(models.fallbacks ?? []).map(f => f.fallbackModel),
  ].flatMap(spec => spec ?? []);
  return [...new Set([...routing.reviewers.map(r => r.provider), ...specs.map(provider)])].sort().join('+');
}

function observe(record: z.infer<typeof round>, run?: Workflow) {
  const { meta, runner, usage, comparisons } = record;
  const mem = runner?.memory ?? meta.runSummary;
  const peakClis = runner?.peakCliProcesses ?? meta.runSummary?.peakCliProcesses;
  const profile = mem?.profile;
  const schedule = profile?.checkSchedule;
  const checks = schedule?.checks;
  const complete = checks && checks.length === schedule?.eligible ? checks : undefined;
  const peak = mem?.peak;
  const group = mem?.cgroup;
  const calls = usage?.llmCalls;
  const steps = calls?.flatMap(c => c.toolSteps ?? []);
  const lines = record.diff?.lines;
  const build = meta.mankiCommit || meta.mankiVersion || null;
  const workload = {
    limitBytes: runner?.memoryLimitBytes ?? group?.limitBytes ?? runner?.memoryBytes ?? null,
    providers: configuredProviders(record),
    peakClis: peakClis ?? null,
    firstRound: meta.round == null ? null : meta.round === 1,
    diffSize: lines == null ? null : lines < 300 ? 'small' : lines <= 800 ? 'medium' : 'large',
    // The writer cuts only a part the record has, and it has `slicing` only when the diff was read in slices.
    sliced: meta.omitted?.includes('slicing') || (record.slicing === null ? null : !!record.slicing),
  };
  const incomplete = !!meta.incomplete || meta.outcome === 'INCOMPLETE';
  const completed = !incomplete && (!run || (run.conclusion === 'success' && !run.oomKilled));
  const trimmed = !!(meta.omitted?.length || meta.compacted?.length);
  const at = peak?.atMs;
  const timed = calls?.filter(c => c.startMs != null && c.elapsedMs != null);
  // The writer leaves out an empty or unrun check list, so only a malformed list or one the record names as cut is missing.
  const listed = <T>(field: string, list?: T[] | null) => (
    list === null || meta.omitted?.includes(field) || meta.compacted?.includes(field) ? undefined : list ?? []
  );
  const answered = listed('comparisons', comparisons)?.filter(c => c.status === 'answered' && !c.reused);
  const covered = mem?.sampledMs && mem.rssByteSeconds != null ? mem.rssByteSeconds : undefined;
  const metrics = {
    treeBytes: peak?.treeBytes ?? runner?.peakMemoryBytes,
    peakClis,
    clisAtPeak: peak?.cliProcesses,
    callsAtPeak: at != null && timed && timed.length === calls?.length
      ? timed.filter(c => c.startMs! <= at && at <= c.startMs! + c.elapsedMs!).length : undefined,
    wallClockMs: usage?.wallClockMs,
    samples: mem?.samples, missedSamples: mem?.missedSamples, sampledMs: mem?.sampledMs,
    sampleCoverage: mem?.samples != null && mem.missedSamples != null && mem.samples + mem.missedSamples > 0
      ? mem.samples / (mem.samples + mem.missedSamples) : undefined,
    averageRssBytes: covered != null && mem?.sampledMs ? covered / (mem.sampledMs / 1000) : undefined,
    gibSeconds: covered == null ? undefined : covered / GIB,
    cgroupStartBytes: group?.startBytes, cgroupSampledBytes: group?.peakSampledBytes,
    cgroupPeakBytes: group?.peakBytes, cgroupPeakAtStartBytes: group?.peakAtStartBytes,
    cgroupOomKills: group?.events?.oomKill,
    cgroupAnonBytes: group?.anonBytes, cgroupFileBytes: group?.fileBytes,
    isolatedPeakBytes: group?.isolated && group.scope !== 'none' && group.peakBytes != null && group.peakAtStartBytes != null
      && group.peakBytes > group.peakAtStartBytes ? group.peakBytes : undefined,
    analysisMs: profile?.analysis?.durationMs, analysisLeadMs: profile?.analysis?.leadMs, analysisWaitMs: profile?.analysis?.waitMs,
    sharedSessions: profile?.toolSessions?.shared, sessionFallbacks: profile?.toolSessions?.fallback,
    registrationMs: profile?.toolSessions?.registrationMs,
    longestSearchQueueMs: distribution(profile?.searches?.map(s => s.queueMs) ?? [])?.max,
    longestSearchMs: distribution(profile?.searches?.map(s => s.elapsedMs) ?? [])?.max,
    searchWorkerPeakBytes: distribution(profile?.searches?.map(s => s.workerPeakBytes) ?? [])?.max,
    guardedSchedule: schedule ? Number(schedule.mode === 'guarded') : undefined,
    questions: schedule?.questions, eligibleSends: schedule?.eligible, startedSends: schedule?.started,
    answeredSends: schedule?.answered, failedSends: schedule?.failed, cancelledSends: schedule?.cancelled,
    peakSideChecks: schedule?.peak,
    maxCheckWaitMs: distribution(complete?.map(c => c.eligibleMs != null && c.startMs != null && c.startMs >= c.eligibleMs
      ? c.startMs - c.eligibleMs : undefined) ?? [])?.max,
    maxGuardedWaitMs: distribution(complete?.map(c => c.guardedMs) ?? [])?.max,
    maxClaimsFirstWaitMs: distribution(complete?.map(c => c.claimsFirstMs) ?? [])?.max,
    afterAnalysisBytes: profile?.analysis?.parentBytes, analysisWorkerPeakBytes: profile?.analysis?.workerPeakBytes,
    maxGapMs: mem?.maxGapMs, samplingMs: profile?.samplingMs, largestEverBytes: profile?.largest?.bytes,
    proportionalBytes: profile?.proportional?.missing === 0 && at != null && profile.proportional.atMs === at
      ? profile.proportional.bytes : undefined,
    heapBytes: peak?.heapBytes, externalBytes: peak?.externalBytes, largestBytes: peak?.largest?.bytes,
    astSteps: calls?.some(c => c.toolSteps) && !calls.some(c => c.toolSteps === null) ? steps?.filter(s => s.tool === 'mcp__manki__ast_grep' || s.tool === 'ast_grep').length : undefined,
    failedCalls: calls?.filter(c => c.failed).length,
    toolFailures: run?.toolFailures, truncatedResults: run?.truncatedResults,
    siblingChecks: answered?.filter(c => c.kind === 'field' || c.kind === 'implementations').length,
    relatedChecks: answered?.filter(c => ['reference', 'consumer', 'dependency'].includes(c.kind)).length,
    patternChecks: answered?.filter(c => c.kind === 'pattern').length,
    claimChecks: listed('prClaims', record.prClaims && record.prClaims.claims)?.filter(c => !c.reused && ['proven', 'disproven'].includes(c.status)).length,
    fixChecks: listed('fixes', record.fixes && record.fixes.fixes)?.filter(c => !c.reused && ['root_cause', 'workaround'].includes(c.status)).length,
    sweeps: listed('sweeps', record.sweeps)?.filter(c => c.status === 'answered').length,
    secondReads: record.secondReads?.reused ? undefined : listed('secondReads', record.secondReads && record.secondReads.reads)?.filter(c => c.status === 'answered').length,
  };
  return {
    build, workload, completed, incomplete, trimmed, metrics,
    hasRunner: !!runner, hasMemory: !!mem, hasCalls: !!calls, scope: group?.scope,
    summary: !!meta.runSummary, logReference: !!meta.runSummary?.runId && !!meta.runSummary.runAttempt,
    historical: group?.peakAtStartBytes != null && group.peakBytes != null && group.peakAtStartBytes >= group.peakBytes,
    roleByteSeconds: profile?.roleByteSeconds, timed: !!timed && timed.length === calls?.length,
    analysisMode: profile?.analysis?.mode, scheduleMode: schedule?.mode, roles: peak?.roles, largest: peak?.largest?.role, tools: steps?.map(s => s.durationMs) ?? [],
  };
}

type Observation = ReturnType<typeof observe>;
type Metric = keyof Observation['metrics'];

export function distribution(values: Array<number | null | undefined>) {
  const sorted = values.filter((v): v is number => v != null).sort((a, b) => a - b);
  const n = sorted.length;
  const rank = (p: number) => sorted[Math.ceil(p * n) - 1] ?? null;
  return { n, missing: values.length - n, p50: rank(0.5), p95: rank(0.95), max: sorted.at(-1) ?? null };
}

function summarize(rows: Observation[]) {
  const completed = rows.filter(r => r.completed);
  const metrics = {} as Record<Metric, ReturnType<typeof distribution>>;
  for (const key of Object.keys(rows[0].metrics) as Metric[]) {
    metrics[key] = distribution(completed.map(r => r.metrics[key]));
  }
  return {
    build: rows[0].build, rounds: rows.length, completed: completed.length,
    incomplete: rows.filter(r => r.incomplete).length, trimmed: rows.filter(r => r.trimmed).length,
    missingRunner: rows.filter(r => !r.hasRunner).length, missingMemory: rows.filter(r => !r.hasMemory).length,
    missingCalls: rows.filter(r => !r.hasCalls).length, missingClocks: rows.filter(r => !r.timed).length,
    summaries: rows.filter(r => r.summary).length, logReferences: rows.filter(r => r.logReference).length,
    historicalPeaks: completed.filter(r => r.historical).length,
    metrics, toolMs: distribution(completed.flatMap(r => r.tools)),
    cgroupScopes: {
      root: completed.filter(r => r.scope === 'root').length, nested: completed.filter(r => r.scope === 'nested').length,
      none: completed.filter(r => r.scope === 'none').length, missing: completed.filter(r => !r.scope).length,
    },
    roles: Object.fromEntries(ROLES.map(role => [role, {
      bytes: distribution(completed.map(r => r.roles?.[role]?.bytes)),
      byteSeconds: distribution(completed.map(r => r.roleByteSeconds?.[role])),
      largest: completed.filter(r => r.largest === role).length,
    }])),
    analysis: Object.fromEntries(ANALYSIS_MODES.map(mode => {
      const ran = completed.filter(r => r.analysisMode === mode);
      const keys = ['analysisMs', 'analysisLeadMs', 'analysisWaitMs', 'afterAnalysisBytes', 'analysisWorkerPeakBytes'] as const;
      return [mode, Object.fromEntries(keys.map(key => [key, distribution(ran.map(r => r.metrics[key]))]))];
    })),
    schedules: Object.fromEntries(SCHEDULE_MODES.map(mode => {
      const ran = completed.filter(r => r.scheduleMode === mode);
      const keys = [
        'treeBytes', 'averageRssBytes', 'wallClockMs', 'peakClis', 'eligibleSends', 'answeredSends', 'failedSends', 'cancelledSends',
        'peakSideChecks', 'maxCheckWaitMs', 'siblingChecks', 'relatedChecks', 'patternChecks', 'claimChecks', 'fixChecks',
      ] as const;
      return [mode, Object.fromEntries(keys.map(key => [key, distribution(ran.map(r => r.metrics[key]))]))];
    })),
  };
}

function groupBy(rows: Observation[], key: (r: Observation) => string | null) {
  const groups = new Map<string | null, Observation[]>();
  for (const row of rows) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  return [...groups.values()];
}

type Summary = ReturnType<typeof summarize>;

function compare(before: Summary, after: Summary) {
  const changes = [];
  const higherIsBetter = ['sampleCoverage', 'siblingChecks', 'relatedChecks', 'patternChecks', 'claimChecks', 'fixChecks', 'sweeps', 'secondReads'] as const;
  for (const metric of [
    'treeBytes', 'cgroupSampledBytes', 'averageRssBytes', 'gibSeconds', 'wallClockMs', 'toolMs',
    'toolFailures', 'truncatedResults', 'failedCalls', ...higherIsBetter,
  ] as const) {
    const base = metric === 'toolMs' ? before.toolMs : before.metrics[metric];
    const next = metric === 'toolMs' ? after.toolMs : after.metrics[metric];
    for (const stat of ['p50', 'p95', 'max'] as const) {
      const a = base[stat];
      const b = next[stat];
      if (a == null || b == null) continue;
      const regression = higherIsBetter.some(key => key === metric) ? b < a
        : metric === 'wallClockMs' || metric === 'toolMs' ? b > a * 1.05 : b > a;
      changes.push({ metric, stat, delta: b - a, ratio: a === 0 ? null : b / a, regression });
    }
  }
  return changes;
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const historyLine = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reply') }),
  z.object({ kind: z.literal('undecoded') }),
  z.object({ kind: z.literal('round'), sourceId, record: round }),
]);

export async function ramReport(history: Lines, workflows?: Lines, baseline?: string) {
  const index = workflows && await inventory(workflows);
  const rows: Observation[] = [];
  const seen = new Set<number>();
  const outliers = [];
  let undecodable = 0;
  let partlyMalformed = 0;
  let unmatchedRounds = 0;
  let line = 0;
  for await (const text of history) {
    line++;
    if (!text.trim()) continue;
    malformedParts = 0;
    const parsed = historyLine.safeParse(json(text));
    if (!parsed.success || parsed.data.kind === 'undecoded') {
      undecodable++;
      continue;
    }
    if (parsed.data.kind === 'reply') continue;
    if (malformedParts) partlyMalformed++;
    const { sourceId, record } = parsed.data;
    seen.add(sourceId);
    const run = index?.runs.get(sourceId);
    if (!run) unmatchedRounds++;
    const row = observe(record, run);
    rows.push(row);

    // The reference fit in #2161 is fixed so a new spike cannot shift its own baseline.
    const { treeBytes, peakClis } = row.metrics;
    if (treeBytes != null && peakClis != null) {
      const residualGiB = treeBytes / GIB - (0.26 + 0.35 * peakClis);
      if (residualGiB > 1) {
        outliers.push({ line, build: row.build, treeBytes, peakClis, residualGiB, largest: row.largest, largestBytes: row.metrics.largestBytes });
      }
    }
  }

  const builds = groupBy(rows, r => r.build).map(summarize);
  if (baseline !== undefined && !builds.some(b => b.build === baseline)) throw new Error('Baseline absent from history');
  const cohorts = groupBy(rows, r => JSON.stringify(r.workload)).map(group => {
    const { workload } = group[0];
    const versions = groupBy(group, r => r.build).map(summarize);
    const known = !Object.values(workload).includes(null) && !workload.providers?.includes('unknown');
    const base = known && versions.find(v => v.build === baseline);
    const comparisons = base && base.completed ? versions.filter(v => v.build && v !== base && v.completed).map(v => ({
      build: v.build, changes: compare(base, v),
    })) : [];
    return { workload, versions, comparisons };
  });
  const unmatchedRuns = index && [...index.runs.keys()].filter(id => !seen.has(id)).length;
  return {
    rounds: rows.length, undecodable, partlyMalformed,
    inventory: index ? { ...index.counts, unmatchedRounds, unmatchedRuns } : null,
    baseline: baseline ?? null, builds, cohorts, outliers,
  };
}

async function* lines(path: string) {
  yield* createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { inventory: { type: 'string' }, baseline: { type: 'string' } },
  });
  if (positionals.length !== 1) throw new Error('Usage: npm run -s ram-report -- history.jsonl [--inventory runs.jsonl] [--baseline version-or-sha]');
  const report = await ramReport(lines(positionals[0]), values.inventory ? lines(values.inventory) : undefined, values.baseline);
  console.log(JSON.stringify(report));
}

if (require.main === module) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
