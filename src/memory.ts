import * as core from '@actions/core';
import * as github from '@actions/github';

import { callTokenService, createOctokit, NOTHING_FOR_RUN } from './auth';
import { MemorySkipReason } from './types';
import { redactSecrets } from './utils';

type Octokit = ReturnType<typeof github.getOctokit>;

interface StoredFile {
  sha?: string;
  /** Decoded content, or `null` when the file is missing or cannot be read. */
  text: string | null;
}

export type EntryKind = 'decision' | 'fact';
export type EntryScope = 'lines' | 'file' | 'glob' | 'symbol' | 'repo';

/** Where a memory comes from: the thread or comment, and the login of the person who decided. */
export interface EntrySource {
  url: string;
  by: string;
}

/** A memory entry as a run writes it. The store sets the id, the counters, the times and the status. */
export interface NewMemoryEntry {
  /** A `decision` can hide the same finding on the same unchanged lines. A `fact` only informs reviewers. */
  kind: EntryKind;
  /** One short sentence. */
  text: string;
  /** The maintainer's own words, empty when none. */
  words: string;
  scope: EntryScope;
  /** The path glob of a `glob` scope or the symbol of a `symbol` scope. Null for the other scopes. */
  pattern: string | null;
  file: string | null;
  start_line: number | null;
  end_line: number | null;
  /** The `hashCitedLines` hash of the cited lines. */
  hash: string | null;
  category: string | null;
  /** The severity of the finding a decision covers. Null for a fact. */
  severity: 'warning' | 'note' | null;
  sources: EntrySource[];
}

export interface MemoryEntry extends NewMemoryEntry {
  id: number;
  score: number;
  hits: number;
  last_hit: string | null;
  created_at: string;
  status: 'active' | 'retired';
  retired_at: string | null;
  /** The `merged_at` of the newest merge the entry was checked against. Missing or null before the first check. */
  checked_merge_at?: string | null;
}

/** The most active entries of each kind a store keeps. Past it, the entries unused the longest are retired. */
const ENTRY_CAPS: Readonly<Record<EntryKind, number>> = { decision: 200, fact: 300 };
/** The score of a new entry. */
const START_SCORE = 2;
/** The most sources an entry keeps. A merge past it drops the oldest. */
const MAX_SOURCES = 20;
/** A fact expires this long after its last use or creation. Decisions have no expiry. */
const FACT_EXPIRY_MS = 90 * 24 * 60 * 60_000;
/** A retired entry is removed this long after it was retired. */
const RETIRED_PURGE_MS = 30 * 24 * 60 * 60_000;
/** The most counter changes the token service accepts in a single write. */
const MAX_CHANGES = 100;
/** The most paths one read of the token service may name. */
const MAX_READ_PATHS = 5000;

/** A confirmed use or an outcome that contradicts an entry. */
export type MemoryUse = { id: number } & ({ hit: true; score: 1 } | { hit: false; score: -1 });
type UseResult = { updated: number[]; removed: number[]; missing: number[] };
type Move = Pick<MemoryEntry, 'scope' | 'hash' | 'start_line' | 'end_line'> & { file: string };

/** Where a repo's review memory lives. Every method leaves redaction to the caller. */
export interface MemoryStore {
  /** Names the memory repository in log lines. */
  readonly name: string;
  /** Returns the JSON text of the newest `limit` fix-rate rows, oldest first, and none when there is no history. */
  readFixRate(limit: number): Promise<string[]>;
  /** Records `row` as the fix-rate row of the merged PR the store was opened for. */
  appendFixRate(row: object, message: string): Promise<void>;
  /** Returns the active entries whose `file` is one of `paths`, and every entry of a `glob`, `symbol` or `repo` scope. Omit paths for all active entries. */
  readEntries(paths?: string[]): Promise<MemoryEntry[]>;
  /** Stores a new active entry and returns it with its id. Past its kind's cap, the entries unused the longest are retired. */
  writeEntry(entry: NewMemoryEntry): Promise<MemoryEntry>;
  /**
   * Merges the same memory into active entry `id`: the score rises by 1, `source` is added and `text`, when given,
   * replaces the sentence. Scope and cited lines never change.
   */
  mergeEntry(id: number, source: EntrySource, text: string | null): Promise<MemoryEntry>;
  /**
   * Stores where entry `id` points at the merge of time `mergedAt`, also when its place is unchanged. An entry that a
   * newer merge has checked stays as it is. Returns the entry as stored.
   */
  moveEntry(id: number, move: Move, mergedAt: string): Promise<MemoryEntry>;
  /** Removes entry `id`, whose place is gone at the merge of time `mergedAt`. Returns the entry when a newer merge has checked it, since it then stays. */
  removeEntry(id: number, mergedAt: string): Promise<MemoryEntry | undefined>;
  useEntries(changes: MemoryUse[]): Promise<UseResult>;
  retireEntry(id: number): Promise<MemoryEntry>;
}

