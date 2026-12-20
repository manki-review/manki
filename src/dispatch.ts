import * as core from '@actions/core';
import * as github from '@actions/github';

type Octokit = ReturnType<typeof github.getOctokit>;

type DispatchedEvent = 'pull_request' | 'issue_comment' | 'pull_request_review' | 'pull_request_review_comment' | 'pull_request_review_thread';

type ObjectInput = 'comment_id' | 'review_id';

/** The id input each event needs to find its comment or review. */
const OBJECT_INPUTS: Record<DispatchedEvent, ObjectInput | undefined> = {
  pull_request: undefined,
  issue_comment: 'comment_id',
  pull_request_review: 'review_id',
  pull_request_review_comment: 'comment_id',
  pull_request_review_thread: undefined,
};

const NUMBER = /^[1-9][0-9]{0,15}$/;
const SHA = /^[0-9a-f]{40}$/;
const ACTION = /^[a-z_]{1,32}$/;
const DELIVERY_ID = /^[A-Za-z0-9-]{1,64}$/;

interface DispatchInputs {
  event: DispatchedEvent;
  action: string;
  number: number;
  headSha?: string;
  objectId?: string;
  deliveryId?: string;
}

interface Sender {
  login: string;
  type: string;
}

interface FetchedEvent {
  objects: Record<string, unknown>;
  sender: Sender;
  headSha?: string;
  fromFork?: boolean;
}

/** Whether the restored event is a review the token service's catch-up asked for. */
let catchUp = false;

/**
 * The `pull_request` action the token service dispatches for a PR marked ready on a head that already has a review. No
 * GitHub webhook has it. It runs the approval check and never a review.
 */
export const APPROVAL_CHECK_ACTION = 'approval_check';

/** What a dispatched run does next: run the handlers, or stop because the head of an approval check or of a PR from a fork moved on or the comment or review is gone. */
export type DispatchOutcome = 'run' | 'superseded' | 'gone';

/** Whether the run was started by `workflow_dispatch`. The original event name stays in the environment after the payload is rebuilt. */
export function isDispatchedRun(): boolean {
  return process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
}

/** The event, action and PR or issue number a dispatched run is for, read from the inputs alone, so it needs no API call. */
export function dispatchedInputs(): DispatchInputs {
  return readDispatchInputs(github.context.payload.inputs ?? {});
}

/** The PR or issue number a dispatched run is for, read from the inputs alone so the post phase needs no API call. */
export function dispatchedNumber(): number {
  return dispatchedInputs().number;
}

/**
 * Whether the pull request of the event is merged or closed. Manki then still answers a person, and neither reopens
 * nor resolves a thread, nor learns from one. A payload that holds no state for a pull request counts as open.
 */
export function eventPrClosed(): boolean {
  const { pull_request: pr, issue } = github.context.payload;
  return (pr ?? (issue?.pull_request ? issue : undefined))?.state === 'closed';
}

/** Whether the head of `pr` is on a fork, or was before the fork was deleted. */
export function isForkHead(pr: { head: { repo?: { full_name?: string } | null }; base: { repo?: { full_name?: string } | null } }): boolean {
  return pr.head.repo?.full_name !== pr.base.repo?.full_name;
}

/**
 * Whether the token service's catch-up started the run, which it does for a PR head without a finished review. It names
 * the delivery `catch-up-` and the first 12 characters of that head, which no webhook delivery id matches.
 */
export function startedByCatchUp(): boolean {
  return catchUp;
}

/**
 * Replaces the `workflow_dispatch` context with the event the inputs name, read from the API.
 * Only the event kind and the ids come from the inputs, since anyone with write access can dispatch by hand.
 * Throws on an input that does not validate or an object from another PR.
 */
