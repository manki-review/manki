import * as core from '@actions/core';

import { aggregateFixRates, calibrate, finderModel, OUTCOMES, readFixRateHistory, recordFixRate } from './fix-rate';
import type { PostedOutcome } from './fix-rate';
import { MemoryStore } from './memory';
import { fetchRecapState, PreviousFinding } from './recap';
import { BOT_LOGIN } from './github';
import { filedIssueMarker } from './issue-box';
import { dismissedWarningMarker } from './review';
import { makeFindingFingerprintEntry, makeRoundContext, paginateSinglePage, TEST_BOT } from './test-utils';
import { CarriedEndReason, Finding, FindingFingerprintEntry, RoundRouting, ThreadEvaluation } from './types';
import { registerSecret } from './utils';

jest.mock('@actions/core', () => {
  const summary = {
    addHeading: jest.fn().mockReturnThis(),
    addCodeBlock: jest.fn().mockReturnThis(),
    write: jest.fn().mockResolvedValue(undefined),
  };
  return { info: jest.fn(), warning: jest.fn(), debug: jest.fn(), setSecret: jest.fn(), summary };
});

jest.mock('./recap', () => ({
  ...jest.requireActual('./recap'),
  fetchRecapState: jest.fn(),
}));

type Octokit = Parameters<typeof recordFixRate>[0];

// Only reindents line 10, which is a change but no fix.
const DIFF_SINCE_ROUND_1 = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -9,3 +9,3 @@',
  ' line9',
  '-line10',
  '+  line10',
  ' line11',
  '',
].join('\n');

function thread(threadId: string, overrides: Partial<PreviousFinding> = {}): PreviousFinding {
  return { title: threadId, file: 'src/b.ts', line: 1, severity: 'warning', status: 'open', threadId, ...overrides };
}

/** The repository role of each login. Anyone else has none. */
const ROLES: Record<string, string> = { maintainer: 'maintain', writer: 'write' };

/** An octokit whose PR has Manki's PR comments `comments` and whose repo has Manki's issues with the bodies `issueBodies`. */
function mockOctokit(comments: string[] = [], issueBodies: string[] = []) {
  const repos = {
    compareCommits: jest.fn(async ({ base }: { base: string }) => ({ data: base === 'sha1' ? DIFF_SINCE_ROUND_1 : '' })),
    getCollaboratorPermissionLevel: jest.fn(async ({ username }: { username: string }) => ({
      data: { permission: ROLES[username] ? 'write' : 'read', ...(ROLES[username] && { role_name: ROLES[username] }), user: { type: 'User', id: 1 } },
    })),
  };
  const issues = {
    listComments: jest.fn(async () => ({ data: comments.map((body, i) => ({ body, user: { login: BOT_LOGIN }, updated_at: `2026-11-0${i + 1}T00:00:00Z` })) })),
    listForRepo: jest.fn(async () => ({ data: issueBodies.map((body, i) => ({ number: 100 + i, body })) })),
  };
  return { repos, issues, octokit: { rest: { repos, issues }, paginate: paginateSinglePage } as unknown as Octokit };
}

function mockMemoryStore() {
  return { name: 'owner/review-memory', readFixRate: jest.fn(), appendFixRate: jest.fn().mockResolvedValue(undefined), readEntries: jest.fn(), writeEntry: jest.fn(), mergeEntry: jest.fn(), moveEntry: jest.fn(), removeEntry: jest.fn(), useEntries: jest.fn(), retireEntry: jest.fn() } satisfies MemoryStore;
}

const PR = { number: 42, headSha: 'head', mergedSha: 'merged', authorLogin: 'author', clearRole: 'maintain' as const };

function routing(group: string, configDigest: string): RoundRouting {
  return {
    class: 'security', rank: 100, matched: ['security', 'behavior'], classSource: 'paths', group, groupSource: 'routing',
    floor: 'security', configSource: 'base', configDigest, reviewers: [],
  };
}

/** The outcome counts of a row, each zero unless `counts` gives it. */
function outcomes(counts: Partial<Record<(typeof OUTCOMES)[number], number>>): Record<string, number> {
  return { ...Object.fromEntries(OUTCOMES.map(o => [o, 0])), ...counts };
}