/** Why a run may not use memory. `message` names the reason and the fix, for the log and the review body. */
export interface MemorySkip {
  reason: MemorySkipReason;
  message: string;
}

/** The token service refused a memory request with 403, so the run may not use memory. */
export class MemoryRefusedError extends Error {
  readonly skip: MemorySkip = {
    reason: 'refused',
    message: 'the token service refused memory for this run (HTTP 403). Check that the Manki service started the run, or use a memory repo of your own with `memory.repo` and `memory_repo_token`.',
  };

  constructor(endpoint: string) {
    super(`the token service answered 403 to \`/memory/${endpoint}\``);
    this.name = 'MemoryRefusedError';
  }
}

/** Whether `owner/repo` is private, from the event when it says, else from the API. A failed lookup counts as private. */
async function isPrivateRepo(octokit: Octokit, owner: string, repo: string): Promise<boolean> {
  const fromEvent: unknown = github.context.payload.repository?.private;
  if (typeof fromEvent === 'boolean') return fromEvent;
  try {
    return (await octokit.rest.repos.get({ owner, repo })).data.private;
  } catch (error) {
    core.warning(`Could not read whether ${owner}/${repo} is private, so it counts as private: ${error}`);
    return true;
  }
}

/** Why the private repo `owner/repo` may not keep memory in `memoryRepo`, read with `memoryOctokit`, or `undefined` when it may. */
async function privateMemoryRepoSkip(memoryOctokit: Octokit, memoryRepo: string, owner: string, repo: string): Promise<MemorySkip | undefined> {
  const [memoryOwner, memoryName] = memoryRepo.split('/');
  let data: { private: boolean; owner: { login: string } };
  try {
    ({ data } = await memoryOctokit.rest.repos.get({ owner: memoryOwner, repo: memoryName }));
  } catch (error) {
    core.info(`Could not read ${memoryRepo}: ${error}`);
    return { reason: 'memory_repo_unreadable', message: `\`memory_repo_token\` cannot read \`${memoryRepo}\`, so Manki cannot check that it is private. Give the token access to \`${memoryRepo}\`.` };
  }
  if (!data.private) {
    return { reason: 'memory_repo_public', message: `\`${memoryRepo}\` is not private, and a private repo keeps its memory only in a private memory repo. Make \`${memoryRepo}\` private, or set \`memory.repo\` to a private one.` };
  }
  if (data.owner.login.toLowerCase() !== owner.toLowerCase()) {
    return { reason: 'memory_repo_other_owner', message: `\`${memoryRepo}\` belongs to another owner than \`${owner}/${repo}\`. Set \`memory.repo\` to a private memory repo of \`${owner}\`.` };
  }
  return undefined;
}

/**
 * Opens `owner/repo`'s memory for the run on PR or issue `pr`. Returns nothing when memory is off, the store, or why
 * the run may not use memory, which is also logged as a warning. A public repo uses `memory.repo` with
 * `memory_repo_token`, or else the central memory, which the token service keeps. A private repo never uses the
 * central one, and uses `memory.repo` only when the API shows it is private and has the same owner.
 */
