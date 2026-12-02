/**
 * GitLab's merge request, issue and user shapes, and their translation into the forge
 * contract's records. Every operation that reports a pull request, a work item or an author
 * goes through here, so the mapping has one owner.
 *
 * Terms: a GitLab merge request is the contract's pull request, numbered by its project-scoped
 * `iid`. A GitLab issue is the contract's issue, also by `iid`. Issues and merge requests number
 * independently in GitLab, so a number alone never says which one it is; the request's subject
 * kind or operation does.
 */

import { z } from 'zod';
import type { ForgePrRecord, ForgeSubjectRecord, RepoRef, SourceActor } from '@archon/forge';
import { gitlabGet, location, type Fetch } from './api';

/** The fields of a GitLab user object every endpoint returns: `author`, `assignees`, `/user`. */
export const gitlabUserSchema = z.looseObject({
  id: z.number().int(),
  username: z.string().min(1),
  name: z.string().optional(),
  /** Only some endpoints (`/user`, `/users/:id`) report it. */
  bot: z.boolean().optional(),
});
export type GitLabUser = z.infer<typeof gitlabUserSchema>;

export const gitlabMergeRequestSchema = z.looseObject({
  id: z.number().int(),
  iid: z.number().int().positive(),
  project_id: z.number().int(),
  title: z.string(),
  description: z.string().nullable(),
  /** `locked` is a transient state while GitLab merges; it is still open. */
  state: z.enum(['opened', 'closed', 'merged', 'locked']),
  draft: z.boolean().optional(),
  work_in_progress: z.boolean().optional(),
  source_branch: z.string().min(1),
  target_branch: z.string().min(1),
  source_project_id: z.number().int(),
  target_project_id: z.number().int(),
  sha: z.string().nullable(),
  merge_commit_sha: z.string().nullable().optional(),
  squash_commit_sha: z.string().nullable().optional(),
  diff_refs: z
    .looseObject({
      base_sha: z.string().nullable(),
      head_sha: z.string().nullable(),
      start_sha: z.string().nullable(),
    })
    .nullable()
    .optional(),
  allow_collaboration: z.boolean().nullable().optional(),
  web_url: z.url(),
  author: gitlabUserSchema.nullable(),
  labels: z.array(z.string()).optional(),
  created_at: z.string(),
  updated_at: z.string(),
  merged_at: z.string().nullable().optional(),
  closed_at: z.string().nullable().optional(),
});
export type GitLabMergeRequest = z.infer<typeof gitlabMergeRequestSchema>;

export const gitlabIssueSchema = z.looseObject({
  id: z.number().int(),
  iid: z.number().int().positive(),
  project_id: z.number().int(),
  title: z.string(),
  description: z.string().nullable(),
  state: z.enum(['opened', 'closed']),
  web_url: z.url(),
  author: gitlabUserSchema.nullable(),
  assignees: z.array(gitlabUserSchema).optional(),
  labels: z.array(z.string()).optional(),
  created_at: z.string(),
  updated_at: z.string(),
  closed_at: z.string().nullable().optional(),
});
export type GitLabIssue = z.infer<typeof gitlabIssueSchema>;

const gitlabProjectPathSchema = z.looseObject({ path_with_namespace: z.string().min(1) });

/**
 * A GitLab user as the contract's actor. GitLab's numeric id is the stable identity; the
 * username can be renamed. `type` is reported only when the endpoint says whether the account
 * is a bot, and is null otherwise rather than guessed from the username.
 */
export function toActor(host: string, user: GitLabUser | null): SourceActor | null {
  if (!user) return null;
  return {
    host,
    id: String(user.id),
    login: user.username,
    type: user.bot === undefined ? null : user.bot ? 'bot' : 'user',
  };
}

export function prState(mr: GitLabMergeRequest): ForgePrRecord['state'] {
  if (mr.state === 'merged') return 'merged';
  if (mr.state === 'closed') return 'closed';
  return 'open';
}

