import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { stats } from './ast-memory';
import { entries } from './ast-memory-build';
import { SearchQueue, SessionSearches } from '../src/search-worker';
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
      process.on('message', ({ args, patterns, cancel }) => {
        if (cancel !== undefined) return;
        const { pattern } = args;
        if (pattern === 'fail') process.exit(1);
        if (pattern === 'missing') return process.send({ error: 'missing path', rssBytes: 100 });
        if (pattern === 'invalid') return process.send('bad');
        const stats = { files: 2, bytes: 1024, queueMs: 0 };
        const text = pattern === 'temp' ? process.env.RUNNER_TEMP : process.pid + '-' + (++count);
        patterns.forEach((q, index) => {
          if (q.pattern === 'bad') process.send({ index, error: 'pattern error', stats });
          else if (q.pattern !== 'block') process.send({ index, text, stats });
        });
        if (pattern !== 'block') process.send({ rssBytes: pattern === 'rotate' ? 300 * 1024 ** 2 : 100 });
      });
    `);
    const queue = new SearchQueue(script);
    const scan = (pattern: string, signal = new AbortController().signal, session?: object, path?: string) =>
      queue.search(temp, { pattern, path }, { files: 0, bytes: 0, queueMs: 0 }, signal, session);
    try {
      const [one, two] = await Promise.all([scan('find'), scan('rotate')]);
      const pid = one.split('-')[0];
      expect(two).toBe(pid + '-2');
      await expect(scan('bad')).rejects.toThrow('pattern error');
      expect(() => process.kill(Number(pid), 0)).toThrow();
      const session = {};
      const grouped = (pattern: string, path?: string) => scan(pattern, undefined, session, path);
      const [a, b, c, d] = await Promise.all([grouped('one'), grouped('two'), grouped('three', 'dir'), scan('four')]);
      expect(a).toBe(b);
      expect(c).not.toBe(b);
      expect(d).not.toBe(c);
      await expect(scan('missing')).rejects.toThrow('missing path');
      expect((await scan('next')).split('-')[0]).toBe(d.split('-')[0]);
      await expect(scan('invalid')).rejects.toThrow('Invalid search worker reply');
      await expect(scan('fail')).rejects.toThrow('exited before replying');
      const active = new AbortController();
      const queued = new AbortController();
      const blocked = scan('block', active.signal, session);
      await expect(grouped('early')).resolves.toMatch(/-1$/);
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
      const searches = new SessionSearches(script);
      const from = (owner: object, pattern: string, view = 'view', signal = new AbortController().signal) =>
        searches.search(temp, { pattern }, { files: 0, bytes: 0, queueMs: 0 }, signal, view, owner);
      const pending = new AbortController();
      const firstClient = {}, secondClient = {};
      try {
        const held = expect(from(firstClient, 'block', 'view', pending.signal)).rejects.toThrow();
        // Same-view independent sessions join one scan. The first is still waiting when the second asks again.
        const quick = await from(secondClient, 'first');
        const other = await from(secondClient, 'second');
        expect(quick.split('-')[0]).not.toBe(other.split('-')[0]);
        const sharedTemp = await from(secondClient, 'temp', 'another');
        expect(existsSync(sharedTemp)).toBe(true);
        pending.abort();
        await held;
        expect(await from(firstClient, 'temp')).toBe(sharedTemp);
        await searches.close();
        expect(existsSync(sharedTemp)).toBe(false);
        await expect(from(firstClient, 'closed')).rejects.toThrow('Search pool closed');
      } finally {
        pending.abort();
        await searches.close();
      }
      const queuedAtExit = expect(scan('temp')).rejects.toThrow('Search queue closed');
      await queue.close();
      await queuedAtExit;
      await expect(scan('temp')).rejects.toThrow('Search queue closed');
      expect(existsSync(shared)).toBe(false);
    } finally {
      await queue.close();
    }
  }, 15_000);
});
