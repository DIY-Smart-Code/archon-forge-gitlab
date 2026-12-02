/**
 * Checks on GitLab: `checks.state`, `checks.commit`, `checks.logs` and `checks.rerun`.
 *
 * What a check unit is. A GitLab pipeline is made of jobs, and GitLab calls a job that starts a
 * downstream pipeline a trigger job (formerly a bridge). Each job and each trigger job of a
 * relevant pipeline is a `check` unit; an external commit status (`POST /statuses/:sha`) is a
 * `commit_status` unit. A unit's name is `<stage> / <job name>`: job names are unique within a
 * pipeline, the stage tells an agent where in the pipeline it sits.
 *
 * Which pipelines are relevant. A commit's checks are the pipelines of the repository's own
 * project at that commit, the newest one per ref (so a pipeline run again on the same ref
 * replaces the older run, and a branch pipeline and a merge request pipeline both count), minus
 * child pipelines, whose result reaches the parent through its trigger job. For a merge request's
 * head, its `head_pipeline` is added when listing by commit would miss it: a merged-results
 * pipeline runs on a synthetic merge commit, not on the head. A pipeline that ran in a fork
 * project belongs to the fork, so its job ids cannot be addressed under `repo` by `checks.logs`
 * or `checks.rerun`; it is not read, and a project that requires successful pipelines then
 * reports the required pipeline as not reported yet rather than green.
 *
 * Status mapping (see `classifyStatus`). `allow_failure` decides whether a failure gates, as it
 * does for GitLab's own pipeline status: a failed job that may fail is `neutral` (green), and an
 * optional manual job is `skipped`; a manual job that blocks the pipeline is `action_required`,
 * which the contract gates rather than reds. `canceled` is `cancelled` (red).
 *
 * What is required. GitLab has no list of required contexts. When the project allows merging
 * only if the pipeline succeeds (`only_allow_merge_if_pipeline_succeeds`), the required units are
 * the units that block the pipeline, those without `allow_failure`, and a pipeline that has not
 * been created yet is a pending `expected` unit. Otherwise nothing is required. When the setting
 * cannot be read, `required` is null with the reason, so nothing settles on a guess. External
 * status checks (a Premium merge request feature) are not read.
 */

import { z } from 'zod';
import {
  CHECKS_LOGS_DEFAULT_BYTES,
  concludedCheckStates,
  summarizeChecks,
  type CheckObservation,
  type ChecksObservation,
  type ForgeMutationFailure,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
  type SelectedCheck,
} from '@archon/forge/operations';
import type { CheckResult, RepoRef } from '@archon/forge';
import {
  GitLabError,
  gitlabErrorDetail,
  gitlabGet,
  gitlabPages,
  gitlabRequest,
  gitlabResponseError,
  gitlabSend,
  projectUrl,
  type Fetch,
  type Sleep,
} from './api';
import { applied, failure } from './mutation-outcome';

const pipelineSchema = z.looseObject({
  id: z.number().int(),
  project_id: z.number().int(),
  sha: z.string().min(1),
  ref: z.string().min(1),
  status: z.string().min(1),
  source: z.string().nullable().optional(),
});
type Pipeline = z.infer<typeof pipelineSchema>;

const mergeRequestSchema = z.looseObject({
  project_id: z.number().int(),
  sha: z.string().nullable(),
  diff_refs: z.looseObject({ head_sha: z.string().nullable() }).nullable().optional(),
  head_pipeline: pipelineSchema.nullable().optional(),
});
type MergeRequest = z.infer<typeof mergeRequestSchema>;

/** A job or a trigger job as a pipeline lists it. */
const jobSchema = z.looseObject({
  id: z.number().int(),
  name: z.string().min(1),
  stage: z.string().nullable().optional(),
  status: z.string().min(1),
  allow_failure: z.boolean().optional(),
  failure_reason: z.string().nullable().optional(),
});
type Job = z.infer<typeof jobSchema>;

/** One job read by id, with the pipeline that owns it. */
const jobDetailSchema = jobSchema.extend({
  pipeline: z.looseObject({ id: z.number().int(), sha: z.string().min(1) }),
});
type JobDetail = z.infer<typeof jobDetailSchema>;

