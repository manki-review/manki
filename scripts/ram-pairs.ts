/** Offline gate for a planned paired trial. See docs/ram-report.md for the manifest and the release criteria. */
import { readFileSync } from 'fs';
import { parseArgs } from 'util';
import { z } from 'zod';

import { distribution } from './ram-report';

const MIN_PAIRS = 200;
const MIN_PRS = 60;
const RESAMPLES = 5000;
const LIMIT = 0.5;
const key = z.string().trim().min(1);
const positive = z.number().positive();
const count = z.int().nonnegative();

// Keep failed attempts in the denominator, even when a runner never produced a measurement.
const attempt = z.object({
  id: key, head: key, settings: key,
  status: z.enum(['complete', 'incomplete', 'failed', 'cancelled', 'timed_out', 'oom', 'missing']),
  treeBytes: positive.optional(), isolated: z.boolean().optional(), jobBytes: positive.optional(),
  rssByteSeconds: positive.optional(), wallMs: positive.optional(), queueMs: count.optional(),
  eligible: count.optional(), answered: count.optional(), queueTimeouts: count.optional(),
});
const pair = z.object({
  pr: z.int().positive(), round: z.int().positive(), size: z.enum(['small', 'medium', 'large']),
  sliced: z.boolean(), broadSearch: z.boolean(),
  quality: z.enum(['unchanged', 'accepted', 'pending', 'missed_blocker', 'false_blocker', 'lost_coverage', 'regression']),
  control: attempt, candidate: attempt,
});
const trial = z.object({
  source: z.enum(['review', 'replay']), repository: key, plannedPairs: z.int().positive(),
  controlRef: key, candidateRef: key, benchmark: z.enum(['passed', 'failed', 'pending']),
  pairs: z.array(pair),
});
type Pair = z.infer<typeof pair>;
type Attempt = z.infer<typeof attempt>;
const metrics = ['treeBytes', 'jobBytes', 'wallMs', 'rssByteSeconds', 'queueMs'] as const;
type Metric = typeof metrics[number];

function measured(job: Attempt, field: Metric): number | undefined {
  if (field === 'jobBytes' && !job.isolated) return undefined;
  return job[field];
}

function stats(values: number[]) {
  const { n, p50, p95, max } = distribution(values);
  return { n, mean: n ? values.reduce((a, b) => a + b, 0) / n : null, p50, p95, max };
}

function ratio(control: number | null, candidate: number | null) {
  return control && candidate !== null ? candidate / control : null;
}

/** Only compare a reading present on both sides. Equal PR weights use one mean per sampled PR. */
function comparison(groups: Pair[][], field: Metric, byPr = false) {
  const control: number[] = [];
  const candidate: number[] = [];
  for (const group of groups) {
    let n = 0, left = 0, right = 0;
    for (const row of group) {
      const a = measured(row.control, field);
      const b = measured(row.candidate, field);
      if (a === undefined || b === undefined) continue;
      if (!byPr) {
        control.push(a);
        candidate.push(b);
      } else {
        left += a;
        right += b;
        n++;
      }
    }
    if (n) {
      control.push(left / n);
      candidate.push(right / n);
    }
  }
  const a = stats(control);
  const b = stats(candidate);
  return {
    control: a, candidate: b,
    ratio: { mean: ratio(a.mean, b.mean), p50: ratio(a.p50, b.p50), p95: ratio(a.p95, b.p95), max: ratio(a.max, b.max) },
  };
}

function clusters(rows: Pair[]): Pair[][] {
  const groups = new Map<number, Pair[]>();
  for (const row of rows) {
    const group = groups.get(row.pr) ?? [];
    group.push(row);
    groups.set(row.pr, group);
  }
  return [...groups.keys()].sort((a, b) => a - b).map(pr => groups.get(pr)!);
}

function memoryRatios(groups: Pair[][]) {
  const tree = comparison(groups, 'treeBytes').ratio;
  const job = comparison(groups, 'jobBytes').ratio;
  return { treeMean: tree.mean, treeP50: tree.p50, treeP95: tree.p95, jobP50: job.p50, jobP95: job.p95 };
}

/** Resample entire PRs with replacement, keeping both arms and all repeats together. Fixed seed for reproducibility. */
function upperBounds(groups: Pair[][]) {
  const ratios = memoryRatios(groups);
  const keys = Object.keys(ratios) as Array<keyof typeof ratios>;
  const draws = new Map(keys.map(k => [k, [] as number[]]));
  let seed = 2161;
  for (let i = 0; i < RESAMPLES; i++) {
    const subset = groups.map(() => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return groups[Math.floor(seed / 2 ** 32 * groups.length)];
    });
    const sample = memoryRatios(subset);
    for (const k of keys) {
      const value = sample[k];
      if (value !== null) draws.get(k)!.push(value);
    }
  }
  return Object.fromEntries(keys.map(k => {
    const distribution = stats(draws.get(k)!);
    return [k, distribution.n === RESAMPLES ? distribution.p95 : null];
  }));
}

function describe(rows: Pair[]) {
  const groups = clusters(rows);
  const wall = comparison(groups, 'wallMs').ratio;
  return {
    pairs: rows.length, prs: groups.length, slower: (wall.p50 ?? 0) > 1 || (wall.p95 ?? 0) > 1,
    metrics: Object.fromEntries(metrics.map(field => [field, comparison(groups, field)])),
  };
}