export async function openMemoryStore(
  octokit: Octokit, memory: { enabled: boolean; repo: string } | undefined, owner: string, repo: string, pr: number,
): Promise<{ store?: MemoryStore; skip?: MemorySkip }> {
  if (!memory?.enabled) return {};
  const skipped = (skip: MemorySkip) => {
    core.warning(`Memory is skipped: ${skip.message}`);
    return { skip };
  };
  const token = core.getInput('memory_repo_token');
  const isPrivate = await isPrivateRepo(octokit, owner, repo);
  if (memory.repo) {
    if (!token) {
      const fix = isPrivate ? '' : ', or remove `memory.repo` to use the central memory';
      return skipped({ reason: 'no_token', message: `\`memory.repo\` is \`${memory.repo}\` but \`memory_repo_token\` is not set. Pass a token that writes \`${memory.repo}\` in \`memory_repo_token\`${fix}.` });
    }
    const memoryOctokit = createOctokit(token);
    const skip = isPrivate ? await privateMemoryRepoSkip(memoryOctokit, memory.repo, owner, repo) : undefined;
    return skip ? skipped(skip) : { store: repoMemoryStore(memoryOctokit, memory.repo, repo) };
  }
  if (isPrivate) {
    return skipped({ reason: 'private_repo', message: 'this repo is private, and the central memory keeps only public repos\' memory. Set `memory.repo` to a private memory repo of the same owner, and pass `memory_repo_token`.' });
  }
  if (token) core.warning('`memory_repo_token` is set without `memory.repo`, so it is unused and memory comes from the central memory. Set `memory.repo` to keep using your own memory repository, such as `<owner>/review-memory`.');
  return { store: serviceMemoryStore(owner, repo, pr) };
}

/** The file of a memory repo's folder that holds the memory entries. */
const ENTRIES_FILE = 'entries.json';
/** The file of a memory repo's folder that holds the fix-rate rows, one JSON line per merged PR. */
const FIX_RATE_FILE = 'metrics/fix-rate.jsonl';

/** The entries of a memory repo's folder, with the id the next entry gets, so an id is never used again. */
interface StoredEntries {
  next_id: number;
  entries: MemoryEntry[];
}

/** Orders entries unused the longest first: by the time of the last use, or of the write when there was none. */
export function byLastUse(a: MemoryEntry, b: MemoryEntry): number {
  return (a.last_hit ?? a.created_at).localeCompare(b.last_hit ?? b.created_at) || a.id - b.id;
}

/** Returns the active entries whose `file` is one of `paths`, and every active entry of a `glob`, `symbol` or `repo` scope. */
function onPaths(entries: MemoryEntry[], paths?: string[]): MemoryEntry[] {
  const wanted = new Set(paths);
  return entries.filter(e => e.status === 'active' && (!paths || e.scope === 'glob' || e.scope === 'symbol' || e.scope === 'repo' || (e.file !== null && wanted.has(e.file))));
}

/** Retires `entry` at `now`. An entry retired already keeps its time. */
function retire(entry: MemoryEntry, now: number): void {
  if (entry.status === 'retired') return;
  entry.status = 'retired';
  entry.retired_at = new Date(now).toISOString();
}

/** Whether `entry` was checked against a newer merge than the one at `mergedAt`. */
function checkedLater(entry: MemoryEntry, mergedAt: string): boolean {
  return !!entry.checked_merge_at && Date.parse(entry.checked_merge_at) > Date.parse(mergedAt);
}

/** Git has no alarm. Apply expiry in memory on read and persist it on the next entry write. */
function gitEntries(text: string | null, now: number): StoredEntries {
  const stored: StoredEntries = text ? JSON.parse(text) as StoredEntries : { next_id: 1, entries: [] };
  for (const entry of stored.entries) {
    if (entry.kind === 'fact' && Date.parse(entry.last_hit ?? entry.created_at) < now - FACT_EXPIRY_MS) retire(entry, now);
  }
  return stored;
}

