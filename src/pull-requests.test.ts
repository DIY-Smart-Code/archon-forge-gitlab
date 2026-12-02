import { describe, expect, test } from 'bun:test';
import { runForgeMutationConformance } from '@archon/forge/conformance';
import {
  contentDigest,
  forgeResponseSchema,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
  type PluginMetadata,
} from '@archon/forge/operations';
import type { WriteContext } from './lifecycle';
import {
  closeMergeRequest,
  createMergeRequest,
  editMergeRequestBody,
  handleGitLabPrView,
  setDraftState,
} from './pull-requests';
import { gitlabPluginMetadata, handleGitLabOperation } from './operations';
import { fakeGitLab, repo, type FakeGitLab, type Reply } from './test-support';

const P = '/projects/group/app';
const MR = `${P}/merge_requests/7`;
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MERGED = 'c'.repeat(40);
const author = { id: 9, username: 'ada', name: 'Ada', bot: false };

const metadata = {
  protocol: 1,
  name: 'gitlab',
  version: '1',
  forge: 'gitlab',
  hosts: ['gitlab.com'],
  capabilities: [],
  token_env: [],
  mutationConditions: { 'pr.merge': ['head'] },
} satisfies PluginMetadata;

type Json = Record<string, unknown>;

function mr(overrides: Json = {}): Json {
  return {
    id: 100,
    iid: 7,
    project_id: 5,
    title: 'Add feature',
    description: 'Body',
    state: 'opened',
    draft: false,
    source_branch: 'feat',
    target_branch: 'main',
    source_project_id: 5,
    target_project_id: 5,
    sha: HEAD,
    merge_commit_sha: null,
    squash_commit_sha: null,
    diff_refs: { base_sha: BASE, head_sha: HEAD, start_sha: BASE },
    allow_collaboration: null,
    web_url: 'https://gitlab.com/group/app/-/merge_requests/7',
    author,
    labels: [],
    created_at: '2026-11-01T10:00:00.000Z',
    updated_at: '2026-11-02T10:00:00.000Z',
    merged_at: null,
    closed_at: null,
    ...overrides,
  };
}

function context(gitlab: FakeGitLab) {
  const phases: string[] = [];
  const sleeps: number[] = [];
  const ctx: WriteContext = {
    fetch: gitlab.fetch,
    token: 'token',
    submit: phase => {
      phases.push(phase);
    },
    sleep: async ms => {
      sleeps.push(ms);
    },
  };
  return { ctx, phases, sleeps };
}

/** The merge request GitLab holds, read by GET and changed by PUT through `apply`. */
function liveMergeRequest(initial: Json, apply: (current: Json, patch: Json) => Json) {
  const state = { current: initial };
  const routes = [
    [`GET ${MR}`, () => ({ body: state.current })],
    [
      `PUT ${MR}`,
      (call: { body: unknown }): Reply => {
        state.current = apply(state.current, call.body as Json);
        return { body: state.current };
      },
    ],
  ] as const;
  return { state, routes };
}

/** GitLab derives `draft` from the title's marker, as a read-back sees. */
function withTitle(current: Json, patch: Json): Json {
  const title = typeof patch.title === 'string' ? patch.title : String(current.title);
  return { ...current, title, draft: title.toLowerCase().startsWith('draft:') };
}

function value(response: ForgeResponse) {
  if (!response.ok || response.result.op !== 'pr.view') throw new Error(JSON.stringify(response));
  return response.result.value;
}

function view(selector: Extract<ForgeRequest, { op: 'pr.view' }>['selector']) {
  return { operationId: 'v', op: 'pr.view', selector } satisfies ForgeRequest;
}

const byNumber = { kind: 'number', ref: { repo, number: 7 } } as const;
const byHead = { kind: 'head', repo, headRepo: repo, head: 'feat' } as const;

async function conforms(
  request: ForgeMutationRequest,
  response: ForgeResponse,
  expectedOutcome: 'applied' | 'refused' | 'verification_failed' | 'outcome_unknown'
): Promise<void> {
  expect(forgeResponseSchema.safeParse(response).success).toBe(true);
  expect(
    await runForgeMutationConformance(async () => response, metadata, [
      { name: request.op, request, expectedOutcome },
    ])
  ).toEqual([]);
}

