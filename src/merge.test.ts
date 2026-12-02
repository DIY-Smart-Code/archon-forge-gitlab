import { describe, expect, test } from 'bun:test';
import { runForgeMutationConformance } from '@archon/forge/conformance';
import {
  forgeResponseSchema,
  type ForgeMutationRequest,
  type ForgeResponse,
  type PluginMetadata,
} from '@archon/forge/operations';
import type { WriteContext } from './lifecycle';
import { mergeMergeRequest } from './merge';
import { gitlabPluginMetadata, handleGitLabOperation } from './operations';
import { fakeGitLab, repo, type FakeGitLab, type Reply } from './test-support';

const P = '/projects/group/app';
const MR = `${P}/merge_requests/7`;
const MERGE = `${MR}/merge`;
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const LANDED = 'c'.repeat(40);
const MERGED_AT = '2026-11-03T10:00:00.000Z';
const PARENTS = [BASE, HEAD];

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
    author: { id: 9, username: 'ada', bot: false },
    created_at: '2026-11-01T10:00:00.000Z',
    updated_at: '2026-11-02T10:00:00.000Z',
    merged_at: null,
    closed_at: null,
    ...overrides,
  };
}

const merged = (overrides: Json = {}) =>
  mr({ state: 'merged', merged_at: MERGED_AT, merge_commit_sha: LANDED, ...overrides });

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

const request = {
  operationId: 'm',
  op: 'pr.merge',
  ref: { repo, number: 7 },
  method: 'squash',
  conditions: { head: HEAD },
} satisfies Extract<ForgeMutationRequest, { op: 'pr.merge' }>;

/** The project's merge settings, which the merge reads before it writes. */
const projectWith = (squash_option: string) =>
  [`GET ${P}`, { body: { id: 5, path_with_namespace: 'group/app', squash_option } }] as const;
const projectRoute = projectWith('default_off');

const commitRoute = [
  `GET ${P}/repository/commits/${LANDED}`,
  { body: { id: LANDED, parent_ids: PARENTS } },
] as const;

/**
 * GitLab before and after a merge: reads answer `before` until the merge is accepted, then the
 * states of `after` in turn (the last one repeats), as GitLab's background merge job would show.
 */
function merging(
  after: Json[],
  extra: Array<readonly [string, Reply]> = [commitRoute],
  project: readonly [string, Reply] = projectRoute
) {
  const state = { accepted: false, reads: 0 };
  const gitlab = fakeGitLab([
    project,
    [
      `GET ${MR}`,
      (): Reply => {
        if (!state.accepted) return { body: mr() };
        const read = after[Math.min(state.reads, after.length - 1)];
        state.reads += 1;
        return { body: read };
      },
    ],
    [
      `PUT ${MERGE}`,
      (): Reply => {
        state.accepted = true;
        return { body: mr() };
      },
    ],
    ...extra,
  ]);
  return gitlab;
}

async function conforms(
  response: ForgeResponse,
  expectedOutcome: 'applied' | 'refused' | 'verification_failed' | 'outcome_unknown',
  merge: ForgeMutationRequest = request
): Promise<void> {
  expect(forgeResponseSchema.safeParse(response).success).toBe(true);
  expect(
    await runForgeMutationConformance(async () => response, metadata, [
      { name: 'pr.merge', request: merge, expectedOutcome },
    ])
  ).toEqual([]);
}

