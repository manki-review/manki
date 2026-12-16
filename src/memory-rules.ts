import { stringifyFindingFingerprint } from './finding-fingerprint';
import type { PostedOutcome } from './fix-rate';
import { findingRefusal, hashFileLines } from './memory-entries';
import { isGuarded } from './recap';
import type { PreviousFinding } from './recap';
import { parseLocation } from './review';
import { isSecurityFinding, UNBUILT_TAG, UNPROVEN_TAG } from './types';
import type { FindingFingerprint, FindingFingerprintEntry, RoundContext, RoundUses } from './types';

/** The most facts a finder prompt carries, and the most tokens they take together. */
const FINDER_FACTS = { count: 8, tokens: 1200 } as const;
/** The most facts the judge gets for one finding, and the most tokens the facts of all findings take together. */
const JUDGE_FACTS = { perFinding: 3, tokens: 800 } as const;
const CHARS_PER_TOKEN = 4;
/** A fact is a short sentence, so a longer reason is cut to this. */
const FACT_CHARS = 300;

/**
 * Lines of a file that a memory entry cites, kept as their `hashCitedLines` hash. A reformat keeps them, and any other
 * edit of them or of the lines around them voids them.
 */
export interface Anchor {
  file: string;
  /** The first line when the entry was written. A later read takes the matching lines nearest to it. */
  line: number;
  length: number;
  hash: string;
}

/** A maintainer's call that one finding on specific lines is intended. It can hide the same defect on the same unchanged lines. */
export interface Decision {
  reason: DecisionReason;
  /** Who made the call, a person with write access. */
  by: string;
  title: string;
  description?: string;
  anchor: Anchor;
  /** The URL of the thread the call was made in. */
  source?: string;
}

/** `dismiss`: a `/manki dismiss`. `withdrawn`: Manki withdrew the finding on a reply, citing lines. `resolved`: a resolve without a fix. */
export type DecisionReason = 'dismiss' | 'withdrawn' | 'resolved';

/** Something reviewers should know about specific lines. It only informs and never hides a finding. */
export interface Fact {
  sentence: string;
  /** The lines the sentence cites. The fact is void once any of them changed. */
  anchors: Anchor[];
  source?: string;
  /** The person with write access whose reply Manki withdrew a finding on, for a fact from that withdrawal. */
  by?: string;
}

/** A fact before its cited lines are read: the sentence, the `file:line` places it cites and the commit they cite. */
export interface FactSource {
  sentence: string;
  places: Array<{ file: string; start: number; end: number }>;
  /**
   * The commits the places may refer to: the round commit a refuter read, or each PR head a withdrawal's answer may
   * have read. A fact counts only when its places hold the same lines at all of them.
   */
  commits: string[];
  source?: string;
  /** The person with write access whose reply Manki withdrew a finding on, for a fact from that withdrawal. */
  by?: string;
}

/** What a finding a decision hides turned out to be: `harm` a real defect, `benefit` noise, `unknown` neither for certain. */
export type HideScore = 'harm' | 'benefit' | 'unknown';

type Outcome = PostedOutcome['outcome'];

/** What settled a finding listed in a review body, which has no thread. */
export interface BodyFate {
  /** A later round's judge found it fixed. */
  fixed: boolean;
  /** Manki filed an issue for it from its box. Unset when Manki's issues could not be read, or one names a place another listed finding shares. */
  filed?: boolean;
  /** Someone with write access dismissed it, or a later round ended it as dismissed. Unset when the PR comments could not be read and no round ended it. */
  dismissed?: boolean;
  /** Who dismissed it, when Manki's dismiss record names them. */
  dismissedBy?: string;
}

/**
 * Returns the outcome of the posted finding `entry`, the first that holds. `fixed`: the latest round that judged its
 * thread found it `addressed`, Manki accepted a `Fixed` answer in the thread, or a later round found the listed finding
 * fixed. `deferred`: Manki filed an issue for it or accepted a deferral. `dismissed`: Manki withdrew it or recorded a
 * dismiss, or a person resolved its thread without a fix (`resolvedWithoutFix`). `changed`: its lines changed.
 * `unanswered`: its lines did not change, and it has an open thread without a reply, or it was listed in a review body
 * that `body` read. `unknown`: anything else, such as a reply Manki did not settle, a resolve that is not certain to be
 * without a fix, an issue filed at a place another listed finding shares, or a listed finding whose PR comments or
 * Manki's issues could not be read. `changed` is unset when the code since its
 * round could not be compared.
 */
