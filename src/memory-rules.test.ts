import type { PostedOutcome } from './fix-rate';
import { anchorOf, decisionOf, factSources, factTokens, finderFacts, headsAfter, hideable, judgeFacts, locate, scoreHidden, touchesLines } from './memory-rules';
import type { Fact, PrCommit } from './memory-rules';
import type { PreviousFinding } from './recap';
import { makeFindingFingerprintEntry, makeRoundContext } from './test-utils';
import { SECURITY_TAG, UNBUILT_TAG, UNPROVEN_TAG } from './types';
import type { FindingFingerprintEntry, Refutation, RoundContext } from './types';

const FILE = ['function parse(input) {', '  if (!input) return null;', '  return input.trim();', '}', ''];

const entry = (overrides: Partial<FindingFingerprintEntry> = {}): FindingFingerprintEntry => ({
  ...makeFindingFingerprintEntry({ title: 'Input is not checked', file: 'src/parse.ts', lineStart: 2, lineEnd: 3, threadId: 'T1' }), ...overrides,
});
const posted = (overrides: Partial<PostedOutcome> = {}, entryOverrides: Partial<FindingFingerprintEntry> = {}): PostedOutcome => {
  const e = entry(entryOverrides);
  return { entry: e, commitSha: 'c1', round: 1, copies: [e.fingerprint], outcome: 'dismissed', changed: false, ...overrides };
};
const thread = (overrides: Partial<PreviousFinding> = {}): PreviousFinding => ({
  title: 'Input is not checked', file: 'src/parse.ts', line: 2, severity: 'warning', status: 'resolved', threadId: 'T1', threadUrl: 'https://example.test/t1', ...overrides,
});
const refutation = (overrides: Partial<Refutation> = {}): Refutation => ({
  outcome: 'disproved', reason: 'The caller checks the input first.', proof: ['src/main.ts:4'], files: ['src/main.ts'], codeDigest: 'd', ...overrides,
});
const fact = (sentence: string, file = 'src/a.ts'): Fact => ({ sentence, anchors: [{ file, line: 1, length: 1, hash: 'h' }] });
/** A thread posted on `c1` that Manki resolved with a `Withdrawn` answer to a reply by `repliedBy`. */
const withdrawnOn = (repliedBy: string, overrides: Partial<PreviousFinding> = {}): PreviousFinding => thread({
  decidedWithoutFix: true, waiver: 'Withdrawn', authorReplyLogin: repliedBy, answerPlaces: ['src/main.ts:4-5'], originalCommit: 'c1',
  withdrawal: { answer: 'Withdrawn. The caller checks the input.\n\nMore detail.', places: ['src/main.ts:4-5'], repliedBy, reply: 'The caller checks it.' },
  ...overrides,
});

describe('anchorOf and locate', () => {
  const anchor = anchorOf('src/parse.ts', FILE, 2, 3)!;

  it('finds the cited lines after a reformat or a move, and nothing after an edit of them or the line next to them', () => {
    expect(anchor).toMatchObject({ file: 'src/parse.ts', line: 2, length: 2 });
    expect(locate(anchor, FILE)).toEqual({ start: 2, end: 3 });
    expect(locate(anchor, ['function parse(input) {', '    if (!input)   return null;', '\treturn input.trim();', '}'])).toEqual({ start: 2, end: 3 });
    expect(locate(anchor, ['// a comment', '', ...FILE])).toEqual({ start: 4, end: 5 });
    expect(locate(anchor, ['function parse(input) {', '  if (!input) return undefined;', '  return input.trim();', '}'])).toBeUndefined();
    expect(locate(anchor, ['function parse(raw) {', ...FILE.slice(1)])).toBeUndefined();
    expect(locate(anchor, [])).toBeUndefined();
  });

  it('takes the match nearest to where the lines were', () => {
    const twice = [...FILE.slice(0, 4), '', '', '', ...FILE.slice(0, 4)];
    expect(locate(anchorOf('f', twice, 9, 10)!, twice)).toEqual({ start: 9, end: 10 });
    expect(locate(anchorOf('f', twice, 2, 3)!, twice)).toEqual({ start: 2, end: 3 });
  });

  it.each([
    ['lines past the end', 4, 6],
    ['a line before the first', 0, 1],
    ['an end before the start', 3, 2],
    ['only whitespace', 5, 5],
  ])('anchors no %s', (_, start, end) => {
    expect(anchorOf('src/parse.ts', FILE, start, end)).toBeUndefined();
  });
});