function summaryLine(): Record<string, unknown> {
  return JSON.parse(jest.mocked(core.summary.addCodeBlock).mock.calls.at(-1)![0]);
}

describe('recordFixRate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(fetchRecapState).mockResolvedValue({
      priorRounds: [
        makeRoundContext(1, {
          routing: routing('full', 'digest-1'),
          findings: {
            count: 4,
            severityCounts: {},
            entries: [
              { ...makeFindingFingerprintEntry({ title: 'Changed line', file: 'src/a.ts', lineStart: 10, severity: 'warning', specialist: 'Security' }), checkStatus: 'confirmed', toolEvidence: 'confirmed', category: 'security', effort: 'quick', evidence: { checks: ['read src/a.ts:10'], proof: ['src/a.ts:10'] }, refutation: { outcome: 'confirmed', reason: 'Reachable.', files: ['src/a.ts'], codeDigest: 'd' } },
              makeFindingFingerprintEntry({ title: 'Judge addressed', file: 'src/b.ts', lineStart: 5, severity: 'note', specialist: 'Style', threadId: 'T_B' }),
              // A finding whose only proof is a line of a related repo cited evidence too.
              { ...makeFindingFingerprintEntry({ title: 'Human resolved', file: 'src/b.ts', lineStart: 20, severity: 'warning', specialist: 'Security', threadId: 'T_C' }), checkStatus: 'confirmed', toolEvidence: 'confirmed', category: 'security', effort: 'quick', evidence: { checks: [], proof: [], relatedProof: ['acme/reports:src/import.ts:2'] }, refutation: { outcome: 'confirmed', reason: 'Reachable.', files: ['src/a.ts'], codeDigest: 'd' } },
              { ...makeFindingFingerprintEntry({ title: 'Far from change', file: 'src/a.ts', lineStart: 80, severity: 'warning', reviewers: ['Security', 'Style'], posted: 'body' }), checkStatus: 'unconfirmed', toolEvidence: 'none', category: 'style', effort: 'moderate' },
            ],
          },
        }),
        makeRoundContext(2, {
          routing: routing('deep', 'digest-2'),
          judge: { summary: '', threadEvaluations: [{ threadId: 'T_B', status: 'addressed', reason: 'fixed' }] },
          findings: {
            count: 2,
            severityCounts: {},
            entries: [
              makeFindingFingerprintEntry({ title: 'Author agreed', file: 'src/c.ts', lineStart: 3, severity: 'note', specialist: 'Style', threadId: 'T_D' }),
              makeFindingFingerprintEntry({ title: 'Bystander agreed', file: 'src/c.ts', lineStart: 30, severity: 'note', specialist: 'Style', threadId: 'T_F' }),
            ],
          },
        }),
      ],
      previousFindings: [
        thread('T_B', { status: 'resolved' }),
        thread('T_C', { status: 'resolved', resolvedByLogin: 'maintainer' }),
        thread('T_D', { status: 'replied', authorReplyLogin: 'author', authorReplyText: 'Good catch', replyAgreed: true }),
        thread('T_F', { status: 'replied', authorReplyLogin: 'someone', authorReplyText: 'Good catch', replyAgreed: true }),
      ],
    });
  });

  it('counts the outcomes of the findings per specialist and category, and per check status, tool evidence, category, effort, evidence and judge check, and appends them to the memory repo', async () => {
    const github = mockOctokit();
    const memory = mockMemoryStore();

    await recordFixRate(github.octokit, TEST_BOT, 'owner', 'repo', PR, memory);

    const expected = {
      format: 2,
      pr: 42,
      mergedSha: 'merged',
      rounds: 2,
      mankiVersion: '5.0.0-test',
      class: 'security',
      group: 'deep',
      configDigest: 'digest-2',
      // A reply Manki did not settle, even an agreeing one, leaves the outcome unknown.
      counts: [
        { severity: 'warning', specialist: 'Security', category: 'security', posted: 2, ...outcomes({ changed: 1, dismissed: 1 }) },
        { severity: 'note', specialist: 'Style', category: 'unknown', posted: 3, ...outcomes({ fixed: 1, unknown: 2 }) },
        { severity: 'warning', specialist: 'Security', category: 'style', posted: 1, ...outcomes({ unanswered: 1 }) },
      ],
      calibration: [
        { severity: 'warning', checkStatus: 'confirmed', toolEvidence: 'confirmed', category: 'security', effort: 'quick', hadEvidence: true, judgeChecked: true, posted: 2, ...outcomes({ changed: 1, dismissed: 1 }) },
        { severity: 'note', checkStatus: 'unknown', toolEvidence: 'unknown', category: 'unknown', effort: 'unknown', hadEvidence: false, judgeChecked: false, posted: 3, ...outcomes({ fixed: 1, unknown: 2 }) },
        { severity: 'warning', checkStatus: 'unconfirmed', toolEvidence: 'none', category: 'style', effort: 'moderate', hadEvidence: false, judgeChecked: false, posted: 1, ...outcomes({ unanswered: 1 }) },
      ],
    };
    expect(summaryLine()).toEqual(expected);
    expect(core.summary.write).toHaveBeenCalled();
    expect(github.repos.compareCommits).toHaveBeenCalledWith(expect.objectContaining({ base: 'sha1', head: 'head' }));
    // The threads are read with the role a PR author needs, so an override counts as it did on the PR.
    expect(fetchRecapState).toHaveBeenCalledWith(expect.anything(), TEST_BOT, 'owner', 'repo', 42, 'author', 'maintain');

    expect(memory.appendFixRate).toHaveBeenCalledWith(expected, 'Record fix rate of owner/repo#42');

    // The memory the merge saves from what was read is listed in the line.
    const writes = { written: [{ id: 3, kind: 'decision' as const }], merged: [], refused: [{ kind: 'fact' as const, reason: 'no_code' as const }] };
    const remember = jest.fn().mockResolvedValue(writes);
    await recordFixRate(github.octokit, TEST_BOT, 'owner', 'repo', PR, memory, remember);
    expect(remember).toHaveBeenCalledWith(expect.objectContaining({ posted: expect.any(Array), partial: false }));
    expect(summaryLine()).toEqual({ ...expected, memory: writes });
    expect(memory.appendFixRate).toHaveBeenLastCalledWith({ ...expected, memory: writes }, 'Record fix rate of owner/repo#42');
  });

  it('redacts secret values from the row it records', async () => {
    registerSecret('ghs_fixRateLeakToken');
    const state = await fetchRecapState(mockOctokit().octokit, TEST_BOT, 'owner', 'repo', PR.number);
    jest.mocked(fetchRecapState).mockResolvedValueOnce({ ...state, priorRounds: state.priorRounds.map(r => ({ ...r, routing: routing('full', 'ghs_fixRateLeakToken') })) });
    const memory = mockMemoryStore();

    await recordFixRate(mockOctokit().octokit, TEST_BOT, 'owner', 'repo', PR, memory);

    expect(memory.appendFixRate).toHaveBeenCalledWith(expect.objectContaining({ configDigest: '[REDACTED]' }), 'Record fix rate of owner/repo#42');
  });

  const addressed = (threadId: string, status: ThreadEvaluation['status'] = 'addressed'): ThreadEvaluation => ({ threadId, status, reason: 'r' });
  const RESOLVED = { status: 'resolved', resolvedByLogin: 'maintainer' } as const;
  const SETTLED = { status: 'auto-resolved', resolvedByLogin: 'manki-review[bot]' } as const;
  const LISTED = { threadId: undefined, posted: 'body' } as const;
  // The key and the issue box id of the finding at `src/a.ts:80`.
  const KEY = 'src/a.ts:80:80:F';
  const dismissedIn = (round: number, key = KEY) => `Dismissed on this PR.\n\n<!-- manki -->\n${dismissedWarningMarker(round, key, 'maintainer')}`;
  const issue = (found: string, id = 'src/a.ts:80:abc123def456') => `The finding.\n\n${found} Requested by @maintainer. See the [review](https://github.com/o/r/pull/42#r).\n\n${filedIssueMarker(id)}`;

  interface Case {
    entry?: Partial<FindingFingerprintEntry> & { lineStart?: number };
    /** The thread as `fetchRecapState` reads it, or none when it could not be read or the finding has none. */
    thread?: Partial<PreviousFinding>;
    /** The thread evaluations of each round after the first. */
    evaluations?: ThreadEvaluation[][];
    /** How the round after the first ended the listed finding. */
    ended?: CarriedEndReason;
    /** The round that raised the finding, 1 unless given. */
    round?: number;
    comments?: string[];
    issues?: string[];
    /** Another listed finding at the same place. */
    twin?: boolean;
    /** The line a round after the one that raised it lists the finding on again. */
    relisted?: number;
    /**
     * How that round restates it under the title `G`: linked by `sameAs`, in its thread, ending the earlier listing as
     * `restated`, or in a new thread `T2` that its own thread was raised to.
     */
    restated?: 'sameAs' | 'thread' | 'ended' | 'raised';
    failComments?: boolean;
    failIssues?: boolean;
    /** Who the dismiss record names as having dismissed the listed finding. */
    by?: string;
  }

  it.each<[string, (typeof OUTCOMES)[number], Case]>([
    // The judge.
    ['fixed: the latest round that judged the thread found it addressed', 'fixed', { thread: { status: 'resolved' }, evaluations: [[addressed('T')]] }],
    ['changed: a later round found the thread not addressed after all', 'changed', { entry: { lineStart: 10 }, thread: { status: 'open' }, evaluations: [[addressed('T')], [addressed('T', 'not_addressed')]] }],
    ['unknown: a later round found it only partly fixed', 'unknown', { thread: { status: 'replied', authorReplyLogin: 'author' }, evaluations: [[addressed('T')], [addressed('T', 'partly_addressed')]] }],
    // Manki's answers to a reply, which count whoever resolved the thread.
    ['fixed: Manki accepted a Fixed answer on a thread a person resolved', 'fixed', { thread: { status: 'resolved', resolvedByLogin: 'author', authorReplyLogin: 'author', fixConfirmed: true } }],
    ['deferred: Manki accepted a deferral naming a tracking issue, though the lines changed', 'deferred', { entry: { lineStart: 10 }, thread: { ...SETTLED, waiver: 'Agreed', trackingIssues: [7] } }],
    ['deferred: an Agreed answer on a thread a person resolved', 'deferred', { thread: { status: 'resolved', resolvedByLogin: 'author', authorReplyLogin: 'author', waiver: 'Agreed' } }],
    ['fixed: a confirmed fix after a deferral', 'fixed', { thread: { ...SETTLED, waiver: 'Agreed' }, evaluations: [[addressed('T')]] }],
    ['dismissed: Manki withdrew it, though the lines changed', 'dismissed', { entry: { lineStart: 10 }, thread: { ...SETTLED, waiver: 'Withdrawn' } }],
    ['dismissed: a Withdrawn answer on a thread a person resolved', 'dismissed', { thread: { status: 'resolved', resolvedByLogin: 'author', authorReplyLogin: 'author', waiver: 'Withdrawn' } }],
    ['unknown: a Kept, Unverified or FixedElsewhere answer, which settles nothing', 'unknown', { thread: { status: 'replied', authorReplyLogin: 'author' } }],
    ['changed: an answer that settled nothing, on changed lines', 'changed', { entry: { lineStart: 10 }, thread: { status: 'replied', authorReplyLogin: 'author' } }],
    // Boxes and commands in the thread.
    ['deferred: Manki filed an issue from the box', 'deferred', { thread: { status: 'open', filedIssue: 12 } }],
    ['unknown: the issue box ticked, with no issue filed yet', 'unknown', { thread: { status: 'open', issueBoxTicked: true } }],
    ['dismissed: Manki recorded a dismiss, from the command or the Dismiss box', 'dismissed', { thread: { ...SETTLED, waiver: 'dismiss' } }],
    ['unknown: the override of a guarded thread', 'unknown', { thread: { ...SETTLED, waiver: 'override' } }],
    // A resolve without an answer of Manki's.
    ['dismissed: someone in `author_clear_role` resolved it without a fix', 'dismissed', { thread: RESOLVED }],
    ['changed: the same resolve of changed lines', 'changed', { entry: { lineStart: 10 }, thread: RESOLVED }],
    ['unknown: the resolve of someone below `author_clear_role`', 'unknown', { thread: { ...RESOLVED, resolvedByLogin: 'writer' } }],
    ['unknown: the resolve of a blocker', 'unknown', { entry: { severity: 'blocker' }, thread: { ...RESOLVED, severity: 'blocker' } }],
    ['unknown: the resolve of a security finding', 'unknown', { entry: { tags: ['security'] }, thread: RESOLVED }],
    ['unknown: the resolve of a tool alert', 'unknown', { entry: { toolSource: 'zizmor' }, thread: RESOLVED }],
    ['unknown: the resolve after a reply, which may claim a fix', 'unknown', { thread: { ...RESOLVED, authorReplyLogin: 'author' } }],
    ['unknown: the resolve with the issue box ticked', 'unknown', { thread: { ...RESOLVED, issueBoxTicked: true } }],
    ['unknown: the resolve of a thread whose later comments were not read', 'unknown', { thread: { ...RESOLVED, commentsIncomplete: true } }],
    ['unknown: Manki resolved it without settling it', 'unknown', { thread: SETTLED }],
    // Nobody answered.
    ['unanswered: an open thread without a reply', 'unanswered', { thread: { status: 'open' } }],
    ['changed: an open thread without a reply, on changed lines', 'changed', { entry: { lineStart: 10 }, thread: { status: 'open' } }],
    ['unknown: a thread that could not be read', 'unknown', {}],
    ['unknown: a finding a record from before `posted` does not place', 'unknown', { entry: { threadId: undefined } }],
    // A finding listed in a review body.
    ['unanswered: a listed finding nobody answered', 'unanswered', { entry: LISTED }],
    ['changed: a listed finding whose lines changed', 'changed', { entry: { ...LISTED, lineStart: 10 } }],
    ['fixed: a later round found the listed finding fixed', 'fixed', { entry: LISTED, ended: 'fixed' }],
    ['dismissed: a later round ended the listed finding as dismissed', 'dismissed', { entry: LISTED, ended: 'dismissed' }],
    ['dismissed: a writer dismissed the listed finding in a PR comment', 'dismissed', { entry: LISTED, comments: [dismissedIn(1)], by: 'maintainer' }],
    ['dismissed: a dismiss recorded before Manki stored who made it', 'dismissed', { entry: LISTED, comments: [`<!-- manki -->\n<!-- manki-dismissed-warning:1:${encodeURIComponent(KEY)} -->`] }],
    ['unanswered: a dismissal against a round before the one that listed it again', 'unanswered', { entry: LISTED, round: 2, comments: [dismissedIn(1)] }],
    ['dismissed: a dismissal against the round a restated listing first appeared in', 'dismissed', { entry: { ...LISTED, raisedIn: 1 }, round: 2, comments: [dismissedIn(1)], by: 'maintainer' }],
    ['deferred: Manki filed an issue from the box in a review body', 'deferred', { entry: LISTED, issues: [issue('Found by Manki in #42 at `src/a.ts:80`.')] }],
    ['unanswered: an issue filed from another PR, from a thread or for another line', 'unanswered', { entry: LISTED, issues: [
      issue('Found by Manki in #421 at `src/a.ts:80`.'), issue('Found by Manki in #42.').replace('[review]', '[review thread]'), issue('Found by Manki in #42.', 'src/a.ts:81:abc123def456'),
    ] }],
    ['unknown: an issue filed at a place two listed findings share', 'unknown', { entry: LISTED, twin: true, issues: [issue('Found by Manki in #42.')] }],
    ['deferred: an issue filed from the box of a listing before the finding moved', 'deferred', { entry: LISTED, relisted: 85, issues: [issue('Found by Manki in #42.')] }],
    ['dismissed: a restatement under another title, dismissed in a PR comment, counts once', 'dismissed', { entry: LISTED, relisted: 80, restated: 'sameAs', comments: [dismissedIn(2, 'src/a.ts:80:80:G')], by: 'maintainer' }],
    ['dismissed: a restatement in the same thread counts once', 'dismissed', { thread: RESOLVED, relisted: 80, restated: 'thread' }],
    ['dismissed: a restatement that ended the listing as restated, with no link, counts once', 'dismissed', { entry: LISTED, relisted: 80, restated: 'ended', comments: [dismissedIn(2, 'src/a.ts:80:80:G')], by: 'maintainer' }],
    ['unknown: a restatement in a new thread that the old thread was raised to counts once', 'unknown', { thread: { ...SETTLED, raised: true }, relisted: 80, restated: 'raised' }],
    ['unknown: a listed finding whose PR comments could not be read', 'unknown', { entry: LISTED, failComments: true }],
    ['unknown: a listed finding whose issues could not be read', 'unknown', { entry: LISTED, failIssues: true }],
    ['fixed: a later round found the listed finding fixed, though the PR comments and issues could not be read', 'fixed', { entry: LISTED, ended: 'fixed', failComments: true, failIssues: true }],
    ['dismissed: a later round ended the listed finding as dismissed, though the PR comments could not be read', 'dismissed', { entry: LISTED, ended: 'dismissed', failComments: true }],
  ])('counts %s', async (_case, expected, { entry: { lineStart = 80, ...fields } = {}, thread: found, evaluations = [], ended, round = 1, comments, issues, twin, relisted, restated, failComments, failIssues, by }) => {
    const entry = { ...makeFindingFingerprintEntry({ title: 'F', file: 'src/a.ts', lineStart, severity: 'warning', specialist: 'S', threadId: 'T', posted: 'thread', ...fields }), ...fields };
    const entries = [entry, ...(twin ? [{ ...entry, fingerprint: { ...entry.fingerprint, slug: 'G' } }] : [])];
    const later = Array.from({ length: Math.max(evaluations.length, ended ? 1 : 0) }, (_, i) => makeRoundContext(round + i + 1, {
      judge: { summary: '', threadEvaluations: evaluations[i] ?? [] },
      ...(ended && i === 0 && { findings: { count: 0, severityCounts: {}, entries: [], carriedEnded: [{ key: KEY, reason: ended }] } }),
    }));
    jest.mocked(fetchRecapState).mockResolvedValue({
      priorRounds: [
        ...Array.from({ length: round - 1 }, (_, i) => makeRoundContext(i + 1)),
        makeRoundContext(round, { findings: { count: entries.length, severityCounts: {}, entries } }),
        ...(relisted ? [makeRoundContext(round + 1, { findings: { count: 1, severityCounts: {}, entries: [{
          ...entry,
          fingerprint: { ...entry.fingerprint, lineStart: relisted, lineEnd: relisted, ...(restated && { slug: 'G' }) },
          ...(restated === 'sameAs' && { sameAs: KEY, raisedIn: round }),
          ...(restated === 'raised' && { threadId: 'T2' }),
        }], ...(restated === 'ended' && { carriedEnded: [{ key: KEY, reason: 'restated' as const }] }) } })] : []),
        ...later,
      ],
      previousFindings: found ? [thread('T', { file: 'src/a.ts', ...found })] : [],
    });
    const github = mockOctokit(comments, issues);
    if (failComments) github.issues.listComments.mockRejectedValueOnce(new Error('502'));
    if (failIssues) github.issues.listForRepo.mockRejectedValueOnce(new Error('502'));

    const remember = jest.fn().mockResolvedValue(undefined);
    await recordFixRate(github.octokit, TEST_BOT, 'owner', 'repo', PR, undefined, remember);

    // A dismissed listed finding names who dismissed it, as the dismiss record does.
    expect(remember.mock.calls[0][0].posted.flatMap((p: PostedOutcome) => p.dismissedBy ?? [])).toEqual(by ? [by] : []);
    const totals = (summaryLine().counts as Array<Record<string, number>>).reduce((sum, row) => OUTCOMES.map((o, i) => sum[i] + row[o]), OUTCOMES.map(() => 0));
    expect(Object.fromEntries(OUTCOMES.map((o, i) => [o, totals[i]]))).toEqual(outcomes({ [expected]: entries.length }));
    expect(summaryLine().partial).toBe(failComments || failIssues || undefined);
  });

  it('writes only the job summary without a memory repo, and marks a failed compare as partial', async () => {
    const github = mockOctokit();
    github.repos.compareCommits.mockRejectedValueOnce(new Error('diff too large'));
    const state = await fetchRecapState(github.octokit, TEST_BOT, 'owner', 'repo', PR.number);
    jest.mocked(fetchRecapState).mockResolvedValueOnce({ ...state, priorRounds: state.priorRounds.map(r => ({ ...r, routing: undefined })) });

    await recordFixRate(github.octokit, TEST_BOT, 'owner', 'repo', PR);

    expect(summaryLine()).toMatchObject({ pr: 42, partial: true });
    const line = summaryLine();
    // Without the code since round 1, its findings count neither as unanswered nor as resolved without a fix.
    expect((line.counts as Array<Record<string, unknown>>).map(row => [row.category, row.unknown])).toEqual([['security', 2], ['unknown', 2], ['style', 1]]);
    expect(line).not.toHaveProperty('class');
    expect(line).not.toHaveProperty('group');
    expect(line).not.toHaveProperty('configDigest');
  });

  it.each([
    ['the lower of two versions, compared as numbers', ['7.7.10', '7.7.6'], '7.7.6'],
    ['the lower version of an earlier round', ['7.7.6', '7.7.10'], '7.7.6'],
    ['no version when a round has none', ['7.7.6', undefined], undefined],
    ['no version when a round could not read its own', ['unknown', '7.7.6'], undefined],
    ['no version when the only round could not read its own', ['unknown'], undefined],
  ])('records %s', async (_case, versions, expected) => {
    jest.mocked(fetchRecapState).mockResolvedValue({
      priorRounds: versions.map((mankiVersion, i) => {
        const round = makeRoundContext(i + 1);
        return { ...round, meta: { ...round.meta, mankiVersion: mankiVersion as string } };
      }),
      previousFindings: [],
    });

    await recordFixRate(mockOctokit().octokit, TEST_BOT, 'owner', 'repo', PR);

    expect(summaryLine()).toMatchObject({ rounds: versions.length });
    expect(summaryLine().mankiVersion).toBe(expected);
  });

  it('records nothing when Manki never reviewed the pull request', async () => {
    jest.mocked(fetchRecapState).mockResolvedValue({ priorRounds: [], previousFindings: [] });
    const memory = mockMemoryStore();

    const remember = jest.fn();

    await recordFixRate(mockOctokit().octokit, TEST_BOT, 'owner', 'repo', PR, memory, remember);

    expect(core.summary.write).not.toHaveBeenCalled();
    expect(memory.appendFixRate).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();
  });
});

