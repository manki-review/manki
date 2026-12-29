import { randomInt } from 'crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs';
import { isAbsolute, join, relative, resolve, sep } from 'path';

import { AST_GREP_FAMILIES, AstGrepApi, languageOf, loadAstGrep } from './ast-grep';
import { peakResidentBytes } from './memory-profile';

export const MAX_OUTPUT_CHARS = 20_000;
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_FILES = 20_000;
export const MAX_MATCHES = 200;

/** A file or directory inside the repository, as its real path and its path relative to the repository root. */
interface RepoPath {
  absolute: string;
  relative: string;
}

/**
 * Resolves `path`, relative to `root` or absolute, to its real path. Refuses a path that does not exist, resolves
 * outside `root`, also through a symlink, or lies in `.git`.
 */
export function resolveInRoot(root: string, path: string): RepoPath {
  if (path.includes('\0')) throw new Error('the path holds a NUL character');
  const realRoot = realpathSync(root);
  let absolute: string;
  try {
    absolute = realpathSync(resolve(realRoot, path));
  } catch {
    throw new Error(`${path} does not exist in the repository`);
  }
  const rel = relative(realRoot, absolute);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`${path} is outside the repository`);
  if (rel === '.git' || rel.startsWith(`.git${sep}`)) throw new Error(`${path} is in .git, which the tools do not read`);
  return { absolute, relative: rel === '' ? '.' : rel.split(sep).join('/') };
}

/**
 * Returns the files under `dir`, as paths relative to `root`, and whether the walk stopped at `MAX_FILES`.
 * Skips `.git` and symlinks.
 */
export function* walkFiles(root: string, dir: RepoPath): Generator<void, { files: string[]; cut: boolean }> {
  if (statSync(dir.absolute).isFile()) return { files: [dir.relative], cut: false };
  const files: string[] = [];
  let cut = false;
  let visited = 0;
  function* walk(absolute: string): Generator<void, void> {
    for (const name of readdirSync(absolute).sort()) {
      if (++visited % 64 === 0) yield;
      if (files.length >= MAX_FILES) {
        cut = true;
        return;
      }
      const child = join(absolute, name);
      const stat = lstatSync(child);
      if (stat.isSymbolicLink() || (name === '.git' && absolute === root)) continue;
      if (stat.isDirectory()) yield* walk(child);
      else if (stat.isFile()) files.push(relative(root, child).split(sep).join('/'));
    }
  }
  yield* walk(dir.absolute);
  return { files, cut };
}

