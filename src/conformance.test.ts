/**
 * Archon forge conformance suites for `archon-forge-gitlab` (E2-02).
 *
 * Exercises `@archon/forge/conformance` (`runForgeReadConformance`,
 * `runForgeOverviewConformance`, `runForgeMutationConformance`) and full contract
 * matching (`matchesForgeOperationResponse`) across all 41 operations declared in
 * `gitlabPluginMetadata.capabilities`, against the scripted `fakeGitLab` fixture.
 */

import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  runForgeMutationConformance,
  runForgeOverviewConformance,
  runForgeReadConformance,
  type ForgeMutationConformanceCase,
  type ForgeOverviewConformanceCase,
  type ForgeReadConformanceCase,
} from '@archon/forge/conformance';
import {
  PR_VIEW_ANY_STATE,
  RESOLVE_SUBJECT,
  forgeResponseSchema,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
} from '@archon/forge/operations';
import { matchesForgeOperationResponse } from '../vendor/forge/src/response-match';
import { gitlabPluginMetadata, handleGitLabOperation } from './operations';
import { fakeGitLab, noSleep, repo, type FakeGitLab, type Reply, type Route } from './test-support';

type Json = Record<string, unknown>;
type MutationOutcome = ForgeMutationConformanceCase['expectedOutcome'];

const P = '/projects/group/app';
const NESTED_REPO = { host: 'gitlab.com', path: 'invokeinc/ai_solutions/factory' } as const;
const NESTED_P = '/projects/invokeinc/ai_solutions/factory';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const START = 'c'.repeat(40);
const LANDED = 'd'.repeat(40);
const NOW = '2026-11-02T10:00:00.000Z';
const LATER = '2026-11-03T10:00:00.000Z';
const SINCE = '2026-11-01T00:00:00.000Z';

const alice = { id: 9, username: 'ada', name: 'Ada', bot: false };
const grace = { id: 10, username: 'grace', name: 'Grace', bot: false };
const prRef = { repo, number: 7 } as const;
const issueRef = { repo, number: 3 } as const;
const prSubject = { kind: 'pr', ref: prRef } as const;
const issueSubject = { kind: 'issue', ref: issueRef } as const;

const MARKER = '<!-- archon-conformance -->';
const REVIEW_KEY = 'conformance-run:1';
const REVIEW_KEY_LINE = `<!-- archon-review-key: ${REVIEW_KEY} -->`;
const REVIEW_COMMIT_LINE = `<!-- archon-review-commit: ${HEAD} -->`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
const PNG_DIGEST = createHash('sha256').update(PNG).digest('hex');

function invokeWith(fake: FakeGitLab) {
  return (request: ForgeRequest): Promise<ForgeResponse> =>
    handleGitLabOperation(request, { token: 'conformance-token', fetch: fake.fetch, sleep: noSleep });
}

function mrJson(overrides: Json = {}): Json {
  return {
    id: 100,
    iid: 7,
    project_id: 5,
    title: 'Add feature',
    description: 'Initial MR body',
    state: 'opened',
    draft: false,
    source_branch: 'feat',
    target_branch: 'main',
    source_project_id: 5,
    target_project_id: 5,
    sha: HEAD,
    merge_commit_sha: null,
    squash_commit_sha: null,
    diff_refs: { base_sha: BASE, head_sha: HEAD, start_sha: START },
    allow_collaboration: null,
    web_url: 'https://gitlab.com/group/app/-/merge_requests/7',
    author: alice,
    labels: [],
    created_at: NOW,
    updated_at: LATER,
    merged_at: null,
    closed_at: null,
    detailed_merge_status: 'mergeable',
    merge_status: 'can_be_merged',
    has_conflicts: false,
    changes_count: '1',
    head_pipeline: null,
    ...overrides,
  };
}

function issueJson(overrides: Json = {}): Json {
  return {
    id: 200,
    iid: 3,
    project_id: 5,
    title: 'Existing issue',
    description: 'Initial issue body',
    state: 'opened',
    web_url: 'https://gitlab.com/group/app/-/issues/3',
    author: alice,
    assignees: [],
    labels: [],
    created_at: NOW,
    updated_at: LATER,
    closed_at: null,
    ...overrides,
  };
}

function noteJson(id: number, body: string, overrides: Json = {}): Json {
  return {
    id,
    body,
    type: null,
    author: alice,
    created_at: NOW,
    updated_at: NOW,
    system: false,
    noteable_id: 100,
    noteable_type: 'MergeRequest',
    project_id: 5,
    noteable_iid: 7,
    resolvable: false,
    ...overrides,
  };
}

function diffNoteJson(id: number, body: string, overrides: Json = {}): Json {
  return noteJson(id, body, {
    type: 'DiffNote',
    resolvable: true,
    resolved: false,
    commit_id: HEAD,
    position: {
      base_sha: BASE,
      start_sha: START,
      head_sha: HEAD,
      old_path: 'src/a.ts',
      new_path: 'src/a.ts',
      new_line: 2,
      old_line: null,
    },
    ...overrides,
  });
}

function pipelineJson(id: number, overrides: Json = {}): Json {
  return {
    id,
    iid: id,
    project_id: 5,
    sha: HEAD,
    ref: 'feat',
    status: 'success',
    source: 'push',
    web_url: `https://gitlab.com/group/app/-/pipelines/${String(id)}`,
    ...overrides,
  };
}

function jobJson(id: number, name: string, status: string, overrides: Json = {}): Json {
  return {
    id,
    name,
    stage: 'test',
    status,
    allow_failure: false,
    pipeline: { id: 11, sha: HEAD, project_id: 5 },
    web_url: `https://gitlab.com/group/app/-/jobs/${String(id)}`,
    ...overrides,
  };
}

