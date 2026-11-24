import * as core from '@actions/core';
import * as github from '@actions/github';

import { parsePRDiff } from './diff';
import { stringifyFindingFingerprint } from './finding-fingerprint';
import { authorClearRole, BotIdentity, fetchInterRoundDiff, fetchPRComments, isBotLogin } from './github';
import { filedFromReviews } from './issue-tick';
import { compareVersions } from './lockfile';
import { MemoryStore } from './memory';
import type { MemoryWrites } from './memory-merge';
import { outcomeOf } from './memory-rules';
import type { BodyFate } from './memory-rules';
import { fetchRecapState, judgeAddressedThreadIds, PreviousFinding, RecapState } from './recap';
import { dismissedWarnings } from './review';
import type { WarningDismissal } from './review';
import { AuthorClearRole, citesEvidence, Finding, FindingCalibration, FindingFingerprint, FindingFingerprintEntry, FOLLOW_UP_TAG, gradeStep, isSecurityFinding, migrateStoredSeverities, ParsedDiff, RoundContext } from './types';
import { redactSecretsDeep, sanitizeTokens } from './utils';

type Octokit = ReturnType<typeof github.getOctokit>;

/** The newest rows of the fix-rate history a round reads. */
const HISTORY_LINES = 500;
/** The fewest posted findings a class needs before its fix rate counts. */
const MIN_POSTED = 20;
/** A class fixed less often than this would have its findings lowered. */
const LOW_FIX_RATE = 0.3;

export interface MergedPullRequest {
  number: number;
  headSha: string;
  mergedSha: string;
  authorLogin?: string;
  /** The base branch's `author_clear_role`. */
  clearRole?: AuthorClearRole;
}

/** The format of the fix-rate lines `recordFixRate` writes. A line without `format` counts the outcomes of `OLD_OUTCOMES`. */
export const FIX_RATE_FORMAT = 2;

/** What became of a posted finding by the merge. `outcomeOf` says which comes first. */
export const OUTCOMES = ['fixed', 'changed', 'deferred', 'dismissed', 'unanswered', 'unknown'] as const;

/** The outcomes of a line without `format`: fixed when its lines changed at all, dismissed when its thread was resolved or a reply agreed. */
export const OLD_OUTCOMES = ['fixed', 'dismissed', 'untouched'] as const;

type Outcome = (typeof OUTCOMES)[number];

interface OutcomeCounts extends Record<Outcome, number> {
  posted: number;
}

interface SpecialistKey {
  severity: string;
  specialist: string;
  category: string;
}

interface CalibrationKey {
  severity: string;
  /** How the finding was checked, its `checkStatus`. */
  checkStatus: string;
  toolEvidence: string;
  category: string;
  effort: string;
  /** Whether the finding cited evidence, which its comment or review body entry shows in the fold under it. */
  hadEvidence: boolean;
  /** Whether the judge tried to refute the finding with the repository tools. */
  judgeChecked: boolean;
}

export interface PostedFinding {
  entry: FindingFingerprintEntry;
  commitSha: string;
  /** The round that raised it last. */
  round: number;
  /** The fingerprints of every round's copy of it. */
  copies: FindingFingerprint[];
}

/**
 * Records the `OUTCOMES` of the posted findings of a merged pull request, per severity, specialist and category
 * (`counts`) and per severity, check status, tool evidence, category, effort, whether the finding had evidence and
 * whether the judge checked it (`calibration`). Writes one JSON line to the job summary, and records it as the PR's
 * fix-rate row in the repo's memory when `memory` is given. The line carries the class, group and config
 * digest of the last round that recorded them, and the lowest Manki version of the rounds. `remember` saves the memory
 * the merge writes from what was read, and the line lists what it wrote, merged and refused.
 */
