import { describe, expect, test } from 'bun:test';
import {
  forgeResponseSchema,
  summarizeChecks,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
  type PluginMetadata,
} from '@archon/forge/operations';
import { GitLabError, type Fetch, type Sleep } from './api';
import {
  classifyStatus,
  handleGitLabChecksCommit,
  handleGitLabChecksLogs,
  handleGitLabChecksRerun,
  handleGitLabChecksState,
  readPolicy,
} from './checks';
import { matchesForgeOperationResponse } from '../vendor/forge/src/response-match';
import { fakeGitLab, noSleep, repo, type RecordedCall, type Reply, type Route } from './test-support';

const SHA = 'a'.repeat(40);
const OLD_SHA = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const PROJECT = '/projects/group/app';
const prRef = { repo, number: 7 };
const metadata = {} as PluginMetadata;

function pipeline(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    iid: id,
    project_id: 1,
    sha: SHA,
    ref: 'feat',
    status: 'success',
    source: 'push',
    web_url: `https://gitlab.com/group/app/-/pipelines/${String(id)}`,
    ...extra,
  };
}

function job(id: number, name: string, status: string, extra: Record<string, unknown> = {}) {
  return { id, name, stage: 'test', status, allow_failure: false, ...extra };
}

function mergeRequest(extra: Record<string, unknown> = {}) {
  return {
    iid: 7,
    project_id: 1,
    sha: SHA,
    diff_refs: { base_sha: 'd'.repeat(40), head_sha: SHA, start_sha: 'e'.repeat(40) },
    head_pipeline: null,
    ...extra,
  };
}

interface Scenario {
  mr?: Record<string, unknown>;
  project?: Reply;
  pipelines?: unknown[] | ((call: RecordedCall) => Reply);
  jobs?: Record<number, unknown[]>;
  triggers?: Record<number, Reply>;
  statuses?: unknown[];
}

