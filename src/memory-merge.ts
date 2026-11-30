import * as github from '@actions/github';

import type { MergedPullRequest, PostedOutcome } from './fix-rate';
import { fetchFileLines } from './github';
import { anchorOf, decisionOf, factSources, locate } from './memory-rules';
import type { Anchor, Decision, Fact, PrCommit } from './memory-rules';
import type { PreviousFinding, RecapState } from './recap';
import type { FindingFingerprintEntry, RoundContext } from './types';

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

/** A merged pull request as GitHub gives it, with the outcomes of its posted findings and the people with write access who answered them. */
export interface MergedRecords {
  number: number;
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

/** What the merge of a pull request writes to memory. `gone` is set when a commit an entry cites is gone from GitHub. */
export interface MergedMemory {
  /** Each decision with the posted finding it comes from. */
  decisions: Array<{ decision: Decision; entry: FindingFingerprintEntry }>;
  facts: Fact[];
  gone: boolean;
}

/**
 * Returns what the merge of `pr` writes to memory. Each entry's lines are read at the commit they cite and must still
 * be there at the merge commit. Its anchor then points at their place there.
 */
export async function mergedMemory(pr: MergedRecords, readLines: ReadLines): Promise<MergedMemory> {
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

  const decisions: MergedMemory['decisions'] = [];
  for (const posted of pr.posted) {
    const thread = posted.entry.threadId ? threads.get(posted.entry.threadId) : undefined;
    const made = decisionOf(posted, thread, pr.writers);
    const { file, lineStart, lineEnd } = posted.entry.fingerprint;
    const anchor = made && await anchorAt([posted.commitSha], file, lineStart, lineEnd);
    if (!made || !anchor) continue;
    decisions.push({
      decision: {
        ...made, title: posted.entry.title ?? posted.entry.fingerprint.slug, anchor,
        ...(thread?.description && { description: thread.description }), ...(thread?.threadUrl && { source: thread.threadUrl }),
      },
      entry: posted.entry,
    });
  }

  const facts: Fact[] = [];
  for (const { sentence, places, commits, source } of factSources(pr.posted, threads, pr.writers, pr.rounds, pr.commits, pr.headSha)) {
    const anchors = await Promise.all(places.map(p => anchorAt(commits, p.file, p.start, p.end)));
    if (anchors.every(a => a !== undefined)) facts.push({ sentence, anchors: anchors as Anchor[], ...(source && { source }) });
  }
  return { decisions, facts, gone };
}

/**
 * Returns the records of the merged `pr` from what `postedOutcomes` read: the people with write access, as `mayWrite`
 * says, among those a dismiss or a withdrawal credits, and the PR's commits when a withdrawal needs them.
 */
export async function mergedRecords(
  octokit: Octokit, owner: string, repo: string, pr: MergedPullRequest,
  { recap, posted, partial }: { recap: RecapState; posted: PostedOutcome[]; partial: boolean }, mayWrite: (login: string) => Promise<boolean>,
): Promise<MergedRecords> {
  const credited = recap.previousFindings.flatMap(t => (t.waiver === 'dismiss' ? [t.dismissedBy ?? []] : t.waiver === 'Withdrawn' ? [t.withdrawal?.repliedBy ?? []] : []).flat());
  const writers = new Set((await Promise.all([...new Set(credited)].map(async login => (await mayWrite(login) ? [login] : [])))).flat());
  const commits = recap.previousFindings.some(t => t.withdrawal) ? await commitsOf(octokit, owner, repo, pr.number) : undefined;
  const readInPart = partial || !!recap.priorRoundsIncomplete;
  return {
    number: pr.number, headSha: pr.headSha, mergedSha: pr.mergedSha, rounds: recap.priorRounds, ...(commits && { commits }), posted,
    threads: recap.previousFindings, writers, ...(readInPart && { readInPart: true as const }),
  };
}

/** Returns the commits of pull request `number`, or nothing when GitHub may list only some of them or a force push dropped some. */
async function commitsOf(octokit: Octokit, owner: string, repo: string, number: number): Promise<PrCommit[] | undefined> {
  const listed = await octokit.paginate(octokit.rest.pulls.listCommits, { owner, repo, pull_number: number, per_page: 100 });
  const events = await octokit.paginate(octokit.rest.issues.listEventsForTimeline, { owner, repo, issue_number: number, per_page: 100 });
  const forcePushed = events.some(e => 'event' in e && e.event === 'head_ref_force_pushed');
  return listed.length < MAX_PR_COMMITS && !forcePushed ? listed.map(c => ({ sha: c.sha, parents: c.parents.map(p => p.sha) })) : undefined;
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
