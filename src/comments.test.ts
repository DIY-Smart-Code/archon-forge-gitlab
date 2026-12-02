import { describe, expect, test } from 'bun:test';
import {
  contentDigest,
  forgeResponseSchema,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
} from '@archon/forge/operations';
import { GitLabError } from './api';
import {
  firstLine,
  handleGitLabWorkItemComments,
  quickActionLine,
  savedBody,
  upsertComment,
} from './comments';
import type { WriteContext } from './lifecycle';
import { fakeGitLab, noSleep, repo, type Route } from './test-support';

const NOW = '2026-01-02T03:04:05.678Z';
const alice = { id: 7, username: 'alice', name: 'Alice' };
const bob = { id: 8, username: 'bob', name: 'Bob' };
const MARKER = '<!-- archon-report -->';

const MR_URL = 'https://gitlab.com/group/app/-/merge_requests/7';
const ISSUE_URL = 'https://gitlab.com/group/app/-/issues/3';
const MR = '/projects/group/app/merge_requests/7';
const ISSUE = '/projects/group/app/issues/3';

function mergeRequest(state = 'opened') {
  return {
    id: 1001,
    iid: 7,
    project_id: 1,
    title: 'Add a thing',
    description: 'body',
    state,
    draft: false,
    source_branch: 'feat',
    target_branch: 'main',
    source_project_id: 1,
    target_project_id: 1,
    sha: 'a'.repeat(40),
    diff_refs: { base_sha: 'b'.repeat(40), head_sha: 'a'.repeat(40), start_sha: 'c'.repeat(40) },
    web_url: MR_URL,
    author: alice,
    labels: [],
    created_at: NOW,
    updated_at: NOW,
  };
}

