import { stringifyFindingFingerprint } from '../src/finding-fingerprint';
import type { PostedOutcome } from '../src/fix-rate';
import type { PrCommit } from '../src/memory-rules';
import type { PreviousFinding } from '../src/recap';
import { makeFindingFingerprintEntry, makeRoundContext } from '../src/test-utils';
import type { FindingFingerprintEntry, RoundContext } from '../src/types';
import * as github from '@actions/github';
import { createHash } from 'crypto';

import { githubLines, GoneCommit } from '../src/memory-merge';
import type { ReadLines } from '../src/memory-merge';
import { memoryOf, renderReplay, replay, watchFailures } from './memory-replay';
import type { MergedRecords } from './memory-replay';

// `hashCitedLines` covers two lines around the cited ones, so the cited lines sit away from the ends of the file.
const A = ['// Parses the input.', '', 'function parse(input) {', '  if (!input) return null;', '  return input.trim();', '}', '', 'export { parse };'];
const B = ['export function main(input) {', '  return input ? parse(input) : null;', '}'];

/** The files at each commit: the first PR's round and merge, then the second PR's two rounds, which edit both files. */
const FILES: Record<string, Record<string, string[]>> = {
  c0: { 'src/b.ts': ['export function main(raw) {', ...B.slice(1)] },
  c1: { 'src/a.ts': A, 'src/b.ts': B, 'src/c.ts': ['const gone = 1;'] },
  m1: { 'src/a.ts': ['// moved down', ...A], 'src/b.ts': B },
  p1: { 'src/b.ts': B },
  p1x: { 'src/b.ts': ['export function main(raw) {', ...B.slice(1)] },
  p2c1: { 'src/a.ts': ['// moved down', ...A], 'src/b.ts': B },
  p2c2: { 'src/a.ts': ['function parse(input) {', '  return input?.trim();', '}'], 'src/b.ts': ['export function main(input) {', '  return parse(input);', '}'] },
};
const readLines: ReadLines = async (ref, file) => {
  if (ref === 'gone') throw new GoneCommit('GitHub no longer has commit gone');
  return FILES[ref]?.[file];
};

const entry = (title: string, file: string, lineStart: number, lineEnd: number, overrides: Partial<FindingFingerprintEntry> = {}): FindingFingerprintEntry => ({
  ...makeFindingFingerprintEntry({ title, file, lineStart, lineEnd }), ...overrides,
});
/** A round that ran for a minute up to `timestamp`. */
const round = (n: number, prNumber: number, commitSha: string, timestamp: string, entries: FindingFingerprintEntry[], files: string[]): RoundContext => makeRoundContext(n, {
  meta: { prNumber, commitSha, round: n, timestamp, mankiVersion: '7.10.0' },
  usage: { wallClockMs: 60_000 },
  diff: { lines: 1, additions: 1, deletions: 0, filesReviewed: files.length, fileTypes: {}, perFile: files.map(path => ({ path, additions: 1, deletions: 0, changeType: 'modified' as const })) },
  findings: { count: entries.length, severityCounts: {}, entries },
});
const thread = (threadId: string, overrides: Partial<PreviousFinding>): PreviousFinding => ({
  title: 'Input is not checked', file: 'src/a.ts', line: 2, severity: 'warning', status: 'resolved', threadId, threadUrl: `https://example.test/${threadId}`, ...overrides,
});

const dismissed = entry('Input is not checked', 'src/a.ts', 4, 5, { threadId: 'T1' });
const refuted = entry('Main skips the check', 'src/b.ts', 2, 2, {
  refutation: { outcome: 'disproved', reason: 'Main checks the input before parse.', proof: ['src/b.ts:2'], files: ['src/b.ts'], codeDigest: 'd' },
});
const onGoneFile = entry('Unused constant', 'src/c.ts', 1, 1, { threadId: 'T2' });
const FIRST: MergedRecords = {
  number: 1, mergedAt: '2025-01-15T00:00:00Z', headSha: 'c1', mergedSha: 'm1',
  rounds: [round(1, 1, 'c1', '2025-01-10T00:00:00Z', [dismissed, refuted, onGoneFile], ['src/a.ts', 'src/b.ts'])],
  posted: [dismissed, refuted, onGoneFile].map((e): PostedOutcome => ({ entry: e, commitSha: 'c1', round: 1, copies: [e.fingerprint], outcome: e === refuted ? 'unanswered' : 'dismissed', changed: false })),
  threads: [thread('T1', { resolvedByLogin: 'maintainer', description: 'The input is used unchecked.' }), thread('T2', { file: 'src/c.ts', resolvedByLogin: 'maintainer' })],
  writers: new Set(),
};