describe('pr.view by number', () => {
  test('reads an open merge request with its author, times and no merge commit', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr() }]]);
    const response = await handleGitLabPrView(view(byNumber), gitlab.fetch, 'token');
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(value(response)).toEqual({
      pr: {
        schemaVersion: 1,
        repo,
        number: 7,
        url: 'https://gitlab.com/group/app/-/merge_requests/7',
        head: 'feat',
        base: 'main',
        is_draft: false,
        state: 'open',
        head_repo: repo,
        head_revision: HEAD,
        base_revision: BASE,
        maintainer_can_modify: null,
      },
      title: 'Add feature',
      body: 'Body',
      author: { host: 'gitlab.com', id: '9', login: 'ada', type: 'user' },
      timestamps: { created_at: '2026-11-01T10:00:00.000Z', merged_at: null, closed_at: null },
      merge_commit: null,
    });
  });

  test('a merged merge request carries the merge time and the commit it landed as', async () => {
    const merged = mr({
      state: 'merged',
      merged_at: '2026-11-03T10:00:00Z',
      merge_commit_sha: MERGED,
    });
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: merged }]]);
    const response = await handleGitLabPrView(view(byNumber), gitlab.fetch, 'token');
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(value(response)).toMatchObject({
      pr: { state: 'merged' },
      timestamps: { merged_at: '2026-11-03T10:00:00.000Z', closed_at: null },
      merge_commit: MERGED,
    });
  });

  test.each([
    ['a squash commit when there is no merge commit', { squash_commit_sha: 'd'.repeat(40) }, 'd'.repeat(40)],
    ['the head of a fast-forward merge without either', {}, HEAD],
  ])('a merged merge request lands as %s', async (_name, fields, commit) => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mr({ state: 'merged', merged_at: '2026-11-03T10:00:00Z', ...fields }) }],
    ]);
    expect(value(await handleGitLabPrView(view(byNumber), gitlab.fetch, 'token'))).toMatchObject({
      merge_commit: commit,
    });
  });

  test('a closed merge request carries its close time', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mr({ state: 'closed', closed_at: '2026-11-04T10:00:00Z' }) }],
    ]);
    const response = await handleGitLabPrView(view(byNumber), gitlab.fetch, 'token');
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(value(response)).toMatchObject({
      pr: { state: 'closed' },
      timestamps: { merged_at: null, closed_at: '2026-11-04T10:00:00.000Z' },
      merge_commit: null,
    });
  });

  test('an open merge request has no close time even when GitLab kept the one from before a reopen', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr({ closed_at: '2026-11-04T10:00:00Z' }) }]]);
    const response = await handleGitLabPrView(view(byNumber), gitlab.fetch, 'token');
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(value(response)?.timestamps).toMatchObject({ merged_at: null, closed_at: null });
  });

  test.each([
    ['merged', { state: 'merged', merged_at: null }],
    ['closed', { state: 'closed', closed_at: null }],
  ])('a %s merge request GitLab gives no time for reports no timestamps', async (_name, fields) => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr(fields) }]]);
    const response = await handleGitLabPrView(view(byNumber), gitlab.fetch, 'token');
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(value(response)).not.toHaveProperty('timestamps');
  });

  test('a draft is reported from the structured field, and the older field still answers', async () => {
    const draft = fakeGitLab([[`GET ${MR}`, { body: mr({ draft: true }) }]]);
    expect(value(await handleGitLabPrView(view(byNumber), draft.fetch, 'token'))?.pr.is_draft).toBe(true);
    const legacy = fakeGitLab([
      [`GET ${MR}`, { body: { ...mr({ work_in_progress: true }), draft: undefined } }],
    ]);
    expect(value(await handleGitLabPrView(view(byNumber), legacy.fetch, 'token'))?.pr.is_draft).toBe(true);
  });

  test('a fork merge request names the fork as its head repository', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mr({ source_project_id: 12 }) }],
      ['GET /projects/12', { body: { path_with_namespace: 'fork/app' } }],
    ]);
    expect(value(await handleGitLabPrView(view(byNumber), gitlab.fetch, 'token'))?.pr.head_repo).toEqual({
      host: 'gitlab.com',
      path: 'fork/app',
    });
  });

  test('a fork that cannot be read leaves the head repository unknown instead of failing the read', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr({ source_project_id: 12 }) }]]);
    const response = await handleGitLabPrView(view(byNumber), gitlab.fetch, 'token');
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(value(response)?.pr.head_repo).toBeNull();
  });

  test('a number that names no merge request is not found, never null', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { status: 404, body: { message: '404 Not found' } }]]);
    await expect(handleGitLabPrView(view(byNumber), gitlab.fetch, 'token')).rejects.toMatchObject({
      detail: { kind: 'not_found', status: 404 },
    });
  });
});

