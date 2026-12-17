import * as core from '@actions/core';

import { githubRepoFiles, hasWriteAccess } from './github';
import type { MemoryEntry, MemoryStore } from './memory';
import { forget, FORGET_USAGE, MemoryAccess, remember, RememberedAt, REMEMBER_USAGE, rememberedWords } from './memory-commands';
import { saveMemory } from './memory-entries';
import type { LLMClient } from './providers';

jest.mock('./github', () => ({ ...jest.requireActual('./github'), hasWriteAccess: jest.fn(), githubRepoFiles: jest.fn() }));
jest.mock('./memory-entries', () => ({ ...jest.requireActual('./memory-entries'), saveMemory: jest.fn() }));

const octokit = {} as never;
const CLIENT = {} as LLMClient;
const ENTRY = {
  id: 7, kind: 'fact', text: 'The caller checks the input of `parse`.', scope: 'lines', pattern: null, file: 'src/parse.ts', start_line: 3, end_line: 4,
} as MemoryEntry;
const AT = { origin: { from: 'lines' as const, file: 'src/parse.ts', start_line: 3, end_line: 4 }, ref: 'head-sha' };
const INPUT = { words: 'The caller checks the input of `parse`.', by: 'alice', url: 'https://github.com/o/r/pull/1#discussion_r9' };

/** Memory that opens `store`, with `src/secret.ts` closed and changed by the PR. */
function access(store: Partial<MemoryStore> = {}): MemoryAccess & { client: jest.Mock } {
  const client = jest.fn(() => CLIENT);
  return { open: async () => ({ store: store as MemoryStore, client, closedPaths: ['src/secret.ts'], closedFiles: ['src/secret.ts'] }), client };
}

