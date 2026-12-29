/**
 * Compares the inline parser and the bundled worker on a generated Rust repository.
 *
 * Usage:
 *   npm run --silent ast-memory -- [--files <n>] [--lines <n>] [--servers <n>] [--bursts <n>] [--pairs <n>]
 *
 * Prints JSON lines, and exits non-zero when the responses differ or a trial fails. `docs/ast-memory.md` explains the
 * run setup and how to read the results.
 */

import { strict as assert } from 'assert';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseArgs } from 'util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { INLINE_SEARCH_FLAG } from '../src/mcp-server';
import { STALE_TIMEOUT_MS } from '../src/tool-steps';
import { build, entries, prepareParser } from './ast-memory-build';
import { measure } from './ast-memory-samples';

const mib = 1024 ** 2;
const variants = { baseline: [INLINE_SEARCH_FLAG], worker: [] };
type Variant = keyof typeof variants;

const scan = { pattern: 'missing_call($A)', language: 'rust', path: 'scan' };
const rust = { pattern: 'fn $F($$$) -> u8 { $$$ }', path: 'mixed' };
const probes: [Record<string, unknown>, string, boolean?][] = [
  [{ ...scan, pattern: 'last_call($A)' }, 'last_call(42)'],
  [{ path: 'mixed', pattern: 'hit($A)' }, 'files over 1024 KB'],
  [rust, 'mixed/b.rs:1: fn example()'],
  [{ ...rust, language: 'typescript' }, 'Multiple AST nodes', true],
  [{ path: 'dense.rs', pattern: 'hit($A)', maxResults: 7 }, '[stopped at 7 matches]'],
  [{ path: 'dense.rs', pattern: 'hit($A)', maxResults: 200 }, '[output cut at 20000 characters]'],
  [{ ...scan, path: 'outside' }, 'outside the repository', true],
];

function fixture(root: string, files: number, lines: number): number {
  mkdirSync(join(root, 'scan'), { recursive: true });
  mkdirSync(join(root, 'mixed'));
  writeFileSync(join(root, 'mixed/a.ts'), 'hit(1);\n');
  writeFileSync(join(root, 'mixed/b.rs'), 'fn example() -> u8 { hit(2) }\n');
  writeFileSync(join(root, 'mixed/large.rs'), ' '.repeat(mib + 1));
  symlinkSync('..', join(root, 'outside'));
  const hit = `hit("${'x'.repeat(200)}");\n`;
  writeFileSync(join(root, 'dense.rs'), `fn dense() {\n${hit.repeat(250)}}\n`);

  let bytes = 0;
  for (let i = 0; i < files; i++) {
    const body = Array.from({ length: lines }, (_, n) =>
      `pub fn f_${i}_${n}(v: Option<u64>) -> u64 { v.map(|x| x + ${n}).unwrap_or(0) }\n`).join('');
    const source = body + (i === files - 1 ? 'fn end() { last_call(42); }\n' : '');
    assert(Buffer.byteLength(source) <= mib);
    bytes += Buffer.byteLength(source);
    writeFileSync(join(root, 'scan', `${String(i).padStart(5, '0')}.rs`), source);
  }
  return bytes;
}

async function call(client: Client, args: Record<string, unknown>, contains: string, error = false) {
  const start = performance.now();
  const result = await client.callTool({ name: 'ast_grep', arguments: args }, undefined, { timeout: STALE_TIMEOUT_MS });
  const ms = performance.now() - start;
  const json = JSON.stringify(result);
  assert.equal(result.isError === true, error, json.slice(0, 300));
  assert(json.includes(contains), `Missing ${contains} in ${json.slice(0, 300)}`);
  return { ms, json };
}