describe('pr.merge', () => {
  test.each([
    ['merge', false],
    ['squash', true],
  ] as const)(
    'merges with %s at the approved head, then reads ordered landed evidence',
    async (method, squash) => {
      const gitlab = merging([merged()]);
      const { ctx, phases, sleeps } = context(gitlab);
      const merge = { ...request, method };
      const response = await mergeMergeRequest(merge, ctx);
      expect(response).toEqual({
        operationId: 'm',
        ok: true,
        result: {
          op: 'pr.merge',
          value: {
            target: merge.ref,
            outcome: 'applied',
            changed: true,
            pr: expect.objectContaining({ number: 7, state: 'merged', head_revision: HEAD }),
            method,
            conditions: { head: HEAD },
            enforcedConditions: ['head'],
            landed: { commit: LANDED, tree: null, parents: PARENTS },
            merged_at: MERGED_AT,
          },
        },
      });
      await conforms(response, 'applied', merge);
      // The head is enforced by GitLab itself, in the one write.
      expect(gitlab.writes().map(call => call.body)).toEqual([{ sha: HEAD, squash }]);
      expect(phases).toEqual(['submitted', 'acknowledged']);
      expect(sleeps).toEqual([]);
    }
  );

  test('waits for the background merge GitLab runs after accepting the request', async () => {
    const gitlab = merging([mr(), mr({ state: 'locked' }), merged()]);
    const { ctx, sleeps } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({ ok: true, result: { value: { outcome: 'applied' } } });
    await conforms(response, 'applied');
    expect(sleeps).toEqual([1_000, 2_000]);
    expect(gitlab.writes()).toHaveLength(1);
  });

  test('a merge that never shows up in the time waited is unverified and may still complete', async () => {
    const gitlab = merging([mr({ merge_error: 'Pipeline failed' })]);
    const { ctx, sleeps } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response.ok ? '' : response.error.message).toContain('Pipeline failed');
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_response' },
      mutation: {
        op: 'pr.merge',
        outcome: 'verification_failed',
        leaveBehind: 'the merge request may be merged',
        observed: { number: 7, state: 'open' },
        merge: { method: 'squash', conditions: { head: HEAD } },
      },
    });
    expect(response.ok ? undefined : response.mutation?.merge).not.toHaveProperty('landed');
    await conforms(response, 'verification_failed');
    expect(sleeps).toEqual([1_000, 2_000, 3_000, 4_000, 5_000]);
    expect(gitlab.writes()).toHaveLength(1);
  });

  test('a merge request closed instead of merged is a verification failure', async () => {
    const gitlab = merging([mr({ state: 'closed', closed_at: '2026-11-04T10:00:00Z' })]);
    const { ctx } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed', observed: { state: 'closed' } },
    });
    await conforms(response, 'verification_failed');
  });

  test('a head that is not the approved one after the merge is a verification failure with the landed commit', async () => {
    const other = 'f'.repeat(40);
    const gitlab = merging([merged({ sha: other, diff_refs: { base_sha: BASE, head_sha: other, start_sha: BASE } })]);
    const { ctx } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({
      ok: false,
      mutation: {
        outcome: 'verification_failed',
        merge: { landed: { commit: LANDED, tree: null, parents: null } },
      },
    });
    await conforms(response, 'verification_failed');
  });

  test('lands as the squash commit when there is no merge commit', async () => {
    const squash = 'd'.repeat(40);
    const gitlab = merging([merged({ merge_commit_sha: null, squash_commit_sha: squash })], [
      [`GET ${P}/repository/commits/${squash}`, { body: { id: squash, parent_ids: [BASE] } }],
    ]);
    const { ctx } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({
      ok: true,
      result: { value: { landed: { commit: squash, parents: [BASE] } } },
    });
    await conforms(response, 'applied');
  });

  test('a fast-forward merge lands the head itself', async () => {
    const gitlab = merging([merged({ merge_commit_sha: null })], [
      [`GET ${P}/repository/commits/${HEAD}`, { body: { id: HEAD, parent_ids: [BASE] } }],
    ]);
    const { ctx } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({
      ok: true,
      result: { value: { landed: { commit: HEAD, parents: [BASE] } } },
    });
    await conforms(response, 'applied');
  });

  test('a landed commit that cannot be read leaves its parents explicitly unknown', async () => {
    const gitlab = merging([merged()], [
      [`GET ${P}/repository/commits/${LANDED}`, { status: 500, body: { message: 'oops' } }],
    ]);
    const { ctx } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({
      ok: true,
      result: { value: { landed: { commit: LANDED, tree: null, parents: null }, merged_at: MERGED_AT } },
    });
    await conforms(response, 'applied');
  });

  test('a landed commit that is not the one named is a verification failure', async () => {
    const gitlab = merging([merged()], [
      [`GET ${P}/repository/commits/${LANDED}`, { body: { id: 'e'.repeat(40), parent_ids: [] } }],
    ]);
    const { ctx } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({
      ok: false,
      mutation: {
        outcome: 'verification_failed',
        leaveBehind: 'the merge request is merged',
        merge: { landed: { commit: LANDED } },
      },
    });
    await conforms(response, 'verification_failed');
  });

  test('a merge time GitLab does not report is not supplied', async () => {
    const gitlab = merging([merged({ merged_at: null })]);
    const { ctx } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({ ok: true, result: { value: { outcome: 'applied' } } });
    expect(response.ok ? response.result.value : undefined).not.toHaveProperty('merged_at');
  });

  test('a read-back that cannot run keeps the forge error and says the merge may be done', async () => {
    const state = { accepted: false };
    const gitlab = fakeGitLab([
      projectRoute,
      [
        `GET ${MR}`,
        (): Reply =>
          state.accepted ? { status: 503, body: { message: 'down' } } : { body: mr() },
      ],
      [
        `PUT ${MERGE}`,
        (): Reply => {
          state.accepted = true;
          return { body: mr() };
        },
      ],
    ]);
    const { ctx } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'unavailable' },
      mutation: { outcome: 'verification_failed', leaveBehind: 'the merge request may be merged' },
    });
  });

  test('waits for the head of a merge request GitLab has not finished preparing', async () => {
    const state = { reads: 0, accepted: false };
    const gitlab = fakeGitLab([
      projectRoute,
      [
        `GET ${MR}`,
        (): Reply => {
          state.reads += 1;
          if (state.accepted) return { body: merged() };
          return { body: state.reads === 1 ? mr({ sha: null, diff_refs: null }) : mr() };
        },
      ],
      [
        `PUT ${MERGE}`,
        (): Reply => {
          state.accepted = true;
          return { body: mr() };
        },
      ],
      commitRoute,
    ]);
    const { ctx, sleeps } = context(gitlab);
    expect(await mergeMergeRequest(request, ctx)).toMatchObject({ ok: true });
    expect(sleeps).toEqual([1_000]);
  });
});

