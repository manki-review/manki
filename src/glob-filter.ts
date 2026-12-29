import { join } from 'path';
import { Worker } from 'worker_threads';

import type { GlobFilterRequest } from './glob-filter-main';
import { STALE_TIMEOUT_MS } from './tool-steps';

const FILE = join(__dirname, __filename.endsWith('.ts') ? 'glob-filter-main.ts' : 'glob-filter.js');

/** One matching thread at a time per session. Even a single slow match must leave other clients' tools responsive. */
export class GlobFilter {
  private tail = Promise.resolve();

  constructor(private readonly file = FILE) {}

  filter(request: GlobFilterRequest, caller?: AbortSignal): Promise<string[]> {
    const limit = AbortSignal.timeout(STALE_TIMEOUT_MS);
    const signal = caller ? AbortSignal.any([caller, limit]) : limit;
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      let worker: Worker | undefined;
      const cancel = () => {
        reject(signal.reason);
        void worker?.terminate();
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.tail = this.tail.then(async () => {
        if (signal.aborted) return;
        const thread = worker = new Worker(this.file, { workerData: request, env: {}, execArgv: [] });
        await new Promise<void>(exited => {
          let replied = false;
          thread.once('message', (matched: string[]) => {
            replied = true;
            resolve(matched);
          });
          thread.once('error', reject);
          thread.once('exit', () => {
            if (!replied) reject(new Error('The filename matcher stopped without a result'));
            exited();
          });
        });
      }).catch(reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  }
}