describe('pr.view by head', () => {
  const list = (rows: Json[]) => [`GET ${P}/merge_requests`, { body: rows }] as const;

  test('finds the one open merge request of the head and reads it again for the full record', async () => {
    const gitlab = fakeGitLab([list([mr()]), [`GET ${MR}`, { body: mr() }]]);
    const response = await handleGitLabPrView(view(byHead), gitlab.fetch, 'token');
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(value(response)?.pr).toMatchObject({ number: 7, head: 'feat', head_repo: repo });
    const query = gitlab.calls[0]?.query;
    expect(query?.get('source_branch')).toBe('feat');
    expect(query?.get('state')).toBe('opened');
    expect(query?.has('target_branch')).toBe(false);
    expect(gitlab.calls.map(call => `${call.method} ${call.path}`)).toEqual([
      `GET ${P}/merge_requests`,
      `GET ${MR}`,
    ]);
  });

  test('a base narrows the search to that target branch', async () => {
    const gitlab = fakeGitLab([list([mr()]), [`GET ${MR}`, { body: mr() }]]);
    await handleGitLabPrView(view({ ...byHead, base: 'release/x' }), gitlab.fetch, 'token');
    expect(gitlab.calls[0]?.query.get('target_branch')).toBe('release/x');
  });

  test('no open merge request is null, not an error', async () => {
    const gitlab = fakeGitLab([list([])]);
    const response = await handleGitLabPrView(view(byHead), gitlab.fetch, 'token');
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(value(response)).toBeNull();
  });

  test('more than one open merge request is a conflict', async () => {
    const gitlab = fakeGitLab([list([mr(), mr({ iid: 8 })])]);
    expect(await handleGitLabPrView(view(byHead), gitlab.fetch, 'token')).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
    });
  });

  test('reads every page of the list before judging how many match', async () => {
    const gitlab = fakeGitLab([
      [
        `GET ${P}/merge_requests`,
        call =>
          call.query.get('page') === '1'
            ? { body: [mr()], headers: { 'x-next-page': '2' } }
            : { body: [mr({ iid: 8 })], headers: { 'x-next-page': '' } },
      ],
    ]);
    expect(await handleGitLabPrView(view(byHead), gitlab.fetch, 'token')).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
    });
    expect(gitlab.calls).toHaveLength(2);
  });

  test("a branch of the same name in a fork is not the repository's own merge request", async () => {
    const fork = mr({ iid: 9, source_project_id: 12 });
    const gitlab = fakeGitLab([list([fork]), ['GET /projects/12', { body: { path_with_namespace: 'fork/app' } }]]);
    expect(value(await handleGitLabPrView(view(byHead), gitlab.fetch, 'token'))).toBeNull();
  });

  test('a fork head selects only the merge request from that fork', async () => {
    const own = mr();
    const fork = mr({ iid: 9, source_project_id: 12, web_url: 'https://gitlab.com/group/app/-/merge_requests/9' });
    const forkRepo = { host: 'gitlab.com', path: 'fork/app' };
    const gitlab = fakeGitLab([
      list([own, fork]),
      ['GET /projects/fork/app', { body: { id: 12, path_with_namespace: 'fork/app' } }],
      ['GET /projects/12', { body: { path_with_namespace: 'fork/app' } }],
      [`GET ${P}/merge_requests/9`, { body: fork }],
    ]);
    const response = await handleGitLabPrView(
      view({ ...byHead, headRepo: forkRepo }),
      gitlab.fetch,
      'token'
    );
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(value(response)?.pr).toMatchObject({ number: 9, head: 'feat', head_repo: forkRepo });
  });

  test('state any answers with the newest merge request of the head in any state', async () => {
    const newest = mr({
      iid: 9,
      state: 'merged',
      merged_at: '2026-11-03T10:00:00Z',
      merge_commit_sha: MERGED,
    });
    const gitlab = fakeGitLab([
      list([newest, mr({ iid: 3, state: 'closed', closed_at: '2026-10-01T10:00:00Z' })]),
      [`GET ${P}/merge_requests/9`, { body: newest }],
    ]);
    const response = await handleGitLabPrView(
      view({ ...byHead, state: 'any' }),
      gitlab.fetch,
      'token'
    );
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(value(response)).toMatchObject({ pr: { number: 9, state: 'merged' }, merge_commit: MERGED });
    const query = gitlab.calls[0]?.query;
    expect(query?.get('state')).toBe('all');
    expect(query?.get('order_by')).toBe('created_at');
    expect(query?.get('sort')).toBe('desc');
  });

  test('state any with no merge request is null', async () => {
    const gitlab = fakeGitLab([list([])]);
    expect(value(await handleGitLabPrView(view({ ...byHead, state: 'any' }), gitlab.fetch, 'token'))).toBeNull();
  });

  test('a head repository on another host is refused before any read', async () => {
    const gitlab = fakeGitLab([]);
    const response = await handleGitLabPrView(
      view({ ...byHead, headRepo: { host: 'gitlab.example.com', path: 'fork/app' } }),
      gitlab.fetch,
      'token'
    );
    expect(response).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(gitlab.calls).toEqual([]);
  });
});

