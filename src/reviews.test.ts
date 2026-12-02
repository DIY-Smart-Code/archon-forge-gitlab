import { describe, expect, test } from 'bun:test';
import {
  contentDigest,
  forgeResponseSchema,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
} from '@archon/forge/operations';
import { GitLabError } from './api';
import type { WriteContext } from './lifecycle';
import {
  handleGitLabPrReviews,
  handleGitLabPrThreads,
  replyOnThread,
  resolveThread,
  submitReview,
} from './reviews';
import { fakeGitLab, noSleep, repo, type Reply, type Route } from './test-support';

const NOW = '2026-01-02T03:04:05.678Z';
const LATER = '2026-01-03T03:04:05.000Z';
const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'd'.repeat(40);
const BASE = 'b'.repeat(40);
const START = 'c'.repeat(40);
const alice = { id: 7, username: 'alice', name: 'Alice' };
const bob = { id: 8, username: 'bob', name: 'Bob' };

const MR_URL = 'https://gitlab.com/group/app/-/merge_requests/7';
const MR = '/projects/group/app/merge_requests/7';
const ref = { repo, number: 7 };

function mergeRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: 1001,
    iid: 7,
    project_id: 1,
    title: 'Add a thing',
    description: 'body',
    state: 'opened',
    draft: false,
    source_branch: 'feat',
    target_branch: 'main',
    source_project_id: 1,
    target_project_id: 1,
    sha: HEAD,
    diff_refs: { base_sha: BASE, head_sha: HEAD, start_sha: START },
    web_url: MR_URL,
    author: alice,
    labels: [],
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function note(id: number, body: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    body,
    type: null,
    author: alice,
    created_at: NOW,
    updated_at: NOW,
    system: false,
    noteable_id: 1001,
    noteable_type: 'MergeRequest',
    project_id: 1,
    noteable_iid: null,
    ...extra,
  };
}

function diffNote(
  id: number,
  body: string,
  options: { line?: number; path?: string; head?: string; resolved?: boolean; author?: unknown; createdAt?: string } = {}
) {
  const { line = 2, path = 'src/a.ts', head = HEAD, resolved = false, author = alice, createdAt = NOW } = options;
  return note(id, body, {
    type: 'DiffNote',
    author,
    created_at: createdAt,
    commit_id: head,
    position: {
      base_sha: BASE,
      start_sha: START,
      head_sha: head,
      old_path: path,
      new_path: path,
      position_type: 'text',
      old_line: null,
      new_line: line,
    },
    resolvable: true,
    resolved,
  });
}

function thread(id: string, notes: unknown[]) {
  return { id, individual_note: false, notes };
}

function plain(id: string, ...notes: unknown[]) {
  return { id, individual_note: true, notes };
}

function context(routes: readonly Route[]) {
  const gitlab = fakeGitLab(routes);
  const phases: string[] = [];
  const ctx: WriteContext = {
    fetch: gitlab.fetch,
    token: 'secret-token',
    sleep: noSleep,
    submit: phase => {
      phases.push(phase);
    },
  };
  return { gitlab, phases, ctx };
}

function valueOf(response: ForgeResponse): Record<string, unknown> {
  expect(response.ok).toBe(true);
  if (!response.ok) throw new Error('expected a success');
  return response.result.value as unknown as Record<string, unknown>;
}

function failureOf(response: ForgeResponse) {
  expect(response.ok).toBe(false);
  if (response.ok) throw new Error('expected a failure');
  return { error: response.error, mutation: response.mutation };
}

async function thrown(promise: Promise<unknown>): Promise<GitLabError> {
  const cause = await promise.then(
    () => undefined,
    (error: unknown) => error
  );
  expect(cause).toBeInstanceOf(GitLabError);
  return cause as GitLabError;
}

// -------------------------------------------------------------------------------------------
// pr.reviews
// -------------------------------------------------------------------------------------------

