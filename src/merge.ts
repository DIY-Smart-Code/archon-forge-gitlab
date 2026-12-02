/** Merging a GitLab merge request at its approved head, with the landed commit as evidence. */

import { z } from 'zod';
import {
  mutationTarget,
  type ForgeError,
  type ForgeMutationRequest,
  type ForgePrRecord,
  type ForgeResponse,
} from '@archon/forge/operations';
import { gitlabGet, gitlabRequest, projectUrl } from './api';
import type { WriteContext } from './lifecycle';
import { applied, failure, refused, unverified } from './mutation-outcome';
import { headRevision, readMergeRequestUntil, unreadable } from './pull-requests';
import { mergeCommit, timestamp, toPrRecord, type GitLabMergeRequest } from './records';

type MergeRequest = Extract<ForgeMutationRequest, { op: 'pr.merge' }>;

const PREPARE_WAITS_MS = [1_000, 2_000] as const;

const projectSettingsSchema = z.looseObject({ squash_option: z.string().nullable().optional() });

const commitSchema = z.looseObject({
  id: z.string().min(1),
  parent_ids: z.array(z.string().min(1)).optional(),
});

/**
 * A refusal to merge a merge request that was merged earlier, by hand or by another run: it
 * carries the facts of that merge so a run on an item can record it. Without GitLab's merge
 * time there is nothing to report, and a close time never stands in.
 */
function refusedAfterEarlierMerge(
  request: MergeRequest,
  error: ForgeError,
  pr: ForgePrRecord,
  mr: GitLabMergeRequest
): ForgeResponse {
  return failure(request.operationId, error, {
    op: request.op,
    target: mutationTarget(request),
    outcome: 'refused',
    merge: {
      method: request.method,
      conditions: request.conditions,
      ...(mr.merged_at
        ? {
            landed: { commit: mergeCommit(mr), tree: null, parents: null },
            merged_at: timestamp(mr.merged_at),
          }
        : {}),
    },
    observed: pr,
  });
}

function squashesOnMerge(mr: GitLabMergeRequest): boolean {
  return typeof mr.squash_on_merge === 'boolean' ? mr.squash_on_merge : mr.squash === true;
}

function conflict(message: string): ForgeError {
  return { kind: 'conflict', message };
}