describe('memory commands', () => {
  beforeEach(() => {
    jest.mocked(hasWriteAccess).mockReset().mockImplementation(async (_o, _ow, _r, login) => login === 'alice');
    jest.mocked(saveMemory).mockReset();
    jest.mocked(githubRepoFiles).mockReset().mockReturnValue({ read: async (path: string) => `text of ${path}`, list: async () => [] });
    jest.spyOn(core, 'warning').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads the words after the command as written, with their case, code and later lines', () => {
    expect(rememberedWords('Note.\n/manki remember `Parse` returns null\non empty input.')).toBe('`Parse` returns null\non empty input.');
    expect(rememberedWords('@manki REMEMBER')).toBe('');
  });

  it('saves a fact tied to where it was posted, read at its commit without closed files, and names the sentence, scope and how to remove it', async () => {
    jest.mocked(saveMemory).mockResolvedValue({ outcome: 'written', entry: ENTRY, retired: [3, 4] });
    const memory = access();
    const at = jest.fn(async () => AT);

    const note = await remember(octokit, 'o', 'r', INPUT, at, memory);

    expect(note).toBe([
      'Saved as memory entry 7: The caller checks the input of `parse`.',
      'Scope: lines src/parse.ts:3-4.',
      'Saving it retired memory entries 3, 4.',
      'Remove it with `/manki forget 7`. Saved facts are used once memory is switched on.',
    ].join('\n\n'));
    const [memoryArg, ctx] = jest.mocked(saveMemory).mock.calls[0];
    expect(memoryArg).toEqual({ kind: 'fact', words: INPUT.words, origin: AT.origin, source: { url: INPUT.url, by: 'alice' } });
    expect(ctx).toMatchObject({ client: CLIENT, owner: 'o', repo: 'r' });
    expect(githubRepoFiles).toHaveBeenCalledWith(octokit, 'o', 'r', 'head-sha');
    expect(await ctx.readFile('src/parse.ts')).toBe('text of src/parse.ts');
    // A closed file reads as missing, so a fact citing it is refused as citing no code.
    expect(await ctx.readFile('src/secret.ts')).toBeNull();
  });

  it('keeps closed files out of the check of a fact from the PR conversation, so a glob only a closed file matches is refused', async () => {
    jest.mocked(saveMemory).mockImplementation(jest.requireActual<typeof import('./memory-entries')>('./memory-entries').saveMemory);
    const sendMessage = jest.fn(async () => ({ content: JSON.stringify({ text: 'Keys load lazily.', scope: 'glob', pattern: 'src/secret*' }) }));
    const store = { readEntries: jest.fn(async () => []), writeEntry: jest.fn() };
    const memory: MemoryAccess = { open: async () => ({ store: store as unknown as MemoryStore, client: () => ({ sendMessage }) as unknown as LLMClient, closedPaths: ['src/secret.ts', 'vendor/keys/**', '/lib/creds.ts', 'src/routes/$id.tsx', 'app/\\[id\\].tsx', 'docs/Secret Plan.md', 'docs/Key Rota.md', '/ops/Old Keys/**', 'runbooks/*.md', 'credentials'], closedFiles: ['src/secret.ts', 'vendor/keys/creds.ts', 'lib/creds.ts', 'docs/Secret Plan.md'] }) };
    const list = async () => ['README.md', 'credentials', 'runbooks/Old Keys.md', 'runbooks/a, b.md', 'vendor/keys/README.md'];
    jest.mocked(githubRepoFiles).mockReturnValue({ read: async (path: string) => `text of ${path}`, list });
    const at = async () => ({ origin: { from: 'comment' as const, prFiles: ['src/secret.ts', 'src/parse.ts'] }, ref: 'head-sha' });

    expect(await remember(octokit, 'o', 'r', INPUT, at, memory)).toMatch(/^Nothing was saved, since it could not be tied to code\./);
    const [, message] = sendMessage.mock.calls[0] as unknown as [string, string];
    expect(message).toContain('- src/parse.ts');
    expect(message).not.toContain('secret');
    expect(store.readEntries).toHaveBeenCalledWith(['src/parse.ts']);
    expect(store.writeEntry).not.toHaveBeenCalled();

    // Words that name a closed file are refused before the check, so an answer of `repo` cannot save them repo-wide.
    // That holds for a closed file of the PR named by its file name, either name of a closed rename, a closed file the
    // PR does not touch, a path in markdown emphasis, after a `:`, URL-encoded or at the end of a link, a name that
    // holds punctuation or a space, also of a closed file the PR does not touch or one only a wildcard covers, on an
    // issue and in a thread on an open file.
    sendMessage.mockClear().mockResolvedValue({ content: JSON.stringify({ text: 'Keys load lazily.', scope: 'repo' }) });
    const refused = 'Nothing was saved, since it names a file that `closed_paths` closes, which memory never cites.';
    const onIssue = async () => ({ origin: { from: 'comment' as const, prFiles: [] }, ref: 'main' });
    for (const [words, place] of [
      ['secret.ts loads keys lazily.', at],
      ['vendor/keys/main.pem is rotated monthly.', at],
      ['`src/secret.ts:12` loads keys lazily.', onIssue],
      ['See /vendor/keys/README.md#rotation, (vendor/keys/old.pem).', onIssue],
      ['./src/secret.ts loads keys lazily.', async () => AT],
      ['secret.ts loads keys lazily.', async () => AT],
      ['creds.ts was moved, see keys/creds.ts.', onIssue],
      ['**vendor/keys/a.pem** is rotated.', onIssue],
      ['__src/secret.ts__ loads keys lazily.', onIssue],
      ['Rotation is in path=vendor/keys/a.pem|see:vendor/keys/b.pem.', onIssue],
      ['See https://github.com/o/r/blob/main/vendor/keys/a.pem for it.', onIssue],
      ['~~vendor/keys/a.pem~~ is rotated.', onIssue],
      ['~~src/secret.ts~~ loads keys lazily.', onIssue],
      ['See vendor%2Fkeys%2Fa.pem.', onIssue],
      ['../vendor/keys/a.pem is rotated.', onIssue],
      ['src/routes/$id.tsx loads keys lazily.', onIssue],
      ['Keys load lazily (see app/[id].tsx).', onIssue],
      ['See https://github.com/o/r/blob/main/app/%5Bid%5D.tsx?plain=1#L3.', onIssue],
      ['docs/Secret Plan.md says it.', onIssue],
      ['[The plan](docs/Secret%20Plan.md) says it.', onIssue],
      ['Secret Plan.md, 100%ff sure.', onIssue],
      ['Rotation follows docs/Key Rota.md.', onIssue],
      ['Keys rotate monthly (see docs/Key Rota.md).', onIssue],
      ['[The rota](docs/Key%20Rota.md) says it.', onIssue],
      ['Read ops/Old Keys/main.pem first.', onIssue],
      ['See runbooks/Old Keys.md.', onIssue],
      ['[it](runbooks/Old%20Keys.md) lists them.', onIssue],
      ['The keys are listed in runbooks/Old\nKeys.md.', onIssue],
      ['runbooks/a, b.md lists them.', onIssue],
    ] as const) {
      expect(await remember(octokit, 'o', 'r', { ...INPUT, words }, place, memory)).toBe(refused);
    }
    expect(sendMessage).not.toHaveBeenCalled();
    expect(store.writeEntry).not.toHaveBeenCalled();

    // Words that only look like paths, name an open file beside a closed folder or by a relative path, or hold a closed
    // file name inside a longer name or at the end of another path, reach the check.
    const open = [
      'vendor/README.md, mysecret.ts and https://example.com/keys say e.g. keys rotate...',
      'my_secret.ts, my-secret.ts, secret.ts.bak, other/secret.ts and [id]/secret.ts load keys lazily.',
      '../shared/config.ts, ./../config.ts and ~/config.ts load keys lazily.',
      'src//parse.ts loads keys lazily.',
      'The docs/Key file, Rota.md and ops/Old hold no keys.',
      'Outside runbooks/ README.md lists no keys.',
      'README.md lists no keys.',
      'The caller checks the credentials.',
      'a/'.repeat(30_000),
    ];
    const started = Date.now();
    for (const words of open) await remember(octokit, 'o', 'r', { ...INPUT, words }, onIssue, memory);
    expect(sendMessage).toHaveBeenCalledTimes(open.length);
    // The long word of slashes is cut, so checking it takes no noticeable time.
    expect(Date.now() - started).toBeLessThan(5_000);

    // A thread on a closed file cites no code it may read, so the fact is refused before the check.
    sendMessage.mockClear();
    const onClosed = async () => ({ origin: { from: 'lines' as const, file: 'src/secret.ts', start_line: 1, end_line: 1 }, ref: 'head-sha' });
    expect(await remember(octokit, 'o', 'r', INPUT, onClosed, memory)).toBe('Nothing was saved, since the lines it is about are not in the repository.');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['merges into an existing entry', { outcome: 'merged' as const, entry: ENTRY, retired: [] }, 'This says the same as memory entry 7, so it was merged into it: The caller checks the input of `parse`.\n\nScope: lines src/parse.ts:3-4.\n\nRemove it with `/manki forget 7`. Saved facts are used once memory is switched on.'],
    ['is refused for its scope', { outcome: 'refused' as const, reason: 'scope' as const }, 'Nothing was saved, since it could not be tied to code. Name a file or function this PR changes, post it in a review thread on the lines it is about, or name no code for a fact about the whole repository.'],
    ['is refused for cited lines that are not there', { outcome: 'refused' as const, reason: 'no_code' as const }, 'Nothing was saved, since the lines it is about are not in the repository.'],
    ['is refused for a failed check', { outcome: 'refused' as const, reason: 'check_failed' as const }, 'Nothing was saved, since Manki could not check it. Try again later.'],
    ['is refused for its scope on an issue', { outcome: 'refused' as const, reason: 'scope' as const }, 'Nothing was saved, since it could not be tied to code. On an issue a fact can name a function or type, or name no code for a fact about the whole repository.', { origin: { from: 'comment' as const, prFiles: [] }, ref: 'main' }],
  ])('answers a fact that %s', async (_, saved, note, at: RememberedAt = AT) => {
    jest.mocked(saveMemory).mockResolvedValue(saved);
    expect(await remember(octokit, 'o', 'r', INPUT, async () => at, access())).toBe(note);
  });

  it('saves nothing without words, without write access or without memory, and answers a failure without throwing', async () => {
    const at = jest.fn(async () => AT);
    expect(await remember(octokit, 'o', 'r', { ...INPUT, words: '' }, at, access())).toBe(REMEMBER_USAGE);
    expect(await remember(octokit, 'o', 'r', { ...INPUT, by: 'visitor' }, at, access())).toBe('Nothing was saved, since only people with write access can save memory.');
    expect(await remember(octokit, 'o', 'r', { ...INPUT, by: undefined }, at, access())).toBe('Nothing was saved, since only people with write access can save memory.');
    expect(await remember(octokit, 'o', 'r', INPUT, at, undefined)).toBe('Nothing was saved, since review memory is off for this repository (`memory.enabled`).');
    const skipped: MemoryAccess = { open: async () => ({ skip: 'the memory repo is not private' }) };
    expect(await remember(octokit, 'o', 'r', INPUT, at, skipped)).toBe('Nothing was saved, since the memory repo is not private.');
    expect(at).not.toHaveBeenCalled();
    expect(saveMemory).not.toHaveBeenCalled();

    jest.mocked(saveMemory).mockRejectedValue(new Error('the token service answered 502'));
    expect(await remember(octokit, 'o', 'r', INPUT, at, access())).toBe('Could not save this memory. The run log has the reason.');
    expect(core.warning).toHaveBeenCalledWith(`Failed to save the memory from ${INPUT.url}: Error: the token service answered 502`);
    const failing: MemoryAccess = { open: async () => { throw new Error('no dedup credentials'); } };
    expect(await remember(octokit, 'o', 'r', INPUT, at, failing)).toBe('Could not save this memory. The run log has the reason.');

    // Without the repository's files a closed name cannot be ruled out.
    jest.mocked(saveMemory).mockClear();
    jest.mocked(githubRepoFiles).mockReturnValue({ read: jest.fn(), list: async () => { throw new Error('no tree'); } });
    expect(await remember(octokit, 'o', 'r', INPUT, at, access())).toBe('Could not save this memory. The run log has the reason.');
    expect(saveMemory).not.toHaveBeenCalled();
  });

  it('removes an entry by its id for someone with write access, and answers every other case without throwing', async () => {
    const retireEntry = jest.fn(async (id: number) => ({ ...ENTRY, id, status: 'retired' as const }));
    expect(await forget(octokit, 'o', 'r', '7', 'alice', access({ retireEntry }))).toBe('Removed memory entry 7: The caller checks the input of `parse`.');
    expect(await forget(octokit, 'o', 'r', '#8', 'alice', access({ retireEntry }))).toBe('Removed memory entry 8: The caller checks the input of `parse`.');
    expect(retireEntry.mock.calls).toEqual([[7], [8]]);

    expect(await forget(octokit, 'o', 'r', '', 'alice', access({ retireEntry }))).toBe(FORGET_USAGE);
    expect(await forget(octokit, 'o', 'r', 'old learning', 'alice', access({ retireEntry }))).toBe(FORGET_USAGE);
    expect(await forget(octokit, 'o', 'r', '7', 'visitor', access({ retireEntry }))).toBe('Nothing was removed, since only people with write access can remove memory.');
    expect(await forget(octokit, 'o', 'r', '7', 'alice', undefined)).toBe('Nothing was removed, since review memory is off for this repository (`memory.enabled`).');
    expect(retireEntry).toHaveBeenCalledTimes(2);

    const missing = jest.fn(async () => { throw new Error('there is no memory entry 9'); });
    expect(await forget(octokit, 'o', 'r', '9', 'alice', access({ retireEntry: missing }))).toBe('Could not remove memory entry 9. It may not exist. The run log has the reason.');
    expect(core.warning).toHaveBeenCalledWith('Failed to remove memory entry 9: Error: there is no memory entry 9');
  });
});