function launch(temp: string, args: string[], variant: Variant, steps: number) {
  const client = new Client({ name: 'ast-memory', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, cwd: temp,
    args: ['--require', join(temp, 'offline.cjs'), ...args, join(temp, 'repo'), ...variants[variant], '--file-tools', '--steps', String(steps)],
    // The search worker takes no preload flag, so a dead proxy blocks its downloads.
    env: { RUNNER_TEMP: temp, NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9' },
  });
  return { client, transport };
}

async function burst(client: Client) {
  const search = () => call(client, scan, 'No matches.');
  const first = await search();
  const parallel = Promise.all(Array.from({ length: 5 }, search));
  const started = performance.now();
  const read = await client.callTool({ name: 'read_file', arguments: { path: 'mixed/a.ts' } });
  const readMs = performance.now() - started;
  assert(!read.isError && JSON.stringify(read).includes('hit(1)'));
  return { searches: [first, ...await parallel], readMs, read: JSON.stringify(read) };
}

async function trial(temp: string, args: string[], label: { variant: Variant; entry: string; pair: number }, servers: number, bursts: number) {
  const { variant } = label;
  const steps = bursts * 7 + probes.length;
  const group = Array.from({ length: servers }, () => launch(temp, args, variant, steps));
  const start = performance.now();
  const digest = createHash('sha256');
  const rounds = [];
  let startupMs;
  let cleanupMs;
  try {
    await Promise.all(group.map(({ client, transport }) => client.connect(transport)));
    startupMs = performance.now() - start;
    const roots = group.map(({ transport }) => transport.pid!);
    for (let i = 0; i < bursts; i++) {
      const { result, ...memory } = await measure(roots, () => Promise.all(group.map(({ client }) => burst(client))));
      for (const { searches, read } of result) {
        for (const { json } of searches) digest.update(json);
        digest.update(read);
      }
      rounds.push({ ...memory, latencyMs: result.map(r => r.searches.map(c => c.ms)), readMs: result.map(r => r.readMs) });
      console.log(JSON.stringify({ ...label, burst: i + 1, ...rounds[i] }));
    }
    // Check edge cases after measuring so the first burst includes the first use of the loader.
    for (const { client } of group) {
      for (const probe of probes) digest.update((await call(client, ...probe)).json);
      digest.update((await call(client, scan, 'tool steps are used', true)).json);
    }
  } finally {
    const closing = performance.now();
    await Promise.all(group.map(({ client }) => client.close()));
    cleanupMs = performance.now() - closing;
  }
  return {
    startupMs, cleanupMs, digest: digest.digest('hex'), calls: servers * (steps + 1),
    peakGrowthBytes: rounds.at(-1)!.peakBytes - rounds[0].peakBytes,
    retainedGrowthBytes: rounds.at(-1)!.endBytes - rounds[0].endBytes,
    elapsedMs: stats(rounds.map(r => r.elapsedMs)), latencyMs: stats(rounds.flatMap(r => r.latencyMs.flat())),
    peakBytes: stats(rounds.map(r => r.peakBytes)), workerPeakBytes: stats(rounds.map(r => r.workerPeakBytes)),
    readMs: stats(rounds.flatMap(r => r.readMs)),
  };
}

export function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  return { median: at(0.5), p95: at(0.95), max: at(1) };
}

async function run(temp: string, files: number, lines: number, servers: number, bursts: number, pairs: number) {
  const bytes = fixture(join(temp, 'repo'), files, lines);
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version,
    files, lines, bytes, servers, bursts, pairs, timeoutMs: STALE_TIMEOUT_MS }));
  const candidate = entries(join(temp, 'candidate/dist'));
  let reference: string | undefined;
  for (const entry of candidate) {
    for (let pair = 1; pair <= pairs; pair++) {
      const order = Object.keys(variants) as Variant[];
      if (pair % 2 === 0) order.reverse();
      for (const variant of order) {
        const label = { entry: entry.length === 1 ? 'helper' : 'legacy', pair, variant };
        console.log(JSON.stringify(label));
        const start = performance.now();
        try {
          const result = await trial(temp, entry, label, servers, bursts);
          reference ??= result.digest;
          assert.equal(result.digest, reference, 'MCP responses differ');
          console.log(JSON.stringify({ ...label, ...result, equal: true }));
        } catch (error) {
          console.log(JSON.stringify({ ...label, failed: true, elapsedMs: performance.now() - start }));
          throw error;
        }
      }
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    files: { type: 'string', default: '483' }, lines: { type: 'string', default: '90' },
    servers: { type: 'string', default: '1' }, bursts: { type: 'string', default: '3' }, pairs: { type: 'string', default: '1' },
  } });
  function count(name: keyof typeof values, max: number) {
    const n = Number(values[name]);
    assert(Number.isInteger(n) && n >= 1 && n <= max, `--${name} must be an integer from 1 to ${max}`);
    return n;
  }
  const sizes = [count('files', 1000), count('lines', 1000), count('servers', 4), count('bursts', 50), count('pairs', 100)] as const;
  const temp = mkdtempSync(join(tmpdir(), 'manki-ast-'));
  try {
    await prepareParser(temp);
    build(temp);
    await run(temp, ...sizes);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