/** The memory in the folder `folder` of `memoryRepo`, read and written with `octokit`. */
function repoMemoryStore(octokit: Octokit, memoryRepo: string, folder: string): MemoryStore {
  const [owner, repo] = memoryRepo.split('/');
  /** Reads `file`, and throws when it exists and cannot be read. */
  const read = async (file: string): Promise<StoredFile> => {
    const stored = await fetchStoredFile(octokit, owner, repo, `${folder}/${file}`);
    if (stored.sha && stored.text === null) throw new Error(`Cannot read ${file} in ${memoryRepo}`);
    return stored;
  };
  /** Replaces `file`, read at `sha`. Returns `false` when the file changed since it was read. */
  const write = async (file: string, content: string, sha: string | undefined, message: string): Promise<boolean> => {
    try {
      await octokit.rest.repos.createOrUpdateFileContents({
        owner, repo, path: `${folder}/${file}`, message, content: Buffer.from(content).toString('base64'), sha,
        // Not retried. A retry with the same `sha` conflicts again, and after a lost reply the lines would be appended twice.
        request: { retries: 0 },
      });
      return true;
    } catch (error: unknown) {
      if ((error as { status?: number }).status === 409) return false;
      throw error;
    }
  };
  /**
   * Replaces `file` with what `change` makes of its text, `null` for a missing file. Each attempt reads the file again,
   * so a retry after a write conflict changes the latest version. Unchanged text is not written, as it would add an empty commit.
   */
  const update = async (file: string, change: (text: string | null) => string, message: string): Promise<void> => {
    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
      const { sha, text } = await read(file);
      const changed = change(text);
      if (changed === text || await write(file, changed, sha, commitMessage(message))) return;
      if (attempt < MAX_WRITE_ATTEMPTS) core.info(`Write conflict on ${file} in ${memoryRepo}, retrying (attempt ${attempt + 1}/${MAX_WRITE_ATTEMPTS})`);
    }
    throw new Error(`${file} in ${memoryRepo} changed during each of ${MAX_WRITE_ATTEMPTS} attempts, so the change was not saved`);
  };
  /** Applies `change` to the stored entries and returns what it returns. */
  const updateEntries = async <T>(change: (stored: StoredEntries, now: number) => T, message: string): Promise<T> => {
    let result: T;
    await update(ENTRIES_FILE, (text) => {
      const now = Date.now();
      const stored = gitEntries(text, now);
      result = change(stored, now);
      stored.entries = stored.entries.filter(e => e.retired_at === null || Date.parse(e.retired_at) > now - RETIRED_PURGE_MS);
      return `${JSON.stringify(stored, null, 2)}\n`;
    }, message);
    return result!;
  };
  /** Returns active entry `id` of `stored`, or throws when it is missing or retired. */
  const activeEntry = (stored: StoredEntries, id: number): MemoryEntry => {
    const entry = stored.entries.find(e => e.id === id);
    if (!entry) throw new Error(`there is no memory entry ${id} in ${memoryRepo}`);
    if (entry.status !== 'active') throw new Error(`memory entry ${id} in ${memoryRepo} is retired`);
    return entry;
  };
  return {
    name: memoryRepo,
    async readFixRate(limit) {
      const { text } = await read(FIX_RATE_FILE);
      return (text ?? '').split('\n').filter(line => line.trim()).slice(-limit);
    },
    appendFixRate: (row, message) => update(FIX_RATE_FILE, text => `${text ?? ''}${JSON.stringify(row)}\n`, message),
    // Only a missing file has no entries. A file it cannot read throws, so no check runs on a partial store.
    async readEntries(paths) {
      const { text } = await read(ENTRIES_FILE);
      return onPaths(gitEntries(text, Date.now()).entries, paths);
    },
    writeEntry: (entry) => updateEntries((stored, now) => {
      const written: MemoryEntry = {
        ...entry, id: stored.next_id++, score: START_SCORE, hits: 0, last_hit: null, created_at: new Date(now).toISOString(), status: 'active', retired_at: null,
      };
      stored.entries.push(written);
      const active = stored.entries.filter(e => e.kind === entry.kind && e.status === 'active').sort(byLastUse);
      for (const capped of active.slice(0, Math.max(0, active.length - ENTRY_CAPS[entry.kind]))) retire(capped, now);
      return { ...written };
    }, `Write a memory ${entry.kind}`),
    mergeEntry: (id, source, text) => updateEntries((stored, now) => {
      const entry = activeEntry(stored, id);
      entry.score += 1;
      entry.sources = [...entry.sources.filter(known => known.url !== source.url || known.by !== source.by), source].slice(-MAX_SOURCES);
      entry.text = text ?? entry.text;
      entry.last_hit = new Date(now).toISOString();
      return { ...entry };
    }, `Merge into memory entry ${id}`),
    moveEntry: (id, move, mergedAt) => updateEntries(stored => {
      const entry = activeEntry(stored, id);
      if (!entry.file || entry.scope !== move.scope || entry.hash !== move.hash) throw new Error(`Cannot move memory entry ${id}`);
      if (!checkedLater(entry, mergedAt)) {
        entry.file = move.file;
        entry.start_line = move.start_line;
        entry.end_line = move.end_line;
        entry.checked_merge_at = mergedAt;
      }
      return { ...entry };
    }, `Move memory entry ${id}`),
    removeEntry: (id, mergedAt) => updateEntries(stored => {
      const entry = activeEntry(stored, id);
      if (checkedLater(entry, mergedAt)) return { ...entry };
      stored.entries = stored.entries.filter(e => e.id !== id);
      return undefined;
    }, `Remove memory entry ${id}`),
    async useEntries(changes) {
      if (!changes.length) return { updated: [], removed: [], missing: [] };
      return updateEntries((stored, now) => {
        const result: UseResult = { updated: [], removed: [], missing: [] };
        for (const { id, hit, score } of changes) {
          const entry = stored.entries.find(e => e.id === id && e.status === 'active');
          if (!entry) {
            result.missing.push(id);
            continue;
          }
          entry.score += score;
          if (hit) {
            entry.hits++;
            entry.last_hit = new Date(now).toISOString();
          }
          if (entry.score <= 0) {
            stored.entries = stored.entries.filter(e => e.id !== id);
            result.removed.push(id);
          } else result.updated.push(id);
        }
        return result;
      }, 'Update memory use and scores');
    },
    retireEntry: (id) => updateEntries((stored, now) => {
      const entry = stored.entries.find(e => e.id === id);
      if (!entry) throw new Error(`there is no memory entry ${id} in ${memoryRepo}`);
      retire(entry, now);
      return { ...entry };
    }, `Retire memory entry ${id}`),
  };
}

