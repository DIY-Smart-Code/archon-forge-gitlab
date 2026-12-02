/**
 * GitLab work items: reads, listing, creation, labels, assignees, body edits and closing.
 *
 * A contract issue is a GitLab issue and a contract pull request is a GitLab merge request.
 * They number independently, so an operation names its endpoint through its subject kind (or,
 * for the operations that take a bare `ref`, through the operation itself: those address issues).
 *
 * Writes follow the contract's four outcomes (see `lifecycle.ts`). A read that fails before the
 * write is a refusal, and a read-back that throws after GitLab acknowledged it is caught by the
 * dispatcher as a verification failure, so none of that is repeated here.
 */

import { z } from 'zod';
import type { ForgeSubjectRef, RepoRef } from '@archon/forge';
import {
  contentDigest,
  type ForgeLabelRecord,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
  type ForgeSubjectRecord,
  type ForgeWorkItemRecord,
} from '@archon/forge/operations';
import {
  GitLabError,
  gitlabGet,
  gitlabPages,
  gitlabRequest,
  location,
  projectUrl,
  type Fetch,
} from './api';
import { firstLine, quickActionLine, recordedDigest, savedBody } from './comments';
import type { WriteContext } from './lifecycle';
import { applied, failure, refused, unverified } from './mutation-outcome';
import {
  gitlabIssueSchema,
  gitlabMergeRequestSchema,
  gitlabUserSchema,
  issueRecord,
  mergeRequestSubject,
  readIssue,
  readMergeRequest,
  timestamp,
  toActor,
  type GitLabIssue,
  type GitLabUser,
} from './records';

type Request<Op extends ForgeRequest['op']> = Extract<ForgeRequest, { op: Op }>;
type Mutation<Op extends ForgeMutationRequest['op']> = Extract<ForgeMutationRequest, { op: Op }>;

/** An issue as the contract's issue-only record, which the issue operations' results require. */
export function workItemRecord(repo: RepoRef, issue: GitLabIssue): ForgeWorkItemRecord {
  return { ...issueRecord(repo, issue), kind: 'issue' };
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && right.every(name => left.includes(name));
}

/**
 * The one write of an operation. It is submitted before it is sent and acknowledged once GitLab
 * answers with a success status, which is when its effect has to be verified rather than assumed.
 */
function write(
  ctx: WriteContext,
  url: string,
  method: 'POST' | 'PUT',
  body: object
): Promise<unknown> {
  ctx.submit('submitted');
  return gitlabRequest(ctx.fetch, ctx.token, url, { method, body: JSON.stringify(body) }, () => {
    ctx.submit('acknowledged');
  });
}

/** The issue or merge request a subject names, and the labels it carries. */
interface SubjectState {
  readonly record: ForgeSubjectRecord;
  readonly labels: readonly string[];
}

async function readSubject(
  fetchImpl: Fetch,
  token: string,
  subject: ForgeSubjectRef
): Promise<SubjectState> {
  const { repo, number } = subject.ref;
  if (subject.kind === 'issue') {
    const issue = await readIssue(fetchImpl, token, repo, number);
    return { record: issueRecord(repo, issue), labels: issue.labels ?? [] };
  }
  const mr = await readMergeRequest(fetchImpl, token, repo, number);
  return { record: mergeRequestSubject(repo, mr), labels: mr.labels ?? [] };
}

function subjectUrl(subject: ForgeSubjectRef): string {
  const collection = subject.kind === 'issue' ? 'issues' : 'merge_requests';
  return projectUrl(subject.ref.repo, `/${collection}/${String(subject.ref.number)}`);
}

// --- Labels -----------------------------------------------------------------------------------

const labelSchema = z.looseObject({
  name: z.string().min(1),
  /** `#RRGGBB`. */
  color: z.string(),
  description: z.string().nullish(),
});
type Label = z.infer<typeof labelSchema>;

/**
 * The project's labels, those of its ancestor groups included: GitLab lets an issue carry a
 * group label, and refuses to create a project label under a group label's name. `search`
 * narrows the list to labels whose name contains it; callers still compare names exactly.
 */