describe('pr.merge refusals', () => {
  test.each([
    ['base', { head: HEAD, base: BASE }],
    ['tree', { head: HEAD, tree: BASE }],
  ] as const)('refuses an unsupported %s condition before any read or write', async (_name, conditions) => {
    const gitlab = merging([merged()]);
    const { ctx, phases } = context(gitlab);
    const response = await mergeMergeRequest({ ...request, conditions }, ctx);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'unsupported_op' },
      mutation: { op: 'pr.merge', outcome: 'refused', merge: { method: 'squash', conditions } },
    });
    await conforms(response, 'refused', { ...request, conditions });
    expect(gitlab.calls).toEqual([]);
    expect(phases).toEqual([]);
  });

  test('a head that GitLab never prepares is refused after a short wait, leaving time for a merge', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr({ sha: null, diff_refs: null }) }]]);
    const { ctx, sleeps, phases } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { outcome: 'refused', observed: { head_revision: null } },
    });
    await conforms(response, 'refused');
    expect(sleeps).toEqual([1_000, 2_000]);
    expect(gitlab.writes()).toEqual([]);
    expect(phases).toEqual([]);
  });

  test.each([
    ['its own squash box ticked', { squash: true }],
    ['the project squashing by default', { squash: false, squash_on_merge: true }],
    ['both', { squash: true, squash_on_merge: true }],
  ] as const)(
    'refuses the merge method for a merge request with %s, before writing',
    async (_name, fields) => {
      const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr(fields) }], projectWith('default_on')]);
      const { ctx, phases } = context(gitlab);
      const merge = { ...request, method: 'merge' } as const;
      const response = await mergeMergeRequest(merge, ctx);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'conflict' },
        mutation: { op: 'pr.merge', outcome: 'refused', observed: { state: 'open' } },
      });
      await conforms(response, 'refused', merge);
      expect(gitlab.writes()).toEqual([]);
      expect(phases).toEqual([]);
    }
  );

  test('a merge request set to squash still merges with the squash method', async () => {
    const state = { accepted: false };
    const gitlab = fakeGitLab([
      [
        `GET ${MR}`,
        (): Reply => ({
          body: state.accepted ? merged() : mr({ squash: true, squash_on_merge: true }),
        }),
      ],
      [
        `PUT ${MERGE}`,
        (): Reply => {
          state.accepted = true;
          return { body: mr() };
        },
      ],
      projectWith('default_on'),
      commitRoute,
    ]);
    const { ctx } = context(gitlab);
    expect(await mergeMergeRequest(request, ctx)).toMatchObject({ ok: true });
    expect(gitlab.writes().map(call => call.body)).toEqual([{ sha: HEAD, squash: true }]);
  });

  test("what GitLab reports it will do wins over the merge request's own squash setting", async () => {
    // A project that never squashes: the box is on the merge request, but nothing will squash.
    const state = { accepted: false };
    const gitlab = fakeGitLab([
      [
        `GET ${MR}`,
        (): Reply => ({
          body: state.accepted ? merged() : mr({ squash: true, squash_on_merge: false }),
        }),
      ],
      [
        `PUT ${MERGE}`,
        (): Reply => {
          state.accepted = true;
          return { body: mr() };
        },
      ],
      projectWith('never'),
      commitRoute,
    ]);
    const { ctx } = context(gitlab);
    const merge = { ...request, method: 'merge' } as const;
    expect(await mergeMergeRequest(merge, ctx)).toMatchObject({ ok: true });
    expect(gitlab.writes().map(call => call.body)).toEqual([{ sha: HEAD, squash: false }]);
  });

  test.each([
    ['squash', 'never'],
    ['merge', 'always'],
  ] as const)(
    'refuses the %s method where the project squash setting is %s, before writing',
    async (method, option) => {
      const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr() }], projectWith(option)]);
      const { ctx, phases } = context(gitlab);
      const merge = { ...request, method };
      const response = await mergeMergeRequest(merge, ctx);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'conflict' },
        mutation: { op: 'pr.merge', outcome: 'refused', observed: { state: 'open' } },
      });
      await conforms(response, 'refused', merge);
      expect(gitlab.writes()).toEqual([]);
      expect(phases).toEqual([]);
    }
  );

  test.each([
    ['squash', 'always', true],
    ['squash', 'default_on', true],
    ['merge', 'never', false],
    ['merge', 'default_off', false],
  ] as const)('sends the %s method where the project squash setting is %s', async (method, option, squash) => {
    const gitlab = merging([merged()], [commitRoute], projectWith(option));
    const { ctx } = context(gitlab);
    expect(await mergeMergeRequest({ ...request, method }, ctx)).toMatchObject({ ok: true });
    expect(gitlab.writes().map(call => call.body)).toEqual([{ sha: HEAD, squash }]);
  });

  test('a stale head is refused with the record observed and nothing written', async () => {
    const pushed = 'f'.repeat(40);
    const stale = fakeGitLab([
      [`GET ${MR}`, { body: mr({ sha: pushed, diff_refs: { base_sha: BASE, head_sha: pushed, start_sha: BASE } }) }],
    ]);
    const { ctx, phases } = context(stale);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { outcome: 'refused', observed: { number: 7, state: 'open', head_revision: pushed } },
    });
    await conforms(response, 'refused');
    expect(stale.writes()).toEqual([]);
    expect(phases).toEqual([]);
  });

  test.each([
    ['a draft', { draft: true }, 'open'],
    ['a closed merge request', { state: 'closed', closed_at: '2026-11-04T10:00:00Z' }, 'closed'],
    ['a merge request already being merged', { state: 'locked' }, 'open'],
  ] as const)('refuses %s without writing', async (_name, fields, state) => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: mr(fields) }]]);
    const { ctx, phases } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { outcome: 'refused', observed: { state } },
    });
    await conforms(response, 'refused');
    expect(gitlab.writes()).toEqual([]);
    expect(phases).toEqual([]);
  });

  test('a merge request merged earlier is refused with the facts of that merge', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { body: merged() }]]);
    const { ctx, phases } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: {
        outcome: 'refused',
        observed: { state: 'merged' },
        merge: {
          method: 'squash',
          conditions: { head: HEAD },
          landed: { commit: LANDED, tree: null, parents: null },
          merged_at: MERGED_AT,
        },
      },
    });
    await conforms(response, 'refused');
    expect(gitlab.writes()).toEqual([]);
    expect(phases).toEqual([]);
  });

  test('an earlier merge without a merge time from GitLab reports none, and a close time never stands in', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: merged({ merged_at: null, closed_at: '2026-11-04T10:00:00Z' }) }],
    ]);
    const { ctx } = context(gitlab);
    const response = await mergeMergeRequest(request, ctx);
    expect(response).toMatchObject({ ok: false, mutation: { observed: { state: 'merged' } } });
    expect(response.ok ? undefined : response.mutation?.merge).not.toHaveProperty('merged_at');
    expect(response.ok ? undefined : response.mutation?.merge).not.toHaveProperty('landed');
    await conforms(response, 'refused');
  });

  test('GitLab refusing the head atomically is a definitive refusal, before acknowledgement', async () => {
    const gitlab = fakeGitLab([
      projectRoute,
      [`GET ${MR}`, { body: mr() }],
      [`PUT ${MERGE}`, { status: 409, body: { message: 'SHA does not match HEAD of source branch' } }],
    ]);
    const { ctx, phases } = context(gitlab);
    await expect(mergeMergeRequest(request, ctx)).rejects.toMatchObject({
      detail: { kind: 'conflict', status: 409 },
      definitiveRefusal: true,
    });
    expect(phases).toEqual(['submitted']);
    expect(gitlab.writes()).toHaveLength(1);
  });

  test('GitLab refusing a merge request that cannot merge is a definitive refusal', async () => {
    const gitlab = fakeGitLab([
      projectRoute,
      [`GET ${MR}`, { body: mr() }],
      [`PUT ${MERGE}`, { status: 405, body: { message: '405 Method Not Allowed' } }],
    ]);
    const { ctx } = context(gitlab);
    await expect(mergeMergeRequest(request, ctx)).rejects.toMatchObject({
      detail: { kind: 'conflict', status: 405 },
      definitiveRefusal: true,
    });
  });

  test('a lost answer after submission is not a definitive refusal', async () => {
    const gitlab = fakeGitLab([
      projectRoute,
      [`GET ${MR}`, { body: mr() }],
      [`PUT ${MERGE}`, { status: 502, body: { message: 'bad gateway' } }],
    ]);
    const { ctx, phases } = context(gitlab);
    await expect(mergeMergeRequest(request, ctx)).rejects.toMatchObject({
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

  test('merges and answers in the contract the host checks against the request', async () => {
    const gitlab = merging([mr(), merged()]);
    const response = await handleGitLabOperation(request, options(gitlab));
    expect(response).toMatchObject({ ok: true, result: { op: 'pr.merge' } });
    expect(
      await runForgeMutationConformance(
        async () => response,
        gitlabPluginMetadata,
        [{ name: 'pr.merge', request, expectedOutcome: 'applied' }]
      )
    ).toEqual([]);
  });

  test('GitLab refusing a stale head atomically is a refusal that carries the merge attempt', async () => {
    const gitlab = fakeGitLab([
      projectRoute,
      [`GET ${MR}`, { body: mr() }],
      [`PUT ${MERGE}`, { status: 409, body: { message: 'SHA does not match HEAD of source branch' } }],
    ]);
    const response = await handleGitLabOperation(request, options(gitlab));
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: {
        op: 'pr.merge',
        outcome: 'refused',
        merge: { method: 'squash', conditions: { head: HEAD } },
      },
    });
    await conforms(response, 'refused');
  });

  test('a merge whose answer was lost is an unknown outcome, and a retry then finds it merged', async () => {
    const lost = fakeGitLab([
      projectRoute,
      [`GET ${MR}`, { body: mr() }],
      [`PUT ${MERGE}`, { status: 502, body: { message: 'bad gateway' } }],
    ]);
    const response = await handleGitLabOperation(request, options(lost));
    expect(response).toMatchObject({
      ok: false,
      mutation: { op: 'pr.merge', outcome: 'outcome_unknown' },
    });
    await conforms(response, 'outcome_unknown');

    const retry = fakeGitLab([[`GET ${MR}`, { body: merged() }]]);
    const refused = await handleGitLabOperation(request, options(retry));
    expect(refused).toMatchObject({
      ok: false,
      mutation: { outcome: 'refused', merge: { landed: { commit: LANDED }, merged_at: MERGED_AT } },
    });
    await conforms(refused, 'refused');
  });
});
