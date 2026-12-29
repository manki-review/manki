import { fork } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';

import * as core from '@actions/core';

import { trackChildProcess } from './child-processes';
import { processFolder } from './providers/cli-utils';
import { recordAnalysis } from './run-diagnostics';
import { listUsesOutsideDiff, NO_SECTION, NO_SIBLINGS, UsesOptions, UsesOutsideDiff } from './symbol-uses';
import { makeScratchDir } from './tool-install';
import { ParsedDiff } from './types';
import { workerEnv } from './worker-env';

export interface AnalysisRequest {
  workspace: string;
  diff: ParsedDiff;
  options: Omit<UsesOptions, 'loadApi'>;
}

const STARTUP_MS = 15_000;
// Without RUNNER_TEMP each worker would download the parser again. Setting it in this process would move its other caches.
const workerTemp = processFolder(() => makeScratchDir('symbols'));

interface Result {
  uses: UsesOutsideDiff;
  peakBytes: number;
}

function isResult(value: unknown): value is Result {
  const result = value as Partial<Result> | null;
  const uses = result?.uses;
  return !!uses && Number.isFinite(result?.peakBytes) && typeof uses.section === 'string'
    && typeof uses.finderSection === 'string' && typeof uses.readingSection === 'string'
    && Array.isArray(uses.siblings?.fields) && Array.isArray(uses.siblings?.implementations);
}

/** Finish only after the process has exited, even on a failed send, malformed reply or cancellation. */
function inChild(file: string, input: AnalysisRequest, signal: AbortSignal): Promise<Result | string> {
  return new Promise(resolve => {
    const child = fork(file, [], {
      env: { ...workerEnv(), RUNNER_TEMP: process.env.RUNNER_TEMP || workerTemp() },
      execArgv: [], serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const untrack = trackChildProcess(child.pid, 'symbols');
    let result: Result | undefined;
    let started = false;
    let failure: string | undefined;
    function fail(reason: string) {
      failure ??= reason;
      stop();
    }
    function stop() {
      if (child.pid !== undefined && !child.killed) child.kill('SIGKILL');
    }
    const timer = setTimeout(() => fail('startup exceeded 15 seconds'), STARTUP_MS);
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', () => fail(child.pid === undefined ? 'could not start' : 'worker communication failed'));
    // An inherited stream would bypass the writers that keep the output of `--json` clean and silence hold-out cases.
    for (const [input, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
      let rest = '';
      // `readline` also splits at U+2028 and U+2029, which would let text inside one command start a line of its own.
      input?.setEncoding('utf8').on('data', (chunk: string) => {
        const lines = (rest + chunk).split('\n');
        rest = lines.pop()!;
        for (const line of lines) output.write(`${line}\n`);
      }).on('end', () => { if (rest) output.write(`${rest}\n`); });
    }
    child.on('message', value => {
      if (signal.aborted || child.killed) return;
      if (!started && value === 'ready') {
        clearTimeout(timer);
        started = true;
        try {
          child.send(input, error => { if (error) fail('could not send the change'); });
        } catch {
          fail('could not send the change');
        }
      } else if (started && !result && isResult(value)) {
        result = value;
      } else {
        fail(started ? 'invalid reply' : 'invalid startup message');
      }
    });
    child.once('close', (code, killedBy) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      untrack();
      if (failure) resolve(failure);
      else if (killedBy) resolve(`terminated by ${killedBy}`);
      else if (code !== 0) resolve(`exit code ${code}`);
      else resolve(result ?? 'missing reply');
    });
  });
}

/** Start once alongside the planner. The round closes the analysis even if planning or routing throws. */
export class SymbolAnalysis {
  private readonly end = new AbortController();
  private running?: Promise<Result | undefined>;
  private started = 0;
  private durationMs = 0;
  private mode: 'inline' | 'worker' | 'fallback' = 'inline';
  private signal?: AbortSignal;

  constructor(private readonly file = join(__dirname, 'symbol-worker.js')) {}

  start(workspace: string | undefined, diff: ParsedDiff, options: UsesOptions, signal?: AbortSignal, deadline?: number): void {
    this.started = performance.now();
    this.signal = signal;
    const inline = async () => ({ uses: await listUsesOutsideDiff(workspace, diff, options), peakBytes: 0 });
    const run = async () => {
      if (!workspace || !existsSync(join(workspace, '.git')) || options.loadApi || process.env.MANKI_SYMBOL_WORKER === '0' || !existsSync(this.file)) return inline();
      const signals = [this.end.signal];
      if (signal) signals.push(signal);
      if (deadline !== undefined && Number.isFinite(deadline)) signals.push(AbortSignal.timeout(Math.min(2_147_483_647, Math.max(0, Math.ceil(deadline - Date.now())))));
      const until = AbortSignal.any(signals);
      const expired = () => until.aborted || (deadline !== undefined && deadline <= Date.now());
      if (expired()) return undefined;
      this.mode = 'worker';
      const output = await inChild(this.file, { workspace, diff, options }, until).catch(() => 'could not start');
      if (expired()) return undefined;
      if (typeof output !== 'string') return output;
      this.mode = 'fallback';
      core.warning(`The symbol worker failed (${output}). Listing uses outside the diff in this process.`);
      return inline();
    };
    this.running = run().finally(() => { this.durationMs = Math.round(performance.now() - this.started); });
  }

  /** Returns the listed uses. When the round's deadline ended the analysis, the result is empty with the reason in its record. */
  async read(): Promise<UsesOutsideDiff> {
    const start = performance.now();
    const result = await this.running;
    if (!result) {
      this.signal?.throwIfAborted();
      const failed = 'the round ran out of time';
      core.warning(`Skipped the list of uses outside the diff: ${failed}`);
      return { ...NO_SECTION, siblings: NO_SIBLINGS, record: { failed } };
    }
    recordAnalysis({ mode: this.mode, durationMs: this.durationMs, waitMs: Math.round(performance.now() - start),
      parentBytes: process.memoryUsage.rss(), ...(result.peakBytes && { workerPeakBytes: result.peakBytes }) });
    return result.uses;
  }

  async close(): Promise<void> {
    this.end.abort();
    await this.running;
  }
}
