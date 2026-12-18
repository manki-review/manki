import * as core from '@actions/core';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { devNull, tmpdir } from 'os';
import { dirname, join, posix, resolve, sep } from 'path';

import { runTool } from './binary-analyzers';
import { RepoTools } from './providers/types';
import { makeScratchDir } from './tool-install';
import { STALE_TIMEOUT_MS } from './tool-steps';
import { LOCKFILE_NAMES, lockedGitCommits, MAX_LOCKFILE_BYTES, MAX_LOCKFILES, MAX_LOCKFILES_TOTAL_BYTES } from './lockfile';
import { ignoredMemberLockfiles } from './registries/crates';
import { RelatedCheckout, RelatedRepo, RelatedRepoTools, RepoLock, RoundRelatedRepo } from './types';
import { sanitizeLogOutput } from './utils';
import { gitEnv } from './workspace';

/** Where every related repo lives. */
export const RELATED_REPO_HOST = 'https://github.com';
// A tool call must end before `STALE_TIMEOUT_MS`. It can wait for another's fetch and then fetch in its place, so
// `sharedCheckout` begins a fetch only while one still fits into the call, and stops waiting before the limit.
export const FETCH_TIMEOUT_MS = 60_000;
export const WAIT_SLACK_MS = 2_000;
const WAIT_POLL_MS = 250;
/** Commits the first fetch of an older history reaches back. Each further fetch reaches twice as far. */
const AS_OF_DEPTH = 64;
// Git sends no credential, so a private repo fails, and runs no hook or fsmonitor of a clone.
const GIT_CONFIG = { 'credential.helper': '', 'core.hooksPath': devNull, 'core.fsmonitor': 'false' };
/** The files that can be a repo's guide, at its root. The first one found is the guide. */
export const GUIDE_FILES = ['AGENTS.md', 'CLAUDE.md'];

/**
 * Thrown when a call ran out of time before a repo was fetched, while no fetch of it failed. Nothing is recorded for
 * the repo, so the next call that names it goes on from there.
 */
export class RelatedRepoPending extends Error {
  constructor() {
    super('is not fetched yet, and this call has no time left to fetch it. Call the tool again to read it.');
  }
}

export interface RelatedRepoLoaderOptions {
  /** Time limit for fetching one repo. */
  timeoutMs?: number;
  /** How long one call of the loader may take. Defaults to `STALE_TIMEOUT_MS`, the limit of a tool call. */
  callLimitMs?: number;
  run?: typeof runTool;
  /** Where progress goes. Defaults to stderr, since a tool server's stdout carries its protocol. */
  log?: (message: string) => void;
}

/** Returns the directory related repos are cloned into: `manki-related-repos` in the runner's temp directory. */
export function relatedReposCacheDir(): string {
  return join(process.env.RUNNER_TEMP || tmpdir(), 'manki-related-repos');
}

/**
 * Returns what one round or one reply offers its tools of `repos`, and of the PR's `dependencies` when set, with a state
 * directory of its own, or `undefined` when it offers neither. A `dependency` repo without a `ref` gets the commit the
 * lockfiles of the checkout at `workspace` lock.
 */
export async function relatedRepoTools(repos: RelatedRepo[] | undefined, workspace: string, asOf?: string, dependencies = false): Promise<RelatedRepoTools | undefined> {
  if (!repos?.length && !dependencies) return undefined;
  const locked = await lockedRelatedRepos(repos ?? [], workspace);
  return {
    repos: locked.repos, cacheDir: relatedReposCacheDir(), stateDir: makeScratchDir('related'), ...(asOf && { asOf }),
    ...(Object.keys(locked.locks).length > 0 && { locks: locked.locks }), ...(dependencies && { dependencies: true as const }),
  };
}

/** A file git tracks in a checkout, and whether git holds it as a symlink. */
export interface TrackedFile {
  path: string;
  /** A checkout with `core.symlinks=false` writes a symlink as a file that holds the link's target. */
  symlink: boolean;
  /** Whether git holds it as a submodule, whose files the checkout does not track itself. */
  submodule: boolean;
}