describe('pr.create', () => {
  const create = {
    operationId: 'c',
    op: 'pr.create',
    repo,
    headRepo: repo,
    head: 'feat',
    headRevision: HEAD,
    base: 'main',
    title: 'Add feature',
    body: 'Body',
    draft: false,
  } satisfies Extract<ForgeMutationRequest, { op: 'pr.create' }>;

  /** GitLab answers a create with the merge request it made, whose head follows. */
  function creating(fields: Json = {}, readBack: Json | Json[] = fields) {
    const reads = Array.isArray(readBack) ? readBack : [readBack];
    return fakeGitLab([
      [`POST ${P}/merge_requests`, { status: 201, body: mr(fields) }],
      [`GET ${MR}`, reads.map(read => ({ body: mr(read) }))],
    ]);
  }

  test('creates a merge request from the head and reads it back', async () => {
    const gitlab = creating();
    const { ctx, phases } = context(gitlab);
    const response = await createMergeRequest(create, ctx);
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'pr.create', value: { outcome: 'applied', changed: true, pr: { number: 7 } } },
    });
    await conforms(create, response, 'applied');
    expect(gitlab.writes()).toHaveLength(1);
    expect(gitlab.writes()[0]?.body).toEqual({
      source_branch: 'feat',
      target_branch: 'main',
      title: 'Add feature',
      description: 'Body',
    });
    expect(phases).toEqual(['submitted', 'acknowledged']);
  });

  test('a draft is created with the title marker GitLab reads as a draft', async () => {
    const gitlab = creating({ title: 'Draft: Add feature', draft: true });
    const { ctx } = context(gitlab);
    const request = { ...create, draft: true };
    const response = await createMergeRequest(request, ctx);
    expect(gitlab.writes()[0]?.body).toMatchObject({ title: 'Draft: Add feature' });
    expect(response).toMatchObject({ ok: true, result: { value: { pr: { is_draft: true } } } });
    await conforms(request, response, 'applied');
  });

  test('a draft whose title already has a marker is not marked twice', async () => {
    const gitlab = creating({ title: '[Draft] Add feature', draft: true });
    const { ctx } = context(gitlab);
    const response = await createMergeRequest(
      { ...create, title: '[Draft] Add feature', draft: true },
      ctx
    );
    expect(gitlab.writes()[0]?.body).toMatchObject({ title: '[Draft] Add feature' });
    expect(response).toMatchObject({ ok: true });
  });

  test('a ready merge request whose title starts with a draft marker is refused before writing', async () => {
    const gitlab = creating();
    const { ctx, phases } = context(gitlab);
    const response = await createMergeRequest({ ...create, title: 'draft: Add feature' }, ctx);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_request' },
      mutation: { op: 'pr.create', outcome: 'refused' },
    });
    expect(gitlab.calls).toEqual([]);
    expect(phases).toEqual([]);
  });

  test('waits for the head GitLab computes after the create, and writes once', async () => {
    const gitlab = creating({}, [{ sha: null, diff_refs: null }, {}]);
    const { ctx, sleeps } = context(gitlab);
    const response = await createMergeRequest(create, ctx);
    expect(response).toMatchObject({ ok: true, result: { value: { outcome: 'applied' } } });
    expect(sleeps).toEqual([1_000]);
    expect(gitlab.writes()).toHaveLength(1);
  });

  test('a head that never appears is a verification failure carrying what was read', async () => {
    const gitlab = creating({}, [{ sha: null, diff_refs: null }]);
    const { ctx, sleeps } = context(gitlab);
    const response = await createMergeRequest(create, ctx);
    expect(response).toMatchObject({
      ok: false,
      mutation: {
        op: 'pr.create',
        outcome: 'verification_failed',
        leaveBehind: 'merge request 7 may exist',
        observed: { number: 7, head_revision: null },
      },
    });
    await conforms(create, response, 'verification_failed');
    expect(sleeps).toEqual([1_000, 2_000, 3_000, 4_000, 5_000]);
    expect(gitlab.writes()).toHaveLength(1);
  });

  test('a head that is not the one named is a verification failure, not a success', async () => {
    const moved = 'f'.repeat(40);
    const gitlab = creating({ sha: moved, diff_refs: { base_sha: BASE, head_sha: moved, start_sha: BASE } });
    const { ctx } = context(gitlab);
    const response = await createMergeRequest(create, ctx);
    expect(response).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed', observed: { head_revision: moved } },
    });
    await conforms(create, response, 'verification_failed');
  });

  test('a read-back that disagrees on the target branch is a verification failure', async () => {
    const gitlab = creating({}, { target_branch: 'release' });
    const { ctx } = context(gitlab);
    expect(await createMergeRequest(create, ctx)).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed' },
    });
  });

  test('a body that ends in a newline reads back as the trimmed description GitLab keeps', async () => {
    const gitlab = creating({ description: 'Body' });
    const { ctx } = context(gitlab);
    const request = { ...create, body: 'Body\r\n\n' };
    const response = await createMergeRequest(request, ctx);
    expect(response).toMatchObject({ ok: true, result: { value: { outcome: 'applied' } } });
    await conforms(request, response, 'applied');
    expect(gitlab.writes()[0]?.body).toMatchObject({ description: 'Body\r\n\n' });
  });

  test('a description GitLab keeps differently from what was sent is a verification failure', async () => {
    const gitlab = creating({ description: 'Something else' });
    const { ctx } = context(gitlab);
    expect(await createMergeRequest({ ...create, body: 'Body\n' }, ctx)).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed' },
    });
  });

  test('a description with a quick action line is refused before any call', async () => {
    const gitlab = creating();
    const { ctx, phases } = context(gitlab);
    const request = { ...create, body: 'Notes\n/draft\n' };
    const response = await createMergeRequest(request, ctx);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_request' },
      mutation: { op: 'pr.create', outcome: 'refused' },
    });
    await conforms(request, response, 'refused');
    expect(gitlab.calls).toEqual([]);
    expect(phases).toEqual([]);
  });

  test('a slash line inside a code fence is not a quick action', async () => {
    const body = 'Run:\n```\n/merge\n```';
    const gitlab = creating({ description: body });
    const { ctx } = context(gitlab);
    expect(await createMergeRequest({ ...create, body }, ctx)).toMatchObject({ ok: true });
  });

  test('a fork merge request is created through the fork, naming the target project', async () => {
    const forkRepo = { host: 'gitlab.com', path: 'fork/app' };
    const gitlab = fakeGitLab([
      [`GET ${P}`, { body: { id: 5, path_with_namespace: 'group/app' } }],
      ['POST /projects/fork/app/merge_requests', { status: 201, body: mr({ source_project_id: 12 }) }],
      [`GET ${MR}`, { body: mr({ source_project_id: 12 }) }],
      ['GET /projects/12', { body: { path_with_namespace: 'fork/app' } }],
    ]);
    const { ctx } = context(gitlab);
    const request = { ...create, headRepo: forkRepo };
    const response = await createMergeRequest(request, ctx);
    expect(gitlab.writes()).toHaveLength(1);
    expect(gitlab.writes()[0]?.body).toMatchObject({
      source_branch: 'feat',
      target_branch: 'main',
      target_project_id: 5,
    });
    expect(response).toMatchObject({
      ok: true,
      result: { value: { pr: { number: 7, head_repo: forkRepo } } },
    });
    await conforms(request, response, 'applied');
  });

  test('a fork on another host is refused before any call', async () => {
    const gitlab = creating();
    const { ctx, phases } = context(gitlab);
    const response = await createMergeRequest(
      { ...create, headRepo: { host: 'gitlab.example.com', path: 'fork/app' } },
      ctx
    );
    expect(response).toMatchObject({ ok: false, mutation: { outcome: 'refused' } });
    expect(gitlab.calls).toEqual([]);
    expect(phases).toEqual([]);
  });

  test('an existing open merge request for the head is GitLab refusing, before acknowledgement', async () => {
    const gitlab = fakeGitLab([
      [
        `POST ${P}/merge_requests`,
        { status: 409, body: { message: ['Another open merge request already exists for this source branch: !3'] } },
      ],
    ]);
    const { ctx, phases } = context(gitlab);
    await expect(createMergeRequest(create, ctx)).rejects.toMatchObject({
      detail: { kind: 'conflict', status: 409 },
      definitiveRefusal: true,
    });
    expect(phases).toEqual(['submitted']);
  });

  test('a create answered with something that is not a merge request may have left one behind', async () => {
    const gitlab = fakeGitLab([[`POST ${P}/merge_requests`, { status: 201, body: { nope: true } }]]);
    const { ctx } = context(gitlab);
    expect(await createMergeRequest(create, ctx)).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed', leaveBehind: 'a merge request may exist' },
    });
  });

  test('a read-back that cannot run keeps the forge error and what may remain', async () => {
    const gitlab = fakeGitLab([
      [`POST ${P}/merge_requests`, { status: 201, body: mr() }],
      [`GET ${MR}`, { status: 502, body: { message: 'bad gateway' } }],
    ]);
    const { ctx } = context(gitlab);
    const response = await createMergeRequest(create, ctx);
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(response.ok ? '' : response.error.message).toContain('could not be read back');
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'unavailable', status: 502 },
      mutation: { outcome: 'verification_failed', leaveBehind: 'merge request 7 may exist' },
    });
  });
});

