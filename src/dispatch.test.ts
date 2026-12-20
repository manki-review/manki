import * as core from '@actions/core';
import * as github from '@actions/github';

import { eventPrClosed, restoreDispatchedEvent, startedByCatchUp } from './dispatch';

jest.mock('@actions/core', () => ({
  ...jest.requireActual('@actions/core'),
  info: jest.fn(),
}));

jest.mock('@actions/github', () => ({
  context: { eventName: 'workflow_dispatch', payload: {}, repo: { owner: 'acme', repo: 'widgets' }, actor: 'manki-review[bot]' },
}));

const HEAD = 'a1'.repeat(20);
const API = 'https://api.github.com/repos/acme/widgets';
const ALICE = { login: 'alice', type: 'User' };
const BOB = { login: 'bob', type: 'User' };
const PR = { number: 7, head: { sha: HEAD, repo: { full_name: 'acme/widgets' } }, base: { ref: 'main', repo: { full_name: 'acme/widgets' } }, user: ALICE, merged: true, merged_by: BOB };
const ISSUE = { number: 7, pull_request: { url: `${API}/pulls/7` }, user: ALICE };
const ISSUE_COMMENT = { id: 11, node_id: 'IC_11', body: '@manki explain', user: BOB, author_association: 'MEMBER', issue_url: `${API}/issues/7` };
const REVIEW = { id: 12, commit_id: HEAD, user: BOB, pull_request_url: `${API}/pulls/7` };
const REVIEW_COMMENT = { id: 13, body: 'Agreed', user: BOB, in_reply_to_id: 10, pull_request_url: `${API}/pulls/7` };
const REPOSITORY = { name: 'widgets', owner: { login: 'acme' } };
const MANKI_EDIT = { editor: { login: 'manki-review', __typename: 'Bot' } };
const CAROL_EDIT = { editor: { login: 'carol', __typename: 'User' } };

/** A GraphQL edit history, newest edit first. */
function editHistory(...edits: (typeof MANKI_EDIT)[]) {
  return { node: { editor: edits[0].editor, userContentEdits: { nodes: edits } } };
}

function mockOctokit() {
  return {
    rest: {
      pulls: {
        get: jest.fn().mockResolvedValue({ data: PR }),
        getReview: jest.fn().mockResolvedValue({ data: REVIEW }),
        getReviewComment: jest.fn().mockResolvedValue({ data: REVIEW_COMMENT }),
      },
      issues: {
        get: jest.fn().mockResolvedValue({ data: ISSUE }),
        getComment: jest.fn().mockResolvedValue({ data: ISSUE_COMMENT }),
      },
    },
    // Manki rewrites its comment right after a tick, so the person is not the last editor.
    graphql: jest.fn().mockResolvedValue(editHistory(MANKI_EDIT, CAROL_EDIT, MANKI_EDIT)),
  };
}

let octokit: ReturnType<typeof mockOctokit>;

function dispatch(inputs: Record<string, string>): ReturnType<typeof restoreDispatchedEvent> {
  Object.assign(github.context, { eventName: 'workflow_dispatch', actor: 'manki-review[bot]', payload: { inputs, repository: REPOSITORY, sender: { login: 'manki-review[bot]', type: 'Bot' } } });
  return restoreDispatchedEvent(octokit as unknown as Parameters<typeof restoreDispatchedEvent>[0]);
}

beforeEach(() => {
  jest.clearAllMocks();
  octokit = mockOctokit();
});