/**
 * Returns the files git tracks in the checkout at `workspace` that `pathspecs` match, all of them without any, outside
 * the folders named in `skipped`. Returns `undefined` when git cannot list them.
 */
export async function trackedFiles(
  workspace: string, pathspecs: readonly string[] = [], skipped: readonly string[] = ['node_modules', 'target'],
): Promise<TrackedFile[] | undefined> {
  const listed = await runTool('git', ['ls-files', '-s', '-z', '--', ...pathspecs], workspace, { env: gitEnv(GIT_CONFIG), timeoutMs: FETCH_TIMEOUT_MS, role: 'git' });
  if (listed.code !== 0) return undefined;
  // Each entry is `<mode> <object> <stage>\t<path>`, where the path may hold a tab itself, mode `120000` is a symlink and `160000` a submodule.
  return listed.stdout.split('\0').filter(Boolean).map(entry => ({ path: entry.slice(entry.indexOf('\t') + 1), symlink: entry.startsWith('120000 '), submodule: entry.startsWith('160000 ') }))
    .filter(({ path }) => path && !path.split('/').some(part => skipped.includes(part)));
}

/**
 * Returns `repos` with the `ref` of each `dependency` repo that names none set to the commit that the lockfiles of the
 * checkout at `workspace` lock for it, and how each such `ref` was chosen. A repo that no lockfile locks, or that two
 * lockfiles lock at different commits, keeps its default branch. So does every repo when a lockfile could not be read,
 * since it may lock another commit. Only files git tracks count, outside `node_modules` and `target`, and never a
 * symlink, which a checkout with `core.symlinks=false` writes as a file that holds the link's target. Neither does a
 * `Cargo.lock` of a workspace member, which Cargo ignores for the lockfile of the workspace root.
 */
async function lockedRelatedRepos(repos: RelatedRepo[], workspace: string): Promise<{ repos: RelatedRepo[]; locks: Record<string, RepoLock> }> {
  const open = repos.filter(r => r.kind === 'dependency' && !r.ref);
  if (open.length === 0) return { repos, locks: {} };
  // Each commit a lockfile locks, by `owner/name` in lower case, with the first lockfile that locks it.
  const found = new Map<string, Map<string, string>>();
  let unread: string | undefined;
  const tracked = await trackedFiles(workspace, [...LOCKFILE_NAMES, 'Cargo.toml'].map(name => `:(glob)**/${name}`));
  if (!tracked) unread = 'the lockfiles of the checkout could not be listed';
  const lockfiles = (tracked ?? []).filter(f => !f.symlink && LOCKFILE_NAMES.includes(posix.basename(f.path))).map(f => f.path);
  // A lockfile past the cap may lock another commit, so it counts as one that could not be read.
  if (lockfiles.length > MAX_LOCKFILES) unread ??= `the checkout holds ${lockfiles.length} lockfiles, more than the ${MAX_LOCKFILES} a round reads`;
  let budget = MAX_LOCKFILES_TOTAL_BYTES;
  // The manifests that place a `Cargo.lock` in a workspace take their bytes from the lockfiles' budget.
  const ignored = unread ? new Set<string>() : ignoredMemberLockfiles((tracked ?? []).map(f => f.path), file => {
    try {
      const stat = lstatSync(join(workspace, file));
      if (!stat.isFile() || stat.size > MAX_LOCKFILE_BYTES || stat.size > budget) return undefined;
      budget -= stat.size;
      return readFileSync(join(workspace, file), 'utf-8');
    } catch {
      return undefined;
    }
  });
  for (const file of unread ? [] : lockfiles.filter(f => !ignored.has(f))) {
    let commits: Map<string, Set<string>>;
    try {
      const path = join(workspace, file);
      // A lockfile that is gone, such as one under a closed path, is no lockfile of the checkout.
      const stat = existsSync(path) ? lstatSync(path) : undefined;
      if (!stat?.isFile()) continue;
      if (stat.size > MAX_LOCKFILE_BYTES) throw new Error(`it is over the ${MAX_LOCKFILE_BYTES / 1024 / 1024} MB Manki reads of one lockfile`);
      if (stat.size > budget) throw new Error(`the lockfiles are over the ${MAX_LOCKFILES_TOTAL_BYTES / 1024 / 1024} MB a round reads`);
      budget -= stat.size;
      commits = lockedGitCommits(file, readFileSync(path, 'utf-8'));
    } catch (error) {
      unread = `the lockfile ${file} could not be read`;
      // The path and a parser's error quote the PR, so the line may hold a workflow command.
      core.info(sanitizeLogOutput(`Lockfile ${file} is not read: ${error instanceof Error ? error.message : String(error)}`));
      break;
    }
    for (const [repo, shas] of commits) {
      const seen = found.get(repo) ?? new Map<string, string>();
      for (const sha of shas) if (!seen.has(sha)) seen.set(sha, file);
      found.set(repo, seen);
    }
  }
  const locks: Record<string, RepoLock> = {};
  const lockedRepos = repos.map(repo => {
    if (!open.includes(repo)) return repo;
    const commits = found.get(repo.repo.toLowerCase());
    if (unread || !commits) {
      locks[repo.repo] = { unlocked: unread ?? 'no lockfile of the checkout locks it at a commit' };
      return repo;
    }
    if (commits.size > 1) {
      locks[repo.repo] = { unlocked: `the lockfiles lock it at ${commits.size} different commits` };
      return repo;
    }
    const [[commit, lockfile]] = commits;
    locks[repo.repo] = { lockfile };
    return { ...repo, ref: commit };
  });
  for (const [repo, lock] of Object.entries(locks)) {
    core.info(sanitizeLogOutput('lockfile' in lock ? `Related repo ${repo} is read at the commit ${lock.lockfile} locks` : `Related repo ${repo} is read at its default branch: ${lock.unlocked}`));
  }
  return { repos: lockedRepos, locks };
}

