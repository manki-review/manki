import * as core from '@actions/core';
import * as github from '@actions/github';
import { AsyncLocalStorage } from 'async_hooks';
import { execFile } from 'child_process';
import { readFileSync, statSync } from 'fs';
import { readdir, readFile } from 'fs/promises';
import * as os from 'os';
import { basename, join } from 'path';
import { performance } from 'perf_hooks';

import { childRole, trackChildProcess } from './child-processes';
import { integrateRoles, profileProcesses, proportionalMemory } from './memory-profile';
import { CgroupFile, MemoryProfile, ProcessRole, RoundRunner, RunCgroup, RunMemory, RunMemoryPeak } from './types';
import { formatDuration } from './utils';

type Octokit = ReturnType<typeof github.getOctokit>;

/** One process as a memory sample sees it. */
export interface ProcessRow {
  pid: number;
  ppid: number;
  rssBytes: number;
}

const SAMPLE_INTERVAL_MS = 2000;
/** How long the lookup of the workflow run may take, so a stalled API never holds the end of the run. */
const RUN_LOOKUP_TIMEOUT_MS = 10_000;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** A new peak is logged only when it is this much above the last one logged, by both measures, and this long after it. */
const LOG_GROWTH_RATIO = 1.25;
const LOG_GROWTH_BYTES = 256 * MIB;
const LOG_INTERVAL_MS = 10_000;
const MAX_SEARCH_PROFILE_BYTES = 64 * 1024;
const MAX_PROFILED_SEARCHES = 128;
const ROLES: readonly ProcessRole[] = ['main', 'cli', 'mcp', 'search', 'symbols', 'hook', 'git', 'analyzer', 'other'];
/**
 * Manki's own helpers, by the script a CLI or the tool server starts them with, or by their subcommand of `index.js` or
 * of the script this process runs, which is the `manki` bin link in a local run.
 */
const HELPER_SCRIPTS: Readonly<Record<string, ProcessRole>> = { 'mcp-server.js': 'mcp', 'tool-broker.js': 'mcp', 'search-worker.js': 'search', 'symbol-worker.js': 'symbols', 'step-hook.js': 'hook' };
const HELPER_SUBCOMMANDS: Readonly<Record<string, ProcessRole>> = { 'mcp-server': 'mcp', 'step-hook': 'hook' };
const CGROUP_ROOT = '/sys/fs/cgroup';
const CGROUP_FILES: readonly CgroupFile[] = ['memory.current', 'memory.max', 'memory.peak', 'memory.events'];
const CGROUP_EVENTS = { high: 'high', max: 'max', oom: 'oom', oomKill: 'oom_kill' } as const;

const currentCall = new AsyncLocalStorage<number>();
const cliCalls = new Map<number, { callId: number }>();
let cliProcesses = 0;
let peakCliProcesses = 0;
let queuedMs: number | undefined;

/** One reading of a cgroup's memory files. A file that could not be read is in `missing`, and `max` is unset for no limit. */
export interface CgroupReading {
  current?: number;
  max?: number;
  peak?: number;
  events?: Record<string, number>;
  missing: CgroupFile[];
}

interface RunState {
  /** `performance.now()` when the run's clock started. */
  originMs: number;
  memory: RunMemory;
  /** The last sample, when the one after it can be summed with it. */
  last?: { atMs: number; bytes: number; roles?: RunMemoryPeak['roles'] };
  previousMs?: number;
  nextCallId?: number;
  logged?: { atMs: number; bytes: number };
  cgroup?: { dir: string; scope: 'root' | 'nested'; start: CgroupReading; peakSampled?: number; stat?: Pick<RunCgroup, 'anonBytes' | 'fileBytes'> } | { scope: 'none' };
}

let run: RunState = { originMs: 0, memory: { samples: 0, missedSamples: 0, rssByteSeconds: 0, sampledMs: 0 } };
let sampled = false;

