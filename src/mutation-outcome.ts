/**
 * The four outcomes a write reports (see `lifecycle.ts` for when each applies), built so every
 * write module states them the same way.
 */

import type { z } from 'zod';
import {
  forgeResponseSchema,
  mutationAttempt,
  mutationTarget,
  type ForgeCommentRecord,
  type ForgeError,
  type ForgeLabelRecord,
  type ForgeMutationFailure,
  type ForgeMutationRequest,
  type ForgePrRecord,
  type ForgeResponse,
  type ForgeSubjectRecord,
  type landedSchema,
} from '@archon/forge/operations';

/** Records how far a write's single submission got: sent, then acknowledged by GitLab. */
export type Submit = (phase: 'submitted' | 'acknowledged') => void;

export function failure(
  operationId: string,
  error: ForgeError,
  mutation?: ForgeMutationFailure
): ForgeResponse {
  return mutation ? { operationId, ok: false, error, mutation } : { operationId, ok: false, error };
}

function evidenceBase(
  request: ForgeMutationRequest
): Pick<ForgeMutationFailure, 'op' | 'target' | 'merge' | 'rerun'> {
  return { op: request.op, target: mutationTarget(request), ...mutationAttempt(request) };
}

export interface Observed {
  readonly pr?: ForgePrRecord;
  readonly workitem?: ForgeSubjectRecord;
  readonly label?: ForgeLabelRecord;
}

/** Nothing was written: GitLab refused, or the request was rejected before submission. */
export function refused(
  request: ForgeMutationRequest,
  error: ForgeError,
  observed: Observed = {}
): ForgeResponse {
  return failure(request.operationId, error, {
    ...evidenceBase(request),
    outcome: 'refused',
    ...(observed.pr ? { observed: observed.pr } : {}),
    ...(observed.workitem ? { workitem: observed.workitem } : {}),
    ...(observed.label ? { label: observed.label } : {}),
  });
}

/** The request was submitted and its answer was lost: reconcile before retrying. */
export function unknown(request: ForgeMutationRequest, error: ForgeError): ForgeResponse {
  return failure(request.operationId, error, {
    ...evidenceBase(request),
    outcome: 'outcome_unknown',
  });
}

/**
 * GitLab acknowledged the write but the read-back disagreed or could not run. `error` is the
 * read-back's own failure when it could not run, so a lost permission reads differently from an
 * outage; omit it for a read-back that ran and disagreed.
 */
export function unverified(
  request: ForgeMutationRequest,
  message: string,
  leaveBehind: string,
  observed: Observed & {
    readonly comment?: ForgeCommentRecord;
    readonly landed?: z.infer<typeof landedSchema>;
  } = {},
  error?: ForgeError
): ForgeResponse {
  return failure(request.operationId, error ?? { kind: 'invalid_response', message }, {
    ...evidenceBase(request),
    outcome: 'verification_failed',
    leaveBehind,
    ...(request.op === 'pr.merge' && observed.landed
      ? { merge: { method: request.method, conditions: request.conditions, landed: observed.landed } }
      : {}),
    ...(observed.pr ? { observed: observed.pr } : {}),
    ...(observed.comment ? { comment: observed.comment } : {}),
    ...(observed.workitem ? { workitem: observed.workitem } : {}),
    ...(observed.label ? { label: observed.label } : {}),
  });
}

/**
 * The write was performed and read back. `value` is the operation's result beyond `target` and
 * `outcome`; the response is parsed against the contract so a malformed result fails here, in
 * the plugin, rather than at the host.
 */
export function applied(request: ForgeMutationRequest, value: object): ForgeResponse {
  return forgeResponseSchema.parse({
    operationId: request.operationId,
    ok: true,
    result: {
      op: request.op,
      value: { target: mutationTarget(request), outcome: 'applied', ...value },
    },
  });
}
