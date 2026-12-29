import { formatReviewRecord } from '../src/review-record';
import { makeRoundContext } from '../src/test-utils';
import { ramReport } from './ram-report';
import { historyLines } from './review-history';

const GIB = 1024 ** 3;
const base = makeRoundContext(1);
const runner = { memoryLimitBytes: 8 * GIB, peakCliProcesses: 2, peakMemoryBytes: GIB };
const usage = { wallClockMs: 100, llmCalls: [{ model: 'gpt-5', stage: 'reviewer' }] };
const configured = { models: { judge: 'gpt-5' }, routing: { reviewers: [{ provider: 'openai' }] } };
const line = (sourceId: number, fields: object) => JSON.stringify({ kind: 'round', sourceId, record: { ...base, ...configured, ...fields } });

describe('offline RAM report', () => {
  it('reads full review history, counts explicit cuts and malformed parts, and keeps missing diagnostics distinct from zero', async () => {
    const reviews = [base, makeRoundContext(2, { meta: { ...base.meta, omitted: ['runner', 'usage.llmCalls'] } })]
      .map((record, id) => ({ id: id + 1, body: formatReviewRecord(record, 0), user: { login: 'manki[bot]', type: 'Bot' } }));
    const history = historyLines('owner/repo', 1, { reviews, comments: [] });
    const report = await ramReport([
      ...history.map(r => JSON.stringify(r)),
      line(3, { runner, usage, meta: { ...base.meta, compacted: ['usesOutsideDiff'] } }),
      line(4, { runner: { peakCliProcesses: 0 }, usage: { durationMs: 999 } }),
      line(5, {
        runner: { peakMemoryBytes: 2 * GIB, peakCliProcesses: -1, memory: { samples: 'many', peak: { treeBytes: 'x' } } },
        usage: { wallClockMs: 50, llmCalls: [{ failed: 5 }] }, comparisons: [{ kind: 'field' }],
      }),
      '{"kind":"reply"}', '{"kind":"undecoded"}', 'broken', '', '{"kind":"round","record":null}',
      line(6, { meta: { ...base.meta, omitted: 'runner' } }),
    ]);
    expect(report).toMatchObject({ rounds: 5, undecodable: 4, partlyMalformed: 1, inventory: null });
    expect(report.builds[0]).toMatchObject({
      rounds: 5, completed: 5, trimmed: 2, missingMemory: 4, missingRunner: 2, missingCalls: 4,
      metrics: {
        treeBytes: { n: 2, missing: 3, p50: GIB, max: 2 * GIB },
        peakClis: { n: 2, missing: 3, p50: 0, p95: 2 },
        wallClockMs: { n: 2, p50: 50, max: 100 },
        samples: { n: 0 }, failedCalls: { n: 1 }, siblingChecks: { n: 4, missing: 1, max: 0 },
        averageRssBytes: { n: 0, missing: 5, p50: null, p95: null, max: null },
      },
    });
    expect(JSON.stringify(report)).not.toContain('owner/repo');
  });

  it('uses nearest ranks for rounds and individual timed steps, including the smallest and largest values', async () => {
    const history = Array.from({ length: 20 }, (_, i) => line(i + 1, {
      runner: { ...runner, peakMemoryBytes: (20 - i) * GIB },
      usage: { wallClockMs: i, llmCalls: [{ model: 'gpt-5', toolSteps: [{ tool: 'Read', durationMs: i }, { tool: 'Read' }] }] },
    }));
    const report = await ramReport(history);
    const summary = report.builds[0];
    expect(summary.metrics.treeBytes).toEqual({ n: 20, missing: 0, p50: 10 * GIB, p95: 19 * GIB, max: 20 * GIB });
    expect(summary.toolMs).toEqual({ n: 20, missing: 20, p50: 9, p95: 18, max: 19 });
    expect(summary.metrics.wallClockMs).toEqual({ ...summary.toolMs, missing: 0 });
    expect(report.outliers).toHaveLength(19);
    expect(report.outliers[0]).toMatchObject({ line: 1, treeBytes: 20 * GIB, peakClis: 2 });
  });

  it('uses the integrated RSS and covered time, counts failed and fallback overlaps, and separates cgroup readings', async () => {
    const memory = {
      samples: 4, missedSamples: 1, sampledMs: 3000, rssByteSeconds: 6 * GIB,
      peak: {
        atMs: 15, treeBytes: 4 * GIB, cliProcesses: 1, roles: { mcp: { bytes: GIB }, cli: { bytes: 3 * GIB } },
        largest: { role: 'cli', bytes: 2 * GIB },
      },
      cgroup: { scope: 'nested', startBytes: 100, peakSampledBytes: 200, peakBytes: 300, peakAtStartBytes: 300, events: { oomKill: 1 } },
    };
    const calls = [
      { startMs: 5, elapsedMs: 10, failed: true, error: 'private' },
      { model: 'gpt-5', startMs: 15, elapsedMs: 2, fallback: true, toolSteps: [{ tool: 'mcp__manki__ast_grep', file: 'private' }] },
      { model: 'gpt-5', startMs: 0, elapsedMs: 14, durationMs: 99 },
    ];
    const report = await ramReport([
      line(1, {
        runner: { ...runner, memory, queuedMs: 300 }, usage: { wallClockMs: 6000, llmCalls: calls },
        comparisons: [{ kind: 'pattern', status: 'answered' }, { kind: 'pattern', status: 'failed' }, { kind: 'field', status: 'answered', reused: true }],
        prClaims: { claims: [{ status: 'proven' }, { status: 'unchecked' }] },
        fixes: { fixes: [{ status: 'unchecked' }] },
      }),
      line(2, { runner: { ...runner, memory: { ...memory, sampledMs: 0, rssByteSeconds: 0 } }, usage, meta: { ...base.meta, omitted: ['sweeps'] } }),
    ]);
    const summary = report.builds[0];
    expect(summary.metrics).toMatchObject({
      treeBytes: { max: 4 * GIB }, averageRssBytes: { n: 1, p50: 2 * GIB }, gibSeconds: { n: 1, p50: 6 },
      sampledMs: { p50: 0, max: 3000 }, missedSamples: { max: 1 }, sampleCoverage: { p50: 0.8 }, wallClockMs: { max: 6000 },
      cgroupSampledBytes: { max: 200 }, cgroupPeakBytes: { max: 300 }, cgroupOomKills: { max: 1 },
      callsAtPeak: { n: 1, p50: 2 }, clisAtPeak: { max: 1 }, peakClis: { max: 2 },
      astSteps: { n: 1, max: 1 }, failedCalls: { max: 1 },
      patternChecks: { max: 1 }, siblingChecks: { max: 0 }, claimChecks: { max: 1 }, fixChecks: { n: 2, max: 0 },
      relatedChecks: { n: 2, max: 0 }, secondReads: { n: 2, max: 0 }, sweeps: { n: 1, missing: 1, max: 0 },
      toolFailures: { n: 0 }, truncatedResults: { n: 0 },
    });
    expect(summary.roles.cli).toMatchObject({ largest: 2, bytes: { max: 3 * GIB } });
    expect(summary.cgroupScopes.nested).toBe(2);
    expect(summary.historicalPeaks).toBe(2);
    const fresh = { ...memory, maxGapMs: 4100, cgroup: { ...memory.cgroup, peakBytes: 420, isolated: true } };
    const measured = await ramReport([
      line(3, { meta: { ...base.meta, runSummary: { ...fresh, peakCliProcesses: 5, runId: 1234, runAttempt: 1 }, omitted: ['runner'] } }),
      line(4, { runner: { ...runner, memory: { ...memory, profile: {
        analysis: { mode: 'worker', durationMs: 50, leadMs: 25, waitMs: 9, parentBytes: 800, workerPeakBytes: 400 },
        toolSessions: { shared: 2, fallback: 0, registrationMs: 15 },
        searches: [{ queueMs: 2, elapsedMs: 60, workerPeakBytes: 666 }, { queueMs: 7, elapsedMs: 23 }],
        checkSchedule: {
          mode: 'shadow', questions: 1, eligible: 2, started: 2, answered: 2, failed: 0, cancelled: 0, peak: 1,
          checks: [{ eligibleMs: 0, startMs: 0, guardedMs: 700, claimsFirstMs: 2000 }, { eligibleMs: 200, startMs: 201 }],
        },
        roleByteSeconds: { mcp: GIB, symbols: 402 }, largest: { bytes: 5 * GIB }, samplingMs: 35, proportional: { atMs: 15, bytes: 12345, missing: 0 },
      } } } }),
      line(5, { runner: { memory: { ...fresh, cgroup: { ...fresh.cgroup, isolated: false }, profile: {
        analysis: { mode: 'inline', durationMs: 40, waitMs: 3, parentBytes: 700 }, proportional: { atMs: 15, bytes: 100, missing: 1 },
        checkSchedule: { mode: 'guarded', eligible: 1, answered: 1, checks: [{ eligibleMs: 100, startMs: 5100 }] },
      } } } }),
    ]);
    expect(measured.builds[0]).toMatchObject({
      summaries: 1, logReferences: 1, missingMemory: 0, missingRunner: 1, missingClocks: 3,
      roles: { mcp: { byteSeconds: { max: GIB } }, symbols: { byteSeconds: { max: 402 } } },
      analysis: {
        worker: { analysisMs: { n: 1, max: 50 }, analysisLeadMs: { max: 25 }, analysisWaitMs: { max: 9 }, afterAnalysisBytes: { n: 1, max: 800 }, analysisWorkerPeakBytes: { max: 400 } },
        inline: { analysisMs: { n: 1, max: 40 }, analysisWaitMs: { max: 3 }, afterAnalysisBytes: { n: 1, max: 700 }, analysisWorkerPeakBytes: { n: 0, missing: 1 } },
        fallback: { analysisMs: { n: 0, missing: 0 } },
      },
      schedules: {
        shadow: { treeBytes: { n: 1 }, answeredSends: { n: 1, max: 2 }, maxCheckWaitMs: { n: 1, max: 1 } },
        guarded: { treeBytes: { n: 1 }, answeredSends: { n: 1, max: 1 }, maxCheckWaitMs: { n: 1, max: 5000 } },
      },
      metrics: {
        treeBytes: { n: 3 }, peakClis: { max: 5 }, isolatedPeakBytes: { n: 1, max: 420 }, maxGapMs: { max: 4100 },
        analysisMs: { max: 50 }, analysisLeadMs: { max: 25 }, analysisWaitMs: { max: 9 }, afterAnalysisBytes: { max: 800 }, analysisWorkerPeakBytes: { max: 400 },
        sharedSessions: { n: 1, max: 2 }, sessionFallbacks: { max: 0 }, registrationMs: { max: 15 },
        longestSearchQueueMs: { max: 7 }, longestSearchMs: { max: 60 }, searchWorkerPeakBytes: { max: 666 },
        guardedSchedule: { n: 2, max: 1 }, questions: { max: 1 }, eligibleSends: { max: 2 }, answeredSends: { max: 2 },
        maxCheckWaitMs: { n: 2, max: 5000 }, maxGuardedWaitMs: { max: 700 }, maxClaimsFirstWaitMs: { max: 2000 },
        largestEverBytes: { max: 5 * GIB }, samplingMs: { max: 35 }, proportionalBytes: { n: 1, max: 12345 },
      },
    });
    expect(report.cohorts[0].workload.providers).toBe('openai');
    expect(JSON.stringify(report)).not.toContain('private');
  });

  it('separates unknown exits, confirmed kills and unmatched runs, excluding early exits from distributions', async () => {
    const history = [line(1, { runner, usage }), line(2, { usage }), line(3, { usage }),
      line(4, { meta: { ...base.meta, incomplete: true }, usage }), line(5, { meta: { ...base.meta, outcome: 'INCOMPLETE' }, usage })];
    const runs = [
      { sourceId: 1, conclusion: 'success', toolFailures: 0, truncatedResults: 2 },
      { sourceId: 2, conclusion: 'cancelled' }, { sourceId: 3, conclusion: 'failure' },
      { sourceId: null, conclusion: 'failure', oomKilled: true }, { sourceId: null, conclusion: 'unknown' },
      { sourceId: 6, conclusion: 'timed_out' },
    ].map(r => JSON.stringify(r));
    const report = await ramReport(history, runs);
    expect(report.inventory).toEqual({
      runs: 6, noRecord: 2, cancelled: 1, failed: 2, confirmedMemoryKills: 1, unknownExits: 2,
      timedOut: 1, unmatchedRounds: 2, unmatchedRuns: 1,
    });
    expect(report.builds[0]).toMatchObject({
      rounds: 5, completed: 1, incomplete: 2,
      metrics: { wallClockMs: { n: 1 }, toolFailures: { n: 1, p50: 0 }, truncatedResults: { max: 2 } },
    });
    await expect(ramReport(history, [runs[0], runs[0]])).rejects.toThrow('Duplicate inventory');
    await expect(ramReport(history, ['{}'])).rejects.toThrow('Invalid workflow inventory');
  });

  it('compares only matched workloads with known inputs, preferring the build SHA over the release', async () => {
    const sha = 'a'.repeat(40);
    const meta = { ...base.meta, mankiCommit: sha };
    const history = [
      line(1, { runner, usage, comparisons: [{ kind: 'field', status: 'answered' }] }),
      line(2, { runner, usage: { wallClockMs: 106 }, meta: { ...meta, omitted: ['usage.llmCalls'] }, comparisons: [{ kind: 'field', status: 'cut' }] }),
      line(3, { runner, usage, meta, diff: { lines: 801 } }), line(4, { runner, usage, meta, slicing: { files: [1, 1] } }),
      line(5, { runner: { ...runner, peakCliProcesses: 3 }, usage, meta }),
      line(6, { runner: { ...runner, memoryLimitBytes: GIB }, usage, meta }),
      line(7, { runner, usage, routing: undefined }), line(8, { runner, usage, meta, routing: undefined }),
      ...[{}, { meta }].map((fields, i) => line(9 + i, { runner: { peakCliProcesses: 2, memoryBytes: 16 * GIB }, usage, models: { judge: 'openai/my-deployment' }, ...fields })),
    ];
    const report = await ramReport(history, undefined, base.meta.mankiVersion);
    expect(report.cohorts).toHaveLength(7);
    const comparisons = report.cohorts.flatMap(c => c.comparisons);
    expect(comparisons.map(c => c.build)).toEqual([sha, sha]);
    expect(report.cohorts.at(-1)!.workload.limitBytes).toBe(16 * GIB);
    expect(comparisons[0].changes).toEqual(expect.arrayContaining([
      { metric: 'wallClockMs', stat: 'p95', delta: 6, ratio: 1.06, regression: true },
      { metric: 'siblingChecks', stat: 'p50', delta: -1, ratio: 0, regression: true },
    ]));
    const sliced = await ramReport([
      line(1, { slicing: { files: [1, 1] } }), line(2, { meta: { ...base.meta, omitted: ['slicing'] } }), line(3, { slicing: { files: 2 } }),
    ]);
    expect(sliced.cohorts.map(c => [c.workload.sliced, c.versions[0].rounds])).toEqual([[true, 2], [null, 1]]);
    const models = { planner: 'gemini-3', judge: 'openai/my-deployment', dedup: 'claude-x' };
    for (const [fields, providers] of [
      [{ models }, 'anthropic+openai'],
      [{ models, planner: { source: 'planner' } }, 'anthropic+gemini+openai'],
      [{ models, planner: { source: 'heuristic_fallback' } }, 'anthropic+gemini+openai'],
      [{ models: { judge: 'gpt-5', refuterPair: 'gemini-3' } }, 'gemini+openai'],
      [{ models: { judge: 'gpt-5', fallbacks: [{ fallbackModel: 'anthropic/custom' }] } }, 'anthropic+openai'],
      [{ routing: { reviewers: [{ provider: 'openai' }, { provider: 'anthropic' }] } }, 'anthropic+openai'],
      [{ models: { judge: 'custom' } }, 'openai+unknown'],
      [{ routing: undefined }, null],
    ] as const) {
      expect((await ramReport([line(1, fields)])).cohorts[0].workload.providers).toBe(providers);
    }
    await expect(ramReport(history, undefined, '0.0.1')).rejects.toThrow('Baseline absent');
  });
});