/** Returns the time in ms on the run's clock, which starts with `startMemorySampler`, or with the process before it. */
export function runOffsetMs(): number {
  return Math.round(performance.now() - run.originMs);
}

/** Returns process `root` and all its descendants in `rows`. */
function treeRows(rows: readonly ProcessRow[], root: number): ProcessRow[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  const seen = new Map<number, ProcessRow>();
  const pending = rows.filter(row => row.pid === root);
  for (let row = pending.pop(); row; row = pending.pop()) {
    if (seen.has(row.pid)) continue;
    seen.set(row.pid, row);
    pending.push(...(children.get(row.pid) ?? []));
  }
  return [...seen.values()];
}

/** Returns the resident memory of process `root` and all its descendants in `rows`. */
export function treeMemoryBytes(rows: readonly ProcessRow[], root: number): number {
  return treeRows(rows, root).reduce((sum, row) => sum + row.rssBytes, 0);
}

/** Returns the role of a process Manki did not start itself, by its `argv`. A command it cannot tell is `other`. */
export function commandRole(argv: readonly string[]): ProcessRole {
  const [program = '', ...rest] = argv;
  // The search worker starts with a Node option before its script.
  const [script = '', subcommand = ''] = rest.slice(Math.max(0, rest.findIndex(arg => !arg.startsWith('-'))));
  if (basename(program) === 'manki-stdio') return 'mcp';
  const viaManki = basename(script) === 'index.js' || script === process.argv[1];
  const helper = HELPER_SCRIPTS[basename(script)] ?? (viaManki ? HELPER_SUBCOMMANDS[subcommand] : undefined);
  if (helper) return helper;
  return /^git(?:-|$)/.test(basename(program)) ? 'git' : 'other';
}

/**
 * Returns the role of process `pid`, with `commands` holding the command lines and `parents` the parent of each process.
 * A process with no role of its own takes the role of its nearest ancestor below this process that has one, such as the
 * native binary a CLI's Node wrapper starts.
 */
export function processRole(pid: number, commands: ReadonlyMap<number, readonly string[]>, parents: ReadonlyMap<number, number>): ProcessRole {
  if (pid === process.pid) return 'main';
  const seen = new Set<number>();
  for (let id: number | undefined = pid; id !== undefined && id !== process.pid && !seen.has(id); id = parents.get(id)) {
    seen.add(id);
    const role = childRole(id) ?? commandRole(commands.get(id) ?? []);
    if (role !== 'other') return role;
  }
  return 'other';
}

/** Returns how many processes of each role `rows` holds and their memory, with the largest single process. */
export function roleSummary(rows: readonly ProcessRow[], roleOf: (row: ProcessRow) => ProcessRole): Pick<RunMemoryPeak, 'roles' | 'largest'> {
  const sums = new Map<ProcessRole, { count: number; bytes: number }>();
  let largest: RunMemoryPeak['largest'] = { role: 'main', bytes: 0 };
  for (const row of rows) {
    const role = roleOf(row);
    const sum = sums.get(role) ?? { count: 0, bytes: 0 };
    sums.set(role, { count: sum.count + 1, bytes: sum.bytes + row.rssBytes });
    if (row.rssBytes > largest.bytes) largest = { role, bytes: row.rssBytes };
  }
  return { roles: Object.fromEntries(ROLES.filter(role => sums.has(role)).map(role => [role, sums.get(role)!])), largest };
}

/** Reads the cgroup v2 memory files in `dir`. */
export function readCgroup(dir: string, files: readonly CgroupFile[] = CGROUP_FILES): CgroupReading {
  const reading: CgroupReading = { missing: [] };
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(join(dir, file), 'utf8').trim();
    } catch {
      reading.missing.push(file);
      continue;
    }
    if (file === 'memory.events') {
      reading.events = Object.fromEntries(text.split('\n').map(line => line.split(/\s+/)).filter(([, n]) => /^\d+$/.test(n ?? '')).map(([key, n]) => [key, Number(n)]));
    } else if (/^\d+$/.test(text)) {
      reading[file === 'memory.current' ? 'current' : file === 'memory.max' ? 'max' : 'peak'] = Number(text);
    } else if (!(file === 'memory.max' && text === 'max')) {
      reading.missing.push(file);
    }
  }
  return reading;
}

