import * as core from '@actions/core';
import * as github from '@actions/github';
import { spawn } from 'child_process';
import { once } from 'events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { CheckSchedule } from './check-schedule';
import { trackChildProcess } from './child-processes';
import { MCP_SERVER_COMMAND } from './mcp-server';
import { peakResidentBytes, profileProcesses, proportionalMemory } from './memory-profile';
import { recordCalls, withModelFallback } from './providers/instrumentation';
import { LLMCall, RefusalError } from './providers/types';
import {
  addSample, cgroupOf, cgroupSummary, collectSearchProfile, commandRole, formatRunner, parseProcStatus, parsePsOutput, processRole, readCgroup, recordAnalysis, recordQueueWait, roleSummary, runnerDiagnostics,
  profileCall, recordToolSession, startMemorySampler, trackCliProcess, treeMemoryBytes,
} from './run-diagnostics';
import { fakeClient } from './test-utils';
import { STEP_HOOK_COMMAND } from './tool-steps';
import { MemoryProfile, ProcessRole, RoundRunner, RunMemory } from './types';

jest.mock('@actions/core', () => ({ info: jest.fn() }));
jest.mock('@actions/github', () => ({ context: { repo: { owner: 'owner', repo: 'repo' }, runId: 7 } }));

type Octokit = ReturnType<typeof github.getOctokit>;

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

function octokitWithRun(getWorkflowRun: jest.Mock): Octokit {
  return { rest: { actions: { getWorkflowRun } } } as unknown as Octokit;
}

describe('treeMemoryBytes', () => {
  const rows = [
    { pid: 1, ppid: 0, rssBytes: 1 },
    { pid: 10, ppid: 1, rssBytes: 100 },
    { pid: 11, ppid: 10, rssBytes: 20 },
    { pid: 12, ppid: 11, rssBytes: 3 },
    { pid: 20, ppid: 1, rssBytes: 5000 },
  ];

  it('sums a process and all its descendants, and nothing beside or above it', () => {
    expect(treeMemoryBytes(rows, 10)).toBe(123);
    expect(treeMemoryBytes(rows, 12)).toBe(3);
    expect(treeMemoryBytes(rows, 99)).toBe(0);
  });

  it('counts each process once when a reused pid makes the parents loop', () => {
    expect(treeMemoryBytes([{ pid: 1, ppid: 2, rssBytes: 4 }, { pid: 2, ppid: 1, rssBytes: 8 }], 1)).toBe(12);
  });
});

