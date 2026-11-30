/**
 * Replays the memory rules on the stored round records of a repository's merged pull requests, oldest first. Each round
 * sees only the decisions and facts of pull requests merged before it. The report lists, per round, the findings the
 * decisions would hide, each scored by what became of it, and the facts the finders and the judge would get. It only
 * reads from GitHub, and a read that fails other than with a 404 stops it. The same-defect check is its only model call,
 * on the `dedup` model, and `--no-calls` lists the candidates without it.
 *
 * Usage:
 *   npm run memory-replay -- <owner/repo> [--last <n>] [--no-calls] [--model <spec>] [--clear-role <role>] [--bot <login>]
 *
 * Reads the GitHub token from `GITHUB_TOKEN`, or from `gh auth token` when that is unset. A model call reads the
 * credentials of `--model` from the environment variables named after the action's inputs.
 */

import * as github from '@actions/github';

import { DEFAULT_CONFIG, resolveModel } from '../src/config';
import { stringifyFindingFingerprint } from '../src/finding-fingerprint';
import { postedOutcomes } from '../src/fix-rate';
import type { PostedOutcome } from '../src/fix-rate';
import { BOT_LOGIN, fetchFileLines, hasWriteAccess } from '../src/github';
import { anchorOf, decisionOf, factSources, factTokens, finderFacts, hideable, judgeFacts, locate, scoreHidden, touchesLines } from '../src/memory-rules';
import type { Anchor, Decision, Fact, HideScore, PrCommit } from '../src/memory-rules';
import { readProviderInputsFromEnv } from '../src/providers';
import { askSameDefects } from '../src/recap';
import type { PreviousFinding } from '../src/recap';
import { parseLocation } from '../src/review';
import { buildLLMClient } from '../src/review-clients';
import { AUTHOR_CLEAR_ROLES } from '../src/types';
import type { AuthorClearRole, FindingFingerprintEntry, RoundContext } from '../src/types';
import { githubToken } from './review-history';
import { listMergedPrs } from './review-stats';

const DEFAULT_LAST = 100;
/** GitHub lists at most this many commits of a pull request. */
const MAX_PR_COMMITS = 250;

type Octokit = ReturnType<typeof github.getOctokit>;

/**
 * Returns the lines of `file` at commit `ref`, or nothing when the file is not there. Throws `GoneCommit` when GitHub no
 * longer has `ref`, and any other error when the file cannot be read.
 */
export type ReadLines = (ref: string, file: string) => Promise<string[] | undefined>;

/** A commit GitHub no longer has, as after a force push, so what its lines were is unknown. */
export class GoneCommit extends Error {}
/** Answers for each pair whether both findings describe the same defect. Throws when it cannot tell, as `askSameDefects` does. */
type SameDefects = (pairs: Parameters<typeof askSameDefects>[0]) => Promise<boolean[]>;

/** A merged pull request as GitHub gives it, with the outcomes of its posted findings and the people with write access who answered them. */
export interface MergedRecords {
  number: number;
  mergedAt: string;
  /** The PR's last head before the merge. */
  headSha: string;
  mergedSha: string;
  /** Set when a round record did not decode or the code since a round could not be compared, so some outcomes are `unknown`. */
  readInPart?: true;
  rounds: RoundContext[];
  /** The PR's commits. Unset when GitHub may have listed only some of them, or a force push dropped some. */
  commits?: PrCommit[];
  posted: PostedOutcome[];
  threads: PreviousFinding[];
  writers: ReadonlySet<string>;
}

/**
 * What one merged pull request leaves in memory, with its rounds and its posted findings. `posted` holds each finding
 * as `postedFindings` grouped it, under the `stringifyFindingFingerprint` key of every round's copy.
 */
export interface ReplayPr {
  number: number;
  mergedAt: string;
  rounds: RoundContext[];
  posted: ReadonlyMap<string, PostedOutcome>;
  decisions: Decision[];
  facts: Fact[];
  readInPart?: true;
}

export interface HiddenFinding {
  /** The pull request and the key of the finding's latest copy, the same for each round that raised it. */
  key: string;
  title: string;
  file: string;
  line: number;
  /** The pull request whose merge wrote the decision. */
  decidedIn: number;
  decision: Decision;
  score: HideScore;
}