describe('pr.reviews', () => {
  const request = { operationId: 'op-1', op: 'pr.reviews', ref } satisfies ForgeRequest;

  test('assembles approvals, reviewer verdicts, archon reviews and root diff comments', async () => {
    const summary = `<!-- archon-review-key: run-1 -->\n<!-- archon-review-commit: ${HEAD} -->\nLooks risky`;
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/discussions`,
        {
          body: [
            plain('s1', note(10, summary, { created_at: LATER })),
            plain('c1', note(11, 'just a conversation comment')),
            plain('c2', note(12, 'approved this merge request', { system: true })),
            thread('t1', [
              diffNote(20, '<!-- archon-review-key: run-1 -->\nnull check missing', { line: 5 }),
              diffNote(21, 'a reply that is not a review comment', { author: bob }),
            ]),
            thread('t2', [note(30, 'system note first', { system: true }), diffNote(31, 'human comment', { author: bob, head: OLD_HEAD })]),
          ],
        },
      ],
      [
        `GET ${MR}/approvals`,
        { body: { approved_by: [{ user: bob, approved_at: '2026-01-02T10:00:00.000Z' }, { user: { id: 9, username: 'carol' } }] } },
      ],
      [
        `GET ${MR}/reviewers`,
        {
          body: [
            { user: { id: 11, username: 'dave' }, state: 'requested_changes', created_at: NOW },
            { user: { id: 12, username: 'erin' }, state: 'reviewed', created_at: NOW },
            { user: { id: 13, username: 'frank' }, state: 'unreviewed', created_at: NOW },
            { user: { id: 14, username: 'gina' }, state: 'review_started', created_at: NOW },
            { user: { id: 8, username: 'bob' }, state: 'approved', created_at: NOW },
            { user: { id: 15, username: 'hank' }, state: 'unapproved', created_at: NOW },
          ],
        },
      ],
    ]);
    const response = forgeResponseSchema.parse(await handleGitLabPrReviews(request, ctx.fetch, ctx.token));
    const { items } = valueOf(response) as { items: Record<string, unknown>[] };

    expect(items.map(item => `${String(item.kind)}:${String(item.id)}`)).toEqual([
      'review:10',
      'review:approval:8',
      'review:approval:9',
      'review:reviewer:11',
      'review:reviewer:12',
      'review_comment:20',
      'review_comment:31',
    ]);
    expect(items[0]).toEqual({
      kind: 'review',
      id: '10',
      author: { host: 'gitlab.com', id: '7', login: 'alice', type: null },
      commit: HEAD,
      state: null,
      createdAt: '2026-01-03T03:04:05.000Z',
      url: `${MR_URL}#note_10`,
      body: summary,
      submitKey: 'run-1',
    });
    expect(items[1]).toEqual({
      kind: 'review',
      id: 'approval:8',
      author: { host: 'gitlab.com', id: '8', login: 'bob', type: null },
      commit: null,
      state: 'approved',
      createdAt: '2026-01-02T10:00:00.000Z',
      url: MR_URL,
      body: '',
    });
    expect(items[2]?.createdAt).toBeNull();
    expect(items[3]).toMatchObject({ state: 'requested_changes', createdAt: null, commit: null });
    expect(items[4]).toMatchObject({ state: 'reviewed' });
    expect(items[5]).toMatchObject({
      kind: 'review_comment',
      commit: HEAD,
      state: null,
      url: `${MR_URL}#note_20`,
      submitKey: 'run-1',
    });
    expect('submitKey' in (items[6] ?? {})).toBe(false);
    expect(items[6]).toMatchObject({ commit: OLD_HEAD, author: { login: 'bob' } });
  });

  test('a merge request with no reviews is an empty list', async () => {
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, { body: [] }],
      [`GET ${MR}/approvals`, { body: { approved_by: [] } }],
      [`GET ${MR}/reviewers`, { body: [] }],
    ]);
    const response = forgeResponseSchema.parse(await handleGitLabPrReviews(request, ctx.fetch, ctx.token));
    expect(valueOf(response).items).toEqual([]);
  });

  test('reads every page of discussions', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/discussions`,
        [
          { body: [thread('t1', [diffNote(1, 'one')])], headers: { 'x-next-page': '2' } },
          { body: [thread('t2', [diffNote(2, 'two')])], headers: { 'x-next-page': '' } },
        ],
      ],
      [`GET ${MR}/approvals`, { body: { approved_by: [] } }],
      [`GET ${MR}/reviewers`, { body: [] }],
    ]);
    const response = await handleGitLabPrReviews(request, ctx.fetch, ctx.token);
    const { items } = valueOf(response) as { items: { id: string }[] };

    expect(items.map(item => item.id)).toEqual(['1', '2']);
    expect(gitlab.calls.filter(call => call.path === `${MR}/discussions`)).toHaveLength(2);
  });

  test('a merge request that does not exist fails the read', async () => {
    const { ctx } = context([[`GET ${MR}`, { status: 404, body: { message: '404 Not found' } }]]);
    const failure = await thrown(handleGitLabPrReviews(request, ctx.fetch, ctx.token));
    expect(failure.detail.kind).toBe('not_found');
  });
});

// -------------------------------------------------------------------------------------------
// pr.threads
// -------------------------------------------------------------------------------------------

describe('pr.threads', () => {
  const request = { operationId: 'op-2', op: 'pr.threads', ref } satisfies ForgeRequest;

  test('lists every resolvable discussion with its resolution, position and comments', async () => {
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/discussions`,
        {
          body: [
            thread('open', [
              diffNote(1, 'first', { line: 12, path: 'src/x.ts' }),
              diffNote(2, 'reply', { author: bob, createdAt: LATER }),
            ]),
            thread('done', [diffNote(3, 'fixed?', { resolved: true }), diffNote(4, 'yes', { resolved: true })]),
            thread('stale', [diffNote(5, 'old', { head: OLD_HEAD })]),
            thread('general', [
              note(6, 'a general thread', { type: 'DiscussionNote', resolvable: true, resolved: false }),
              note(7, 'changed the description', { system: true, type: 'DiscussionNote', resolvable: true }),
            ]),
            thread('plain-reply', [note(8, 'not resolvable', { type: 'DiscussionNote', resolvable: false })]),
            plain('individual', note(9, 'a plain comment', { resolvable: true })),
            thread('system-only', [note(10, 'system', { system: true, resolvable: true })]),
          ],
        },
      ],
    ]);
    const response = forgeResponseSchema.parse(await handleGitLabPrThreads(request, ctx.fetch, ctx.token));
    const { threads } = valueOf(response) as {
      threads: {
        id: string;
        resolved: boolean;
        outdated: boolean;
        path: string | null;
        line: number | null;
        commit: string | null;
        createdAt: string;
        comments: { id: string; author: unknown; commit: string | null; url: string; body: string }[];
      }[];
    };

    expect(threads.map(item => item.id)).toEqual(['open', 'done', 'stale', 'general']);
    const open = threads[0];
    expect(open).toMatchObject({
      resolved: false,
      outdated: false,
      path: 'src/x.ts',
      line: 12,
      commit: HEAD,
      createdAt: NOW,
    });
    expect(open?.comments).toHaveLength(2);
    expect(open?.comments[1]).toMatchObject({
      id: '2',
      author: { login: 'bob' },
      url: `${MR_URL}#note_2`,
      body: 'reply',
    });
    expect(threads[1]?.resolved).toBe(true);
    expect(threads[2]).toMatchObject({ outdated: true, commit: OLD_HEAD, resolved: false });
    expect(threads[3]).toMatchObject({ path: null, line: null, commit: null, outdated: false, resolved: false });
    // GitLab's own note inside the thread is not one of its comments.
    expect(threads[3]?.comments.map(comment => comment.id)).toEqual(['6']);
  });

  test('a thread is open unless every resolvable note says it is resolved', async () => {
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/discussions`,
        {
          body: [
            thread('half', [diffNote(1, 'a', { resolved: true }), diffNote(2, 'b', { resolved: false })]),
            thread('silent', [note(3, 'no resolved field', { type: 'DiffNote', resolvable: true, position: { head_sha: HEAD, new_path: 'a', new_line: 1 } })]),
          ],
        },
      ],
    ]);
    const { threads } = valueOf(await handleGitLabPrThreads(request, ctx.fetch, ctx.token)) as {
      threads: { resolved: boolean }[];
    };
    expect(threads.map(item => item.resolved)).toEqual([false, false]);
  });

  test('a removed-line comment reports its old line and the file it was on', async () => {
    const removed = note(1, 'gone', {
      type: 'DiffNote',
      resolvable: true,
      resolved: false,
      position: {
        head_sha: HEAD,
        old_path: 'src/a.ts',
        new_path: 'src/a.ts',
        position_type: 'text',
        old_line: 9,
        new_line: null,
      },
    });
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, { body: [thread('t', [removed])] }],
    ]);
    const { threads } = valueOf(await handleGitLabPrThreads(request, ctx.fetch, ctx.token)) as {
      threads: { line: number | null; path: string | null }[];
    };
    expect(threads[0]).toMatchObject({ line: 9, path: 'src/a.ts' });
  });

  test('reads every page of discussions so an open thread is never hidden', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/discussions`,
        [
          { body: [thread('one', [diffNote(1, 'a')])], headers: { 'x-next-page': '2' } },
          { body: [thread('two', [diffNote(2, 'b')])], headers: { 'x-next-page': '' } },
        ],
      ],
    ]);
    const { threads } = valueOf(await handleGitLabPrThreads(request, ctx.fetch, ctx.token)) as {
      threads: { id: string }[];
    };
    expect(threads.map(item => item.id)).toEqual(['one', 'two']);
    expect(gitlab.calls.filter(call => call.path === `${MR}/discussions`)).toHaveLength(2);
  });
});