/** The memory the token service keeps for `owner/repo` in the central memory, for the run on `pr`. */
function serviceMemoryStore(owner: string, repo: string, pr: number): MemoryStore {
  // Only a read is tried again after a failure. A change that reached the store would be applied twice.
  const failed = (endpoint: string, status: number) => new Error(`the token service answered ${status} to \`/memory/${endpoint}\``);
  const call = async (endpoint: string, body: object) => {
    const response = await callTokenService(`memory/${endpoint}`, { owner, repo, pr, ...body }, NOTHING_FOR_RUN, endpoint === 'read' || endpoint === 'fix-rate/read');
    if (!response) throw new Error('the run has no OIDC token for the token service');
    // Any other failed reply, also a 403 that is not the service's own, says nothing about the run's memory or the file.
    if (response.unknown) throw failed(endpoint, response.status);
    if (response.status === 403) throw new MemoryRefusedError(endpoint);
    return response;
  };
  /** Sends one entry change, never twice, and returns the entry as stored. */
  const change = async (endpoint: string, body: object): Promise<MemoryEntry> => {
    const response = await call(endpoint, body);
    if (!response.ok) throw failed(endpoint, response.status);
    return (response.data as { entry: MemoryEntry }).entry;
  };
  return {
    name: 'the central memory',
    async readFixRate(limit) {
      const response = await call('fix-rate/read', { limit });
      const rows = (response.data as { rows?: unknown } | undefined)?.rows;
      if (!response.ok || !Array.isArray(rows)) throw failed('fix-rate/read', response.status);
      // The service answers newest first.
      return rows.map(row => JSON.stringify(row)).reverse();
    },
    async appendFixRate(row) {
      const response = await call('fix-rate/append', { row });
      if (!response.ok) throw failed('fix-rate/append', response.status);
    },
    async readEntries(paths) {
      // A read without paths returns every entry, which the caller filters the same way.
      const response = await call('read', paths && paths.length <= MAX_READ_PATHS ? { paths } : {});
      if (!response.ok) throw failed('read', response.status);
      const entries = (response.data as { entries?: unknown } | undefined)?.entries;
      if (!Array.isArray(entries)) throw new Error('The token service reply to `/memory/read` has no `entries`. The central memory needs manki-review/token-service#153.');
      return onPaths(entries as MemoryEntry[], paths);
    },
    writeEntry: (entry) => change('write', { entry }),
    mergeEntry: (id, source, text) => change('merge', { id, source, ...(text !== null && { text }) }),
    moveEntry: (id, move, mergedAt) => change('move', { id, ...move, merged_at: mergedAt }),
    async removeEntry(id, mergedAt) {
      const response = await call('remove', { id, merged_at: mergedAt });
      if (!response.ok) throw failed('remove', response.status);
      return (response.data as { entry?: MemoryEntry }).entry;
    },
    async useEntries(changes) {
      const result: UseResult = { updated: [], removed: [], missing: [] };
      for (let i = 0; i < changes.length; i += MAX_CHANGES) {
        const response = await call('use', { changes: changes.slice(i, i + MAX_CHANGES) });
        if (!response.ok) throw failed('use', response.status);
        const batch = response.data as UseResult;
        result.updated.push(...batch.updated);
        result.removed.push(...batch.removed);
        result.missing.push(...batch.missing);
      }
      return result;
    },
    retireEntry: (id) => change('retire', { id }),
  };
}