export async function restoreDispatchedEvent(octokit: Octokit): Promise<DispatchOutcome> {
  const inputs = readDispatchInputs(github.context.payload.inputs ?? {});
  core.info(`Dispatched ${inputs.event}.${inputs.action} for #${inputs.number} by ${github.context.actor}${inputs.deliveryId ? `, delivery ${inputs.deliveryId}` : ''}`);

  let event: FetchedEvent;
  try {
    event = await fetchEvent(octokit, inputs);
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
    core.info(`The dispatched ${inputs.event} on #${inputs.number} no longer exists, nothing to do`);
    return 'gone';
  }

  // A catch-up asked for its head alone, so a run that finds a newer head reviews it as that head's push.
  catchUp = inputs.event === 'pull_request' && !!inputs.headSha && inputs.headSha === event.headSha
    && inputs.deliveryId === `catch-up-${inputs.headSha.slice(0, 12)}`;
  github.context.eventName = inputs.event;
  github.context.payload = { ...event.objects, action: inputs.action, sender: event.sender, repository: github.context.payload.repository };
  github.context.actor = event.sender.login;

  if (inputs.event === 'pull_request' && inputs.action !== 'closed' && event.headSha !== inputs.headSha) {
    const moved = `Dispatched for ${inputs.headSha?.slice(0, 7)}, but the PR head is ${event.headSha?.slice(0, 7)}.`;
    // The approval check decides only on the head it was queued for. A review reviews the head it finds.
    if (inputs.action === APPROVAL_CHECK_ACTION) {
      core.info(`${moved} A newer run checks it.`);
      return 'superseded';
    }
    // Anyone may have pushed the newer commit to a fork. The service decides on that push whether it is reviewed.
    if (event.fromFork) {
      core.info(`${moved} The PR is from a fork, so only the newer push can start its review.`);
      return 'superseded';
    }
    core.info(`${moved} Reviewing the PR head instead.`);
  }
  return 'run';
}

/** Validates the dispatch inputs. Never echoes a value, so a crafted input cannot inject a workflow command into the log. */
function readDispatchInputs(raw: Record<string, unknown>): DispatchInputs {
  const input = (name: string): string | undefined => {
    const value = raw[name];
    if (value === undefined || value === '') return undefined;
    if (typeof value !== 'string') throw new Error(`Dispatch input \`${name}\` must be a string`);
    return value;
  };
  const matching = (name: string, pattern: RegExp, expected: string): string | undefined => {
    const value = input(name);
    if (value !== undefined && !pattern.test(value)) throw new Error(`Dispatch input \`${name}\` must be ${expected}`);
    return value;
  };

  const event = input('event');
  if (!event || !Object.hasOwn(OBJECT_INPUTS, event)) {
    throw new Error(`Dispatch input \`event\` must be one of ${Object.keys(OBJECT_INPUTS).join(', ')}`);
  }
  const action = matching('action', ACTION, 'a webhook action such as `synchronize`');
  if (!action) throw new Error('Dispatch input `action` is required');
  const number = matching('pr', NUMBER, 'a PR or issue number');
  if (!number) throw new Error('Dispatch input `pr` is required');
  const headSha = matching('head_sha', SHA, 'a full 40 character commit SHA');
  if (event === 'pull_request' && !headSha) throw new Error('Dispatch input `head_sha` is required for `pull_request`');

  const objectInput = OBJECT_INPUTS[event as DispatchedEvent];
  let objectId: string | undefined;
  for (const name of ['comment_id', 'review_id'] as const) {
    const value = matching(name, NUMBER, 'a numeric id');
    if (name === objectInput) {
      if (!value) throw new Error(`Dispatch input \`${name}\` is required for \`${event}\``);
      objectId = value;
    } else if (value) {
      throw new Error(`Dispatch input \`${name}\` does not apply to \`${event}\``);
    }
  }

  return {
    event: event as DispatchedEvent,
    action,
    number: Number(number),
    headSha,
    objectId,
    deliveryId: matching('delivery_id', DELIVERY_ID, 'a webhook delivery GUID'),
  };
}