function projectLabels(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  search?: string
): Promise<Label[]> {
  const query = search === undefined ? '' : `?search=${encodeURIComponent(search)}`;
  return gitlabPages(fetchImpl, token, projectUrl(repo, `/labels${query}`), raw =>
    z.array(labelSchema).parse(raw)
  );
}

async function findLabel(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  name: string
): Promise<Label | undefined> {
  return (await projectLabels(fetchImpl, token, repo, name)).find(label => label.name === name);
}

/** The contract's colors are six lowercase hex digits; GitLab reports `#RRGGBB`. */
function colorDigits(color: string): string {
  const digits = (color.startsWith('#') ? color.slice(1) : color).toLowerCase();
  return digits.length === 3 ? [...digits].map(digit => digit + digit).join('') : digits;
}

function labelRecord(label: Label): ForgeLabelRecord {
  return {
    name: label.name,
    color: colorDigits(label.color),
    descriptionDigest: contentDigest(label.description ?? ''),
  };
}

export async function handleGitLabRepoLabelsList(
  request: Request<'repo.labels.list'>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const labels = await projectLabels(fetchImpl, token, request.repo);
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: request.op,
      value: { repo: request.repo, labels: labels.map(({ name }) => ({ name })) },
    },
  };
}

/**
 * An existing label is reported as it is and never changed, as the contract states: `ensure`
 * creates what is missing and leaves an operator's color and description alone.
 */
export async function ensureLabel(
  request: Mutation<'repo.label.ensure'>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const { repo, name, color, description } = request;
  const existing = await findLabel(ctx.fetch, ctx.token, repo, name);
  if (existing) return applied(request, { changed: false, label: labelRecord(existing) });
  await write(ctx, projectUrl(repo, '/labels'), 'POST', { name, color: `#${color}`, description });
  const created = await findLabel(ctx.fetch, ctx.token, repo, name);
  if (!created)
    return unverified(
      request,
      'Repository label read-back found no label of that name',
      'a repository label may exist'
    );
  const label = labelRecord(created);
  return label.color === color && label.descriptionDigest === contentDigest(description)
    ? applied(request, { changed: true, label })
    : unverified(
        request,
        'Repository label read-back did not match',
        'a repository label may exist',
        { label }
      );
}

/**
 * Replace the issue's whole label set. GitLab creates a project label it does not know instead of
 * refusing, so every name is checked against the project's labels first; the contract never
 * creates labels here.
 */
export async function setLabels(
  request: Mutation<'workitem.labels.set'>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const { repo, number } = request.ref;
  const before = await readIssue(ctx.fetch, ctx.token, repo, number);
  const present = await projectLabels(ctx.fetch, ctx.token, repo);
  if (request.labels.some(name => !present.some(label => label.name === name)))
    return refused(request, {
      kind: 'not_found',
      message: 'A requested repository label does not exist',
    });
  const was = before.labels ?? [];
  if (sameSet(was, request.labels))
    return applied(request, { changed: false, workitem: workItemRecord(repo, before), labels: was });
  // An empty string is how GitLab clears the set. A label name cannot contain a comma, so the
  // joined list splits back into the requested names.
  await write(ctx, projectUrl(repo, `/issues/${String(number)}`), 'PUT', {
    labels: request.labels.join(','),
  });
  const after = await readIssue(ctx.fetch, ctx.token, repo, number);
  const labels = after.labels ?? [];
  return sameSet(labels, request.labels)
    ? applied(request, { changed: true, workitem: workItemRecord(repo, after), labels })
    : unverified(request, 'Issue label read-back did not match', 'issue labels may have changed', {
        workitem: workItemRecord(repo, after),
      });
}

/**
 * Add one label through `add_labels`, which GitLab applies to the item's current set, so a
 * concurrent writer's labels survive. GitLab creates a label it does not know, so the name is
 * checked against the project's labels first. A scoped label (`scope::name`) replaces the item's
 * label of the same scope; the complete set in the result shows it.
 */
