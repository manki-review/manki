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
export function listFiles(root: string, dir: RepoPath): { files: string[]; cut: boolean } {
  if (statSync(dir.absolute).isFile()) return { files: [dir.relative], cut: false };
  const files: string[] = [];
  let cut = false;
  const walk = (absolute: string): void => {
    for (const name of readdirSync(absolute).sort()) {
      if (files.length >= MAX_FILES) {
        cut = true;
        return;
      }
      const child = join(absolute, name);
      const stat = lstatSync(child);
      if (stat.isSymbolicLink() || (name === '.git' && absolute === root)) continue;
      if (stat.isDirectory()) walk(child);
      else if (stat.isFile()) files.push(relative(root, child).split(sep).join('/'));
    }
  };
  walk(dir.absolute);
  return { files, cut };
}

export function capOutput(text: string): string {
  return text.length <= MAX_OUTPUT_CHARS ? text : `${text.slice(0, MAX_OUTPUT_CHARS)}\n[output cut at ${MAX_OUTPUT_CHARS} characters]`;
}

export interface SearchStats {
  files: number;
  bytes: number;
  queueMs: number;
  workerPeakBytes?: number;
}

export interface AstGrepArgs {
  pattern: string;
  language?: typeof AST_GREP_FAMILIES[number];
  path?: string;
  maxResults?: number;
}

/**
 * Returns each match of the structural `pattern` under `path` as `file:line: first line of the match`, with a note when
 * files were left out. A file the pattern does not parse for is skipped, and the search fails only when it fails on every file.
 */
export async function astGrepSearch(root: string, api: AstGrepApi, { pattern, language, path = '.', maxResults = 50 }: AstGrepArgs, stats: SearchStats, yieldBytes = Infinity): Promise<string> {
  let batch = 0;
  const realRoot = realpathSync(root);
  const limit = Math.min(maxResults, MAX_MATCHES);
  const { files, cut } = listFiles(realRoot, resolveInRoot(root, path));
  const matches: string[] = [];
  const notes: string[] = [];
  let searched = 0;
  let tooLarge = 0;
  let firstError: unknown;
  for (const file of files) {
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
    }
    batch += size;
    stats.bytes += size;
    stats.files++;
    let nodes;
    try {
      nodes = api.parse(lang.lang, readFileSync(absolute, 'utf-8')).root().findAll(pattern);
    } catch (error) {
      firstError ??= error;
      continue;
    }
    searched++;
    for (const node of nodes) {
      matches.push(`${file}:${node.range().start.line + 1}: ${node.text().split('\n')[0].slice(0, 200)}`);
      if (matches.length >= limit) return capOutput(`${matches.join('\n')}\n[stopped at ${limit} matches]`);
    }
  }
  if (searched === 0 && firstError !== undefined) throw firstError;
  if (cut) notes.push(`[the search stopped after ${MAX_FILES} files, so later files were not searched]`);
  if (tooLarge > 0) notes.push(`[${tooLarge} files over ${MAX_FILE_BYTES / 1024} KB were not searched]`);
  return capOutput([matches.join('\n') || 'No matches.', ...notes].join('\n'));
}

export interface SearchRequest {
  root: string;
  args: AstGrepArgs;
}

/** What the search worker answers. One of `text` and `error` is set. */
export interface SearchReply {
  text?: string;
  error?: string;
  stats: SearchStats;
  rssBytes: number;
}

/** Runs one search in the search worker. A search that fails gives a reply with `error`. */
export async function answerSearch({ root, args }: SearchRequest, loadApi = loadAstGrep): Promise<SearchReply> {
  const stats: SearchStats = { files: 0, bytes: 0, queueMs: 0 };
  let result: Pick<SearchReply, 'text' | 'error'>;
  try {
    result = { text: await astGrepSearch(root, await loadApi(), args, stats, 512 * 1024) };
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) };
  }
  stats.workerPeakBytes = peakResidentBytes();
  return { ...result, stats, rssBytes: process.memoryUsage.rss() };
}

/** Answers the searches the parent process sends, until it disconnects. */
export function runSearchWorker(): void {
  process.on('disconnect', () => process.exit());
  process.on('message', async (request: SearchRequest) => {
    const reply = await answerSearch(request);
    if (process.connected) process.send!(reply);
  });
}