function pipelineId(call: RecordedCall): number {
  return Number(/pipelines\/(\d+)\//.exec(call.path)?.[1]);
}

function scenarioRoutes(scenario: Scenario): Route[] {
  const jobsOf = (call: RecordedCall): unknown[] => scenario.jobs?.[pipelineId(call)] ?? [];
  return [
    [`GET ${PROJECT}/merge_requests/7`, { body: mergeRequest(scenario.mr) }],
    [
      `GET ${PROJECT}`,
      scenario.project ?? {
        body: { default_branch: 'main', only_allow_merge_if_pipeline_succeeds: false },
      },
    ],
    [
      `GET ${PROJECT}/pipelines`,
      typeof scenario.pipelines === 'function'
        ? scenario.pipelines
        : { body: scenario.pipelines ?? [] },
    ],
    [new RegExp(`^GET ${PROJECT}/pipelines/\\d+/jobs$`), call => ({ body: jobsOf(call) })],
    [
      new RegExp(`^GET ${PROJECT}/pipelines/\\d+/trigger_jobs$`),
      call => scenario.triggers?.[pipelineId(call)] ?? { body: [] },
    ],
    [
      new RegExp(`^GET ${PROJECT}/repository/commits/[0-9a-f]+/statuses$`),
      { body: scenario.statuses ?? [] },
    ],
  ];
}

function stateRequest(revision?: string): Extract<ForgeRequest, { op: 'checks.state' }> {
  return { operationId: 'op-1', op: 'checks.state', ref: prRef, ...(revision ? { revision } : {}) };
}

async function readState(scenario: Scenario, revision?: string) {
  const gitlab = fakeGitLab(scenarioRoutes(scenario));
  const request = stateRequest(revision);
  const response = await handleGitLabChecksState(request, gitlab.fetch, 'secret-token');
  expectContract(request, response);
  if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks.state');
  return { value: response.result.value, gitlab };
}

/** A response the host would accept: the schema parses it and it answers the request asked. */
function expectContract(request: ForgeRequest, response: ForgeResponse): void {
  expect(forgeResponseSchema.safeParse(response).success).toBe(true);
  expect(matchesForgeOperationResponse(request, response, metadata, 'gitlab.com')).toBe(true);
}

const unitStates = (units: { unit: { name: string }; state: string }[]) =>
  Object.fromEntries(units.map(entry => [entry.unit.name, entry.state]));

describe('classifyStatus', () => {
  test.each([
    ['created', false, 'pending', null, null, 'pending'],
    ['waiting_for_resource', false, 'pending', null, null, 'pending'],
    ['preparing', false, 'pending', null, null, 'pending'],
    ['waiting_for_callback', false, 'pending', null, null, 'pending'],
    ['pending', false, 'pending', null, null, 'pending'],
    ['scheduled', false, 'pending', null, null, 'pending'],
    ['running', false, 'running', null, null, 'pending'],
    ['canceling', false, 'running', null, null, 'pending'],
    ['success', false, 'completed', 'success', 'success', 'green'],
    ['failed', false, 'completed', 'failed', 'failure', 'red'],
    ['failed', true, 'completed', 'failed', 'neutral', 'green'],
    ['canceled', false, 'completed', 'canceled', 'cancelled', 'red'],
    ['skipped', false, 'completed', 'skipped', 'skipped', 'green'],
    ['manual', false, 'completed', 'manual', 'action_required', 'gated'],
    ['manual', true, 'completed', 'manual', 'skipped', 'green'],
    ['somethingnew', false, 'unknown', null, 'unknown', 'unknown'],
  ] as const)(
    '%s (allow_failure %s)',
    (status, allowFailure, phase, nativeResult, result, state) => {
      expect(classifyStatus(status, allowFailure)).toEqual({ phase, nativeResult, result, state });
    }
  );

  test('a timeout failure reason is timed_out, and only when the job gates', () => {
    expect(classifyStatus('failed', false, 'job_execution_timeout').result).toBe('timed_out');
    expect(classifyStatus('failed', false, 'stuck_or_timeout_failure').result).toBe('timed_out');
    expect(classifyStatus('failed', false, 'script_failure').result).toBe('failure');
    expect(classifyStatus('failed', true, 'job_execution_timeout').result).toBe('neutral');
  });
});

describe('checks.state', () => {
  test('maps each job of the head pipeline to a unit, and summarizes them', async () => {
    const { value, gitlab } = await readState({
      pipelines: [pipeline(11, { status: 'running' })],
      jobs: {
        11: [
          job(103, 'lint', 'running', { stage: 'check' }),
          job(102, 'unit', 'failed', { failure_reason: 'script_failure' }),
          job(101, 'build', 'success', { stage: 'build' }),
          job(104, 'flaky', 'failed', { allow_failure: true }),
          job(105, 'deploy', 'manual', { stage: 'deploy' }),
        ],
      },
    });
    expect(value.ref).toEqual(prRef);
    expect(value.revision).toBe(SHA);
    expect(value.units.map(entry => entry.unit)).toEqual([
      { kind: 'check', id: '101', name: 'build / build' },
      { kind: 'check', id: '102', name: 'test / unit' },
      { kind: 'check', id: '103', name: 'check / lint' },
      { kind: 'check', id: '104', name: 'test / flaky' },
      { kind: 'check', id: '105', name: 'deploy / deploy' },
    ]);
    expect(unitStates(value.units)).toEqual({
      'build / build': 'green',
      'test / unit': 'red',
      'check / lint': 'pending',
      'test / flaky': 'green',
      'deploy / deploy': 'gated',
    });
    expect(value.units[0]).toMatchObject({
      nativeState: 'success',
      phase: 'completed',
      nativeResult: 'success',
      result: 'success',
      rerun: { id: '11:build', attempt: 1 },
    });
    expect(value.units[3]).toMatchObject({ nativeState: 'failed', result: 'neutral' });
    expect(value.summary).toEqual(summarizeChecks(value.units));
    expect(value.summary.state).toBe('red');
    expect(value.approvalPending).toBe(true);
    expect(value.runsPending).toBe(true);
    // The pipelines are listed for the commit, and the jobs are read with their earlier runs.
    const listing = gitlab.calls.find(call => call.path === `${PROJECT}/pipelines`);
    expect(listing?.query.get('sha')).toBe(SHA);
    expect(
      gitlab.calls.find(call => call.path.endsWith('/pipelines/11/jobs'))?.query.get('include_retried')
    ).toBe('true');
    expect(gitlab.calls.every(call => call.method === 'GET')).toBe(true);
    expect(gitlab.calls.every(call => call.headers.authorization === 'Bearer secret-token')).toBe(
      true
    );
  });

  test('a settled pipeline with every job green has no run or approval pending', async () => {
    const { value } = await readState({
      pipelines: [pipeline(11)],
      jobs: { 11: [job(101, 'unit', 'success'), job(102, 'docs', 'skipped')] },
    });
    expect(value.summary.state).toBe('green');
    expect(value.runsPending).toBe(false);
    expect(value.approvalPending).toBe(false);
  });

  test('no pipeline is no units and no run pending', async () => {
    const { value } = await readState({});
    expect(value.units).toEqual([]);
    expect(value.summary.state).toBe('none');
    expect(value.runsPending).toBe(false);
    expect(value.approvalPending).toBe(false);
  });

  test('a pipeline blocked on a manual job has finished: it settles as gated', async () => {
    const { value } = await readState({
      pipelines: [pipeline(11, { status: 'manual' })],
      jobs: { 11: [job(101, 'unit', 'success'), job(102, 'release', 'manual')] },
    });
    expect(value.summary.state).toBe('gated');
    expect(value.runsPending).toBe(false);
    expect(value.approvalPending).toBe(true);
  });

  test.each(['created', 'waiting_for_resource', 'preparing', 'pending', 'scheduled', 'canceling'])(
    'a %s pipeline is a run still pending',
    async status => {
      const { value } = await readState({ pipelines: [pipeline(11, { status })] });
      expect(value.runsPending).toBe(true);
    }
  );

  test('only the newest pipeline of a ref counts, and a child pipeline never does', async () => {
    const { value, gitlab } = await readState({
      pipelines: [
        pipeline(13, { source: 'parent_pipeline' }),
        pipeline(12),
        pipeline(11, { status: 'failed' }),
        pipeline(14, { ref: 'refs/merge-requests/7/head', source: 'merge_request_event' }),
      ],
      jobs: {
        11: [job(101, 'unit', 'failed')],
        12: [job(111, 'unit', 'success')],
        14: [job(121, 'mr-unit', 'success')],
      },
    });
    expect(value.units.map(entry => entry.unit.name)).toEqual(['test / unit', 'test / mr-unit']);
    expect(value.summary.state).toBe('green');
    const read = gitlab.calls.map(call => call.path).filter(path => path.includes('/pipelines/'));
    expect(read.some(path => path.includes('/pipelines/11/'))).toBe(false);
    expect(read.some(path => path.includes('/pipelines/13/'))).toBe(false);
  });

  test('a retried job reports its newest run, and the number of runs as its attempt', async () => {
    const { value } = await readState({
      pipelines: [pipeline(11)],
      jobs: {
        11: [
          job(103, 'unit', 'success'),
          job(102, 'unit', 'failed'),
          job(101, 'unit', 'failed'),
          job(104, 'lint', 'success'),
        ],
      },
    });
    expect(value.units.map(entry => entry.unit.id)).toEqual(['103', '104']);
    expect(value.units[0]?.rerun).toEqual({ id: '11:unit', attempt: 3 });
    expect(value.units[1]?.rerun).toEqual({ id: '11:lint', attempt: 1 });
  });

  test('a merged-results head pipeline runs on another commit and still counts', async () => {
    const merged = pipeline(20, {
      sha: MERGE_SHA,
      ref: 'refs/merge-requests/7/merge',
      source: 'merge_request_event',
    });
    const { value, gitlab } = await readState({
      mr: { head_pipeline: merged },
      pipelines: [],
      jobs: { 20: [job(201, 'unit', 'failed')] },
    });
    expect(value.revision).toBe(SHA);
    expect(value.units.map(entry => entry.unit.id)).toEqual(['201']);
    expect(value.summary.state).toBe('red');
    // Its statuses are those of the merge commit it ran on.
    expect(
      gitlab.calls.some(call => call.path === `${PROJECT}/repository/commits/${MERGE_SHA}/statuses`)
    ).toBe(true);
  });

  test('a head pipeline of another project is not read', async () => {
    const { value } = await readState({
      mr: { head_pipeline: pipeline(30, { project_id: 99 }) },
      jobs: { 30: [job(301, 'unit', 'failed')] },
    });
    expect(value.units).toEqual([]);
  });

  test('a head pipeline already listed for the commit is read once', async () => {
    const listed = pipeline(11);
    const { gitlab } = await readState({
      mr: { head_pipeline: listed },
      pipelines: [listed],
      jobs: { 11: [job(101, 'unit', 'success')] },
    });
    expect(gitlab.calls.filter(call => call.path.endsWith('/pipelines/11/jobs'))).toHaveLength(1);
  });

  test('an explicit revision reads the checks of that commit, not the head pipeline', async () => {
    const { value, gitlab } = await readState(
      {
        mr: { head_pipeline: pipeline(20, { sha: SHA }) },
        pipelines: (call: RecordedCall) => ({
          body: call.query.get('sha') === OLD_SHA ? [pipeline(5, { sha: OLD_SHA })] : [],
        }),
        jobs: { 5: [job(51, 'unit', 'failed')], 20: [job(201, 'unit', 'success')] },
      },
      OLD_SHA
    );
    expect(value.revision).toBe(OLD_SHA);
    expect(value.units.map(entry => entry.unit.id)).toEqual(['51']);
    expect(gitlab.calls.some(call => call.path.includes('/pipelines/20/'))).toBe(false);
  });

  test('a failed pipeline without a red job reports a pipeline unit', async () => {
    const { value } = await readState({
      pipelines: [pipeline(11, { status: 'failed' })],
      jobs: { 11: [] },
    });
    expect(value.units).toEqual([
      {
        unit: { kind: 'check', id: 'pipeline-11', name: 'pipeline' },
        nativeState: 'failed',
        phase: 'completed',
        nativeResult: 'failed',
        result: 'failure',
        state: 'red',
        rerun: null,
      },
    ]);
    expect(value.summary.state).toBe('red');
  });

  test('a failed pipeline that already has a red job adds no pipeline unit', async () => {
    const { value } = await readState({
      pipelines: [pipeline(11, { status: 'failed' })],
      jobs: { 11: [job(101, 'unit', 'failed')] },
    });
    expect(value.units).toHaveLength(1);
  });

  describe('trigger jobs', () => {
    test('are check units that cannot be rerun, so a failed downstream pipeline is red', async () => {
      const { value } = await readState({
        pipelines: [pipeline(11)],
        jobs: { 11: [job(101, 'unit', 'success')] },
        triggers: { 11: { body: [job(102, 'downstream', 'failed', { stage: 'deploy' })] } },
      });
      expect(value.units[1]).toMatchObject({
        unit: { kind: 'check', id: 'bridge-102', name: 'deploy / downstream' },
        state: 'red',
        rerun: null,
      });
      expect(value.summary.state).toBe('red');
    });

    test('are read from the older route when the instance has no trigger_jobs route', async () => {
      const legacy = fakeGitLab([
        [`GET ${PROJECT}/pipelines/11/trigger_jobs`, { status: 404, body: { error: '404 Not Found' } }],
        [`GET ${PROJECT}/pipelines/11/bridges`, { body: [job(102, 'downstream', 'success')] }],
        ...scenarioRoutes({ pipelines: [pipeline(11)], jobs: { 11: [job(101, 'unit', 'success')] } }),
      ]);
      const response = await handleGitLabChecksState(stateRequest(), legacy.fetch, 't');
      if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected state');
      expect(response.result.value.units.map(entry => entry.unit.id)).toEqual(['101', 'bridge-102']);
      expect(legacy.calls.some(call => call.path.endsWith('/bridges'))).toBe(true);
    });

    test('a pipeline that is gone fails the read rather than reading as none', async () => {
      const routes: Route[] = [
        [`GET ${PROJECT}/pipelines/11/trigger_jobs`, { status: 404, body: { message: '404 Not Found' } }],
        [`GET ${PROJECT}/pipelines/11/bridges`, { status: 404, body: { message: '404 Not Found' } }],
        ...scenarioRoutes({ pipelines: [pipeline(11)], jobs: { 11: [] } }),
      ];
      await expect(
        handleGitLabChecksState(stateRequest(), fakeGitLab(routes).fetch, 't')
      ).rejects.toMatchObject({ detail: { kind: 'not_found' } });
    });
  });

  describe('external commit statuses', () => {
    const external = (id: number, name: string, status: string, extra = {}) => ({
      id,
      name,
      status,
      allow_failure: false,
      ref: 'feat',
      sha: SHA,
      pipeline_id: 11,
      ...extra,
    });

    test('are commit_status units; CI jobs and other pipelines in the same list are not', async () => {
      const { value, gitlab } = await readState({
        pipelines: [pipeline(11)],
        jobs: { 11: [job(101, 'unit', 'success')] },
        statuses: [
          external(101, 'unit', 'success'),
          external(150, 'jenkins', 'failed'),
          external(149, 'jenkins', 'success'),
          external(160, 'sonar', 'pending'),
          external(170, 'unit', 'failed', { pipeline_id: 9 }),
          external(171, 'optional', 'failed', { allow_failure: true }),
        ],
      });
      expect(value.units.filter(entry => entry.unit.kind === 'commit_status')).toEqual([
        expect.objectContaining({
          unit: { kind: 'commit_status', id: '150', name: 'jenkins' },
          state: 'red',
          rerun: null,
        }),
        expect.objectContaining({
          unit: { kind: 'commit_status', id: '160', name: 'sonar' },
          state: 'pending',
        }),
        expect.objectContaining({
          unit: { kind: 'commit_status', id: '171', name: 'optional' },
          state: 'green',
        }),
      ]);
      const read = gitlab.calls.find(call => call.path.endsWith('/statuses'));
      expect(read?.query.get('pipeline_id')).toBe('11');
      expect(read?.query.get('ref')).toBe('feat');
    });

    test('a row that names no pipeline is read as belonging to the pipeline asked for', async () => {
      const { value } = await readState({
        pipelines: [pipeline(11)],
        statuses: [{ id: 150, name: 'jenkins', status: 'success' }],
      });
      expect(value.units.map(entry => entry.unit.name)).toEqual(['jenkins']);
    });
  });

  describe('pagination', () => {
    test('every page of pipelines and of jobs is read', async () => {
      const gitlab = fakeGitLab([
        [
          `GET ${PROJECT}/merge_requests/7`,
          { body: mergeRequest() },
        ],
        [`GET ${PROJECT}`, { body: { only_allow_merge_if_pipeline_succeeds: false } }],
        [
          `GET ${PROJECT}/pipelines`,
          call =>
            call.query.get('page') === '2'
              ? { body: [pipeline(11)], headers: { 'x-next-page': '' } }
              : { body: [pipeline(10, { ref: 'other' })], headers: { 'x-next-page': '2' } },
        ],
        [
          new RegExp(`^GET ${PROJECT}/pipelines/\\d+/jobs$`),
          call =>
            call.query.get('page') === '2'
              ? { body: [job(102, 'second', 'success')], headers: { 'x-next-page': '' } }
              : { body: [job(101, 'first', 'success')], headers: { 'x-next-page': '2' } },
        ],
        [new RegExp(`^GET ${PROJECT}/pipelines/\\d+/trigger_jobs$`), { body: [] }],
        [new RegExp(`/statuses$`), { body: [] }],
      ]);
      const response = await handleGitLabChecksState(stateRequest(), gitlab.fetch, 't');
      if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected state');
      // Both pipelines are current (distinct refs), each with both pages of jobs.
      expect(response.result.value.units).toHaveLength(4);
    });
  });

  describe('required checks', () => {
    const settings = (value: unknown) => ({
      body: { default_branch: 'main', only_allow_merge_if_pipeline_succeeds: value },
    });

    test('are the blocking units when the project merges only successful pipelines', async () => {
      const { value } = await readState({
        project: settings(true),
        pipelines: [pipeline(11, { status: 'running' })],
        jobs: {
          11: [
            job(101, 'unit', 'success'),
            job(102, 'lint', 'running'),
            job(103, 'flaky', 'failed', { allow_failure: true }),
          ],
        },
      });
      expect(value.required?.units.map(entry => entry.unit.name)).toEqual(['test / unit', 'test / lint']);
      expect(value.required?.summary.state).toBe('pending');
      expect(value.requiredUnknownReason).toBeNull();
    });

    test('are a pending expected pipeline while none has been created', async () => {
      const { value } = await readState({ project: settings(true) });
      expect(value.required?.units).toEqual([
        {
          unit: { kind: 'check', id: 'pipeline', name: 'pipeline' },
          nativeState: 'expected',
          phase: 'pending',
          nativeResult: null,
          result: null,
          state: 'pending',
        },
      ]);
      expect(value.required?.summary.counts.pending).toBe(1);
    });

    test('are a known empty set when the project does not require pipelines', async () => {
      const { value } = await readState({
        project: settings(false),
        pipelines: [pipeline(11)],
        jobs: { 11: [job(101, 'unit', 'failed')] },
      });
      expect(value.required).toEqual({ units: [], summary: summarizeChecks([]) });
      expect(value.summary.state).toBe('red');
    });

    test('are unknown, with the reason, when the project settings cannot be read', async () => {
      const { value } = await readState({
        project: { status: 403, body: { message: '403 Forbidden' } },
        pipelines: [pipeline(11)],
        jobs: { 11: [job(101, 'unit', 'success')] },
      });
      expect(value.required).toBeNull();
      expect(value.requiredUnknownReason).toContain('HTTP 403');
      // The check facts are still returned.
      expect(value.units).toHaveLength(1);
    });

    test('are unknown when GitLab does not report the setting', async () => {
      const { value } = await readState({ project: { body: { default_branch: 'main' } } });
      expect(value.required).toBeNull();
      expect(value.requiredUnknownReason).toContain('whether merging requires a successful pipeline');
    });

    test('are unknown when the settings read takes longer than its bound', async () => {
      // The pending timer keeps the event loop alive until the deadline's own timer fires.
      const never: Fetch = (_input, init) =>
        new Promise((_resolve, reject) => {
          const hold = setTimeout(() => {
            reject(new Error('the deadline never aborted the request'));
          }, 3000);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(hold);
            reject(new Error('aborted'));
          });
        });
      const policy = await readPolicy(never, 't', repo, 5);
      expect(policy).toEqual({
        pipelineMustSucceed: null,
        reason: 'the project settings read did not answer within 5 ms',
      });
    });
  });

  test('a merge request that does not exist fails the read', async () => {
    const gitlab = fakeGitLab([
      [`GET ${PROJECT}/merge_requests/7`, { status: 404, body: { message: '404 Not found' } }],
    ]);
    await expect(handleGitLabChecksState(stateRequest(), gitlab.fetch, 't')).rejects.toMatchObject({
      detail: { kind: 'not_found', status: 404 },
    });
  });

  test('a merge request without a head commit fails the read', async () => {
    const gitlab = fakeGitLab(scenarioRoutes({ mr: { sha: null, diff_refs: null } }));
    await expect(handleGitLabChecksState(stateRequest(), gitlab.fetch, 't')).rejects.toBeInstanceOf(
      GitLabError
    );
  });
});