export async function addLabel(
  request: Mutation<'workitem.label.add'>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const { subject, name } = request;
  const before = await readSubject(ctx.fetch, ctx.token, subject);
  if (before.labels.includes(name))
    return applied(request, { changed: false, workitem: before.record, labels: before.labels });
  if (!(await findLabel(ctx.fetch, ctx.token, subject.ref.repo, name)))
    return refused(request, {
      kind: 'not_found',
      message: 'The requested repository label does not exist',
    });
  await write(ctx, subjectUrl(subject), 'PUT', { add_labels: name });
  const after = await readSubject(ctx.fetch, ctx.token, subject);
  return after.labels.includes(name)
    ? applied(request, { changed: true, workitem: after.record, labels: after.labels })
    : unverified(
        request,
        'Label read-back did not include the added label',
        'the label may be on the item',
        { workitem: after.record }
      );
}

/**
 * Remove one label through `remove_labels`. GitLab answers it with success whether or not the
 * label was still there, so a writer that removed it between this call's read and its write
 * cannot be told apart: `changed` says this call submitted the removal and the read-back
 * confirmed the label gone.
 */
export async function removeLabel(
  request: Mutation<'workitem.label.remove'>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const { subject, name } = request;
  const before = await readSubject(ctx.fetch, ctx.token, subject);
  if (!before.labels.includes(name))
    return applied(request, { changed: false, workitem: before.record, labels: before.labels });
  await write(ctx, subjectUrl(subject), 'PUT', { remove_labels: name });
  const after = await readSubject(ctx.fetch, ctx.token, subject);
  return after.labels.includes(name)
    ? unverified(
        request,
        'Label read-back still included the removed label',
        'the label may have been removed',
        { workitem: after.record }
      )
    : applied(request, { changed: true, workitem: after.record, labels: after.labels });
}

// --- Assignees --------------------------------------------------------------------------------