const commitStatusSchema = z.looseObject({
  id: z.number().int(),
  name: z.string().min(1),
  status: z.string().min(1),
  allow_failure: z.boolean().optional(),
  pipeline_id: z.number().int().nullable().optional(),
});
type CommitStatus = z.infer<typeof commitStatusSchema>;

const projectSchema = z.looseObject({
  default_branch: z.string().nullable().optional(),
  only_allow_merge_if_pipeline_succeeds: z.boolean().optional(),
});
const branchSchema = z.looseObject({
  name: z.string().min(1),
  commit: z.looseObject({ id: z.string().min(1) }),
});

function fail(message: string): never {
  throw new GitLabError({ kind: 'forge_error', message });
}

function headSha(mr: MergeRequest): string | null {
  return mr.sha ?? mr.diff_refs?.head_sha ?? null;
}

/**
 * A job's unit id is its numeric id, the only id `checks.logs` and `checks.rerun` act on. The
 * other check units get a prefix because job, trigger-job and pipeline ids come from different
 * sequences and may collide.
 */
const bridgeUnitId = (id: number): string => `bridge-${String(id)}`;
const pipelineUnitId = (id: number): string => `pipeline-${String(id)}`;
const JOB_UNIT_ID = /^\d+$/;
const PREFIXED_UNIT_ID = /^(?:bridge|pipeline)-\d+$/;

function unitName(job: Pick<Job, 'name' | 'stage'>): string {
  return job.stage ? `${job.stage} / ${job.name}` : job.name;
}

/** A job is retried by creating a new job of the same name, so the group is the name within the pipeline. */
function rerunGroupId(pipelineId: number, jobName: string): string {
  return `${String(pipelineId)}:${jobName}`;
}

// ---- Status mapping ----

type Classified = Pick<CheckObservation, 'phase' | 'nativeResult' | 'result' | 'state'>;

const PENDING_STATUSES = new Set([
  'created',
  'waiting_for_resource',
  'preparing',
  'waiting_for_callback',
  'pending',
  'scheduled',
]);
/** `canceling` is still running its `after_script`; it is not a conclusion yet. */
const RUNNING_STATUSES = new Set(['running', 'canceling']);
/** The failure reasons GitLab reports for a job that ran out of time. */
const TIMEOUT_FAILURE_REASONS = new Set(['job_execution_timeout', 'stuck_or_timeout_failure']);

export function classifyStatus(
  status: string,
  allowFailure: boolean,
  failureReason?: string | null
): Classified {
  if (PENDING_STATUSES.has(status)) {
    return { phase: 'pending', nativeResult: null, result: null, state: 'pending' };
  }
  if (RUNNING_STATUSES.has(status)) {
    return { phase: 'running', nativeResult: null, result: null, state: 'pending' };
  }
  const concluded = (result: CheckResult): Classified => ({
    phase: 'completed',
    nativeResult: status,
    result,
    state: concludedCheckStates[result],
  });
  switch (status) {
    case 'success':
      return concluded('success');
    case 'failed':
      if (allowFailure) return concluded('neutral');
      return concluded(
        failureReason && TIMEOUT_FAILURE_REASONS.has(failureReason) ? 'timed_out' : 'failure'
      );
    case 'canceled':
      return concluded('cancelled');
    case 'skipped':
      return concluded('skipped');
    case 'manual':
      return concluded(allowFailure ? 'skipped' : 'action_required');
    default:
      return { phase: 'unknown', nativeResult: null, result: 'unknown', state: 'unknown' };
  }
}

/** Pipeline statuses with nothing left to run: a `manual` pipeline waits only for a person. */
const SETTLED_PIPELINE_STATUSES = new Set(['success', 'failed', 'canceled', 'skipped', 'manual']);

// ---- Reading a commit's checks ----

/** A unit, and whether the pipeline waits on it (it has no `allow_failure`). */
interface Entry {
  readonly unit: CheckObservation;
  readonly blocking: boolean;
}

