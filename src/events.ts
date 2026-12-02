/** The reads an observer polls: who the credential is, which issues are new, and when a label was added. */

import { z } from 'zod';
import type { ForgeRequest, ForgeResponse } from '@archon/forge/operations';
import {
  GitLabError,
  gitlabGet,
  gitlabPages,
  location,
  projectUrl,
  type Fetch,
} from './api';
import { gitlabIssueSchema, gitlabUserSchema, timestamp, toActor } from './records';
import { workItemRecord } from './workitems';

/**
 * The account the token acts as, from GitLab's own `/user`. GitLab reports `bot` there, so a
 * project or group access token reads as a bot rather than as a person.
 */
export async function handleGitLabActorSelf(
  request: Extract<ForgeRequest, { op: 'actor.self' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { repo } = request;
  const self = toActor(
    repo.host,
    await gitlabGet(fetchImpl, token, `${location(repo).api}/user`, gitlabUserSchema)
  );
  if (!self?.login)
    throw new GitLabError({
      kind: 'invalid_response',
      message: 'GitLab reported no username for the authenticated user',
    });
  return {
    operationId: request.operationId,
    ok: true,
    result: { op: request.op, value: { repo, actor: { ...self, login: self.login } } },
  };
}

/**
 * The open issues created at or after `since`, newest first. GitLab filters on creation time
 * itself, so only issues created since are read, a page per hundred; the cutoff is compared
 * again here so a rounding on GitLab's side cannot admit an earlier one. Merge requests are
 * a separate collection and never listed.
 */
export async function handleGitLabWorkItemOpened(
  request: Extract<ForgeRequest, { op: 'workitem.opened' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { repo, since } = request;
  const cutoff = new Date(since);
  const query = `?state=opened&scope=all&order_by=created_at&sort=desc&created_after=${encodeURIComponent(cutoff.toISOString())}`;
  const issues = await gitlabPages(fetchImpl, token, projectUrl(repo, `/issues${query}`), raw =>
    z.array(gitlabIssueSchema).parse(raw)
  );
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: request.op,
      value: {
        repo,
        since,
        items: issues
          .filter(issue => Date.parse(issue.created_at) >= cutoff.getTime())
          .map(issue => ({
            ...workItemRecord(repo, issue),
            createdAt: timestamp(issue.created_at),
            author: toActor(repo.host, issue.author),
          })),
      },
    },
  };
}

/** `action` is `add` or `remove`; `label` is null once the label was deleted. */
const labelEventSchema = z.looseObject({
  id: z.number().int(),
  user: gitlabUserSchema.nullish(),
  created_at: z.string(),
  action: z.string(),
  label: z.looseObject({ name: z.string().min(1) }).nullish(),
});
type LabelEvent = z.infer<typeof labelEventSchema>;

/**
 * The latest add of the exact label, read from the item's label events: who added it, when, and
 * the event's id, which tells two adds of one label apart. Every page is read, so a long history
 * cannot hide the latest event. An issue and a merge request are separate collections, so the
 * subject's kind names the endpoint.
 */
export async function handleGitLabWorkItemLabelAdded(
  request: Extract<ForgeRequest, { op: 'workitem.label.added' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { subject, name } = request;
  const { repo, number } = subject.ref;
  const collection = subject.kind === 'issue' ? 'issues' : 'merge_requests';
  const events = await gitlabPages(
    fetchImpl,
    token,
    projectUrl(repo, `/${collection}/${String(number)}/resource_label_events`),
    raw => z.array(labelEventSchema).parse(raw)
  );
  const later = (event: LabelEvent, last: LabelEvent): boolean => {
    const at = Date.parse(event.created_at);
    const lastAt = Date.parse(last.created_at);
    return at > lastAt || (at === lastAt && event.id > last.id);
  };
  const latest = events
    .filter(event => event.action === 'add' && event.label?.name === name)
    .reduce<LabelEvent | undefined>(
      (last, event) => (last === undefined || later(event, last) ? event : last),
      undefined
    );
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: request.op,
      value: {
        subject,
        name,
        added:
          latest === undefined
            ? null
            : {
                id: String(latest.id),
                at: timestamp(latest.created_at),
                actor: toActor(repo.host, latest.user ?? null),
              },
      },
    },
  };
}
