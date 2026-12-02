/**
 * `pr.merge-state` on GitLab: how far a merge request's head is behind its own target branch,
 * and whether it merges into it.
 */

import { z } from 'zod';
import type { ForgeRequest, ForgeResponse } from '@archon/forge/operations';
import { GitLabError, gitlabGet, projectUrl, type Fetch } from './api';
import { headRevision } from './pull-requests';
import { gitlabMergeRequestSchema, mergeCommit } from './records';

const mergeStateSchema = gitlabMergeRequestSchema.extend({
  detailed_merge_status: z.string().nullable().optional(),
  merge_status: z.string().nullable().optional(),
  has_conflicts: z.boolean().nullable().optional(),
});

const branchSchema = z.looseObject({
  name: z.string().min(1),
  commit: z.looseObject({ id: z.string().min(1) }),
});

const compareSchema = z.looseObject({
  commits: z.array(z.looseObject({ id: z.string().min(1) })),
});

/**
 * What GitLab reports while it has not yet decided whether the branches merge: the detailed
 * statuses, and the older `merge_status` values that stay in the response until API v5.
 */
const UNDECIDED_DETAILED = ['checking', 'unchecked', 'preparing'] as const;
const UNDECIDED_LEGACY = ['unchecked', 'checking', 'cannot_be_merged_recheck'] as const;

type Mergeable = 'clean' | 'conflict' | 'unknown';

/**
 * Conflict is the only thing the contract's `mergeable` says about the branches. GitLab's
 * `detailed_merge_status` also reports what blocks a merge for policy (a draft, a running
 * pipeline, a missing approval), which is not a conflict and is not read as one: it names
 * only the first blocker, so it cannot tell a draft that conflicts from one that does not.
 * `has_conflicts` is GitLab's own conflict flag, true only once its check has run (when
 * `merge_status` is `cannot_be_merged`).
 *
 * GitLab checks mergeability in the background after a push, so a read soon after one is
 * `unknown`, which a caller reads again rather than acting on.
 */
function mergeability(mr: z.infer<typeof mergeStateSchema>): Mergeable {
  if (
    mr.has_conflicts === true ||
    mr.detailed_merge_status === 'conflict' ||
    mr.merge_status === 'cannot_be_merged'
  )
    return 'conflict';
  // A merged merge request merged, so it did not conflict.
  if (mr.state === 'merged') return 'clean';
  if (
    UNDECIDED_DETAILED.some(status => status === mr.detailed_merge_status) ||
    UNDECIDED_LEGACY.some(status => status === mr.merge_status)
  )
    return 'unknown';
  if (mr.detailed_merge_status === 'mergeable' || mr.merge_status === 'can_be_merged') return 'clean';
  return 'unknown';
}

export async function handleGitLabPrMergeState(
  request: Extract<ForgeRequest, { op: 'pr.merge-state' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { repo, number } = request.ref;
  const mr = await gitlabGet(
    fetchImpl,
    token,
    projectUrl(repo, `/merge_requests/${String(number)}`),
    mergeStateSchema
  );
  const head = headRevision(mr);
  if (head === null) {
    // `unavailable` is the temporary failure a host reads again; the diff is prepared shortly.
    throw new GitLabError(
      {
        kind: 'unavailable',
        message: `${repo.path} merge request ${String(number)} has no head yet: GitLab has not prepared its diff`,
      },
      false
    );
  }
  let branch: z.infer<typeof branchSchema>;
  try {
    branch = await gitlabGet(
      fetchImpl,
      token,
      projectUrl(repo, `/repository/branches/${encodeURIComponent(mr.target_branch)}`),
      branchSchema
    );
  } catch (cause) {
    if (cause instanceof GitLabError && cause.detail.kind === 'not_found') {
      throw new GitLabError(
        {
          kind: 'not_found',
          message: `${repo.path} merge request ${String(number)}'s target ${mr.target_branch} no longer exists`,
          ...(cause.detail.status === undefined ? {} : { status: cause.detail.status }),
        },
        true,
        { cause }
      );
    }
    throw cause;
  }
  const base = branch.commit.id;
  // The commits of the target the head lacks. GitLab's compare lists those reachable from `to`
  // and not from `from` (`from`...`to`), and its commit list is complete for an authenticated
  // read. The merge request's own `diverged_commits_count` is cached by GitLab for minutes,
  // so it could disagree with the `base_revision` reported here.
  const behind =
    head === base
      ? 0
      : (
          await gitlabGet(
            fetchImpl,
            token,
            `${projectUrl(repo, '/repository/compare')}?from=${encodeURIComponent(head)}&to=${encodeURIComponent(base)}`,
            compareSchema
          )
        ).commits.length;
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'pr.merge-state',
      value: {
        ref: request.ref,
        head_revision: head,
        base_branch: branch.name,
        base_revision: base,
        behind,
        mergeable: mergeability(mr),
        merge_commit: mergeCommit(mr),
      },
    },
  };
}
