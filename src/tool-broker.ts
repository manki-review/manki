import { chmodSync } from 'fs';
import { createServer, Socket } from 'net';
import { join } from 'path';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { toolServerFactory } from './mcp-server';
import { closeSearches } from './search-worker';

export interface Registration {
  id: string;
  action: 'open' | 'close';
  args?: string[];
}

export type Acknowledgement = Pick<Registration, 'id' | 'action'> & { ok: boolean };

/** Each call owns a socket until its CLI exits, including any sequential resumes. */
export async function listenForTools(path: string, args: string[]): Promise<() => Promise<boolean>> {
  const create = toolServerFactory(args, true);
  let active: Socket | undefined;
  let initialized = false;
  let failed = false;
  let closing = false;
  const listener = createServer(async stream => {
    stream.on('error', () => stream.destroy());
    if (active) {
      // A resumed CLI can connect before the broker has read the end of its previous connection.
      const previous = active;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 1000);
        previous.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (closing || active || stream.destroyed) {
      stream.destroy();
      return;
    }
    active = stream;
    initialized = false;
    stream.once('close', () => {
      if (active === stream) active = undefined;
    });
    try {
      const server = create();
      server.server.oninitialized = () => { if (active === stream) initialized = true; };
      stream.once('close', () => { void server.close().catch(() => {}); });
      void server.connect(new StdioServerTransport(stream, stream)).catch(() => stream.destroy());
    } catch {
      failed = true;
      stream.destroy();
    }
  });
  listener.on('error', () => { failed = true; });
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(path, () => {
        listener.off('error', reject);
        resolve();
      });
    });
    chmodSync(path, 0o600);
  } catch (error) {
    listener.close();
    throw error;
  }
  return async () => {
    closing = true;
    active?.destroy();
    await new Promise<void>(resolve => listener.close(() => resolve()));
    return initialized && !failed;
  };
}

/** Only the review process can register a root or a tool set over the inherited IPC channel. */
export function runToolBroker(dir: string): void {
  const calls = new Map<string, ReturnType<typeof listenForTools>>();
  process.on('message', async ({ id, action, args }: Registration) => {
    let ok = false;
    try {
      if (action === 'open' && args && !calls.has(id)) {
        const pending = listenForTools(join(dir, id), args);
        calls.set(id, pending);
        await pending;
        ok = true;
      } else if (action === 'close') {
        const pending = calls.get(id);
        calls.delete(id);
        if (pending) ok = await (await pending)();
      }
    } catch {
      calls.delete(id);
    }
    if (process.connected) process.send!({ id, action, ok } satisfies Acknowledgement);
  });
  process.once('disconnect', async () => {
    await Promise.allSettled([...calls.values()].map(async pending => (await pending)()));
    await closeSearches();
    process.exit(0);
  });
}
