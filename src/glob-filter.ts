import { once } from 'events';
import { join } from 'path';
import { Worker } from 'worker_threads';

import type { GlobFilterRequest } from './glob-filter-main';
import { STALE_TIMEOUT_MS } from './tool-steps';

const FILE = join(__dirname, __filename.endsWith('.ts') ? 'glob-filter-main.ts' : 'glob-filter.js');
const IDLE_MS = 200;

/** One matching thread per connection. A burst can reuse it, but a slow match never blocks another connection. */
export class GlobFilter {
  private readonly closed = new AbortController();
  private tail = Promise.resolve();
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private retiring?: Promise<number>;

  constructor(private readonly file = FILE) {}

  filter(request: GlobFilterRequest, caller?: AbortSignal): Promise<string[]> {
    const signal = AbortSignal.any([this.closed.signal, AbortSignal.timeout(STALE_TIMEOUT_MS), ...(caller ? [caller] : [])]);
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      // A queued caller need not wait for the current match to finish before seeing its cancellation.
      const cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      this.tail = this.tail.then(() => this.match(request, signal))
        .then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  }

  close(): void {
    this.closed.abort(new Error('The filename matcher closed'));
    if (this.worker) this.retire(this.worker);
  }

  private retire(worker: Worker): void {
    if (worker !== this.worker) return;
    clearTimeout(this.idle);
    this.worker = undefined;
    this.retiring = worker.terminate();
  }

  private start(): Worker {
    const worker = new Worker(this.file, { env: {}, execArgv: [] });
    worker.once('error', () => this.retire(worker));
    worker.once('exit', () => { if (this.worker === worker) this.worker = undefined; });
    return worker;
  }

  private async match(request: GlobFilterRequest, signal: AbortSignal): Promise<string[]> {
    await this.retiring;
    signal.throwIfAborted();
    clearTimeout(this.idle);
    const thread = this.worker ??= this.start();
    const done = new AbortController();
    const options = { signal: AbortSignal.any([signal, done.signal]) };
    try {
      thread.ref();
      thread.postMessage(request);
      const [matches] = await Promise.race([
        once(thread, 'message', options),
        once(thread, 'exit', options).then(() => { throw new Error('The filename matcher stopped without a result'); }),
      ]);
      thread.unref();
      this.idle = setTimeout(() => this.retire(thread), IDLE_MS).unref();
      return matches;
    } catch (error) {
      // A cancelled match may still reply. No subsequent request can use that thread.
      this.retire(thread);
      throw error;
    } finally {
      done.abort();
    }
  }
}