describe('pr.edit-body', () => {
  const edit = {
    operationId: 'e',
    op: 'pr.edit-body',
    ref: { repo, number: 7 },
    body: 'New body',
  } satisfies Extract<ForgeMutationRequest, { op: 'pr.edit-body' }>;

  test('replaces the description and reads it back', async () => {
    const live = liveMergeRequest(mr(), (current, patch) => ({ ...current, ...patch }));
    const gitlab = fakeGitLab(live.routes);
    const { ctx, phases } = context(gitlab);
    const response = await editMergeRequestBody(edit, ctx);
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'pr.edit-body', value: { outcome: 'applied', changed: true } },
    });
    await conforms(edit, response, 'applied');
    expect(gitlab.writes().map(call => call.body)).toEqual([{ description: 'New body' }]);
    expect(phases).toEqual(['submitted', 'acknowledged']);
  });

  test('a body that ends in a newline is saved trimmed, and still reports the sent body digest', async () => {
    const live = liveMergeRequest(mr(), (current, patch) => ({
      ...current,
      description: String(patch.description).replaceAll('\r', '').trimEnd(),
    }));
    const gitlab = fakeGitLab(live.routes);
    const { ctx } = context(gitlab);
    const request = { ...edit, body: 'New body\r\nline two\n\n' };
    const response = await editMergeRequestBody(request, ctx);
    expect(response).toMatchObject({
      ok: true,
      result: { value: { outcome: 'applied', changed: true, bodyDigest: contentDigest(request.body) } },
    });
    await conforms(request, response, 'applied');
    expect(live.state.current.description).toBe('New body\nline two');
  });

  test('a body GitLab already holds in its saved form is not written', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr({ description: 'New body' }) }]]);
    const { ctx, phases } = context(gitlab);
    const request = { ...edit, body: 'New body\n' };
    const response = await editMergeRequestBody(request, ctx);
    expect(response).toMatchObject({
      ok: true,
      result: { value: { changed: false, bodyDigest: contentDigest(request.body) } },
    });
    await conforms(request, response, 'applied');
    expect(gitlab.writes()).toEqual([]);
    expect(phases).toEqual([]);
  });

  test('a description with a quick action line is refused before any call', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr() }]]);
    const { ctx, phases } = context(gitlab);
    const request = { ...edit, body: 'Notes\n/merge\n' };
    const response = await editMergeRequestBody(request, ctx);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_request' },
      mutation: { op: 'pr.edit-body', outcome: 'refused' },
    });
    await conforms(request, response, 'refused');
    expect(gitlab.calls).toEqual([]);
    expect(phases).toEqual([]);
  });

  test('a slash line inside a code fence is written, since GitLab leaves it alone', async () => {
    const body = '~~~\n/close\n~~~';
    const live = liveMergeRequest(mr(), (current, patch) => ({ ...current, ...patch }));
    const gitlab = fakeGitLab(live.routes);
    const { ctx } = context(gitlab);
    expect(await editMergeRequestBody({ ...edit, body }, ctx)).toMatchObject({
      ok: true,
      result: { value: { changed: true } },
    });
  });

  test('a body GitLab already holds is not written', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr({ description: 'New body' }) }]]);
    const { ctx, phases } = context(gitlab);
    const response = await editMergeRequestBody(edit, ctx);
    expect(response).toMatchObject({ ok: true, result: { value: { changed: false } } });
    await conforms(edit, response, 'applied');
    expect(gitlab.writes()).toEqual([]);
    expect(phases).toEqual([]);
  });

  test('an absent description is an empty body', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr({ description: null }) }]]);
    const { ctx } = context(gitlab);
    const response = await editMergeRequestBody({ ...edit, body: '' }, ctx);
    expect(response).toMatchObject({ ok: true, result: { value: { changed: false } } });
    expect(gitlab.writes()).toEqual([]);
  });

  test('a description that reads back different is a verification failure', async () => {
    const live = liveMergeRequest(mr(), current => current);
    const gitlab = fakeGitLab(live.routes);
    const { ctx } = context(gitlab);
    const response = await editMergeRequestBody(edit, ctx);
    expect(response).toMatchObject({
      ok: false,
      mutation: { op: 'pr.edit-body', outcome: 'verification_failed', observed: { number: 7 } },
    });
    await conforms(edit, response, 'verification_failed');
  });

  test('GitLab refusing the write is a definitive refusal, not an unknown outcome', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mr() }],
      [`PUT ${MR}`, { status: 403, body: { message: '403 Forbidden' } }],
    ]);
    const { ctx, phases } = context(gitlab);
    await expect(editMergeRequestBody(edit, ctx)).rejects.toMatchObject({
      detail: { kind: 'authorization', status: 403 },
      definitiveRefusal: true,
    });
    expect(phases).toEqual(['submitted']);
  });
});