describe('checks.commit', () => {
  function commitRequest(at: Extract<ForgeRequest, { op: 'checks.commit' }>['at']) {
    return { operationId: 'op-2', op: 'checks.commit', repo, at } satisfies ForgeRequest;
  }

  test('at a revision reads that commit and carries no required set', async () => {
    const gitlab = fakeGitLab(
      scenarioRoutes({
        pipelines: [pipeline(11)],
        jobs: { 11: [job(101, 'unit', 'success')] },
      })
    );
    const request = commitRequest({ kind: 'revision', revision: SHA });
    const response = await handleGitLabChecksCommit(request, gitlab.fetch, 't');
    expectContract(request, response);
    if (!response.ok || response.result.op !== 'checks.commit') throw new Error('expected commit');
    expect(response.result.value).toMatchObject({
      repo,
      branch: null,
      revision: SHA,
      runsPending: false,
      approvalPending: false,
    });
    expect(response.result.value.units).toHaveLength(1);
    expect('required' in response.result.value).toBe(false);
  });

  test('at the default branch reads the head of that branch', async () => {
    const gitlab = fakeGitLab([
      ...scenarioRoutes({ pipelines: [pipeline(11, { ref: 'main' })], jobs: { 11: [job(101, 'unit', 'failed')] } }),
      [`GET ${PROJECT}/repository/branches/main`, { body: { name: 'main', commit: { id: SHA } } }],
    ]);
    const request = commitRequest({ kind: 'default_branch' });
    const response = await handleGitLabChecksCommit(request, gitlab.fetch, 't');
    expectContract(request, response);
    if (!response.ok || response.result.op !== 'checks.commit') throw new Error('expected commit');
    expect(response.result.value.branch).toBe('main');
    expect(response.result.value.revision).toBe(SHA);
    expect(response.result.value.summary.state).toBe('red');
  });

  test('a project without a default branch is not_found', async () => {
    const gitlab = fakeGitLab([[`GET ${PROJECT}`, { body: { default_branch: null } }]]);
    const response = await handleGitLabChecksCommit(
      commitRequest({ kind: 'default_branch' }),
      gitlab.fetch,
      't'
    );
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'not_found', message: 'group/app reports no default branch' },
    });
  });
});