describe('process roles', () => {
  it('tells the helpers of Manki by their own script or by the subcommand of `index.js` or of its own script, and git by its program', () => {
    const node = '/usr/bin/node';
    expect(commandRole([node, '/opt/action/dist/mcp-server.js', '/work', '--file-tools'])).toBe('mcp');
    expect(commandRole([node, '/opt/action/dist/tool-broker.js', '/tmp/session'])).toBe('mcp');
    expect(commandRole(['/tmp/session/manki-stdio', '/tmp/session/id'])).toBe('mcp');
    expect(commandRole([node, '--max-semi-space-size=1', '/opt/action/dist/search-worker.js'])).toBe('search');
    expect(commandRole([node, '/opt/action/dist/step-hook.js', '/tmp/steps', '30'])).toBe('hook');
    expect(commandRole([node, '--max-semi-space-size=1', '/opt/action/dist/search-worker.js'])).toBe('search');
    expect(commandRole([node, '/opt/action/dist/index.js', MCP_SERVER_COMMAND, '/work'])).toBe('mcp');
    expect(commandRole([node, '/opt/action/dist/index.js', STEP_HOOK_COMMAND, '/tmp/steps', '30'])).toBe('hook');
    // Manki starts its helpers with its own script, which is the `manki` bin link in a local run.
    expect(commandRole([node, process.argv[1], MCP_SERVER_COMMAND, '/work'])).toBe('mcp');
    expect(['git', '/usr/bin/git', '/usr/lib/git-core/git-remote-https'].map(git => commandRole([git, 'fetch']))).toEqual(['git', 'git', 'git']);
    // A subcommand of another script, a path that only holds a helper's name and anything unreadable are other.
    expect(commandRole([node, '/opt/other.js', MCP_SERVER_COMMAND])).toBe('other');
    expect(commandRole([node, '/work/mcp-server.js.bak'])).toBe('other');
    expect(commandRole(['/usr/bin/gitleaks', 'detect'])).toBe('other');
    expect(commandRole([])).toBe('other');
  });

  it('gives a process without a role of its own the role of its nearest ancestor that has one', () => {
    const node = '/usr/bin/node';
    // A CLI's Node wrapper started the native binary, which started an MCP server, which started a search and a search worker.
    const [cli, native, mcp, search, git, stray, worker] = [900_001, 900_002, 900_003, 900_004, 900_005, 900_006, 900_007];
    const parents = new Map([[cli, process.pid], [native, cli], [mcp, native], [search, mcp], [git, native], [stray, process.pid], [worker, mcp]]);
    const commands = new Map([[native, ['/opt/codex/codex', 'exec']], [mcp, [node, '/opt/action/dist/mcp-server.js', '/work']], [search, ['rg', 'needle']], [git, ['git', 'status']], [stray, ['ps']], [worker, [node, '--max-semi-space-size=1', '/opt/action/dist/search-worker.js']]]);
    const endCli = trackChildProcess(cli, 'cli');
    try {
      expect([process.pid, cli, native, mcp, search, git, stray, worker].map(pid => processRole(pid, commands, parents))).toEqual(['main', 'cli', 'cli', 'mcp', 'mcp', 'git', 'other', 'search']);
    } finally {
      endCli();
    }
    // Parents that loop through a reused pid end the search.
    expect(processRole(native, commands, new Map([[native, mcp + 10], [mcp + 10, native]]))).toBe('other');
  });

  it('sums each role and keeps the largest single process', async () => {
    const rows = [{ pid: 1, ppid: 0, rssBytes: 300 }, { pid: 2, ppid: 1, rssBytes: 500 }, { pid: 3, ppid: 1, rssBytes: 200 }, { pid: 4, ppid: 2, rssBytes: 40 }];
    const roles = new Map<number, ProcessRole>([[1, 'main'], [2, 'cli'], [3, 'cli'], [4, 'other']]);
    expect(roleSummary(rows, row => roles.get(row.pid)!)).toEqual({
      roles: { main: { count: 1, bytes: 300 }, cli: { count: 2, bytes: 700 }, other: { count: 1, bytes: 40 } },
      largest: { role: 'cli', bytes: 500 },
    });
    const profile: MemoryProfile = { roleByteSeconds: {}, calls: [], samplingMs: 0 };
    const before = new Map([[2, { callId: 41 }], [3, { callId: 42 }]]);
    const after = new Map(before);
    after.set(3, { callId: 43 });
    profileProcesses(profile, 15, rows, row => roles.get(row.pid)!, before, after);
    expect(profile.largest).toEqual({ role: 'cli', bytes: 500, atMs: 15, callId: 41 });
    expect(profile.calls).toEqual([{ callId: 41, bytes: 540, atMs: 15, processes: 2 }]);
    after.delete(2);
    profileProcesses(profile, 25, rows, row => roles.get(row.pid)!, before, after);
    expect(profile.calls).toHaveLength(1);
    for (let id = 100; id < 300; id++) {
      const calls = new Map([[2, { callId: id }]]);
      profileProcesses(profile, id, [{ ...rows[1], rssBytes: 600 + id }], () => 'cli', calls, calls);
    }
    expect(profile.calls).toHaveLength(128);
    expect(profile.calls[0].callId).toBe(299);

    const proc = mkdtempSync(join(tmpdir(), 'smaps-'));
    mkdirSync(join(proc, '1'));
    writeFileSync(join(proc, '1/stat'), `1 (test ) name) S ${'0 '.repeat(18)}222 0`);
    writeFileSync(join(proc, '1/smaps_rollup'), 'Rss: 12 kB\nPss:  8 kB\nPss_Anon: 7 kB\n');
    expect(await proportionalMemory(42, rows, proc)).toEqual({ atMs: 42, bytes: 8192, read: 1, missing: 3 });

    writeFileSync(join(proc, 'status'), 'Name:\tnode\nVmPeak:\t  90 kB\nVmHWM:\t  12 kB\nVmRSS:\t  10 kB\n');
    expect(peakResidentBytes(join(proc, 'status'))).toBe(12288);
    const usage = jest.spyOn(process, 'resourceUsage').mockReturnValue({ ...process.resourceUsage(), maxRSS: 7 });
    expect(peakResidentBytes(join(proc, 'missing'))).toBe(7168);
    usage.mockRestore();
  });
});