export async function recordFixRate(
  octokit: Octokit,
  bot: BotIdentity,
  owner: string,
  repo: string,
  pr: MergedPullRequest,
  memory?: MemoryStore,
  remember?: (read: MergedRead) => Promise<MemoryWrites | undefined>,
): Promise<void> {
  const read = await postedOutcomes(octokit, bot, owner, repo, pr);
  const { recap: { priorRounds }, posted, partial } = read;
  if (priorRounds.length === 0) {
    core.info('No Manki review rounds on this pull request, no fix rate to record');
    return;
  }
  const memoryWrites = await remember?.(read);

  const counts = new Map<string, SpecialistKey & OutcomeCounts>();
  const calibration = new Map<string, CalibrationKey & OutcomeCounts>();
  for (const { entry, outcome } of posted) {
    const specialist = entry.reviewers?.[0] ?? entry.specialist ?? 'unknown';
    tally<SpecialistKey>(counts, { severity: entry.severity, specialist, category: entry.category ?? 'unknown' }, outcome);
    tally<CalibrationKey>(calibration, {
      severity: entry.severity,
      checkStatus: entry.checkStatus ?? 'unknown',
      toolEvidence: entry.toolEvidence ?? 'unknown',
      category: entry.category ?? 'unknown',
      effort: entry.effort ?? 'unknown',
      hadEvidence: citesEvidence(entry.evidence),
      judgeChecked: !!(entry.refutation ?? entry.pairRefutation),
    }, outcome);
  }

  const routing = [...priorRounds].reverse().find(r => r.routing)?.routing;
  const mankiVersion = lowestVersion(priorRounds);
  const record = {
    format: FIX_RATE_FORMAT,
    pr: pr.number,
    mergedSha: pr.mergedSha,
    rounds: priorRounds.length,
    ...(mankiVersion && { mankiVersion }),
    ...(routing && { class: routing.class ?? null, group: routing.group, configDigest: routing.configDigest }),
    counts: [...counts.values()],
    calibration: [...calibration.values()],
    ...(partial && { partial: true }),
    ...(memoryWrites && { memory: memoryWrites }),
  };
  const line = JSON.stringify(record);
  core.info(`Fix rate: ${line}`);

  try {
    await core.summary.addHeading('Manki fix rate', 3).addCodeBlock(line, 'json').write();
  } catch (error) {
    core.warning(`Failed to write the fix rate to the job summary: ${error}`);
  }

  if (!memory) return;
  try {
    await memory.appendFixRate(redactSecretsDeep(record) as typeof record, `Record fix rate of ${owner}/${repo}#${pr.number}`);
  } catch (error) {
    core.warning(`Failed to append the fix rate to ${memory.name}: ${sanitizeTokens(String(error))}`);
  }
}

/** What `postedOutcomes` reads of a merged pull request. */
export interface MergedRead {
  recap: RecapState;
  posted: PostedOutcome[];
  partial: boolean;
}

/** A posted finding of a merged pull request with its outcome, and whether its lines changed by the merge (unset when unknown). */
export interface PostedOutcome extends PostedFinding {
  outcome: Outcome;
  changed?: boolean;
  /** Who dismissed the finding listed in a review body, when it is `dismissed` and Manki's dismiss record names them. */
  dismissedBy?: string;
}

/**
 * Reads the threads and round records of the merged pull request `pr` and returns the `OUTCOMES` of its posted findings.
 * `partial` is set when the code since a round, or what settled a finding listed in a review body, could not be read.
 */
export async function postedOutcomes(
  octokit: Octokit, bot: BotIdentity, owner: string, repo: string, pr: MergedPullRequest,
): Promise<MergedRead> {
  const recap = await fetchRecapState(octokit, bot, owner, repo, pr.number, pr.authorLogin, pr.clearRole);
  const { previousFindings, priorRounds } = recap;
  if (priorRounds.length === 0) return { recap, posted: [], partial: false };

  const posted = postedFindings(priorRounds, new Set(previousFindings.flatMap(f => f.raised && f.threadId ? [f.threadId] : [])));
  const diffs = new Map<string, ParsedDiff>();
  let partial = false;
  // Compared with the head, not the merge commit: after a squash merge the compare base would fall back to the fork point.
  for (const sha of new Set(posted.map(p => p.commitSha))) {
    try {
      diffs.set(sha, parsePRDiff(await fetchInterRoundDiff(octokit, owner, repo, sha, pr.headSha)));
    } catch (error) {
      partial = true;
      core.warning(`Failed to compare ${sha.slice(0, 7)} with ${pr.headSha.slice(0, 7)}, code changes since that round are not counted: ${error}`);
    }
  }

  const addressed = judgeAddressedThreadIds(priorRounds, true);
  const threads = new Map(previousFindings.filter(f => f.threadId).map(f => [f.threadId as string, f]));
  const clearers = await resolversWhoMayClear(octokit, bot, owner, repo, previousFindings, pr.clearRole);
  const listed = posted.filter(p => isListed(p.entry));
  const readForListed = async <T>(what: string, read: () => Promise<T>): Promise<T | undefined> => {
    if (listed.length === 0) return undefined;
    try {
      return await read();
    } catch (error) {
      partial = true;
      core.warning(`Failed to read ${what} of the findings listed in a review body, so a finding they may settle is not counted: ${error}`);
      return undefined;
    }
  };
  const dismissed = await readForListed('the dismissals', async () => dismissedWarnings(bot, await fetchPRComments(octokit, owner, repo, pr.number)));
  const filed = await readForListed('the filed issues', () => filedFromReviews(octokit, bot, owner, repo, pr.number));
  return {
    recap,
    posted: posted.map(p => {
      const { entry, commitSha } = p;
      const changed = diffs.has(commitSha) ? touchesFinding(diffs.get(commitSha), entry.fingerprint) : undefined;
      const body = isListed(entry) ? bodyFate(p, priorRounds, dismissed, filed, listed) : undefined;
      const outcome = outcomeOf(entry, entry.threadId ? threads.get(entry.threadId) : undefined, body, changed, addressed, clearers);
      return { ...p, outcome, ...(changed !== undefined && { changed }), ...(outcome === 'dismissed' && body?.dismissedBy && { dismissedBy: body.dismissedBy }) };
    }),
    partial,
  };
}

