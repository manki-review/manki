import * as core from '@actions/core';

import type { PostedOutcome } from './fix-rate';
import type { MemoryStore } from './memory';
import { saveMemory } from './memory-entries';
import type { NewMemory } from './memory-entries';
import { mergedRecords, saveMergedMemory } from './memory-merge';
import type { MergedRecords, ReadLines } from './memory-merge';
import type { LLMClient } from './providers';
import type { PreviousFinding } from './recap';
import { makeFindingFingerprintEntry, makeRoundContext } from './test-utils';
import type { FindingFingerprintEntry } from './types';

jest.mock('./memory-entries', () => ({ ...jest.requireActual('./memory-entries'), saveMemory: jest.fn() }));

// `hashCitedLines` covers two lines around the cited ones, so the cited lines sit away from the ends of the file.
const A = ['// Parses the input.', '', 'function parse(input) {', '  if (!input) return null;', '  return input.trim();', '}', '', 'export { parse };'];
const B = ['// Runs it.', '', 'export function main(input) {', '  return input ? parse(input) : null;', '}', '', 'export { main };'];
/** The files at the round's commit `c1` and at the merge `m1`, which moved `src/a.ts` down a line. */
const FILES: Record<string, Record<string, string[]>> = {
  c1: { 'src/a.ts': A, 'src/b.ts': B },
  m1: { 'src/a.ts': ['// moved down', ...A], 'src/b.ts': B },
};
const readLines: ReadLines = async (ref, file) => FILES[ref]?.[file];

const entry = (title: string, file: string, lineStart: number, overrides: Partial<FindingFingerprintEntry> = {}): FindingFingerprintEntry => ({
  ...makeFindingFingerprintEntry({ title, file, lineStart }), ...overrides,
});
const thread = (threadId: string, overrides: Partial<PreviousFinding>): PreviousFinding => ({
  title: 'Input is not checked', file: 'src/a.ts', line: 4, severity: 'warning', status: 'resolved', threadId, threadUrl: `https://github.com/o/r/pull/1#${threadId}`, ...overrides,
});
const outcome = (e: FindingFingerprintEntry, fate: PostedOutcome['outcome'] = 'dismissed', changed = false): PostedOutcome => ({
  entry: e, commitSha: 'c1', round: 1, copies: [e.fingerprint], outcome: fate, changed,
});

// A resolve without a fix, a withdrawal on a writer's reply that cites a line, a refuter's answer citing two places and
// one citing one, and a dismissed finding whose lines changed.
const resolved = entry('Input is not checked', 'src/a.ts', 4, { threadId: 'T1' });
const withdrawn = entry('Main skips the check', 'src/b.ts', 4, { threadId: 'T2' });
const refuted = entry('Parse crashes on null', 'src/a.ts', 5, {
  refutation: { outcome: 'disproved', reason: 'Main checks the input before parse.', proof: ['src/b.ts:4', 'src/a.ts:4'], files: ['src/b.ts'], codeDigest: 'd' },
});
const checked = entry('Main passes null', 'src/b.ts', 4, {
  refutation: { outcome: 'disproved', reason: 'Parse returns early on null.', proof: ['src/a.ts:4'], files: ['src/a.ts'], codeDigest: 'd' },
});
const changed = entry('Trim drops tabs', 'src/a.ts', 5, { threadId: 'T3' });
// A warning listed in a review body that a writer dismissed, credited by the dismiss record.
const listed = entry('Main logs the input', 'src/b.ts', 3, { posted: 'body' });
const RECORDS: MergedRecords = {
  number: 1, headSha: 'c1', mergedSha: 'm1',
  rounds: [makeRoundContext(1, { meta: { prNumber: 1, commitSha: 'c1', round: 1, timestamp: '2026-11-30T00:00:00Z', mankiVersion: '7.10.0' }, findings: { count: 6, severityCounts: {}, entries: [resolved, withdrawn, refuted, checked, changed, listed] } })],
  posted: [
    outcome(resolved), outcome(withdrawn), outcome(refuted, 'unanswered'), outcome(checked, 'unanswered'), outcome(changed, 'dismissed', true),
    { ...outcome(listed), dismissedBy: 'maintainer' },
  ],
  threads: [
    thread('T1', { resolvedByLogin: 'maintainer' }),
    thread('T2', {
      file: 'src/b.ts', waiver: 'Withdrawn', decidedWithoutFix: true, originalCommit: 'c1',
      withdrawal: { answer: 'Withdrawn. Main checks the input.', places: ['src/b.ts:4'], repliedBy: 'alice', reply: 'Main checks it first.', head: 'c1' },
    }),
    thread('T3', { resolvedByLogin: 'maintainer' }),
  ],
  writers: new Set(['alice', 'maintainer']),
};

const CTX = {
  store: {} as MemoryStore, client: {} as LLMClient, octokit: {} as never, owner: 'o', repo: 'r', readLines, prUrl: 'https://github.com/o/r/pull/1',
};

