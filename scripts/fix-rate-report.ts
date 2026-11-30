/**
 * Aggregates `fix-rate.jsonl` files from the memory repo into markdown tables, one per
 * dimension, so you can see how often findings of each grade are fixed or dismissed.
 * Lines without `format` count other outcomes and get tables of their own.
 *
 * Usage:
 *   npm run fix-rate-report -- <fix-rate.jsonl> [<fix-rate.jsonl> ...]
 */

import { readFileSync } from 'fs';

import { FIX_RATE_FORMAT, OLD_OUTCOMES, OUTCOMES } from '../src/fix-rate';
import { migrateStoredSeverities } from '../src/types';

/** The outcome columns of each line format. `old` is a line without `format`. */
const COLUMNS = { current: OUTCOMES, old: OLD_OUTCOMES } as const;

type LineFormat = keyof typeof COLUMNS;

type Totals = Record<string, number>;

type Row = Record<string, unknown>;

/** Each dimension and the field of a fix-rate line that holds its rows. Older lines have no `calibration`. */
const DIMENSIONS: ReadonlyArray<{ name: string; source: 'counts' | 'calibration' }> = [
  { name: 'severity', source: 'counts' },
  { name: 'specialist', source: 'counts' },
  { name: 'checkStatus', source: 'calibration' },
  { name: 'toolEvidence', source: 'calibration' },
  { name: 'category', source: 'calibration' },
  { name: 'effort', source: 'calibration' },
  { name: 'hadEvidence', source: 'calibration' },
  { name: 'judgeChecked', source: 'calibration' },
];

type Tables = Map<string, Map<string, Totals>>;

/** Sums the fix-rate lines of the current format into one table per dimension. With `prs`, only the lines of those pull requests count. */
export function aggregate(lines: string[], prs?: ReadonlySet<number>): Tables {
  return aggregateByFormat(lines, prs).current;
}

/**
 * Sums the fix-rate lines into one table per dimension and line format, so a table never mixes the outcomes of two
 * formats. A line of a format this script does not know is skipped.
 */
function aggregateByFormat(lines: string[], prs?: ReadonlySet<number>): Record<LineFormat, Tables> {
  const empty = (): Tables => new Map(DIMENSIONS.map(d => [d.name, new Map<string, Totals>()]));
  const byFormat: Record<LineFormat, Tables> = { current: empty(), old: empty() };
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: Partial<Record<'counts' | 'calibration', Row[]>> & { pr?: number; format?: unknown };
    try {
      parsed = migrateStoredSeverities(JSON.parse(line));
    } catch {
      console.error(`Skipping a line that is not JSON: ${line.slice(0, 80)}`);
      continue;
    }
    const format = parsed?.format === FIX_RATE_FORMAT ? 'current' : parsed?.format === undefined ? 'old' : undefined;
    if (!format || (prs && !prs.has(Number(parsed?.pr)))) continue;
    const keys = ['posted', ...COLUMNS[format]];
    for (const { name, source } of DIMENSIONS) {
      const table = byFormat[format].get(name)!;
      for (const row of parsed?.[source] ?? []) {
        const value = String(row[name] ?? 'unknown');
        const totals = table.get(value) ?? Object.fromEntries(keys.map(key => [key, 0]));
        for (const key of keys) totals[key] += Number(row[key]) || 0;
        table.set(value, totals);
      }
    }
  }
  return byFormat;
}

function percent(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : '-';
}

/** Renders the table of one dimension with the outcome columns of `format`, with `No data.` under its header when it has no rows. */
export function renderTable(name: string, table: Map<string, Totals>, format: LineFormat = 'current'): string[] {
  const columns = COLUMNS[format];
  const rows = [...table.entries()].sort((a, b) => b[1].posted - a[1].posted || a[0].localeCompare(b[0]));
  return [
    `| ${name} | posted | ${columns.join(' | ')} | fixed % | dismissed % |`,
    `| --- |${' ---: |'.repeat(columns.length + 3)}`,
    ...rows.map(([value, t]) => `| ${value} | ${t.posted} | ${columns.map(c => t[c]).join(' | ')} | ${percent(t.fixed, t.posted)} | ${percent(t.dismissed, t.posted)} |`),
    ...(rows.length === 0 ? ['', 'No data.'] : []),
  ];
}

/** Renders one table per dimension, then the tables of the lines without `format` under a heading of their own when there are any. */
export function renderReport(lines: string[]): string {
  const tables = aggregateByFormat(lines);
  const sections = (format: LineFormat, suffix: string) =>
    [...tables[format]].map(([name, table]) => [`## By ${name}${suffix}`, '', ...renderTable(name, table, format)].join('\n'));
  const oldSections = [...tables.old.values()].some(table => table.size > 0)
    ? ['# Old format', 'Lines without `format` count a finding as fixed when the judge marked its thread addressed or its lines changed at all, and as dismissed when its thread was resolved or a reply agreed.', ...sections('old', ', old format')]
    : [];
  return `${[...sections('current', ''), ...oldSections].join('\n\n')}\n`;
}

function main(paths: string[]): number {
  if (paths.length === 0) {
    console.error('Usage: npm run fix-rate-report -- <fix-rate.jsonl> [<fix-rate.jsonl> ...]');
    return 1;
  }
  const lines = paths.flatMap(p => readFileSync(p, 'utf-8').split('\n'));
  process.stdout.write(renderReport(lines));
  return 0;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}