/** Returns the lowest Manki version of `rounds`, or nothing when one of them has no version. */
function lowestVersion(rounds: RoundContext[]): string | undefined {
  let lowest: string | undefined;
  for (const { meta: { mankiVersion } } of rounds) {
    const order = compareVersions(mankiVersion, lowest ?? mankiVersion);
    if (order === undefined) return undefined;
    if (lowest === undefined || order < 0) lowest = mankiVersion;
  }
  return lowest;
}

function tally<K extends object>(rows: Map<string, K & OutcomeCounts>, dims: K, outcome: Outcome): void {
  const key = Object.values(dims).join('\n');
  const row = rows.get(key) ?? { ...dims, posted: 0, ...Object.fromEntries(OUTCOMES.map(o => [o, 0])) as Record<Outcome, number> };
  row.posted++;
  row[outcome]++;
  rows.set(key, row);
}

/**
 * Returns each finding the rounds posted once, measured from the latest round that raised it. Every copy a round
 * record links to an earlier one joins its group: the same file and slug, the key its `sameAs` names, or the same
 * thread. A copy that a later round ended as `restated`, or whose thread is in `raised` because Manki moved its finding
 * to another thread, continues in a copy the record does not link, so it is left out and that copy counts instead.
 */
export function postedFindings(rounds: RoundContext[], raised: ReadonlySet<string> = new Set()): PostedFinding[] {
  const parent = new Map<string, string>();
  const root = (node: string): string => {
    const up = parent.get(node);
    return up === undefined || up === node ? node : root(up);
  };
  const join = (a: string, b: string) => parent.set(root(b), root(a));
  const fingerprintNode = (key: string) => `fingerprint ${key}`;
  for (const entry of rounds.flatMap(r => r.findings.entries)) {
    const node = fingerprintNode(stringifyFindingFingerprint(entry.fingerprint));
    join(`slug ${entry.fingerprint.file}\n${entry.fingerprint.slug}`, node);
    if (entry.sameAs) join(fingerprintNode(entry.sameAs), node);
    if (entry.threadId) join(`thread ${entry.threadId}`, node);
  }
  const byGroup = new Map<string, PostedFinding>();
  const moved = new Set<PostedFinding>();
  for (const round of rounds) {
    for (const entry of round.findings.entries) {
      const group = root(fingerprintNode(stringifyFindingFingerprint(entry.fingerprint)));
      const earlier = byGroup.get(group);
      const threadId = entry.threadId ?? earlier?.entry.threadId;
      const copies = [...(earlier?.copies ?? []), entry.fingerprint];
      const p = { entry: threadId ? { ...entry, threadId } : entry, commitSha: round.meta.commitSha, round: round.meta.round, copies };
      if (entry.threadId && raised.has(entry.threadId)) moved.add(p);
      byGroup.set(group, p);
    }
  }
  const restated = (p: PostedFinding) => rounds.some(r => r.meta.round > p.round
    && !!r.findings.carriedEnded?.some(e => e.reason === 'restated' && e.key === stringifyFindingFingerprint(p.entry.fingerprint)));
  return [...byGroup.values()].filter(p => !restated(p) && !moved.has(p));
}