describe('addSample', () => {
  it('sums memory over time between consecutive samples, and leaves out both intervals next to a missed one', () => {
    const memory: RunMemory = { samples: 0, missedSamples: 0, rssByteSeconds: 0, sampledMs: 0 };
    let last = addSample(memory, undefined, 0, 100 * MIB);
    last = addSample(memory, last, 2000, 300 * MIB);
    last = addSample(memory, last, 4000);
    last = addSample(memory, last, 6000, 500 * MIB);
    last = addSample(memory, last, 7000, 700 * MIB);
    expect(memory).toEqual({ samples: 4, missedSamples: 1, sampledMs: 3000, rssByteSeconds: 200 * MIB * 2 + 600 * MIB });
    expect(last).toEqual({ atMs: 7000, bytes: 700 * MIB });
    memory.profile = { roleByteSeconds: {}, calls: [], samplingMs: 0 };
    last = addSample(memory, undefined, 0, 400, { cli: { count: 1, bytes: 400 } });
    last = addSample(memory, last, 1500, 800, { main: { count: 1, bytes: 800 } });
    last = addSample(memory, last, 3500);
    addSample(memory, last, 4500, 1800, { cli: { count: 1, bytes: 1800 } });
    expect(memory.profile.roleByteSeconds).toEqual({ cli: 300, main: 600 });
  });
});

describe('cgroups', () => {
  const group = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), 'cgroup-'));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    return dir;
  };
  const events = (oomKill: number, max: number) => `low 0\nhigh 0\nmax ${max}\noom ${oomKill}\noom_kill ${oomKill}\noom_group_kill 0\n`;

  it('reads the memory files, with no limit for `max` and an unreadable file named as missing', () => {
    expect(readCgroup(group({ 'memory.current': '1048576\n', 'memory.max': '2147483648\n', 'memory.peak': '4194304\n', 'memory.events': events(1, 3) }))).toEqual({
      current: MIB, max: 2 * GIB, peak: 4 * MIB, events: { low: 0, high: 0, max: 3, oom: 1, oom_kill: 1, oom_group_kill: 0 }, missing: [],
    });
    expect(readCgroup(group({ 'memory.current': '5\n', 'memory.max': 'max\n', 'memory.peak': 'garbled' }))).toEqual({ current: 5, missing: ['memory.peak', 'memory.events'] });
  });

  it('finds the group of this process, or the root a container mounts, and nothing without a memory controller', () => {
    const root = group({ 'memory.current': '7' });
    mkdirSync(join(root, 'runner.service'));
    writeFileSync(join(root, 'runner.service', 'memory.current'), '9');
    expect(cgroupOf('0::/runner.service\n', root)).toEqual({ dir: join(root, 'runner.service'), scope: 'nested' });
    expect(cgroupOf('0::/\n', root)).toEqual({ dir: root, scope: 'root' });
    // Without a namespace of its own, a container sees the host's path, which its mount does not hold.
    expect(cgroupOf('0::/docker/abc\n', root)).toEqual({ dir: root, scope: 'root' });
    expect(cgroupOf('0::/\n', group({}))).toBeUndefined();
    // cgroup v1 only.
    expect(cgroupOf('4:memory:/user.slice\n', root)).toBeUndefined();
  });

  it('gives the rise of each counter during the run, the peak before it, and every file missing at either reading', () => {
    const start = { current: 2 * GIB, max: 30 * GIB, peak: 9 * GIB, events: { high: 0, max: 1, oom: 0, oom_kill: 0 }, missing: [] };
    const end = { current: 3 * GIB, max: 30 * GIB, peak: 9 * GIB, events: { high: 0, max: 4, oom: 1, oom_kill: 1 }, missing: [] };
    expect(cgroupSummary(start, end, 'nested', 5 * GIB)).toEqual({
      scope: 'nested', limitBytes: 30 * GIB, startBytes: 2 * GIB, peakSampledBytes: 5 * GIB, peakBytes: 9 * GIB, peakAtStartBytes: 9 * GIB, events: { max: 3, oom: 1, oomKill: 1 },
    });
    // A counter read only once gives no rise, and a file missing at either reading is named once.
    expect(cgroupSummary({ current: GIB, missing: ['memory.events', 'memory.peak'] }, { missing: ['memory.current', 'memory.events'], events: { oom_kill: 2 } }, 'root')).toEqual({
      scope: 'root', startBytes: GIB, missing: ['memory.current', 'memory.peak', 'memory.events'],
    });
  });
});