export function isDraft(mr: GitLabMergeRequest): boolean {
  return mr.draft ?? mr.work_in_progress ?? false;
}

/**
 * The commit a merged merge request landed as. A merge commit when GitLab made one, otherwise
 * the squash commit, otherwise (a fast-forward merge without squashing) the head itself.
 */
export function mergeCommit(mr: GitLabMergeRequest): string | null {
  if (mr.state !== 'merged') return null;
  return mr.merge_commit_sha ?? mr.squash_commit_sha ?? mr.sha ?? null;
}

/**
 * The repository a merge request's head branch lives in. The same project for a branch MR;
 * for a fork MR, the source project, read once by id. Null when the fork is gone or unreadable,
 * which the contract allows (`head_repo` is nullable) and which must not fail the whole read.
 */
export async function headRepo(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  mr: GitLabMergeRequest
): Promise<RepoRef | null> {
  if (mr.source_project_id === mr.target_project_id) return { host: repo.host, path: repo.path };
  try {
    const project = await gitlabGet(
      fetchImpl,
      token,
      `${location(repo).api}/projects/${String(mr.source_project_id)}`,
      gitlabProjectPathSchema
    );
    return { host: repo.host, path: project.path_with_namespace };
  } catch {
    // A deleted or private fork: the head repository is unknown, which the record states as null.
    return null;
  }
}

/** A GitLab merge request as the contract's pull-request record. */
export async function toPrRecord(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  mr: GitLabMergeRequest
): Promise<ForgePrRecord> {
  return {
    schemaVersion: 1,
    repo: { host: repo.host, path: repo.path },
    number: mr.iid,
    url: mr.web_url,
    head: mr.source_branch,
    base: mr.target_branch,
    is_draft: isDraft(mr),
    state: prState(mr),
    head_repo: await headRepo(fetchImpl, token, repo, mr),
    head_revision: mr.sha ?? mr.diff_refs?.head_sha ?? null,
    // The target branch tip the current diff was computed against, like GitHub's `base.sha`.
    base_revision: mr.diff_refs?.start_sha ?? null,
    maintainer_can_modify: mr.allow_collaboration ?? null,
  };
}

/** A GitLab issue as the contract's subject record. */
export function issueRecord(repo: RepoRef, issue: GitLabIssue): ForgeSubjectRecord {
  return {
    ref: { repo: { host: repo.host, path: repo.path }, number: issue.iid },
    kind: 'issue',
    url: issue.web_url,
    state: issue.state === 'opened' ? 'open' : 'closed',
  };
}

/**
 * A GitLab merge request as the contract's subject record. A merged merge request is `closed`
 * here: a subject record has only open and closed.
 */
export function mergeRequestSubject(repo: RepoRef, mr: GitLabMergeRequest): ForgeSubjectRecord {
  return {
    ref: { repo: { host: repo.host, path: repo.path }, number: mr.iid },
    kind: 'pr',
    url: mr.web_url,
    state: prState(mr) === 'open' ? 'open' : 'closed',
  };
}

/** GitLab returns ISO-8601 timestamps with milliseconds and `Z`; normalized so the contract's datetime check accepts them. */
export function timestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`GitLab returned an invalid timestamp: ${value}`);
  return date.toISOString();
}

/** Read one merge request by its project-scoped number. */
export async function readMergeRequest(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  iid: number
): Promise<GitLabMergeRequest> {
  const where = location(repo);
  return gitlabGet(
    fetchImpl,
    token,
    `${where.api}/projects/${where.id}/merge_requests/${String(iid)}`,
    gitlabMergeRequestSchema
  );
}

/** Read one issue by its project-scoped number. */
export async function readIssue(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  iid: number
): Promise<GitLabIssue> {
  const where = location(repo);
  return gitlabGet(
    fetchImpl,
    token,
    `${where.api}/projects/${where.id}/issues/${String(iid)}`,
    gitlabIssueSchema
  );
}