describe('pr.ready and pr.draft', () => {
  const ready = { operationId: 'r', op: 'pr.ready', ref: { repo, number: 7 } } satisfies Extract<
    ForgeMutationRequest,
    { op: 'pr.ready' }
  >;
  const draft = { operationId: 'd', op: 'pr.draft', ref: { repo, number: 7 } } satisfies Extract<
    ForgeMutationRequest,
    { op: 'pr.draft' }
  >;
  const drafted = (title = 'Draft: Add feature') => mr({ title, draft: true });

  test('marking ready removes the title marker and reads the draft flag back', async () => {
    const live = liveMergeRequest(drafted(), withTitle);
    const gitlab = fakeGitLab(live.routes);
    const { ctx, phases } = context(gitlab);
    const response = await setDraftState(ready, ctx);
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'pr.ready', value: { outcome: 'applied', changed: true, pr: { is_draft: false } } },
    });
    await conforms(ready, response, 'applied');
    expect(gitlab.writes().map(call => call.body)).toEqual([{ title: 'Add feature' }]);
    expect(phases).toEqual(['submitted', 'acknowledged']);
  });

  test('every leading marker is removed, in any case', async () => {
    const live = liveMergeRequest(drafted('[DRAFT] (draft)  Draft: Add feature'), withTitle);
    const gitlab = fakeGitLab(live.routes);
    const { ctx } = context(gitlab);
    expect(await setDraftState(ready, ctx)).toMatchObject({ ok: true });
    expect(gitlab.writes().map(call => call.body)).toEqual([{ title: 'Add feature' }]);
  });

  test('converting to draft prefixes the title', async () => {
    const live = liveMergeRequest(mr(), withTitle);
    const gitlab = fakeGitLab(live.routes);
    const { ctx } = context(gitlab);
    const response = await setDraftState(draft, ctx);
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'pr.draft', value: { changed: true, pr: { is_draft: true } } },
    });
    await conforms(draft, response, 'applied');
    expect(gitlab.writes().map(call => call.body)).toEqual([{ title: 'Draft: Add feature' }]);
  });

  test.each([
    ['ready', ready, mr()],
    ['draft', draft, drafted()],
  ] as const)('a merge request already %s is not written', async (_name, request, current) => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: current }]]);
    const { ctx, phases } = context(gitlab);
    const response = await setDraftState(request, ctx);
    expect(response).toMatchObject({ ok: true, result: { value: { changed: false } } });
    await conforms(request, response, 'applied');
    expect(gitlab.writes()).toEqual([]);
    expect(phases).toEqual([]);
  });

  test.each([
    ['merged', { state: 'merged', merged_at: '2026-11-03T10:00:00Z' }],
    ['closed', { state: 'closed', closed_at: '2026-11-04T10:00:00Z' }],
  ])('a %s merge request cannot change draft state and is not written', async (state, fields) => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr({ draft: true, ...fields }) }]]);
    const { ctx } = context(gitlab);
    for (const request of [ready, draft]) {
      const response = await setDraftState(request, ctx);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'conflict' },
        mutation: { op: request.op, outcome: 'refused', observed: { state } },
      });
      await conforms(request, response, 'refused');
    }
    expect(gitlab.writes()).toEqual([]);
  });

  test('a draft whose title has no marker to remove is refused rather than rewritten blindly', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr({ draft: true }) }]]);
    const { ctx } = context(gitlab);
    expect(await setDraftState(ready, ctx)).toMatchObject({
      ok: false,
      mutation: { outcome: 'refused', observed: { is_draft: true } },
    });
    expect(gitlab.writes()).toEqual([]);
  });

  test('a title that is nothing but the marker is refused rather than emptied', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: drafted('Draft:') }]]);
    const { ctx } = context(gitlab);
    expect(await setDraftState(ready, ctx)).toMatchObject({
      ok: false,
      mutation: { outcome: 'refused' },
    });
    expect(gitlab.writes()).toEqual([]);
  });

  test("the title is written against the version that was read, so a concurrent edit refuses", async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: { ...drafted(), lock_version: 4 } }],
      [`PUT ${MR}`, { status: 409, body: { message: '409 Conflict' } }],
    ]);
    const { ctx } = context(gitlab);
    await expect(setDraftState(ready, ctx)).rejects.toMatchObject({
      detail: { kind: 'conflict' },
      definitiveRefusal: true,
    });
    expect(gitlab.writes().map(call => call.body)).toEqual([{ title: 'Add feature', lock_version: 4 }]);
  });

  test('a flag that does not change is a verification failure carrying the record read', async () => {
    const live = liveMergeRequest(drafted(), current => current);
    const gitlab = fakeGitLab(live.routes);
    const { ctx } = context(gitlab);
    const response = await setDraftState(ready, ctx);
    expect(response).toMatchObject({
      ok: false,
      mutation: { op: 'pr.ready', outcome: 'verification_failed', observed: { is_draft: true } },
    });
    await conforms(ready, response, 'verification_failed');
  });
});