describe('process listings', () => {
  it('reads the parent and the resident memory from a /proc status file', () => {
    expect(parseProcStatus(42, 'Name:\tnode\nPid:\t42\nPPid:\t7\nVmPeak:\t  900 kB\nVmRSS:\t   2048 kB\n')).toEqual({ pid: 42, ppid: 7, rssBytes: 2048 * 1024 });
    // A kernel thread holds no memory of its own.
    expect(parseProcStatus(2, 'Name:\tkthreadd\nPid:\t2\nPPid:\t0\n')).toBeUndefined();
  });

  it('reads pid, parent and KiB from ps output and skips other lines', () => {
    expect(parsePsOutput('    1     0   9216\n  501   1 1024\n\nPID PPID RSS\n')).toEqual([
      { pid: 1, ppid: 0, rssBytes: 9216 * 1024 },
      { pid: 501, ppid: 1, rssBytes: 1024 * 1024 },
    ]);
  });
});

describe('run diagnostics', () => {
  const env = { ...process.env };

  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  it('records the peak of model CLI processes running at once, ending each one once', () => {
    const before = runnerDiagnostics().peakCliProcesses;
    const ends = [trackCliProcess(), trackCliProcess(), trackCliProcess()];
    ends[0]();
    ends[0]();
    trackCliProcess()();
    ends.slice(1).forEach(end => end());
    expect(runnerDiagnostics().peakCliProcesses).toBe(Math.max(before, 3));
    // Ending the first twice must not hide a running process from the next peak.
    const more = [trackCliProcess(), trackCliProcess(), trackCliProcess(), trackCliProcess()];
    expect(runnerDiagnostics().peakCliProcesses).toBe(Math.max(before, 4));
    more.forEach(end => end());
  });

  it('describes the runner without its name, with the memory limit only when it is below the machine memory', () => {
    process.env.RUNNER_ENVIRONMENT = 'self-hosted';
    process.env.RUNNER_NAME = 'light-1';
    const limit = jest.spyOn(process, 'constrainedMemory').mockReturnValue(2 * GIB);
    expect(runnerDiagnostics()).toMatchObject({ environment: 'self-hosted', os: process.platform, arch: process.arch, memoryLimitBytes: 2 * GIB });
    // The record is public with the review, so the name of a self-hosted machine stays out of it.
    expect(JSON.stringify(runnerDiagnostics())).not.toContain('light-1');
    expect(runnerDiagnostics().cpus).toBeGreaterThan(0);
    expect(runnerDiagnostics().memoryBytes).toBeGreaterThan(2 * GIB);

    delete process.env.RUNNER_ENVIRONMENT;
    delete process.env.RUNNER_NAME;
    for (const unlimited of [0, Number.MAX_SAFE_INTEGER]) {
      limit.mockReturnValue(unlimited);
      const runner = runnerDiagnostics();
      expect(runner).not.toHaveProperty('memoryLimitBytes');
      expect(runner).not.toHaveProperty('environment');
    }
  });

  it('records the time from the start of the workflow run, and leaves it out when the run cannot be read', async () => {
    const failing = jest.fn().mockRejectedValue(new Error('Resource not accessible by integration'));
    await recordQueueWait(octokitWithRun(failing));
    expect(runnerDiagnostics()).not.toHaveProperty('queuedMs');
    expect(jest.mocked(core.info)).toHaveBeenCalledWith(expect.stringContaining('Resource not accessible by integration'));
    // A caller may leave the lookup running, so it never rejects, also when the repository of the run is unknown.
    const { repo } = github.context;
    Object.defineProperty(github.context, 'repo', { configurable: true, get: () => { throw new Error('context.repo requires a GITHUB_REPOSITORY environment variable'); } });
    await expect(recordQueueWait(octokitWithRun(failing))).resolves.toBeUndefined();
    Object.defineProperty(github.context, 'repo', { configurable: true, value: repo });
    expect(runnerDiagnostics()).not.toHaveProperty('queuedMs');

    const started = Date.now() - process.uptime() * 1000;
    // A re-run keeps the first attempt's `created_at`, so the time counts from `run_started_at`.
    const getWorkflowRun = jest.fn().mockResolvedValue({ data: { created_at: new Date(started - 3_600_000).toISOString(), run_started_at: new Date(started - 90_000).toISOString() } });
    await recordQueueWait(octokitWithRun(getWorkflowRun));
    // The lookup carries a time limit and is not tried again, so a stalled API cannot keep the run open past it.
    expect(getWorkflowRun).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo', run_id: 7, request: { signal: expect.any(AbortSignal), retries: 0 } });
    const { queuedMs } = runnerDiagnostics();
    expect(queuedMs).toBeGreaterThan(88_000);
    expect(queuedMs).toBeLessThan(92_000);

    // A clock ahead of GitHub's never gives a negative time.
    await recordQueueWait(octokitWithRun(jest.fn().mockResolvedValue({ data: { created_at: new Date(Date.now() + 60_000).toISOString() } })));
    expect(runnerDiagnostics().queuedMs).toBe(0);
  });

  const sampled = process.platform === 'linux' || process.platform === 'darwin' ? it : it.skip;
  sampled('samples the memory of this process tree, with the role of each process at the peak and nothing that names one', async () => {
    expect(runnerDiagnostics()).not.toHaveProperty('peakMemoryBytes');
    expect(runnerDiagnostics()).not.toHaveProperty('memory');
    const dist = mkdtempSync(join(tmpdir(), 'dist-'));
    const idle = 'process.stdout.write("ready"); setTimeout(() => {}, 20000)';
    writeFileSync(join(dist, 'mcp-server.js'), idle);
    const secret = 'secret-search-string';
    const children = [
      spawn(process.execPath, ['-e', idle, secret]),
      spawn(process.execPath, [join(dist, 'mcp-server.js'), '/work', secret]),
      spawn(process.execPath, ['-e', idle]),
      spawn(process.execPath, ['-e', idle]),
    ];
    // An analyzer that ends after its pid went to a model CLI leaves the CLI counted.
    const endAnalyzer = trackChildProcess(children[0].pid, 'analyzer');
    const endCli = trackCliProcess(children[0].pid);
    endAnalyzer();
    const endOther = trackChildProcess(children[2].pid, 'analyzer');
    endOther();
    endOther();
    const endKept = trackChildProcess(children[3].pid, 'analyzer');
    // A child that wrote runs its own script, so its command line is no longer the one it was forked with.
    await Promise.all(children.map(child => once(child.stdout, 'data')));
    jest.mocked(core.info).mockClear();
    const env = jest.replaceProperty(process, 'env', { ...process.env, MANKI_MEMORY_PROFILE: '1', MANKI_CHECK_SCHEDULE: undefined });
    const stop = startMemorySampler();
    try {
      expect([profileCall(id => id), profileCall(id => id)]).toEqual([1, 2]);
      const analysis = { mode: 'worker' as const, durationMs: 160, waitMs: 4, parentBytes: 3000, workerPeakBytes: 1200 };
      recordAnalysis(analysis);
      expect(runnerDiagnostics().memory?.profile?.analysis).toEqual(analysis);
      const file = join(dist, 'profile');
      writeFileSync(file, secret + '\n' + Date.now() + ',20,2,3,94,1200,92\n' + (Date.now() + ',20,2,3,94,1200\n').repeat(150));
      profileCall(() => collectSearchProfile(file));
      recordToolSession(true, 1.2);
      recordToolSession(false, 4);
      expect(runnerDiagnostics().memory?.profile?.toolSessions).toEqual({ shared: 1, fallback: 1, registrationMs: 5 });
      expect(runnerDiagnostics().memory?.profile?.searches).toHaveLength(128);
      expect(runnerDiagnostics().memory?.profile?.searches?.[0]).toMatchObject({ callId: 3, elapsedMs: 20, queueMs: 2, files: 3, bytes: 94, workerPeakBytes: 1200, sharedScan: 92 });
      expect(runnerDiagnostics().memory?.profile?.searches?.[1]).not.toHaveProperty('sharedScan');
      const calls: LLMCall[] = [];
      const label = { stage: 'claim_check' };
      const schedule = new CheckSchedule();
      await schedule.wrap('claim_check', withModelFallback(
        recordCalls(fakeClient(() => new RefusalError('refused', 'policy')), label, calls),
        recordCalls(fakeClient(() => '[]'), { ...label, fallback: true }, calls),
        () => {},
      )).sendMessage('', '');
      schedule.finish();
      const stored = runnerDiagnostics().memory?.profile?.checkSchedule;
      expect(stored).toMatchObject({ mode: 'shadow', eligible: 1, answered: 1 });
      expect(calls.map(c => c.callId)).toEqual([expect.any(Number), expect.any(Number)]);
      expect(stored?.checks[0].callIds).toEqual(calls.map(c => c.callId));
      for (let i = 0; i < 100 && !runnerDiagnostics().memory?.peak; i++) await new Promise(resolve => setTimeout(resolve, 50));
    } finally {
      stop();
      env.restore();
      endCli();
      endKept();
      children.forEach(child => child.kill());
    }
    const runner = runnerDiagnostics();
    // At least this Node process, and less than the machine holds.
    expect(runner.peakMemoryBytes).toBeGreaterThan(10 * MIB);
    expect(runner.peakMemoryBytes).toBeLessThan(runner.memoryBytes);
    const { memory } = runner;
    expect(memory?.samples).toBeGreaterThanOrEqual(1);
    expect(memory?.profile?.largest?.bytes).toBeGreaterThan(0);
    expect(memory?.peak).toMatchObject({ treeBytes: runner.peakMemoryBytes, cliProcesses: 1, heapBytes: expect.any(Number), externalBytes: expect.any(Number) });
    expect(memory?.peak?.roles).toMatchObject({ main: { count: 1 }, cli: { count: 1 }, mcp: { count: 1 }, analyzer: { count: 1 } });
    // The child whose analyzer ended, and on macOS the `ps` of the sample itself.
    expect(memory?.peak?.roles.other?.count).toBeGreaterThanOrEqual(1);
    expect(memory?.peak?.processes).toBeGreaterThanOrEqual(5);
    if (process.platform !== 'linux') expect(memory).not.toHaveProperty('cgroup');
    const text = JSON.stringify(runner);
    // No pid is kept, as a key or as a value. A pid can still match digits inside a byte count, so values are compared whole.
    for (const leak of [secret, dist, 'pid']) expect(text).not.toContain(leak);
    expect(text).not.toMatch(new RegExp(`[:,\\[]${children[0].pid}[,}\\]]`));
    expect(jest.mocked(core.info)).toHaveBeenCalledWith(expect.stringMatching(/^Memory at start: [\d.]+ [MG]iB in \d+ processes/));
    expect(jest.mocked(core.info).mock.calls.join('\n')).not.toContain(secret);

    // A sample still running when the sampler stops leaves the run unchanged and logs nothing.
    jest.mocked(core.info).mockClear();
    startMemorySampler()();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(runnerDiagnostics().memory).toMatchObject({ samples: 0, missedSamples: 0 });
    expect(runnerDiagnostics()).not.toHaveProperty('peakMemoryBytes');
    expect(jest.mocked(core.info)).not.toHaveBeenCalled();
  });
});