/**
 * Returns the cgroup v2 folder of this process from the text of `/proc/self/cgroup`, or `undefined` when it has no memory
 * controller to read. The folder is never recorded, since it can name the runner.
 */
export function cgroupOf(selfCgroup: string, root = CGROUP_ROOT): { dir: string; scope: 'root' | 'nested' } | undefined {
  const path = /^0::(\/.*)$/m.exec(selfCgroup)?.[1];
  if (path === undefined) return undefined;
  // Without its own cgroup namespace, a container sees the host's path but mounts only its own group at the root.
  const candidates: Array<{ dir: string; scope: 'root' | 'nested' }> = [
    ...(path === '/' ? [] : [{ dir: join(root, path), scope: 'nested' as const }]),
    { dir: root, scope: 'root' },
  ];
  return candidates.find(({ dir }) => readCgroup(dir, ['memory.current']).current !== undefined);
}

/** Returns what the cgroup readings at the start and at the end say about the run. */
export function cgroupSummary(start: CgroupReading, end: CgroupReading, scope: 'root' | 'nested', peakSampled?: number): RunCgroup {
  const events = Object.entries(CGROUP_EVENTS).flatMap(([name, key]) => {
    const rise = (end.events?.[key] ?? 0) - (start.events?.[key] ?? 0);
    return start.events && end.events && rise > 0 ? [[name, rise]] : [];
  });
  const missing = CGROUP_FILES.filter(file => start.missing.includes(file) || end.missing.includes(file));
  return {
    scope,
    ...(end.max !== undefined && { limitBytes: end.max }),
    ...(start.current !== undefined && { startBytes: start.current }),
    ...(peakSampled !== undefined && { peakSampledBytes: peakSampled }),
    ...(end.peak !== undefined && { peakBytes: end.peak }),
    ...(start.peak !== undefined && { peakAtStartBytes: start.peak }),
    ...(events.length > 0 && { events: Object.fromEntries(events) }),
    ...(missing.length > 0 && { missing }),
  };
}

function openCgroup(): RunState['cgroup'] {
  if (process.platform !== 'linux') return undefined;
  let group: ReturnType<typeof cgroupOf>;
  try {
    group = cgroupOf(readFileSync('/proc/self/cgroup', 'utf8'));
  } catch {
    group = undefined;
  }
  return group ? { ...group, start: readCgroup(group.dir) } : { scope: 'none' };
}

function cgroupNow(): RunCgroup | undefined {
  const group = run.cgroup;
  if (!group) return undefined;
  if (!('dir' in group)) return { scope: 'none' };
  return {
    ...cgroupSummary(group.start, readCgroup(group.dir), group.scope, group.peakSampled),
    ...group.stat,
    ...(process.env.MANKI_ISOLATED_CGROUP === '1' && { isolated: true }),
  };
}

function sampleGroup(group: RunState['cgroup']): void {
  if (!group || !('dir' in group)) return;
  const { current } = readCgroup(group.dir, ['memory.current']);
  if (current === undefined || current <= (group.peakSampled ?? -1)) return;
  group.peakSampled = current;
  group.stat = undefined;
  try {
    const text = readFileSync(join(group.dir, 'memory.stat'), 'utf8');
    const anon = /^anon (\d+)$/m.exec(text);
    const file = /^file (\d+)$/m.exec(text);
    if (anon && file) group.stat = { anonBytes: Number(anon[1]), fileBytes: Number(file[1]) };
  } catch {
    // The group can expose memory.current without memory.stat.
  }
}

/**
 * Adds one sample of the tree's memory at `atMs`, or a missed one without `bytes`. The time between two consecutive
 * samples counts toward `rssByteSeconds` at their mean, and a missed sample leaves out both intervals next to it.
 */