/** A dedicated parser process and synchronous callers can finish the same walk without yielding the event loop. */
export function inOneTurn<T>(work: Generator<void, T>): T {
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

export function capOutput(text: string): string {
  return text.length <= MAX_OUTPUT_CHARS ? text : `${text.slice(0, MAX_OUTPUT_CHARS)}\n[output cut at ${MAX_OUTPUT_CHARS} characters]`;
}

export interface SearchStats {
  files: number;
  bytes: number;
  queueMs: number;
  workerPeakBytes?: number;
  sharedScan?: number;
}

export interface AstGrepArgs {
  pattern: string;
  language?: typeof AST_GREP_FAMILIES[number];
  path?: string;
  maxResults?: number;
}

/** The directory and language are shared only within one tool session. Each pattern owns its limits and failures. */
export interface SearchPattern {
  pattern: string;
  maxResults?: number;
  cancelled?: boolean;
  answer: (text: string | undefined, error?: unknown) => void;
}

export async function scanPatterns(
  root: string, api: AstGrepApi, { language, path = '.' }: AstGrepArgs, patterns: SearchPattern[], stats: SearchStats, yieldBytes: number,
): Promise<void> {
  const pending = new Map(patterns.filter(query => !query.cancelled).map(query => [query, {
    limit: Math.min(query.maxResults ?? 50, MAX_MATCHES), searched: 0, matches: [] as string[], firstError: undefined as unknown,
  }]));
  if (pending.size === 0) return;
  const realRoot = realpathSync(root);
  const { files, cut } = inOneTurn(walkFiles(realRoot, resolveInRoot(root, path)));
  let tooLarge = 0;
  let batch = 0;
  for (const file of files) {
    if (pending.size === 0) return;
    const lang = languageOf(file);
    if (!lang || (language && lang.family !== language)) continue;
    const absolute = join(realRoot, file);
    const size = statSync(absolute).size;
    if (size > MAX_FILE_BYTES) {
      tooLarge++;
      continue;
    }
    // Native trees are freed by finalizers between turns. Misses and invalid patterns also allocate trees.
    if (batch >= yieldBytes) {
      await new Promise<void>(resolve => setImmediate(resolve));
      batch = 0;
      for (const query of pending.keys()) if (query.cancelled) pending.delete(query);
      if (pending.size === 0) return;
    }
    batch += size;
    stats.bytes += size;
    stats.files++;
    let tree;
    try {
      tree = api.parse(lang.lang, readFileSync(absolute, 'utf-8')).root();
    } catch (error) {
      for (const state of pending.values()) state.firstError ??= error;
      continue;
    }
    for (const [query, state] of pending) {
      let nodes;
      try {
        nodes = tree.findAll(query.pattern);
      } catch (error) {
        state.firstError ??= error;
        continue;
      }
      state.searched++;
      for (const node of nodes) {
        state.matches.push(`${file}:${node.range().start.line + 1}: ${node.text().split('\n')[0].slice(0, 200)}`);
        if (state.matches.length >= state.limit) {
          pending.delete(query);
          query.answer(capOutput(`${state.matches.join('\n')}\n[stopped at ${state.limit} matches]`));
          break;
        }
      }
    }
  }
  const notes: string[] = [];
  if (cut) notes.push(`[the search stopped after ${MAX_FILES} files, so later files were not searched]`);
  if (tooLarge > 0) notes.push(`[${tooLarge} files over ${MAX_FILE_BYTES / 1024} KB were not searched]`);
  for (const [query, state] of pending) {
    if (state.searched === 0 && state.firstError !== undefined) query.answer(undefined, state.firstError);
    else query.answer(capOutput([state.matches.join('\n') || 'No matches.', ...notes].join('\n')));
  }
}

export async function astGrepSearch(root: string, api: AstGrepApi, args: AstGrepArgs, stats: SearchStats, yieldBytes = Infinity): Promise<string> {
  let result: string | undefined;
  await scanPatterns(root, api, args, [{
    ...args, answer(text, error) {
      if (text === undefined) throw error;
      result = text;
    },
  }], stats, yieldBytes);
  return result!;
}

export interface SearchRequest {
  id: number;
  root: string;
  args: AstGrepArgs;
  patterns: AstGrepArgs[];
}

/** Indexed answers can arrive before the scan finishes. The last message reports retained RSS or a scan failure. */
export type SearchReply = { index: number; text?: string; error?: string; stats: SearchStats } | { rssBytes: number; error?: string };

/** The worker serves one batch at a time. Only a cancellation for the active batch can change it. */
export function searchHandler(send: (value: SearchReply) => void, loadApi = loadAstGrep) {
  let current: { id: number; queries: SearchPattern[] } | undefined;
  return async (message: SearchRequest | { cancel: number; id: number }): Promise<void> => {
    if ('cancel' in message) {
      if (current?.id === message.id && current.queries[message.cancel]) current.queries[message.cancel].cancelled = true;
      return;
    }
    const { root, args, patterns, id } = message;
    const stats: SearchStats = { files: 0, bytes: 0, queueMs: 0 };
    // A row counts all files seen by that pattern. The largest count per shared scan gives the actual work.
    if (patterns.length > 1) stats.sharedScan = randomInt(1, 2 ** 47);
    const queries: SearchPattern[] = patterns.map(({ pattern, maxResults }, index) => ({
      pattern, maxResults,
      answer(text, error) {
        const result = text === undefined ? { error: error instanceof Error ? error.message : String(error) } : { text };
        send({ index, stats: { ...stats, workerPeakBytes: peakResidentBytes() }, ...result });
      },
    }));
    current = { id, queries };
    try {
      await scanPatterns(root, await loadApi(), args, queries, stats, 512 * 1024);
      send({ rssBytes: process.memoryUsage.rss() });
    } catch (error) {
      send({ error: error instanceof Error ? error.message : String(error), rssBytes: process.memoryUsage.rss() });
    } finally {
      current = undefined;
    }
  };
}

export function runSearchWorker(): void {
  process.on('disconnect', () => process.exit());
  process.on('message', searchHandler(reply => {
    if (process.connected) process.send!(reply);
  }));
}