interface CommitChecks {
  readonly units: CheckObservation[];
  readonly summary: ReturnType<typeof summarizeChecks>;
  readonly approvalPending: boolean;
  readonly runsPending: boolean;
  /** The units a project that requires successful pipelines waits on. */
  readonly blocking: CheckObservation[];
  /** How many relevant pipelines were read. */
  readonly pipelines: number;
}

/** Every run of every job of a pipeline, retried ones included. */
function readPipelineJobs(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  pipelineId: number
): Promise<Job[]> {
  return gitlabPages(
    fetchImpl,
    token,
    projectUrl(repo, `/pipelines/${String(pipelineId)}/jobs?include_retried=true`),
    value => z.array(jobSchema).parse(value)
  );
}

/** The newest run of each job name, and how many runs that name has had. */
function runsByName(rows: readonly Job[]): Map<string, { latest: Job; runs: number }> {
  const byName = new Map<string, { latest: Job; runs: number }>();
  for (const job of rows) {
    const held = byName.get(job.name);
    byName.set(job.name, {
      latest: !held || job.id > held.latest.id ? job : held.latest,
      runs: (held?.runs ?? 0) + 1,
    });
  }
  return byName;
}

/**
 * A pipeline's trigger jobs. GitLab 19.2 renamed the `bridges` route to `trigger_jobs`; an older
 * instance answers 404 to the new route, so the old one is read then. Both read the same list.
 */
async function readTriggerJobs(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  pipelineId: number
): Promise<Job[]> {
  const read = (route: string): Promise<Job[]> =>
    gitlabPages(
      fetchImpl,
      token,
      projectUrl(repo, `/pipelines/${String(pipelineId)}/${route}`),
      value => z.array(jobSchema).parse(value)
    );
  try {
    return await read('trigger_jobs');
  } catch (cause) {
    if (cause instanceof GitLabError && cause.detail.kind === 'not_found') return read('bridges');
    throw cause;
  }
}

/**
 * The statuses a pipeline's commit carries that are not CI jobs: the ones posted through the
 * commit status API. The endpoint lists a commit's jobs and trigger jobs too, so a row is external
 * when its id is not one of this pipeline's. `pipeline_id` scopes the read on GitLab 17.9 and
 * later; a row that names another pipeline is dropped on every version.
 */
async function readExternalStatuses(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  pipeline: Pipeline,
  ciIds: ReadonlySet<number>
): Promise<CommitStatus[]> {
  const rows = await gitlabPages(
    fetchImpl,
    token,
    projectUrl(
      repo,
      `/repository/commits/${encodeURIComponent(pipeline.sha)}/statuses` +
        `?pipeline_id=${String(pipeline.id)}&ref=${encodeURIComponent(pipeline.ref)}`
    ),
    value => z.array(commitStatusSchema).parse(value)
  );
  const newest = new Map<string, CommitStatus>();
  for (const row of rows) {
    if ((row.pipeline_id ?? pipeline.id) !== pipeline.id || ciIds.has(row.id)) continue;
    const held = newest.get(row.name);
    if (!held || row.id > held.id) newest.set(row.name, row);
  }
  return [...newest.values()].sort((a, b) => a.id - b.id);
}

function observation(
  unit: CheckObservation['unit'],
  status: string,
  allowFailure: boolean,
  failureReason: string | null | undefined,
  rerun: CheckObservation['rerun']
): CheckObservation {
  return { unit, nativeState: status, ...classifyStatus(status, allowFailure, failureReason), rerun };
}