/** Returns what `related` offers a model, without the directories of the run, so the same offer in two runs compares equal. */
export function offeredRepos(related: RelatedRepoTools | undefined): Pick<RelatedRepoTools, 'repos' | 'guides' | 'asOf'> | null {
  return related ? { repos: related.repos, guides: related.guides, asOf: related.asOf } : null;
}

/** Returns `related` without its dependencies, for a stage that reads only the related repos, or `undefined` when it has no repo. */
export function withoutDependencies(related: RelatedRepoTools | undefined): RelatedRepoTools | undefined {
  if (!related?.repos.length) return undefined;
  const { dependencies: _, ...repos } = related;
  return repos;
}

/**
 * Returns the names a check may cite lines of: each configured related repo, and each repo or package a tool server
 * of the round fetched. A package is named as `<registry>/<name>@<version>`.
 */
export function relatedNames(related: RelatedRepoTools): string[] {
  return [...new Set([...related.repos.map(r => r.repo), ...fetchedRelatedRepos(related.stateDir).keys()])];
}

/**
 * Returns the read-only tools of a call on the checkout at `root`. Every stage builds its `RepoTools` here, so each one
 * states its related repos. `use` is `check` for a call that checks one finding or statement, `find` for one that reports
 * findings, and `read` for a finder whose message lists files to open.
 */
export function repoTools(root: string, steps: number, related: RelatedRepoTools | undefined, use: 'find' | 'read' | 'check' = 'find'): RepoTools {
  return { root, steps, related, ...(use === 'check' && { checking: true as const }), ...(use === 'read' && { listed: true as const }) };
}

/**
 * Returns a function that fetches the related repo `name` and resolves with the directory holding it, or rejects with
 * the reason it could not. Each repo is fetched at most once per round: the first tool server to ask fetches it and
 * the others of the round wait for it.
 */