describe('pr.close', () => {
  const close = { operationId: 'x', op: 'pr.close', ref: { repo, number: 7 } } satisfies Extract<
    ForgeMutationRequest,
    { op: 'pr.close' }
  >;

  test('closes with one state event and reads the state back', async () => {
    const live = liveMergeRequest(mr(), (current, patch) => ({
      ...current,
      state: patch.state_event === 'close' ? 'closed' : current.state,
      closed_at: '2026-11-04T10:00:00Z',
    }));
    const gitlab = fakeGitLab(live.routes);
    const { ctx, phases } = context(gitlab);
    const response = await closeMergeRequest(close, ctx);
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'pr.close', value: { outcome: 'applied', changed: true, pr: { state: 'closed' } } },
    });
    await conforms(close, response, 'applied');
    expect(gitlab.writes().map(call => call.body)).toEqual([{ state_event: 'close' }]);
    expect(phases).toEqual(['submitted', 'acknowledged']);
  });

  test('an already closed merge request is not written', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr({ state: 'closed', closed_at: '2026-11-04T10:00:00Z' }) }]]);
    const { ctx, phases } = context(gitlab);
    const response = await closeMergeRequest(close, ctx);
    expect(response).toMatchObject({ ok: true, result: { value: { changed: false } } });
    await conforms(close, response, 'applied');
    expect(gitlab.writes()).toEqual([]);
    expect(phases).toEqual([]);
  });

  test('a merged merge request is refused with the record observed', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr({ state: 'merged', merged_at: '2026-11-03T10:00:00Z' }) }]]);
    const { ctx } = context(gitlab);
    const response = await closeMergeRequest(close, ctx);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { op: 'pr.close', outcome: 'refused', observed: { state: 'merged' } },
    });
    await conforms(close, response, 'refused');
    expect(gitlab.writes()).toEqual([]);
  });

  test('a merge that raced the close cannot pass as closed', async () => {
    const live = liveMergeRequest(mr(), current => ({
      ...current,
      state: 'merged',
      merged_at: '2026-11-04T10:00:00Z',
    }));
    const gitlab = fakeGitLab(live.routes);
    const { ctx } = context(gitlab);
    const response = await closeMergeRequest(close, ctx);
    expect(response).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed', observed: { state: 'merged' } },
    });
    await conforms(close, response, 'verification_failed');
  });

  test('GitLab refusing the close is a definitive refusal', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mr() }],
      [`PUT ${MR}`, { status: 403, body: { message: '403 Forbidden' } }],
    ]);
    const { ctx, phases } = context(gitlab);
    await expect(closeMergeRequest(close, ctx)).rejects.toMatchObject({
      detail: { kind: 'authorization' },
      definitiveRefusal: true,
    });
    expect(phases).toEqual(['submitted']);
  });

  test('a lost answer after submission is not a definitive refusal', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mr() }],
      [`PUT ${MR}`, { status: 502, body: { message: 'bad gateway' } }],
    ]);
    const { ctx, phases } = context(gitlab);
    await expect(closeMergeRequest(close, ctx)).rejects.toMatchObject({
      detail: { kind: 'unavailable' },
      definitiveRefusal: false,
    });
    expect(phases).toEqual(['submitted']);
  });
});