describe('fix-rate calibration', () => {
  const row = (severity: string, specialist: string, posted: number, fixed: number, category?: string) =>
    ({ severity, specialist, ...(category && { category }), posted, ...outcomes({ fixed, unanswered: posted - fixed }) });
  const LINES = [
    JSON.stringify({ format: 2, pr: 1, counts: [row('warning', 'GPT 6.2 Sol · high', 15, 3, 'correctness'), row('warning', 'GPT 6.2 Sol · high', 4, 0, 'style')] }),
    'not json',
    JSON.stringify({ format: 2, pr: 2, counts: [row('warning', 'GPT 6.2 Sol · medium · focus', 10, 2, 'correctness')] }),
    // Written before `counts` held the category.
    JSON.stringify({ format: 2, pr: 3, counts: [row('warning', 'Claude Opus 5.5 · high', 8, 1)] }),
    // Written before `format`, when any change to a finding's lines counted as a fix.
    JSON.stringify({ pr: 5, counts: [{ severity: 'warning', specialist: 'GPT 6.2 Sol · high', posted: 50, fixed: 50, dismissed: 0, untouched: 0 }] }),
  ];
  const finding = (overrides: Partial<Finding>): Finding => ({
    severity: 'warning', title: 't', file: 'src/a.ts', line: 1, description: 'd', reviewers: ['GPT 6.2 Sol · xhigh'], category: 'correctness', ...overrides,
  });

  it('sums posted and fixed findings per class with and without the category, skipping a line that is no JSON or of the old format', () => {
    expect(aggregateFixRates(LINES)).toEqual(new Map([
      ['warning · GPT 6.2 Sol', { posted: 29, fixed: 5 }],
      ['warning · GPT 6.2 Sol · correctness', { posted: 25, fixed: 5 }],
      ['warning · GPT 6.2 Sol · style', { posted: 4, fixed: 0 }],
      ['warning · Claude Opus 5.5', { posted: 8, fixed: 1 }],
    ]));
  });

  it.each([
    ['the class with its category once it has 20 posted', finding({}), { class: 'warning · GPT 6.2 Sol · correctness', posted: 25, fixed: 5, rate: 0.2, wouldLower: true }],
    ['the class without the category below 20 posted', finding({ category: 'style' }), { class: 'warning · GPT 6.2 Sol', posted: 29, fixed: 5, rate: 0.17, wouldLower: true }],
    ['a rate just under 30% that rounds to it, which still lowers', finding({ severity: 'note' }),
      { class: 'note · GPT 6.2 Sol', posted: 200, fixed: 59, rate: 0.3, wouldLower: true }, [row('note', 'GPT 6.2 Sol · high', 200, 59)]],
    ['a low rate below the sample size, which lowers nothing', finding({ reviewers: ['Claude Opus 5.5 · high'] }), { class: 'warning · Claude Opus 5.5', posted: 8, fixed: 1, rate: 0.13, wouldLower: false }],
    ['no class for a class without history', finding({ severity: 'blocker' }), undefined],
    ['no class for a security finding', finding({ tags: ['security'] }), undefined],
    ['no class for a tool alert', finding({ toolSource: 'zizmor' }), undefined],
  ])('gives %s', (_case, f, expected, counts: ReturnType<typeof row>[] = []) => {
    expect(calibrate(aggregateFixRates([...LINES, JSON.stringify({ format: 2, pr: 4, counts })]), f)).toEqual(expected);
  });

  it.each([
    ['GPT 6.2 Sol · high', 'GPT 6.2 Sol'],
    ['Claude Opus 5 · xhigh · Concurrency and locking #2', 'Claude Opus 5'],
    ['Quick check · Claude Sonnet 5.5', 'Claude Sonnet 5.5'],
    ['Quick check · Claude Sonnet 5.5 #2', 'Claude Sonnet 5.5'],
    ['Sweep 1', 'Sweep'],
    ['Second read 2', 'Second read'],
    ['Claim check 4', 'Claim check'],
    ['Fix check 1', 'Fix check'],
    ['Sibling field: utxos vs spent_before_funded', 'Sibling field'],
    ['Pattern check: refresh_reported_addresses', 'Pattern check'],
    ['Verdict reader', 'Verdict reader'],
    ['Security', 'Security'],
  ])('takes the model or kind of reviewer %s', (name, model) => {
    expect(finderModel(name)).toBe(model);
  });

  it('reads the newest 500 rows of the history, nothing when there is none, and throws when the read fails', async () => {
    const store = mockMemoryStore();
    const lines = Array.from({ length: 500 }, (_, i) => JSON.stringify({ format: 2, pr: i, counts: [row('note', 'Claude Opus 5.5 · high', 1, 1)] }));
    store.readFixRate.mockResolvedValueOnce(lines);
    expect(await readFixRateHistory(store)).toEqual(new Map([['note · Claude Opus 5.5', { posted: 500, fixed: 500 }]]));
    expect(store.readFixRate).toHaveBeenCalledWith(500);

    store.readFixRate.mockResolvedValueOnce([]);
    expect(await readFixRateHistory(store)).toBeUndefined();
    store.readFixRate.mockRejectedValueOnce(new Error('the token service answered 502 to `/memory/fix-rate/read`'));
    await expect(readFixRateHistory(store)).rejects.toThrow('the token service answered 502');
  });
});