export async function mergeMergeRequest(
  request: MergeRequest,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const { repo, number } = request.ref;
  const approvedHead = request.conditions.head;
  if (request.conditions.base !== undefined || request.conditions.tree !== undefined) {
    return refused(request, {
      kind: 'unsupported_op',
      message: 'GitLab enforces only the head merge condition',
    });
  }
  // A new merge request has no head until GitLab has prepared its diff. The wait here is
  // short: the merge's own read-back below needs the rest of the host's time.
  const before = await readMergeRequestUntil(
    ctx,
    repo,
    number,
    mr => mr.state !== 'opened' || headRevision(mr) !== null,
    PREPARE_WAITS_MS
  );
  const observed = await toPrRecord(ctx.fetch, ctx.token, repo, before);
  if (observed.state === 'merged') {
    return refusedAfterEarlierMerge(
      request,
      conflict('Merge request is already merged'),
      observed,
      before
    );
  }
  if (observed.state === 'closed') {
    return refused(request, conflict('Merge request is closed'), { pr: observed });
  }
  // `locked` is GitLab's state while a merge is running, which reads as open.
  if (before.state === 'locked') {
    return refused(request, conflict('Merge request is being merged'), { pr: observed });
  }
  if (observed.is_draft) {
    return refused(request, conflict('Merge request is a draft'), { pr: observed });
  }
  if (observed.head_revision !== approvedHead) {
    return refused(request, conflict('Merge request head differs from the approved head'), {
      pr: observed,
    });
  }
  // GitLab applies the `squash` a merge sends only when it is true, so a merge request already
  // set to squash (its own box ticked, or the project's default) squashes whatever `squash:
  // false` says. `squash_on_merge` is what GitLab will do; `squash` is the merge request's own
  // setting, which stands in on a GitLab that does not report it.
  if (request.method === 'merge' && squashesOnMerge(before)) {
    return refused(request, conflict('The merge request is set to squash on merge'), {
      pr: observed,
    });
  }
  // The project's squash setting overrides the squash flag a merge sends, so a method it
  // forbids would merge another way and still be reported as the one asked for.
  const { squash_option } = await gitlabGet(
    ctx.fetch,
    ctx.token,
    projectUrl(repo),
    projectSettingsSchema
  );
  if (request.method === 'squash' && squash_option === 'never') {
    return refused(request, conflict('The project does not allow squash merges'), { pr: observed });
  }
  if (request.method === 'merge' && squash_option === 'always') {
    return refused(request, conflict('The project requires squash merges'), { pr: observed });
  }

  // GitLab enforces `sha` atomically: it refuses a merge whose head is not the one named,
  // so a push between the read above and this write cannot be merged unreviewed.
  ctx.submit('submitted');
  await gitlabRequest(
    ctx.fetch,
    ctx.token,
    projectUrl(repo, `/merge_requests/${String(number)}/merge`),
    { method: 'PUT', body: JSON.stringify({ sha: approvedHead, squash: request.method === 'squash' }) },
    () => {
      ctx.submit('acknowledged');
    },
    'text'
  );

  // GitLab accepts a merge and runs it in a background job, so the merge request reads as
  // merged only some time after the acknowledgement. One still open when the waits run out is
  // not a failed merge: the job may yet finish, which is what `leaveBehind` says.
  const leaveBehind = 'the merge request may be merged';
  let after: GitLabMergeRequest;
  try {
    after = await readMergeRequestUntil(
      ctx,
      repo,
      number,
      mr => mr.state === 'merged' || mr.state === 'closed'
    );
  } catch (cause) {
    return unreadable(request, 'Merged merge request could not be read back', cause, leaveBehind);
  }
  const pr = await toPrRecord(ctx.fetch, ctx.token, repo, after);
  if (pr.state === 'open') {
    // GitLab keeps the reason a background merge failed; it is shown, never acted on.
    const reason = typeof after.merge_error === 'string' ? after.merge_error.slice(0, 300) : '';
    return unverified(
      request,
      `GitLab accepted the merge, but the merge request was not merged in the time waited${reason ? `: ${reason}` : ''}`,
      leaveBehind,
      { pr }
    );
  }
  const commit = mergeCommit(after);
  if (pr.number !== number || pr.state !== 'merged' || pr.head_revision !== approvedHead || !commit) {
    return unverified(request, 'Merged merge request read-back did not match', leaveBehind, {
      pr,
      landed: { commit, tree: null, parents: null },
    });
  }
  const landed = await readLanded(ctx, repo, commit);
  if (!landed.matched) {
    return unverified(request, 'Landed commit identity did not match', 'the merge request is merged', {
      pr,
      landed: { commit, tree: null, parents: null },
    });
  }
  return applied(request, {
    changed: true,
    pr,
    method: request.method,
    conditions: request.conditions,
    enforcedConditions: ['head'],
    landed: { commit, tree: null, parents: landed.parents },
    ...(after.merged_at ? { merged_at: timestamp(after.merged_at) } : {}),
  });
}

/**
 * The landed commit's parents, read to prove GitLab holds the commit the merge request names.
 * GitLab's commit read has no tree, so a landed tree is never reported. A read that fails
 * leaves the parents unknown rather than failing a merge that is already proven.
 */
async function readLanded(
  ctx: WriteContext,
  repo: MergeRequest['ref']['repo'],
  commit: string
): Promise<{ matched: boolean; parents: string[] | null }> {
  let raw: unknown;
  try {
    raw = await gitlabRequest(
      ctx.fetch,
      ctx.token,
      projectUrl(repo, `/repository/commits/${encodeURIComponent(commit)}`)
    );
  } catch {
    return { matched: true, parents: null };
  }
  const landed = commitSchema.safeParse(raw);
  if (!landed.success || landed.data.id !== commit) return { matched: false, parents: null };
  return { matched: true, parents: landed.data.parent_ids ?? null };
}
