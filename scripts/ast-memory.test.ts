import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { stats } from './ast-memory';
import { candidate, entries } from './ast-memory-build';
import { withParser } from './ast-memory-parser';
import { snapshot, summarize } from './ast-memory-samples';

describe('ast-memory', () => {
  const env = { ...process.env };
  let temp: string;
  beforeEach(() => { temp = mkdtempSync(join(tmpdir(), 'ast-memory-test-')); });
  afterEach(() => {
    process.env = { ...env };
    rmSync(temp, { recursive: true, force: true });
  });

  it('prefers the standalone server and keeps the legacy invocation, patching only a known search loop', () => {
    const legacy = [join(temp, 'index.js'), 'mcp-server'];
    const helper = join(temp, 'mcp-server.js');
    expect(entries(temp)).toEqual([legacy]);
    writeFileSync(helper, '');
    expect(entries(temp)).toEqual([[helper], legacy]);
    const source = readFileSync(join(__dirname, '../src/mcp-server.ts'), 'utf8');
    expect(candidate(source)).toContain('await api.find(');
    expect(() => candidate(source.replace('api.parse(', 'parser.parse('))).toThrow('Update the experiment');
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
      { at: 0, bytes: 60, servers: 60 }, { ...peak, at: 100 }, { at: 400, bytes: 80, servers: 80 },
    ])).toMatchObject({ peakBytes: 100, descendantsAtPeakBytes: 30, childSamples: 1, averageBytes: 88, maxGapMs: 300 });
    expect(stats([4, 1, 3, 2])).toEqual({ median: 2, p95: 4, max: 4 });
  });

  it('reaps workers on rotation, failure and cancellation and lets the next search proceed', async () => {
    process.env.AST_BATCH_BYTES = '4';
    process.env.AST_WORKER = join(temp, 'worker.cjs');
    writeFileSync(process.env.AST_WORKER, `
      let count = 0;
      process.on('message', ({ source }) => {
        if (source === 'fail') process.exit(1);
        if (source === 'bad') process.send({ error: 'pattern error' });
        else process.send({ matches: [{ line: ++count, text: String(process.pid) }] });
      });
      process.on('disconnect', () => process.exit());
    `);
    const controller = new AbortController();
    await withParser(controller.signal, async parser => {
      const find = (source: string) => parser.find('rust', source, 'x', 1);
      const [first] = await find('é');
      expect((await find('é'))[0].range().start.line).toBe(2);
      expect((await find('x'))[0].range().start.line).toBe(1);
      expect(() => process.kill(Number(first.text()), 0)).toThrow();
      await expect(find('bad')).rejects.toThrow('pattern error');
      return 'done';
    });
    await expect(withParser(controller.signal, async parser => {
      await parser.find('rust', 'fail', 'x', 1);
      return 'unreachable';
    })).rejects.toThrow('parser exited before replying');
    await expect(withParser(controller.signal, async parser => {
      await parser.find('rust', 'x', 'x', 1);
      controller.abort();
      return 'cancelled';
    })).rejects.toThrow();
    await expect(withParser(new AbortController().signal, async () => 'ok')).resolves.toBe('ok');
  }, 15_000);
});