export interface RoundReplay {
  pr: number;
  round: number;
  /** With the same-defect check, the findings it answered yes for with any decision. Without it, every candidate finding. */
  hidden: HiddenFinding[];
  /** The candidate findings the same-defect check answered no for with every decision. */
  kept: number;
  /** The candidate findings whose same-defect call failed, which count neither as hidden nor as kept. */
  unchecked: number;
  finderFacts: Fact[];
  /** The live facts past the finders' cap, which a selection call would choose from. */
  overCap: number;
  judgeFacts: Fact[];
  /** The facts on the round's files whose lines changed since they were written. */
  voidedFacts: number;
  consideredFacts: number;
  /** The decisions on a file of a hideable finding whose lines changed since they were written. */
  voidedDecisions: number;
}

export interface ReplayReport {
  prs: number;
  decisions: number;
  facts: number;
  /** Whether the same-defect check ran. */
  checked: boolean;
  /** The pull requests whose records or code were read only in part. */
  readInPart: number[];
  rounds: RoundReplay[];
}

/**
 * Returns what the merge of `pr` writes to memory. Each entry's lines are read at the commit they cite and must still
 * be there at the merge commit. Its anchor then points at their place there.
 */
export async function memoryOf(pr: MergedRecords, readLines: ReadLines): Promise<ReplayPr> {
  const threads = new Map(pr.threads.flatMap(t => (t.threadId ? [[t.threadId, t] as const] : [])));
  let gone = false;
  // Lines that may refer to any of several commits count only when they are the same at each of them.
  const anchorAt = async (refs: readonly string[], file: string, start: number, end: number): Promise<Anchor | undefined> => {
    const read = (at: string) => readLines(at, file).catch((error: unknown) => {
      if (!(error instanceof GoneCommit)) throw error;
      gone = true;
      return undefined;
    });
    const [merged, ...cited] = await Promise.all([pr.mergedSha, ...refs].map(read));
    const anchors = cited.map(lines => lines && anchorOf(file, lines, start, end));
    const [anchor] = anchors;
    if (!anchor || anchors.some(a => a?.hash !== anchor.hash)) return undefined;
    const at = merged && locate(anchor, merged);
    return at ? { ...anchor, line: at.start } : undefined;
  };

  const decisions: Decision[] = [];
  for (const posted of pr.posted) {
    const thread = posted.entry.threadId ? threads.get(posted.entry.threadId) : undefined;
    const made = decisionOf(posted, thread, pr.writers);
    const { file, lineStart, lineEnd } = posted.entry.fingerprint;
    const anchor = made && await anchorAt([posted.commitSha], file, lineStart, lineEnd);
    if (!made || !anchor) continue;
    decisions.push({
      ...made, title: posted.entry.title ?? posted.entry.fingerprint.slug, anchor,
      ...(thread?.description && { description: thread.description }), ...(thread?.threadUrl && { source: thread.threadUrl }),
    });
  }

  const facts: Fact[] = [];
  for (const { sentence, places, commits, source } of factSources(pr.posted, threads, pr.writers, pr.rounds, pr.commits, pr.headSha)) {
    const anchors = await Promise.all(places.map(p => anchorAt(commits, p.file, p.start, p.end)));
    if (anchors.every(a => a !== undefined)) facts.push({ sentence, anchors: anchors as Anchor[], ...(source && { source }) });
  }

  return {
    number: pr.number, mergedAt: pr.mergedAt, rounds: pr.rounds,
    posted: new Map(pr.posted.flatMap(p => p.copies.map(fp => [stringifyFindingFingerprint(fp), p] as const))), decisions, facts,
    ...((pr.readInPart || gone) && { readInPart: true as const }),
  };
}

/**
 * Returns when `round` of `pr` started, so only a PR merged before then is memory it read. Without its wall-clock time,
 * that is the end of the PR's round before it, since the runs of a PR queue, or never when there is none.
 */
function startOf(pr: ReplayPr, round: RoundContext): number {
  const end = Date.parse(round.meta.timestamp);
  if (round.usage?.wallClockMs !== undefined) return end - round.usage.wallClockMs;
  return Math.max(-Infinity, ...pr.rounds.map(r => Date.parse(r.meta.timestamp)).filter(t => t < end));
}

/** The files a round changed and the files its uses outside the diff reached. */
function roundFiles(round: RoundContext): Set<string> {
  const reached = (round.usesOutsideDiff?.symbols ?? []).flatMap(s => [s.declared, ...s.uses]).flatMap(at => parseLocation(at)?.file ?? []);
  return new Set([...(round.diff.perFile ?? []).map(f => f.path), ...reached]);
}

