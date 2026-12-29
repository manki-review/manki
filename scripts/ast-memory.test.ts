import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { stats } from './ast-memory';
import { entries } from './ast-memory-build';
import { SearchQueue } from '../src/search-worker';
import { snapshot, summarize } from './ast-memory-samples';

describe('ast-memory', () => {
  const env = { ...process.env };
  let temp: string;
  beforeEach(() => { temp = mkdtempSync(join(tmpdir(), 'ast-memory-test-')); });
  afterEach(() => {
    process.env = { ...env };
    rmSync(temp, { recursive: true, force: true });
  });

  it('prefers the standalone server and keeps the legacy invocation', () => {
    const legacy = [join(temp, 'index.js'), 'mcp-server'];
    const helper = join(temp, 'mcp-server.js');
    expect(entries(temp)).toEqual([legacy]);
    writeFileSync(helper, '');
    expect(entries(temp)).toEqual([[helper], legacy]);
  });

  it('uses the simultaneous peak of both trees and weights uneven sample intervals by time', () => {
    const rows = [
      { pid: 1, ppid: 0, rssBytes: 9999 },
      { pid: 2, ppid: 1, rssBytes: 40 },
      { pid: 3, ppid: 1, rssBytes: 30 },
      { pid: 4, ppid: 2, rssBytes: 20 },
      { pid: 5, ppid: 4, rssBytes: 10 },
    ];
    expect(snapshot(rows, [2, 6])).toBeUndefined();
    const peak = snapshot(rows, [2, 3])!;
    expect(peak).toMatchObject({ bytes: 100, servers: 70 });
    expect(summarize([
      { at: 0, bytes: 60, servers: 60, largestWorker: 0 }, { ...peak, at: 100 }, { at: 400, bytes: 80, servers: 80, largestWorker: 0 },
    ])).toMatchObject({ peakBytes: 100, workerPeakBytes: 20, descendantsAtPeakBytes: 30, childSamples: 1, averageBytes: 88, maxGapMs: 300 });
    expect(stats([4, 1, 3, 2])).toEqual({ median: 2, p95: 4, max: 4 });
  });

  it('reaps workers on rotation, failure and cancellation, lets the next search proceed and shares one folder until closed', async () => {
    delete process.env.RUNNER_TEMP;
    const script = join(temp, 'worker.cjs');
    writeFileSync(script, `
      let count = 0;
      process.on('message', ({ args: { pattern } }) => {
        if (pattern === 'fail') process.exit(1);
        if (pattern === 'block') return;
        const stats = { files: 2, bytes: 1024, queueMs: 0 };
        const text = pattern === 'temp' ? process.env.RUNNER_TEMP : process.pid + '-' + (++count);
        if (pattern === 'bad') process.send({ error: 'pattern error', stats, rssBytes: 100 });
        else process.send({ text, stats, rssBytes: pattern === 'rotate' ? 300 * 1024 ** 2 : 100 });
      });
    `);
    const queue = new SearchQueue(script);
    const scan = (pattern: string, signal = new AbortController().signal) =>
      queue.search(temp, { pattern }, { files: 0, bytes: 0, queueMs: 0 }, signal);
    try {
      const [one, two] = await Promise.all([scan('find'), scan('rotate')]);
      const pid = one.split('-')[0];
      expect(two).toBe(pid + '-2');
      expect(() => process.kill(Number(pid), 0)).toThrow();
      await expect(scan('bad')).rejects.toThrow('pattern error');
      await expect(scan('fail')).rejects.toThrow('exited before replying');
      const active = new AbortController();
      const queued = new AbortController();
      const blocked = scan('block', active.signal);
      const skipped = scan('block', queued.signal);
      const next = scan('find');
      queued.abort();
      await expect(skipped).rejects.toThrow();
      active.abort();
      await expect(blocked).rejects.toThrow();
      await expect(next).resolves.toMatch(/-1$/);
      const shared = await scan('temp');
      await scan('rotate');
      expect(await scan('temp')).toBe(shared);
      expect(existsSync(shared)).toBe(true);
      await queue.close();
      expect(existsSync(shared)).toBe(false);
    } finally {
      await queue.close();
    }
  }, 15_000);
});