async function readPipelineEntries(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  pipeline: Pipeline
): Promise<Entry[]> {
  const [jobRows, triggerRows] = await Promise.all([
    readPipelineJobs(fetchImpl, token, repo, pipeline.id),
    readTriggerJobs(fetchImpl, token, repo, pipeline.id),
  ]);
  const statuses = await readExternalStatuses(
    fetchImpl,
    token,
    repo,
    pipeline,
    new Set([...jobRows, ...triggerRows].map(job => job.id))
  );
  const jobs = [...runsByName(jobRows).values()].sort((a, b) => a.latest.id - b.latest.id);
  const triggers = [...runsByName(triggerRows).values()].sort((a, b) => a.latest.id - b.latest.id);
  const entries: Entry[] = [
    ...jobs.map(({ latest, runs }) => ({
      unit: observation(
        { kind: 'check', id: String(latest.id), name: unitName(latest) },
        latest.status,
        latest.allow_failure ?? false,
        latest.failure_reason,
        { id: rerunGroupId(pipeline.id, latest.name), attempt: runs }
      ),
      blocking: !(latest.allow_failure ?? false),
    })),
    // GitLab lists no earlier runs of a trigger job, so no attempt can be proved: not rerunnable.
    ...triggers.map(({ latest }) => ({
      unit: observation(
        { kind: 'check', id: bridgeUnitId(latest.id), name: unitName(latest) },
        latest.status,
        latest.allow_failure ?? false,
        latest.failure_reason,
        null
      ),
      blocking: !(latest.allow_failure ?? false),
    })),
    ...statuses.map(row => ({
      unit: observation(
        { kind: 'commit_status', id: String(row.id), name: row.name },
        row.status,
        row.allow_failure ?? false,
        null,
        null
      ),
      blocking: !(row.allow_failure ?? false),
    })),
  ];
  // A pipeline that failed before any job could fail, such as one with an invalid
  // `.gitlab-ci.yml`, has no red unit; without one the commit would read as having no failure.
  const stopped = pipeline.status === 'failed' || pipeline.status === 'canceled';
  if (stopped && !entries.some(entry => entry.unit.state === 'red')) {
    entries.push({
      unit: observation(
        { kind: 'check', id: pipelineUnitId(pipeline.id), name: 'pipeline' },
        pipeline.status,
        false,
        null,
        null
      ),
      blocking: true,
    });
  }
  return entries;
}

/** The newest pipeline of each ref, without child pipelines, oldest first. */
function currentPipelines(candidates: readonly Pipeline[]): Pipeline[] {
  const newest = new Map<string, Pipeline>();
  for (const pipeline of candidates) {
    if (pipeline.source === 'parent_pipeline') continue;
    const held = newest.get(pipeline.ref);
    if (!held || pipeline.id > held.id) newest.set(pipeline.ref, pipeline);
  }
  return [...newest.values()].sort((a, b) => a.id - b.id);
}

/**
 * The pipelines whose jobs are the checks at `revision`: those GitLab lists for the commit, and
 * `headPipeline` (a merge request's own head pipeline) when it belongs to this project.
 */
async function readRelevantPipelines(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  revision: string,
  head: { pipeline: Pipeline; projectId: number } | null
): Promise<Pipeline[]> {
  const listed = await gitlabPages(
    fetchImpl,
    token,
    projectUrl(repo, `/pipelines?sha=${encodeURIComponent(revision)}&order_by=id&sort=desc`),
    value => z.array(pipelineSchema).parse(value)
  );
  const extra =
    head &&
    head.pipeline.project_id === head.projectId &&
    !listed.some(pipeline => pipeline.id === head.pipeline.id)
      ? [head.pipeline]
      : [];
  return currentPipelines([...listed, ...extra]);
}

/**
 * The jobs of the relevant pipelines are read after the pipelines' own statuses, so a pipeline
 * seen as finished has every job in the jobs read.
 */
async function readCommitChecks(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  revision: string,
  head: { pipeline: Pipeline; projectId: number } | null
): Promise<CommitChecks> {
  const pipelines = await readRelevantPipelines(fetchImpl, token, repo, revision, head);
  const entries = (
    await Promise.all(
      pipelines.map(pipeline => readPipelineEntries(fetchImpl, token, repo, pipeline))
    )
  ).flat();
  const units = entries.map(entry => entry.unit);
  return {
    units,
    summary: summarizeChecks(units),
    // A job that waits for a person to start it is the one explicit approval GitLab has.
    approvalPending: units.some(unit => unit.result === 'action_required'),
    runsPending: pipelines.some(pipeline => !SETTLED_PIPELINE_STATUSES.has(pipeline.status)),
    blocking: entries.filter(entry => entry.blocking).map(entry => entry.unit),
    pipelines: pipelines.length,
  };
}