function checksRoutes(options: {
  projectPath?: string;
  mr?: Json;
  project?: Json;
  pipelines?: unknown[];
  jobs?: Record<number, unknown[]>;
  statuses?: unknown[];
}): Route[] {
  const base = options.projectPath ?? P;
  return [
    [`GET ${base}/merge_requests/7`, { body: mrJson(options.mr) }],
    [
      `GET ${base}`,
      {
        body: {
          id: 5,
          path_with_namespace: base.replace(/^\/projects\//, ''),
          default_branch: 'main',
          only_allow_merge_if_pipeline_succeeds: true,
          ...options.project,
        },
      },
    ],
    [`GET ${base}/pipelines`, { body: options.pipelines ?? [] }],
    [
      new RegExp(`^GET ${base}/pipelines/(\\d+)/jobs$`),
      call => {
        const match = /pipelines\/(\d+)\/jobs$/.exec(call.path);
        const id = Number(match?.[1] ?? 0);
        return { body: options.jobs?.[id] ?? [] };
      },
    ],
    [new RegExp(`^GET ${base}/pipelines/\\d+/trigger_jobs$`), { body: [] }],
    [`GET ${base}/repository/commits/${HEAD}/statuses`, { body: options.statuses ?? [] }],
  ];
}

// Track every operation covered so the completeness test catches missing capabilities.
const coveredOps = new Set<string>();

describe('@archon/forge/conformance: read suite (checks.state)', () => {
  coveredOps.add('checks.state');

  test('passes runForgeReadConformance for passing, failing, pending, empty, and nested-group MRs', async () => {
    const cases: Array<{ fixture: ForgeReadConformanceCase; routes: Route[] }> = [
      {
        fixture: {
          name: 'passing pipeline with rerun metadata',
          request: { operationId: 'rc-pass', op: 'checks.state', ref: prRef },
          expected: {
            revision: HEAD,
            state: 'green',
            units: [
              { kind: 'check', id: '101', rerun: { id: '11:lint', attempt: 1 } },
              { kind: 'check', id: '102', rerun: { id: '11:unit', attempt: 2 } },
            ],
          },
        },
        routes: checksRoutes({
          pipelines: [pipelineJson(11, { status: 'success' })],
          jobs: {
            11: [
              jobJson(100, 'unit', 'failed'),
              jobJson(101, 'lint', 'success'),
              jobJson(102, 'unit', 'success'),
            ],
          },
        }),
      },
      {
        fixture: {
          name: 'failing pipeline with external commit status',
          request: { operationId: 'rc-fail', op: 'checks.state', ref: prRef },
          expected: {
            revision: HEAD,
            state: 'red',
            units: [
              { kind: 'check', id: '201', rerun: { id: '12:unit', attempt: 1 } },
              { kind: 'commit_status', id: '301', rerun: null },
            ],
          },
        },
        routes: checksRoutes({
          pipelines: [pipelineJson(12, { status: 'failed' })],
          jobs: { 12: [jobJson(201, 'unit', 'failed')] },
          statuses: [
            {
              id: 301,
              name: 'external/security',
              status: 'failed',
              allow_failure: false,
              target_url: 'https://ci.example.test/301',
            },
          ],
        }),
      },
      {
        fixture: {
          name: 'pending pipeline with running job',
          request: { operationId: 'rc-pending', op: 'checks.state', ref: prRef },
          expected: {
            revision: HEAD,
            state: 'pending',
            units: [{ kind: 'check', id: '401', rerun: { id: '13:build', attempt: 1 } }],
          },
        },
        routes: checksRoutes({
          pipelines: [pipelineJson(13, { status: 'running' })],
          jobs: { 13: [jobJson(401, 'build', 'running')] },
        }),
      },
      {
        fixture: {
          name: 'no pipelines or commit statuses',
          request: { operationId: 'rc-none', op: 'checks.state', ref: prRef },
          expected: {
            revision: HEAD,
            state: 'none',
            units: [],
          },
        },
        routes: checksRoutes({
          project: { only_allow_merge_if_pipeline_succeeds: false },
          pipelines: [],
          statuses: [],
        }),
      },
      {
        fixture: {
          name: 'nested group repository checks.state',
          request: {
            operationId: 'rc-nested',
            op: 'checks.state',
            ref: { repo: NESTED_REPO, number: 7 },
          },
          expected: {
            revision: HEAD,
            state: 'green',
            units: [{ kind: 'check', id: '501', rerun: { id: '14:test', attempt: 1 } }],
          },
        },
        routes: checksRoutes({
          projectPath: NESTED_P,
          mr: {
            web_url: 'https://gitlab.com/invokeinc/ai_solutions/factory/-/merge_requests/7',
          },
          pipelines: [
            pipelineJson(14, {
              status: 'success',
              web_url: 'https://gitlab.com/invokeinc/ai_solutions/factory/-/pipelines/14',
            }),
          ],
          jobs: {
            14: [
              jobJson(501, 'test', 'success', {
                pipeline: { id: 14, sha: HEAD, project_id: 5 },
                web_url: 'https://gitlab.com/invokeinc/ai_solutions/factory/-/jobs/501',
              }),
            ],
          },
        }),
      },
    ];

    for (const { fixture, routes } of cases) {
      const fake = fakeGitLab(routes);
      const failures = await runForgeReadConformance(invokeWith(fake), [fixture]);
      expect(failures).toEqual([]);
    }
  });
});

describe('@archon/forge/conformance: overview suite (repo.overview)', () => {
  coveredOps.add('repo.overview');

  test('passes runForgeOverviewConformance with full stats and with absent stats omitted', async () => {
    const fullCase: ForgeOverviewConformanceCase = {
      name: 'full overview with counts and ordered items',
      request: { operationId: 'ov-full', op: 'repo.overview', repo, since: SINCE, limit: 3 },
      expected: {
        counts: {
          issues_open: 5,
          issues_unlabeled: 2,
          issues_bugs: 1,
          issues_assigned_to_actor: 2,
          prs_open: 2,
          prs_draft: 1,
          prs_merged_since: 3,
          prs_review_requested_from_actor: 0,
        },
        absent: ['issues_closed_since'],
        pullRequests: [7],
        issues: [3],
      },
    };
    const fullFake = fakeGitLab([
      [
        `GET ${P}`,
        {
          body: {
            path_with_namespace: 'group/app',
            description: 'An app',
            web_url: 'https://gitlab.com/group/app',
            star_count: 3,
            forks_count: 1,
            default_branch: 'main',
          },
        },
      ],
      ['GET /user', { body: { id: 9, username: 'ada' } }],
      [`GET ${P}/labels/bug`, { body: { name: 'bug' } }],
      [
        `GET ${P}/releases`,
        { body: [{ tag_name: 'v1.0.0', _links: { self: 'https://gitlab.com/group/app/-/releases/v1.0.0' } }] },
      ],
      [
        `GET ${P}/merge_requests`,
        call => {
          if (call.query.get('per_page') === '1') {
            if (call.query.get('state') === 'merged') return { body: [], headers: { 'x-total': '3' } };
            if (call.query.get('draft') === 'yes') return { body: [], headers: { 'x-total': '1' } };
            if (call.query.get('reviewer_username') === 'ada') return { body: [], headers: { 'x-total': '0' } };
            return { body: [], headers: { 'x-total': '2' } };
          }
          return { body: [mrJson()] };
        },
      ],
      [
        `GET ${P}/issues`,
        call => {
          if (call.query.get('per_page') === '1') {
            if (call.query.get('labels') === 'None') return { body: [], headers: { 'x-total': '2' } };
            if (call.query.get('labels') === 'bug') return { body: [], headers: { 'x-total': '1' } };
            if (call.query.get('assignee_username') === 'ada') return { body: [], headers: { 'x-total': '2' } };
            return { body: [], headers: { 'x-total': '5' } };
          }
          return { body: [issueJson()] };
        },
      ],
    ]);

    expect(
      await runForgeOverviewConformance(invokeWith(fullFake), gitlabPluginMetadata, [fullCase])
    ).toEqual([]);

    const partialCase: ForgeOverviewConformanceCase = {
      name: 'absent bug label and forbidden /user omit unavailable stats rather than reporting zero',
      request: { operationId: 'ov-partial', op: 'repo.overview', repo, since: SINCE, limit: 3 },
      expected: {
        counts: { prs_open: 1, issues_open: 1 },
        absent: [
          'issues_bugs',
          'issues_closed_since',
          'issues_assigned_to_actor',
          'prs_review_requested_from_actor',
        ],
        pullRequests: [7],
        issues: [3],
      },
    };
    const partialFake = fakeGitLab([
      [
        `GET ${P}`,
        {
          body: {
            path_with_namespace: 'group/app',
            description: null,
            web_url: 'https://gitlab.com/group/app',
            star_count: 0,
            forks_count: 0,
            default_branch: 'main',
          },
        },
      ],
      ['GET /user', { status: 403, body: { message: 'forbidden' } }],
      [`GET ${P}/labels/bug`, { status: 404, body: { message: 'not found' } }],
      [`GET ${P}/releases`, { body: [] }],
      [
        `GET ${P}/merge_requests`,
        call =>
          call.query.get('per_page') === '1'
            ? { body: [], headers: { 'x-total': '1' } }
            : { body: [mrJson()] },
      ],
      [
        `GET ${P}/issues`,
        call =>
          call.query.get('per_page') === '1'
            ? { body: [], headers: { 'x-total': '1' } }
            : { body: [issueJson()] },
      ],
    ]);

    expect(
      await runForgeOverviewConformance(invokeWith(partialFake), gitlabPluginMetadata, [partialCase])
    ).toEqual([]);
  });
});

interface MutationScenario {
  op: ForgeMutationRequest['op'];
  request: ForgeMutationRequest;
  routesFor: (outcome: MutationOutcome) => Route[];
}

function mutationScenarios(): MutationScenario[] {
  const issueCreateReq: ForgeMutationRequest = {
    operationId: 'm-wi-create',
    op: 'workitem.create',
    repo,
    title: 'New task',
    body: `${MARKER}\nDetails`,
    marker: MARKER,
  };

  const wiLabelsSetReq: ForgeMutationRequest = {
    operationId: 'm-wi-labels-set',
    op: 'workitem.labels.set',
    ref: issueRef,
    labels: ['bug'],
  };

  const wiLabelAddReq: ForgeMutationRequest = {
    operationId: 'm-wi-label-add',
    op: 'workitem.label.add',
    subject: issueSubject,
    name: 'bug',
  };

  const wiLabelRemoveReq: ForgeMutationRequest = {
    operationId: 'm-wi-label-remove',
    op: 'workitem.label.remove',
    subject: prSubject,
    name: 'bug',
  };

  const labelEnsureReq: ForgeMutationRequest = {
    operationId: 'm-label-ensure',
    op: 'repo.label.ensure',
    repo,
    name: 'factory',
    color: 'abcdef',
    description: 'Factory tracked',
  };

  const wiAssigneeAddReq: ForgeMutationRequest = {
    operationId: 'm-wi-assignee-add',
    op: 'workitem.assignee.add',
    ref: issueRef,
    login: 'grace',
  };

  const wiAssigneeRemoveReq: ForgeMutationRequest = {
    operationId: 'm-wi-assignee-remove',
    op: 'workitem.assignee.remove',
    ref: issueRef,
    login: 'grace',
  };

  const wiCloseReq: ForgeMutationRequest = {
    operationId: 'm-wi-close',
    op: 'workitem.close',
    ref: issueRef,
    reason: 'completed',
  };

  const wiEditBodyReq: ForgeMutationRequest = {
    operationId: 'm-wi-edit-body',
    op: 'workitem.edit-body',
    ref: issueRef,
    body: 'Updated issue body',
  };

  const prCreateReq: ForgeMutationRequest = {
    operationId: 'm-pr-create',
    op: 'pr.create',
    repo,
    headRepo: repo,
    head: 'feat',
    headRevision: HEAD,
    base: 'main',
    title: 'Add feature',
    body: 'PR body',
    draft: false,
  };

  const prEditBodyReq: ForgeMutationRequest = {
    operationId: 'm-pr-edit-body',
    op: 'pr.edit-body',
    ref: prRef,
    body: 'Updated PR body',
  };

  const prReadyReq: ForgeMutationRequest = {
    operationId: 'm-pr-ready',
    op: 'pr.ready',
    ref: prRef,
  };

  const prDraftReq: ForgeMutationRequest = {
    operationId: 'm-pr-draft',
    op: 'pr.draft',
    ref: prRef,
  };

  const prCloseReq: ForgeMutationRequest = {
    operationId: 'm-pr-close',
    op: 'pr.close',
    ref: prRef,
  };

  const prMergeReq: ForgeMutationRequest = {
    operationId: 'm-pr-merge',
    op: 'pr.merge',
    ref: prRef,
    method: 'squash',
    conditions: { head: HEAD },
  };

  const checksRerunReq: ForgeMutationRequest = {
    operationId: 'm-checks-rerun',
    op: 'checks.rerun',
    ref: prRef,
    revision: HEAD,
    units: [
      {
        unit: { kind: 'check', id: '101', name: 'test / unit' },
        rerun: { id: '11:unit', attempt: 1 },
      },
    ],
  };

  const commentUpsertReq: ForgeMutationRequest = {
    operationId: 'm-comment-upsert',
    op: 'comment.upsert',
    ref: prRef,
    marker: MARKER,
    body: `${MARKER}\nReport text`,
  };

  const wiCommentUpsertReq: ForgeMutationRequest = {
    operationId: 'm-wi-comment-upsert',
    op: 'workitem.comment.upsert',
    subject: issueSubject,
    marker: MARKER,
    body: `${MARKER}\nIssue note`,
  };

  const reviewSubmitReq: ForgeMutationRequest = {
    operationId: 'm-review-submit',
    op: 'pr.review.submit',
    ref: prRef,
    commit: HEAD,
    key: REVIEW_KEY,
    summary: 'Looks good overall',
    comments: [{ path: 'src/a.ts', line: 2, body: 'Inline finding' }],
  };

  const threadReplyReq: ForgeMutationRequest = {
    operationId: 'm-thread-reply',
    op: 'pr.thread.reply',
    ref: prRef,
    thread: 'disc-1',
    body: 'Replied on thread',
  };

  const threadResolveReq: ForgeMutationRequest = {
    operationId: 'm-thread-resolve',
    op: 'pr.thread.resolve',
    ref: prRef,
    thread: 'disc-1',
  };

  const attachmentPutReq: ForgeMutationRequest = {
    operationId: 'm-attachment-put',
    op: 'attachment.put',
    repo,
    contentType: 'image/png',
    content: PNG.toString('base64'),
  };

  const writeFailureReply = (outcome: MutationOutcome): Reply =>
    outcome === 'refused'
      ? { status: 403, body: { message: '403 Forbidden' } }
      : { status: 500, body: { message: '500 Internal Server Error' } };

  return [
    {
      op: 'workitem.create',
      request: issueCreateReq,
      routesFor: outcome => {
        let created: Json | null = null;
        return [
          [`GET ${P}/issues`, { body: [] }],
          [
            `POST ${P}/issues`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              created = issueJson({
                iid: 11,
                title: outcome === 'applied' ? 'New task' : 'Wrong title',
                description: `${MARKER}\nDetails`,
                web_url: 'https://gitlab.com/group/app/-/issues/11',
              });
              return { status: 201, body: created };
            },
          ],
          [`GET ${P}/issues/11`, () => ({ body: created ?? issueJson({ iid: 11 }) })],
        ];
      },
    },
    {
      op: 'workitem.labels.set',
      request: wiLabelsSetReq,
      routesFor: outcome => {
        let labels: string[] = [];
        return [
          [`GET ${P}/issues/3`, () => ({ body: issueJson({ labels }) })],
          [`GET ${P}/labels`, { body: [{ name: 'bug', color: '#ff0000', description: '' }] }],
          [
            `PUT ${P}/issues/3`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') labels = ['bug'];
              return { body: issueJson({ labels }) };
            },
          ],
        ];
      },
    },
    {
      op: 'workitem.label.add',
      request: wiLabelAddReq,
      routesFor: outcome => {
        let labels: string[] = [];
        return [
          [`GET ${P}/issues/3`, () => ({ body: issueJson({ labels }) })],
          [`GET ${P}/labels`, { body: [{ name: 'bug', color: '#ff0000', description: '' }] }],
          [
            `PUT ${P}/issues/3`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') labels = ['bug'];
              return { body: issueJson({ labels }) };
            },
          ],
        ];
      },
    },
    {
      op: 'workitem.label.remove',
      request: wiLabelRemoveReq,
      routesFor: outcome => {
        let labels: string[] = ['bug'];
        return [
          [`GET ${P}/merge_requests/7`, () => ({ body: mrJson({ labels }) })],
          [
            `PUT ${P}/merge_requests/7`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') labels = [];
              return { body: mrJson({ labels }) };
            },
          ],
        ];
      },
    },
    {
      op: 'repo.label.ensure',
      request: labelEnsureReq,
      routesFor: outcome => {
        let created: Json | null = null;
        return [
          [`GET ${P}/labels`, () => ({ body: created ? [created] : [] })],
          [
            `POST ${P}/labels`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              created = {
                name: 'factory',
                color: outcome === 'applied' ? '#abcdef' : '#000000',
                description: 'Factory tracked',
              };
              return { status: 201, body: created };
            },
          ],
        ];
      },
    },
    {
      op: 'workitem.assignee.add',
      request: wiAssigneeAddReq,
      routesFor: outcome => {
        let assignees: Json[] = [];
        return [
          ['GET /users', { body: [grace] }],
          [`GET ${P}/issues/3`, () => ({ body: issueJson({ assignees }) })],
          [
            `PUT ${P}/issues/3`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') assignees = [grace];
              // In verification_failed, write response claims grace was added, but read-back still has [].
              return { body: issueJson({ assignees: [grace] }) };
            },
          ],
        ];
      },
    },
    {
      op: 'workitem.assignee.remove',
      request: wiAssigneeRemoveReq,
      routesFor: outcome => {
        let assignees: Json[] = [grace];
        return [
          ['GET /users', { body: [grace] }],
          [`GET ${P}/issues/3`, () => ({ body: issueJson({ assignees }) })],
          [
            `PUT ${P}/issues/3`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') assignees = [];
              return { body: issueJson({ assignees: [] }) };
            },
          ],
        ];
      },
    },
    {
      op: 'workitem.close',
      request: wiCloseReq,
      routesFor: outcome => {
        let state = 'opened';
        return [
          [`GET ${P}/issues/3`, () => ({ body: issueJson({ state }) })],
          [
            `PUT ${P}/issues/3`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') state = 'closed';
              return { body: issueJson({ state: 'closed' }) };
            },
          ],
        ];
      },
    },
    {
      op: 'workitem.edit-body',
      request: wiEditBodyReq,
      routesFor: outcome => {
        let description = 'Initial issue body';
        return [
          [`GET ${P}/issues/3`, () => ({ body: issueJson({ description }) })],
          [
            `PUT ${P}/issues/3`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') description = 'Updated issue body';
              return { body: issueJson({ description }) };
            },
          ],
        ];
      },
    },
    {
      op: 'pr.create',
      request: prCreateReq,
      routesFor: outcome => {
        let created: Json | null = null;
        return [
          [`GET ${P}`, { body: { id: 5, path_with_namespace: 'group/app' } }],
          [
            `POST ${P}/merge_requests`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              created = mrJson({
                title: 'Add feature',
                description: outcome === 'applied' ? 'PR body' : 'Wrong body on read-back',
                draft: false,
              });
              return { status: 201, body: created };
            },
          ],
          [`GET ${P}/merge_requests/7`, () => ({ body: created ?? mrJson() })],
        ];
      },
    },
    {
      op: 'pr.edit-body',
      request: prEditBodyReq,
      routesFor: outcome => {
        let description = 'Initial MR body';
        return [
          [`GET ${P}/merge_requests/7`, () => ({ body: mrJson({ description }) })],
          [
            `PUT ${P}/merge_requests/7`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') description = 'Updated PR body';
              return { body: mrJson({ description }) };
            },
          ],
        ];
      },
    },
    {
      op: 'pr.ready',
      request: prReadyReq,
      routesFor: outcome => {
        let title = 'Draft: Add feature';
        let draft = true;
        return [
          [`GET ${P}/merge_requests/7`, () => ({ body: mrJson({ title, draft }) })],
          [
            `PUT ${P}/merge_requests/7`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') {
                title = 'Add feature';
                draft = false;
              }
              return { body: mrJson({ title, draft }) };
            },
          ],
        ];
      },
    },
    {
      op: 'pr.draft',
      request: prDraftReq,
      routesFor: outcome => {
        let title = 'Add feature';
        let draft = false;
        return [
          [`GET ${P}/merge_requests/7`, () => ({ body: mrJson({ title, draft }) })],
          [
            `PUT ${P}/merge_requests/7`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') {
                title = 'Draft: Add feature';
                draft = true;
              }
              return { body: mrJson({ title, draft }) };
            },
          ],
        ];
      },
    },
    {
      op: 'pr.close',
      request: prCloseReq,
      routesFor: outcome => {
        let state = 'opened';
        return [
          [`GET ${P}/merge_requests/7`, () => ({ body: mrJson({ state }) })],
          [
            `PUT ${P}/merge_requests/7`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') state = 'closed';
              return { body: mrJson({ state }) };
            },
          ],
        ];
      },
    },
    {
      op: 'pr.merge',
      request: prMergeReq,
      routesFor: outcome => {
        let merged = false;
        return [
          [`GET ${P}`, { body: { id: 5, path_with_namespace: 'group/app', squash_option: 'default_off' } }],
          [
            `GET ${P}/merge_requests/7`,
            () => ({
              body: merged
                ? mrJson({ state: 'merged', merged_at: LATER, merge_commit_sha: LANDED })
                : mrJson(),
            }),
          ],
          [
            `PUT ${P}/merge_requests/7/merge`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') merged = true;
              return { body: mrJson({ state: 'opened' }) };
            },
          ],
          [`GET ${P}/repository/commits/${LANDED}`, { body: { id: LANDED, parent_ids: [BASE, HEAD] } }],
        ];
      },
    },
    {
      op: 'checks.rerun',
      request: checksRerunReq,
      routesFor: outcome => {
        let retried = false;
        const failed = jobJson(101, 'unit', 'failed');
        const restarted = jobJson(202, 'unit', 'pending');
        return [
          [`GET ${P}/merge_requests/7`, { body: mrJson({ head_pipeline: pipelineJson(11, { status: 'failed' }) }) }],
          [`GET ${P}/jobs/101`, { body: failed }],
          [`GET ${P}/pipelines/11/jobs`, () => ({ body: retried ? [failed, restarted] : [failed] })],
          [
            `POST ${P}/jobs/101/retry`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') retried = true;
              return { status: 201, body: restarted };
            },
          ],
        ];
      },
    },
    {
      op: 'comment.upsert',
      request: commentUpsertReq,
      routesFor: outcome => {
        let saved: Json | null = null;
        return [
          [`GET ${P}/merge_requests/7`, { body: mrJson() }],
          [`GET ${P}/merge_requests/7/notes`, { body: [] }],
          [
            `POST ${P}/merge_requests/7/notes`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              saved = noteJson(50, outcome === 'applied' ? `${MARKER}\nReport text` : 'Stale body');
              return { status: 201, body: saved };
            },
          ],
          [`GET ${P}/merge_requests/7/notes/50`, () => ({ body: saved ?? noteJson(50, 'Stale body') })],
        ];
      },
    },
    {
      op: 'workitem.comment.upsert',
      request: wiCommentUpsertReq,
      routesFor: outcome => {
        let saved: Json | null = null;
        return [
          [`GET ${P}/issues/3`, { body: issueJson() }],
          [`GET ${P}/issues/3/notes`, { body: [] }],
          [
            `POST ${P}/issues/3/notes`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              saved = noteJson(51, outcome === 'applied' ? `${MARKER}\nIssue note` : 'Stale issue note', {
                noteable_id: 200,
                noteable_type: 'Issue',
                noteable_iid: 3,
              });
              return { status: 201, body: saved };
            },
          ],
          [
            `GET ${P}/issues/3/notes/51`,
            () => ({
              body:
                saved ??
                noteJson(51, 'Stale issue note', {
                  noteable_id: 200,
                  noteable_type: 'Issue',
                  noteable_iid: 3,
                }),
            }),
          ],
        ];
      },
    },
    {
      op: 'pr.review.submit',
      request: reviewSubmitReq,
      routesFor: outcome => {
        let published = false;
        const summaryNote = `${REVIEW_KEY_LINE}\n${REVIEW_COMMIT_LINE}\nLooks good overall`;
        const inlineBody = `${REVIEW_KEY_LINE}\nInline finding`;
        const publishedDiscussions = [
          { id: 'disc-sum', individual_note: true, notes: [noteJson(60, summaryNote)] },
          { id: 'disc-inl', individual_note: false, notes: [diffNoteJson(61, inlineBody)] },
        ];
        return [
          [`GET ${P}/merge_requests/7`, { body: mrJson() }],
          [
            `GET ${P}/merge_requests/7/discussions`,
            () => ({ body: published ? publishedDiscussions : [] }),
          ],
          [
            `GET ${P}/merge_requests/7/diffs`,
            {
              body: [
                {
                  old_path: 'src/a.ts',
                  new_path: 'src/a.ts',
                  diff: '@@ -1,2 +1,3 @@\n line1\n+added\n line2',
                  new_file: false,
                  renamed_file: false,
                  deleted_file: false,
                  collapsed: false,
                  too_large: false,
                },
              ],
            },
          ],
          [`GET ${P}/merge_requests/7/draft_notes`, { body: [] }],
          [
            `POST ${P}/merge_requests/7/draft_notes`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              return { status: 201, body: { id: 1 } };
            },
          ],
          [
            `POST ${P}/merge_requests/7/draft_notes/bulk_publish`,
            () => {
              if (outcome === 'applied') published = true;
              return { status: 204 };
            },
          ],
        ];
      },
    },
    {
      op: 'pr.thread.reply',
      request: threadReplyReq,
      routesFor: outcome => {
        const root = diffNoteJson(70, 'Original review note');
        let notes: Json[] = [root];
        return [
          [`GET ${P}/merge_requests/7`, { body: mrJson() }],
          [`GET ${P}/merge_requests/7/discussions/disc-1`, () => ({ body: { id: 'disc-1', individual_note: false, notes } })],
          [
            `POST ${P}/merge_requests/7/discussions/disc-1/notes`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              const reply = diffNoteJson(71, 'Replied on thread');
              if (outcome === 'applied') notes = [root, reply];
              return { status: 201, body: reply };
            },
          ],
        ];
      },
    },
    {
      op: 'pr.thread.resolve',
      request: threadResolveReq,
      routesFor: outcome => {
        let resolved = false;
        const disc = () => ({
          id: 'disc-1',
          individual_note: false,
          notes: [diffNoteJson(70, 'Original review note', { resolved })],
        });
        return [
          [`GET ${P}/merge_requests/7/discussions/disc-1`, () => ({ body: disc() })],
          [
            `PUT ${P}/merge_requests/7/discussions/disc-1`,
            () => {
              if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
              if (outcome === 'applied') resolved = true;
              return { body: disc() };
            },
          ],
        ];
      },
    },
    {
      op: 'attachment.put',
      request: attachmentPutReq,
      routesFor: outcome => [
        [
          `POST ${P}/uploads`,
          () => {
            if (outcome === 'refused' || outcome === 'outcome_unknown') return writeFailureReply(outcome);
            const filename = outcome === 'applied' ? `${PNG_DIGEST}.png` : 'mismatched.png';
            return {
              status: 201,
              body: {
                id: 5,
                alt: PNG_DIGEST,
                url: `/uploads/66dbcd21ec5d24ed6ea225176098d52b/${filename}`,
                full_path: `/-/project/5/uploads/66dbcd21ec5d24ed6ea225176098d52b/${filename}`,
                markdown: `![${filename}](/uploads/66dbcd21ec5d24ed6ea225176098d52b/${filename})`,
              },
            };
          },
        ],
      ],
    },
  ];
}

