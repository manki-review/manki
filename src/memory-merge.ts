import * as core from '@actions/core';
import * as github from '@actions/github';

import type { MergedPullRequest, MergedRead, PostedOutcome } from './fix-rate';
import { fetchFileLines } from './github';
import type { EntryKind } from './memory';
import { saveMemory } from './memory-entries';
import type { MemoryRefusal, MemoryWriteContext, NewMemory } from './memory-entries';
import { anchorOf, decisionOf, factSources, locate } from './memory-rules';
import type { Anchor, Decision, Fact, PrCommit } from './memory-rules';
import type { UsageSummary } from './providers';
import type { PreviousFinding } from './recap';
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
  /** The facts that cite one place. */
  facts: Fact[];
  /** The facts left out because they cite several places. */
  multiPlace: number;
  gone: boolean;
}

/**
 * Returns what the merge of `pr` writes to memory. Each entry's lines are read at the commit they cite and must still
 * be there at the merge commit. Its anchor then points at their place there. A fact that cites several places is left
 * out, since an entry goes inactive only when its own lines change and the store cannot tie entries together.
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
  let multiPlace = 0;
  for (const { sentence, places: [place, ...more], commits, source, by } of factSources(pr.posted, threads, pr.writers, pr.rounds, pr.commits, pr.headSha)) {
    if (more.length > 0) {
      multiPlace++;
      continue;
    }
    const anchor = place && await anchorAt(commits, place.file, place.start, place.end);
    if (anchor) facts.push({ sentence, anchors: [anchor], ...(source && { source }), ...(by && { by }) });
  }
  return { decisions, facts, multiPlace, gone };
}

/**
 * Returns the records of the merged `pr` from what `postedOutcomes` read: the people with write access, as `mayWrite`
 * says, among those a dismiss, in a thread or of a finding listed in a review body, or a withdrawal credits, and the PR's commits when a withdrawal needs them.
 */
export async function mergedRecords(
  octokit: Octokit, owner: string, repo: string, pr: MergedPullRequest,
  { recap, posted, partial }: MergedRead, mayWrite: (login: string) => Promise<boolean>,
): Promise<MergedRecords> {
  const credited = [
    ...recap.previousFindings.flatMap(t => (t.waiver === 'dismiss' ? [t.dismissedBy ?? []] : t.waiver === 'Withdrawn' ? [t.withdrawal?.repliedBy ?? []] : []).flat()),
    ...posted.flatMap(p => p.dismissedBy ?? []),
  ];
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
 * one too large, throws. A failed read is not kept, so the next call for that file asks GitHub again.
 */
export function githubLines(octokit: Octokit, owner: string, repo: string): ReadLines {
  const read = new Map<string, Promise<string[] | undefined>>();
  const commits = new Map<string, Promise<boolean>>();
  const hasCommit = (ref: string) => {
    const known = commits.get(ref) ?? octokit.rest.git.getCommit({ owner, repo, commit_sha: ref }).then(() => true, (error: { status?: number }) => {
      if (error.status === 404) return false;
      commits.delete(ref);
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
    }).catch((error: unknown) => {
      read.delete(key);
      throw error;
    });
    read.set(key, lines);
    return lines;
  };
}

/** What saving the memory of a merge did, which its fix-rate line lists. */
export interface MemoryWrites {
  /** Model calls for duplicate checks and entry writes on this merge. */
  usage?: Pick<UsageSummary, 'calls' | 'failedCalls' | 'estimatedCostUsd' | 'unpricedCalls'>;
  written: Array<{ id: number; kind: EntryKind }>;
  merged: Array<{ id: number; kind: EntryKind }>;
  /** `failed` when the store, GitHub or the cited files failed, which a warning names. `multi_place` for a fact citing several places. */
  refused: Array<{ kind: EntryKind; reason: MemoryRefusal | 'failed' | 'multi_place' }>;
  /** Why nothing was saved, such as the code of the merge that could not be read. */
  skipped?: string;
}

/**
 * Saves the memory the merge of `pr` writes, as `mergedMemory` decides it, each entry through `saveMemory` at the merge
 * commit. A decision is credited to who made it. A fact from a withdrawal is credited to the writer whose reply Manki
 * withdrew on, and any other fact to `mergedBy`, who merged the PR. A failed entry is logged and listed as `failed`, and
 * the others are still saved. A merge whose records were read only in part saves nothing.
 */
export async function saveMergedMemory(
  pr: MergedRecords, { readLines, mergedBy, prUrl, ...ctx }: Omit<MemoryWriteContext, 'readFile'> & { readLines: ReadLines; mergedBy?: string; prUrl: string },
): Promise<MemoryWrites> {
  // An outcome that could not be read may be the one that rules an entry out.
  if (pr.readInPart) {
    core.warning(`The records of #${pr.number} were read only in part, so no memory is saved`);
    return { written: [], merged: [], refused: [], skipped: 'the records of the merge were read only in part' };
  }
  let memory: MergedMemory;
  try {
    memory = await mergedMemory(pr, readLines);
  } catch (error) {
    core.warning(`Failed to read the code of #${pr.number} for its memory, so none is saved: ${error}`);
    return { written: [], merged: [], refused: [], skipped: 'the code of the merge could not be read' };
  }
  const writes: MemoryWrites = { written: [], merged: [], refused: Array.from({ length: memory.multiPlace }, () => ({ kind: 'fact' as const, reason: 'multi_place' as const })) };
  const readFile = async (path: string) => (await readLines(pr.mergedSha, path))?.join('\n') ?? null;
  const lines = (anchor: Anchor) => ({ from: 'lines' as const, file: anchor.file, start_line: anchor.line, end_line: anchor.line + anchor.length - 1 });
  const threads = new Map(pr.threads.flatMap(t => (t.threadId ? [[t.threadId, t] as const] : [])));

  const memories: NewMemory[] = [
    ...memory.decisions.map(({ decision, entry }): NewMemory => {
      const thread = entry.threadId ? threads.get(entry.threadId) : undefined;
      return {
        kind: 'decision', words: decision.reason === 'withdrawn' ? thread?.withdrawal?.reply ?? '' : '', origin: lines(decision.anchor),
        source: { url: decision.source ?? prUrl, by: decision.by },
        finding: {
          // `decisionOf` takes only a warning or a note.
          severity: entry.severity as 'warning' | 'note', title: decision.title, description: decision.description ?? '',
          tags: entry.tags, reviewers: entry.reviewers ?? [], toolSource: entry.toolSource, category: entry.category,
        },
      };
    }),
    ...memory.facts.map((fact): NewMemory => ({
      kind: 'fact', words: '', statement: fact.sentence, origin: lines(fact.anchors[0]), source: { url: fact.source ?? prUrl, by: fact.by ?? mergedBy ?? '' },
    })),
  ];
  // One at a time, so each entry is checked against the ones saved before it.
  for (const item of memories) {
    if (!item.source.by) {
      writes.refused.push({ kind: item.kind, reason: 'no_write_access' });
      continue;
    }
    try {
      const saved = await saveMemory(item, { ...ctx, readFile });
      if (saved.outcome === 'refused') writes.refused.push({ kind: item.kind, reason: saved.reason });
      else writes[saved.outcome].push({ id: saved.entry.id, kind: item.kind });
    } catch (error) {
      core.warning(`Failed to save a memory ${item.kind} from ${item.source.url}: ${error}`);
      writes.refused.push({ kind: item.kind, reason: 'failed' });
    }
  }
  return writes;
}