export function addSample(memory: RunMemory, last: RunState['last'], atMs: number, bytes?: number, roles?: RunMemoryPeak['roles']): RunState['last'] {
  if (bytes === undefined) {
    memory.missedSamples += 1;
    return undefined;
  }
  memory.samples += 1;
  if (last && atMs > last.atMs) {
    if (memory.profile && last.roles && roles) integrateRoles(memory.profile, last.roles, roles, atMs - last.atMs);
    memory.sampledMs += atMs - last.atMs;
    memory.rssByteSeconds += Math.round((last.bytes + bytes) / 2 * (atMs - last.atMs) / 1000);
  }
  return { atMs, bytes, ...(roles && { roles }) };
}

/** Reads one process from the text of its `/proc/<pid>/status`. A kernel thread has no `VmRSS` and gives `undefined`. */
export function parseProcStatus(pid: number, status: string): ProcessRow | undefined {
  const ppid = /^PPid:\s+(\d+)/m.exec(status);
  const rss = /^VmRSS:\s+(\d+) kB/m.exec(status);
  return ppid && rss ? { pid, ppid: Number(ppid[1]), rssBytes: Number(rss[1]) * 1024 } : undefined;
}

/** Reads the processes from the output of `ps -A -o pid=,ppid=,rss=`, which gives the memory in KiB. */
export function parsePsOutput(output: string): ProcessRow[] {
  return output.split('\n').flatMap(line => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    return row ? [{ pid: Number(row[1]), ppid: Number(row[2]), rssBytes: Number(row[3]) * 1024 }] : [];
  });
}

/** Returns the command line of each of `pids` that can still be read. It stays in memory, since it can hold paths and secrets. */
async function readCommands(pids: readonly number[]): Promise<Map<number, string[]>> {
  if (process.platform === 'linux') {
    const commands = await Promise.all(pids.map(pid => readFile(`/proc/${pid}/cmdline`, 'utf8').then(text => [pid, text.split('\0').filter(Boolean)] as const, () => undefined)));
    return new Map(commands.filter(command => !!command));
  }
  if (process.platform === 'darwin' && pids.length > 0) {
    // `ps` joins the arguments with spaces, so a path with a space reads as other.
    return new Promise(resolve => {
      execFile('ps', ['-o', 'pid=,args=', '-p', pids.join(',')], (error, stdout) => resolve(new Map(error ? [] : stdout.split('\n').flatMap(line => {
        const row = /^\s*(\d+)\s+(.*)$/.exec(line);
        return row ? [[Number(row[1]), row[2].split(/\s+/)] as const] : [];
      }))));
    });
  }
  return new Map();
}

/** Lists the running processes, or `undefined` on a platform this cannot read. Linux reads `/proc`, since a slim runner image has no `ps`. */
export async function listProcesses(): Promise<ProcessRow[] | undefined> {
  if (process.platform === 'linux') {
    const pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name)).map(Number);
    // A process can exit between the listing and the read.
    const rows = await Promise.all(pids.map(pid => readFile(`/proc/${pid}/status`, 'utf8').then(status => parseProcStatus(pid, status), () => undefined)));
    return rows.filter((row): row is ProcessRow => !!row);
  }
  if (process.platform === 'darwin') {
    return new Promise((resolve, reject) => {
      execFile('ps', ['-A', '-o', 'pid=,ppid=,rss='], (error, stdout) => error ? reject(error) : resolve(parsePsOutput(stdout)));
    });
  }
  return undefined;
}

/**
 * Starts sampling the memory of this process and its descendants, and returns a function that stops it. It starts the
 * run's clock and its counts again, so each run of a process that runs several records only its own. A sample that
 * fails is counted as missed, which can only lower the recorded peak. The log gets the first reading and each peak
 * that grew enough since the last one it got.
 */