describe('checks.logs', () => {
  const logRequest = (
    id: string,
    kind: 'check' | 'commit_status' = 'check',
    maxBytes?: number
  ): Extract<ForgeRequest, { op: 'checks.logs' }> => ({
    operationId: 'op-3',
    op: 'checks.logs',
    repo,
    unit: { kind, id, name: 'test / unit' },
    ...(maxBytes ? { maxBytes } : {}),
  });

  /** The trace is plain text, which the JSON-only fake cannot serve, so it is answered here. */
  function withTrace(
    jobBody: Reply,
    trace: Response | (() => Response)
  ): { fetch: Fetch; calls: { path: string; accept: string | undefined }[] } {
    const gitlab = fakeGitLab([[new RegExp(`^GET ${PROJECT}/jobs/\\d+$`), jobBody]]);
    const calls: { path: string; accept: string | undefined }[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const path = decodeURIComponent(url.pathname.replace(/^\/api\/v4/, ''));
      if (path.endsWith('/trace')) {
        calls.push({ path, accept: new Headers(init?.headers).get('accept') ?? undefined });
        return typeof trace === 'function' ? trace() : trace;
      }
      return gitlab.fetch(input, init);
    };
    return { fetch: fetchImpl, calls };
  }

  const found: Reply = { body: { id: 101, name: 'unit', status: 'failed' } };

  async function readLog(request: Extract<ForgeRequest, { op: 'checks.logs' }>, fetchImpl: Fetch) {
    const response = await handleGitLabChecksLogs(request, fetchImpl, 'secret-token');
    expectContract(request, response);
    if (!response.ok || response.result.op !== 'checks.logs') throw new Error('expected logs');
    return response.result.value;
  }

  test('a job log is returned as written', async () => {
    const trace = withTrace(found, new Response('Running tests\nFAILED test_a\n'));
    const value = await readLog(logRequest('101'), trace.fetch);
    expect(value.log).toEqual({
      kind: 'text',
      text: 'Running tests\nFAILED test_a\n',
      truncated: false,
      totalBytes: 28,
    });
    expect(trace.calls).toEqual([{ path: `${PROJECT}/jobs/101/trace`, accept: 'text/plain' }]);
  });

  test('a log longer than maxBytes keeps its end and says how long it was', async () => {
    const trace = withTrace(found, new Response('0123456789'));
    const value = await readLog(logRequest('101', 'check', 4), trace.fetch);
    expect(value.log).toEqual({ kind: 'text', text: '6789', truncated: true, totalBytes: 10 });
  });

  test('a log is cut on a character, never inside one', async () => {
    const trace = withTrace(found, new Response('abéé')); // 6 bytes
    const value = await readLog(logRequest('101', 'check', 3), trace.fetch);
    expect(value.log).toMatchObject({ kind: 'text', text: 'é', truncated: true, totalBytes: 6 });
  });

  test('a log is held to 64 KiB when no size is asked for', async () => {
    const trace = withTrace(found, new Response('x'.repeat(100_000)));
    const value = await readLog(logRequest('101'), trace.fetch);
    expect(value.log).toMatchObject({ kind: 'text', truncated: true, totalBytes: 100_000 });
    expect(value.log.kind === 'text' ? value.log.text.length : 0).toBe(64 * 1024);
  });

  test('an empty log is an empty text', async () => {
    const trace = withTrace(found, new Response(null));
    const value = await readLog(logRequest('101'), trace.fetch);
    expect(value.log).toEqual({ kind: 'text', text: '', truncated: false, totalBytes: 0 });
  });

  test('a job with no log written, erased or expired is log_unavailable', async () => {
    const trace = withTrace(found, new Response('{"message":"404 Not Found"}', { status: 404 }));
    const value = await readLog(logRequest('101'), trace.fetch);
    expect(value.log).toEqual({ kind: 'none', reason: 'log_unavailable' });
  });

  test('a job the project does not have is not_found', async () => {
    const trace = withTrace({ status: 404, body: { message: '404 Not found' } }, new Response('x'));
    await expect(handleGitLabChecksLogs(logRequest('999'), trace.fetch, 't')).rejects.toMatchObject({
      detail: { kind: 'not_found' },
    });
    expect(trace.calls).toEqual([]);
  });

  test('a log GitLab refuses to serve is an error, not an absent log', async () => {
    const trace = withTrace(found, new Response('{"message":"403 Forbidden"}', { status: 403 }));
    await expect(handleGitLabChecksLogs(logRequest('101'), trace.fetch, 't')).rejects.toMatchObject({
      detail: { kind: 'authorization', status: 403 },
    });
  });

  test('a download cut off mid-body is unavailable', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('connection reset'));
      },
    });
    const trace = withTrace(found, new Response(body));
    await expect(handleGitLabChecksLogs(logRequest('101'), trace.fetch, 't')).rejects.toMatchObject({
      detail: { kind: 'unavailable' },
    });
  });

  test.each([
    ['a commit status', 'commit_status', '150'],
    ['a trigger job', 'check', 'bridge-102'],
    ['a pipeline unit', 'check', 'pipeline-11'],
  ] as const)('%s has no log, and nothing is read', async (_label, kind, id) => {
    const gitlab = fakeGitLab([]);
    const value = await readLog(logRequest(id, kind), gitlab.fetch);
    expect(value.log).toEqual({ kind: 'none', reason: 'unit_has_no_log' });
    expect(gitlab.calls).toEqual([]);
  });

  test('a check id GitLab never reported is not_found', async () => {
    const gitlab = fakeGitLab([]);
    await expect(handleGitLabChecksLogs(logRequest('not-a-job'), gitlab.fetch, 't')).rejects.toMatchObject({
      detail: { kind: 'not_found' },
    });
    expect(gitlab.calls).toEqual([]);
  });
});