export function outcomeOf(
  entry: FindingFingerprintEntry, thread: PreviousFinding | undefined, body: BodyFate | undefined, changed: boolean | undefined,
  addressed: ReadonlySet<string>, clearers: ReadonlySet<string>,
): Outcome {
  if ((entry.threadId && addressed.has(entry.threadId)) || thread?.fixConfirmed || body?.fixed) return 'fixed';
  if (thread?.filedIssue || thread?.waiver === 'Agreed' || body?.filed) return 'deferred';
  if (body && body.filed === undefined) return 'unknown';
  const waived = thread?.waiver === 'Withdrawn' || thread?.waiver === 'dismiss' || body?.dismissed;
  if (waived || (thread && changed === false && resolvedWithoutFix(entry, thread, clearers))) return 'dismissed';
  if (body && body.dismissed === undefined) return 'unknown';
  if (changed) return 'changed';
  const open = thread?.status === 'open' && !thread.resolvedByLogin && !thread.issueBoxTicked && !thread.commentsIncomplete;
  return changed === false && (body || open) ? 'unanswered' : 'unknown';
}

/**
 * Whether a person resolved the thread of an unchanged finding without a fix, by the rules memory reads such a resolve
 * with: a person in `clearers` resolved it, the finding is no blocker, security finding or tool alert, no issue was filed
 * or asked for with its box, and nobody replied, so no reply can claim a fix.
 */
function resolvedWithoutFix(entry: FindingFingerprintEntry, thread: PreviousFinding, clearers: ReadonlySet<string>): boolean {
  return !!thread.resolvedByLogin && clearers.has(thread.resolvedByLogin)
    && entry.severity !== 'blocker' && !isGuarded(thread) && !isSecurityFinding(entry.tags, entry.reviewers) && !entry.toolSource
    && !thread.filedIssue && !thread.issueBoxTicked && !thread.authorReplyLogin && !thread.commentsIncomplete;
}

/** Returns the anchor of lines `start` to `end` of `lines`, or nothing when they are not all there or hold only whitespace. */
export function anchorOf(file: string, lines: readonly string[], start: number, end: number): Anchor | undefined {
  if (start < 1 || end < start || end > lines.length) return undefined;
  const cited = lines.slice(start - 1, end);
  if (cited.every(line => !line.trim())) return undefined;
  return { file, line: start, length: cited.length, hash: hashFileLines(lines, start, end)! };
}

/** Returns where the anchored lines are in `lines`, the match nearest to where they were, or nothing when they changed. */
export function locate(anchor: Anchor, lines: readonly string[], checkTime?: () => void): { start: number; end: number } | undefined {
  const end = anchor.line + anchor.length - 1;
  if (hashFileLines(lines, anchor.line, end) === anchor.hash) return { start: anchor.line, end };
  let best: number | undefined;
  for (let start = 1; start + anchor.length - 1 <= lines.length; start++) {
    checkTime?.();
    if (hashFileLines(lines, start, start + anchor.length - 1) !== anchor.hash) continue;
    if (best === undefined || Math.abs(start - anchor.line) < Math.abs(best - anchor.line)) best = start;
  }
  return best === undefined ? undefined : { start: best, end: best + anchor.length - 1 };
}

/** Whether a finding like `entry` can make or meet a decision: a warning or note that is no security finding or tool alert. */
function decidable(entry: FindingFingerprintEntry): boolean {
  return (entry.severity === 'warning' || entry.severity === 'note') && !findingRefusal(entry);
}

/**
 * Returns why the posted finding `posted` makes a decision, and who made it, or nothing. It must be a warning or note,
 * no security finding or tool alert, its outcome `dismissed` and its lines unchanged by the merge. A `/manki dismiss`,
 * in its thread or of a finding listed in a review body (`dismissedBy`), counts only when its record names someone in
 * `writers`, and a Withdrawn answer only when its `withdrawal` settled a reply by someone in `writers`.
 * A resolve counts as `dismissed` only by someone `postedOutcomes` confirmed in `author_clear_role`, which takes write
 * access. Reply text alone never makes a decision.
 */