describe('decisionOf', () => {
  const writers = new Set(['maintainer']);

  it.each<[string, PostedOutcome, PreviousFinding | undefined, ReturnType<typeof decisionOf>]>([
    ['a dismiss by a writer', posted(), thread({ decidedWithoutFix: true, waiver: 'dismiss', dismissedBy: 'maintainer', authorReplyLogin: 'maintainer' }), { reason: 'dismiss', by: 'maintainer' }],
    ['a Dismiss box ticked on a thread without a reply', posted(), thread({ decidedWithoutFix: true, waiver: 'dismiss', dismissedBy: 'maintainer' }), { reason: 'dismiss', by: 'maintainer' }],
    ['a dismiss by a writer after a reply by someone else', posted(), thread({ decidedWithoutFix: true, waiver: 'dismiss', dismissedBy: 'maintainer', authorReplyLogin: 'visitor' }), { reason: 'dismiss', by: 'maintainer' }],
    ['a dismiss by someone without write access', posted(), thread({ decidedWithoutFix: true, waiver: 'dismiss', dismissedBy: 'visitor', authorReplyLogin: 'maintainer' }), undefined],
    ['a dismiss whose record names nobody', posted(), thread({ decidedWithoutFix: true, waiver: 'dismiss', authorReplyLogin: 'maintainer' }), undefined],
    ['a Withdrawn answer to a writer', posted(), withdrawnOn('maintainer'), { reason: 'withdrawn', by: 'maintainer' }],
    ['a Withdrawn answer to a writer, then a reply by someone else', posted(), withdrawnOn('maintainer', { authorReplyLogin: 'visitor' }), { reason: 'withdrawn', by: 'maintainer' }],
    ['a Withdrawn answer to a contributor, then a comment by a writer', posted(), withdrawnOn('visitor', { authorReplyLogin: 'maintainer' }), undefined],
    ['a Withdrawn answer its record ties to no reply', posted(), thread({ decidedWithoutFix: true, waiver: 'Withdrawn', authorReplyLogin: 'maintainer', answerPlaces: ['src/main.ts:4'] }), undefined],
    ['a resolve without a fix', posted(), thread({ resolvedByLogin: 'maintainer' }), { reason: 'resolved', by: 'maintainer' }],
    ['a note', posted({}, { severity: 'note' }), thread({ resolvedByLogin: 'maintainer' }), { reason: 'resolved', by: 'maintainer' }],
    ['a blocker', posted({}, { severity: 'blocker' }), thread({ resolvedByLogin: 'maintainer' }), undefined],
    ['a security finding', posted({}, { tags: [SECURITY_TAG] }), thread({ resolvedByLogin: 'maintainer' }), undefined],
    ['a tool alert', posted({}, { toolSource: 'eslint' }), thread({ resolvedByLogin: 'maintainer' }), undefined],
    ['changed lines', posted({ changed: true }), thread({ resolvedByLogin: 'maintainer' }), undefined],
    ['lines not compared', posted({ changed: undefined }), thread({ resolvedByLogin: 'maintainer' }), undefined],
    ['a resolve after a recorded clearing by the PR author', posted(), thread({ waiver: 'override', resolvedByLogin: 'maintainer' }), undefined],
    ['a deferral', posted({ outcome: 'deferred' }), thread({ decidedWithoutFix: true, waiver: 'Agreed', authorReplyLogin: 'maintainer' }), undefined],
    ['a fix', posted({ outcome: 'fixed' }), thread({ resolvedByLogin: 'maintainer' }), undefined],
    ['no thread', posted(), undefined, undefined],
    // A warning listed in a review body has no thread, and only a dismiss record of a writer decides it.
    ['a dismiss of a listed warning by a writer', posted({ dismissedBy: 'maintainer' }, { threadId: undefined }), undefined, { reason: 'dismiss', by: 'maintainer' }],
    ['a dismiss of a listed warning by someone without write access', posted({ dismissedBy: 'visitor' }, { threadId: undefined }), undefined, undefined],
    ['a dismiss of a listed note', posted({ dismissedBy: 'maintainer' }, { threadId: undefined, severity: 'note' }), undefined, { reason: 'dismiss', by: 'maintainer' }],
    ['a dismiss of a listed blocker', posted({ dismissedBy: 'maintainer' }, { threadId: undefined, severity: 'blocker' }), undefined, undefined],
    ['a dismiss of a listed security finding', posted({ dismissedBy: 'maintainer' }, { threadId: undefined, tags: [SECURITY_TAG] }), undefined, undefined],
    ['a dismiss of a listed tool alert', posted({ dismissedBy: 'maintainer' }, { threadId: undefined, toolSource: 'eslint' }), undefined, undefined],
    ['a dismiss of a listed warning on changed lines', posted({ dismissedBy: 'maintainer', changed: true }, { threadId: undefined }), undefined, undefined],
    ['a dismiss of a listed warning, then an issue filed for it', posted({ dismissedBy: 'maintainer', outcome: 'deferred' }, { threadId: undefined }), undefined, undefined],
  ])('reads %s', (_, given, onThread, expected) => {
    expect(decisionOf(given, onThread, writers)).toEqual(expected);
  });
});