// ---- What the project requires ----

/**
 * How long the project-settings read may take. It runs beside the checks read, well inside the
 * time the host gives a plugin process, so a slow settings endpoint costs `required`, never the
 * check facts.
 */
const POLICY_READ_TIMEOUT_MS = 10_000;

type Policy =
  | { pipelineMustSucceed: boolean; reason: null }
  | { pipelineMustSucceed: null; reason: string };

/** Whether the project merges only successful pipelines, or why that is unknown. */
export async function readPolicy(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  timeoutMs = POLICY_READ_TIMEOUT_MS
): Promise<Policy> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const bounded: Fetch = (input, init) => fetchImpl(input, { ...init, signal: deadline });
  try {
    const project = await gitlabGet(bounded, token, projectUrl(repo), projectSchema);
    const setting = project.only_allow_merge_if_pipeline_succeeds;
    if (typeof setting !== 'boolean') {
      return {
        pipelineMustSucceed: null,
        reason: 'GitLab did not report whether merging requires a successful pipeline',
      };
    }
    return { pipelineMustSucceed: setting, reason: null };
  } catch (cause) {
    // gitlabSend reports an aborted request as a failed one; name the deadline instead.
    if (deadline.aborted) {
      return {
        pipelineMustSucceed: null,
        reason: `the project settings read did not answer within ${String(timeoutMs)} ms`,
      };
    }
    return { pipelineMustSucceed: null, reason: gitlabErrorDetail(cause).message };
  }
}

const EXPECTED_PIPELINE: CheckObservation = {
  unit: { kind: 'check', id: 'pipeline', name: 'pipeline' },
  nativeState: 'expected',
  phase: 'pending',
  nativeResult: null,
  result: null,
  state: 'pending',
};

function requiredSet(policy: Policy, checks: CommitChecks): ChecksObservation['required'] {
  if (policy.pipelineMustSucceed === null) return null;
  if (!policy.pipelineMustSucceed) return { units: [], summary: summarizeChecks([]) };
  const units = checks.pipelines === 0 ? [EXPECTED_PIPELINE] : checks.blocking;
  return { units, summary: summarizeChecks(units) };
}

// ---- checks.state and checks.commit ----

export async function handleGitLabChecksState(
  request: Extract<ForgeRequest, { op: 'checks.state' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const repo = request.ref.repo;
  const mr = await gitlabGet(
    fetchImpl,
    token,
    projectUrl(repo, `/merge_requests/${String(request.ref.number)}`),
    mergeRequestSchema
  );
  const head = headSha(mr);
  const revision = request.revision ?? head;
  if (!revision) {
    return fail(`Merge request ${String(request.ref.number)} has no head commit`);
  }
  const headPipeline =
    revision === head && mr.head_pipeline
      ? { pipeline: mr.head_pipeline, projectId: mr.project_id }
      : null;
  const [checks, policy] = await Promise.all([
    readCommitChecks(fetchImpl, token, repo, revision, headPipeline),
    readPolicy(fetchImpl, token, repo),
  ]);
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'checks.state',
      value: {
        ref: request.ref,
        revision,
        units: checks.units,
        summary: checks.summary,
        approvalPending: checks.approvalPending,
        runsPending: checks.runsPending,
        required: requiredSet(policy, checks),
        requiredUnknownReason: policy.reason,
      },
    },
  };
}

async function defaultBranchHead(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef
): Promise<{ branch: string; revision: string } | null> {
  const project = await gitlabGet(fetchImpl, token, projectUrl(repo), projectSchema);
  if (!project.default_branch) return null;
  const branch = await gitlabGet(
    fetchImpl,
    token,
    projectUrl(repo, `/repository/branches/${encodeURIComponent(project.default_branch)}`),
    branchSchema
  );
  return { branch: branch.name, revision: branch.commit.id };
}