describe('formatRunner', () => {
  const runner: RoundRunner = { environment: 'self-hosted', os: 'linux', arch: 'x64', cpus: 4, memoryBytes: 64 * GIB, memoryLimitBytes: 2 * GIB, queuedMs: 663_000, peakMemoryBytes: 1.9 * GIB, peakCliProcesses: 6 };

  it('shows the kind, the time until Manki started and the peak memory against the limit', () => {
    expect(formatRunner(runner)).toBe('Runner: self-hosted · started after 11m 3s · peak memory 1.9 GiB of 2.0 GiB');
    expect(formatRunner(runner, true)).toBe('Runner: self-hosted · started after 11m 3s · peak memory 1.9 GiB of 2.0 GiB · 4 CPUs · up to 6 model CLI processes at once');
    expect(formatRunner({ ...runner, queuedMs: 11_112_000 })).toBe('Runner: self-hosted · started after 3h 5m · peak memory 1.9 GiB of 2.0 GiB');
  });

  it('adds the memory of each role at the peak and the cgroup peak to the detailed line only', () => {
    const memory: RunMemory = {
      samples: 90, missedSamples: 0, rssByteSeconds: 0, sampledMs: 0,
      peak: { atMs: 60_000, treeBytes: 1.9 * GIB, processes: 12, cliProcesses: 5, roles: { main: { count: 1, bytes: 310 * MIB }, cli: { count: 5, bytes: 1.2 * GIB } }, largest: { role: 'cli', bytes: 400 * MIB }, heapBytes: 0, externalBytes: 0 },
      cgroup: { scope: 'nested', limitBytes: 30 * GIB, peakBytes: 2.5 * GIB, events: { oomKill: 1 } },
    };
    expect(formatRunner({ ...runner, memory })).toBe(formatRunner(runner));
    expect(formatRunner({ ...runner, memory }, true)).toBe(`${formatRunner(runner, true)} · at peak main 310 MiB, cli 1.2 GiB in 5 · cgroup peak 2.5 GiB of 30.0 GiB · oom_kill 1`);
  });

  it('falls back to the machine memory and leaves out what was not measured', () => {
    expect(formatRunner({ os: 'win32', arch: 'x64', cpus: 1, memoryBytes: 16 * GIB, peakCliProcesses: 1 }, true)).toBe('Runner: win32 · 16.0 GiB memory · 1 CPU · up to 1 model CLI process at once');
    expect(formatRunner({ ...runner, memoryLimitBytes: undefined, queuedMs: 0, peakMemoryBytes: 300 * MIB })).toBe('Runner: self-hosted · started after 0ms · peak memory 300 MiB of 64.0 GiB');
  });
});