export function relatedRepoLoader(
  { repos, cacheDir, stateDir, asOf }: RelatedRepoTools,
  { timeoutMs = FETCH_TIMEOUT_MS, callLimitMs = STALE_TIMEOUT_MS, run = runTool, log = message => process.stderr.write(`${message}\n`) }: RelatedRepoLoaderOptions = {},
): (name: string) => Promise<string> {
  const checkouts = new Map<string, Promise<string>>();
  // The git process of a stopped holder can outlive it and go on writing its clone. So a fetch after a takeover clones
  // into a directory of its own in the round's state directory, which no cache restores and no other fetch uses.
  const cloneRoot = (takeovers: number): string => (takeovers === 0 ? cacheDir : join(stateDir, `takeover-${takeovers}`));
  return name => {
    const repo = repos.find(r => r.repo === name);
    if (!repo) return Promise.reject(new Error(`${name} is not a related repo`));
    let checkout = checkouts.get(name);
    if (!checkout) {
      checkout = sharedCheckout(repo.repo, join(stateDir, encodeURIComponent(name)), { timeoutMs, callLimitMs }, takeovers => checkoutRelatedRepo(repo, cloneRoot(takeovers), timeoutMs, run, log, asOf))
        .catch((error: unknown) => {
          // The repo has no outcome yet, so the next call asks again.
          if (error instanceof RelatedRepoPending) checkouts.delete(name);
          throw error;
        });
      checkouts.set(name, checkout);
    }
    return checkout;
  };
}

/** Returns the lock a process creates to fetch for `marker` after `takeovers` earlier holders stopped. The first is `<marker>.lock`. */
function lockPath(marker: string, takeovers: number): string {
  return `${marker}.lock${takeovers > 0 ? `.${takeovers}` : ''}`;
}

/**
 * Runs `checkout` of `name` in the one process that holds the lock of `marker`, which records the outcome in `<marker>.done` or
 * `<marker>.failed`, and the commit it checked out in `<marker>.commit`. Any other process waits for that outcome.
 * A lock holds its creator's PID. When a holder stopped and left no outcome, the next lock of `lockPath` takes its
 * place. No lock is ever removed or renamed, and a lock is created only if it does not exist, so one process holds each.
 * `checkout` is told how many holders stopped before it. The call ends within `callLimitMs`. It throws
 * `RelatedRepoPending`, and records nothing, when a holder stopped too late in the call for a fetch to fit, or when
 * the call's limit comes before the outcome of another's fetch.
 */
export async function sharedCheckout(
  name: string, marker: string, { timeoutMs, callLimitMs }: { timeoutMs: number; callLimitMs: number },
  checkout: (takeovers: number) => Promise<{ dir: string; commit: string }>,
): Promise<string> {
  const started = Date.now();
  let takeovers = 0;
  for (; ; takeovers++) {
    // A fetch takes up to `timeoutMs`, so one begun later than this could run past the call's limit.
    if (takeovers > 0 && Date.now() - started >= callLimitMs - timeoutMs - WAIT_SLACK_MS) throw new RelatedRepoPending();
    const lock = lockPath(marker, takeovers);
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const outcome = await waitForCheckout(name, marker, lock, timeoutMs, started + callLimitMs - WAIT_SLACK_MS);
    if (outcome !== undefined) return outcome;
  }
  try {
    const { dir, commit } = await checkout(takeovers);
    writeMarker(`${marker}.commit`, commit);
    writeMarker(`${marker}.done`, dir);
    return dir;
  } catch (error) {
    // A fetch that only ran out of time releases its lock, so the next call takes over with the whole time again.
    if (error instanceof RetryableFetch) writeFileSync(`${lockPath(marker, takeovers)}.released`, error.message);
    else writeMarker(`${marker}.failed`, messageOf(error));
    throw error;
  }
}

/** A failure of a fetch that a later call can retry, such as one that ran out of time. `sharedCheckout` records no outcome for it. */
export class RetryableFetch extends Error {}