const again = entry('Input still unchecked', 'src/a.ts', 6, 6);
const blocker = entry('Input crashes parse', 'src/a.ts', 6, 6, { severity: 'blocker' });
const elsewhere = entry('Trim drops tabs', 'src/a.ts', 8, 8);
// The second round's copy of `again` sits on another line, and `postedFindings` grouped both copies as one finding.
const againMoved = entry('Input still unchecked', 'src/a.ts', 2, 2);
const SECOND: MergedRecords = {
  number: 2, mergedAt: '2025-02-10T00:00:00Z', headSha: 'p2c2', mergedSha: 'm2',
  rounds: [
    round(1, 2, 'p2c1', '2025-02-01T00:00:00Z', [again, blocker, elsewhere], ['src/b.ts']),
    round(2, 2, 'p2c2', '2025-02-02T00:00:00Z', [againMoved], ['src/b.ts']),
  ],
  posted: [{ entry: againMoved, commitSha: 'p2c2', round: 2, copies: [again.fingerprint, againMoved.fingerprint], outcome: 'fixed', changed: true }],
  threads: [],
  writers: new Set(),
};

describe('memory replay', () => {
  it('writes the decisions and facts whose lines are still there at the merge, anchored where the merge has them', async () => {
    const first = await memoryOf(FIRST, readLines);
    expect(first.decisions).toEqual([{
      reason: 'resolved', by: 'maintainer', title: 'Input is not checked', description: 'The input is used unchecked.', source: 'https://example.test/T1',
      anchor: expect.objectContaining({ file: 'src/a.ts', line: 5, length: 2 }),
    }]);
    expect(first.facts).toEqual([{ sentence: 'Main checks the input before parse.', anchors: [expect.objectContaining({ file: 'src/b.ts', line: 2, length: 1 })] }]);
    expect(first.posted.get(stringifyFindingFingerprint(dismissed.fingerprint))?.outcome).toBe('dismissed');
  });

  // Each commit's parent is the one before it.
  const chain = (...shas: string[]): PrCommit[] => shas.map((sha, i) => ({ sha, parents: [i > 0 ? shas[i - 1] : 'base'] }));
  it.each<[string, PrCommit[] | undefined, string | string[], string, number, boolean]>([
    ['lines the PR added before the thread, unchanged after it', chain('c0', 'c1', 'p1'), 'src/b.ts:1', 'maintainer', 1, false],
    ['the same commits listed out of order', chain('c0', 'c1', 'p1').reverse(), 'src/b.ts:1', 'maintainer', 1, false],
    ['lines a later commit changed', chain('c1', 'p1x', 'p1'), 'src/b.ts:1', 'maintainer', 0, false],
    ['a commit list that may be incomplete', undefined, 'src/b.ts:1', 'maintainer', 0, false],
    ['lines of a file the merge deleted', chain('c1', 'p1'), 'src/c.ts:1', 'maintainer', 0, false],
    ['a commit GitHub no longer has', chain('c1', 'gone', 'p1'), 'src/b.ts:1', 'maintainer', 0, true],
    ['a reply by a contributor that a writer commented on', chain('c1', 'p1'), 'src/b.ts:1', 'contributor', 0, false],
    ['two cited places', chain('c1', 'p1'), ['src/b.ts:1', 'src/a.ts:5'], 'maintainer', 0, false],
  ])('anchors the fact of a withdrawal with %s', async (_, commits, cited, repliedBy, facts, readInPart) => {
    const withdrawn = entry('Main returns null', 'src/b.ts', 2, 2, { threadId: 'T3' });
    // The thread is on `c1`, and the answer may have read it or any commit after it, up to the last head `p1`.
    const first = await memoryOf({
      ...FIRST, headSha: 'p1', ...(commits && { commits }),
      posted: [{ entry: withdrawn, commitSha: 'c1', round: 1, copies: [withdrawn.fingerprint], outcome: 'dismissed', changed: false }],
      threads: [thread('T3', {
        file: 'src/b.ts', resolvedByLogin: 'bot', waiver: 'Withdrawn', authorReplyLogin: 'maintainer', answer: 'Kept. A later answer.', answerPlaces: [cited].flat(), originalCommit: 'c1',
        withdrawal: { answer: 'Withdrawn. Main checks the input.', places: [cited].flat(), repliedBy, reply: 'Main checks it.' },
      })],
      writers: new Set(['maintainer']),
    }, readLines);
    expect(first.facts.map(f => f.sentence)).toEqual(Array(facts).fill('Withdrawn. Main checks the input.'));
    // A fact that cites several places is left out and counted.
    expect(first.multiPlace).toBe(Array.isArray(cited) ? 1 : 0);
    expect(!!first.readInPart).toBe(readInPart);
  });

  it('hides only in rounds after the merge, on unchanged lines, and scores what became of the finding', async () => {
    const prs = await Promise.all([memoryOf(FIRST, readLines), memoryOf(SECOND, readLines)]);
    const sameDefects = jest.fn(async (pairs: unknown[]) => pairs.map(() => true));
    const report = await replay(prs, readLines, sameDefects);

    expect(report).toMatchObject({ prs: 2, decisions: 1, facts: 1, multiPlace: 0, checked: true });
    expect(sameDefects).toHaveBeenCalledTimes(1);
    expect(sameDefects.mock.calls[0][0]).toEqual([[
      { title: 'Input is not checked', file: 'src/a.ts', line: 5, description: 'The input is used unchecked.' },
      { title: 'Input still unchecked', file: 'src/a.ts', line: 6 },
    ]]);
    const [own, later, edited] = report.rounds;
    expect(own).toMatchObject({ pr: 1, hidden: [], finderFacts: [], consideredFacts: 0, voidedDecisions: 0 });
    expect(later).toMatchObject({
      pr: 2, round: 1, kept: 0, overCap: 0, consideredFacts: 1, voidedFacts: 0, voidedDecisions: 0,
      hidden: [{ title: 'Input still unchecked', file: 'src/a.ts', line: 6, decidedIn: 1, score: 'harm' }],
    });
    expect(later.finderFacts).toEqual(prs[0].facts);
    expect(later.judgeFacts).toEqual([]);
    expect(edited).toMatchObject({ pr: 2, round: 2, hidden: [], finderFacts: [], consideredFacts: 1, voidedFacts: 1, voidedDecisions: 1 });

    // A merge while a round ran, or before a round without its wall-clock time and the PR's first, is no memory of that round.
    const started = (wallClockMs?: number) => ({ ...prs[1], rounds: [{ ...prs[1].rounds[0], usage: wallClockMs === undefined ? {} : { wallClockMs } }] });
    expect((await replay([prs[0], started(20 * 24 * 3600_000)], readLines)).rounds[1]).toMatchObject({ pr: 2, hidden: [], consideredFacts: 0 });
    expect((await replay([prs[0], started()], readLines)).rounds[1]).toMatchObject({ pr: 2, hidden: [], consideredFacts: 0 });
    expect((await replay([prs[0], started(60_000)], readLines)).rounds[1].hidden).toHaveLength(1);
    // A later round without its wall-clock time still reads what was merged before the PR's round before it ended.
    const laterRound = { ...prs[1], rounds: [prs[1].rounds[0], { ...prs[1].rounds[1], usage: {} }] };
    expect((await replay([prs[0], laterRound], readLines)).rounds[2]).toMatchObject({ pr: 2, round: 2, consideredFacts: 1, voidedDecisions: 1 });

    // A round on a commit GitHub no longer has is left out, and its PR is listed as read in part.
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const gone = { ...prs[1], rounds: [{ ...prs[1].rounds[0], meta: { ...prs[1].rounds[0].meta, commitSha: 'gone' } }, prs[1].rounds[1]] };
    const withGone = await replay([prs[0], gone], readLines);
    expect(withGone.rounds.map(r => [r.pr, r.round])).toEqual([[1, 1], [2, 2]]);
    expect(withGone.readInPart).toEqual([2]);
  });

  it.each<[string, ((pairs: unknown[]) => Promise<boolean[]>) | undefined, { hidden: string[]; kept: number; unchecked: number }]>([
    ['both decisions the same defect', async () => [true, true], { hidden: ['Input is not checked'], kept: 0, unchecked: 0 }],
    ['only the second decision the same defect', async () => [false, true], { hidden: ['Input used raw'], kept: 0, unchecked: 0 }],
    ['no decision the same defect', async () => [false, false], { hidden: [], kept: 1, unchecked: 0 }],
    ['a failed call', async () => { throw new Error('rate limited'); }, { hidden: [], kept: 0, unchecked: 1 }],
    ['no check', undefined, { hidden: ['Input is not checked'], kept: 0, unchecked: 0 }],
  ])('counts a finding that touches two decisions once, with %s', async (_, sameDefects, expected) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const [first, second] = await Promise.all([memoryOf(FIRST, readLines), memoryOf(SECOND, readLines)]);
    first.decisions.push({ ...first.decisions[0], title: 'Input used raw' });
    const { rounds: [, later] } = await replay([first, second], readLines, sameDefects);
    expect({ hidden: later.hidden.map(h => h.decision.title), kept: later.kept, unchecked: later.unchecked }).toEqual(expected);
  });

  it.each([
    ['a later round confirmed it', 'confirmed', 'harm'],
    ['no round confirmed it', 'disproved', 'unknown'],
  ] as const)('scores a finding hidden in two rounds once, when %s', async (_, outcome, score) => {
    const checked = { ...again, refutation: { outcome, reason: 'Checked.', files: ['src/a.ts'], codeDigest: 'd' } };
    const second = await memoryOf({
      ...SECOND,
      rounds: [1, 2, 3].map(n => round(n, 2, 'p2c1', `2025-02-0${n}T00:00:00Z`, [n === 2 ? checked : again], [])),
      posted: [{ entry: again, commitSha: 'p2c1', round: 3, copies: [again.fingerprint], outcome: 'unanswered', changed: false }],
    }, readLines);
    const report = await replay([await memoryOf(FIRST, readLines), second], readLines);
    expect(report.rounds.map(r => r.hidden.map(h => h.score))).toEqual([[], [score], [], [score]]);
  });

  it('renders the totals, counting a finding hidden in several rounds of a PR once', async () => {
    const prs = await Promise.all([memoryOf(FIRST, readLines), memoryOf(SECOND, readLines)]);
    const report = await replay(prs, readLines);
    report.rounds[2].hidden = report.rounds[1].hidden;
    const text = renderReplay(report, 'owner/repo');
    expect(text).toContain('2 merged PRs, 3 rounds. Their merges wrote 1 decisions and 1 facts.');
    expect(text).toContain('- Findings to hide without the same-defect check: 1 (harm 1, benefit 0, unknown 0)');
    expect(text).toContain('- Decision checks voided by changed lines: 1');
    expect(text).toContain('- Facts left out for citing several places: 0');
    expect(text).toContain('- Rounds that would carry facts: 1 of 3');
    expect(text).toContain('- Facts whose lines changed before use: 1 of 2 considered');
    expect(text).toContain('  - may hide "Input still unchecked" (src/a.ts:6), harm. Decision: resolved without a fix by maintainer in #1 https://example.test/T1');
    expect(text).toContain('- Finder facts: 1 in total, 12 tokens in total, 12 tokens at most in one round');
    expect(text).toContain('  - fact: Main checks the input before parse. (src/b.ts:2)');
    expect(text).not.toContain('#1 round 1');
    expect(text).not.toContain('Read only in part');
    expect(renderReplay({ ...report, readInPart: [2] }, 'owner/repo')).toContain('some outcomes are unknown: #2');
    const failed = renderReplay({ ...report, checked: true, rounds: report.rounds.map(r => ({ ...r, unchecked: 1 })) }, 'owner/repo');
    expect(failed).toContain('- Candidate findings whose same-defect call failed, per round, neither hidden nor kept: 3');
  });
});