describe('factSources', () => {
  const writers = new Set(['maintainer']);
  // A later answer that settled nothing replaced the thread's `answer`, and the fact keeps the Withdrawn one's text.
  const withdrawn = withdrawnOn('maintainer', { answer: 'Kept. A later answer.' });
  // `c0` comes before the thread's `c1`, and `c2` after it, listed out of order.
  const commits: PrCommit[] = [{ sha: 'c2', parents: ['c1'] }, { sha: 'c0', parents: ['base'] }, { sha: 'c1', parents: ['c0'] }];
  /** The round of `n` on `commitSha` that recorded `entries`. */
  const round = (n: number, commitSha: string, entries: FindingFingerprintEntry[]): RoundContext => makeRoundContext(n, {
    meta: { prNumber: 1, commitSha, round: n, timestamp: `2025-01-0${n}T00:00:00Z`, mankiVersion: '7.10.0' }, findings: { count: entries.length, severityCounts: {}, entries },
  });
  /** The facts of `given`, each posted finding recorded once by a round of its own on its commit. */
  const factsOf = (given: PostedOutcome[], threads: ReadonlyMap<string, PreviousFinding>, listed: PrCommit[] | undefined) =>
    factSources(given, threads, writers, given.map(p => round(p.round, p.commitSha, [p.entry])), listed, 'c3');
  const other = (line: number, overrides: Partial<FindingFingerprintEntry>, commitSha = 'c1') =>
    posted({ commitSha }, { threadId: undefined, fingerprint: { ...entry().fingerprint, lineStart: line, lineEnd: line }, ...overrides });

  it('takes the reason and lines of a withdrawn finding and of each settled refutation', () => {
    const given = [
      posted(),
      other(5, { refutation: refutation(), pairRefutation: refutation({ outcome: 'confirmed', reason: 'It fails.', proof: ['src/b.ts:9'] }) }, 'c2'),
      other(6, { refutation: refutation({ outcome: 'unsettled' }) }),
      other(7, { refutation: refutation({ proof: [] }) }),
    ];
    // The withdrawal's lines may refer to the thread's commit, the commits after it and the last head.
    expect(factsOf(given, new Map([['T1', withdrawn]]), commits)).toEqual([
      { sentence: 'Withdrawn. The caller checks the input.', places: [{ file: 'src/main.ts', start: 4, end: 5 }], commits: ['c1', 'c2', 'c3'], source: 'https://example.test/t1', by: 'maintainer' },
      { sentence: 'The caller checks the input first.', places: [{ file: 'src/main.ts', start: 4, end: 4 }], commits: ['c2'] },
      { sentence: 'It fails.', places: [{ file: 'src/b.ts', start: 9, end: 9 }], commits: ['c2'] },
    ]);
    // An answer whose record names the head it read cites lines of that head only, also without the PR's commits.
    const onHead = withdrawnOn('maintainer', { withdrawal: { ...withdrawn.withdrawal!, head: 'c2' } });
    expect(factsOf([posted()], new Map([['T1', onHead]]), undefined).map(f => f.commits)).toEqual([['c2']]);
    // The same lines cited twice are one place, so the fact still cites one.
    const twice = withdrawnOn('maintainer', { withdrawal: { ...withdrawn.withdrawal!, places: ['src/main.ts:4-5', 'src/main.ts:4-5', 'src/main.ts:4'] } });
    expect(factsOf([posted()], new Map([['T1', twice]]), commits).map(f => f.places)).toEqual([
      [{ file: 'src/main.ts', start: 4, end: 5 }, { file: 'src/main.ts', start: 4, end: 4 }],
    ]);
  });

  it('takes a refuter answer from any round\'s copy of a finding, at that round\'s commit, once', () => {
    const settled = entry({ threadId: undefined, refutation: refutation() });
    const again = entry({ threadId: undefined });
    const group: PostedOutcome = { ...posted(), entry: again, commitSha: 'c2', round: 3, copies: [settled.fingerprint, again.fingerprint] };
    const rounds = [round(1, 'c0', [settled]), round(2, 'c1', [settled]), round(3, 'c2', [again])];
    expect(factSources([group], new Map(), writers, rounds, commits, 'c3')).toEqual([
      { sentence: 'The caller checks the input first.', places: [{ file: 'src/main.ts', start: 4, end: 4 }], commits: ['c0'] },
    ]);
  });

  it('leaves out a withdrawal by someone without write access, and cuts a long reason', () => {
    expect(factsOf([posted()], new Map([['T1', withdrawnOn('visitor')]]), commits)).toEqual([]);
    const [long] = factsOf([posted({}, { threadId: undefined, refutation: refutation({ reason: 'x'.repeat(400) }) })], new Map(), commits);
    expect(long.sentence).toHaveLength(300);
  });

  it.each<[string, Partial<FindingFingerprintEntry>, Partial<PreviousFinding>, PrCommit[] | undefined, number]>([
    ['a warning', {}, {}, commits, 2],
    ['a blocker', { severity: 'blocker' }, {}, commits, 0],
    ['a security finding', { tags: [SECURITY_TAG] }, {}, commits, 0],
    ['a tool alert', { toolSource: 'eslint' }, {}, commits, 0],
    ['a PR whose commit list may be incomplete', {}, {}, undefined, 1],
    ['a thread on a commit the PR does not list', {}, { originalCommit: 'gone' }, commits, 1],
    ['a thread whose commit is unknown', {}, { originalCommit: undefined }, commits, 1],
    ['an answer its record ties to no reply', {}, { withdrawal: undefined }, commits, 1],
    ['an answer to a contributor, then a comment by a writer', {}, withdrawnOn('visitor', { authorReplyLogin: 'maintainer' }), commits, 1],
  ])('takes facts from %s only as the store would', (_, entryOverrides, threadOverrides, listed, count) => {
    const given = posted({}, { refutation: refutation(), ...entryOverrides });
    expect(factsOf([given], new Map([['T1', { ...withdrawn, ...threadOverrides }]]), listed)).toHaveLength(count);
  });
});