function sameLogin(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/** GitLab looks usernames up case-insensitively and answers with at most the one user. */
async function findUser(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  login: string
): Promise<GitLabUser | undefined> {
  const users = await gitlabGet(
    fetchImpl,
    token,
    `${location(repo).api}/users?username=${encodeURIComponent(login)}`,
    z.array(gitlabUserSchema)
  );
  return users.find(user => sameLogin(user.username, login));
}

function logins(users: readonly GitLabUser[]): string[] {
  return users.map(user => user.username);
}

/**
 * Assign or unassign one user of an issue. GitLab's REST update replaces the issue's whole
 * assignee list (it has no add or remove form), so the write is the list read here with the one
 * user added or dropped; an assignee another writer saved between this read and the write is
 * lost, and the read-back cannot tell.
 *
 * GitLab drops, without an error, a user who cannot read the issue and, below Premium, every
 * assignee after the first. The existing assignees are therefore sent first and the new one
 * last, so a refused addition leaves the issue as it was and the write's own answer shows it:
 * an answer with the assignees unchanged is a refusal, nothing was written.
 */
export async function setAssignee(
  request: Mutation<'workitem.assignee.add' | 'workitem.assignee.remove'>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const adding = request.op === 'workitem.assignee.add';
  const { repo, number } = request.ref;
  const before = await readIssue(ctx.fetch, ctx.token, repo, number);
  const assignees = before.assignees ?? [];
  const held = assignees.find(user => sameLogin(user.username, request.login));
  const unchanged = () =>
    applied(request, {
      changed: false,
      workitem: workItemRecord(repo, before),
      assignees: logins(assignees),
    });

  let ids: number[];
  if (adding) {
    if (held) return unchanged();
    const user = await findUser(ctx.fetch, ctx.token, repo, request.login);
    if (!user)
      return refused(request, {
        kind: 'not_found',
        message: 'GitLab has no user with that username, so nobody was assigned',
      });
    ids = [...assignees.map(assignee => assignee.id), user.id];
  } else {
    if (!held) return unchanged();
    ids = assignees.map(assignee => assignee.id).filter(id => id !== held.id);
  }

  // `0` is how GitLab clears the list; an empty array is not documented to.
  const answer = gitlabIssueSchema.parse(
    await write(ctx, projectUrl(repo, `/issues/${String(number)}`), 'PUT', {
      assignee_ids: ids.length === 0 ? [0] : ids,
    })
  );
  const answered = answer.assignees ?? [];
  const asked = (users: readonly GitLabUser[]) =>
    users.some(user => sameLogin(user.username, request.login)) === adding;
  if (
    !asked(answered) &&
    sameSet(
      answered.map(user => String(user.id)),
      assignees.map(user => String(user.id))
    )
  )
    return refused(request, {
      kind: 'conflict',
      message: adding
        ? 'GitLab accepted the update and left the assignees as they were: the user cannot be assigned to this issue (they may lack access to the project), or the project allows one assignee only (more need GitLab Premium). Nothing was written.'
        : 'GitLab accepted the update and left the assignees as they were. Nothing was written.',
    });

  const after = await readIssue(ctx.fetch, ctx.token, repo, number);
  const observed = after.assignees ?? [];
  return asked(observed)
    ? applied(request, {
        changed: true,
        workitem: workItemRecord(repo, after),
        assignees: logins(observed),
      })
    : unverified(request, 'Issue assignee read-back did not match', 'the issue assignees may have changed', {
        workitem: workItemRecord(repo, after),
      });
}

// --- Creating, editing and closing ------------------------------------------------------------

/** The characters of a marker handed to GitLab's search; the exact match is made here. */
const SEARCH_TERM_CHARS = 200;
/** GitLab's search is a substring match only from this many characters. */
const SEARCH_TERM_MIN = 3;

/**
 * What to ask GitLab's issue search so it returns the issues that may carry `marker`. The
 * search is a case-insensitive substring match of the whole term with its whitespace collapsed,
 * so a term holding a run of whitespace other than single spaces would match nothing. The
 * longest piece without one stays a substring of any description holding the marker. The caller
 * compares each issue's first line against the marker exactly.
 */
function markerSearchTerm(marker: string): string {
  const pieces = marker.split(/\s{2,}|[^\S ]/u).map(piece => piece.trim());
  const longest = pieces.reduce((best, piece) => (piece.length > best.length ? piece : best), '');
  return longest.slice(0, SEARCH_TERM_CHARS).trim();
}

/**
 * The issues that may already carry `marker`, in every state. GitLab's issue search reads the
 * database, so a new issue is found at once and no second read of the newest issues is needed.
 * A term too short to be searched as a substring lists the whole project instead.
 */
async function markedCandidates(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  marker: string
): Promise<GitLabIssue[]> {
  const term = markerSearchTerm(marker);
  const search =
    term.length >= SEARCH_TERM_MIN ? `&in=description&search=${encodeURIComponent(term)}` : '';
  return gitlabPages(fetchImpl, token, projectUrl(repo, `/issues?state=all&scope=all${search}`), raw =>
    z.array(gitlabIssueSchema).parse(raw)
  );
}

const createdIssueSchema = z.looseObject({ iid: z.number().int().positive() });

/**
 * GitLab runs a line of an issue description that starts with `/` as a quick action (`/close`,
 * `/assign`, `/label`...) and removes it, so such a body would change the issue instead of
 * describing it. Refused before anything is read or written.
 */
function quickActionRefusal(
  request: Mutation<'workitem.create' | 'workitem.edit-body'>
): ForgeResponse | null {
  const line = quickActionLine(request.body);
  return line === null
    ? null
    : refused(request, {
        kind: 'invalid_request',
        message: `Line ${String(line)} of the issue body starts with "/": GitLab would run it as a quick action and remove it from the description`,
      });
}

/** GitLab trims an issue's title. */
function recordedTitleDigest(requested: string, saved: string): string {
  return contentDigest(saved === requested.trim() ? requested : saved);
}

/**
 * The issue carrying `marker` as its first line, found again rather than created a second time.
 * Recovery returns the issue as it is, closed or edited, and never reopens or rewrites it.
 *
 * GitLab normalizes what it stores (see `savedBody`), so the marker is looked for on the first
 * line of the body as GitLab keeps it: the marker itself, unless it is the whole body and ends in
 * whitespace that GitLab removes.
 */
export async function createWorkItem(
  request: Mutation<'workitem.create'>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const refusal = quickActionRefusal(request);
  if (refusal) return refusal;
  const { repo, marker } = request;
  const wanted = savedBody(request.body);
  const markerLine = firstLine(wanted);
  const candidates = await markedCandidates(ctx.fetch, ctx.token, repo, marker);
  const matches = [
    ...new Map(
      candidates
        .filter(issue => firstLine(issue.description ?? '') === markerLine)
        .map(issue => [issue.iid, issue])
    ).values(),
  ];
  if (matches.length > 1)
    return refused(request, {
      kind: 'conflict',
      message: 'Multiple issues carry the canonical marker',
    });
  const found = matches[0];
  const changed = found === undefined;
  const number = changed
    ? createdIssueSchema.parse(
        await write(ctx, projectUrl(repo, '/issues'), 'POST', {
          title: request.title,
          description: request.body,
        })
      ).iid
    : found.iid;
  const after = await readIssue(ctx.fetch, ctx.token, repo, number);
  const workitem = workItemRecord(repo, after);
  const body = after.description ?? '';
  if (
    firstLine(body) !== markerLine ||
    (changed &&
      (after.title !== request.title.trim() || body !== wanted || after.state !== 'opened'))
  ) {
    return changed
      ? unverified(
          request,
          'Created issue read-back did not match',
          `issue ${String(number)} may exist`,
          { workitem }
        )
      : refused(request, {
          kind: 'conflict',
          message: 'Recovered issue no longer carries the marker',
        });
  }
  return applied(request, {
    changed,
    workitem,
    markerDigest: contentDigest(marker),
    titleDigest: recordedTitleDigest(request.title, after.title),
    bodyDigest: recordedDigest(request.body, body),
  });
}

export async function editWorkItemBody(
  request: Mutation<'workitem.edit-body'>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const refusal = quickActionRefusal(request);
  if (refusal) return refusal;
  const { repo, number } = request.ref;
  const before = await readIssue(ctx.fetch, ctx.token, repo, number);
  // GitLab keeps the body normalized (see `savedBody`), so that is what an equal body looks like.
  const wanted = savedBody(request.body);
  const bodyDigest = recordedDigest(request.body, wanted);
  if ((before.description ?? '') === wanted)
    return applied(request, { changed: false, workitem: workItemRecord(repo, before), bodyDigest });
  await write(ctx, projectUrl(repo, `/issues/${String(number)}`), 'PUT', {
    description: request.body,
  });
  const after = await readIssue(ctx.fetch, ctx.token, repo, number);
  const workitem = workItemRecord(repo, after);
  return (after.description ?? '') === wanted
    ? applied(request, { changed: true, workitem, bodyDigest })
    : unverified(request, 'Issue body read-back did not match', 'the issue body may have changed', {
        workitem,
      });
}

/** An issue's `_links` name the issue it was closed as a duplicate of, when it was. */
const issueDetailSchema = gitlabIssueSchema.extend({
  _links: z.looseObject({ closed_as_duplicate_of: z.string().nullish() }).optional(),
});
type IssueDetail = z.infer<typeof issueDetailSchema>;

/**
 * The reason a closed issue was closed for, as far as GitLab records one: a duplicate when it
 * names the original, otherwise `completed`, the only other way GitLab closes an issue.
 */
function closedReason(issue: IssueDetail): 'completed' | 'duplicate' | null {
  if (issue.state !== 'closed') return null;
  return issue._links?.closed_as_duplicate_of ? 'duplicate' : 'completed';
}

/**
 * Close an issue. GitLab has no close reason on an issue's update: it closes, and records a
 * duplicate only through the `/duplicate #<original>` quick action, which needs the original's
 * number that a close request does not carry. So:
 *
 * - `completed` closes the issue with `state_event: close`; read back, an issue closed with no
 *   original named is `completed`, GitLab's only other closed state.
 * - `duplicate` is applied only to an issue GitLab already shows closed as a duplicate. Closing
 *   an open one as a duplicate is refused as `unsupported_op`: closing it plain would leave a
 *   state the read-back cannot report as a duplicate, and the reason would be invented.
 * - `not_planned` is always refused as `unsupported_op`: GitLab has no such state to read back.
 *
 * An issue already closed for another reason is a conflict, as the contract says: a close never
 * rewrites an earlier reason.
 */
export async function closeWorkItem(
  request: Mutation<'workitem.close'>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const { repo, number } = request.ref;
  if (request.reason === 'not_planned')
    return refused(request, {
      kind: 'unsupported_op',
      message:
        'GitLab records no close reason on an issue, so it cannot close one as not planned. Close it as completed and give the reason in a comment.',
    });
  const url = projectUrl(repo, `/issues/${String(number)}`);
  const before = await gitlabGet(ctx.fetch, ctx.token, url, issueDetailSchema);
  const workitem = workItemRecord(repo, before);
  const was = closedReason(before);
  if (was !== null)
    return was === request.reason
      ? applied(request, { changed: false, workitem, reason: request.reason })
      : refused(request, { kind: 'conflict', message: `The issue is already closed as ${was}` });
  if (request.reason === 'duplicate')
    return refused(request, {
      kind: 'unsupported_op',
      message:
        'GitLab records a duplicate only against its original issue, which a close request does not name, so it cannot close this issue as a duplicate. Close it as completed and link the original in a comment.',
    });
  await write(ctx, url, 'PUT', { state_event: 'close' });
  const after = await gitlabGet(ctx.fetch, ctx.token, url, issueDetailSchema);
  const observed = workItemRecord(repo, after);
  return closedReason(after) === request.reason
    ? applied(request, { changed: true, workitem: observed, reason: request.reason })
    : unverified(request, 'Issue close read-back did not match', 'the issue may be closed', {
        workitem: observed,
      });
}

// --- Reads ------------------------------------------------------------------------------------

/**
 * An issue by its number. `workitem.view` takes no subject kind and GitLab numbers issues and
 * merge requests apart, so it reads the issue; a merge request is read with `pr.view`.
 */
export async function handleGitLabWorkItemView(
  request: Request<'workitem.view'>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { repo, number } = request.ref;
  let issue: GitLabIssue;
  try {
    issue = await readIssue(fetchImpl, token, repo, number);
  } catch (cause) {
    if (cause instanceof GitLabError && cause.detail.status === 404)
      throw new GitLabError(
        {
          ...cause.detail,
          message: `${cause.detail.message} (workitem.view reads issues; a merge request is read with pr.view)`,
        },
        cause.definitiveRefusal,
        { cause }
      );
    throw cause;
  }
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: request.op,
      value: {
        ...issueRecord(repo, issue),
        title: issue.title,
        body: issue.description ?? '',
        labels: issue.labels ?? [],
        author: toActor(repo.host, issue.author),
      },
    },
  };
}

