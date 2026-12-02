/** GitLab reads of a merge request's changed files and of one file's text at a commit. */

import { z } from 'zod';
import type { ForgeRequest, ForgeResponse } from '@archon/forge/operations';
import type { PrRef } from '@archon/forge';
import {
  GitLabError,
  gitlabGet,
  gitlabPages,
  gitlabResponseError,
  gitlabSend,
  projectUrl,
  type Fetch,
} from './api';

/**
 * The most bytes of one file `repo.file` returns. The host refuses a plugin answer over 16 MiB,
 * and JSON escaping can multiply a text file's size by up to six, so a file past this bound might
 * not fit in an answer at all; a conformance test holds the two together.
 */
export const REPO_FILE_MAX_BYTES = 2 * 1024 * 1024;

const mergeRequestSchema = z.looseObject({
  sha: z.string().nullable(),
  diff_refs: z.looseObject({ head_sha: z.string().nullable() }).nullable().optional(),
  /** A string, not a number: `"1000+"` once capped, null or empty until GitLab has counted. */
  changes_count: z.string().nullable().optional(),
});
type MergeRequest = z.infer<typeof mergeRequestSchema>;

const diffSchema = z.looseObject({
  old_path: z.string().min(1),
  new_path: z.string().min(1),
  /** The hunks without file headers; empty for a binary, collapsed or too-large file. */
  diff: z.string(),
  new_file: z.boolean(),
  renamed_file: z.boolean(),
  deleted_file: z.boolean(),
});
type Diff = z.infer<typeof diffSchema>;

type PrFile = Extract<
  Extract<ForgeResponse, { ok: true }>['result'],
  { op: 'pr.files' }
>['value']['files'][number];

function headOf(mr: MergeRequest, number: number): string {
  const head = mr.sha ?? mr.diff_refs?.head_sha;
  if (!head) {
    throw new GitLabError({
      kind: 'forge_error',
      message: `Merge request ${String(number)} has no head commit`,
    });
  }
  return head;
}

/**
 * How many files GitLab says the merge request changes. A merge request GitLab cannot show whole
 * (past its diff limits it lists only part of the files) or has not counted yet is refused:
 * a partial list could hide a changed test.
 */
function changedFiles(mr: MergeRequest, number: number): number {
  const count = mr.changes_count ?? '';
  if (/^\d+$/.test(count)) return Number(count);
  if (count === '') {
    throw new GitLabError({
      kind: 'unavailable',
      message: `GitLab has not counted the files merge request ${String(number)} changes yet`,
    });
  }
  throw new GitLabError({
    kind: 'forge_error',
    message: `GitLab reports ${count} files changed by merge request ${String(number)} and lists only part of them`,
  });
}

function toPrFile(row: Diff): PrFile {
  return {
    path: row.new_path,
    previous_path: row.renamed_file ? row.old_path : null,
    status: row.new_file
      ? 'added'
      : row.deleted_file
        ? 'removed'
        : row.renamed_file
          ? 'renamed'
          : 'modified',
    // GitLab gives no hunk for a binary file, one it collapsed, or a change of path or mode alone.
    patch: row.diff === '' ? null : row.diff,
  };
}

/**
 * Every file a merge request changes, with the head the list belongs to. A list GitLab did not
 * return whole, or one read while the head moved, throws rather than answers.
 */
export async function readMergeRequestFiles(
  fetchImpl: Fetch,
  token: string,
  ref: PrRef
): Promise<{ head: string; files: PrFile[] }> {
  const base = projectUrl(ref.repo, `/merge_requests/${String(ref.number)}`);
  const before = await gitlabGet(fetchImpl, token, base, mergeRequestSchema);
  const head = headOf(before, ref.number);
  const expected = changedFiles(before, ref.number);
  const rows = await gitlabPages(fetchImpl, token, `${base}/diffs`, value =>
    z.array(diffSchema).parse(value)
  );
  if (rows.length !== expected) {
    throw new GitLabError({
      kind: 'forge_error',
      message: `GitLab listed ${String(rows.length)} of the ${String(expected)} files merge request ${String(ref.number)} changes`,
    });
  }
  // The diffs endpoint lists the head as it is when each page is read, not a revision, so the
  // list belongs to `head` only if the head did not move.
  const after = await gitlabGet(fetchImpl, token, base, mergeRequestSchema);
  const afterHead = headOf(after, ref.number);
  if (afterHead !== head) {
    throw new GitLabError({
      kind: 'forge_error',
      message: `Merge request ${String(ref.number)}'s head moved from ${head} to ${afterHead} while its files were read`,
    });
  }
  return { head, files: rows.map(toPrFile) };
}

export async function handleGitLabPrFiles(
  request: Extract<ForgeRequest, { op: 'pr.files' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { head, files } = await readMergeRequestFiles(fetchImpl, token, request.ref);
  return {
    operationId: request.operationId,
    ok: true,
    result: { op: request.op, value: { ref: request.ref, head_revision: head, files } },
  };
}

/** A body's bytes, refused as soon as they pass `cap` rather than read to the end. */
async function readCapped(response: Response, cap: number, at: string): Promise<Buffer> {
  const tooLarge = (): GitLabError =>
    new GitLabError({
      kind: 'forge_error',
      message: `${at} is larger than the ${String(cap)} bytes repo.file returns`,
    });
  const declared = Number(response.headers.get('x-gitlab-size'));
  if (Number.isFinite(declared) && declared > cap) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  try {
    for (let read = await reader?.read(); read && !read.done; read = await reader?.read()) {
      total += read.value.length;
      if (total > cap) {
        await reader?.cancel();
        throw tooLarge();
      }
      chunks.push(read.value);
    }
  } catch (cause) {
    if (cause instanceof GitLabError) throw cause;
    throw new GitLabError(
      { kind: 'unavailable', message: 'GitLab file download was cut off' },
      false,
      { cause }
    );
  }
  return Buffer.concat(chunks);
}

export async function handleGitLabRepoFile(
  request: Extract<ForgeRequest, { op: 'repo.file' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const at = `${request.path} at ${request.revision}`;
  // The raw endpoint answers the file's bytes. A path that is no file at that commit, such as a
  // directory, is a 404 there, which is the contract's `not_found`.
  const response = await gitlabSend(
    fetchImpl,
    token,
    projectUrl(
      request.repo,
      `/repository/files/${encodeURIComponent(request.path)}/raw?ref=${encodeURIComponent(request.revision)}`
    ),
    { headers: { accept: '*/*' } }
  );
  if (!response.ok) throw await gitlabResponseError(response);
  const bytes = await readCapped(response, REPO_FILE_MAX_BYTES, at);
  let text: string;
  try {
    // A byte order mark is part of the file, so it is kept.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new GitLabError({ kind: 'forge_error', message: `${at} is not UTF-8 text` });
  }
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: request.op,
      value: { repo: request.repo, path: request.path, revision: request.revision, text },
    },
  };
}
