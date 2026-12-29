import { ChildProcess, fork } from 'child_process';
import { existsSync, rmSync } from 'fs';
import { join } from 'path';
import { setTimeout as wait } from 'timers/promises';

import type { AstGrepArgs, SearchReply, SearchRequest, SearchStats } from './structural-search';
import { makeScratchDir } from './tool-install';
import { workerEnv } from './worker-env';

const WORKER = join(__dirname, 'search-worker.js');
const RECYCLE_BYTES = 220 * 1024 * 1024;
const IDLE_MS = 2000;
const BATCH_MS = 8;
const MAX_PATTERNS = 8;

interface Worker {
  child: ChildProcess;
  exited: Promise<void>;
}

interface Job {
  session: object;
  root: string;
  args: AstGrepArgs;
  stats: SearchStats;
  queued: number;
  done: boolean;
  cancel?: () => void;
  finish(text: string | undefined, error?: unknown): void;
}

/** Only combine consecutive requests from the same tool session with the same view of the files. */
function together(first: Job, next: Job): boolean {
  return first.session === next.session && first.root === next.root && first.args.path === next.args.path
    && first.args.language === next.args.language;
}

/** Only one scan owns the parser at a time. A cancelled caller never waits for the current owner. */
export class SearchQueue {
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private scratch?: string;
  private closed = false;
  private readonly pending: Job[] = [];
  private running = false;
  private id = 0;

  constructor(private readonly file: string) {}

  search(root: string, args: AstGrepArgs, stats: SearchStats, signal: AbortSignal, session: object = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      if (this.closed) throw new Error('Search queue closed');
      function abort() {
        job.finish(undefined, signal.reason);
        job.cancel?.();
      }
      const job: Job = {
        session, root, args, stats, queued: performance.now(), done: false,
        finish(text, error) {
          if (job.done) return;
          job.done = true;
          signal.removeEventListener('abort', abort);
          if (text === undefined) reject(error);
          else resolve(text);
        },
      };
      signal.addEventListener('abort', abort, { once: true });
      this.pending.push(job);
      if (!this.running) void this.drain();
    });
  }

  private async drain(): Promise<void> {
    this.running = true;
    clearTimeout(this.idle);
    while (this.pending.length) {
      const first = this.pending[0];
      const remaining = BATCH_MS - (performance.now() - first.queued);
      if (remaining > 0) await wait(remaining);
      let count = 1;
      while (count < MAX_PATTERNS && count < this.pending.length && together(first, this.pending[count])) count++;
      const jobs = this.pending.splice(0, count).filter(job => !job.done);
      if (jobs.length === 0) continue;
      for (const job of jobs) job.stats.queueMs = Math.round(performance.now() - job.queued);
      try {
        const worker = this.worker ??= this.launch();
        const rssBytes = await this.request(worker, jobs);
        if (rssBytes >= RECYCLE_BYTES) await this.stop();
      } catch (error) {
        for (const job of jobs) job.finish(undefined, error);
        await this.stop();
      }
    }
    if (this.worker) this.idle = setTimeout(() => void this.stop(), IDLE_MS).unref();
    this.running = false;
  }

  private async stop(): Promise<void> {
    clearTimeout(this.idle);
    const worker = this.worker;
    if (!worker) return;
    this.worker = undefined;
    worker.child.kill('SIGKILL');
    await worker.exited;
  }

  /** Stops the worker and removes the folder the workers shared. */
  async close(): Promise<void> {
    this.closed = true;
    for (const job of this.pending.splice(0)) job.finish(undefined, new Error('Search queue closed'));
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

  private request({ child }: Worker, jobs: Job[]): Promise<number> {
    const id = ++this.id;
    const { root, args } = jobs[0];
    return new Promise((resolve, reject) => {
      function cleanup() {
        child.off('message', reply);
        child.off('close', closed);
        child.off('error', failed);
        for (const job of jobs) job.cancel = undefined;
      }
      function reply(value: SearchReply) {
        if (!value || typeof value !== 'object') return failed(new Error('Invalid search worker reply'));
        if ('index' in value && jobs[value.index] && value.stats && (typeof value.text === 'string' || typeof value.error === 'string')) {
          const job = jobs[value.index];
          Object.assign(job.stats, value.stats, { queueMs: job.stats.queueMs });
          job.finish(value.text, value.error !== undefined ? new Error(value.error) : undefined);
          return;
        }
        cleanup();
        if ('rssBytes' in value && Number.isFinite(value.rssBytes)) {
          if (typeof value.error === 'string') for (const job of jobs) job.finish(undefined, new Error(value.error));
          if (jobs.every(job => job.done)) return resolve(value.rssBytes);
        }
        reject(new Error('Invalid search worker reply'));
      }
      function failed(error: Error) {
        cleanup();
        reject(error);
      }
      function closed() { failed(new Error('Search worker exited before replying')); }
      child.on('message', reply);
      child.once('close', closed);
      child.once('error', failed);
      jobs.forEach((job, index) => {
        job.cancel = () => {
          if (jobs.every(j => j.done)) failed(new Error('Search cancelled'));
          else child.send({ id, cancel: index }, error => { if (error) failed(error); });
        };
      });
      child.send({ id, root, args, patterns: jobs.map(j => j.args) } satisfies SearchRequest, error => { if (error) failed(error); });
    });
  }
}

const searches = new SearchQueue(WORKER);

/** Unbundled callers and installs predating the worker keep the in-process parser. */
export function runSearch(root: string, args: AstGrepArgs, stats: SearchStats, signal: AbortSignal, inline: () => Promise<string>, session: object): Promise<string> {
  if (!existsSync(WORKER)) return inline();
  return searches.search(root, args, stats, signal, session);
}

/** The stdio connection owns this process's queue. */
export function closeSearches(): Promise<void> {
  return searches.close();
}