// -------------------------------------------------------------------------------------------
// pr.thread.reply and pr.thread.resolve
// -------------------------------------------------------------------------------------------

describe('pr.thread.reply', () => {
  const request = (body = 'Thanks, fixed.') =>
    ({ operationId: 'op-3', op: 'pr.thread.reply', ref, thread: 'abc123', body }) satisfies ForgeMutationRequest;
  const before = () => thread('abc123', [diffNote(1, 'please fix')]);
  const after = (body = 'Thanks, fixed.') =>
    thread('abc123', [diffNote(1, 'please fix'), diffNote(2, body, { author: bob })]);

  test('replies on the thread and reads the reply back', async () => {
    const { gitlab, phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions/abc123`, [{ body: before() }, { body: after() }]],
      [`POST ${MR}/discussions/abc123/notes`, { status: 201, body: diffNote(2, 'Thanks, fixed.', { author: bob }) }],
    ]);
    const response = forgeResponseSchema.parse(await replyOnThread(request(), ctx));
    const value = valueOf(response);

    expect(value).toMatchObject({ outcome: 'applied', changed: true, thread: 'abc123' });
    expect(value.comment).toEqual({
      ref,
      id: '2',
      url: `${MR_URL}#note_2`,
      bodyDigest: contentDigest('Thanks, fixed.'),
    });
    expect(gitlab.writes()).toHaveLength(1);
    expect(gitlab.writes()[0]?.body).toEqual({ body: 'Thanks, fixed.' });
    expect(phases).toEqual(['submitted', 'acknowledged']);
  });

  test('a reply GitLab trims is the requested content', async () => {
    const body = 'Thanks.  \r\n\n';
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions/abc123`, [{ body: before() }, { body: after('Thanks.') }]],
      [`POST ${MR}/discussions/abc123/notes`, { status: 201, body: diffNote(2, 'Thanks.', { author: bob }) }],
    ]);
    const value = valueOf(forgeResponseSchema.parse(await replyOnThread(request(body), ctx)));
    expect((value.comment as { bodyDigest: string }).bodyDigest).toBe(contentDigest(body));
  });

  test('a thread that GitLab does not find on this merge request is refused, nothing written', async () => {
    const { gitlab, phases, ctx } = context([
      [`GET ${MR}/discussions/abc123`, { status: 404, body: { message: '404 Not found' } }],
    ]);
    const { error, mutation } = failureOf(await replyOnThread(request(), ctx));

    expect(error.kind).toBe('not_found');
    expect(error.message).toContain('abc123');
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.writes()).toHaveLength(0);
    expect(phases).toEqual([]);
  });

  test('a plain comment is not a thread: refused, nothing written', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}/discussions/abc123`, { body: plain('abc123', note(1, 'plain')) }],
    ]);
    const { error, mutation } = failureOf(await replyOnThread(request(), ctx));

    expect(error.kind).toBe('invalid_request');
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.writes()).toHaveLength(0);
  });

  test('a reply GitLab would run as a quick action is refused before anything is read', async () => {
    const { gitlab, ctx } = context([]);
    const { error, mutation } = failureOf(await replyOnThread(request('ok\n/close'), ctx));

    expect(error.kind).toBe('invalid_request');
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.calls).toHaveLength(0);
  });

  test('a refused reply throws with the submitted phase for the dispatcher to judge', async () => {
    const { phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions/abc123`, { body: before() }],
      [`POST ${MR}/discussions/abc123/notes`, { status: 403, body: { message: '403 Forbidden' } }],
    ]);
    const failure = await thrown(replyOnThread(request(), ctx));

    expect(failure.detail.kind).toBe('authorization');
    expect(failure.definitiveRefusal).toBe(true);
    expect(phases).toEqual(['submitted']);
  });

  test('a reply that is not in the thread afterwards is verification_failed', async () => {
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions/abc123`, [{ body: before() }, { body: before() }]],
      [`POST ${MR}/discussions/abc123/notes`, { status: 201, body: diffNote(2, 'Thanks, fixed.', { author: bob }) }],
    ]);
    const { error, mutation } = failureOf(await replyOnThread(request(), ctx));

    expect(error.kind).toBe('invalid_response');
    expect(mutation?.outcome).toBe('verification_failed');
    if (mutation?.outcome !== 'verification_failed') throw new Error('unreachable');
    expect(mutation.leaveBehind).toContain('comment 2');
    expect(mutation.comment?.id).toBe('2');
  });

  test('a read-back that cannot run is verification_failed carrying GitLab\'s error kind', async () => {
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/discussions/abc123`,
        [{ body: before() }, { status: 500, body: { message: 'boom' } }],
      ],
      [`POST ${MR}/discussions/abc123/notes`, { status: 201, body: diffNote(2, 'Thanks, fixed.', { author: bob }) }],
    ]);
    const { error, mutation } = failureOf(await replyOnThread(request(), ctx));

    expect(error.kind).toBe('unavailable');
    expect(mutation?.outcome).toBe('verification_failed');
  });
});

describe('pr.thread.resolve', () => {
  const request = { operationId: 'op-4', op: 'pr.thread.resolve', ref, thread: 'abc123' } satisfies ForgeMutationRequest;
  const open = () => thread('abc123', [diffNote(1, 'please fix'), diffNote(2, 'ok', { author: bob })]);
  const resolved = () =>
    thread('abc123', [diffNote(1, 'please fix', { resolved: true }), diffNote(2, 'ok', { author: bob, resolved: true })]);

  test('resolves an open thread and reads the resolution back', async () => {
    const { gitlab, phases, ctx } = context([
      [`GET ${MR}/discussions/abc123`, [{ body: open() }, { body: resolved() }]],
      [`PUT ${MR}/discussions/abc123`, { body: resolved() }],
    ]);
    const response = forgeResponseSchema.parse(await resolveThread(request, ctx));

    expect(valueOf(response)).toMatchObject({ outcome: 'applied', changed: true, thread: 'abc123', resolved: true });
    expect(gitlab.writes()).toHaveLength(1);
    expect(gitlab.writes()[0]?.body).toEqual({ resolved: true });
    expect(phases).toEqual(['submitted', 'acknowledged']);
  });

  test('a thread already resolved is applied with changed:false and nothing is written', async () => {
    const { gitlab, phases, ctx } = context([[`GET ${MR}/discussions/abc123`, { body: resolved() }]]);
    const response = forgeResponseSchema.parse(await resolveThread(request, ctx));

    expect(valueOf(response)).toMatchObject({ outcome: 'applied', changed: false, resolved: true });
    expect(gitlab.writes()).toHaveLength(0);
    expect(phases).toEqual([]);
  });

  test('a thread of another merge request is refused, nothing written', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}/discussions/abc123`, { status: 404, body: { message: '404 Not found' } }],
    ]);
    const { error, mutation } = failureOf(await resolveThread(request, ctx));

    expect(error.kind).toBe('not_found');
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.writes()).toHaveLength(0);
  });

  test('a discussion that cannot be resolved is refused as not a thread', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}/discussions/abc123`, { body: plain('abc123', note(1, 'plain')) }],
    ]);
    const { error, mutation } = failureOf(await resolveThread(request, ctx));

    expect(error.kind).toBe('invalid_request');
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.writes()).toHaveLength(0);
  });

  test('a thread GitLab accepted but still reports open is verification_failed', async () => {
    const { error, mutation } = failureOf(
      await resolveThread(
        request,
        context([
          [`GET ${MR}/discussions/abc123`, [{ body: open() }, { body: open() }]],
          [`PUT ${MR}/discussions/abc123`, { body: open() }],
        ]).ctx
      )
    );

    expect(error.kind).toBe('invalid_response');
    expect(mutation?.outcome).toBe('verification_failed');
  });

  test('a refused resolution throws with the submitted phase for the dispatcher to judge', async () => {
    const { phases, ctx } = context([
      [`GET ${MR}/discussions/abc123`, { body: open() }],
      [`PUT ${MR}/discussions/abc123`, { status: 403, body: { message: '403 Forbidden' } }],
    ]);
    const failure = await thrown(resolveThread(request, ctx));

    expect(failure.detail.kind).toBe('authorization');
    expect(phases).toEqual(['submitted']);
  });

  test('a read-back that cannot run is verification_failed', async () => {
    const { error, mutation } = failureOf(
      await resolveThread(
        request,
        context([
          [`GET ${MR}/discussions/abc123`, [{ body: open() }, { status: 502, body: {} }]],
          [`PUT ${MR}/discussions/abc123`, { body: resolved() }],
        ]).ctx
      )
    );
    expect(error.kind).toBe('unavailable');
    expect(mutation?.outcome).toBe('verification_failed');
  });
});

// -------------------------------------------------------------------------------------------
// pr.review.submit
// -------------------------------------------------------------------------------------------

/** Added line 2, added line 3, and unchanged lines 1 (old 1) and 4 (old 3). */
const DIFF = '@@ -1,3 +1,4 @@\n line one\n-old two\n+new two\n+added three\n line four\n';

const KEY = 'run-1';
const KEY_LINE = `<!-- archon-review-key: ${KEY} -->`;
const COMMIT_LINE = `<!-- archon-review-commit: ${HEAD} -->`;

function submit(
  comments: { path: string; line: number; body: string }[],
  summary = 'Overall: two problems.'
) {
  return {
    operationId: 'op-5',
    op: 'pr.review.submit',
    ref,
    commit: HEAD,
    key: KEY,
    summary,
    comments,
  } satisfies ForgeMutationRequest;
}

const none: Reply = { body: [] };
const diffs: Route = [`GET ${MR}/diffs`, { body: [{ old_path: 'src/a.ts', new_path: 'src/a.ts', diff: DIFF }] }];

function summaryOnly(summary = 'Overall: two problems.') {
  return `${KEY_LINE}\n${COMMIT_LINE}\n${summary}`;
}

describe('pr.review.submit', () => {
  test('a review with no inline comment is one summary note, written and read back', async () => {
    const stored = summaryOnly();
    let posted = false;
    const { gitlab, phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, () => ({ body: posted ? [plain('s', note(50, stored))] : [] })],
      [
        `POST ${MR}/notes`,
        () => {
          posted = true;
          return { status: 201, body: note(50, stored) };
        },
      ],
    ]);
    const response = forgeResponseSchema.parse(await submitReview(submit([]), ctx));
    const value = valueOf(response);

    expect(value).toMatchObject({ outcome: 'applied', changed: true, comments: [] });
    expect(value.review).toEqual({
      ref,
      id: '50',
      url: `${MR_URL}#note_50`,
      commit: HEAD,
      key: KEY,
      bodyDigest: contentDigest(stored),
    });
    expect(gitlab.writes().map(call => `${call.method} ${call.path}`)).toEqual([`POST ${MR}/notes`]);
    expect(gitlab.writes()[0]?.body).toEqual({ body: stored });
    expect(phases).toEqual(['submitted', 'acknowledged']);
    expect(gitlab.calls.some(call => call.path.endsWith('/diffs'))).toBe(false);
  });

  test('inline comments go in as draft notes on the lines the diff shows, published with the summary', async () => {
    const comments = [
      { path: 'src/a.ts', line: 2, body: 'added line finding' },
      { path: 'src/a.ts', line: 4, body: 'context line finding' },
      { path: 'src/a.ts', line: 50, body: 'far away finding' },
      { path: 'other.ts', line: 1, body: 'other file finding' },
    ];
    const summaryNote =
      `${summaryOnly()}\n\n### Findings not on a changed line\n\n` +
      '**`src/a.ts`, line 50**\n\nfar away finding\n\n**`other.ts`, line 1**\n\nother file finding';
    let published = false;
    const after = [
      plain('s', note(60, summaryNote)),
      thread('i1', [diffNote(61, `${KEY_LINE}\nadded line finding`, { line: 2 })]),
      thread('i2', [diffNote(62, `${KEY_LINE}\ncontext line finding`, { line: 4 })]),
    ];
    const { gitlab, phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, () => ({ body: published ? after : [] })],
      diffs,
      [`GET ${MR}/draft_notes`, none],
      [`POST ${MR}/draft_notes`, { status: 201, body: { id: 1 } }],
      [
        `POST ${MR}/draft_notes/bulk_publish`,
        () => {
          published = true;
          return { status: 204 };
        },
      ],
    ]);
    const response = forgeResponseSchema.parse(await submitReview(submit(comments), ctx));
    const value = valueOf(response);

    expect(value).toMatchObject({ outcome: 'applied', changed: true });
    expect(value.comments).toEqual([
      { path: 'src/a.ts', line: 2, placed: 'inline' },
      { path: 'src/a.ts', line: 4, placed: 'inline' },
      { path: 'src/a.ts', line: 50, placed: 'summary' },
      { path: 'other.ts', line: 1, placed: 'summary' },
    ]);
    expect((value.review as { id: string }).id).toBe('60');
    expect(gitlab.writes().map(call => `${call.method} ${call.path.replace(MR, '')}`)).toEqual([
      'POST /draft_notes',
      'POST /draft_notes',
      'POST /draft_notes/bulk_publish',
    ]);
    const [added, context4, bulk] = gitlab.writes();
    const anchor = { position_type: 'text', base_sha: BASE, start_sha: START, head_sha: HEAD, old_path: 'src/a.ts', new_path: 'src/a.ts' };
    expect(added?.body).toEqual({
      note: `${KEY_LINE}\nadded line finding`,
      position: { ...anchor, new_line: 2 },
    });
    // An unchanged line is anchored by its line in both versions of the file.
    expect(context4?.body).toEqual({
      note: `${KEY_LINE}\ncontext line finding`,
      position: { ...anchor, new_line: 4, old_line: 3 },
    });
    expect(bulk?.body).toEqual({ note: summaryNote });
    expect(phases).toEqual(['submitted', 'acknowledged', 'acknowledged', 'acknowledged']);
  });

  test('refuses, writing nothing, when the account has other pending draft notes that publishing would release', async () => {
    const { gitlab, phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, none],
      diffs,
      [`GET ${MR}/draft_notes`, { body: [{ id: 99 }] }],
    ]);
    const { error, mutation } = failureOf(
      await submitReview(submit([{ path: 'src/a.ts', line: 2, body: 'x' }]), ctx)
    );

    expect(error.kind).toBe('conflict');
    expect(error.message).toContain('pending draft');
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.writes()).toHaveLength(0);
    expect(phases).toEqual([]);
  });

  test('refuses with the observed record when the head is not the reviewed commit', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest({ sha: OLD_HEAD, diff_refs: { base_sha: BASE, head_sha: OLD_HEAD, start_sha: START } }) }],
    ]);
    const { error, mutation } = failureOf(forgeResponseSchema.parse(await submitReview(submit([]), ctx)));

    expect(error.kind).toBe('conflict');
    expect(error.message).toContain(OLD_HEAD);
    expect(mutation?.outcome).toBe('refused');
    if (mutation?.outcome !== 'refused') throw new Error('unreachable');
    expect(mutation.observed).toMatchObject({ number: 7, head_revision: OLD_HEAD, state: 'open' });
    expect(gitlab.writes()).toHaveLength(0);
  });

  test('refuses a summary or comment GitLab would run as a quick action, before anything is read', async () => {
    const { gitlab, ctx } = context([]);
    const first = failureOf(await submitReview(submit([], 'Fine\n/approve'), ctx));
    expect(first.error.kind).toBe('invalid_request');
    expect(first.error.message).toContain('summary');
    const second = failureOf(
      await submitReview(submit([{ path: 'src/a.ts', line: 2, body: '/merge' }]), ctx)
    );
    expect(second.error.message).toContain('comment');
    expect(second.mutation?.outcome).toBe('refused');
    expect(gitlab.calls).toHaveLength(0);
  });

  test('a review already posted with the same key and commit is answered in place, nothing posted twice', async () => {
    const summaryNote = `${summaryOnly()}\n\n### Findings not on a changed line\n\n**\`src/a.ts\`, line 50**\n\nfar`;
    const { gitlab, phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/discussions`,
        {
          body: [
            plain('s', note(60, summaryNote)),
            thread('i1', [diffNote(61, `${KEY_LINE}\nnear`, { line: 2 })]),
          ],
        },
      ],
    ]);
    const response = forgeResponseSchema.parse(
      await submitReview(
        submit([
          { path: 'src/a.ts', line: 2, body: 'near' },
          { path: 'src/a.ts', line: 50, body: 'far' },
        ]),
        ctx
      )
    );
    const value = valueOf(response);

    expect(value).toMatchObject({ outcome: 'applied', changed: false });
    expect(value.comments).toEqual([
      { path: 'src/a.ts', line: 2, placed: 'inline' },
      { path: 'src/a.ts', line: 50, placed: 'summary' },
    ]);
    expect(gitlab.writes()).toHaveLength(0);
    expect(phases).toEqual([]);
  });

  test('the same key and commit with other content is a conflict naming the review, nothing written', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, { body: [plain('s', note(60, summaryOnly('A different summary')))] }],
    ]);
    const { error, mutation } = failureOf(await submitReview(submit([]), ctx));

    expect(error.kind).toBe('conflict');
    expect(error.message).toContain('60');
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.writes()).toHaveLength(0);
  });

  test('two summary notes for one key and commit are a conflict', async () => {
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/discussions`,
        { body: [plain('a', note(60, summaryOnly())), plain('b', note(61, summaryOnly()))] },
      ],
    ]);
    const { error, mutation } = failureOf(await submitReview(submit([]), ctx));
    expect(error.kind).toBe('conflict');
    expect(mutation?.outcome).toBe('refused');
  });

  test('inline comments carrying the key without their summary note are a conflict, nothing written', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, { body: [thread('i1', [diffNote(61, `${KEY_LINE}\nnear`, { line: 2 })])] }],
    ]);
    const { error, mutation } = failureOf(
      await submitReview(submit([{ path: 'src/a.ts', line: 2, body: 'near' }]), ctx)
    );

    expect(error.kind).toBe('conflict');
    expect(error.message).toContain('without their summary');
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.writes()).toHaveLength(0);
  });

  test('the same key at an earlier commit does not answer a review at the head', async () => {
    const earlier = `${KEY_LINE}\n<!-- archon-review-commit: ${OLD_HEAD} -->\nOverall: two problems.`;
    let posted = false;
    const stored = summaryOnly();
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/discussions`,
        () => ({ body: posted ? [plain('o', note(40, earlier)), plain('s', note(50, stored))] : [plain('o', note(40, earlier))] }),
      ],
      [
        `POST ${MR}/notes`,
        () => {
          posted = true;
          return { status: 201, body: note(50, stored) };
        },
      ],
    ]);
    const value = valueOf(await submitReview(submit([]), ctx));

    expect(value).toMatchObject({ outcome: 'applied', changed: true });
    expect(gitlab.writes()).toHaveLength(1);
  });

  test('a diff GitLab has not yet computed for the head anchors nothing: every finding goes to the summary', async () => {
    const stored = `${summaryOnly()}\n\n### Findings not on a changed line\n\n**\`src/a.ts\`, line 2**\n\nfinding`;
    let posted = false;
    const { gitlab, ctx } = context([
      [
        `GET ${MR}`,
        { body: mergeRequest({ diff_refs: { base_sha: BASE, head_sha: OLD_HEAD, start_sha: START } }) },
      ],
      [`GET ${MR}/discussions`, () => ({ body: posted ? [plain('s', note(50, stored))] : [] })],
      diffs,
      [
        `POST ${MR}/notes`,
        () => {
          posted = true;
          return { status: 201, body: note(50, stored) };
        },
      ],
    ]);
    const value = valueOf(await submitReview(submit([{ path: 'src/a.ts', line: 2, body: 'finding' }]), ctx));

    expect(value.comments).toEqual([{ path: 'src/a.ts', line: 2, placed: 'summary' }]);
    expect(gitlab.writes().map(call => call.path)).toEqual([`${MR}/notes`]);
  });

  test('a first draft refused by GitLab throws before anything was acknowledged: the dispatcher reports a refusal', async () => {
    const { phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, none],
      diffs,
      [`GET ${MR}/draft_notes`, none],
      [`POST ${MR}/draft_notes`, { status: 400, body: { message: 'position is invalid' } }],
    ]);
    const failure = await thrown(submitReview(submit([{ path: 'src/a.ts', line: 2, body: 'x' }]), ctx));

    expect(failure.detail.kind).toBe('invalid_request');
    expect(failure.definitiveRefusal).toBe(true);
    expect(phases).toEqual(['submitted']);
  });

  test('a later draft refused after an earlier acknowledged one is verification_failed, naming the leftover drafts', async () => {
    const { gitlab, phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, none],
      diffs,
      [`GET ${MR}/draft_notes`, none],
      [
        `POST ${MR}/draft_notes`,
        [{ status: 201, body: { id: 1 } }, { status: 400, body: { message: 'position is invalid' } }],
      ],
    ]);
    const { error, mutation } = failureOf(
      await submitReview(
        submit([
          { path: 'src/a.ts', line: 2, body: 'one' },
          { path: 'src/a.ts', line: 3, body: 'two' },
        ]),
        ctx
      )
    );

    expect(error.kind).toBe('invalid_request');
    expect(mutation?.outcome).toBe('verification_failed');
    if (mutation?.outcome !== 'verification_failed') throw new Error('unreachable');
    expect(mutation.leaveBehind).toContain('1 unpublished draft note ');
    expect(gitlab.writes().map(call => call.path.replace(MR, ''))).toEqual(['/draft_notes', '/draft_notes']);
    expect(phases).toEqual(['submitted', 'acknowledged']);
  });

  test('a later draft whose answer is lost after an earlier acknowledged one is outcome_unknown', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, none],
      diffs,
      [`GET ${MR}/draft_notes`, none],
      [`POST ${MR}/draft_notes`, [{ status: 201, body: { id: 1 } }, { status: 502, body: {} }]],
    ]);
    const { mutation } = failureOf(
      await submitReview(
        submit([
          { path: 'src/a.ts', line: 2, body: 'one' },
          { path: 'src/a.ts', line: 3, body: 'two' },
        ]),
        ctx
      )
    );

    expect(mutation?.outcome).toBe('outcome_unknown');
    expect(gitlab.writes()).toHaveLength(2);
  });

  test('a publish GitLab refuses leaves the drafts unpublished: verification_failed', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, none],
      diffs,
      [`GET ${MR}/draft_notes`, none],
      [`POST ${MR}/draft_notes`, { status: 201, body: { id: 1 } }],
      [`POST ${MR}/draft_notes/bulk_publish`, { status: 403, body: { message: '403 Forbidden' } }],
    ]);
    const { error, mutation } = failureOf(
      await submitReview(submit([{ path: 'src/a.ts', line: 2, body: 'one' }]), ctx)
    );

    expect(error.kind).toBe('authorization');
    expect(mutation?.outcome).toBe('verification_failed');
    if (mutation?.outcome !== 'verification_failed') throw new Error('unreachable');
    expect(mutation.leaveBehind).toContain('unpublished draft');
    expect(gitlab.writes()).toHaveLength(2);
  });

  test('a publish whose answer is lost may have published: outcome_unknown', async () => {
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/discussions`, none],
      diffs,
      [`GET ${MR}/draft_notes`, none],
      [`POST ${MR}/draft_notes`, { status: 201, body: { id: 1 } }],
      [`POST ${MR}/draft_notes/bulk_publish`, { status: 500, body: {} }],
    ]);
    const { mutation } = failureOf(
      await submitReview(submit([{ path: 'src/a.ts', line: 2, body: 'one' }]), ctx)
    );
    expect(mutation?.outcome).toBe('outcome_unknown');
  });

  test('a published review whose summary is missing from the read-back is verification_failed', async () => {
    let published = false;
    const { error, mutation } = failureOf(
      await submitReview(
        submit([{ path: 'src/a.ts', line: 2, body: 'one' }]),
        context([
          [`GET ${MR}`, { body: mergeRequest() }],
          [
            `GET ${MR}/discussions`,
            () => ({ body: published ? [thread('i1', [diffNote(61, `${KEY_LINE}\none`, { line: 2 })])] : [] }),
          ],
          diffs,
          [`GET ${MR}/draft_notes`, none],
          [`POST ${MR}/draft_notes`, { status: 201, body: { id: 1 } }],
          [
            `POST ${MR}/draft_notes/bulk_publish`,
            () => {
              published = true;
              return { status: 204 };
            },
          ],
        ]).ctx
      )
    );

    expect(error.kind).toBe('invalid_response');
    expect(error.message).toContain('summary');
    expect(mutation?.outcome).toBe('verification_failed');
  });

  test('a published review whose inline comment did not land where asked is verification_failed', async () => {
    let published = false;
    const summaryNote = summaryOnly();
    const { mutation } = failureOf(
      await submitReview(
        submit([{ path: 'src/a.ts', line: 2, body: 'one' }]),
        context([
          [`GET ${MR}`, { body: mergeRequest() }],
          [
            `GET ${MR}/discussions`,
            () => ({
              body: published
                ? [plain('s', note(60, summaryNote)), thread('i1', [diffNote(61, `${KEY_LINE}\none`, { line: 3 })])]
                : [],
            }),
          ],
          diffs,
          [`GET ${MR}/draft_notes`, none],
          [`POST ${MR}/draft_notes`, { status: 201, body: { id: 1 } }],
          [
            `POST ${MR}/draft_notes/bulk_publish`,
            () => {
              published = true;
              return { status: 204 };
            },
          ],
        ]).ctx
      )
    );

    expect(mutation?.outcome).toBe('verification_failed');
    if (mutation?.outcome !== 'verification_failed') throw new Error('unreachable');
    expect(mutation.leaveBehind).toContain('review note 60');
  });

  test('a summary-only review written but not found afterwards is verification_failed', async () => {
    const { mutation } = failureOf(
      await submitReview(
        submit([]),
        context([
          [`GET ${MR}`, { body: mergeRequest() }],
          [`GET ${MR}/discussions`, none],
          [`POST ${MR}/notes`, { status: 201, body: note(50, summaryOnly()) }],
        ]).ctx
      )
    );
    expect(mutation?.outcome).toBe('verification_failed');
  });

  test('a read-back that cannot run is verification_failed carrying GitLab\'s error kind', async () => {
    let posted = false;
    const { error, mutation } = failureOf(
      await submitReview(
        submit([]),
        context([
          [`GET ${MR}`, { body: mergeRequest() }],
          [
            `GET ${MR}/discussions`,
            () => (posted ? { status: 503, body: {} } : { body: [] }),
          ],
          [
            `POST ${MR}/notes`,
            () => {
              posted = true;
              return { status: 201, body: note(50, summaryOnly()) };
            },
          ],
        ]).ctx
      )
    );

    expect(error.kind).toBe('unavailable');
    expect(mutation?.outcome).toBe('verification_failed');
  });

  test('a written summary that is not a note is verification_failed', async () => {
    const { mutation } = failureOf(
      await submitReview(
        submit([]),
        context([
          [`GET ${MR}`, { body: mergeRequest() }],
          [`GET ${MR}/discussions`, none],
          [`POST ${MR}/notes`, { status: 201, body: { nope: true } }],
        ]).ctx
      )
    );
    expect(mutation?.outcome).toBe('verification_failed');
  });
});
