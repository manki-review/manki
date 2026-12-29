import { ChildProcess, fork } from 'child_process';
import { existsSync, rmSync } from 'fs';
import { join } from 'path';

import type { AstGrepArgs, SearchStats } from './structural-search';
import { makeScratchDir } from './tool-install';
import { workerEnv } from './worker-env';

const WORKER = join(__dirname, 'search-worker.js');
const RECYCLE_BYTES = 220 * 1024 * 1024;
const IDLE_MS = 2000;

interface Reply {
  text?: string;
  error?: string;
  stats: SearchStats;
  rssBytes: number;
}

interface Worker {
  child: ChildProcess;
  exited: Promise<void>;
}

/** Only one scan owns the native parser at a time. A cancelled caller never has to wait for the current owner. */
export class SearchQueue {
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private scratch?: string;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {}

  async search(root: string, args: AstGrepArgs, stats: SearchStats, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const queued = performance.now();
    let wake!: () => void;
    const cancelled = new Promise<void>(resolve => { wake = resolve; });
    signal.addEventListener('abort', wake, { once: true });
    const before = this.tail;
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    this.tail = before.then(() => done);
    try {
      await Promise.race([before, cancelled]);
      signal.throwIfAborted();
      stats.queueMs = Math.round(performance.now() - queued);
      clearTimeout(this.idle);
      const worker = this.worker ??= this.launch();
      const reply = await this.request(worker, { root, args }, signal).catch(async error => {
        await this.stop();
        throw error;
      });
      if (!reply?.stats || !Number.isFinite(reply.rssBytes) || (typeof reply.text !== 'string' && typeof reply.error !== 'string')) {
        await this.stop();
        throw new Error('Invalid search worker reply');
      }
      Object.assign(stats, reply.stats, { queueMs: stats.queueMs });
      if (reply.rssBytes >= RECYCLE_BYTES) await this.stop();
      else this.idle = setTimeout(() => void this.stop(), IDLE_MS).unref();
      if (reply.error !== undefined) throw new Error(reply.error);
      return reply.text!;
    } finally {
      signal.removeEventListener('abort', wake);
      release();
    }
  }

  async stop(): Promise<void> {
    clearTimeout(this.idle);
    const worker = this.worker;
    if (!worker) return;
    this.worker = undefined;
    worker.child.kill('SIGKILL');
    await worker.exited;
  }

  /** Stops the worker and removes the folder the workers shared. */
  async close(): Promise<void> {
    await this.stop();
    if (this.scratch) rmSync(this.scratch, { recursive: true, force: true });
    this.scratch = undefined;
  }

  private launch(): Worker {
    // Without RUNNER_TEMP each worker would download the parser again. Setting it in this process would move its other caches.
    const temp = process.env.RUNNER_TEMP || (this.scratch ??= makeScratchDir('search'));
    const child = fork(this.file, [], {
      execArgv: ['--max-semi-space-size=1'], env: { ...workerEnv(), RUNNER_TEMP: temp },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced',
    });
    // An IPC write may finish after its request has been cancelled and its listener removed.
    child.on('error', () => {
      if (this.worker?.child === child) this.worker = undefined;
    });
    const exited = new Promise<void>(resolve => child.once('close', () => {
      if (this.worker?.child === child) this.worker = undefined;
      resolve();
    }));
    return { child, exited };
  }

  private request({ child }: Worker, message: { root: string; args: AstGrepArgs }, signal: AbortSignal): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      function cleanup() {
        signal.removeEventListener('abort', abort);
        child.off('message', reply);
        child.off('close', closed);
        child.off('error', failed);
      }
      function reply(value: Reply) {
        cleanup();
        resolve(value);
      }
      function failed(error: Error) {
        cleanup();
        reject(error);
      }
      function closed() { failed(new Error('Search worker exited before replying')); }
      function abort() { failed(signal.reason); }
      child.once('message', reply);
      child.once('close', closed);
      child.once('error', failed);
      signal.addEventListener('abort', abort, { once: true });
      child.send(message, error => { if (error) failed(error); });
    });
  }
}

const searches = new SearchQueue(WORKER);

/** Unbundled callers and installs predating the worker keep the in-process parser. */
export function runSearch(root: string, args: AstGrepArgs, stats: SearchStats, signal: AbortSignal, inline: () => Promise<string>): Promise<string> {
  if (!existsSync(WORKER)) return inline();
  return searches.search(root, args, stats, signal);
}

/** The stdio connection owns this process's queue. */
export function closeSearches(): Promise<void> {
  return searches.close();
}
