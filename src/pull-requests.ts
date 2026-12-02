/** GitLab merge request reads and the create, body edit, draft-state and close writes. */

import { z } from 'zod';
import {
  type ForgeMutationRequest,
  type ForgePrRecord,
  type ForgeRequest,
  type ForgeResponse,
} from '@archon/forge/operations';
import type { RepoRef } from '@archon/forge';
import {
  gitlabErrorDetail,
  gitlabGet,
  gitlabPages,
  gitlabRequest,
  projectUrl,
  type Fetch,
} from './api';
import { quickActionLine, recordedDigest, savedBody } from './comments';
import type { WriteContext } from './lifecycle';
import { applied, failure, refused, unverified, type Observed } from './mutation-outcome';
import {
  gitlabMergeRequestSchema,
  mergeCommit,
  readMergeRequest,
  timestamp,
  toActor,
  toPrRecord,
  type GitLabMergeRequest,
} from './records';

/**
 * GitLab computes some merge request fields after it has answered: a new merge request has no
 * head yet, and a merge runs in a background job. A read-back therefore repeats after each of
 * these waits. Their sum must stay well below the time the host gives a plugin process
 * (`FORGE_PLUGIN_TIMEOUT_MS`): a killed plugin reports a timeout instead of the acknowledged write.
 */
export const READ_BACK_WAITS_MS = [1_000, 2_000, 3_000, 4_000, 5_000] as const;

/** The commit a merge request currently proposes to merge. Null while GitLab has not prepared its diff. */
export function headRevision(mr: GitLabMergeRequest): string | null {
  return mr.sha ?? mr.diff_refs?.head_sha ?? null;
}

/**
 * Reads a merge request until `settled` holds, waiting between reads, and returns the last read
 * when the waits run out so the caller judges what it saw. Only the read repeats; a write is sent
 * once. An operation that reads more than once spends less than the whole list on each, so that
 * all of them together stay inside the host's time.
 */
export async function readMergeRequestUntil(
  ctx: WriteContext,
  repo: RepoRef,
  iid: number,
  settled: (mr: GitLabMergeRequest) => boolean,
  waits: readonly number[] = READ_BACK_WAITS_MS
): Promise<GitLabMergeRequest> {
  for (const wait of waits) {
    const mr = await readMergeRequest(ctx.fetch, ctx.token, repo, iid);
    if (settled(mr)) return mr;
    await ctx.sleep(wait);
  }
  return readMergeRequest(ctx.fetch, ctx.token, repo, iid);
}

/**
 * The read-back after an acknowledged write threw. GitLab's own error is kept, so a revoked
 * token or a rate limit stays apart from an outage or a malformed answer.
 */
export function unreadable(
  request: ForgeMutationRequest,
  context: string,
  cause: unknown,
  leaveBehind: string,
  observed?: Observed
): ForgeResponse {
  const error = gitlabErrorDetail(cause);
  const message = `${context}: ${error.message}`;
  return unverified(request, message, leaveBehind, observed, { ...error, message });
}

/** Repository identity as GitLab registers it: host and path are case-insensitive. */
export function sameRepo(left: RepoRef, right: RepoRef): boolean {
  return (
    left.host.toLowerCase() === right.host.toLowerCase() &&
    left.path.toLowerCase() === right.path.toLowerCase()
  );
}

/**
 * GitLab has no draft field to write: a merge request is a draft while its title starts with one
 * of these markers (`[Draft]`, `Draft:` or `(Draft)`, in any case), and `draft` in a read is
 * derived from the title. The read-back of `draft` stays the proof of a change.
 */
const DRAFT_MARKERS = ['[draft]', '(draft)', 'draft:'] as const;

function draftMarker(title: string): string | undefined {
  const lower = title.toLowerCase();
  return DRAFT_MARKERS.find(marker => lower.startsWith(marker));
}

/** The title without its leading draft markers, and whether it had any. */
function stripDraftMarkers(title: string): { title: string; marked: boolean } {
  let rest = title.trim();
  let marked = false;
  for (let marker = draftMarker(rest); marker; marker = draftMarker(rest)) {
    rest = rest.slice(marker.length).trim();
    marked = true;
  }
  return { title: rest, marked };
}

function lockVersion(mr: GitLabMergeRequest): number | undefined {
  return typeof mr.lock_version === 'number' ? mr.lock_version : undefined;
}

const projectSchema = z.looseObject({ id: z.number().int(), path_with_namespace: z.string().min(1) });