export function startMemorySampler(): () => void {
  run = { originMs: performance.now(), memory: { samples: 0, missedSamples: 0, rssByteSeconds: 0, sampledMs: 0 }, cgroup: openCgroup() };
  if (process.env.MANKI_MEMORY_PROFILE === '1') {
    run.memory.profile = { roleByteSeconds: {}, samplingMs: 0, calls: [] };
    run.nextCallId = 1;
  }
  peakCliProcesses = cliProcesses;
  sampled = true;
  const state = run;
  let sampling = false;
  // A sample still running when the sampler stops changes nothing and logs nothing, so a local run's stdout ends with its result.
  let stopped = false;
  const sample = async (): Promise<void> => {
    if (stopped) return;
    const atMs = runOffsetMs();
    if (sampling) {
      state.last = addSample(state.memory, state.last, atMs);
      return;
    }
    sampling = true;
    try {
      const { profile } = state.memory;
      const calls = profile && new Map(cliCalls);
      const active = cliProcesses;
      const missedBefore = state.memory.missedSamples;
      const rows = await listProcesses();
      if (stopped) return;
      if (!rows) throw new Error('unsupported platform');
      const tree = treeRows(rows, process.pid);
      const bytes = tree.reduce((sum, row) => sum + row.rssBytes, 0);
      const first = state.memory.samples === 0;
      if (tree.length === 0) throw new Error('no process tree');
      const isPeak = bytes > (state.memory.peak?.treeBytes ?? 0);
      const commands = isPeak || profile ? await readCommands(tree.map(row => row.pid)) : undefined;
      if (stopped) return;
      const parents = new Map(tree.map(row => [row.pid, row.ppid]));
      const roleOf = (row: ProcessRow) => processRole(row.pid, commands!, parents);
      const summary = commands && roleSummary(tree, roleOf);
      if (profile && calls) profileProcesses(profile, atMs, tree, roleOf, calls, cliCalls);
      if (state.previousMs !== undefined) state.memory.maxGapMs = Math.max(state.memory.maxGapMs ?? 0, atMs - state.previousMs);
      state.previousMs = atMs;
      const last = addSample(state.memory, state.last, atMs, bytes, summary?.roles);
      // A tick missed during the listing ends the interval this sample would start.
      state.last = state.memory.missedSamples === missedBefore ? last : undefined;
      sampleGroup(state.cgroup);
      if (isPeak && summary) {
        const { heapUsed, external } = process.memoryUsage();
        state.memory.peak = {
          atMs, treeBytes: bytes, processes: tree.length, cliProcesses: active,
          ...summary,
          heapBytes: heapUsed, externalBytes: external,
        };
        logPeak(state, first);
        if (profile && process.platform === 'linux') {
          const reading = await proportionalMemory(atMs, tree);
          if (!stopped) profile.proportional = reading;
        }
      }
    } catch {
      if (!stopped) state.last = addSample(state.memory, state.last, atMs);
    } finally {
      if (!stopped && state.memory.profile) state.memory.profile.samplingMs += runOffsetMs() - atMs;
      sampling = false;
    }
  };
  void sample();
  const timer = setInterval(() => void sample(), SAMPLE_INTERVAL_MS);
  timer.unref();
  return () => {
    stopped = true;
    state.nextCallId = undefined;
    clearInterval(timer);
  };
}

