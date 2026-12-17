import { posix } from 'path';

import * as core from '@actions/core';
import * as github from '@actions/github';

import { findClosedPattern } from './diff';
import { githubRepoFiles, hasWriteAccess, openRepoFiles, sanitizeMarkdown } from './github';
import type { MemoryStore } from './memory';
import { describeScope, namesAnyFile, pathWords, saveMemory } from './memory-entries';
import type { MemoryOrigin, MemoryRefusal, SavedMemory } from './memory-entries';
import type { LLMClient } from './providers';

type Octokit = ReturnType<typeof github.getOctokit>;

/**
 * What a memory command needs, opened only when one runs: the store, a builder of the `dedup` model's client, the paths
 * closed as a review closes them, whose files a fact never cites, and the PR's files they close. Or why the repo uses no
 * memory.
 */
export interface MemoryAccess {
  open: () => Promise<{ store: MemoryStore; client: () => LLMClient; closedPaths: readonly string[]; closedFiles: readonly string[] } | { skip: string }>;
}

/** Where a fact was posted: its origin, and the commit at which the lines it cites are read. */
export interface RememberedAt {
  origin: MemoryOrigin;
  ref: string;
}

export const REMEMBER_USAGE = 'Usage: `/manki remember <fact>` saves a fact reviewers should know. In a review thread on lines it is tied to those lines, in a thread on a file to the file, and in the PR conversation to the code it names.';

export const FORGET_USAGE = 'Usage: `/manki forget <id>` removes the memory entry with that id. Manki\'s answer to `/manki remember` names it.';

const MEMORY_OFF = 'review memory is off for this repository (`memory.enabled`)';

/** Says that no review reads the memory yet. */
const NOT_USED_YET = 'Saved facts are used once memory is switched on.';

const REFUSALS: Readonly<Record<MemoryRefusal, string>> = {
  no_write_access: 'only people with write access can save memory',
  no_code: 'the lines it is about are not in the repository',
  scope: 'it could not be tied to code. Name a file or function this PR changes, post it in a review thread on the lines it is about, or name no code for a fact about the whole repository',
  check_failed: 'Manki could not check it. Try again later',
  blocker: 'memory never keeps a blocker',
  security: 'memory never keeps a security finding',
  tool_alert: 'memory never keeps a tool alert',
  no_finding: 'a decision needs a posted warning or note',
};

/** Why a fact posted on an issue was refused for its scope. An issue has no PR files or review threads. */
const ISSUE_SCOPE = 'it could not be tied to code. On an issue a fact can name a function or type, or name no code for a fact about the whole repository';

const NAMES_CLOSED_FILE = 'it names a file that `closed_paths` closes, which memory never cites';

/**
 * Whether `words` name a file `closedPaths` closes: by a path anywhere in the repository, or by the path or file name of
 * one of `closedFiles`. A word that holds a `/` or a `.` is checked as a path, and so is each end of it after a `/`, so
 * a link or a longer path that ends in a closed path names it too. An end that leaves the repository, such as `../x`, is
 * skipped, since `findClosedPattern` counts every such path as closed.
 */
function namesClosedFile(words: string, closedPaths: readonly string[], closedFiles: readonly string[]): boolean {
  if (closedPaths.length === 0) return false;
  const paths = pathWords(words).filter(word => /[/.]/.test(word))
    .flatMap(word => word.split('/').map((_, i, parts) => parts.slice(i).join('/')))
    .filter(path => path && !/^(?:\.\.)?(?:\/|$)/.test(posix.normalize(path)));
  return paths.some(path => findClosedPattern(path, closedPaths) !== undefined) || namesAnyFile(words, closedFiles);
}

/** Returns the words of the `/manki remember` command in `body` as written, after the command. */
export function rememberedWords(body: string): string {
  return body.match(/(?:@manki-review|@manki|\/manki)\s+remember\b([\s\S]*)/i)?.[1].trim() ?? '';
}

