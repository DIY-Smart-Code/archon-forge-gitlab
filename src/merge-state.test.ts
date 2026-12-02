import { describe, expect, test } from 'bun:test';
import { forgeResponseSchema, type ForgeRequest, type ForgeResponse } from '@archon/forge/operations';
import { handleGitLabPrMergeState } from './merge-state';
import { fakeGitLab, repo } from './test-support';

const P = '/projects/group/app';
const MR = `${P}/merge_requests/7`;
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const LANDED = 'c'.repeat(40);
const ref = { repo, number: 7 };

type Json = Record<string, unknown>;

const request = { operationId: 'm', op: 'pr.merge-state', ref } satisfies Extract<
  ForgeRequest,
  { op: 'pr.merge-state' }
>;

function mr(overrides: Json = {}): Json {
  return {
    id: 100,
    iid: 7,
    project_id: 5,
    title: 'Add feature',
    description: '',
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
    web_url: 'https://gitlab.com/group/app/-/merge_requests/7',
    author: null,
    created_at: '2026-11-01T10:00:00.000Z',
    updated_at: '2026-11-02T10:00:00.000Z',
    detailed_merge_status: 'mergeable',
    merge_status: 'can_be_merged',
    has_conflicts: false,
    ...overrides,
  };
}

/** GitLab with the merge request, its target branch at BASE, and `behind` target commits the head lacks. */
function gitlabWith(overrides: Json = {}, behind = 0) {
  return fakeGitLab([
    [`GET ${MR}`, { body: mr(overrides) }],
    [`GET ${P}/repository/branches/main`, { body: { name: 'main', commit: { id: BASE } } }],
    [
      `GET ${P}/repository/compare`,
      {
        body: {
          commits: Array.from({ length: behind }, (_, index) => ({
            id: String(index).padEnd(40, 'd'),
          })),
          diffs: [],
        },
      },
    ],
  ]);
}

async function read(gitlab: ReturnType<typeof fakeGitLab>): Promise<ForgeResponse> {
  const response = await handleGitLabPrMergeState(request, gitlab.fetch, 'token');
  expect(forgeResponseSchema.safeParse(response).success).toBe(true);
  return response;
}

function mergeable(response: ForgeResponse): string | undefined {
  return response.ok && response.result.op === 'pr.merge-state'
    ? response.result.value.mergeable
    : undefined;
}

