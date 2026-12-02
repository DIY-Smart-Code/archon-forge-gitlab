/**
 * Merge request reviews and review threads on GitLab: `pr.reviews`, `pr.threads`,
 * `pr.thread.reply`, `pr.thread.resolve` and the comment-kind review `pr.review.submit` posts.
 *
 * GitLab has no review object. What the contract calls a review is assembled from what GitLab
 * does record: approvals, the reviewer states `requested_changes` and `reviewed`, and the notes
 * of the merge request's discussions (a note on a diff line is a review comment; a discussion
 * that can be resolved is a thread). A review posted through `pr.review.submit` is a summary
 * note plus inline diff notes published together; GitLab links none of them, so this module
 * writes the contract's `submitKey` as an HTML comment on the first line of each (GitLab does
 * not render it) and the reviewed commit on the second line of the summary. This module is the
 * only writer and reader of those lines.
 */

import { z } from 'zod';
import {
  contentDigest,
  reviewKeySchema,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
  type ForgeReviewThread,
  type reviewItemSchema,
} from '@archon/forge/operations';
import { gitObjectIdSchema, type PrRef } from '@archon/forge';
import {
  GitLabError,
  gitlabErrorDetail,
  gitlabGet,
  gitlabPages,
  gitlabRequest,
  location,
  type Fetch,
} from './api';
import {
  isDiffNote,
  noteSchema,
  noteUrl,
  quickActionLine,
  savedBody,
  recordedDigest,
  unreadable,
  type GitLabNote,
} from './comments';
import type { WriteContext } from './lifecycle';
import { applied, refused, unknown, unverified } from './mutation-outcome';
import {
  gitlabUserSchema,
  readMergeRequest,
  timestamp,
  toActor,
  toPrRecord,
  type GitLabMergeRequest,
} from './records';

type SubmitRequest = Extract<ForgeMutationRequest, { op: 'pr.review.submit' }>;
type ReviewItem = z.infer<typeof reviewItemSchema>;
type Placed = 'inline' | 'summary';

const discussionSchema = z.looseObject({
  id: z.string().min(1),
  /** True for a plain comment, which is not a thread; false once it has replies or began as one. */
  individual_note: z.boolean(),
  notes: z.array(noteSchema),
});
type Discussion = z.infer<typeof discussionSchema>;

const approvalsSchema = z.looseObject({
  approved_by: z.array(
    z.looseObject({ user: gitlabUserSchema, approved_at: z.string().nullable().optional() })
  ),
});
const reviewersSchema = z.array(z.looseObject({ user: gitlabUserSchema, state: z.string() }));
const draftNotesSchema = z.array(z.looseObject({ id: z.number().int() }));
const diffFileSchema = z.looseObject({
  old_path: z.string(),
  new_path: z.string(),
  /** Empty for a binary, collapsed or too large file. */
  diff: z.string().nullable().optional(),
});

function mergeRequestUrl(ref: PrRef): string {
  const where = location(ref.repo);
  return `${where.api}/projects/${where.id}/merge_requests/${String(ref.number)}`;
}

async function readDiscussions(fetchImpl: Fetch, token: string, ref: PrRef): Promise<Discussion[]> {
  return gitlabPages(fetchImpl, token, `${mergeRequestUrl(ref)}/discussions`, raw =>
    z.array(discussionSchema).parse(raw)
  );
}

/** A discussion's notes written by people: GitLab files its own "changed this line" notes in too. */
function humanNotes(discussion: Discussion): GitLabNote[] {
  return discussion.notes.filter(note => !note.system);
}

/** The merge request's current head commit, which a diff note's position names when it is current. */
function headOf(mr: GitLabMergeRequest): string | null {
  return mr.sha ?? mr.diff_refs?.head_sha ?? null;
}

function commitOf(note: GitLabNote): string | null {
  return note.position?.head_sha ?? note.commit_id ?? null;
}

// ---------------------------------------------------------------------------------------------
// pr.reviews
// ---------------------------------------------------------------------------------------------

const KEY_PREFIX = '<!-- archon-review-key: ';
const COMMIT_PREFIX = '<!-- archon-review-commit: ';
const MARKER_SUFFIX = ' -->';