/** Whether the diff changed the finding's lines. Hunks include the unchanged lines around each change, which act as the line window. */
export function touchesFinding(diff: ParsedDiff | undefined, fp: FindingFingerprint): boolean {
  const file = diff?.files.find(f => (f.oldPath ?? f.path) === fp.file);
  if (!file) return false;
  if (fp.lineStart <= 0) return file.hunks.length > 0;
  return file.hunks.some(h => h.oldStart <= fp.lineEnd && h.oldStart + Math.max(h.oldLines, 1) - 1 >= fp.lineStart);
}

/** Whether the round listed `entry` in its review body, so it has no thread of its own. A record from before `posted` does not say. */
function isListed(entry: FindingFingerprintEntry): boolean {
  return entry.posted === 'body' && !entry.threadId;
}

/**
 * Returns what settled the finding `p` listed in a review body. A later round that ended it as `fixed` or `dismissed`
 * counts, and so does a dismiss Manki recorded for any of its copies against the round that first listed it or a later
 * one, as `carryBodyWarnings` reads it, with who dismissed it. An issue filed from a review body counts when it names the finding's file and a
 * line any copy was listed on. When another listed finding sits there too, the issue may be for either, so `filed` is unset.
 */
function bodyFate(
  p: PostedFinding, rounds: RoundContext[], dismissed: ReadonlyMap<string, WarningDismissal> | undefined, filed: ReadonlyArray<{ file: string; line: number }> | undefined,
  listed: PostedFinding[],
): BodyFate {
  const key = stringifyFindingFingerprint(p.entry.fingerprint);
  const end = rounds.filter(r => r.meta.round > p.round).flatMap(r => r.findings.carriedEnded ?? []).find(e => e.key === key)?.reason;
  // The box id names the line of the round whose box was ticked, which a later listing can have moved.
  const at = (q: PostedFinding, place: { file: string; line: number }) => q.copies.some(fp => place.file === fp.file && place.line >= fp.lineStart && place.line <= fp.lineEnd);
  const filedHere = filed?.filter(place => at(p, place));
  // The latest dismissal of any copy, and who made it.
  const latest = dismissed && p.copies.map(fp => dismissed.get(stringifyFindingFingerprint(fp))).reduce<WarningDismissal | undefined>(
    (a, b) => (!a || (b && (b.round > a.round || (b.round === a.round && !a.by))) ? b : a), undefined);
  const commented = dismissed && (latest?.round ?? 0) >= (p.entry.raisedIn ?? p.round);
  return {
    fixed: end === 'fixed',
    ...(filedHere?.every(place => listed.filter(q => at(q, place)).length === 1) && { filed: filedHere.length > 0 }),
    ...((end === 'dismissed' || commented !== undefined) && { dismissed: end === 'dismissed' || !!commented }),
    ...(commented && latest?.by && { dismissedBy: latest.by }),
  };
}

/**
 * Returns the people among those who resolved a thread whom GitHub confirms in `clearRole`, the role with which anyone
 * lifts the hold of a warning by resolving its thread. Without `clearRole` it is nobody.
 */
async function resolversWhoMayClear(
  octokit: Octokit, bot: BotIdentity, owner: string, repo: string, threads: PreviousFinding[], clearRole: AuthorClearRole | undefined,
): Promise<Set<string>> {
  const resolvers = [...new Set(threads.flatMap(t => (t.resolvedByLogin && !isBotLogin(bot, t.resolvedByLogin) ? [t.resolvedByLogin] : [])))];
  const allowed = await Promise.all(resolvers.map(async login => (await authorClearRole(octokit, owner, repo, login, clearRole) ? [login] : [])));
  return new Set(allowed.flat());
}

/** Posted and fixed findings per class, keyed by `FindingCalibration.class`. */
export type FixRateHistory = Map<string, { posted: number; fixed: number }>;

/**
 * Returns the model of reviewer `name`: `GPT 6.2 Sol` for the finder `GPT 6.2 Sol · high · focus` and for the quick
 * check `Quick check · GPT 6.2 Sol`. A name without a model gives its kind, such as `Sweep` for `Sweep 1` and
 * `Sibling field` for `Sibling field: a vs b`.
 */
