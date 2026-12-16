import { fork } from 'child_process';
import { once } from 'events';
import { STALE_TIMEOUT_MS } from '../src/tool-steps';
import type { Query, Reply } from './ast-memory-worker';

function startWorker(signal: AbortSignal) {
  // After disconnecting IPC, Node can emit exit without close. A fork timeout then keeps the server alive.
  const child = fork(process.env.AST_WORKER!, [], {
    signal: AbortSignal.any([signal, AbortSignal.timeout(STALE_TIMEOUT_MS)]),
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  let failure: Error | undefined;
  const exited = new Promise<void>(resolve => {
    child.once('exit', () => resolve());
    child.on('error', error => {
      failure = error;
      if (!child.pid) resolve();
    });
  });
  return {
    async query(query: Query): Promise<Reply> {
      if (!child.connected) throw failure ?? new Error('parser disconnected');
      const controller = new AbortController();
      const options = { signal: controller.signal };
      try {
        const response = Promise.race([
          once(child, 'message', options),
          once(child, 'exit', options).then(() => { throw new Error('parser exited before replying'); }),
        ]);
        child.send(query);
        return (await response)[0] as Reply;
      } finally {
        controller.abort();
      }
    },
    async stop() {
      if (child.connected) child.disconnect();
      await exited;
      if (failure || child.exitCode !== 0) throw failure ?? new Error('parser failed');
    },
  };
}

export class ParserFailure extends Error {}

export class SearchParser {
  private worker?: ReturnType<typeof startWorker>;
  private bytes = 0;
  private readonly batch = Number(process.env.AST_BATCH_BYTES) || Infinity;

  constructor(private readonly signal: AbortSignal) {}

  async find(language: string, source: string, pattern: string, limit: number) {
    const size = Buffer.byteLength(source);
    let reply: Reply;
    try {
      if (this.worker && this.bytes + size > this.batch) await this.stop();
      this.signal.throwIfAborted();
      this.worker ??= startWorker(this.signal);
      this.bytes += size;
      reply = await this.worker.query({ language, source, pattern, limit });
    } catch (error) {
      throw new ParserFailure(String(error));
    }
    if ('error' in reply) throw new Error(reply.error);
    return reply.matches.map(({ line, text }) => ({ range: () => ({ start: { line } }), text: () => text }));
  }

  async stop() {
    const worker = this.worker;
    this.worker = undefined;
    this.bytes = 0;
    await worker?.stop();
  }
}

// The synchronous baseline processes one search at a time per server. Keep that order for both candidates.
let tail = Promise.resolve();
const disconnected = new AbortController();
process.stdin.once('end', () => disconnected.abort());
export function withParser(signal: AbortSignal, search: (parser: SearchParser) => Promise<string>): Promise<string> {
  const result = tail.then(async () => {
    const active = AbortSignal.any([signal, disconnected.signal]);
    active.throwIfAborted();
    const parser = new SearchParser(active);
    let output: string;
    try {
      output = await search(parser);
    } catch (error) {
      await parser.stop().catch(() => undefined);
      throw error;
    }
    await parser.stop();
    return output;
  });
  tail = result.then(() => undefined, () => undefined);
  return result;
}