describe('@archon/forge/conformance: full mutation suite (all 22 mutation ops x 4 outcomes)', () => {
  const outcomes: readonly MutationOutcome[] = [
    'applied',
    'refused',
    'outcome_unknown',
    'verification_failed',
  ];

  for (const scenario of mutationScenarios()) {
    coveredOps.add(scenario.op);
    for (const expectedOutcome of outcomes) {
      test(`${scenario.op} conforms for outcome=${expectedOutcome}`, async () => {
        const fake = fakeGitLab(scenario.routesFor(expectedOutcome));
        const failures = await runForgeMutationConformance(
          invokeWith(fake),
          gitlabPluginMetadata,
          [{ name: `${scenario.op}:${expectedOutcome}`, request: scenario.request, expectedOutcome }]
        );
        expect(failures).toEqual([]);
        expect(fake.writes().length).toBeGreaterThanOrEqual(1);
      });
    }
  }

  test('detects a broken read-back (conformance rejects an applied claim whose read-back contradicts the request)', async () => {
    const request: ForgeMutationRequest = {
      operationId: 'tamper-check',
      op: 'workitem.edit-body',
      ref: issueRef,
      body: 'Requested body',
    };
    const brokenResponse: ForgeResponse = {
      operationId: 'tamper-check',
      ok: true,
      result: {
        op: 'workitem.edit-body',
        value: {
          target: issueRef,
          outcome: 'applied',
          changed: true,
          workitem: {
            ref: issueRef,
            kind: 'issue',
            url: 'https://gitlab.com/group/app/-/issues/3',
            state: 'open',
          },
          // Deliberately mismatched digest simulating a skipped/broken read-back check.
          bodyDigest: '0'.repeat(64),
        },
      },
    };
    const failures = await runForgeMutationConformance(
      async () => brokenResponse,
      gitlabPluginMetadata,
      [{ name: 'tampered-read-back', request, expectedOutcome: 'applied' }]
    );
    expect(failures.length).toBeGreaterThan(0);
  });
});