describe('restoreDispatchedEvent', () => {
  it.each([
    ['a push, as the PR author', { event: 'pull_request', action: 'synchronize', pr: '7', head_sha: HEAD },
      { pull_request: PR }, ALICE],
    ['a merge, as the merger', { event: 'pull_request', action: 'closed', pr: '7', head_sha: HEAD },
      { pull_request: PR }, BOB],
    ['a new PR comment, as its author', { event: 'issue_comment', action: 'created', pr: '7', comment_id: '11', delivery_id: 'f1e2d3c4-0000-4000-8000-000000000001' },
      { comment: ISSUE_COMMENT, issue: ISSUE }, BOB],
    ['an edited comment, as the person who edited it', { event: 'issue_comment', action: 'edited', pr: '7', comment_id: '11' },
      { comment: ISSUE_COMMENT, issue: ISSUE }, { login: 'carol', type: 'User' }],
    ['a review, as its author', { event: 'pull_request_review', action: 'submitted', pr: '7', review_id: '12', head_sha: HEAD },
      { review: REVIEW, pull_request: PR }, BOB],
    // A tick of a box in Manki's review is an edit by someone else, so the editor is the sender.
    ['an edited review, as the person who edited it', { event: 'pull_request_review', action: 'edited', pr: '7', review_id: '12', head_sha: HEAD },
      { review: REVIEW, pull_request: PR }, { login: 'carol', type: 'User' }],
    ['a thread reply, as its author', { event: 'pull_request_review_comment', action: 'created', pr: '7', comment_id: '13' },
      { comment: REVIEW_COMMENT, pull_request: PR }, BOB],
    // A tick of a box in Manki's review comment is an edit by someone else, so the editor is the sender.
    ['an edited review comment, as the person who edited it', { event: 'pull_request_review_comment', action: 'edited', pr: '7', comment_id: '13' },
      { comment: REVIEW_COMMENT, pull_request: PR }, { login: 'carol', type: 'User' }],
    ['a resolved thread, as the PR author', { event: 'pull_request_review_thread', action: 'resolved', pr: '7', delivery_id: 'f1e2d3c4-0000-4000-8000-000000000002' },
      { pull_request: PR }, ALICE],
  ])('rebuilds %s', async (_label, inputs, objects, sender) => {
    expect(await dispatch(inputs)).toBe('run');

    expect(github.context.eventName).toBe(inputs.event);
    expect(github.context.payload).toEqual({ ...objects, action: inputs.action, sender, repository: REPOSITORY });
    expect(github.context.actor).toBe(sender.login);
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('by manki-review[bot]'));
  });

  it.each([
    ['the person, when Manki edited after them', editHistory(MANKI_EDIT, CAROL_EDIT, MANKI_EDIT), { login: 'carol', type: 'User' }],
    ['the person, when only they edited', editHistory(CAROL_EDIT), { login: 'carol', type: 'User' }],
    ['Manki, named the way a webhook names a bot, when only Manki edited', editHistory(MANKI_EDIT, MANKI_EDIT), { login: 'manki-review[bot]', type: 'Bot' }],
  ])('names as the sender of an edit %s', async (_label, history, sender) => {
    octokit.graphql.mockResolvedValue(history);

    await dispatch({ event: 'issue_comment', action: 'edited', pr: '7', comment_id: '11' });

    expect(github.context.payload.sender).toEqual(sender);
    expect(octokit.graphql).toHaveBeenCalledWith(expect.any(String), { id: 'IC_11' });
  });

  it('reviews the head a push run finds when it moved on, and stops only an approval check or a PR from a fork', async () => {
    const pushed = { event: 'pull_request', pr: '7', head_sha: 'b2'.repeat(20) };

    expect(await dispatch({ ...pushed, action: 'synchronize' })).toBe('run');
    expect(github.context.payload.pull_request).toEqual(PR);
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Reviewing the PR head instead'));
    expect(await dispatch({ ...pushed, action: 'ready_for_review' })).toBe('run');
    // The approval check of a PR marked ready runs only on the head it was queued for.
    expect(await dispatch({ ...pushed, action: 'approval_check' })).toBe('superseded');
    expect(await dispatch({ ...pushed, action: 'closed' })).toBe('run');

    // Anyone may have pushed the newer commit to a fork, also to one deleted since.
    for (const repo of [{ full_name: 'mallory/widgets' }, null]) {
      octokit.rest.pulls.get.mockResolvedValue({ data: { ...PR, head: { ...PR.head, repo } } });
      for (const action of ['opened', 'synchronize', 'ready_for_review']) expect(await dispatch({ ...pushed, action })).toBe('superseded');
      expect(await dispatch({ ...pushed, action: 'closed' })).toBe('run');
      expect(await dispatch({ ...pushed, action: 'synchronize', head_sha: HEAD })).toBe('run');
    }
  });

  it('tells a review of the token service\'s catch-up by its delivery id, which names the head', async () => {
    const push = { event: 'pull_request', action: 'synchronize', pr: '7', head_sha: HEAD };
    await dispatch({ ...push, delivery_id: `catch-up-${HEAD.slice(0, 12)}` });
    expect(startedByCatchUp()).toBe(true);

    for (const delivery_id of ['f1e2d3c4-0000-4000-8000-000000000001', `catch-up-${'b2'.repeat(6)}`, `catch-up-${HEAD}`, '']) {
      await dispatch({ ...push, delivery_id });
      expect(startedByCatchUp()).toBe(false);
    }
    // A catch-up whose head moved before the run started reviews the new head, which no catch-up asked for.
    const moved = 'b2'.repeat(20);
    await dispatch({ ...push, head_sha: moved, delivery_id: `catch-up-${moved.slice(0, 12)}` });
    expect(startedByCatchUp()).toBe(false);
    // The catch-up asks only for a review of a push, so the id on any other event names none.
    await dispatch({ ...push, delivery_id: `catch-up-${HEAD.slice(0, 12)}` });
    await dispatch({ event: 'issue_comment', action: 'created', pr: '7', comment_id: '11', delivery_id: `catch-up-${HEAD.slice(0, 12)}` });
    expect(startedByCatchUp()).toBe(false);
  });

  it('stops when the comment or review is gone', async () => {
    octokit.rest.issues.getComment.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));

    expect(await dispatch({ event: 'issue_comment', action: 'created', pr: '7', comment_id: '11' })).toBe('gone');
    expect(github.context.eventName).toBe('workflow_dispatch');
  });

  it('rethrows an API failure other than a missing object', async () => {
    octokit.rest.pulls.get.mockRejectedValue(Object.assign(new Error('Server Error'), { status: 502 }));

    await expect(dispatch({ event: 'pull_request', action: 'opened', pr: '7', head_sha: HEAD })).rejects.toThrow('Server Error');
  });

  it.each([
    ['a comment on another PR', () => octokit.rest.issues.getComment.mockResolvedValue({ data: { ...ISSUE_COMMENT, issue_url: `${API}/issues/8` } }),
      { event: 'issue_comment', action: 'created', pr: '7', comment_id: '11' }, 'Comment 11 does not belong to #7'],
    ['a reply in another repo', () => octokit.rest.pulls.getReviewComment.mockResolvedValue({ data: { ...REVIEW_COMMENT, pull_request_url: 'https://api.github.com/repos/evil/widgets/pulls/7' } }),
      { event: 'pull_request_review_comment', action: 'created', pr: '7', comment_id: '13' }, 'Review comment 13 does not belong to #7'],
    ['a review of another PR', () => octokit.rest.pulls.getReview.mockResolvedValue({ data: { ...REVIEW, pull_request_url: `${API}/pulls/70` } }),
      { event: 'pull_request_review', action: 'submitted', pr: '7', review_id: '12' }, 'Review 12 does not belong to #7'],
    ['a PR based in another repo', () => octokit.rest.pulls.get.mockResolvedValue({ data: { ...PR, base: { ref: 'main', repo: { full_name: 'evil/widgets' } } } }),
      { event: 'pull_request', action: 'opened', pr: '7', head_sha: HEAD }, 'PR #7 does not belong to acme/widgets'],
  ])('refuses %s', async (_label, arrange, inputs, message) => {
    arrange();

    await expect(dispatch(inputs)).rejects.toThrow(message);
    expect(github.context.eventName).toBe('workflow_dispatch');
  });

  it.each([
    ['an unknown event', { event: 'push', action: 'created', pr: '7' }, '`event` must be one of'],
    ['a missing action', { event: 'pull_request', pr: '7', head_sha: HEAD }, '`action` is required'],
    ['a workflow command as the action', { event: 'pull_request', action: '::stop-commands::x', pr: '7', head_sha: HEAD }, '`action` must be'],
    ['a PR number that is not a number', { event: 'pull_request', action: 'opened', pr: '7; rm', head_sha: HEAD }, '`pr` must be'],
    ['PR zero', { event: 'pull_request', action: 'opened', pr: '0', head_sha: HEAD }, '`pr` must be'],
    ['a short head SHA', { event: 'pull_request', action: 'opened', pr: '7', head_sha: 'a1b2c3d' }, '`head_sha` must be'],
    ['a push without a head SHA', { event: 'pull_request', action: 'opened', pr: '7' }, '`head_sha` is required'],
    ['a comment event without a comment id', { event: 'issue_comment', action: 'created', pr: '7' }, '`comment_id` is required'],
    ['a review id on a comment event', { event: 'issue_comment', action: 'created', pr: '7', comment_id: '11', review_id: '12' }, '`review_id` does not apply'],
    ['a comment id on a push', { event: 'pull_request', action: 'opened', pr: '7', head_sha: HEAD, comment_id: '11' }, '`comment_id` does not apply'],
    ['a comment id on a thread event', { event: 'pull_request_review_thread', action: 'resolved', pr: '7', comment_id: '13' }, '`comment_id` does not apply'],
    ['a delivery id with spaces', { event: 'pull_request', action: 'opened', pr: '7', head_sha: HEAD, delivery_id: 'a b' }, '`delivery_id` must be'],
  ])('fails on %s without echoing the value', async (_label, inputs, message) => {
    const failure = dispatch(inputs);

    await expect(failure).rejects.toThrow(message);
    await expect(failure).rejects.not.toThrow(/stop-commands|rm|a1b2c3d|a b/);
    expect(octokit.rest.pulls.get).not.toHaveBeenCalled();
  });
});

describe('eventPrClosed', () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    ['a merged PR', { pull_request: { ...PR, state: 'closed' } }, true],
    ['a closed PR that was not merged', { pull_request: { ...PR, state: 'closed', merged: false } }, true],
    ['an open PR', { pull_request: { ...PR, state: 'open', merged: false } }, false],
    ['a comment on a merged or closed PR', { comment: ISSUE_COMMENT, issue: { ...ISSUE, state: 'closed' } }, true],
    ['a comment on an open PR', { comment: ISSUE_COMMENT, issue: { ...ISSUE, state: 'open' } }, false],
    // A closed issue is no pull request, so its commands run as before.
    ['a comment on a closed issue', { comment: ISSUE_COMMENT, issue: { number: 7, state: 'closed', user: ALICE } }, false],
    // A payload without the state changes nothing.
    ['a PR whose state the payload does not hold', { pull_request: PR }, false],
    ['a payload without a PR', {}, false],
  ])('tells %s', (_label, payload, closed) => {
    github.context.payload = payload;

    expect(eventPrClosed()).toBe(closed);
  });
});