/**
 * Replays the rounds of `prs` in the order they ran. A round reads the memory of the pull requests merged before it,
 * newest first, and checks every entry's lines at the round's commit. A decision whose lines are there and touch a
 * hideable finding of the round is a candidate, which `sameDefects` checks when given.
 */
export async function replay(prs: ReplayPr[], readLines: ReadLines, sameDefects?: SameDefects): Promise<ReplayReport> {
  const rounds = prs.flatMap(pr => pr.rounds.map(round => ({ pr, round }))).sort((a, b) => a.round.meta.timestamp.localeCompare(b.round.meta.timestamp));
  const replayed: RoundReplay[] = [];
  const gone = new Set<ReplayPr>();
  for (const { pr, round } of rounds) {
    try {
      replayed.push(await replayRound(pr, round, prs, readLines, sameDefects));
    } catch (error) {
      if (!(error instanceof GoneCommit)) throw error;
      console.error(`#${pr.number} round ${round.meta.round} is left out: ${error.message}`);
      gone.add(pr);
    }
  }
  // A finding hidden in several rounds is scored once: `harm` in any round, as when a later round confirmed it, holds for all.
  const harmed = new Set(replayed.flatMap(r => r.hidden.filter(h => h.score === 'harm').map(h => h.key)));
  for (const h of replayed.flatMap(r => r.hidden)) if (harmed.has(h.key)) h.score = 'harm';
  return {
    prs: prs.length, decisions: prs.reduce((n, p) => n + p.decisions.length, 0), facts: prs.reduce((n, p) => n + p.facts.length, 0),
    checked: !!sameDefects, readInPart: prs.filter(p => p.readInPart || gone.has(p)).map(p => p.number), rounds: replayed,
  };
}

/** Replays `round` of `pr` with the memory of the other pull requests of `prs` merged before it. */
async function replayRound(pr: ReplayPr, round: RoundContext, prs: ReplayPr[], readLines: ReadLines, sameDefects?: SameDefects): Promise<RoundReplay> {
  const { commitSha } = round.meta;
  const started = startOf(pr, round);
  const memory = prs.filter(p => p !== pr && Date.parse(p.mergedAt) < started).sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
  const at = async (anchor: Anchor) => {
    const lines = await readLines(commitSha, anchor.file);
    return lines && locate(anchor, lines);
  };

  const files = roundFiles(round);
  const considered = memory.flatMap(p => p.facts).filter(f => f.anchors.some(a => files.has(a.file)));
  const live: Fact[] = [];
  for (const fact of considered) {
    if ((await Promise.all(fact.anchors.map(at))).every(Boolean)) live.push(fact);
  }
  const { sent, over } = finderFacts(live);
  const posted = round.findings.entries.filter(e => !e.unpostedReason);

  const candidates: Array<{ entry: FindingFingerprintEntry; decision: Decision; decidedIn: number; start: number }> = [];
  let voidedDecisions = 0;
  const entries = posted.filter(hideable);
  for (const { decision, decidedIn } of memory.flatMap(p => p.decisions.map(decision => ({ decision, decidedIn: p.number })))) {
    const onFile = entries.filter(e => e.fingerprint.file === decision.anchor.file);
    if (onFile.length === 0) continue;
    const place = await at(decision.anchor);
    if (!place) voidedDecisions++;
    else candidates.push(...onFile.filter(e => touchesLines(e.fingerprint, decision.anchor.file, place)).map(entry => ({ entry, decision, decidedIn, start: place.start })));
  }
  // A finding that touches several decisions is one candidate, hidden when any of its pairs is the same defect.
  const byFinding = new Map<FindingFingerprintEntry, typeof candidates>();
  for (const c of candidates) byFinding.set(c.entry, [...(byFinding.get(c.entry) ?? []), c]);
  const description = (entry: FindingFingerprintEntry) => round.reviewers.rawFindings?.find(f => f.file === entry.fingerprint.file && f.title === entry.title)?.description;
  let answers: boolean[] | undefined;
  let failed = false;
  if (sameDefects && candidates.length > 0) {
    try {
      answers = await sameDefects(candidates.map(({ entry, decision, start }) => [
        { title: decision.title, file: decision.anchor.file, line: start, ...(decision.description && { description: decision.description }) },
        { title: entry.title ?? entry.fingerprint.slug, file: entry.fingerprint.file, line: entry.fingerprint.lineStart, ...(description(entry) && { description: description(entry) }) },
      ]));
    } catch (error) {
      console.error(`#${pr.number} round ${round.meta.round}: the same-defect check failed, so its ${byFinding.size} candidates count as unchecked: ${error instanceof Error ? error.message : String(error)}`);
      failed = true;
    }
  }
  const findingOf = (entry: FindingFingerprintEntry) => pr.posted.get(stringifyFindingFingerprint(entry.fingerprint));
  const hidden = failed ? [] : [...byFinding].flatMap(([entry, pairs]) => {
    const yes = pairs.find(c => !answers || answers[candidates.indexOf(c)]);
    if (!yes) return [];
    const finding = findingOf(entry);
    return [{
      key: `${pr.number}\n${stringifyFindingFingerprint((finding?.entry ?? entry).fingerprint)}`, title: entry.title ?? entry.fingerprint.slug,
      file: entry.fingerprint.file, line: entry.fingerprint.lineStart, decidedIn: yes.decidedIn, decision: yes.decision,
      score: scoreHidden(finding?.outcome, confirmedAfter(pr, round.meta.round, finding, findingOf)),
    }];
  });

  return {
    pr: pr.number, round: round.meta.round, hidden, kept: failed ? 0 : byFinding.size - hidden.length, unchecked: failed ? byFinding.size : 0,
    finderFacts: sent, overCap: over, judgeFacts: judgeFacts(posted.map(e => e.fingerprint), live),
    voidedFacts: considered.length - live.length, consideredFacts: considered.length, voidedDecisions,
  };
}