/** Writes `text` to `path` through a rename, so a waiting process never reads it half written. */
export function writeMarker(path: string, text: string): void {
  // A name of its own per process, so two processes that write the same file never rename each other's.
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

/**
 * Waits for the outcome the holder of `lock` records and returns the checkout directory, or `undefined` when that
 * holder stopped and left no outcome. Throws the recorded failure, and records one when the holder runs out of time.
 * Throws `RelatedRepoPending` when the time `until` comes first, which says nothing about the holder.
 */
async function waitForCheckout(name: string, marker: string, lock: string, timeoutMs: number, until: number): Promise<string | undefined> {
  const outcome = (): string | undefined => {
    if (existsSync(`${marker}.done`)) return readFileSync(`${marker}.done`, 'utf-8');
    if (existsSync(`${marker}.failed`)) throw new Error(readFileSync(`${marker}.failed`, 'utf-8'));
    return undefined;
  };
  // The lock holder gives up on its fetch after `timeoutMs`, so a lock held longer belongs to a holder that hangs.
  const deadline = Date.now() + timeoutMs + WAIT_SLACK_MS;
  while (Date.now() < Math.min(deadline, until)) {
    const recorded = outcome();
    if (recorded !== undefined) return recorded;
    // A holder can record its outcome and exit between the two looks, so the outcome is read once more.
    if (!isHolderAlive(lock)) return outcome();
    await new Promise(done => setTimeout(done, WAIT_POLL_MS));
  }
  if (until < deadline) throw new RelatedRepoPending();
  const reason = `another reviewer's fetch of ${name} did not finish in time`;
  writeMarker(`${marker}.failed`, reason);
  throw new Error(reason);
}

/** Whether the process whose PID the lock holds still runs. A lock whose PID is not written yet counts as held. */
function isHolderAlive(lock: string): boolean {
  if (existsSync(`${lock}.released`)) return false;
  const pid = Number(readFileSync(lock, 'utf-8'));
  if (!pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// A fetch the action runs itself is no tool call, so no CLI waits on it and it takes over whenever a holder stopped.
const IN_PROCESS: RelatedRepoLoaderOptions = { log: message => core.info(message), callLimitMs: Infinity };

/**
 * Fetches each repo of `related` the way a tool call does, so the round's tool servers reuse the checkout, and returns
 * those fetched. One that fails is left out, and the round record says why.
 */
export async function fetchRelatedRepos(related: RelatedRepoTools, options: RelatedRepoLoaderOptions = {}): Promise<RelatedCheckout[]> {
  const load = relatedRepoLoader(related, { ...IN_PROCESS, ...options });
  const fetched = await Promise.allSettled(related.repos.map(async ({ repo, kind }) => ({ repo, kind, dir: await load(repo) })));
  return fetched.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));
}

/**
 * Fetches every repo of `related` before a tool call asks for one. Throws when a repo cannot be fetched, with each
 * such repo and its reason, so no finder of the round reads without it.
 */
export async function requireRelatedRepos(related: RelatedRepoTools, options: RelatedRepoLoaderOptions = {}): Promise<void> {
  const load = relatedRepoLoader(related, { ...IN_PROCESS, ...options });
  const fetched = await Promise.allSettled(related.repos.map(({ repo }) => load(repo)));
  const failed = fetched.flatMap((result, i) => (result.status === 'rejected' ? [`${related.repos[i].repo}: ${messageOf(result.reason)}`] : []));
  if (failed.length > 0) throw new Error(`Could not read every related repo${related.asOf ? ` as of ${related.asOf}` : ''}. ${failed.join('. ')}`);
}

/**
 * Returns the guide file at the root of each of `checkouts` that has one, by `owner/name`, or `undefined` when none
 * has. Only a regular file counts, so a guide is never a link that leaves the checkout.
 */
export function relatedRepoGuides(checkouts: RelatedCheckout[]): Record<string, string> | undefined {
  const guides = checkouts.flatMap(({ repo, dir }) => {
    const guide = GUIDE_FILES.find(name => lstatSync(join(dir, name), { throwIfNoEntry: false })?.isFile());
    return guide ? [[repo, guide]] : [];
  });
  return guides.length > 0 ? Object.fromEntries(guides) : undefined;
}

/** The folder of a round's `stateDir` that holds the markers of its dependencies, apart from a related repo's of the same name. */
export const DEPENDENCY_STATE = 'dependencies';

/** Returns the checkout directory of each related repo or package a tool server of the round in `stateDir` fetched, by its name. */
export function fetchedRelatedRepos(stateDir: string): Map<string, string> {
  const done = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []).filter(f => f.endsWith('.done'))
    .map((f): [string, string] => [decodeURIComponent(f.slice(0, -'.done'.length)), readFileSync(join(dir, f), 'utf-8')]);
  return new Map([...done(stateDir), ...done(join(stateDir, DEPENDENCY_STATE))]);
}

