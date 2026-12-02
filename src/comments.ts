/**
 * Conversation comments on a GitLab issue or merge request: the canonical marked comment,
 * written in place, and the read of every comment with its author.
 *
 * GitLab calls a comment a note. A comment on the item itself, outside any diff, is what the
 * contract calls a conversation comment; notes on a diff line belong to `pr.reviews` and
 * `pr.threads`, and system notes ("changed the title", "approved this merge request") are
 * GitLab's own activity log, not anyone's comment.
 */

import { z } from 'zod';
import {
  contentDigest,
  type ForgeCommentRecord,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
  type ForgeSubjectRecord,
} from '@archon/forge/operations';
import type { ForgeSubjectRef } from '@archon/forge';
import {
  gitlabErrorDetail,
  gitlabGet,
  gitlabPages,
  gitlabRequest,
  location,
  type Fetch,
} from './api';
import type { WriteContext } from './lifecycle';
import { applied, refused, unverified } from './mutation-outcome';
import {
  gitlabUserSchema,
  issueRecord,
  mergeRequestSubject,
  readIssue,
  readMergeRequest,
  toActor,
} from './records';

const positionSchema = z.looseObject({
  base_sha: z.string().nullable().optional(),
  start_sha: z.string().nullable().optional(),
  head_sha: z.string().nullable().optional(),
  old_path: z.string().nullable().optional(),
  new_path: z.string().nullable().optional(),
  old_line: z.number().int().nullable().optional(),
  new_line: z.number().int().nullable().optional(),
});

/**
 * A GitLab note as the notes and discussions endpoints return it. Fields only some endpoints or
 * versions report are optional: `noteable_iid` is null inside a discussion listing, and
 * `resolvable`, `resolved` and `position` belong to merge request threads.
 */
export const noteSchema = z.looseObject({
  id: z.number().int(),
  body: z.string(),
  /** `DiffNote` on a diff line, `DiscussionNote` inside a thread, null for a plain comment. */
  type: z.string().nullable().optional(),
  author: gitlabUserSchema.nullable().optional(),
  created_at: z.string(),
  system: z.boolean(),
  noteable_type: z.string().optional(),
  noteable_iid: z.number().int().nullable().optional(),
  commit_id: z.string().nullable().optional(),
  position: positionSchema.nullable().optional(),
  resolvable: z.boolean().optional(),
  resolved: z.boolean().optional(),
});
export type GitLabNote = z.infer<typeof noteSchema>;

/** Whether a note sits on a line of the diff rather than in the conversation. */
export function isDiffNote(note: GitLabNote): boolean {
  return note.type === 'DiffNote' || (note.position !== null && note.position !== undefined);
}

/** A conversation comment: someone's own words, on the item and not on a diff line. */
function isConversationComment(note: GitLabNote): boolean {
  return !note.system && !isDiffNote(note);
}

export function firstLine(body: string): string {
  return body.split(/\r?\n/, 1)[0] ?? '';
}

/**
 * The body GitLab keeps for one it was given: it removes carriage returns and trailing
 * whitespace, trailing newlines included (the Notes API's "note body normalization").
 */