export async function handleGitLabChecksCommit(
  request: Extract<ForgeRequest, { op: 'checks.commit' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const at =
    request.at.kind === 'revision'
      ? { branch: null, revision: request.at.revision }
      : await defaultBranchHead(fetchImpl, token, request.repo);
  if (!at) {
    return failure(request.operationId, {
      kind: 'not_found',
      message: `${request.repo.path} reports no default branch`,
    });
  }
  const checks = await readCommitChecks(fetchImpl, token, request.repo, at.revision, null);
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'checks.commit',
      value: {
        repo: request.repo,
        branch: at.branch,
        revision: at.revision,
        units: checks.units,
        summary: checks.summary,
        approvalPending: checks.approvalPending,
        runsPending: checks.runsPending,
      },
    },
  };
}

// ---- checks.logs ----

/**
 * The end of `bytes` within `cap`. When bytes before it were dropped, here or by the caller
 * (`cut`), it starts on a character rather than inside one.
 */
function utf8Tail(bytes: Buffer, cap: number, cut = false): Buffer {
  let start = Math.max(0, bytes.length - cap);
  if (start === 0 && !cut) return bytes;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return bytes.subarray(start);
}

/** The last `cap` bytes of a body and its whole size, read without holding the whole. */
async function readTail(response: Response, cap: number): Promise<{ tail: Buffer; total: number }> {
  const kept: Uint8Array[] = [];
  let size = 0;
  let total = 0;
  const reader = response.body?.getReader();
  try {
    for (let read = await reader?.read(); read && !read.done; read = await reader?.read()) {
      kept.push(read.value);
      size += read.value.length;
      total += read.value.length;
      while (kept.length > 1 && size - (kept[0]?.length ?? 0) >= cap) {
        size -= kept.shift()?.length ?? 0;
      }
    }
  } catch (cause) {
    throw new GitLabError(
      { kind: 'unavailable', message: 'GitLab job log download was cut off' },
      false,
      { cause }
    );
  }
  return { tail: utf8Tail(Buffer.concat(kept), cap, total > size), total };
}