export function decisionOf(
  posted: PostedOutcome, thread: PreviousFinding | undefined, writers: ReadonlySet<string>,
): { reason: DecisionReason; by: string } | undefined {
  if (posted.outcome !== 'dismissed' || posted.changed !== false || !decidable(posted.entry)) return undefined;
  if (!thread) return posted.dismissedBy && writers.has(posted.dismissedBy) ? { reason: 'dismiss', by: posted.dismissedBy } : undefined;
  if (thread.waiver === 'dismiss') return thread.dismissedBy && writers.has(thread.dismissedBy) ? { reason: 'dismiss', by: thread.dismissedBy } : undefined;
  if (thread.waiver === 'Withdrawn') {
    const by = thread.withdrawal?.repliedBy;
    return by && writers.has(by) ? { reason: 'withdrawn', by } : undefined;
  }
  return !thread.waiver && thread.resolvedByLogin ? { reason: 'resolved', by: thread.resolvedByLogin } : undefined;
}

/**
 * Returns the facts the posted findings of a merged pull request give: the text and the cited lines of Manki's
 * `withdrawal` of a finding on a reply by someone in `writers`, and the reason and the proof of each refuter's answer
 * that settled any round's copy of a finding, at that round's commit. A withdrawal's lines refer to the head its record
 * names. Without one they may refer to any commit `headsAfter` gives, and it gives no fact when that is unknown. A refuter's answer only counts with
 * the lines it cites, and once per finding. A finding or copy no memory may come from, as `findingRefusal` says, gives none.
 */
export function factSources(
  posted: PostedOutcome[], threads: ReadonlyMap<string, PreviousFinding>, writers: ReadonlySet<string>,
  rounds: readonly RoundContext[], commits: readonly PrCommit[] | undefined, head: string,
): FactSource[] {
  // The same lines cited twice are one place.
  const places = (cited: readonly string[] | undefined) => [...new Map((cited ?? []).flatMap(at => parseLocation(at) ?? [])
    .map(p => [`${p.file}:${p.start}:${p.end}`, p] as const)).values()];
  return posted.filter(({ entry }) => !findingRefusal(entry)).flatMap(({ entry, copies }) => {
    const thread = entry.threadId ? threads.get(entry.threadId) : undefined;
    const withdrawal = thread?.waiver === 'Withdrawn' && thread.withdrawal && writers.has(thread.withdrawal.repliedBy) ? thread.withdrawal : undefined;
    // An answer whose record names the head it read cites lines of that head. An older one may have read any later head.
    const heads = withdrawal && (withdrawal.head ? [withdrawal.head] : thread?.originalCommit && headsAfter(thread.originalCommit, commits, head));
    const withdrawn = withdrawal && heads ? [{ sentence: withdrawal.answer, places: places(withdrawal.places), commits: heads, by: withdrawal.repliedBy }] : [];
    const keys = new Set(copies.map(stringifyFindingFingerprint));
    const answers = new Set<string>();
    const refuted = rounds.flatMap(round => round.findings.entries
      .filter(copy => keys.has(stringifyFindingFingerprint(copy.fingerprint)) && !findingRefusal(copy))
      .flatMap(copy => [copy.refutation, copy.pairRefutation])
      .flatMap(r => {
        const answer = r && r.outcome !== 'unsettled' && JSON.stringify([r.reason, r.proof ?? []]);
        if (!r || !answer || answers.has(answer)) return [];
        answers.add(answer);
        return [{ sentence: r.reason, places: places(r.proof), commits: [round.meta.commitSha] }];
      }));
    return [...withdrawn, ...refuted].filter(fact => fact.places.length > 0).map(fact => ({
      ...fact, sentence: shortSentence(fact.sentence), ...(thread?.threadUrl && { source: thread.threadUrl }),
    }));
  });
}

/** A commit of a pull request with its parents, as GitHub lists them. */
export interface PrCommit {
  sha: string;
  parents: string[];
}

/**
 * Returns the commits Manki may have read to answer in a thread posted on `posted`: that commit, each of the PR's
 * `commits` that descends from it, and the PR's last `head`. Without a force push, every later head descends from
 * `posted`. Nothing when `commits` is unknown or does not hold `posted`.
 */
