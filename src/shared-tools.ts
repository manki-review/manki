import { AsyncLocalStorage } from 'async_hooks';
import { ChildProcess, execFile, fork } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { basename, isAbsolute, join } from 'path';
import { promisify } from 'util';

import * as core from '@actions/core';

import { trackChildProcess } from './child-processes';
import type { MankiCommand } from './providers/cli-utils';
import { recordToolSession } from './run-diagnostics';
import type { Acknowledgement, Registration } from './tool-broker';
import { makeScratchDir } from './tool-install';
import { STALE_TIMEOUT_MS } from './tool-steps';
import { workerEnv } from './worker-env';

const BROKER = join(__dirname, 'tool-broker.js');
const SOURCE = join(__dirname, 'tool-relay.c');
const current = new AsyncLocalStorage<Promise<ReviewTools | undefined>>();
const START_MS = 5000;

function unavailable(reason: string): void {
  core.warning(`Shared review tools are unavailable (${reason}). Using separate tool servers for this review.`);
}

interface Session {
  command: MankiCommand;
  close(): Promise<boolean>;
}

class ReviewTools {
  private child?: ChildProcess;
  private exited?: Promise<void>;
  private readonly pending = new Map<string, (ok: boolean) => void>();
  private stopped = false;
  private warned = false;

  constructor(private readonly dir: string, private readonly relay: string) {}

  private start(): ChildProcess {
    const child = fork(BROKER, [this.dir], {
      cwd: this.dir, env: workerEnv(), execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced',
    });
    const untrack = trackChildProcess(child.pid, 'mcp');
    const failed = () => {
      this.stopped = true;
      for (const finish of this.pending.values()) finish(false);
    };
    child.on('error', failed);
    child.on('message', ({ id, action, ok }: Acknowledgement) => this.pending.get(action + id)?.(ok));
    // A parent-initiated IPC disconnect can leave a fork without a close event. A failed spawn has no exit.
    this.exited = new Promise(resolve => child.once(child.pid === undefined ? 'close' : 'exit', () => {
      untrack();
      failed();
      resolve();
    }));
    return child;
  }

  private request(message: Registration, signal?: AbortSignal): Promise<boolean> {
    if (this.stopped || (message.action === 'open' && signal?.aborted)) return Promise.resolve(false);
    return new Promise(resolve => {
      const key = message.action + message.id;
      const cancel = () => finish(false);
      // Another session may be unpacking a dependency. A completed CLI still needs a real acknowledgement.
      const timer = setTimeout(cancel, message.action === 'open' ? START_MS : STALE_TIMEOUT_MS);
      const finish = (ok: boolean) => {
        this.pending.delete(key);
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        resolve(ok);
      };
      this.pending.set(key, finish);
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        this.child ??= this.start();
        this.child.send(message, error => { if (error) cancel(); });
        if (signal?.aborted) cancel();
      } catch {
        cancel();
      }
    });
  }

  async open(args: string[], signal?: AbortSignal): Promise<Session | undefined> {
    const id = randomUUID();
    const close = () => this.request({ action: 'close', id }, signal);
    if (!await this.request({ action: 'open', id, args }, signal)) {
      void close();
      if (!this.warned && !signal?.aborted) {
        this.warned = true;
        core.warning('A call could not register with the shared tool server. Affected calls use separate servers.');
      }
      return;
    }
    return { command: { command: this.relay, args: [join(this.dir, id)] }, close };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.child?.connected) this.child.disconnect();
    const kill = setTimeout(() => this.child?.kill('SIGKILL'), 1000);
    await this.exited;
    clearTimeout(kill);
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Only compile the relay shipped beside this bundle, from a fresh directory outside the review workspace. */
async function prepare(): Promise<ReviewTools | undefined> {
  let dir: string | undefined;
  let step = 'could not create a private directory';
  try {
    // Prefer the job's scratch space so even a killed review leaves its files where the runner cleans up.
    if (process.env.RUNNER_TEMP && isAbsolute(process.env.RUNNER_TEMP)) {
      dir = makeScratchDir('tools');
      // Linux sun_path holds 108 bytes including the slash, 36-byte UUID and terminator.
      if (Buffer.byteLength(dir) + 1 + 36 >= 108) {
        rmSync(dir, { recursive: true, force: true });
        dir = undefined;
      }
    }
    dir ??= mkdtempSync('/tmp/manki-tools-');
    const relay = join(dir, 'manki-stdio');
    const options = { cwd: dir, env: { PATH: '/usr/bin:/bin', TMPDIR: dir, LC_ALL: 'C' }, timeout: START_MS, killSignal: 'SIGKILL' as const };
    step = 'could not build the relay with /usr/bin/cc';
    await promisify(execFile)('/usr/bin/cc', ['-std=c11', '-O2', '-o', relay, SOURCE], options);
    step = 'could not execute the compiled relay in its private directory';
    await promisify(execFile)(relay, ['--check'], options);
    return new ReviewTools(dir, relay);
  } catch (error) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException)?.code;
    unavailable(code !== undefined ? `${step}, code ${code}` : step);
    return undefined;
  }
}

/** One broker per review. The parser stays in its own worker even when multiple clients share the broker. */
export async function withReviewTools<T>(run: () => Promise<T>): Promise<T> {
  if (process.env.MANKI_SHARED_TOOLS !== '1') return run();
  if (process.env.MANKI_SEARCH_WORKER === '0') {
    unavailable('the search worker is disabled');
    return run();
  }
  if (process.platform !== 'linux') {
    unavailable('shared tools require Linux');
    return run();
  }
  const missing = [BROKER, SOURCE, join(__dirname, 'search-worker.js'), join(__dirname, 'glob-filter.js')].find(file => !existsSync(file));
  if (missing) {
    unavailable(`missing ${basename(missing)}`);
    return run();
  }
  const tools = prepare();
  try {
    return await current.run(tools, run);
  } finally {
    await (await tools)?.stop();
  }
}

export function sharingTools(): boolean {
  return !!current.getStore();
}

/** Fallback is safe only before launching the CLI. Never silently accept a call that lost its tools. */
export async function toolSession(command: MankiCommand, signal?: AbortSignal): Promise<Session> {
  const start = performance.now();
  const tools = await current.getStore();
  signal?.throwIfAborted();
  const session = await tools?.open(command.args.slice(1), signal);
  if (process.env.MANKI_SHARED_TOOLS === '1') recordToolSession(!!session, performance.now() - start);
  if (session) return session;
  signal?.throwIfAborted();
  return { command, close: async () => true };
}