describe('headsAfter', () => {
  const c = (sha: string, ...parents: string[]): PrCommit => ({ sha, parents });
  // `c1` is the thread's commit: `c0` before it, `c2` and the merge `c4` of the side commit `s1` after it.
  const graph = [c('c0', 'base'), c('c1', 'c0'), c('c2', 'c1'), c('s1', 'base'), c('c4', 'c2', 's1')];

  it.each<[string, PrCommit[] | undefined, string, string[] | undefined]>([
    ['the commits after it and the last head', graph, 'c4', ['c1', 'c2', 'c4']],
    ['the same set from a list out of order', [...graph].reverse(), 'c4', ['c1', 'c2', 'c4']],
    ['a last head the list does not hold', graph.slice(0, 3), 'c9', ['c1', 'c2', 'c9']],
    ['nothing when the list does not hold the thread\'s commit', [c('c0', 'base'), c('c2', 'c1')], 'c2', undefined],
    ['nothing when the list may be incomplete', undefined, 'c2', undefined],
  ])('lists %s', (_, commits, head, expected) => {
    expect(headsAfter('c1', commits, head)?.sort()).toEqual(expected);
  });
});

describe('finderFacts and judgeFacts', () => {
  it('sends at most 8 facts within 1,200 tokens, and counts the rest', () => {
    const small = Array.from({ length: 10 }, (_, i) => fact(`Fact ${i}.`));
    expect(finderFacts(small)).toEqual({ sent: small.slice(0, 8), over: 2 });
    const large = Array.from({ length: 3 }, () => fact('x'.repeat(2000)));
    expect(factTokens(large[0])).toBe(Math.ceil((2000 + 'src/a.ts:1'.length) / 4));
    expect(finderFacts(large)).toEqual({ sent: large.slice(0, 2), over: 1 });
    expect(finderFacts([])).toEqual({ sent: [], over: 0 });
  });

  it('gives the judge up to 3 facts per finding on its file, each once, within 800 tokens', () => {
    const onA = Array.from({ length: 4 }, (_, i) => fact(`A ${i}.`));
    const onB = fact('B.', 'src/b.ts');
    expect(judgeFacts([{ file: 'src/a.ts' }, { file: 'src/a.ts' }, { file: 'src/b.ts' }, { file: 'src/c.ts' }], [...onA, onB])).toEqual([...onA.slice(0, 3), onB]);
    const large = [fact('x'.repeat(1800)), fact('y'.repeat(1800))];
    expect(judgeFacts([{ file: 'src/a.ts' }], large)).toEqual([large[0]]);
  });
});