/**
 * The words GitLab's label filter reads as something other than a label name: it splits a list
 * on commas, and `None`, `Any` and the deprecated `No+Label` in any case ask for items without
 * labels or with any label. A label cannot be named with a comma, so no item carries one.
 */
function unfilterableLabel(name: string): boolean {
  return name.includes(',') || ['none', 'any', 'no+label'].includes(name.toLowerCase());
}

/**
 * Open issues and merge requests that carry the exact label, newest change first. The two
 * collections are read apart and merged; GitLab's filter is not case-sensitive about label
 * names, so each item's own labels are compared exactly.
 */
export async function handleGitLabWorkItemList(
  request: Request<'workitem.list'>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { repo, label } = request;
  if (unfilterableLabel(label))
    return failure(request.operationId, {
      kind: 'invalid_request',
      message:
        'GitLab cannot list items by this label name: its label filter splits on commas and reads None and Any as keywords',
    });
  const query = `?state=opened&scope=all&order_by=updated_at&sort=desc&labels=${encodeURIComponent(label)}`;
  const [issues, mergeRequests] = await Promise.all([
    gitlabPages(fetchImpl, token, projectUrl(repo, `/issues${query}`), raw =>
      z.array(gitlabIssueSchema).parse(raw)
    ),
    gitlabPages(fetchImpl, token, projectUrl(repo, `/merge_requests${query}`), raw =>
      z.array(gitlabMergeRequestSchema).parse(raw)
    ),
  ]);
  const items = [
    ...issues
      .filter(issue => (issue.labels ?? []).includes(label))
      .map(issue => ({ ...issueRecord(repo, issue), updatedAt: timestamp(issue.updated_at) })),
    ...mergeRequests
      .filter(mr => (mr.labels ?? []).includes(label))
      .map(mr => ({ ...mergeRequestSubject(repo, mr), updatedAt: timestamp(mr.updated_at) })),
  ].sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  return {
    operationId: request.operationId,
    ok: true,
    result: { op: request.op, value: { repo, label, items } },
  };
}
