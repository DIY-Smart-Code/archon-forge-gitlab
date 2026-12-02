/**
 * Dispatch for every write.
 *
 * A write submits at most one change and reads it back before claiming success. Nothing
 * submitted is a refusal; a submitted request whose answer was lost is unknown; an acknowledged
 * write whose read-back disagrees is a verification failure. Each write module reports its own
 * outcomes; this catch covers a throw that escaped one, judged by how far the write got.
 */

import type { ForgeMutationRequest, ForgeResponse } from '@archon/forge/operations';
import { GitLabError, gitlabErrorDetail, type Fetch, type Sleep } from './api';
import { putAttachment } from './attachments';
import { handleGitLabChecksRerun } from './checks';
import { upsertComment } from './comments';
import { mergeMergeRequest } from './merge';
import { refused, unknown, unverified, type Submit } from './mutation-outcome';
import {
  closeMergeRequest,
  createMergeRequest,
  editMergeRequestBody,
  setDraftState,
} from './pull-requests';
import { replyOnThread, resolveThread, submitReview } from './reviews';
import {
  addLabel,
  closeWorkItem,
  createWorkItem,
  editWorkItemBody,
  ensureLabel,
  removeLabel,
  setAssignee,
  setLabels,
} from './workitems';

/** What every write module receives. */
export interface WriteContext {
  readonly fetch: Fetch;
  readonly token: string;
  readonly submit: Submit;
  readonly sleep: Sleep;
}

export async function handleGitLabMutation(
  request: ForgeMutationRequest,
  fetchImpl: Fetch,
  token: string,
  sleep: Sleep
): Promise<ForgeResponse> {
  if (request.op === 'checks.rerun') return handleGitLabChecksRerun(request, fetchImpl, token, sleep);
  const progress: { phase: 'not_submitted' | 'submitted' | 'acknowledged' } = {
    phase: 'not_submitted',
  };
  const ctx: WriteContext = {
    fetch: fetchImpl,
    token,
    sleep,
    submit: next => {
      progress.phase = next;
    },
  };
  try {
    switch (request.op) {
      case 'workitem.create':
        return await createWorkItem(request, ctx);
      case 'workitem.labels.set':
        return await setLabels(request, ctx);
      case 'workitem.label.add':
        return await addLabel(request, ctx);
      case 'workitem.label.remove':
        return await removeLabel(request, ctx);
      case 'repo.label.ensure':
        return await ensureLabel(request, ctx);
      case 'workitem.assignee.add':
      case 'workitem.assignee.remove':
        return await setAssignee(request, ctx);
      case 'workitem.close':
        return await closeWorkItem(request, ctx);
      case 'workitem.edit-body':
        return await editWorkItemBody(request, ctx);
      case 'pr.create':
        return await createMergeRequest(request, ctx);
      case 'pr.edit-body':
        return await editMergeRequestBody(request, ctx);
      case 'pr.ready':
      case 'pr.draft':
        return await setDraftState(request, ctx);
      case 'pr.close':
        return await closeMergeRequest(request, ctx);
      case 'pr.merge':
        return await mergeMergeRequest(request, ctx);
      case 'comment.upsert':
      case 'workitem.comment.upsert':
        return await upsertComment(request, ctx);
      case 'pr.review.submit':
        return await submitReview(request, ctx);
      case 'pr.thread.reply':
        return await replyOnThread(request, ctx);
      case 'pr.thread.resolve':
        return await resolveThread(request, ctx);
      case 'attachment.put':
        return await putAttachment(request, ctx);
    }
  } catch (cause) {
    const error = gitlabErrorDetail(cause);
    if (progress.phase === 'acknowledged') {
      return unverified(request, error.message, 'the acknowledged write may remain', {}, error);
    }
    if (progress.phase === 'submitted' && !(cause instanceof GitLabError && cause.definitiveRefusal)) {
      return unknown(request, error);
    }
    return refused(request, error);
  }
}