const MAX_REASON_CHARS = 300;

/** How the fetch of one repo or package fared in a round, as `fetchOutcome` reads it from the round's markers. */
export interface FetchOutcome {
  status: 'fetched' | 'failed' | 'unused';
  reason?: string;
  /** How long the fetch took from its lock to its outcome, when it recorded one. */
  durationMs?: number;
  commit?: string;
  /** Set when the fetch recorded no outcome, so its `reason` says why none is known. */
  unfinished?: true;
}

/**
 * Returns how the fetch of `name` fared in the round in `stateDir`, whose files are `files`: fetched, failed with the
 * reason, or unused when nothing asked for it.
 */
export function fetchOutcome(stateDir: string, files: ReadonlySet<string>, name: string): FetchOutcome {
  const marker = encodeURIComponent(name);
  if (!files.has(`${marker}.lock`)) return { status: 'unused' };
  let takeovers = 0;
  while (files.has(lockPath(marker, takeovers + 1))) takeovers++;
  // The newest lock is the one whose holder recorded the outcome, or was the last to try.
  const lock = join(stateDir, lockPath(marker, takeovers));
  const took = (outcome: string) => ({ durationMs: Math.max(0, Math.round(statSync(join(stateDir, outcome)).mtimeMs - statSync(lock).mtimeMs)) });
  if (files.has(`${marker}.done`)) {
    const commit = files.has(`${marker}.commit`) ? readFileSync(join(stateDir, `${marker}.commit`), 'utf-8') : '';
    return { status: 'fetched', ...(commit && { commit }), ...took(`${marker}.done`) };
  }
  if (files.has(`${marker}.failed`)) {
    return { status: 'failed', reason: readFileSync(join(stateDir, `${marker}.failed`), 'utf-8').slice(0, MAX_REASON_CHARS), ...took(`${marker}.failed`) };
  }
  // No outcome says nothing about the fetch: the stage that held the newest lock did not get to the end of it.
  const released = files.has(`${lockPath(marker, takeovers)}.released`) ? readFileSync(`${lock}.released`, 'utf-8') : undefined;
  const reason = released !== undefined ? `${released.slice(0, MAX_REASON_CHARS)}, and no later call fetched it`
    : isHolderAlive(lock)
      ? 'the fetch was still running when the round ended'
      : 'the stage fetching it was stopped before the fetch finished, and no later call fetched it';
  return { status: 'failed', reason, unfinished: true };
}

/**
 * Returns how each of `repos` fared in the round in `stateDir`, as `fetchOutcome` reads it, with the guide of `guides`
 * the finders were pointed to, and the `asOf` time the round read the repos at. Warns about each repo it could not fetch.
 */
export function relatedRepoOutcomes(repos: RelatedRepo[], stateDir: string, guides: Record<string, string> = {}, asOf?: string, locks: Record<string, RepoLock> = {}): RoundRelatedRepo[] {
  const files = new Set(readdirSync(stateDir));
  return repos.map(({ repo, ref }) => {
    const base = { repo, ...(ref && { ref }), ...locks[repo], ...(asOf && { asOf }), ...(guides[repo] && { guide: guides[repo] }) };
    const { unfinished, ...outcome } = fetchOutcome(stateDir, files, repo);
    if (outcome.status === 'failed') {
      core.warning(unfinished ? `Related repo ${repo} was not fetched: ${outcome.reason}` : `Could not fetch related repo ${repo}, which must be public on github.com: ${outcome.reason}`);
    }
    return { ...base, ...outcome };
  });
}