function issue() {
  return {
    id: 2001,
    iid: 3,
    project_id: 1,
    title: 'A problem',
    description: 'body',
    state: 'opened',
    web_url: ISSUE_URL,
    author: alice,
    assignees: [],
    labels: [],
    created_at: NOW,
    updated_at: NOW,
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
    noteable_iid: 7,
    resolvable: false,
    ...extra,
  };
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

const prRef = { repo, number: 7 };

function prUpsert(body: string, marker = MARKER) {
  return {
    operationId: 'op-1',
    op: 'comment.upsert',
    ref: prRef,
    marker,
    body,
  } satisfies ForgeMutationRequest;
}

function subjectUpsert(kind: 'issue' | 'pr', body: string) {
  return {
    operationId: 'op-2',
    op: 'workitem.comment.upsert',
    subject: { kind, ref: { repo, number: kind === 'pr' ? 7 : 3 } },
    marker: MARKER,
    body,
  } satisfies ForgeMutationRequest;
}

function valueOf(response: ForgeResponse): Record<string, unknown> {
  expect(response.ok).toBe(true);
  if (!response.ok) throw new Error('expected a success');
  return response.result.value as unknown as Record<string, unknown>;
}

function mutationOf(response: ForgeResponse) {
  expect(response.ok).toBe(false);
  if (response.ok) throw new Error('expected a failure');
  return { error: response.error, mutation: response.mutation };
}

describe('helpers', () => {
  test('savedBody mirrors GitLab note body normalization', () => {
    expect(savedBody('a\r\nb  \r\n\r\n')).toBe('a\nb');
    expect(savedBody('a  \nb')).toBe('a  \nb');
    expect(savedBody('  lead')).toBe('  lead');
  });

  test('firstLine reads either line ending', () => {
    expect(firstLine('m\r\nrest')).toBe('m');
    expect(firstLine('m')).toBe('m');
  });

  test('quickActionLine finds a line GitLab would run, outside code fences only', () => {
    expect(quickActionLine('hello\n/approve')).toBe(2);
    expect(quickActionLine('/close')).toBe(1);
    expect(quickActionLine('```\n/approve\n```\nfine')).toBeNull();
    expect(quickActionLine('see /approve inline\n 1 / 2\n//comment\n/')).toBeNull();
    expect(quickActionLine('<!-- m -->\nsome prose')).toBeNull();
  });
});

describe('comment.upsert', () => {
  test('creates the comment when none carries the marker', async () => {
    const body = `${MARKER}\nreport`;
    const { gitlab, phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [note(1, 'unrelated'), note(2, 'another', { author: bob })] }],
      [`POST ${MR}/notes`, { status: 201, body: note(3, body) }],
      [`GET ${MR}/notes/3`, { body: note(3, body) }],
    ]);
    const response = await upsertComment(prUpsert(body), ctx);

    const value = valueOf(forgeResponseSchema.parse(response));
    expect(value.outcome).toBe('applied');
    expect(value.changed).toBe(true);
    expect(value.comment).toEqual({
      ref: prRef,
      id: '3',
      url: `${MR_URL}#note_3`,
      bodyDigest: contentDigest(body),
    });
    expect('workitem' in value).toBe(false);
    expect(gitlab.writes()).toHaveLength(1);
    expect(gitlab.writes()[0]?.body).toEqual({ body });
    expect(phases).toEqual(['submitted', 'acknowledged']);
    expect(gitlab.calls.find(call => call.path === `${MR}/notes`)?.query.get('sort')).toBe('asc');
    expect(gitlab.calls.every(call => call.headers.authorization === 'Bearer secret-token')).toBe(true);
  });

  test('edits the marked comment in place when its body differs', async () => {
    const body = `${MARKER}\nnew report`;
    const { gitlab, phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [note(1, 'unrelated'), note(5, `${MARKER}\nold report`)] }],
      [`PUT ${MR}/notes/5`, { body: note(5, body) }],
      [`GET ${MR}/notes/5`, { body: note(5, body) }],
    ]);
    const response = await upsertComment(prUpsert(body), ctx);

    const value = valueOf(forgeResponseSchema.parse(response));
    expect(value.changed).toBe(true);
    expect((value.comment as { id: string }).id).toBe('5');
    expect(gitlab.writes().map(call => `${call.method} ${call.path}`)).toEqual([`PUT ${MR}/notes/5`]);
    expect(phases).toEqual(['submitted', 'acknowledged']);
  });

  test('answers changed:false without writing when the comment already holds the body', async () => {
    const body = `${MARKER}\nreport`;
    const { gitlab, phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [note(5, body)] }],
    ]);
    const response = await upsertComment(prUpsert(body), ctx);

    const value = valueOf(forgeResponseSchema.parse(response));
    expect(value.changed).toBe(false);
    expect(gitlab.writes()).toHaveLength(0);
    expect(phases).toEqual([]);
  });

  test('a body GitLab trims is the requested content: unchanged and applied report the requested digest', async () => {
    const body = `${MARKER}\r\nreport  \r\n\n`;
    const stored = `${MARKER}\nreport`;
    const unchanged = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [note(5, stored)] }],
    ]);
    const first = valueOf(forgeResponseSchema.parse(await upsertComment(prUpsert(body), unchanged.ctx)));
    expect(first.changed).toBe(false);
    expect((first.comment as { bodyDigest: string }).bodyDigest).toBe(contentDigest(body));

    const created = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [] }],
      [`POST ${MR}/notes`, { status: 201, body: note(9, stored) }],
      [`GET ${MR}/notes/9`, { body: note(9, stored) }],
    ]);
    const second = valueOf(forgeResponseSchema.parse(await upsertComment(prUpsert(body), created.ctx)));
    expect(second.changed).toBe(true);
    expect((second.comment as { bodyDigest: string }).bodyDigest).toBe(contentDigest(body));
    // GitLab is sent the body as given; it does the trimming.
    expect(created.gitlab.writes()[0]?.body).toEqual({ body });
  });

  test('refuses a body that does not begin with the marker, writing nothing', async () => {
    const { gitlab, phases, ctx } = context([]);
    const { error, mutation } = mutationOf(await upsertComment(prUpsert('no marker here'), ctx));

    expect(error.kind).toBe('invalid_request');
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.calls).toHaveLength(0);
    expect(phases).toEqual([]);
  });

  test('a marker that is not the whole first line is not the marker', async () => {
    const { gitlab, ctx } = context([]);
    const { mutation } = mutationOf(await upsertComment(prUpsert(`${MARKER} extra\nbody`), ctx));
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.calls).toHaveLength(0);
  });

  test('refuses a body GitLab would run as a quick action, writing nothing', async () => {
    const { gitlab, ctx } = context([]);
    const { error, mutation } = mutationOf(await upsertComment(prUpsert(`${MARKER}\n/approve`), ctx));

    expect(error.kind).toBe('invalid_request');
    expect(error.message).toContain('Line 2');
    expect(error.message).not.toContain('approve');
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.calls).toHaveLength(0);
  });

  test('more than one marked comment is a conflict', async () => {
    const body = `${MARKER}\nreport`;
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [note(1, `${MARKER}\none`), note(2, `${MARKER}\ntwo`, { author: bob })] }],
    ]);
    const { error, mutation } = mutationOf(await upsertComment(prUpsert(body), ctx));

    expect(error.kind).toBe('conflict');
    expect(mutation?.outcome).toBe('refused');
    expect(gitlab.writes()).toHaveLength(0);
  });

  test('a system note or a diff note carrying the marker is not the canonical comment', async () => {
    const body = `${MARKER}\nreport`;
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/notes`,
        {
          body: [
            note(1, `${MARKER}\nsystem`, { system: true }),
            note(2, `${MARKER}\ninline`, {
              type: 'DiffNote',
              position: { head_sha: 'a'.repeat(40), new_path: 'a.ts', new_line: 1 },
            }),
          ],
        },
      ],
      [`POST ${MR}/notes`, { status: 201, body: note(3, body) }],
      [`GET ${MR}/notes/3`, { body: note(3, body) }],
    ]);
    const value = valueOf(await upsertComment(prUpsert(body), ctx));

    expect(value.changed).toBe(true);
    expect(gitlab.writes().map(call => call.method)).toEqual(['POST']);
  });

  test('matches a comment written by another account', async () => {
    const body = `${MARKER}\nreport`;
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [note(5, `${MARKER}\nold`, { author: bob })] }],
      [`PUT ${MR}/notes/5`, { body: note(5, body, { author: bob }) }],
      [`GET ${MR}/notes/5`, { body: note(5, body, { author: bob }) }],
    ]);
    const value = valueOf(await upsertComment(prUpsert(body), ctx));
    expect(value.changed).toBe(true);
    expect(gitlab.writes()[0]?.method).toBe('PUT');
  });

  test('finds the marked comment on a later page of notes', async () => {
    const body = `${MARKER}\nreport`;
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/notes`,
        [
          { body: [note(1, 'one')], headers: { 'x-next-page': '2' } },
          { body: [note(2, body)], headers: { 'x-next-page': '' } },
        ],
      ],
    ]);
    const value = valueOf(await upsertComment(prUpsert(body), ctx));

    expect(value.changed).toBe(false);
    expect(gitlab.writes()).toHaveLength(0);
    expect(gitlab.calls.filter(call => call.path === `${MR}/notes`)).toHaveLength(2);
  });

  test('a subject on an issue uses the issue endpoints and reports the issue', async () => {
    const body = `${MARKER}\nreport`;
    const { gitlab, ctx } = context([
      [`GET ${ISSUE}`, { body: issue() }],
      [`GET ${ISSUE}/notes`, { body: [] }],
      [`POST ${ISSUE}/notes`, { status: 201, body: note(4, body, { noteable_type: 'Issue', noteable_iid: 3 }) }],
      [`GET ${ISSUE}/notes/4`, { body: note(4, body, { noteable_type: 'Issue', noteable_iid: 3 }) }],
    ]);
    const value = valueOf(forgeResponseSchema.parse(await upsertComment(subjectUpsert('issue', body), ctx)));

    expect(value.changed).toBe(true);
    expect(value.workitem).toEqual({
      ref: { repo: { host: 'gitlab.com', path: 'group/app' }, number: 3 },
      kind: 'issue',
      url: ISSUE_URL,
      state: 'open',
    });
    expect((value.comment as { url: string; ref: unknown }).url).toBe(`${ISSUE_URL}#note_4`);
    expect((value.comment as { ref: unknown }).ref).toEqual({ repo, number: 3 });
    expect(gitlab.calls.some(call => call.path.includes('/merge_requests/'))).toBe(false);
  });

  test('a subject on a merge request uses the merge request endpoints', async () => {
    const body = `${MARKER}\nreport`;
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [note(5, body)] }],
    ]);
    const value = valueOf(forgeResponseSchema.parse(await upsertComment(subjectUpsert('pr', body), ctx)));

    expect(value.changed).toBe(false);
    expect((value.workitem as { kind: string }).kind).toBe('pr');
    expect(gitlab.calls.some(call => call.path.includes('/issues/'))).toBe(false);
  });

  test('a merged merge request subject is reported closed', async () => {
    const body = `${MARKER}\nreport`;
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest('merged') }],
      [`GET ${MR}/notes`, { body: [note(5, body)] }],
    ]);
    const value = valueOf(await upsertComment(subjectUpsert('pr', body), ctx));
    expect((value.workitem as { state: string }).state).toBe('closed');
  });

  test('a subject that does not exist is not found, before any write', async () => {
    const { gitlab, phases, ctx } = context([[`GET ${ISSUE}`, { status: 404, body: { message: '404 Not found' } }]]);
    const failure = await upsertComment(subjectUpsert('issue', `${MARKER}\nx`), ctx).catch(
      (cause: unknown) => cause
    );

    expect(failure).toBeInstanceOf(GitLabError);
    expect((failure as GitLabError).detail.kind).toBe('not_found');
    expect(gitlab.writes()).toHaveLength(0);
    expect(phases).toEqual([]);
  });

  test('a refused write throws with the submitted phase, which the dispatcher judges as refused', async () => {
    const { phases, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [] }],
      [`POST ${MR}/notes`, { status: 403, body: { message: '403 Forbidden' } }],
    ]);
    const failure = await upsertComment(prUpsert(`${MARKER}\nx`), ctx).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(GitLabError);
    expect((failure as GitLabError).detail.kind).toBe('authorization');
    expect((failure as GitLabError).definitiveRefusal).toBe(true);
    expect(phases).toEqual(['submitted']);
  });

  test('a write whose answer is not a note is verification_failed, naming what may remain', async () => {
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [] }],
      [`POST ${MR}/notes`, { status: 201, body: { unexpected: true } }],
    ]);
    const { error, mutation } = mutationOf(await upsertComment(prUpsert(`${MARKER}\nx`), ctx));

    expect(error.kind).toBe('invalid_response');
    expect(mutation?.outcome).toBe('verification_failed');
  });

  test('a read-back that finds another body is verification_failed with the observed comment', async () => {
    const body = `${MARKER}\nreport`;
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [] }],
      [`POST ${MR}/notes`, { status: 201, body: note(3, body) }],
      // GitLab ran a line as a quick action and removed it: the saved note is shorter.
      [`GET ${MR}/notes/3`, { body: note(3, MARKER) }],
    ]);
    const { error, mutation } = mutationOf(forgeResponseSchema.parse(await upsertComment(prUpsert(body), ctx)));

    expect(error.kind).toBe('invalid_response');
    expect(mutation?.outcome).toBe('verification_failed');
    if (mutation?.outcome !== 'verification_failed') throw new Error('unreachable');
    expect(mutation.leaveBehind).toContain('comment 3');
    expect(mutation.comment?.bodyDigest).toBe(contentDigest(MARKER));
    expect(gitlab.writes()).toHaveLength(1);
  });

  test('a read-back of a note on another item is verification_failed', async () => {
    const body = `${MARKER}\nreport`;
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [] }],
      [`POST ${MR}/notes`, { status: 201, body: note(3, body) }],
      [`GET ${MR}/notes/3`, { body: note(3, body, { noteable_iid: 99 }) }],
    ]);
    const { mutation } = mutationOf(await upsertComment(prUpsert(body), ctx));
    expect(mutation?.outcome).toBe('verification_failed');
  });

  test('a read-back that cannot run is verification_failed carrying GitLab\'s own error kind', async () => {
    const body = `${MARKER}\nreport`;
    const { ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/notes`, { body: [] }],
      [`POST ${MR}/notes`, { status: 201, body: note(3, body) }],
      [`GET ${MR}/notes/3`, { status: 429, body: { message: 'Retry later' }, headers: { 'retry-after': '1' } }],
    ]);
    const { error, mutation } = mutationOf(await upsertComment(prUpsert(body), ctx));

    expect(error.kind).toBe('rate_limited');
    expect(error.message).toContain('could not be read back');
    expect(mutation?.outcome).toBe('verification_failed');
  });
});

describe('workitem.comments', () => {
  const request = (kind: 'issue' | 'pr') =>
    ({
      operationId: 'op-3',
      op: 'workitem.comments',
      subject: { kind, ref: { repo, number: kind === 'pr' ? 7 : 3 } },
    }) satisfies ForgeRequest;

  test('lists the conversation comments of a merge request, oldest first, without system or diff notes', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/notes`,
        {
          body: [
            note(1, 'first'),
            note(2, 'approved this merge request', { system: true }),
            note(3, 'inline', { type: 'DiffNote', position: { head_sha: 'a'.repeat(40), new_path: 'a.ts', new_line: 2 } }),
            note(4, 'second', { author: bob }),
            note(5, 'orphan', { author: null }),
          ],
        },
      ],
    ]);
    const response = forgeResponseSchema.parse(
      await handleGitLabWorkItemComments(request('pr'), ctx.fetch, ctx.token)
    );
    const value = valueOf(response) as {
      workitem: { kind: string; state: string };
      comments: { id: string; url: string; body: string; author: unknown }[];
    };

    expect(value.workitem.kind).toBe('pr');
    expect(value.comments.map(comment => comment.id)).toEqual(['1', '4', '5']);
    expect(value.comments[0]).toEqual({
      id: '1',
      author: { host: 'gitlab.com', id: '7', login: 'alice', type: null },
      url: `${MR_URL}#note_1`,
      body: 'first',
    });
    expect(value.comments[1]?.author).toEqual({ host: 'gitlab.com', id: '8', login: 'bob', type: null });
    expect(value.comments[2]?.author).toBeNull();
    const list = gitlab.calls.find(call => call.path === `${MR}/notes`);
    expect(list?.query.get('sort')).toBe('asc');
    expect(list?.query.get('order_by')).toBe('created_at');
  });

  test('lists an issue\'s comments from the issue endpoint', async () => {
    const { gitlab, ctx } = context([
      [`GET ${ISSUE}`, { body: issue() }],
      [`GET ${ISSUE}/notes`, { body: [note(8, 'hello', { noteable_type: 'Issue', noteable_iid: 3 })] }],
    ]);
    const response = forgeResponseSchema.parse(
      await handleGitLabWorkItemComments(request('issue'), ctx.fetch, ctx.token)
    );
    const value = valueOf(response) as {
      workitem: { kind: string };
      comments: { url: string }[];
    };

    expect(value.workitem.kind).toBe('issue');
    expect(value.comments[0]?.url).toBe(`${ISSUE_URL}#note_8`);
    expect(gitlab.calls.some(call => call.path.includes('/merge_requests/'))).toBe(false);
  });

  test('reads every page so a long conversation is never cut short', async () => {
    const { gitlab, ctx } = context([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/notes`,
        [
          { body: [note(1, 'a')], headers: { 'x-next-page': '2' } },
          { body: [note(2, 'b')], headers: { 'x-next-page': '3' } },
          { body: [note(3, 'c')], headers: { 'x-next-page': '' } },
        ],
      ],
    ]);
    const response = await handleGitLabWorkItemComments(request('pr'), ctx.fetch, ctx.token);
    const value = valueOf(response) as { comments: { id: string }[] };

    expect(value.comments.map(comment => comment.id)).toEqual(['1', '2', '3']);
    expect(gitlab.calls.filter(call => call.path === `${MR}/notes`)).toHaveLength(3);
  });

  test('a subject that does not exist fails the read', async () => {
    const { ctx } = context([[`GET ${MR}`, { status: 404, body: { message: '404 Not found' } }]]);
    const failure = await handleGitLabWorkItemComments(request('pr'), ctx.fetch, ctx.token).catch(
      (cause: unknown) => cause
    );
    expect(failure).toBeInstanceOf(GitLabError);
    expect((failure as GitLabError).detail.kind).toBe('not_found');
  });
});
