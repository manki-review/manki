import { execFile } from 'child_process';
import { readdir, readFile } from 'fs/promises';
import { promisify } from 'util';

import { parseProcStatus, parsePsOutput, ProcessRow, treeMemoryBytes } from '../src/run-diagnostics';

async function processes(): Promise<ProcessRow[]> {
  if (process.platform === 'darwin') {
    const { stdout } = await promisify(execFile)('ps', ['-A', '-o', 'pid=,ppid=,rss=']);
    return parsePsOutput(stdout);
  }
  const pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
  const rows = await Promise.all(pids.map(pid => readFile(`/proc/${pid}/status`, 'utf8')
    .then(status => parseProcStatus(Number(pid), status), () => undefined)));
  return rows.filter((row): row is ProcessRow => !!row);
}

/** All roots must be present in the same snapshot. The benchmark driver is outside these trees. */
export function snapshot(rows: ProcessRow[], roots: number[]) {
  const sizes = roots.map(pid => rows.find(row => row.pid === pid)?.rssBytes);
  if (sizes.some(size => !size)) return undefined;
  const bytes = roots.reduce((sum, pid) => sum + treeMemoryBytes(rows, pid), 0);
  return { at: performance.now(), bytes, servers: sizes.reduce<number>((sum, size) => sum + size!, 0) };
}

type Sample = NonNullable<ReturnType<typeof snapshot>>;

export function summarize(samples: Sample[]) {
  let peak = samples[0];
  let maxGapMs = 0;
  let byteMs = 0;
  for (let i = 1; i < samples.length; i++) {
    const current = samples[i];
    const previous = samples[i - 1];
    if (current.bytes > peak.bytes) peak = current;
    const gap = current.at - previous.at;
    maxGapMs = Math.max(maxGapMs, gap);
    byteMs += gap * (previous.bytes + current.bytes) / 2;
  }
  const end = samples[samples.length - 1];
  return {
    startBytes: samples[0].bytes, endBytes: end.bytes, peakBytes: peak.bytes,
    descendantsAtPeakBytes: peak.bytes - peak.servers, samples: samples.length, maxGapMs,
    childSamples: samples.filter(s => s.bytes > s.servers).length,
    averageBytes: Math.round(byteMs / (end.at - samples[0].at)), gibSeconds: byteMs / 1000 / 1024 ** 3,
  };
}

export async function measure<T>(roots: number[], work: () => Promise<T>) {
  const samples: Sample[] = [];
  let missed = 0;
  async function sample() {
    const point = await processes().then(rows => snapshot(rows, roots), () => undefined);
    if (point) samples.push(point);
    else missed++;
    return point;
  }
  if (!await sample()) throw new Error('Cannot sample every MCP server');
  let pending: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (pending) missed++;
    else pending = sample().finally(() => { pending = undefined; });
  }, 50);
  const start = performance.now();
  try {
    const result = await work();
    const elapsedMs = performance.now() - start;
    clearInterval(timer);
    await pending;
    if (!await sample()) throw new Error('Missing final MCP sample');
    return { ...summarize(samples), missed, elapsedMs, result };
  } finally {
    clearInterval(timer);
  }
}