/** Whether a round of `pr` after round `after` raised `finding` again and a refuter confirmed it. */
function confirmedAfter(
  pr: ReplayPr, after: number, finding: PostedOutcome | undefined, findingOf: (entry: FindingFingerprintEntry) => PostedOutcome | undefined,
): boolean {
  return !!finding && pr.rounds.some(r => r.meta.round > after
    && r.findings.entries.some(e => findingOf(e) === finding && [e.refutation, e.pairRefutation].some(x => x?.outcome === 'confirmed')));
}

/**
 * The requests whose failure the review code reports, so the replay lists the pull request as read in part: the
 * comparisons and the extra reads of `postedOutcomes`, and the reviews that hold the round records.
 */
const REPORTED_FAILURES: ReadonlySet<string> = new Set([
  '/repos/{owner}/{repo}/compare/{base}...{head}',
  '/repos/{owner}/{repo}/issues',
  '/repos/{owner}/{repo}/issues/{issue_number}/comments',
  '/repos/{owner}/{repo}/pulls/{pull_number}/reviews',
]);

/**
 * Returns a check that throws once any request of `octokit` failed other than with a 404, or as one of
 * `REPORTED_FAILURES`. The review code reads any other failed lookup as no access, no thread or no file, which the
 * replay would count as fewer decisions or changed lines.
 */