describe('@archon/forge/conformance: remaining read operations contract suite', () => {
  const readCases: Array<{ name: string; op: ForgeRequest['op']; request: ForgeRequest; routes: Route[] }> = [
    {
      name: 'resolve git remote (nested group)',
      op: 'resolve',
      request: {
        operationId: 'r-resolve-remote',
        op: 'resolve',
        remote: 'git@gitlab.com:invokeinc/ai_solutions/factory.git',
      },
      routes: [],
    },
    {
      name: 'resolve web subject URL (nested group)',
      op: 'resolve',
      request: {
        operationId: 'r-resolve-web',
        op: 'resolve',
        remote: 'https://gitlab.com/invokeinc/ai_solutions/factory/-/merge_requests/12',
        web: true,
      },
      routes: [],
    },
    {
      name: 'actor.self',
      op: 'actor.self',
      request: { operationId: 'r-actor', op: 'actor.self', repo },
      routes: [['GET /user', { body: { id: 31, username: 'project_5_bot', bot: true } }]],
    },
    {
      name: 'workitem.opened',
      op: 'workitem.opened',
      request: { operationId: 'r-opened', op: 'workitem.opened', repo, since: SINCE },
      routes: [[`GET ${P}/issues`, { body: [issueJson({ created_at: NOW })] }]],
    },
    {
      name: 'workitem.label.added',
      op: 'workitem.label.added',
      request: { operationId: 'r-label-added', op: 'workitem.label.added', subject: issueSubject, name: 'factory' },
      routes: [
        [
          `GET ${P}/issues/3/resource_label_events`,
          {
            body: [
              {
                id: 88,
                action: 'add',
                created_at: NOW,
                user: alice,
                label: { name: 'factory' },
              },
            ],
          },
        ],
      ],
    },
    {
      name: 'workitem.view',
      op: 'workitem.view',
      request: { operationId: 'r-wi-view', op: 'workitem.view', ref: issueRef },
      routes: [[`GET ${P}/issues/3`, { body: issueJson() }]],
    },
    {
      name: 'workitem.list',
      op: 'workitem.list',
      request: { operationId: 'r-wi-list', op: 'workitem.list', repo, label: 'factory' },
      routes: [
        [`GET ${P}/issues`, { body: [issueJson({ labels: ['factory'] })] }],
        [`GET ${P}/merge_requests`, { body: [mrJson({ labels: ['factory'] })] }],
      ],
    },
    {
      name: 'workitem.search',
      op: 'workitem.search',
      request: { operationId: 'r-wi-search', op: 'workitem.search', repo, text: 'feature', limit: 10 },
      routes: [
        [`GET ${P}/issues`, { body: [issueJson()] }],
        [`GET ${P}/merge_requests`, { body: [mrJson()] }],
      ],
    },
    {
      name: 'workitem.comments',
      op: 'workitem.comments',
      request: { operationId: 'r-wi-comments', op: 'workitem.comments', subject: issueSubject },
      routes: [
        [`GET ${P}/issues/3`, { body: issueJson() }],
        [
          `GET ${P}/issues/3/notes`,
          {
            body: [
              noteJson(90, 'First comment', {
                noteable_id: 200,
                noteable_type: 'Issue',
                noteable_iid: 3,
              }),
            ],
          },
        ],
      ],
    },
    {
      name: 'repo.labels.list',
      op: 'repo.labels.list',
      request: { operationId: 'r-labels', op: 'repo.labels.list', repo },
      routes: [
        [
          `GET ${P}/labels`,
          {
            body: [
              { name: 'factory', color: '#abcdef', description: '' },
              { name: 'bug', color: '#ff0000', description: '' },
            ],
          },
        ],
      ],
    },
    {
      name: 'pr.view by number',
      op: 'pr.view',
      request: { operationId: 'r-pr-view-num', op: 'pr.view', selector: { kind: 'number', ref: prRef } },
      routes: [[`GET ${P}/merge_requests/7`, { body: mrJson() }]],
    },
    {
      name: 'pr.view by head (any state)',
      op: 'pr.view',
      request: {
        operationId: 'r-pr-view-head',
        op: 'pr.view',
        selector: { kind: 'head', repo, headRepo: repo, head: 'feat', state: 'any' },
      },
      routes: [
        [`GET ${P}`, { body: { id: 5, path_with_namespace: 'group/app' } }],
        [`GET ${P}/merge_requests`, { body: [mrJson({ state: 'merged', merged_at: LATER, merge_commit_sha: LANDED })] }],
        [`GET ${P}/merge_requests/7`, { body: mrJson({ state: 'merged', merged_at: LATER, merge_commit_sha: LANDED }) }],
      ],
    },
    {
      name: 'pr.reviews',
      op: 'pr.reviews',
      request: { operationId: 'r-pr-reviews', op: 'pr.reviews', ref: prRef },
      routes: [
        [`GET ${P}/merge_requests/7`, { body: mrJson() }],
        [`GET ${P}/merge_requests/7/approvals`, { body: { approved_by: [{ user: grace }] } }],
        [`GET ${P}/merge_requests/7/reviewers`, { body: [] }],
        [`GET ${P}/merge_requests/7/discussions`, { body: [] }],
      ],
    },
    {
      name: 'pr.threads',
      op: 'pr.threads',
      request: { operationId: 'r-pr-threads', op: 'pr.threads', ref: prRef },
      routes: [
        [`GET ${P}/merge_requests/7`, { body: mrJson() }],
        [
          `GET ${P}/merge_requests/7/discussions`,
          { body: [{ id: 'disc-1', individual_note: false, notes: [diffNoteJson(70, 'Check this')] }] },
        ],
      ],
    },
    {
      name: 'pr.merge-state',
      op: 'pr.merge-state',
      request: { operationId: 'r-pr-merge-state', op: 'pr.merge-state', ref: prRef },
      routes: [
        [`GET ${P}/merge_requests/7`, { body: mrJson() }],
        [`GET ${P}/repository/branches/main`, { body: { name: 'main', commit: { id: BASE } } }],
        [`GET ${P}/repository/compare`, { body: { commits: [], diffs: [] } }],
      ],
    },
    {
      name: 'pr.files',
      op: 'pr.files',
      request: { operationId: 'r-pr-files', op: 'pr.files', ref: prRef },
      routes: [
        [`GET ${P}/merge_requests/7`, { body: mrJson({ changes_count: '1' }) }],
        [
          `GET ${P}/merge_requests/7/diffs`,
          {
            body: [
              {
                old_path: 'src/a.ts',
                new_path: 'src/a.ts',
                diff: '@@ -1 +1 @@\n-a\n+b',
                new_file: false,
                renamed_file: false,
                deleted_file: false,
                collapsed: false,
                too_large: false,
              },
            ],
          },
        ],
      ],
    },
    {
      name: 'repo.file',
      op: 'repo.file',
      request: { operationId: 'r-repo-file', op: 'repo.file', repo, path: 'README.md', revision: HEAD },
      routes: [
        [
          `GET ${P}/repository/files/README.md/raw`,
          { body: '# Hello\n', headers: { 'content-type': 'text/plain; charset=utf-8' } },
        ],
      ],
    },
    {
      name: 'checks.commit',
      op: 'checks.commit',
      request: { operationId: 'r-checks-commit', op: 'checks.commit', repo, at: { kind: 'revision', revision: HEAD } },
      routes: checksRoutes({
        pipelines: [pipelineJson(11, { status: 'success' })],
        jobs: { 11: [jobJson(101, 'unit', 'success')] },
      }),
    },
    {
      name: 'checks.logs',
      op: 'checks.logs',
      request: {
        operationId: 'r-checks-logs',
        op: 'checks.logs',
        repo,
        unit: { kind: 'check', id: '101', name: 'test / unit' },
        maxBytes: 4096,
      },
      routes: [
        [`GET ${P}/jobs/101`, { body: jobJson(101, 'unit', 'success') }],
        [
          `GET ${P}/jobs/101/trace`,
          { body: 'PASS all tests\n', headers: { 'content-type': 'text/plain; charset=utf-8' } },
        ],
      ],
    },
  ];

  for (const item of readCases) {
    coveredOps.add(item.op);
    test(`${item.name} satisfies forgeResponseSchema and matchesForgeOperationResponse`, async () => {
      const fake = fakeGitLab(item.routes);
      const response = await invokeWith(fake)(item.request);
      const parsed = forgeResponseSchema.safeParse(response);
      expect(parsed.success).toBe(true);
      if (!parsed.success) throw new Error(parsed.error.message);
      expect(parsed.data.ok).toBe(true);
      expect(
        matchesForgeOperationResponse(item.request, parsed.data, gitlabPluginMetadata, 'gitlab.com')
      ).toBe(true);
    });
  }
});

describe('@archon/forge/conformance: capability completeness', () => {
  test('every capability declared in gitlabPluginMetadata is covered by the conformance suite', () => {
    const capabilityFlags = new Set<string>([RESOLVE_SUBJECT, PR_VIEW_ANY_STATE]);
    const declaredOps = gitlabPluginMetadata.capabilities.filter(cap => !capabilityFlags.has(cap));
    const missing = declaredOps.filter(op => !coveredOps.has(op));
    expect(missing).toEqual([]);
  });
});