export function finderModel(name: string): string {
  const parts = name.replace(/ #\d+$/, '').split(' · ');
  if (parts.length > 1) return parts[0] === 'Quick check' ? parts[1] : parts[0];
  return parts[0].replace(/:.*$/s, '').replace(/ \d+$/, '');
}

const classOf = (severity: string, model: string, category?: string): string => [severity, model, ...(category ? [category] : [])].join(' · ');

/**
 * Sums the `counts` rows of fix-rate lines per class: severity and finder model, and severity, finder model and
 * category. Lines written before `counts` held the category only add to the first. A line that is no JSON, or of
 * another format than `FIX_RATE_FORMAT`, is skipped, since an old line counts any change to a finding's lines as a fix.
 */
export function aggregateFixRates(lines: string[]): FixRateHistory {
  const history: FixRateHistory = new Map();
  const add = (key: string, posted: number, fixed: number) => {
    const row = history.get(key) ?? { posted: 0, fixed: 0 };
    row.posted += posted;
    row.fixed += fixed;
    history.set(key, row);
  };
  for (const line of lines) {
    let record: { format?: unknown; counts?: unknown };
    try {
      record = migrateStoredSeverities(JSON.parse(line));
    } catch {
      continue;
    }
    if (record?.format !== FIX_RATE_FORMAT || !Array.isArray(record.counts)) continue;
    for (const row of record.counts as Array<Partial<SpecialistKey & OutcomeCounts>>) {
      if (typeof row?.severity !== 'string' || typeof row.specialist !== 'string') continue;
      const posted = Number(row.posted) || 0;
      const fixed = Number(row.fixed) || 0;
      const model = finderModel(row.specialist);
      add(classOf(row.severity, model), posted, fixed);
      if (typeof row.category === 'string') add(classOf(row.severity, model, row.category), posted, fixed);
    }
  }
  return history;
}

/** Reads the newest `HISTORY_LINES` rows of the repo's fix-rate history. Returns nothing when there is none, and throws when it cannot be read. */
export async function readFixRateHistory(memory: MemoryStore): Promise<FixRateHistory | undefined> {
  const lines = await memory.readFixRate(HISTORY_LINES);
  if (lines.length === 0) {
    core.info(`No fix-rate history in ${memory.name}, no calibration is recorded`);
    return undefined;
  }
  const history = aggregateFixRates(lines);
  core.info(`Read ${lines.length} fix-rate lines from ${memory.name}`);
  return history;
}

/**
 * Returns the fix rate of `finding`'s class in `history`: the class with its category when that has `MIN_POSTED`
 * findings, else the class without it. Nothing for an ignored finding, a security finding, a tool alert or a class with no
 * posted finding.
 */
export function calibrate(history: FixRateHistory, finding: Finding): FindingCalibration | undefined {
  if (finding.severity === 'ignore' || finding.toolSource || isSecurityFinding(finding.tags, finding.reviewers)) return undefined;
  const model = finderModel(finding.reviewers[0] ?? 'unknown');
  const fine = classOf(finding.severity, model, finding.category ?? 'unknown');
  const coarse = classOf(finding.severity, model);
  const fineRow = history.get(fine);
  const [name, row] = fineRow && fineRow.posted >= MIN_POSTED ? [fine, fineRow] : [coarse, history.get(coarse)];
  if (!row || row.posted === 0) return undefined;
  const rate = row.fixed / row.posted;
  return { class: name, posted: row.posted, fixed: row.fixed, rate: Math.round(rate * 100) / 100, wouldLower: row.posted >= MIN_POSTED && rate < LOW_FIX_RATE };
}

/**
 * Returns the warning `finding` posted as a note when `calibrate` says its class would be lowered, with that
 * `calibration` and a `calibration` grade step that names the class and its rate. Any other finding is returned as it is.
 */
export function lowerByFixRate(history: FixRateHistory, finding: Finding): Finding {
  const calibration = finding.severity === 'warning' ? calibrate(history, finding) : undefined;
  if (!calibration?.wouldLower) return finding;
  const reason = `${calibration.fixed} of ${calibration.posted} posted \`${calibration.class}\` findings were fixed in this repo (${Math.round((calibration.fixed / calibration.posted) * 100)}%)`;
  core.info(`Posting warning "${finding.title}" on ${finding.file}:${finding.line} as a note: ${reason}`);
  const tags = finding.tags?.filter(tag => tag !== FOLLOW_UP_TAG);
  return { ...finding, ...gradeStep(finding, 'note', 'calibration', reason), calibration, ...(tags && { tags }) };
}