function readProject(fetchImpl: Fetch, token: string, repo: RepoRef) {
  return gitlabGet(fetchImpl, token, projectUrl(repo), projectSchema);
}

function sameHostRefusal(): { kind: 'invalid_request'; message: string } {
  return {
    kind: 'invalid_request',
    message: 'GitLab merge request source and target projects must be on the same host',
  };
}

/**
 * GitLab runs a line of a description that starts with `/` and a letter as a quick action
 * (`/merge`, `/close`, `/draft`...), as it does in a note, so a body that carries one can change
 * the merge request instead of describing it. Nothing is sent for such a body.
 */
function quickActionRefusal(request: ForgeMutationRequest, body: string): ForgeResponse | null {
  const line = quickActionLine(body);
  if (line === null) return null;
  return refused(request, {
    kind: 'invalid_request',
    message: `Line ${String(line)} of the merge request description starts with "/": GitLab would run it as a quick action and remove it from the description`,
  });
}

/** One `PUT` of the merge request: the write every update below sends once. */
async function updateMergeRequest(
  ctx: WriteContext,
  repo: RepoRef,
  iid: number,
  fields: Readonly<Record<string, unknown>>
): Promise<void> {
  ctx.submit('submitted');
  await gitlabRequest(
    ctx.fetch,
    ctx.token,
    projectUrl(repo, `/merge_requests/${String(iid)}`),
    { method: 'PUT', body: JSON.stringify(fields) },
    () => {
      ctx.submit('acknowledged');
    },
    'text'
  );
}

export async function createMergeRequest(
  request: Extract<ForgeMutationRequest, { op: 'pr.create' }>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  if (request.headRepo.host.toLowerCase() !== request.repo.host.toLowerCase())
    return refused(request, sameHostRefusal());
  const quickAction = quickActionRefusal(request, request.body);
  if (quickAction) return quickAction;
  const marker = stripDraftMarkers(request.title);
  if (marker.marked && !request.draft) {
    return refused(request, {
      kind: 'invalid_request',
      message:
        'GitLab makes a merge request whose title starts with a draft marker a draft, so a ready merge request cannot have one',
    });
  }
  const title = request.draft && !marker.marked ? `Draft: ${request.title}` : request.title;
  const sameProject = sameRepo(request.headRepo, request.repo);
  // A fork's merge request is created through the fork, naming the project it targets.
  const targetProjectId = sameProject
    ? undefined
    : (await readProject(ctx.fetch, ctx.token, request.repo)).id;
  ctx.submit('submitted');
  const raw = await gitlabRequest(
    ctx.fetch,
    ctx.token,
    projectUrl(sameProject ? request.repo : request.headRepo, '/merge_requests'),
    {
      method: 'POST',
      body: JSON.stringify({
        source_branch: request.head,
        target_branch: request.base,
        title,
        description: request.body,
        ...(targetProjectId === undefined ? {} : { target_project_id: targetProjectId }),
      }),
    },
    () => {
      ctx.submit('acknowledged');
    }
  );
  const parsed = gitlabMergeRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return unverified(
      request,
      'Created merge request response was malformed',
      'a merge request may exist'
    );
  }
  const created = parsed.data;
  const leaveBehind = `merge request ${String(created.iid)} may exist`;
  let observed: GitLabMergeRequest;
  try {
    observed = await readMergeRequestUntil(
      ctx,
      request.repo,
      created.iid,
      mr => headRevision(mr) !== null
    );
  } catch (cause) {
    return unreadable(request, 'Created merge request could not be read back', cause, leaveBehind);
  }
  const pr = await toPrRecord(ctx.fetch, ctx.token, request.repo, observed);
  if (
    // GitLab trims a title, so a requested one with edge whitespace reads back without it.
    observed.title.trim() !== title.trim() ||
    // GitLab stores a description without carriage returns and trailing whitespace.
    (observed.description ?? '') !== savedBody(request.body) ||
    pr.head !== request.head ||
    pr.head_revision !== request.headRevision ||
    pr.head_repo === null ||
    !sameRepo(pr.head_repo, request.headRepo) ||
    pr.base !== request.base ||
    pr.is_draft !== request.draft ||
    pr.state !== 'open'
  ) {
    return unverified(request, 'Created merge request did not match requested fields', leaveBehind, {
      pr,
    });
  }
  return applied(request, { changed: true, pr });
}