export function watchFailures(octokit: Octokit): () => void {
  const failed: string[] = [];
  octokit.hook.wrap('request', async (request, options) => {
    try {
      return await request(options);
    } catch (error) {
      if ((error as { status?: number }).status !== 404 && !REPORTED_FAILURES.has(options.url)) failed.push(`${options.method} ${options.url}: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  });
  return () => {
    if (failed.length > 0) throw new Error(`${failed.length} GitHub requests failed, so the replay would miscount. The first: ${failed[0]}`);
  };
}

/**
 * Returns a `ReadLines` over the repository's files at each commit that reads each file once. A file GitHub answers 404
 * for has no lines, unless the commit is gone too. Any other file it does not return, such as one it failed to read or
 * one too large, throws.
 */
export function githubLines(octokit: Octokit, owner: string, repo: string): ReadLines {
  const read = new Map<string, Promise<string[] | undefined>>();
  const commits = new Map<string, Promise<boolean>>();
  const hasCommit = (ref: string) => {
    const known = commits.get(ref) ?? octokit.rest.git.getCommit({ owner, repo, commit_sha: ref }).then(() => true, (error: { status?: number }) => {
      if (error.status === 404) return false;
      throw error;
    });
    commits.set(ref, known);
    return known;
  };
  return (ref, file) => {
    const key = `${ref}\n${file}`;
    const notFound = new Set<string>();
    const lines = read.get(key) ?? fetchFileLines(octokit, owner, repo, ref, [file], notFound).then(async byFile => {
      if (byFile.has(file)) return byFile.get(file);
      if (!notFound.has(file)) throw new Error(`Could not read ${file} at ${ref.slice(0, 7)}`);
      if (!await hasCommit(ref)) throw new GoneCommit(`GitHub no longer has commit ${ref.slice(0, 7)}`);
      return undefined;
    });
    read.set(key, lines);
    return lines;
  };
}

const DECIDED: Record<Decision['reason'], string> = { dismiss: 'dismissed by', withdrawn: 'withdrawn on a reply by', resolved: 'resolved without a fix by' };

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const tokensOf = (facts: Fact[]) => sum(facts.map(factTokens));

/**
 * Renders `report` as markdown: the totals per repository, then one line per round that hides a finding or gets facts.
 * A finding hidden in several rounds of one pull request counts once in the totals, with its latest score.
 */
export function renderReplay(report: ReplayReport, repo: string): string {
  const { rounds } = report;
  const scores = new Map(rounds.flatMap(r => r.hidden.map(h => [h.key, h.score] as const)));
  const count = (score: HideScore) => [...scores.values()].filter(s => s === score).length;
  const withFacts = rounds.filter(r => r.finderFacts.length > 0 || r.judgeFacts.length > 0);
  const finderTokens = withFacts.map(r => tokensOf(r.finderFacts));
  const considered = sum(rounds.map(r => r.consideredFacts));
  const hiddenWord = report.checked ? 'hidden' : 'to hide without the same-defect check';
  const lines = [
    `# Memory replay of ${repo}`,
    '',
    `${report.prs} merged PRs, ${rounds.length} rounds. Their merges wrote ${report.decisions} decisions and ${report.facts} facts.`,
    ...(report.readInPart.length > 0 ? ['', `Read only in part, with a round record that did not decode or code that could not be compared, so some outcomes are unknown: ${report.readInPart.map(n => `#${n}`).join(', ')}`] : []),
    '',
    '## Decisions',
    '',
    `- Findings ${hiddenWord}: ${scores.size} (harm ${count('harm')}, benefit ${count('benefit')}, unknown ${count('unknown')})`,
    ...(report.checked ? [
      `- Candidate findings the same-defect check kept, per round: ${sum(rounds.map(r => r.kept))}`,
      `- Candidate findings whose same-defect call failed, per round, neither hidden nor kept: ${sum(rounds.map(r => r.unchecked))}`,
    ] : []),
    `- Decision checks voided by changed lines: ${sum(rounds.map(r => r.voidedDecisions))}`,
    '',
    '## Facts',
    '',
    `- Rounds that would carry facts: ${withFacts.length} of ${rounds.length}`,
    `- Finder facts: ${sum(withFacts.map(r => r.finderFacts.length))} in total, ${sum(finderTokens)} tokens in total, ${Math.max(0, ...finderTokens)} tokens at most in one round`,
    `- Judge facts: ${sum(rounds.map(r => r.judgeFacts.length))} in total, ${sum(rounds.map(r => tokensOf(r.judgeFacts)))} tokens in total`,
    `- Rounds with more facts than the finders' cap: ${rounds.filter(r => r.overCap > 0).length}`,
    `- Facts whose lines changed before use: ${sum(rounds.map(r => r.voidedFacts))} of ${considered} considered`,
    '',
    '## Rounds',
    '',
  ];
  for (const r of rounds) {
    if (r.hidden.length === 0 && r.finderFacts.length === 0 && r.judgeFacts.length === 0) continue;
    lines.push(`- #${r.pr} round ${r.round}: ${r.finderFacts.length} finder facts (${tokensOf(r.finderFacts)} tokens), ${r.judgeFacts.length} judge facts`);
    for (const h of r.hidden) {
      const decided = `${DECIDED[h.decision.reason]} ${h.decision.by} in #${h.decidedIn}${h.decision.source ? ` ${h.decision.source}` : ''}`;
      lines.push(`  - ${report.checked ? 'hides' : 'may hide'} "${h.title}" (${h.file}:${h.line}), ${h.score}. Decision: ${decided}`);
    }
    for (const f of r.finderFacts) lines.push(`  - fact: ${f.sentence} (${f.anchors.map(a => `${a.file}:${a.line}`).join(', ')})`);
  }
  return `${lines.join('\n')}\n`;
}

interface Args {
  owner: string;
  repo: string;
  last: number;
  calls: boolean;
  model: string;
  clearRole: AuthorClearRole;
  bot: string;
}

function parseArgs(args: string[]): Args | undefined {
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const flags = new Set(['--last', '--model', '--clear-role', '--bot']);
  const positional = args.filter((a, i) => !a.startsWith('--') && !flags.has(args[i - 1]));
  const [owner, repo, ...rest] = (positional[0] ?? '').split('/');
  const last = Number(value('--last') ?? DEFAULT_LAST);
  const clearRole = AUTHOR_CLEAR_ROLES.find(r => r === (value('--clear-role') ?? DEFAULT_CONFIG.author_clear_role));
  if (!owner || !repo || rest.length > 0 || positional.length > 1 || !Number.isInteger(last) || last <= 0 || !clearRole) return undefined;
  return {
    owner, repo, last, calls: !args.includes('--no-calls'), model: value('--model') ?? resolveModel(DEFAULT_CONFIG, 'dedup'), clearRole, bot: value('--bot') ?? BOT_LOGIN,
  };
}

/** Returns the commits of pull request `number`, or nothing when GitHub may list only some of them or a force push dropped some. */
async function commitsOf(octokit: Octokit, owner: string, repo: string, number: number): Promise<PrCommit[] | undefined> {
  const listed = await octokit.paginate(octokit.rest.pulls.listCommits, { owner, repo, pull_number: number, per_page: 100 });
  const events = await octokit.paginate(octokit.rest.issues.listEventsForTimeline, { owner, repo, issue_number: number, per_page: 100 });
  const forcePushed = events.some(e => 'event' in e && e.event === 'head_ref_force_pushed');
  return listed.length < MAX_PR_COMMITS && !forcePushed ? listed.map(c => ({ sha: c.sha, parents: c.parents.map(p => p.sha) })) : undefined;
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (!args) {
    console.error('Usage: npm run memory-replay -- <owner/repo> [--last <n>] [--no-calls] [--model <spec>] [--clear-role write|maintain|admin] [--bot <login>]');
    return 1;
  }
  const { owner, repo, clearRole } = args;
  const client = args.calls ? buildLLMClient(args.model, readProviderInputsFromEnv()) : undefined;
  // The review code logs to stdout, which keeps only the report.
  const stdout = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);

  const octokit = github.getOctokit(githubToken());
  const bot = { logins: [args.bot] };
  const failures = watchFailures(octokit);
  const readLines = githubLines(octokit, owner, repo);
  const writes = new Map<string, Promise<boolean>>();
  const mayWrite = (login: string) => {
    const allowed = writes.get(login) ?? hasWriteAccess(octokit, owner, repo, login);
    writes.set(login, allowed);
    return allowed;
  };

  const prs: ReplayPr[] = [];
  for (const pr of (await listMergedPrs(octokit, owner, repo, args.last)).reverse()) {
    if (!pr.merge_commit_sha) continue;
    const merged = { number: pr.number, headSha: pr.head.sha, mergedSha: pr.merge_commit_sha, ...(pr.user?.login && { authorLogin: pr.user.login }), clearRole };
    const { recap, posted, partial } = await postedOutcomes(octokit, bot, owner, repo, merged);
    const repliers = [...new Set(recap.previousFindings.flatMap(t => (t.waiver === 'dismiss' ? [t.dismissedBy ?? []] : t.waiver === 'Withdrawn' ? [t.withdrawal?.repliedBy ?? []] : []).flat()))];
    const writers = new Set((await Promise.all(repliers.map(async login => (await mayWrite(login) ? [login] : [])))).flat());
    const commits = recap.previousFindings.some(t => t.withdrawal) ? await commitsOf(octokit, owner, repo, pr.number) : undefined;
    failures();
    const readInPart = partial || !!recap.priorRoundsIncomplete;
    prs.push(await memoryOf({
      ...merged, mergedAt: pr.merged_at, rounds: recap.priorRounds, ...(commits && { commits }), posted, threads: recap.previousFindings, writers, ...(readInPart && { readInPart: true as const }),
    }, readLines));
  }
  const report = await replay(prs, readLines, client && (pairs => askSameDefects(pairs, client)));
  failures();
  process.stdout.write = stdout;
  process.stdout.write(renderReplay(report, `${owner}/${repo}`));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => process.exit(code), (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