export function headsAfter(posted: string, commits: readonly PrCommit[] | undefined, head: string): string[] | undefined {
  if (!commits?.some(c => c.sha === posted)) return undefined;
  const heads = new Set([posted]);
  for (let grew = true; grew;) {
    grew = false;
    for (const c of commits) {
      if (heads.has(c.sha) || !c.parents.some(p => heads.has(p))) continue;
      heads.add(c.sha);
      grew = true;
    }
  }
  return [...heads.add(head)];
}

/** Returns the first paragraph of `text` on one line, cut to `FACT_CHARS`. */
function shortSentence(text: string): string {
  const first = text.trim().split(/\n\s*\n/)[0].replace(/\s+/g, ' ');
  return first.length > FACT_CHARS ? `${first.slice(0, FACT_CHARS - 1)}…` : first;
}

/** The files a round changed and the files its uses outside the diff reached. */
export function roundFiles(changed: ReadonlyArray<{ path: string }>, uses?: RoundUses): Set<string> {
  const reached = (uses?.symbols ?? []).flatMap(s => [s.declared, ...s.uses]).flatMap(at => parseLocation(at)?.file ?? []);
  return new Set([...changed.map(f => f.path), ...reached]);
}

/** Returns the tokens `fact` takes in a prompt, estimated from its sentence and the places it cites. */
export function factTokens(fact: Fact): number {
  const places = fact.anchors.map(a => `${a.file}:${a.line}`).join(', ');
  return Math.ceil((fact.sentence.length + places.length) / CHARS_PER_TOKEN);
}

/**
 * Returns the facts a finder gets from `facts`, which are live and ordered by preference: as many as fit `FINDER_FACTS`.
 * `over` says how many more matched, which a selection call would choose from.
 */
export function finderFacts<T extends Fact>(facts: readonly T[]): { sent: T[]; over: number } {
  const sent: T[] = [];
  let tokens = 0;
  for (const fact of facts) {
    if (sent.length === FINDER_FACTS.count || tokens + factTokens(fact) > FINDER_FACTS.tokens) break;
    sent.push(fact);
    tokens += factTokens(fact);
  }
  return { sent, over: facts.length - sent.length };
}

/**
 * Returns the facts the judge gets for the files of `findings`: for each finding, up to `JUDGE_FACTS.perFinding` of the
 * live `facts` that cover its file, while all of them together fit `JUDGE_FACTS.tokens`. A fact counts once.
 */
export function judgeFacts<T extends Fact>(
  findings: ReadonlyArray<{ file: string }>, facts: readonly T[],
  covers: (fact: T, file: string) => boolean = (fact, file) => fact.anchors.some(a => a.file === file),
): T[] {
  const sent = new Set<T>();
  let tokens = 0;
  for (const { file } of findings) {
    for (const fact of facts.filter(f => covers(f, file)).slice(0, JUDGE_FACTS.perFinding)) {
      if (sent.has(fact) || tokens + factTokens(fact) > JUDGE_FACTS.tokens) continue;
      sent.add(fact);
      tokens += factTokens(fact);
    }
  }
  return [...sent];
}

/**
 * Whether a decision may hide `entry`: a posted warning or note that is no security finding or tool alert, was not a
 * blocker lowered for want of proof, and that no refuter checked.
 */
export function hideable(entry: FindingFingerprintEntry): boolean {
  return decidable(entry) && !entry.unpostedReason && !entry.refutation && !entry.pairRefutation
    && !entry.tags?.some(tag => tag === UNPROVEN_TAG || tag === UNBUILT_TAG);
}

/** Whether the finding at `fp` sits in `file` on a line between `start` and `end`. A finding on the whole file touches none. */
export function touchesLines(fp: FindingFingerprint, file: string, { start, end }: { start: number; end: number }): boolean {
  return fp.file === file && fp.lineStart > 0 && fp.lineStart <= end && Math.max(fp.lineEnd, fp.lineStart) >= start;
}

/**
 * Scores a finding a decision would hide by what became of it: `harm` when it was fixed, deferred, or raised again and
 * confirmed by a refuter, `benefit` when it was dismissed, and `unknown` otherwise.
 */
export function scoreHidden(outcome: PostedOutcome['outcome'] | undefined, confirmedLater: boolean): HideScore {
  if (confirmedLater || outcome === 'fixed' || outcome === 'deferred') return 'harm';
  return outcome === 'dismissed' ? 'benefit' : 'unknown';
}