export async function editMergeRequestBody(
  request: Extract<ForgeMutationRequest, { op: 'pr.edit-body' }>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const quickAction = quickActionRefusal(request, request.body);
  if (quickAction) return quickAction;
  const { repo, number } = request.ref;
  const before = await readMergeRequest(ctx.fetch, ctx.token, repo, number);
  // GitLab stores a description without carriage returns and trailing whitespace, so the body
  // a read shows is the saved form of the one sent, and the digest is the sent body's.
  const wanted = savedBody(request.body);
  if ((before.description ?? '') === wanted) {
    return applied(request, {
      changed: false,
      pr: await toPrRecord(ctx.fetch, ctx.token, repo, before),
      bodyDigest: recordedDigest(request.body, before.description ?? ''),
    });
  }
  await updateMergeRequest(ctx, repo, number, { description: request.body });
  const leaveBehind = 'the merge request description may have changed';
  let after: GitLabMergeRequest;
  try {
    after = await readMergeRequest(ctx.fetch, ctx.token, repo, number);
  } catch (cause) {
    return unreadable(request, 'Updated merge request could not be read back', cause, leaveBehind);
  }
  const pr = await toPrRecord(ctx.fetch, ctx.token, repo, after);
  return (after.description ?? '') === wanted
    ? applied(request, {
        changed: true,
        pr,
        bodyDigest: recordedDigest(request.body, after.description ?? ''),
      })
    : unverified(request, 'Merge request description read-back did not match', leaveBehind, { pr });
}

/** `pr.ready` and `pr.draft`: GitLab changes the draft state by rewriting the title's marker. */
export async function setDraftState(
  request: Extract<ForgeMutationRequest, { op: 'pr.ready' | 'pr.draft' }>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const draft = request.op === 'pr.draft';
  const transition = draft ? 'converted to draft' : 'marked ready';
  const { repo, number } = request.ref;
  const before = await readMergeRequest(ctx.fetch, ctx.token, repo, number);
  const beforeRecord = await toPrRecord(ctx.fetch, ctx.token, repo, before);
  if (beforeRecord.state !== 'open') {
    return refused(
      request,
      { kind: 'conflict', message: `A ${beforeRecord.state} merge request cannot be ${transition}` },
      { pr: beforeRecord }
    );
  }
  if (beforeRecord.is_draft === draft) return applied(request, { changed: false, pr: beforeRecord });

  let title: string;
  if (draft) {
    title = `Draft: ${before.title}`;
  } else {
    const stripped = stripDraftMarkers(before.title);
    if (!stripped.marked) {
      return refused(
        request,
        {
          kind: 'conflict',
          message:
            'GitLab reports this merge request as a draft, but its title has no draft marker to remove',
        },
        { pr: beforeRecord }
      );
    }
    if (stripped.title === '') {
      return refused(
        request,
        {
          kind: 'conflict',
          message: 'Removing the draft marker would leave the merge request without a title',
        },
        { pr: beforeRecord }
      );
    }
    title = stripped.title;
  }
  // The title is rewritten from a read, so a concurrent title edit must refuse the write, not lose.
  const version = lockVersion(before);
  await updateMergeRequest(ctx, repo, number, {
    title,
    ...(version === undefined ? {} : { lock_version: version }),
  });
  const leaveBehind = 'the merge request draft state may have changed';
  let after: GitLabMergeRequest;
  try {
    after = await readMergeRequest(ctx.fetch, ctx.token, repo, number);
  } catch (cause) {
    return unreadable(
      request,
      `${request.op} merge request could not be read back`,
      cause,
      leaveBehind
    );
  }
  const pr = await toPrRecord(ctx.fetch, ctx.token, repo, after);
  return pr.state === 'open' && pr.is_draft === draft
    ? applied(request, { changed: true, pr })
    : unverified(request, `${request.op} read-back did not match`, leaveBehind, { pr });
}

/** Closes without merging: `state_event=close` never touches the source branch. */
export async function closeMergeRequest(
  request: Extract<ForgeMutationRequest, { op: 'pr.close' }>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const { repo, number } = request.ref;
  const before = await toPrRecord(
    ctx.fetch,
    ctx.token,
    repo,
    await readMergeRequest(ctx.fetch, ctx.token, repo, number)
  );
  if (before.state === 'merged') {
    return refused(
      request,
      { kind: 'conflict', message: 'A merged merge request cannot be closed' },
      { pr: before }
    );
  }
  if (before.state === 'closed') return applied(request, { changed: false, pr: before });

  await updateMergeRequest(ctx, repo, number, { state_event: 'close' });
  const leaveBehind = 'the merge request may be closed';
  let after: GitLabMergeRequest;
  try {
    after = await readMergeRequest(ctx.fetch, ctx.token, repo, number);
  } catch (cause) {
    return unreadable(request, 'Closed merge request could not be read back', cause, leaveBehind);
  }
  // A merge that raced the close reads as merged, so it cannot pass as closed.
  const pr = await toPrRecord(ctx.fetch, ctx.token, repo, after);
  return pr.state === 'closed'
    ? applied(request, { changed: true, pr })
    : unverified(request, 'Merge request close read-back did not match', leaveBehind, { pr });
}