export function savedBody(body: string): string {
  const text = body.replaceAll('\r', '');
  let end = text.length;
  while (end > 0 && ' \t\n\v\f\0'.includes(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

/**
 * The digest a comment record carries. A saved body that is exactly what GitLab makes of the
 * requested one holds the requested content, so it reports the requested body's digest, which
 * is the digest the host checks an applied result against. Any other saved body reports its
 * own digest, so the mismatch stays visible.
 */
export function recordedDigest(requested: string, saved: string): string {
  return contentDigest(saved === savedBody(requested) ? requested : saved);
}

/**
 * The 1-based number of the first line GitLab would run as a quick action when it saves the
 * body, or null. GitLab executes and strips such a line (`/approve`, `/close`, `/assign`...)
 * from every note, reply and draft it is sent, so a body that carries one can change the
 * item instead of commenting on it. A line inside a fenced code block is left alone by
 * GitLab; any other line starting with `/` and a letter is refused here, whether or not
 * GitLab knows the command, so no list of commands has to be kept in step with GitLab.
 */
export function quickActionLine(body: string): number | null {
  let fenced = false;
  const lines = body.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line.startsWith('```') || line.startsWith('~~~')) {
      fenced = !fenced;
      continue;
    }
    if (!fenced && /^\/[A-Za-z]/.test(line)) return index + 1;
  }
  return null;
}

/** The note's page on the item: GitLab's notes carry no URL of their own. */
export function noteUrl(itemUrl: string, noteId: number | string): string {
  return `${itemUrl}#note_${String(noteId)}`;
}

/**
 * The read-back after an acknowledged write threw. The forge's own error is kept, so a rate
 * limit, a revoked token or an outage stays apart from a malformed answer.
 */
export function unreadable(
  request: ForgeMutationRequest,
  context: string,
  cause: unknown,
  leaveBehind: string,
  observed: Parameters<typeof unverified>[3] = {}
): ForgeResponse {
  const error = gitlabErrorDetail(cause);
  const message = `${context}: ${error.message}`;
  return unverified(request, message, leaveBehind, observed, { ...error, message });
}

interface Item {
  /** The item's web page, which every note's URL hangs from. */
  readonly url: string;
  readonly record: ForgeSubjectRecord;
  /** `<api>/projects/<id>/<merge_requests|issues>/<iid>/notes` */
  readonly notes: string;
}

/**
 * The item a subject names, read once. Issues and merge requests number independently in
 * GitLab, so the subject's kind picks the endpoint and a number that exists only as the other
 * kind is simply not found.
 */
async function readItem(fetchImpl: Fetch, token: string, subject: ForgeSubjectRef): Promise<Item> {
  const { ref } = subject;
  const where = location(ref.repo);
  const collection = subject.kind === 'pr' ? 'merge_requests' : 'issues';
  const notes = `${where.api}/projects/${where.id}/${collection}/${String(ref.number)}/notes`;
  if (subject.kind === 'pr') {
    const mr = await readMergeRequest(fetchImpl, token, ref.repo, ref.number);
    return { url: mr.web_url, record: mergeRequestSubject(ref.repo, mr), notes };
  }
  const issue = await readIssue(fetchImpl, token, ref.repo, ref.number);
  return { url: issue.web_url, record: issueRecord(ref.repo, issue), notes };
}

/** Every note of the item, oldest first: the notes endpoint answers newest first by default. */
async function readNotes(fetchImpl: Fetch, token: string, item: Item): Promise<GitLabNote[]> {
  return gitlabPages(
    fetchImpl,
    token,
    `${item.notes}?sort=asc&order_by=created_at`,
    raw => z.array(noteSchema).parse(raw)
  );
}

function belongsTo(note: GitLabNote, subject: ForgeSubjectRef): boolean {
  if (note.noteable_type !== undefined && (note.noteable_type === 'MergeRequest') !== (subject.kind === 'pr'))
    return false;
  return note.noteable_iid == null || note.noteable_iid === subject.ref.number;
}

export async function upsertComment(
  request: Extract<ForgeMutationRequest, { op: 'comment.upsert' | 'workitem.comment.upsert' }>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  // The marker is how the canonical comment is found again next round, so a body that does
  // not carry it would silently create a second report.
  if (firstLine(request.body) !== request.marker) {
    return refused(request, {
      kind: 'invalid_request',
      message: 'Comment body must begin with the exact canonical marker',
    });
  }
  const quickAction = quickActionLine(request.body);
  if (quickAction !== null) {
    return refused(request, {
      kind: 'invalid_request',
      message: `Line ${String(quickAction)} of the comment body starts with "/": GitLab would run it as a quick action and remove it from the comment`,
    });
  }
  const subject: ForgeSubjectRef =
    request.op === 'comment.upsert' ? { kind: 'pr', ref: request.ref } : request.subject;
  const { ref } = subject;
  const item = await readItem(ctx.fetch, ctx.token, subject);
  const evidence = request.op === 'workitem.comment.upsert' ? { workitem: item.record } : {};
  const comments = (await readNotes(ctx.fetch, ctx.token, item)).filter(isConversationComment);
  const marked = comments.filter(note => firstLine(note.body) === request.marker);
  if (marked.length > 1) {
    return refused(
      request,
      { kind: 'conflict', message: 'Multiple comments on this item carry the canonical marker' },
      evidence
    );
  }
  const record = (note: GitLabNote): ForgeCommentRecord => ({
    ref,
    id: String(note.id),
    url: noteUrl(item.url, note.id),
    bodyDigest: recordedDigest(request.body, note.body),
  });
  const wanted = savedBody(request.body);
  const previous = marked[0];
  if (previous?.body === wanted) {
    // The listing is the read-back: the canonical comment already holds this body.
    return applied(request, { changed: false, ...evidence, comment: record(previous) });
  }
  ctx.submit('submitted');
  const raw = await gitlabRequest(
    ctx.fetch,
    ctx.token,
    previous ? `${item.notes}/${String(previous.id)}` : item.notes,
    { method: previous ? 'PUT' : 'POST', body: JSON.stringify({ body: request.body }) },
    () => {
      ctx.submit('acknowledged');
    }
  );
  const written = noteSchema.safeParse(raw);
  if (!written.success) {
    return unverified(
      request,
      'Comment write response was malformed',
      'a comment may have changed',
      evidence
    );
  }
  const leaveBehind = `comment ${String(written.data.id)} may have changed`;
  let observed: GitLabNote;
  try {
    observed = await gitlabGet(
      ctx.fetch,
      ctx.token,
      `${item.notes}/${String(written.data.id)}`,
      noteSchema
    );
  } catch (cause) {
    return unreadable(request, 'Comment could not be read back', cause, leaveBehind, evidence);
  }
  if (observed.id !== written.data.id || !belongsTo(observed, subject) || observed.body !== wanted) {
    return unverified(request, 'Comment read-back did not match', leaveBehind, {
      ...evidence,
      comment: record(observed),
    });
  }
  return applied(request, { changed: true, ...evidence, comment: record(observed) });
}

export async function handleGitLabWorkItemComments(
  request: Extract<ForgeRequest, { op: 'workitem.comments' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const item = await readItem(fetchImpl, token, request.subject);
  const notes = await readNotes(fetchImpl, token, item);
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'workitem.comments',
      value: {
        workitem: item.record,
        comments: notes.filter(isConversationComment).map(note => ({
          id: String(note.id),
          author: toActor(request.subject.ref.repo.host, note.author ?? null),
          url: noteUrl(item.url, note.id),
          body: note.body,
        })),
      },
    },
  };
}