type Git = (...args: string[]) => Promise<string>;

/**
 * Returns the newest commit made at or before `asOf` on the first-parent history of the fetched commit. A shallow
 * fetch holds only that commit, so the history is fetched in chunks, each from the commit the last one stopped at and
 * twice as deep. Throws when `asOf` is no date or no commit is that old.
 */
async function commitAsOf(git: Git, asOf: string): Promise<string> {
  const seconds = Math.floor(Date.parse(asOf) / 1000);
  if (Number.isNaN(seconds)) throw new Error(`\`${asOf}\` is not a date`);
  let from = 'FETCH_HEAD';
  for (let depth = AS_OF_DEPTH; ; depth *= 2) {
    const found = (await git('rev-list', '-1', '--first-parent', `--before=${seconds}`, from)).trim();
    if (found) return found;
    const oldest = (await git('rev-list', '--first-parent', from)).trim().split('\n').at(-1)!;
    // The shallow fetch hides the parents of `oldest` from `rev-list`, and the commit object still names them.
    const parent = /^parent ([0-9a-f]+)$/m.exec((await git('cat-file', 'commit', oldest)).split('\n\n', 1)[0])?.[1];
    if (!parent) throw new Error(`it has no commit as old as ${asOf}`);
    // A fetch with a depth asks the server even for a commit the cache holds, so the history always ends at a commit `rev-list` stops at.
    await git('fetch', '-q', '--depth', String(depth), '--filter=blob:none', '--no-tags', 'origin', parent);
    from = parent;
  }
}

/**
 * Fetches one commit of `repo`, with only its `paths` and `GUIDE_FILES`, into its directory under `cacheDir`, the directory the
 * clones of one fetch go to, reusing the objects of a clone already there, and returns that directory and the commit. The commit is the newest of its `ref`, or with `asOf` the one
 * `commitAsOf` returns. Throws when it cannot be fetched in time, as a private or missing repo cannot.
 */
async function checkoutRelatedRepo(
  repo: RelatedRepo, cacheDir: string, timeoutMs: number, run: typeof runTool, log: (message: string) => void, asOf?: string,
): Promise<{ dir: string; commit: string }> {
  const dir = resolve(cacheDir, ...repo.repo.split('/'));
  if (!dir.startsWith(resolve(cacheDir) + sep)) throw new Error('not an "owner/name" repo');
  const deadline = Date.now() + timeoutMs;
  const git: Git = async (...args) => {
    const remaining = deadline - Date.now();
    const { code, stdout, stderr } = remaining > 0
      ? await run('git', args, dir, { env: gitEnv(GIT_CONFIG), timeoutMs: remaining, role: 'git' })
      : { code: -1, stdout: '', stderr: '' };
    if (code === 0) return stdout;
    if (Date.now() >= deadline) throw new Error(`git did not finish within ${timeoutMs / 1000}s`);
    throw new Error(stderr.trim().split('\n').filter(line => !line.startsWith('notice:')).at(-1) || `\`git ${args.find(arg => /^[a-z][a-z-]*$/.test(arg))}\` exited with ${code}`);
  };
  const init = async (): Promise<void> => {
    removeQuietly(dir, log);
    // A restored `.git` left in place would bring its own config into `git init`.
    if (lstatSync(dir, { throwIfNoEntry: false })) throw new Error(`could not remove ${dir}`);
    mkdirSync(dir, { recursive: true });
    await git('init', '-q');
    await git('remote', 'add', 'origin', `${RELATED_REPO_HOST}/${repo.repo}.git`);
  };
  try {
    // A symlink restored from the cache could point the clone outside it.
    removeUnlessRealDirectory(cacheDir, log);
    removeUnlessRealDirectory(dirname(dir), log);
    await initReusingObjects(dir, init, git, log);
    await git(...(repo.paths ? ['sparse-checkout', 'set', '--no-cone', ...[...GUIDE_FILES, ...repo.paths].map(sparsePattern)] : ['sparse-checkout', 'disable']));
    await git('fetch', '-q', '--depth', '1', '--filter=blob:none', '--no-tags', 'origin', repo.ref ?? 'HEAD');
    await git('checkout', '-q', '--force', '--detach', asOf ? await commitAsOf(git, asOf) : 'FETCH_HEAD');
    const commit = (await git('rev-parse', 'HEAD')).trim();
    // With no refs to negotiate from, the fetch sends every tree of a new commit again. Repacking keeps one copy in the cache.
    await git('repack', '-a', '-d', '-q').catch(error => log(`Could not repack ${dir}: ${messageOf(error)}`));
    log(`Fetched related repo ${repo.repo}${repo.ref ? ` at ${repo.ref}` : ''}${asOf ? ` as of ${asOf}` : ''}${commit ? `, commit ${commit}` : ''}`);
    return { dir, commit };
  } catch (error) {
    if ([cacheDir, dirname(dir)].every(isRealDirectory)) removeQuietly(dir, log);
    throw error;
  }
}