type PrViewValue = NonNullable<
  Extract<Extract<ForgeResponse, { ok: true }>['result'], { op: 'pr.view' }>['value']
>;

/**
 * The times the contract's view carries for the merge request's state. A state whose own time
 * GitLab did not report, such as a merge request merged before GitLab recorded merge times, is
 * left without timestamps: the contract has no way to say a time is unknown inside them.
 */
function viewTimestamps(
  mr: GitLabMergeRequest,
  state: ForgePrRecord['state']
): PrViewValue['timestamps'] {
  const created_at = timestamp(mr.created_at);
  const merged_at = mr.merged_at ? timestamp(mr.merged_at) : null;
  const closed_at = mr.closed_at ? timestamp(mr.closed_at) : null;
  // An open merge request has no close time even if GitLab kept the one from before a reopen.
  if (state === 'open') return { created_at, merged_at: null, closed_at: null };
  if (state === 'merged') return merged_at ? { created_at, merged_at, closed_at } : undefined;
  return closed_at ? { created_at, merged_at: null, closed_at } : undefined;
}

async function prViewValue(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  mr: GitLabMergeRequest
): Promise<PrViewValue> {
  const pr = await toPrRecord(fetchImpl, token, repo, mr);
  const timestamps = viewTimestamps(mr, pr.state);
  return {
    pr,
    title: mr.title,
    body: mr.description ?? '',
    author: toActor(repo.host, mr.author),
    ...(timestamps ? { timestamps } : {}),
    merge_commit: mergeCommit(mr),
  };
}

export async function handleGitLabPrView(
  request: Extract<ForgeRequest, { op: 'pr.view' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const respond = (value: PrViewValue | null): ForgeResponse => ({
    operationId: request.operationId,
    ok: true,
    result: { op: 'pr.view', value },
  });
  const { selector } = request;
  if (selector.kind === 'number') {
    const { repo, number } = selector.ref;
    return respond(
      await prViewValue(fetchImpl, token, repo, await readMergeRequest(fetchImpl, token, repo, number))
    );
  }

  if (selector.headRepo.host.toLowerCase() !== selector.repo.host.toLowerCase())
    return failure(request.operationId, sameHostRefusal());
  const sameProject = sameRepo(selector.headRepo, selector.repo);
  const headProjectId = sameProject
    ? undefined
    : (await readProject(fetchImpl, token, selector.headRepo)).id;
  const anyState = selector.state === 'any';
  // GitLab lists every state unless asked, and a head selector means the open merge request
  // unless it asks for any state: a branch closed long ago must not answer for the merge
  // request this head has now. For any state the newest is listed first.
  const query = [
    `source_branch=${encodeURIComponent(selector.head)}`,
    ...(selector.base === undefined ? [] : [`target_branch=${encodeURIComponent(selector.base)}`]),
    anyState ? 'state=all&order_by=created_at&sort=desc' : 'state=opened',
  ].join('&');
  const listed = await gitlabPages(
    fetchImpl,
    token,
    `${projectUrl(selector.repo, '/merge_requests')}?${query}`,
    value => z.array(gitlabMergeRequestSchema).parse(value)
  );
  // The list names a source branch in any project; only the head repository's own counts.
  const matches = listed.filter(mr =>
    headProjectId === undefined
      ? mr.source_project_id === mr.target_project_id
      : mr.source_project_id === headProjectId && mr.source_project_id !== mr.target_project_id
  );
  if (!anyState && matches.length > 1) {
    return failure(request.operationId, {
      kind: 'conflict',
      message: 'Merge request head selector matched more than one merge request',
    });
  }
  const selected = matches[0];
  if (!selected) return respond(null);
  // The list rows are summaries; read the one match for the same record a number selector gets.
  return respond(
    await prViewValue(
      fetchImpl,
      token,
      selector.repo,
      await readMergeRequest(fetchImpl, token, selector.repo, selected.iid)
    )
  );
}