/**
 * Saves `words` as a fact posted at `url` by `by`, tied to the place `at` returns, and returns Manki's answer. Only
 * someone with write access saves. The answer names the saved sentence, its scope and how to remove it, or why nothing
 * was saved. A failure is logged and answered, never thrown.
 */
export async function remember(
  octokit: Octokit, owner: string, repo: string, { words, by, url }: { words: string; by?: string; url: string },
  at: () => Promise<RememberedAt>, memory: MemoryAccess | undefined,
): Promise<string> {
  if (!words) return REMEMBER_USAGE;
  if (!by || !await hasWriteAccess(octokit, owner, repo, by)) return `Nothing was saved, since ${REFUSALS.no_write_access}.`;
  try {
    const opened = memory ? await memory.open() : { skip: MEMORY_OFF };
    if ('skip' in opened) return `Nothing was saved, since ${opened.skip}.`;
    // The check never sees a closed file's name, so words that name one are refused here. A thread on a closed file
    // reads as citing no code, which refuses the fact before the check.
    if (namesClosedFile(words, opened.closedPaths, opened.closedFiles)) return `Nothing was saved, since ${NAMES_CLOSED_FILE}.`;
    const { origin: posted, ref } = await at();
    const origin = posted.from === 'comment' ? { ...posted, prFiles: posted.prFiles.filter(file => !findClosedPattern(file, opened.closedPaths)) } : posted;
    const files = openRepoFiles(githubRepoFiles(octokit, owner, repo, ref), opened.closedPaths);
    const saved = await saveMemory(
      { kind: 'fact', words, origin, source: { url, by } },
      { store: opened.store, client: opened.client(), octokit, owner, repo, readFile: path => files.read(path) },
    );
    return savedNote(saved, posted);
  } catch (error) {
    core.warning(`Failed to save the memory from ${url}: ${error}`);
    return 'Could not save this memory. The run log has the reason.';
  }
}

/** Returns Manki's answer to a remembered fact posted at `posted` that `saveMemory` handled as `saved`. */
function savedNote(saved: SavedMemory, posted: MemoryOrigin): string {
  if (saved.outcome === 'refused') {
    const onIssue = saved.reason === 'scope' && posted.from === 'comment' && posted.prFiles.length === 0;
    return `Nothing was saved, since ${onIssue ? ISSUE_SCOPE : REFUSALS[saved.reason]}.`;
  }
  const { entry, retired } = saved;
  const what = saved.outcome === 'merged' ? `This says the same as memory entry ${entry.id}, so it was merged into it` : `Saved as memory entry ${entry.id}`;
  return [
    `${what}: ${sanitizeMarkdown(entry.text)}`,
    `Scope: ${sanitizeMarkdown(describeScope(entry))}.`,
    ...(retired.length > 0 ? [`Saving it retired memory ${retired.length === 1 ? 'entry' : 'entries'} ${retired.join(', ')}.`] : []),
    `Remove it with \`/manki forget ${entry.id}\`. ${NOT_USED_YET}`,
  ].join('\n\n');
}

/** Retires memory entry `args` for `by`, who needs write access, and returns Manki's answer. A failure is logged and answered, never thrown. */
export async function forget(octokit: Octokit, owner: string, repo: string, args: string, by: string | undefined, memory: MemoryAccess | undefined): Promise<string> {
  const id = args.match(/^#?(\d{1,9})$/)?.[1];
  if (!id) return FORGET_USAGE;
  if (!by || !await hasWriteAccess(octokit, owner, repo, by)) return 'Nothing was removed, since only people with write access can remove memory.';
  try {
    const opened = memory ? await memory.open() : { skip: MEMORY_OFF };
    if ('skip' in opened) return `Nothing was removed, since ${opened.skip}.`;
    const entry = await opened.store.retireEntry(Number(id));
    return `Removed memory entry ${entry.id}: ${sanitizeMarkdown(entry.text)}`;
  } catch (error) {
    core.warning(`Failed to remove memory entry ${id}: ${error}`);
    return `Could not remove memory entry ${id}. It may not exist. The run log has the reason.`;
  }
}