function strata(rows: Pair[]) {
  const classes = new Map<string, Pair[]>();
  for (const row of rows) {
    // Use a symmetric duration so swapping the builds cannot move a pair to a different class.
    const pairMs = (row.control.wallMs! + row.candidate.wallMs!) / 2;
    for (const name of [row.size, row.sliced ? 'sliced' : 'unsliced', row.round > 1 ? 'repeat' : 'first',
      row.broadSearch ? 'broadSearch' : 'ordinarySearch', pairMs < 120_000 ? 'underTwoMinutes' : 'twoMinutesOrMore']) {
      if (!classes.has(name)) classes.set(name, []);
      classes.get(name)!.push(row);
    }
  }
  return Object.fromEntries([...classes].map(([name, values]) => [name, describe(values)]));
}

function complete(job: Attempt): boolean {
  return job.status === 'complete' && job.wallMs !== undefined && job.treeBytes !== undefined &&
    job.jobBytes !== undefined && job.isolated === true;
}

function losses(job: Attempt): boolean {
  return job.eligible === undefined || job.answered !== job.eligible || job.queueTimeouts !== 0;
}

function failures(rows: Pair[], side: 'control' | 'candidate') {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const { status } = row[side];
    if (status !== 'complete') counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

export function pairedReport(input: unknown) {
  const { pairs, ...meta } = trial.parse(input);
  const matched: Pair[] = [];
  const attempts = new Set<string>();
  const differentQuestions: number[] = [];
  const reasons = new Set<string>();
  const flags: { pair: number; reasons: string[] }[] = [];
  for (const [index, row] of pairs.entries()) {
    const { control: a, candidate: b, quality } = row;
    const issues: string[] = [];
    if (a.id === b.id || attempts.has(a.id) || attempts.has(b.id)) issues.push('repeated attempt');
    attempts.add(a.id);
    attempts.add(b.id);
    if (a.head !== b.head || a.settings !== b.settings) issues.push('different inputs');
    if (!complete(a) || !complete(b)) issues.push('incomplete job or missing isolated measurements');
    if (issues.length === 0) matched.push(row);
    if (losses(a) || losses(b)) issues.push('check coverage or deadline');
    // Two model-generated lists can differ. Every question still needs an answer under the original deadline.
    if (a.eligible !== undefined && b.eligible !== undefined && a.eligible !== b.eligible) {
      differentQuestions.push(index + 1);
      if (quality !== 'accepted' || meta.source === 'replay') issues.push('different question counts');
    }
    if (quality !== 'accepted' && quality !== 'unchanged') issues.push(quality);
    if (issues.length) flags.push({ pair: index + 1, reasons: issues });
    for (const issue of issues) reasons.add(issue);
  }
  const groups = clusters(matched);
  const overall = describe(matched);
  const ratios = memoryRatios(groups);
  const upper95 = groups.length >= 2 ? upperBounds(groups) : null;
  if (meta.source !== 'review') reasons.add('offline replay');
  if (meta.benchmark !== 'passed') reasons.add('benchmark ' + meta.benchmark);
  if (pairs.length !== meta.plannedPairs) reasons.add('inventory does not match plan');
  if (matched.length < MIN_PAIRS || groups.length < MIN_PRS) reasons.add('insufficient pairs or distinct PRs');
  if (!upper95 || [...Object.values(ratios), ...Object.values(upper95)].some(v => v === null || v > LIMIT)) reasons.add('memory target unproven');
  if (overall.slower) reasons.add('wall time regression');
  const classes = strata(matched);
  const investigate = Object.keys(classes).filter(name => classes[name].slower);
  if (investigate.length) reasons.add('slower workload class');
  return {
    ...meta, decision: reasons.size ? 'HOLD' : 'PASS', reasons: [...reasons], flags, differentQuestions, inventory: pairs.length,
    failures: { control: failures(pairs, 'control'), candidate: failures(pairs, 'candidate') },
    overall, ratios, upper95, resamples: upper95 ? RESAMPLES : 0,
    equalPr: Object.fromEntries(metrics.map(field => [field, comparison(groups, field, true)])),
    classes, investigate,
  };
}

if (require.main === module) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: { check: { type: 'boolean' } } });
    if (positionals.length !== 1) throw new Error('Usage: npm run -s ram-pairs -- trial.json [--check]');
    const result = pairedReport(JSON.parse(readFileSync(positionals[0], 'utf8')));
    console.log(JSON.stringify(result));
    if (values.check && result.decision !== 'PASS') process.exitCode = 1;
  } catch (error) {
    if (error instanceof z.ZodError) console.error('Invalid trial field at ' + (error.issues[0].path.join('.') || 'root'));
    else if (error instanceof SyntaxError) {
      // Avoid quoting text from the input file.
      const where = / at position \d+(?: \(line \d+ column \d+\))?$/.exec(error.message);
      const hint = where?.[0] ?? (/^Unexpected token '[}\]]'/.test(error.message)
        ? ' (unexpected closing bracket or brace, check for a trailing comma)'
        : error.message.startsWith('Unexpected end') ? ' (unexpected end of file)' : ' (unexpected token)');
      console.error('Invalid trial JSON' + hint);
    } else {
      const code = (error as NodeJS.ErrnoException).code;
      if (code && !code.startsWith('ERR_PARSE_ARGS')) console.error('Cannot read trial file (' + code + ')');
      else console.error('Invalid arguments. Run npm run -s ram-pairs -- trial.json [--check]');
    }
    process.exitCode = 1;
  }
}