describe('hideable, touchesLines and scoreHidden', () => {
  it.each<[string, Partial<FindingFingerprintEntry>, boolean]>([
    ['a posted warning', {}, true],
    ['a posted note', { severity: 'note' }, true],
    ['a blocker', { severity: 'blocker' }, false],
    ['a security finding', { tags: [SECURITY_TAG] }, false],
    ['a tool alert', { toolSource: 'eslint' }, false],
    ['a blocker lowered for want of proof', { tags: [UNPROVEN_TAG] }, false],
    ['a blocker lowered for an unconfirmed build claim', { tags: [UNBUILT_TAG] }, false],
    ['a finding a refuter checked', { refutation: refutation() }, false],
    ['a finding the second refuter checked', { pairRefutation: refutation() }, false],
    ['a finding recorded without posting', { unpostedReason: 'no_proof' }, false],
  ])('tells whether %s is hideable', (_, overrides, expected) => {
    expect(hideable(entry(overrides))).toBe(expected);
  });

  it.each([
    ['inside', 2, 3, true],
    ['overlapping the start', 1, 2, true],
    ['overlapping the end', 4, 9, true],
    ['before', 1, 1, false],
    ['after', 5, 6, false],
    ['on the whole file', 0, 0, false],
  ])('tells whether a finding %s the lines touches them', (_, lineStart, lineEnd, expected) => {
    const fp = entry({}).fingerprint;
    expect(touchesLines({ ...fp, lineStart, lineEnd }, 'src/parse.ts', { start: 2, end: 4 })).toBe(expected);
    expect(touchesLines({ ...fp, lineStart, lineEnd }, 'src/other.ts', { start: 2, end: 4 })).toBe(false);
  });

  it.each<[PostedOutcome['outcome'] | undefined, boolean, string]>([
    ['fixed', false, 'harm'],
    ['deferred', false, 'harm'],
    ['unanswered', true, 'harm'],
    ['dismissed', false, 'benefit'],
    ['changed', false, 'unknown'],
    ['unanswered', false, 'unknown'],
    ['unknown', false, 'unknown'],
    [undefined, false, 'unknown'],
  ])('scores outcome %s, confirmed later %s, as %s', (outcome, confirmed, expected) => {
    expect(scoreHidden(outcome, confirmed)).toBe(expected);
  });
});