function logPeak(state: RunState, first: boolean): void {
  const peak = state.memory.peak!;
  const { logged } = state;
  if (!first && logged && (peak.treeBytes < logged.bytes * LOG_GROWTH_RATIO || peak.treeBytes - logged.bytes < LOG_GROWTH_BYTES || peak.atMs - logged.atMs < LOG_INTERVAL_MS)) return;
  state.logged = { atMs: peak.atMs, bytes: peak.treeBytes };
  const cgroup = cgroupNow();
  const group = cgroup?.scope === 'none' || cgroup?.startBytes === undefined ? undefined
    : `cgroup ${formatMemory(first ? cgroup.startBytes : cgroup.peakSampledBytes ?? cgroup.startBytes)}${cgroup.limitBytes ? ` of ${formatMemory(cgroup.limitBytes)}` : ''} (${cgroup.scope})`;
  const processes = `${formatMemory(peak.treeBytes)} in ${peak.processes} ${peak.processes === 1 ? 'process' : 'processes'}`;
  core.info(first
    ? `Memory at start: ${[processes, group].filter(Boolean).join(' · ')}`
    : `Memory high-water at ${formatDuration(peak.atMs)}: ${[`${processes}, ${peak.cliProcesses} model CLIs (${formatRoles(peak.roles)})`, group].filter(Boolean).join(' · ')}`);
}

/** Lists each role's memory, such as `main 310 MiB, cli 1.8 GiB in 5`. */
function formatRoles(roles: RunMemoryPeak['roles']): string {
  return ROLES.flatMap(role => {
    const sum = roles[role];
    return sum ? [`${role} ${formatMemory(sum.bytes)}${sum.count > 1 ? ` in ${sum.count}` : ''}`] : [];
  }).join(', ');
}

/** Keep the CLI launches of one recorded call together, including a provider's internal retries. */
export function profileCall<T>(send: (callId?: number) => T): T {
  if (run.nextCallId === undefined) return send();
  const id = run.nextCallId++;
  return currentCall.run(id, () => send(id));
}

/** Record how long the review had to wait for analysis after planning and setup. */
export function recordAnalysis(analysis: MemoryProfile['analysis']): void {
  if (run.memory.profile) run.memory.profile.analysis = analysis;
}

export function recordCheckSchedule(schedule: MemoryProfile['checkSchedule']): void {
  if (run.memory.profile) run.memory.profile.checkSchedule = schedule;
}

/** A fallback can mean the runner lacks the relay or the broker failed to acknowledge a registration. */
export function recordToolSession(shared: boolean, ms: number): void {
  const profile = run.memory.profile;
  if (!profile) return;
  const counts = profile.toolSessions ??= { shared: 0, fallback: 0, registrationMs: 0 };
  counts[shared ? 'shared' : 'fallback']++;
  counts.registrationMs += Math.round(ms);
}

/** Collect the numeric search readings before the private call directory goes away. */
export function collectSearchProfile(file: string): void {
  const profile = run.memory.profile;
  const callId = currentCall.getStore();
  if (!profile || !callId) return;
  try {
    if (statSync(file).size > MAX_SEARCH_PROFILE_BYTES) return;
    const origin = performance.timeOrigin + run.originMs;
    const searches = profile.searches ??= [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (searches.length >= MAX_PROFILED_SEARCHES) break;
      if (!/^\d+(,\d+){5,6}$/.test(line)) continue;
      const numbers = line.split(',').map(Number);
      if (!numbers.every(Number.isSafeInteger)) continue;
      const [start, elapsedMs, queueMs, files, bytes, workerPeakBytes, sharedScan] = numbers;
      searches.push({ callId, startMs: Math.max(0, Math.round(start - origin)), elapsedMs, queueMs, files, bytes,
        ...(workerPeakBytes && { workerPeakBytes }), ...(sharedScan && { sharedScan }) });
    }
  } catch {
    // Calls without a structural search write no file.
  }
}

/** Counts one model CLI process as running, and returns the function that counts it as ended. Calling that twice counts once. */
export function trackCliProcess(pid?: number): () => void {
  cliProcesses += 1;
  peakCliProcesses = Math.max(peakCliProcesses, cliProcesses);
  const untrack = trackChildProcess(pid, 'cli');
  const callId = currentCall.getStore();
  const entry = callId === undefined ? undefined : { callId };
  if (pid !== undefined && entry) cliCalls.set(pid, entry);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    cliProcesses -= 1;
    if (pid !== undefined && entry && cliCalls.get(pid) === entry) cliCalls.delete(pid);
    untrack();
  };
}

