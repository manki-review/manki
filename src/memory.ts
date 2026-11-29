import * as core from '@actions/core';
import * as github from '@actions/github';

import { callTokenService, createOctokit, NOTHING_FOR_RUN } from './auth';
import { MemorySkipReason } from './types';
import { redactSecrets, redactSecretsDeep } from './utils';

type Octokit = ReturnType<typeof github.getOctokit>;

interface StoredFile {
  sha?: string;
  /** Decoded content, or `null` when the file is missing or too large to read. */
  text: string | null;
}

/** Where a repo's review memory lives. `file` names a file of the repo's own folder, such as `metrics/fix-rate.jsonl`. */
export interface MemoryStore {
  /** Names the memory repository in log lines. */
  readonly name: string;
  read(file: string): Promise<StoredFile>;
  /** Appends `lines` to `file`, creating it when missing. */
  append(file: string, lines: string[], message: string): Promise<void>;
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
 * `memory_repo_token`, or else the central memory repository through the token service. A private repo never uses the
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
    return skipped({ reason: 'private_repo', message: 'this repo is private, and the central memory repository keeps only public repos\' memory. Set `memory.repo` to a private memory repo of the same owner, and pass `memory_repo_token`.' });
  }
  if (token) core.warning('`memory_repo_token` is set without `memory.repo`, so it is unused and memory comes from the central memory repository. Set `memory.repo` to keep using your own memory repository, such as `<owner>/review-memory`.');
  return { store: serviceMemoryStore(owner, repo, pr) };
}

/** The memory in the folder `folder` of `memoryRepo`, read and written with `octokit`. */
function repoMemoryStore(octokit: Octokit, memoryRepo: string, folder: string): MemoryStore {
  const [owner, repo] = memoryRepo.split('/');
  const read = (file: string) => fetchStoredFile(octokit, owner, repo, `${folder}/${file}`);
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
   * so a retry after a write conflict changes the latest version.
   */
  const update = async (file: string, change: (text: string | null) => string, message: string): Promise<void> => {
    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
      const { sha, text } = await read(file);
      if (sha && text === null) throw new Error(`Cannot read ${file} to update it`);
      if (await write(file, change(text), sha, message)) return;
      if (attempt < MAX_WRITE_ATTEMPTS) core.info(`Write conflict on ${file} in ${memoryRepo}, retrying (attempt ${attempt + 1}/${MAX_WRITE_ATTEMPTS})`);
    }
    throw new Error(`${file} in ${memoryRepo} changed during each of ${MAX_WRITE_ATTEMPTS} attempts, so the change was not saved`);
  };
  return {
    name: memoryRepo,
    read,
    append: (file, lines, message) => update(file, text => `${text ?? ''}${lines.map(line => `${line}\n`).join('')}`, message),
  };
}

type ServiceFile = { text?: unknown; sha?: unknown } | null | undefined;

/** The file in a `/memory/read` reply. A file with a sha but no text is one that exists and could not be read. */
function serviceFile(file: ServiceFile): StoredFile {
  return typeof file?.sha === 'string' ? { sha: file.sha, text: typeof file.text === 'string' ? file.text : null } : { text: null };
}

/** The memory the token service keeps for `owner/repo` in the central memory repository, for the run on `pr`. */
function serviceMemoryStore(owner: string, repo: string, pr: number): MemoryStore {
  // Only the read is tried again after a failure. An append that reached the repository would be applied twice.
  const failed = (endpoint: string, status: number) => new Error(`the token service answered ${status} to \`/memory/${endpoint}\``);
  const call = async (endpoint: string, body: object) => {
    const response = await callTokenService(`memory/${endpoint}`, { owner, repo, pr, ...body }, NOTHING_FOR_RUN, endpoint === 'read');
    if (!response) throw new Error('the run has no OIDC token for the token service');
    // Any other failed reply, also a 403 that is not the service's own, says nothing about the run's memory or the file.
    if (response.unknown) throw failed(endpoint, response.status);
    if (response.status === 403) throw new MemoryRefusedError(endpoint);
    return response;
  };
  return {
    name: 'the central memory',
    async read(file) {
      const response = await call('read', { file });
      if (!response.ok) throw failed('read', response.status);
      return serviceFile((response.data as { repo?: Record<string, ServiceFile> } | undefined)?.repo?.[file]);
    },
    async append(file, lines, message) {
      const response = await call('append', { file, lines, message });
      if (!response.ok) throw failed('append', response.status);
    },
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

/** Appends `entry` as a JSON line to the repo's `file`, creating the file when it is missing. Secret values are redacted before serializing. */
export async function appendMemoryLine(store: MemoryStore, file: string, entry: unknown, message: string): Promise<void> {
  await store.append(file, [JSON.stringify(redactSecretsDeep(entry))], commitMessage(message));
}

async function fetchStoredFile(
  octokit: Octokit,
  owner: string,
  repo: string,
  path: string,
): Promise<StoredFile> {
  try {
    const { data } = await octokit.rest.repos.getContent({ owner, repo, path });
    if (!('sha' in data)) return { text: null };
    const text = 'content' in data && data.encoding === 'base64'
      ? Buffer.from(data.content, 'base64').toString('utf-8')
      : null;
    return { sha: data.sha, text };
  } catch {
    return { text: null };
  }
}

const MAX_WRITE_ATTEMPTS = 3;
const MAX_MESSAGE_LENGTH = 72;

/** Redacts the commit message before shortening it, so no part of a secret is published. */
function commitMessage(message: string): string {
  return redactSecrets(message).slice(0, MAX_MESSAGE_LENGTH);
}