describe('checks.rerun', () => {
  const FAILED = job(101, 'unit', 'failed', { pipeline: { id: 11, sha: SHA } });
  const group = { id: '11:unit', attempt: 1 };
  type Selected = Extract<ForgeMutationRequest, { op: 'checks.rerun' }>['units'][number];
  const selected = (id = '101', name = 'test / unit', rerun: typeof group | null = group): Selected => ({
    unit: { kind: 'check', id, name },
    rerun,
  });

  function rerunRequest(units = [selected()], revision = SHA): Extract<ForgeMutationRequest, { op: 'checks.rerun' }> {
    return { operationId: 'op-4', op: 'checks.rerun', ref: prRef, revision, units };
  }

  /** A project where `retry` creates the next run of the job, as GitLab does. */
  function retrying(options: {
    jobs?: Record<number, Record<string, unknown>>;
    pipelineJobs?: unknown[];
    mr?: Record<string, unknown>;
    retry?: (call: RecordedCall, created: unknown[]) => Reply;
    acceptedButUnseen?: boolean;
  } = {}) {
    const pipelineJobs = [...(options.pipelineJobs ?? [FAILED])];
    const jobs: Record<number, Record<string, unknown>> = options.jobs ?? { 101: FAILED };
    const gitlab = fakeGitLab([
      [`GET ${PROJECT}/merge_requests/7`, { body: mergeRequest(options.mr) }],
      [new RegExp(`^GET ${PROJECT}/jobs/\\d+$`), call => {
        const found = jobs[Number(call.path.split('/').at(-1))];
        return found ? { body: found } : { status: 404, body: { message: '404 Not found' } };
      }],
      [`GET ${PROJECT}/pipelines/11/jobs`, () => ({ body: pipelineJobs })],
      [new RegExp(`^POST ${PROJECT}/jobs/\\d+/retry$`), call => {
        if (options.retry) return options.retry(call, pipelineJobs);
        const id = Number(call.path.split('/').at(-2));
        const old = pipelineJobs.find(row => (row as { id: number }).id === id) as { name: string };
        const next = job(id + 100, old.name, 'pending');
        if (!options.acceptedButUnseen) pipelineJobs.push(next);
        return { status: 201, body: next };
      }],
    ]);
    return gitlab;
  }

  async function rerun(request: Extract<ForgeMutationRequest, { op: 'checks.rerun' }>, gitlab: ReturnType<typeof fakeGitLab>, sleep: Sleep = noSleep) {
    const response = await handleGitLabChecksRerun(request, gitlab.fetch, 'secret-token', sleep);
    expectContract(request, response);
    return response;
  }

  test('retries the selected job and proves a newer run exists', async () => {
    const gitlab = retrying();
    const response = await rerun(rerunRequest(), gitlab);
    expect(response).toEqual({
      operationId: 'op-4',
      ok: true,
      result: {
        op: 'checks.rerun',
        value: {
          target: prRef,
          outcome: 'applied',
          changed: true,
          ref: prRef,
          revision: SHA,
          units: [{ unit: selected().unit, rerun: { id: '11:unit', attempt: 2 } }],
        },
      },
    });
    expect(gitlab.writes().map(call => `${call.method} ${call.path}`)).toEqual([
      `POST ${PROJECT}/jobs/101/retry`,
    ]);
  });

  test('retries only the selected jobs, one write each, across pipelines of one revision', async () => {
    const lint = job(102, 'lint', 'canceled', { stage: 'check', pipeline: { id: 11, sha: SHA } });
    const gitlab = retrying({
      jobs: { 101: FAILED, 102: lint },
      pipelineJobs: [FAILED, lint, job(103, 'docs', 'failed')],
    });
    const response = await rerun(
      rerunRequest([
        selected(),
        selected('102', 'check / lint', { id: '11:lint', attempt: 1 }),
      ]),
      gitlab
    );
    expect(response.ok).toBe(true);
    expect(gitlab.writes().map(call => call.path)).toEqual([
      `${PROJECT}/jobs/101/retry`,
      `${PROJECT}/jobs/102/retry`,
    ]);
  });

  test('a timed-out job is eligible, and the second retry proves its own newer run', async () => {
    const timedOut = job(101, 'unit', 'failed', {
      failure_reason: 'job_execution_timeout',
      pipeline: { id: 11, sha: SHA },
    });
    const response = await rerun(rerunRequest(), retrying({ jobs: { 101: timedOut }, pipelineJobs: [timedOut] }));
    expect(response.ok).toBe(true);
  });

  test('a job of the merge request head pipeline on a merged-results commit is eligible', async () => {
    const merged = job(101, 'unit', 'failed', { pipeline: { id: 11, sha: MERGE_SHA } });
    const gitlab = retrying({
      jobs: { 101: merged },
      pipelineJobs: [merged],
      mr: { head_pipeline: pipeline(11, { sha: MERGE_SHA, ref: 'refs/merge-requests/7/merge' }) },
    });
    expect((await rerun(rerunRequest(), gitlab)).ok).toBe(true);
  });

  test('waits between reads until the newer run appears', async () => {
    const waits: number[] = [];
    let reads = 0;
    const lagging = fakeGitLab([
      [`GET ${PROJECT}/merge_requests/7`, { body: mergeRequest() }],
      [`GET ${PROJECT}/jobs/101`, { body: FAILED }],
      [
        `GET ${PROJECT}/pipelines/11/jobs`,
        () => {
          reads += 1;
          // The first read validates the selection; the retry is then seen on the fourth read.
          return { body: reads >= 4 ? [FAILED, job(201, 'unit', 'pending')] : [FAILED] };
        },
      ],
      [`POST ${PROJECT}/jobs/101/retry`, { status: 201, body: job(201, 'unit', 'pending') }],
    ]);
    const response = await rerun(rerunRequest(), lagging, async ms => {
      waits.push(ms);
    });
    expect(response.ok).toBe(true);
    expect(waits).toEqual([1000, 2000]);
  });

  describe('refusals before any write', () => {
    async function refusal(
      request: Extract<ForgeMutationRequest, { op: 'checks.rerun' }>,
      gitlab: ReturnType<typeof fakeGitLab>,
      kind: string,
      message: string
    ) {
      const response = await rerun(request, gitlab);
      expect(response).toMatchObject({
        ok: false,
        error: { kind, message },
        mutation: {
          op: 'checks.rerun',
          target: prRef,
          outcome: 'refused',
          rerun: { revision: request.revision, requested: request.units, observed: [] },
        },
      });
      expect(gitlab.writes()).toEqual([]);
    }

    test('the head moved since the checks were observed', async () => {
      await refusal(
        rerunRequest([selected()], OLD_SHA),
        retrying(),
        'conflict',
        'Merge request head differs from rerun revision'
      );
    });

    const unsupported: [string, Selected][] = [
      ['a commit status', { unit: { kind: 'commit_status', id: '150', name: 'jenkins' }, rerun: null }],
      ['a unit without a rerun group', selected('101', 'test / unit', null)],
      ['a trigger job', { unit: { kind: 'check', id: 'bridge-102', name: 'deploy / downstream' }, rerun: group }],
    ];
    test.each(unsupported)('%s does not support reruns', async (_label, unit) => {
      await refusal(
        rerunRequest([unit]),
        retrying(),
        'unsupported_op',
        'Selected unit does not support reruns'
      );
    });

    test('a unit is refused even when another selected unit is eligible', async () => {
      await refusal(
        rerunRequest([
          selected(),
          { unit: { kind: 'commit_status', id: '150', name: 'jenkins' }, rerun: null },
        ]),
        retrying(),
        'unsupported_op',
        'Selected unit does not support reruns'
      );
    });

    test('a job GitLab does not have is not_found', async () => {
      const response = await rerun(rerunRequest([selected('999')]), retrying());
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'not_found' },
        mutation: { outcome: 'refused' },
      });
    });

    test('a job of another commit', async () => {
      const elsewhere = job(101, 'unit', 'failed', { pipeline: { id: 11, sha: OLD_SHA } });
      await refusal(
        rerunRequest(),
        retrying({ jobs: { 101: elsewhere } }),
        'conflict',
        'Selected check does not belong to a pipeline of the requested revision'
      );
    });

    test('a name that is not the job named', async () => {
      await refusal(
        rerunRequest([selected('101', 'test / other')]),
        retrying(),
        'conflict',
        'Selected check does not match the GitLab job'
      );
    });

    test('a job that is no longer the newest run of its name', async () => {
      const newer = job(201, 'unit', 'failed', { pipeline: { id: 11, sha: SHA } });
      await refusal(
        rerunRequest(),
        retrying({ pipelineJobs: [FAILED, newer] }),
        'conflict',
        'Selected check is not the latest run of its job'
      );
    });

    test.each([
      ['a stale attempt', { id: '11:unit', attempt: 2 }],
      ['another rerun group', { id: '12:unit', attempt: 1 }],
    ])('%s', async (_label, wrong) => {
      await refusal(
        rerunRequest([selected('101', 'test / unit', wrong)]),
        retrying(),
        'conflict',
        'Selected check is not in the rerun group and attempt it names'
      );
    });

    test.each([['success'], ['running'], ['manual'], ['skipped']])('a %s job is not a failed check', async status => {
      const current = job(101, 'unit', status, { pipeline: { id: 11, sha: SHA } });
      await refusal(
        rerunRequest(),
        retrying({ jobs: { 101: current }, pipelineJobs: [current] }),
        'conflict',
        'Selected check is not an eligible failed check at the requested revision'
      );
    });

    test('a failure that is allowed is not a failed check', async () => {
      const allowed = job(101, 'unit', 'failed', { allow_failure: true, pipeline: { id: 11, sha: SHA } });
      await refusal(
        rerunRequest(),
        retrying({ jobs: { 101: allowed }, pipelineJobs: [allowed] }),
        'conflict',
        'Selected check is not an eligible failed check at the requested revision'
      );
    });
  });

  describe('write outcomes', () => {
    test('a retry GitLab refuses before accepting it is refused', async () => {
      const gitlab = retrying({
        retry: () => ({ status: 403, body: { message: '403 Forbidden' } }),
      });
      const response = await rerun(rerunRequest(), gitlab);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'authorization', status: 403 },
        mutation: { outcome: 'refused', rerun: { observed: [] } },
      });
    });

    test('a retry rate limited is refused', async () => {
      const gitlab = retrying({
        retry: () => ({ status: 429, body: { message: 'Retry later' }, headers: { 'retry-after': '30' } }),
      });
      const response = await rerun(rerunRequest(), gitlab);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'rate_limited' },
        mutation: { outcome: 'refused' },
      });
    });

    test('a retry accepted but never seen in the pipeline fails verification after the waits', async () => {
      const waits: number[] = [];
      const gitlab = retrying({ acceptedButUnseen: true });
      const response = await rerun(rerunRequest(), gitlab, async ms => {
        waits.push(ms);
      });
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'invalid_response' },
        mutation: {
          outcome: 'verification_failed',
          leaveBehind: 'acknowledged job retries may remain',
          rerun: { revision: SHA, observed: [] },
        },
      });
      expect(waits).toEqual([1000, 2000, 3000, 4000, 5000]);
      expect(gitlab.writes()).toHaveLength(1);
    });

    test('a retry whose answer was lost is unknown', async () => {
      const inner = retrying();
      const lost: Fetch = (input, init) => {
        if ((init?.method ?? 'GET') === 'POST') return Promise.reject(new Error('socket closed'));
        return inner.fetch(input, init);
      };
      const request = rerunRequest();
      const response = await handleGitLabChecksRerun(request, lost, 't', noSleep);
      expectContract(request, response);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'unavailable' },
        mutation: { outcome: 'outcome_unknown', rerun: { observed: [] } },
      });
    });

    test('a server error answering the retry is unknown, as GitLab may have started it', async () => {
      const gitlab = retrying({ retry: () => ({ status: 502, body: { message: 'bad gateway' } }) });
      const response = await rerun(rerunRequest(), gitlab);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'unavailable', status: 502 },
        mutation: { outcome: 'outcome_unknown' },
      });
    });

    test('a refusal after an earlier retry was accepted reports what was observed', async () => {
      const lint = job(102, 'lint', 'failed', { stage: 'check', pipeline: { id: 11, sha: SHA } });
      let retries = 0;
      const gitlab = retrying({
        jobs: { 101: FAILED, 102: lint },
        pipelineJobs: [FAILED, lint],
        retry: (call, created) => {
          retries += 1;
          if (retries === 2) return { status: 403, body: { message: '403 Forbidden' } };
          const next = job(Number(call.path.split('/').at(-2)) + 100, 'unit', 'pending');
          created.push(next);
          return { status: 201, body: next };
        },
      });
      const request = rerunRequest([
        selected(),
        selected('102', 'check / lint', { id: '11:lint', attempt: 1 }),
      ]);
      const response = await rerun(request, gitlab);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'authorization' },
        mutation: {
          outcome: 'verification_failed',
          rerun: { observed: [{ unit: selected().unit, rerun: { id: '11:unit', attempt: 2 } }] },
        },
      });
    });
  });
});