/**
 * Makes `dir` a new repository with `init`. Of a clone restored from the cache it keeps only the object store, without
 * the unfinished packs of a stopped fetch, and only once `git fsck` finds every object intact. Whoever can write the
 * cache can write the rest of `.git`, such as its config.
 */
async function initReusingObjects(
  dir: string, init: () => Promise<void>, git: Git, log: (message: string) => void,
): Promise<void> {
  const objects = join(dir, '.git', 'objects');
  // `@` cannot occur in a repo name, so the stash never collides with another repo's directory.
  const stash = `${dir}@objects`;
  removeQuietly(stash, log);
  // A symlink in the store could make git read or write outside the cache directory.
  const restored = [dir, join(dir, '.git')].every(isRealDirectory) && isPlainTree(objects);
  if (restored) renameSync(objects, stash);
  await init();
  if (!restored) return;
  rmSync(objects, { recursive: true, force: true });
  renameSync(stash, objects);
  rmSync(join(objects, 'info'), { recursive: true, force: true });
  // A fetch stopped before its end leaves its unfinished pack behind, which `git fsck` accepts and `git repack` keeps.
  const packs = join(objects, 'pack');
  for (const name of isRealDirectory(packs) ? readdirSync(packs) : []) {
    if (name.startsWith('tmp_')) rmSync(join(packs, name), { recursive: true, force: true });
  }
  try {
    // The store comes from a blobless clone, so fsck must not report its missing blobs as damage.
    await git('-c', 'remote.origin.promisor=true', '-c', 'remote.origin.partialclonefilter=blob:none', 'fsck', '--no-dangling', '--no-progress');
  } catch (error) {
    log(`Discarding the cached objects of ${dir}: ${messageOf(error)}`);
    await init();
  }
}

/** Removes `path` when it exists and is not a real directory, and throws when that fails. */
function removeUnlessRealDirectory(path: string, log: (message: string) => void): void {
  if (!lstatSync(path, { throwIfNoEntry: false }) || isRealDirectory(path)) return;
  removeQuietly(path, log);
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(`could not remove ${path}`);
}

function isRealDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** Whether `path` is a real directory that holds only regular files and real directories, at any depth. */
function isPlainTree(path: string): boolean {
  return isRealDirectory(path) && readdirSync(path, { withFileTypes: true, recursive: true }).every(entry => entry.isFile() || entry.isDirectory());
}

/** Removes `path`, logging instead of throwing, since a git process killed on timeout can still hold files in it. */
function removeQuietly(path: string, log: (message: string) => void): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    log(`Could not remove ${path}: ${messageOf(error)}`);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Anchors a configured path at the repo root, since a sparse checkout pattern without a leading `/` matches at any depth. */
function sparsePattern(path: string): string {
  return `/${path.replace(/^(\.\/)+/, '')}`;
}