/**
 * Records the time from the start of this workflow run until Manki started. It covers the wait for a runner and the
 * job's steps before Manki. A run that cannot be read within ten seconds leaves the time unrecorded, and the promise
 * never rejects.
 */
export async function recordQueueWait(octokit: Octokit): Promise<void> {
  try {
    const { owner, repo } = github.context.repo;
    const { data } = await octokit.rest.actions.getWorkflowRun({ owner, repo, run_id: github.context.runId, request: { signal: AbortSignal.timeout(RUN_LOOKUP_TIMEOUT_MS), retries: 0 } });
    // A re-run keeps `created_at` of the first attempt.
    const queuedAt = Date.parse(data.run_started_at ?? data.created_at);
    const startedAt = Date.now() - process.uptime() * 1000;
    if (Number.isFinite(queuedAt)) queuedMs = Math.max(0, Math.round(startedAt - queuedAt));
  } catch (error) {
    core.info(`Could not read when this workflow run started, so the time until Manki started is not recorded: ${error instanceof Error ? error.message : error}`);
  }
}

/** Returns the runner this process is on and what the run has taken from it so far. */
export function runnerDiagnostics(): RoundRunner {
  const memoryBytes = os.totalmem();
  const limit = process.constrainedMemory();
  // The record is posted with the review, so it holds nothing that names a self-hosted machine, such as `RUNNER_NAME`.
  const environment = process.env.RUNNER_ENVIRONMENT;
  return {
    ...(environment && { environment }),
    os: process.platform,
    arch: process.arch,
    cpus: os.availableParallelism(),
    memoryBytes,
    // Without a limit the value is 0 or far above the machine's memory.
    ...(limit > 0 && limit < memoryBytes && { memoryLimitBytes: limit }),
    ...(queuedMs !== undefined && { queuedMs }),
    ...(run.memory.peak && { peakMemoryBytes: run.memory.peak.treeBytes }),
    peakCliProcesses,
    ...(sampled && { memory: runMemory() }),
  };
}

function runMemory(): RunMemory {
  const cgroup = cgroupNow();
  return { ...structuredClone(run.memory), ...(cgroup && { cgroup }) };
}

function formatMemory(bytes: number): string {
  return bytes >= GIB ? `${(bytes / GIB).toFixed(1)} GiB` : `${Math.round(bytes / MIB)} MiB`;
}

/**
 * Returns one line on `runner`: its kind, the time from the run's start until Manki started, and the peak memory against
 * the memory the run may use.
 * `detailed` adds the CPU count, the most model CLI processes at once, each role's memory at the peak and the cgroup's peak.
 */
export function formatRunner(runner: RoundRunner, detailed = false): string {
  const available = runner.memoryLimitBytes ?? runner.memoryBytes;
  const cgroup = runner.memory?.cgroup;
  const parts = [
    runner.environment ?? runner.os,
    runner.queuedMs !== undefined && `started after ${formatDuration(runner.queuedMs)}`,
    runner.peakMemoryBytes !== undefined ? `peak memory ${formatMemory(runner.peakMemoryBytes)} of ${formatMemory(available)}` : `${formatMemory(available)} memory`,
    detailed && `${runner.cpus} ${runner.cpus === 1 ? 'CPU' : 'CPUs'}`,
    detailed && `up to ${runner.peakCliProcesses} model CLI ${runner.peakCliProcesses === 1 ? 'process' : 'processes'} at once`,
    detailed && runner.memory?.peak && `at peak ${formatRoles(runner.memory.peak.roles)}`,
    detailed && cgroup?.peakBytes !== undefined && `cgroup peak ${formatMemory(cgroup.peakBytes)}${cgroup.limitBytes ? ` of ${formatMemory(cgroup.limitBytes)}` : ''}`,
    detailed && cgroup?.events?.oomKill && `oom_kill ${cgroup.events.oomKill}`,
  ].filter((part): part is string => !!part);
  return `Runner: ${parts.join(' · ')}`;
}