describe('memory replay reads of GitHub', () => {
  interface Answer { status: number; body?: unknown; commitStatus?: number }
  // Every request gets `status` and `body`, except the lookup of a commit, which gets `commitStatus`. A test can change
  // `answer` between two requests.
  const octokit = (answer: Answer) => github.getOctokit('token', {
    request: {
      fetch: async (url: string) => {
        const { status, body = {}, commitStatus = 200 } = answer;
        const commit = url.includes('/git/commits/');
        return new Response(JSON.stringify(commit ? { sha: 'c1' } : body), { status: commit ? commitStatus : status, headers: { 'content-type': 'application/json' } });
      },
    },
  });
  const bytes = Buffer.from('a\nb\n');
  // The contents API returns a file's git blob SHA, which `fetchFileContents` checks the content against.
  const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const file = { type: 'file', encoding: 'base64', size: bytes.length, sha, content: bytes.toString('base64') };

  it.each([
    ['a file it returns', 200, file, 200, ['a', 'b'], false],
    ['a file that is gone', 404, { message: 'Not Found' }, 200, undefined, false],
    ['a commit that is gone', 404, { message: 'No commit found for the ref c1' }, 404, 'GitHub no longer has commit c1', false],
    ['a failed read', 500, { message: 'Server Error' }, 200, 'Could not read src/a.ts', true],
    ['a rate limit', 403, { message: 'API rate limit exceeded' }, 200, 'Could not read src/a.ts', true],
    ['a failed lookup of the commit', 404, { message: 'Not Found' }, 500, 'Unknown error', true],
  ])('reads %s', async (_, status, body, commitStatus, lines, fails) => {
    const client = octokit({ status, body, commitStatus });
    const failures = watchFailures(client);
    const read = githubLines(client, 'owner', 'repo')('c1', 'src/a.ts');
    if (typeof lines === 'string') await expect(read).rejects.toThrow(lines);
    else await expect(read).resolves.toEqual(lines);
    if (fails) expect(failures).toThrow('1 GitHub requests failed');
    else expect(failures).not.toThrow();
  });

  it.each<[string, Answer, Answer, string[] | undefined]>([
    ['read', { status: 500 }, { status: 200, body: file }, ['a', 'b']],
    ['lookup of the commit', { status: 404, commitStatus: 500 }, { status: 404, commitStatus: 200 }, undefined],
  ])('asks GitHub again after a failed %s', async (_, failing, recovered, lines) => {
    const answer = { ...failing };
    const read = githubLines(octokit(answer), 'owner', 'repo');
    await expect(read('c1', 'src/a.ts')).rejects.toThrow();
    Object.assign(answer, recovered);
    await expect(read('c1', 'src/a.ts')).resolves.toEqual(lines);
  });

  it.each<[string, (client: ReturnType<typeof octokit>) => Promise<unknown>, boolean]>([
    ['a comparison, which marks the PR read in part', client => client.rest.repos.compareCommits({ owner: 'o', repo: 'r', base: 'a', head: 'b' }), false],
    ['the reviews that hold round records', client => client.rest.pulls.listReviews({ owner: 'o', repo: 'r', pull_number: 1 }), false],
    ['the PR comments', client => client.rest.issues.listComments({ owner: 'o', repo: 'r', issue_number: 1 }), false],
    ['the filed issues', client => client.rest.issues.listForRepo({ owner: 'o', repo: 'r' }), false],
    ['a write access lookup', client => client.rest.repos.getCollaboratorPermissionLevel({ owner: 'o', repo: 'r', username: 'u' }), true],
  ])('stops the run on a failure of %s only when no caller reports it', async (_, request, stops) => {
    const client = octokit({ status: 500, body: { message: 'Server Error' } });
    const failures = watchFailures(client);
    await expect(request(client)).rejects.toThrow('Server Error');
    if (stops) expect(failures).toThrow('1 GitHub requests failed');
    else expect(failures).not.toThrow();
  });
});