describe('through the plugin dispatcher', () => {
  const options = (gitlab: FakeGitLab) => ({
    token: 'token',
    fetch: gitlab.fetch,
    sleep: async () => {},
  });
  const close = { operationId: 'x', op: 'pr.close', ref: { repo, number: 7 } } satisfies Extract<
    ForgeMutationRequest,
    { op: 'pr.close' }
  >;

  test('GitLab refusing a write before acknowledgement is a refusal with its evidence', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mr() }],
      [`PUT ${MR}`, { status: 403, body: { message: '403 Forbidden' } }],
    ]);
    const response = await handleGitLabOperation(close, options(gitlab));
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'authorization' },
      mutation: { op: 'pr.close', outcome: 'refused' },
    });
    await conforms(close, response, 'refused');
  });

  test('a write whose answer was lost is an unknown outcome to reconcile', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mr() }],
      [`PUT ${MR}`, { status: 502, body: { message: 'bad gateway' } }],
    ]);
    const response = await handleGitLabOperation(close, options(gitlab));
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'unavailable' },
      mutation: { op: 'pr.close', outcome: 'outcome_unknown' },
    });
    await conforms(close, response, 'outcome_unknown');
  });

  test('an existing merge request for the head is refused before acknowledgement', async () => {
    const create = {
      operationId: 'c',
      op: 'pr.create',
      repo,
      headRepo: repo,
      head: 'feat',
      headRevision: HEAD,
      base: 'main',
      title: 'Add feature',
      body: 'Body',
      draft: false,
    } satisfies Extract<ForgeMutationRequest, { op: 'pr.create' }>;
    const gitlab = fakeGitLab([
      [`POST ${P}/merge_requests`, { status: 409, body: { message: 'Another open merge request exists' } }],
    ]);
    const response = await handleGitLabOperation(create, options(gitlab));
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { op: 'pr.create', outcome: 'refused' },
    });
    await conforms(create, response, 'refused');
  });

  test('a read of a number that does not exist fails with not_found and no mutation evidence', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { status: 404, body: { message: '404 Not found' } }]]);
    const response = await handleGitLabOperation(view(byNumber), options(gitlab));
    expect(response).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(response.ok ? undefined : response.mutation).toBeUndefined();
  });

  test('pr.view answers through the read dispatcher, and the plugin declares the any-state selector', async () => {
    const gitlab = fakeGitLab([
      [`GET ${P}/merge_requests`, { body: [] }],
    ]);
    const response = await handleGitLabOperation(
      view({ ...byHead, state: 'any' }),
      options(gitlab)
    );
    expect(response).toMatchObject({ ok: true, result: { op: 'pr.view', value: null } });
    expect(gitlabPluginMetadata.capabilities).toContain('pr.view:any-state');
  });
});