function reviewMarker(key: string): string {
  return `${KEY_PREFIX}${key}${MARKER_SUFFIX}`;
}

function commitMarker(commit: string): string {
  return `${COMMIT_PREFIX}${commit}${MARKER_SUFFIX}`;
}

function markerValue(line: string | undefined, prefix: string): string | undefined {
  if (line === undefined || !line.startsWith(prefix) || !line.endsWith(MARKER_SUFFIX)) return undefined;
  return line.slice(prefix.length, line.length - MARKER_SUFFIX.length);
}

/** The key on a body's first line, when that line is exactly a marker. */
function markerKey(body: string): string | undefined {
  const key = reviewKeySchema.safeParse(markerValue(body.split('\n', 1)[0], KEY_PREFIX));
  return key.success ? key.data : undefined;
}

/** The reviewed commit on a body's second line, when that line is exactly a marker. */
function markerCommit(body: string): string | undefined {
  const commit = gitObjectIdSchema.safeParse(markerValue(body.split('\n', 2)[1], COMMIT_PREFIX));
  return commit.success ? commit.data : undefined;
}

export async function handleGitLabPrReviews(
  request: Extract<ForgeRequest, { op: 'pr.reviews' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { ref } = request;
  const host = ref.repo.host;
  const mr = await readMergeRequest(fetchImpl, token, ref.repo, ref.number);
  const [discussions, approvals, reviewers] = await Promise.all([
    readDiscussions(fetchImpl, token, ref),
    gitlabGet(fetchImpl, token, `${mergeRequestUrl(ref)}/approvals`, approvalsSchema),
    gitlabGet(fetchImpl, token, `${mergeRequestUrl(ref)}/reviewers`, reviewersSchema),
  ]);
  const reviews: ReviewItem[] = [];
  const comments: ReviewItem[] = [];
  for (const discussion of discussions) {
    const notes = humanNotes(discussion);
    for (const note of notes) {
      // A summary note is a review only when this module wrote it: any other plain comment is
      // conversation, which `workitem.comments` reads.
      const key = isDiffNote(note) ? undefined : markerKey(note.body);
      if (key === undefined) continue;
      reviews.push({
        kind: 'review',
        id: String(note.id),
        author: toActor(host, note.author ?? null),
        commit: markerCommit(note.body) ?? null,
        state: null,
        createdAt: timestamp(note.created_at),
        url: noteUrl(mr.web_url, note.id),
        body: note.body,
        submitKey: key,
      });
    }
    // Only the root of a diff thread: replies are the thread's, read with `pr.threads`.
    const root = notes[0];
    if (root && isDiffNote(root)) {
      const key = markerKey(root.body);
      comments.push({
        kind: 'review_comment',
        id: String(root.id),
        author: toActor(host, root.author ?? null),
        commit: commitOf(root),
        state: null,
        createdAt: timestamp(root.created_at),
        url: noteUrl(mr.web_url, root.id),
        body: root.body,
        ...(key === undefined ? {} : { submitKey: key }),
      });
    }
  }
  // GitLab dates neither the commit an approval was given on nor, for a reviewer's state, when
  // it was set (the reviewer's `created_at` is when they were asked), so those stay null.
  for (const approval of approvals.approved_by) {
    reviews.push({
      kind: 'review',
      id: `approval:${String(approval.user.id)}`,
      author: toActor(host, approval.user),
      commit: null,
      state: 'approved',
      createdAt: approval.approved_at ? timestamp(approval.approved_at) : null,
      url: mr.web_url,
      body: '',
    });
  }
  // `approved` is read from the approvals above; the other states are no review yet or a
  // withdrawn one.
  for (const reviewer of reviewers) {
    if (reviewer.state !== 'requested_changes' && reviewer.state !== 'reviewed') continue;
    reviews.push({
      kind: 'review',
      id: `reviewer:${String(reviewer.user.id)}`,
      author: toActor(host, reviewer.user),
      commit: null,
      state: reviewer.state,
      createdAt: null,
      url: mr.web_url,
      body: '',
    });
  }
  return {
    operationId: request.operationId,
    ok: true,
    result: { op: request.op, value: { ref, items: [...reviews, ...comments] } },
  };
}

// ---------------------------------------------------------------------------------------------
// pr.threads, pr.thread.reply, pr.thread.resolve
// ---------------------------------------------------------------------------------------------

/**
 * A review thread is a discussion people can resolve: a diff thread, or a general thread
 * started as one. A plain comment is not a thread, and neither is a discussion with nothing
 * to resolve.
 */
function isThread(discussion: Discussion): boolean {
  return !discussion.individual_note && humanNotes(discussion).some(note => note.resolvable === true);
}

/** Resolved when every resolvable note is. A note that does not say it is resolved is open. */
function isResolved(discussion: Discussion): boolean {
  return humanNotes(discussion)
    .filter(note => note.resolvable === true)
    .every(note => note.resolved === true);
}

function threadOf(
  host: string,
  mr: GitLabMergeRequest,
  discussion: Discussion
): ForgeReviewThread | null {
  const notes = humanNotes(discussion);
  const opening = notes[0];
  if (!opening) return null;
  const head = headOf(mr);
  const position = opening.position;
  const openedOn = commitOf(opening);
  return {
    id: discussion.id,
    createdAt: timestamp(opening.created_at),
    commit: openedOn,
    resolved: isResolved(discussion),
    // GitLab moves a diff note's position onto each new head while its line still exists, so a
    // position left on an earlier commit is a note the current diff no longer shows.
    outdated:
      isDiffNote(opening) && position?.head_sha != null && head !== null && position.head_sha !== head,
    path: position?.new_path ?? position?.old_path ?? null,
    line: position?.new_line ?? position?.old_line ?? null,
    comments: notes.map(note => ({
      id: String(note.id),
      author: toActor(host, note.author ?? null),
      createdAt: timestamp(note.created_at),
      commit: commitOf(note),
      body: note.body,
      url: noteUrl(mr.web_url, note.id),
    })),
  };
}

export async function handleGitLabPrThreads(
  request: Extract<ForgeRequest, { op: 'pr.threads' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { ref } = request;
  const [mr, discussions] = await Promise.all([
    readMergeRequest(fetchImpl, token, ref.repo, ref.number),
    readDiscussions(fetchImpl, token, ref),
  ]);
  const threads: ForgeReviewThread[] = [];
  for (const discussion of discussions) {
    if (!isThread(discussion)) continue;
    const thread = threadOf(ref.repo.host, mr, discussion);
    if (thread) threads.push(thread);
  }
  return {
    operationId: request.operationId,
    ok: true,
    result: { op: request.op, value: { ref, threads } },
  };
}

type ThreadRequest = Extract<ForgeMutationRequest, { op: 'pr.thread.reply' | 'pr.thread.resolve' }>;

function discussionUrl(request: ThreadRequest): string {
  return `${mergeRequestUrl(request.ref)}/discussions/${encodeURIComponent(request.thread)}`;
}

/**
 * The thread's discussion, when the id names a review thread of the merge request `ref`; a
 * refusal otherwise. GitLab scopes the lookup to the merge request, so another merge
 * request's discussion answers 404.
 */
async function readThread(
  request: ThreadRequest,
  ctx: WriteContext
): Promise<{ discussion: Discussion } | { refusal: ForgeResponse }> {
  let discussion: Discussion;
  try {
    discussion = await gitlabGet(ctx.fetch, ctx.token, discussionUrl(request), discussionSchema);
  } catch (cause) {
    if (cause instanceof GitLabError && cause.detail.kind === 'not_found') {
      return {
        refusal: refused(request, {
          kind: 'not_found',
          message: `Merge request ${String(request.ref.number)} has no review thread ${request.thread}`,
          ...(cause.detail.status === undefined ? {} : { status: cause.detail.status }),
        }),
      };
    }
    throw cause;
  }
  if (discussion.id !== request.thread || !isThread(discussion)) {
    return {
      refusal: refused(request, {
        kind: 'invalid_request',
        message: `${request.thread} is not a review thread on this merge request`,
      }),
    };
  }
  return { discussion };
}

export async function replyOnThread(
  request: Extract<ForgeMutationRequest, { op: 'pr.thread.reply' }>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const quickAction = quickActionLine(request.body);
  if (quickAction !== null) {
    return refused(request, {
      kind: 'invalid_request',
      message: `Line ${String(quickAction)} of the reply starts with "/": GitLab would run it as a quick action and remove it from the reply`,
    });
  }
  const read = await readThread(request, ctx);
  if ('refusal' in read) return read.refusal;
  const mr = await readMergeRequest(ctx.fetch, ctx.token, request.ref.repo, request.ref.number);
  ctx.submit('submitted');
  const raw = await gitlabRequest(
    ctx.fetch,
    ctx.token,
    `${discussionUrl(request)}/notes`,
    { method: 'POST', body: JSON.stringify({ body: request.body }) },
    () => {
      ctx.submit('acknowledged');
    }
  );
  const written = noteSchema.safeParse(raw);
  if (!written.success) {
    return unverified(
      request,
      'Reply response was malformed',
      'a reply may exist on the thread'
    );
  }
  const leaveBehind = `comment ${String(written.data.id)} may exist on the thread`;
  let after: Discussion;
  try {
    after = await gitlabGet(ctx.fetch, ctx.token, discussionUrl(request), discussionSchema);
  } catch (cause) {
    return unreadable(request, 'Reply could not be read back', cause, leaveBehind);
  }
  const observed = after.notes.find(note => note.id === written.data.id);
  const comment = {
    ref: request.ref,
    id: String(written.data.id),
    url: noteUrl(mr.web_url, written.data.id),
    bodyDigest: recordedDigest(request.body, observed?.body ?? written.data.body),
  };
  return observed !== undefined &&
    after.id === request.thread &&
    observed.body === savedBody(request.body)
    ? applied(request, { changed: true, thread: request.thread, comment })
    : unverified(request, 'Reply read-back did not match the thread', leaveBehind, { comment });
}

export async function resolveThread(
  request: Extract<ForgeMutationRequest, { op: 'pr.thread.resolve' }>,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const read = await readThread(request, ctx);
  if ('refusal' in read) return read.refusal;
  if (isResolved(read.discussion)) {
    return applied(request, { changed: false, thread: request.thread, resolved: true });
  }
  ctx.submit('submitted');
  await gitlabRequest(
    ctx.fetch,
    ctx.token,
    discussionUrl(request),
    { method: 'PUT', body: JSON.stringify({ resolved: true }) },
    () => {
      ctx.submit('acknowledged');
    }
  );
  const leaveBehind = 'the thread may be resolved';
  let after: Discussion;
  try {
    after = await gitlabGet(ctx.fetch, ctx.token, discussionUrl(request), discussionSchema);
  } catch (cause) {
    return unreadable(request, 'Resolved thread could not be read back', cause, leaveBehind);
  }
  return after.id === request.thread && isResolved(after)
    ? applied(request, { changed: true, thread: request.thread, resolved: true })
    : unverified(request, 'Thread resolution read-back did not match', leaveBehind);
}

// ---------------------------------------------------------------------------------------------
// pr.review.submit
// ---------------------------------------------------------------------------------------------

/** What GitLab needs to anchor a note on a line of the diff. */
interface Position {
  readonly position_type: 'text';
  readonly base_sha: string;
  readonly start_sha: string;
  readonly head_sha: string;
  readonly old_path: string;
  readonly new_path: string;
  readonly new_line: number;
  /** Set for an unchanged line, which GitLab anchors by its line in both versions of the file. */
  readonly old_line?: number;
}

interface DiffAnchor {
  readonly oldPath: string;
  /** Each new-side line the diff shows, with its old-side line when the line is unchanged. */
  readonly lines: ReadonlyMap<number, number | null>;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * The new-side lines a unified diff shows, added or unchanged, which GitLab accepts a note on.
 * A hunk's header says how many rows it has, so the empty string a diff's trailing newline
 * leaves is not read as a line.
 */
function shownLines(diff: string): Map<number, number | null> {
  const lines = new Map<number, number | null>();
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const row of diff.split('\n')) {
    const header = HUNK_HEADER.exec(row);
    if (header) {
      oldLine = Number(header[1]);
      oldLeft = header[2] === undefined ? 1 : Number(header[2]);
      newLine = Number(header[3]);
      newLeft = header[4] === undefined ? 1 : Number(header[4]);
      continue;
    }
    if (row.startsWith('\\') || (oldLeft <= 0 && newLeft <= 0)) continue;
    if (row.startsWith('-')) {
      oldLine += 1;
      oldLeft -= 1;
    } else if (row.startsWith('+')) {
      lines.set(newLine, null);
      newLine += 1;
      newLeft -= 1;
    } else {
      lines.set(newLine, oldLine);
      oldLine += 1;
      newLine += 1;
      oldLeft -= 1;
      newLeft -= 1;
    }
  }
  return lines;
}

async function readAnchors(
  fetchImpl: Fetch,
  token: string,
  ref: PrRef
): Promise<Map<string, DiffAnchor>> {
  const files = await gitlabPages(fetchImpl, token, `${mergeRequestUrl(ref)}/diffs`, raw =>
    z.array(diffFileSchema).parse(raw)
  );
  return new Map(
    files.map(file => [
      file.new_path,
      { oldPath: file.old_path, lines: shownLines(file.diff ?? '') },
    ])
  );
}

function composeSummary(request: SubmitRequest, placed: readonly Placed[]): string {
  const elsewhere = request.comments.filter((_, index) => placed[index] === 'summary');
  const sections = [
    `${reviewMarker(request.key)}\n${commitMarker(request.commit)}\n${request.summary}`,
  ];
  if (elsewhere.length > 0) {
    sections.push('### Findings not on a changed line');
    for (const comment of elsewhere) {
      sections.push(`**\`${comment.path}\`, line ${String(comment.line)}**\n\n${comment.body}`);
    }
  }
  return sections.join('\n\n');
}

/** An inline comment carries the key itself: GitLab does not tie it to the summary note. */
function composeInline(request: SubmitRequest, body: string): string {
  return `${reviewMarker(request.key)}\n${body}`;
}

interface PostedReview {
  readonly summaries: GitLabNote[];
  /** The roots of the inline threads carrying this review's key at its commit. */
  readonly inline: GitLabNote[];
}

/** What the merge request holds of the review `key` at `commit`. */
function postedReview(discussions: readonly Discussion[], request: SubmitRequest): PostedReview {
  const summaries: GitLabNote[] = [];
  const inline: GitLabNote[] = [];
  for (const discussion of discussions) {
    const notes = humanNotes(discussion);
    for (const note of notes) {
      if (
        !isDiffNote(note) &&
        markerKey(note.body) === request.key &&
        markerCommit(note.body) === request.commit
      ) {
        summaries.push(note);
      }
    }
    const root = notes[0];
    if (
      root &&
      isDiffNote(root) &&
      markerKey(root.body) === request.key &&
      root.position?.head_sha === request.commit
    ) {
      inline.push(root);
    }
  }
  return { summaries, inline };
}

/**
 * Where each request comment is, read back from the review's own inline comments. Each inline
 * comment answers at most one request comment, so a finding named twice needs two.
 */
function observedPlacement(request: SubmitRequest, inline: readonly GitLabNote[]): Placed[] {
  const unmatched = [...inline];
  return request.comments.map(wanted => {
    const saved = savedBody(composeInline(request, wanted.body));
    const index = unmatched.findIndex(
      note =>
        note.position?.new_path === wanted.path &&
        note.position.new_line === wanted.line &&
        note.body === saved
    );
    if (index === -1) return 'summary';
    unmatched.splice(index, 1);
    return 'inline';
  });
}

/** Whether the posted review holds exactly this request: its summary and one inline comment per inline finding. */
function showsRequest(
  request: SubmitRequest,
  summary: GitLabNote,
  inline: readonly GitLabNote[],
  placed: readonly Placed[]
): boolean {
  return (
    summary.body === savedBody(composeSummary(request, placed)) &&
    inline.length === placed.filter(where => where === 'inline').length
  );
}

function submitResult(
  request: SubmitRequest,
  mr: GitLabMergeRequest,
  summary: GitLabNote,
  placed: readonly Placed[]
): object {
  return {
    review: {
      ref: request.ref,
      id: String(summary.id),
      url: noteUrl(mr.web_url, summary.id),
      commit: request.commit,
      key: request.key,
      bodyDigest: contentDigest(summary.body),
    },
    comments: request.comments.map((comment, index) => ({
      path: comment.path,
      line: comment.line,
      placed: placed[index],
    })),
  };
}

/** The anchor for each request comment whose line the diff shows; null for one it does not. */
function anchorsFor(
  request: SubmitRequest,
  mr: GitLabMergeRequest,
  anchors: ReadonlyMap<string, DiffAnchor>
): (Position | null)[] {
  const refs = mr.diff_refs;
  // Positions name the diff the merge request currently shows; one that is not yet at the
  // reviewed commit anchors nothing.
  if (!refs?.base_sha || !refs.start_sha || refs.head_sha !== request.commit) {
    return request.comments.map(() => null);
  }
  const { base_sha, start_sha, head_sha } = refs;
  return request.comments.map(comment => {
    const anchor = anchors.get(comment.path);
    if (!anchor?.lines.has(comment.line)) return null;
    const oldLine = anchor.lines.get(comment.line);
    return {
      position_type: 'text',
      base_sha,
      start_sha,
      head_sha,
      old_path: anchor.oldPath,
      new_path: comment.path,
      new_line: comment.line,
      ...(typeof oldLine === 'number' ? { old_line: oldLine } : {}),
    };
  });
}

function leftDrafts(count: number, request: SubmitRequest): string {
  return `${String(count)} unpublished draft note${count === 1 ? '' : 's'} of this review remain on merge request ${String(request.ref.number)} for the credential's account; nothing of the review is public`;
}

/**
 * Submit a comment-kind review as GitLab's closest equivalent: the inline comments as draft
 * notes, then one publish that makes them public together with the summary note. A review
 * without an inline comment is just the summary note, one write.
 *
 * The inline comments take several writes, so a failure part-way is partial. Submission stops
 * at the first failure and nothing is rolled back or deleted. Drafts are private to the
 * credential's account until published, so a failure before the publish leaves nothing public:
 * a refusal after an earlier acknowledged draft is `verification_failed` naming the drafts, and
 * a lost answer is `outcome_unknown`.
 */
export async function submitReview(
  request: SubmitRequest,
  ctx: WriteContext
): Promise<ForgeResponse> {
  const { ref } = request;
  for (const [what, body] of [
    ['summary', request.summary],
    ...request.comments.map(comment => ['comment', comment.body] as const),
  ] as const) {
    const quickAction = quickActionLine(body);
    if (quickAction !== null) {
      return refused(request, {
        kind: 'invalid_request',
        message: `Line ${String(quickAction)} of a review ${what} starts with "/": GitLab would run it as a quick action and remove it from the review`,
      });
    }
  }
  const mr = await readMergeRequest(ctx.fetch, ctx.token, ref.repo, ref.number);
  const head = headOf(mr);
  if (head !== request.commit) {
    return refused(
      request,
      {
        kind: 'conflict',
        message: `Merge request ${String(ref.number)}'s head is ${head ?? 'unknown'}, not the reviewed commit ${request.commit}`,
      },
      { pr: await toPrRecord(ctx.fetch, ctx.token, ref.repo, mr) }
    );
  }

  const before = postedReview(
    await readDiscussions(ctx.fetch, ctx.token, ref),
    request
  );
  if (before.summaries.length > 1) {
    return refused(request, {
      kind: 'conflict',
      message: `More than one review on this merge request carries key ${request.key} at ${request.commit}`,
    });
  }
  const previous = before.summaries[0];
  if (previous) {
    const placed = observedPlacement(request, before.inline);
    // Only a review that shows exactly this request answers it; otherwise its findings would
    // be reported as placed in a review that does not hold them.
    if (!showsRequest(request, previous, before.inline, placed)) {
      return refused(request, {
        kind: 'conflict',
        message: `Review note ${String(previous.id)} already carries key ${request.key} at ${request.commit} with other content; submit under another key`,
      });
    }
    return applied(request, {
      changed: false,
      ...submitResult(request, mr, previous, placed),
    });
  }
  if (before.inline.length > 0) {
    return refused(request, {
      kind: 'conflict',
      message: `Inline comments with key ${request.key} at ${request.commit} exist without their summary note; submit under another key`,
    });
  }

  const positions = anchorsFor(
    request,
    mr,
    request.comments.length > 0 ? await readAnchors(ctx.fetch, ctx.token, ref) : new Map()
  );
  const placed: Placed[] = positions.map(position => (position ? 'inline' : 'summary'));
  const summary = composeSummary(request, placed);
  const mergeRequest = mergeRequestUrl(ref);
  const drafts = positions.flatMap((position, index) =>
    position ? [{ body: composeInline(request, request.comments[index]?.body ?? ''), position }] : []
  );

  if (drafts.length > 0) {
    // Publishing releases every pending draft the account has on the merge request, so a
    // draft that is not this review's would be published with it.
    const pending = await gitlabGet(
      ctx.fetch,
      ctx.token,
      `${mergeRequest}/draft_notes`,
      draftNotesSchema
    );
    if (pending.length > 0) {
      return refused(request, {
        kind: 'conflict',
        message: `The credential's account has ${String(pending.length)} pending draft note${pending.length === 1 ? '' : 's'} on merge request ${String(ref.number)}, and publishing this review would publish ${pending.length === 1 ? 'it' : 'them'} too; publish or delete ${pending.length === 1 ? 'it' : 'them'} first`,
      });
    }
  }

  let acknowledged = 0;
  const acknowledge = () => {
    acknowledged += 1;
    ctx.submit('acknowledged');
  };
  let writtenSummary: GitLabNote | undefined;
  ctx.submit('submitted');
  try {
    if (drafts.length === 0) {
      const raw = await gitlabRequest(
        ctx.fetch,
        ctx.token,
        `${mergeRequest}/notes`,
        { method: 'POST', body: JSON.stringify({ body: summary }) },
        acknowledge
      );
      const note = noteSchema.safeParse(raw);
      if (!note.success) {
        return unverified(
          request,
          'Review summary response was malformed',
          'a review note may have been posted'
        );
      }
      writtenSummary = note.data;
    } else {
      for (const draft of drafts) {
        await gitlabRequest(
          ctx.fetch,
          ctx.token,
          `${mergeRequest}/draft_notes`,
          { method: 'POST', body: JSON.stringify({ note: draft.body, position: draft.position }) },
          acknowledge
        );
      }
      await gitlabRequest(
        ctx.fetch,
        ctx.token,
        `${mergeRequest}/draft_notes/bulk_publish`,
        { method: 'POST', body: JSON.stringify({ note: summary }) },
        acknowledge,
        'empty'
      );
    }
  } catch (cause) {
    // Nothing acknowledged yet: it is the one write's own failure, which the caller of this
    // module judges by how far the write got.
    if (acknowledged === 0) throw cause;
    if (cause instanceof GitLabError && cause.definitiveRefusal) {
      const error = gitlabErrorDetail(cause);
      return unverified(request, error.message, leftDrafts(acknowledged, request), {}, error);
    }
    return unknown(request, gitlabErrorDetail(cause));
  }

  const leaveBehind = `the review's notes may be public on merge request ${String(ref.number)}`;
  let after: PostedReview;
  try {
    after = postedReview(await readDiscussions(ctx.fetch, ctx.token, ref), request);
  } catch (cause) {
    return unreadable(request, 'Review could not be read back', cause, leaveBehind);
  }
  const posted = after.summaries[0];
  if (
    after.summaries.length !== 1 ||
    !posted ||
    (writtenSummary !== undefined && posted.id !== writtenSummary.id)
  ) {
    return unverified(request, 'Review read-back did not find its summary note', leaveBehind);
  }
  if (
    observedPlacement(request, after.inline).some((where, index) => where !== placed[index]) ||
    !showsRequest(request, posted, after.inline, placed)
  ) {
    return unverified(
      request,
      'Review read-back did not match',
      `review note ${String(posted.id)} exists on merge request ${String(ref.number)}`
    );
  }
  return applied(request, {
    changed: true,
    ...submitResult(request, mr, posted, placed),
  });
}