describe('saveMergedMemory', () => {
  beforeEach(() => {
    jest.mocked(saveMemory).mockReset();
    jest.spyOn(core, 'warning').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('saves each decision and each fact citing one place at the merge commit, credited to who decided, and lists what happened', async () => {
    let id = 0;
    jest.mocked(saveMemory).mockImplementation(async memory => {
      if (memory.source.by === 'merger' && memory.origin.from === 'lines' && memory.origin.file === 'src/a.ts') throw new Error('the store failed');
      if (memory.kind === 'fact' && memory.source.by === 'alice') return { outcome: 'refused', reason: 'no_code' };
      return { outcome: memory.kind === 'decision' && memory.source.by === 'alice' ? 'merged' : 'written', entry: { id: ++id } as never, retired: [] };
    });

    const writes = await saveMergedMemory(RECORDS, { ...CTX, mergedBy: 'merger' });

    const saved = jest.mocked(saveMemory).mock.calls.map(([memory]) => memory);
    expect(saved).toEqual<NewMemory[]>([
      // The resolved finding's lines moved down a line by the merge. The changed finding gives nothing.
      {
        kind: 'decision', words: '', origin: { from: 'lines', file: 'src/a.ts', start_line: 5, end_line: 5 }, source: { url: 'https://github.com/o/r/pull/1#T1', by: 'maintainer' },
        finding: expect.objectContaining({ severity: 'warning', title: 'Input is not checked' }),
      },
      {
        kind: 'decision', words: 'Main checks it first.', origin: { from: 'lines', file: 'src/b.ts', start_line: 4, end_line: 4 },
        source: { url: 'https://github.com/o/r/pull/1#T2', by: 'alice' }, finding: expect.objectContaining({ title: 'Main skips the check' }),
      },
      // A dismissed listed warning has no thread, so its source is the PR.
      {
        kind: 'decision', words: '', origin: { from: 'lines', file: 'src/b.ts', start_line: 3, end_line: 3 }, source: { url: CTX.prUrl, by: 'maintainer' },
        finding: expect.objectContaining({ title: 'Main logs the input' }),
      },
      {
        kind: 'fact', words: '', statement: 'Withdrawn. Main checks the input.', origin: { from: 'lines', file: 'src/b.ts', start_line: 4, end_line: 4 },
        source: { url: 'https://github.com/o/r/pull/1#T2', by: 'alice' },
      },
      // A refuter's answer is credited to who merged the PR, and one citing two places gives nothing.
      { kind: 'fact', words: '', statement: 'Parse returns early on null.', origin: { from: 'lines', file: 'src/a.ts', start_line: 5, end_line: 5 }, source: { url: CTX.prUrl, by: 'merger' } },
    ]);
    expect(writes).toEqual({
      written: [{ id: 1, kind: 'decision' }, { id: 3, kind: 'decision' }],
      merged: [{ id: 2, kind: 'decision' }],
      refused: [{ kind: 'fact', reason: 'multi_place' }, { kind: 'fact', reason: 'no_code' }, { kind: 'fact', reason: 'failed' }],
    });
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Failed to save a memory fact from https://github.com/o/r/pull/1: Error: the store failed'));
    // The check reads the cited files at the merge commit.
    expect(await jest.mocked(saveMemory).mock.calls[0][1].readFile('src/a.ts')).toBe(['// moved down', ...A].join('\n'));
  });

  it('credits a refuter\'s fact to nobody without who merged, and saves nothing when the code or the records cannot be read', async () => {
    jest.mocked(saveMemory).mockResolvedValue({ outcome: 'refused', reason: 'no_write_access' });

    const unmerged = await saveMergedMemory(RECORDS, CTX);
    expect(jest.mocked(saveMemory).mock.calls.map(([memory]) => memory.source.by)).toEqual(['maintainer', 'alice', 'maintainer', 'alice']);
    expect(unmerged.refused).toEqual([{ kind: 'fact', reason: 'multi_place' }, ...Array(5).fill(expect.objectContaining({ reason: 'no_write_access' }))]);

    jest.mocked(saveMemory).mockClear();
    const failing: ReadLines = async () => {
      throw new Error('Could not read src/a.ts at c1');
    };
    expect(await saveMergedMemory(RECORDS, { ...CTX, readLines: failing })).toEqual({ written: [], merged: [], refused: [], skipped: 'the code of the merge could not be read' });
    // An outcome that could not be read may rule an entry out, so a merge read in part saves nothing.
    expect(await saveMergedMemory({ ...RECORDS, readInPart: true }, CTX)).toEqual({ written: [], merged: [], refused: [], skipped: 'the records of the merge were read only in part' });
    expect(saveMemory).not.toHaveBeenCalled();
  });
});

describe('mergedRecords', () => {
  it('asks for write access of each person a thread dismiss or a review body dismiss credits, once each', async () => {
    const mayWrite = jest.fn(async (login: string) => login !== 'visitor');
    const recap = { priorRounds: RECORDS.rounds, previousFindings: [thread('T1', { waiver: 'dismiss', dismissedBy: 'maintainer' }), thread('T3', { waiver: 'dismiss', dismissedBy: 'visitor' })] };
    const posted = [{ ...outcome(listed), dismissedBy: 'maintainer' }, { ...outcome(resolved), dismissedBy: 'carol' }];

    const records = await mergedRecords({} as never, 'o', 'r', { number: 1, headSha: 'c1', mergedSha: 'm1' }, { recap, posted, partial: false }, mayWrite);

    expect(mayWrite.mock.calls.map(([login]) => login)).toEqual(['maintainer', 'visitor', 'carol']);
    expect([...records.writers]).toEqual(['maintainer', 'carol']);
    expect(records.readInPart).toBeUndefined();
  });
});