export async function handleGitLabChecksLogs(
  request: Extract<ForgeRequest, { op: 'checks.logs' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const answer = (
    log: Extract<
      Extract<ForgeResponse, { ok: true }>['result'],
      { op: 'checks.logs' }
    >['value']['log']
  ): ForgeResponse => ({
    operationId: request.operationId,
    ok: true,
    result: { op: request.op, value: { repo: request.repo, unit: request.unit, log } },
  });
  const { kind, id } = request.unit;
  // A commit status is a state and a link, a trigger job's log is its downstream pipeline's, and
  // a pipeline unit stands for no job: GitLab holds no log for any of them.
  if (kind !== 'check' || PREFIXED_UNIT_ID.test(id)) {
    return answer({ kind: 'none', reason: 'unit_has_no_log' });
  }
  if (!JOB_UNIT_ID.test(id)) {
    throw new GitLabError(
      { kind: 'not_found', message: `GitLab reports no check unit with id ${id}` },
      true
    );
  }
  // A job the project does not have is an error; one it has but holds no log for is an answer.
  await gitlabGet(
    fetchImpl,
    token,
    projectUrl(request.repo, `/jobs/${id}`),
    z.looseObject({ id: z.number().int() })
  );
  const response = await gitlabSend(fetchImpl, token, projectUrl(request.repo, `/jobs/${id}/trace`), {
    headers: { accept: 'text/plain' },
  });
  // GitLab answers 404 for a job whose log is not written yet, or was erased or expired.
  if (response.status === 404) return answer({ kind: 'none', reason: 'log_unavailable' });
  if (!response.ok) throw await gitlabResponseError(response);
  const cap = request.maxBytes ?? CHECKS_LOGS_DEFAULT_BYTES;
  const { tail, total } = await readTail(response, cap);
  // Bytes that are not UTF-8 decode to a longer replacement character, so the decoded text is
  // held to the cap as well.
  const decoded = Buffer.from(tail.toString('utf8'));
  const text = utf8Tail(decoded, cap);
  return answer({
    kind: 'text',
    text: text.toString('utf8'),
    truncated: total > tail.length || text.length < decoded.length,
    totalBytes: total,
  });
}

// ---- checks.rerun ----

type RerunRequest = Extract<ForgeMutationRequest, { op: 'checks.rerun' }>;

/**
 * GitLab creates the new job before it answers the retry, so the read-back normally succeeds at
 * once. It still repeats after each of these waits, as a lagging read replica would need. Their
 * sum must stay well below the time the host gives a plugin process: a killed plugin reports a
 * timeout instead of the acknowledged retry.
 */
const READ_BACK_WAITS_MS = [1_000, 2_000, 3_000, 4_000, 5_000];

const RERUNNABLE_RESULTS = new Set<CheckResult>(['failure', 'cancelled', 'timed_out']);

interface RerunContext {
  readonly fetchImpl: Fetch;
  readonly token: string;
  readonly repo: RepoRef;
  readonly revision: string;
  readonly sleep: Sleep;
  /** The merge request's head pipeline, whose jobs belong to the head though its sha is not it. */
  readonly headPipelineId: number | null;
  /** The waits still unused; every job in one request draws from the same list. */
  readonly readBackWaits: Iterator<number>;
}

/** How far the write phase got, so a failure can say whether a retry may already have started. */
interface RerunProgress {
  observed: SelectedCheck[];
  acknowledged: boolean;
  submitted: boolean;
  currentAcknowledged: boolean;
}

interface EligibleRerun {
  readonly selected: SelectedCheck;
  readonly job: JobDetail;
  readonly group: string;
  readonly attempt: number;
}

function refuse(message: string, kind: 'conflict' | 'unsupported_op' = 'conflict'): never {
  throw new GitLabError({ kind, message }, true);
}

/**
 * Validates one selected unit against GitLab as it is now, before any write: it must be the
 * newest run of a failed, cancelled or timed-out job of a pipeline at the requested revision,
 * in the rerun group and attempt the caller observed.
 */
async function eligibleRerun(
  ctx: RerunContext,
  selected: SelectedCheck,
  jobsByPipeline: Map<number, Promise<Job[]>>
): Promise<EligibleRerun> {
  const { unit, rerun } = selected;
  if (unit.kind !== 'check' || !rerun || !JOB_UNIT_ID.test(unit.id)) {
    refuse('Selected unit does not support reruns', 'unsupported_op');
  }
  const job = await gitlabGet(
    ctx.fetchImpl,
    ctx.token,
    projectUrl(ctx.repo, `/jobs/${unit.id}`),
    jobDetailSchema
  );
  if (job.pipeline.sha !== ctx.revision && job.pipeline.id !== ctx.headPipelineId) {
    refuse('Selected check does not belong to a pipeline of the requested revision');
  }
  if (unitName(job) !== unit.name || String(job.id) !== unit.id) {
    refuse('Selected check does not match the GitLab job');
  }
  const pipelineJobs =
    jobsByPipeline.get(job.pipeline.id) ??
    readPipelineJobs(ctx.fetchImpl, ctx.token, ctx.repo, job.pipeline.id);
  jobsByPipeline.set(job.pipeline.id, pipelineJobs);
  const runs = runsByName(await pipelineJobs).get(job.name);
  if (runs?.latest.id !== job.id) refuse('Selected check is not the latest run of its job');
  const group = rerunGroupId(job.pipeline.id, job.name);
  if (rerun.id !== group || rerun.attempt !== runs.runs) {
    refuse('Selected check is not in the rerun group and attempt it names');
  }
  const { result } = classifyStatus(job.status, job.allow_failure ?? false, job.failure_reason);
  if (!result || !RERUNNABLE_RESULTS.has(result)) {
    refuse('Selected check is not an eligible failed check at the requested revision');
  }
  return { selected, job, group, attempt: runs.runs };
}

/**
 * Retries one job and reads its pipeline back to prove a newer run of it exists. The write is
 * sent once; only the read repeats.
 */
async function retryJob(
  ctx: RerunContext,
  eligible: EligibleRerun,
  progress: RerunProgress
): Promise<void> {
  const { job, group, attempt, selected } = eligible;
  progress.submitted = true;
  progress.currentAcknowledged = false;
  await gitlabRequest(
    ctx.fetchImpl,
    ctx.token,
    projectUrl(ctx.repo, `/jobs/${String(job.id)}/retry`),
    { method: 'POST' },
    () => {
      progress.acknowledged = true;
      progress.currentAcknowledged = true;
    },
    'empty'
  );
  const newer = await newerAttempt(ctx, job, attempt);
  progress.observed.push({ unit: selected.unit, rerun: { id: group, attempt: newer } });
  progress.submitted = false;
}

/**
 * Reads the pipeline until it shows more runs of the job than before, waiting between reads. A
 * pipeline still at the old count when the waits run out fails: the retry was accepted, but
 * nothing read proves it started.
 */
async function newerAttempt(ctx: RerunContext, job: JobDetail, previous: number): Promise<number> {
  for (;;) {
    const runs = runsByName(
      await readPipelineJobs(ctx.fetchImpl, ctx.token, ctx.repo, job.pipeline.id)
    ).get(job.name);
    if (runs && runs.runs > previous && runs.latest.id > job.id) return runs.runs;
    const wait = ctx.readBackWaits.next();
    if (wait.done) {
      throw new GitLabError({
        kind: 'invalid_response',
        message:
          'GitLab accepted the job retry, but the pipeline showed no newer run of the job in the time waited',
      });
    }
    await ctx.sleep(wait.value);
  }
}

/**
 * An acknowledged write makes the failure a verification failure; a write in flight with no
 * definitive refusal leaves the outcome unknown; anything before the first write is a refusal.
 */
function failureOutcome(
  progress: RerunProgress,
  cause: unknown
): 'refused' | 'verification_failed' | 'outcome_unknown' {
  const definitive = cause instanceof GitLabError && cause.definitiveRefusal;
  if (
    progress.currentAcknowledged ||
    (progress.acknowledged && (!progress.submitted || definitive))
  ) {
    return 'verification_failed';
  }
  return progress.submitted && !definitive ? 'outcome_unknown' : 'refused';
}

function failedRerun(request: RerunRequest, progress: RerunProgress, cause: unknown): ForgeResponse {
  const outcome = failureOutcome(progress, cause);
  const evidence = {
    op: request.op,
    target: request.ref,
    rerun: { revision: request.revision, requested: request.units, observed: progress.observed },
  } satisfies Pick<ForgeMutationFailure, 'op' | 'target' | 'rerun'>;
  return failure(
    request.operationId,
    gitlabErrorDetail(cause),
    outcome === 'verification_failed'
      ? { ...evidence, outcome, leaveBehind: 'acknowledged job retries may remain' }
      : { ...evidence, outcome }
  );
}

export async function handleGitLabChecksRerun(
  request: RerunRequest,
  fetchImpl: Fetch,
  token: string,
  sleep: Sleep
): Promise<ForgeResponse> {
  const progress: RerunProgress = {
    observed: [],
    acknowledged: false,
    submitted: false,
    currentAcknowledged: false,
  };
  try {
    const repo = request.ref.repo;
    const mr = await gitlabGet(
      fetchImpl,
      token,
      projectUrl(repo, `/merge_requests/${String(request.ref.number)}`),
      mergeRequestSchema
    );
    if (headSha(mr) !== request.revision) refuse('Merge request head differs from rerun revision');
    const ctx: RerunContext = {
      fetchImpl,
      token,
      repo,
      revision: request.revision,
      sleep,
      headPipelineId:
        mr.head_pipeline && mr.head_pipeline.project_id === mr.project_id
          ? mr.head_pipeline.id
          : null,
      readBackWaits: READ_BACK_WAITS_MS.values(),
    };
    const jobsByPipeline = new Map<number, Promise<Job[]>>();
    const eligible: EligibleRerun[] = [];
    for (const selected of request.units) {
      eligible.push(await eligibleRerun(ctx, selected, jobsByPipeline));
    }
    for (const unit of eligible) await retryJob(ctx, unit, progress);
    return applied(request, {
      changed: true,
      ref: request.ref,
      revision: request.revision,
      units: progress.observed,
    });
  } catch (cause) {
    return failedRerun(request, progress, cause);
  }
}