/** Reads the objects the original webhook payload carried, and who caused the event. */
async function fetchEvent(octokit: Octokit, inputs: DispatchInputs): Promise<FetchedEvent> {
  const { owner, repo } = github.context.repo;
  const { number } = inputs;
  const objectId = Number(inputs.objectId);
  const issuePath = `/repos/${owner}/${repo}/issues/${number}`;
  const pullPath = `/repos/${owner}/${repo}/pulls/${number}`;

  switch (inputs.event) {
    case 'pull_request': {
      const pull_request = await fetchPullRequest(octokit, owner, repo, number);
      // The API does not say who pushed, and a commit author is forgeable. The service drops bot pushes, so a push counts as the PR author's.
      const sender = userOf(inputs.action === 'closed' ? pull_request.merged_by ?? pull_request.user : pull_request.user);
      return { objects: { pull_request }, sender, headSha: pull_request.head.sha, fromFork: isForkHead(pull_request) };
    }
    case 'issue_comment': {
      const { data: comment } = await octokit.rest.issues.getComment({ owner, repo, comment_id: objectId });
      assertPartOf(comment.issue_url, issuePath, `Comment ${objectId}`, number);
      const { data: issue } = await octokit.rest.issues.get({ owner, repo, issue_number: number });
      const sender = inputs.action === 'edited' ? await editSender(octokit, comment.node_id) : undefined;
      return { objects: { comment, issue }, sender: sender ?? userOf(comment.user) };
    }
    case 'pull_request_review': {
      const pull_request = await fetchPullRequest(octokit, owner, repo, number);
      const { data: review } = await octokit.rest.pulls.getReview({ owner, repo, pull_number: number, review_id: objectId });
      assertPartOf(review.pull_request_url, pullPath, `Review ${objectId}`, number);
      // A tick of a box in Manki's review is an edit by someone else, so the editor is the sender.
      const sender = inputs.action === 'edited' ? await editSender(octokit, review.node_id) : undefined;
      return { objects: { review, pull_request }, sender: sender ?? userOf(review.user) };
    }
    case 'pull_request_review_comment': {
      const { data: comment } = await octokit.rest.pulls.getReviewComment({ owner, repo, comment_id: objectId });
      assertPartOf(comment.pull_request_url, pullPath, `Review comment ${objectId}`, number);
      const pull_request = await fetchPullRequest(octokit, owner, repo, number);
      // A tick of a box in Manki's comment is an edit by someone else, so the editor is the sender.
      const sender = inputs.action === 'edited' ? await editSender(octokit, comment.node_id) : undefined;
      return { objects: { comment, pull_request }, sender: sender ?? userOf(comment.user) };
    }
    case 'pull_request_review_thread': {
      // The thread itself is not needed: the auto-approve check reads every thread of the PR.
      // The service drops threads a bot resolved, so the event counts as the PR author's.
      const pull_request = await fetchPullRequest(octokit, owner, repo, number);
      return { objects: { pull_request }, sender: userOf(pull_request.user) };
    }
  }
}

async function fetchPullRequest(octokit: Octokit, owner: string, repo: string, number: number) {
  const { data } = await octokit.rest.pulls.get({ owner, repo, pull_number: number });
  if (data.base.repo.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
    throw new Error(`PR #${number} does not belong to ${owner}/${repo}`);
  }
  return data;
}

function assertPartOf(url: string | undefined, path: string, what: string, number: number): void {
  if (!url || !new URL(url).pathname.toLowerCase().endsWith(path.toLowerCase())) {
    throw new Error(`${what} does not belong to #${number}`);
  }
}

interface GraphqlEditor {
  login: string;
  __typename: string;
}

/**
 * Returns who made the newest edit by a person, such as a tick in Manki's settings block. Manki rewrites the comment right
 * after a tick, so the last editor is often Manki. With no edit by a person it returns the last editor, so a bot stays a bot.
 */
async function editSender(octokit: Octokit, nodeId: string): Promise<Sender | undefined> {
  const { node } = await octokit.graphql<{
    node: { editor: GraphqlEditor | null; userContentEdits: { nodes: ({ editor: GraphqlEditor | null } | null)[] | null } | null } | null;
  }>(
    'query($id: ID!) { node(id: $id) { ... on Comment { editor { login __typename } userContentEdits(first: 100) { nodes { editor { login __typename } } } } } }',
    { id: nodeId },
  );
  const person = node?.userContentEdits?.nodes?.find(edit => edit?.editor && edit.editor.__typename !== 'Bot')?.editor;
  const editor = person ?? node?.editor;
  if (!editor) return undefined;
  // GraphQL names a bot `<slug>`, while webhook payloads and REST use `<slug>[bot]`.
  return editor.__typename === 'Bot' ? { login: `${editor.login}[bot]`, type: 'Bot' } : { login: editor.login, type: 'User' };
}

function userOf(user: { login: string; type: string } | null | undefined): Sender {
  return user ? { login: user.login, type: user.type } : { login: 'unknown', type: 'User' };
}