describe('pr.merge-state', () => {
  test('reports the head, the target branch and how far behind it the head is', async () => {
    const gitlab = gitlabWith({}, 3);
    expect(await read(gitlab)).toEqual({
      operationId: 'm',
      ok: true,
      result: {
        op: 'pr.merge-state',
        value: {
          ref,
          head_revision: HEAD,
          base_branch: 'main',
          base_revision: BASE,
          behind: 3,
          mergeable: 'clean',
          merge_commit: null,
        },
      },
    });
    // The commits of the target the head lacks: from the head, to the target tip.
    const compare = gitlab.calls.find(call => call.path === `${P}/repository/compare`);
    expect(compare?.query.get('from')).toBe(HEAD);
    expect(compare?.query.get('to')).toBe(BASE);
  });

  test("compares against the merge request's own target branch, not the default branch", async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mr({ target_branch: 'release/x' }) }],
      [
        `GET ${P}/repository/branches/release/x`,
        { body: { name: 'release/x', commit: { id: 'e'.repeat(40) } } },
      ],
      [`GET ${P}/repository/compare`, { body: { commits: [{ id: '1'.repeat(40) }], diffs: [] } }],
    ]);
    const response = await read(gitlab);
    expect(response).toMatchObject({
      ok: true,
      result: { value: { base_branch: 'release/x', base_revision: 'e'.repeat(40), behind: 1 } },
    });
    expect(gitlab.calls.some(call => call.path.endsWith('/repository/branches/main'))).toBe(false);
    expect(gitlab.calls.find(call => call.path.endsWith('/compare'))?.query.get('to')).toBe('e'.repeat(40));
  });

  test('a head at the tip of the target is not compared', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mr() }],
      [`GET ${P}/repository/branches/main`, { body: { name: 'main', commit: { id: HEAD } } }],
    ]);
    expect(await read(gitlab)).toMatchObject({ ok: true, result: { value: { behind: 0 } } });
    expect(gitlab.calls.some(call => call.path.endsWith('/compare'))).toBe(false);
  });

  test('a merged merge request carries the commit it landed as', async () => {
    const response = await read(
      gitlabWith({ state: 'merged', merge_commit_sha: LANDED, detailed_merge_status: 'not_open' }, 2)
    );
    expect(response).toMatchObject({
      ok: true,
      result: { value: { merge_commit: LANDED, mergeable: 'clean' } },
    });
  });

  test('a merged fast-forward merge lands the head itself', async () => {
    expect(await read(gitlabWith({ state: 'merged', detailed_merge_status: 'not_open' }))).toMatchObject({
      ok: true,
      result: { value: { merge_commit: HEAD } },
    });
  });

  test.each([
    ['mergeable', { detailed_merge_status: 'mergeable', merge_status: 'can_be_merged', has_conflicts: false }, 'clean'],
    ['conflicts flagged by GitLab', { detailed_merge_status: 'conflict', merge_status: 'cannot_be_merged', has_conflicts: true }, 'conflict'],
    ['the detailed status alone', { detailed_merge_status: 'conflict', merge_status: undefined, has_conflicts: undefined }, 'conflict'],
    ['the legacy status alone', { detailed_merge_status: undefined, merge_status: 'cannot_be_merged', has_conflicts: undefined }, 'conflict'],
    ['a draft that conflicts', { detailed_merge_status: 'draft_status', merge_status: 'cannot_be_merged', has_conflicts: true }, 'conflict'],
    ['a draft that does not conflict', { detailed_merge_status: 'draft_status', merge_status: 'can_be_merged' }, 'clean'],
    ['a running pipeline', { detailed_merge_status: 'ci_still_running', merge_status: 'can_be_merged' }, 'clean'],
    ['a missing approval', { detailed_merge_status: 'not_approved', merge_status: 'can_be_merged' }, 'clean'],
    ['a branch that needs a rebase but does not conflict', { detailed_merge_status: 'need_rebase', merge_status: 'can_be_merged' }, 'clean'],
    ['a check still running', { detailed_merge_status: 'checking', merge_status: 'checking', has_conflicts: false }, 'unknown'],
    ['a check not yet started', { detailed_merge_status: 'unchecked', merge_status: 'unchecked' }, 'unknown'],
    ['a diff still being prepared', { detailed_merge_status: 'preparing', merge_status: 'unchecked' }, 'unknown'],
    ['a recheck in the legacy status', { detailed_merge_status: 'ci_must_pass', merge_status: 'cannot_be_merged_recheck' }, 'unknown'],
    ['no status at all', { detailed_merge_status: undefined, merge_status: undefined, has_conflicts: undefined }, 'unknown'],
    ['a status GitLab added later', { detailed_merge_status: 'something_new', merge_status: undefined }, 'unknown'],
  ] as const)('reads %s as %s', async (_name, fields, expected) => {
    expect(mergeable(await read(gitlabWith(fields)))).toBe(expected);
  });

  test('a merged merge request does not conflict whatever GitLab last checked', async () => {
    expect(
      mergeable(
        await read(gitlabWith({ state: 'merged', detailed_merge_status: 'not_open', merge_status: 'unchecked', has_conflicts: false }))
      )
    ).toBe('clean');
  });

  test('a target branch that was deleted is not found and names the branch', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mr({ target_branch: 'gone' }) }],
      [`GET ${P}/repository/branches/gone`, { status: 404, body: { message: '404 Branch Not Found' } }],
    ]);
    const failure = await handleGitLabPrMergeState(request, gitlab.fetch, 'token').catch(
      (cause: unknown) => cause
    );
    expect(failure).toMatchObject({ detail: { kind: 'not_found', status: 404 } });
    expect((failure as { detail: { message: string } }).detail.message).toContain('gone');
  });

  test('a merge request without a head yet is a temporary failure, never a guessed answer', async () => {
    const gitlab = gitlabWith({ sha: null, diff_refs: null });
    await expect(handleGitLabPrMergeState(request, gitlab.fetch, 'token')).rejects.toMatchObject({
      detail: { kind: 'unavailable' },
    });
    expect(gitlab.calls).toHaveLength(1);
  });

  test('a merge request that does not exist is not found', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { status: 404, body: { message: '404 Not found' } }]]);
    await expect(handleGitLabPrMergeState(request, gitlab.fetch, 'token')).rejects.toMatchObject({
      detail: { kind: 'not_found' },
    });
  });

  test('a compare that fails is a failure, never a guessed zero', async () => {
    const failing = fakeGitLab([
      [`GET ${MR}`, { body: mr() }],
      [`GET ${P}/repository/branches/main`, { body: { name: 'main', commit: { id: BASE } } }],
      [`GET ${P}/repository/compare`, { status: 503, body: { message: 'timed out' } }],
    ]);
    await expect(handleGitLabPrMergeState(request, failing.fetch, 'token')).rejects.toMatchObject({
      detail: { kind: 'unavailable' },
    });
  });
});