/**
 * Sanitize text before embedding it into a prompt context.
 * Replaces angle brackets with fullwidth equivalents to prevent XML-style tag
 * injection, and strips backticks to avoid breaking fenced code block delimiters.
 */
export function sanitizeForPromptEmbed(text: string): string {
  return text
    .replace(/`/g, "'")
    .replace(/</g, '\uFF1C')
    .replace(/>/g, '\uFF1E');
}

/**
 * Reads `path`. A missing file gives no sha and no text, and any other failure of the read throws. A file over 1 MB,
 * whose content the contents API leaves out, is read as its blob, and one whose blob fails gives its sha and no text.
 */
async function fetchStoredFile(
  octokit: Octokit,
  owner: string,
  repo: string,
  path: string,
): Promise<StoredFile> {
  let data: Awaited<ReturnType<Octokit['rest']['repos']['getContent']>>['data'];
  try {
    ({ data } = await octokit.rest.repos.getContent({ owner, repo, path }));
  } catch (error: unknown) {
    if ((error as { status?: number }).status === 404) return { text: null };
    throw error;
  }
  if (!('sha' in data)) return { text: null };
  if ('content' in data && data.encoding === 'base64') return { sha: data.sha, text: Buffer.from(data.content, 'base64').toString('utf-8') };
  if (data.type !== 'file') return { sha: data.sha, text: null };
  try {
    const blob = await octokit.rest.git.getBlob({ owner, repo, file_sha: data.sha });
    return { sha: data.sha, text: Buffer.from(blob.data.content, blob.data.encoding === 'base64' ? 'base64' : 'utf-8').toString('utf-8') };
  } catch (error) {
    core.info(`Could not read the blob of ${path}: ${error}`);
    return { sha: data.sha, text: null };
  }
}

const MAX_WRITE_ATTEMPTS = 3;
const MAX_MESSAGE_LENGTH = 72;

/** Redacts the commit message before shortening it, so no part of a secret is published. */
function commitMessage(message: string): string {
  return redactSecrets(message).slice(0, MAX_MESSAGE_LENGTH);
}
