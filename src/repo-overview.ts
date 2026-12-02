/**
 * `repo.overview`: one project's facts, counts and most recently updated open items.
 *
 * Counts come from GitLab's `x-total` header on a one-row list read, so no collection is
 * paged through. A stat GitLab cannot answer exactly is omitted, never reported as zero:
 * GitLab did not count the collection (it skips `x-total` for very large ones), the project
 * has no `bug` label, or there is no account to count "assigned to me" for.
 * `issues_closed_since` is always omitted: GitLab's issues API has no closed-after filter.
 */

import { z } from 'zod';
import {
  REPO_OVERVIEW_DEFAULT_LIMIT,
  type ForgeRequest,
  type ForgeResponse,
  type RepoOverview,
} from '@archon/forge/operations';
import { GitLabError, gitlabCount, gitlabGet, location, type Fetch } from './api';
import {
  gitlabIssueSchema,
  gitlabMergeRequestSchema,
  gitlabUserSchema,
  isDraft,
  timestamp,
  toActor,
} from './records';

type OverviewRequest = Extract<ForgeRequest, { op: 'repo.overview' }>;
type Stat = keyof RepoOverview['stats'];

/** The label a project marks its bugs with; a project without it reports no bug count. */
const BUG_LABEL = 'bug';

const projectSchema = z.looseObject({
  path_with_namespace: z.string().min(1),
  description: z.string().nullable(),
  web_url: z.url(),
  star_count: z.number().int().nonnegative(),
  forks_count: z.number().int().nonnegative(),
  default_branch: z.string().min(1).nullable().optional(),
});
const releaseSchema = z.looseObject({
  tag_name: z.string().min(1),
  name: z.string().nullable().optional(),
  _links: z.looseObject({ self: z.url() }).optional(),
});

interface StatList {
  /** `issues` or `merge_requests`, for both the API and the web page. */
  readonly kind: 'issues' | 'merge_requests';
  /** Filters, spelled the same for the API list and the web page. */
  readonly filters: Record<string, string>;
}

function statLists(since: string, login: string | undefined): Partial<Record<Stat, StatList>> {
  const lists: Partial<Record<Stat, StatList>> = {
    issues_open: { kind: 'issues', filters: { state: 'opened' } },
    issues_unlabeled: { kind: 'issues', filters: { state: 'opened', label_name: 'None' } },
    issues_bugs: { kind: 'issues', filters: { state: 'opened', label_name: BUG_LABEL } },
    prs_open: { kind: 'merge_requests', filters: { state: 'opened' } },
    prs_draft: { kind: 'merge_requests', filters: { state: 'opened', draft: 'yes' } },
    prs_merged_since: { kind: 'merge_requests', filters: { state: 'merged', merged_after: since } },
  };
  if (login !== undefined) {
    lists.issues_assigned_to_actor = {
      kind: 'issues',
      filters: { state: 'opened', assignee_username: login },
    };
    lists.prs_review_requested_from_actor = {
      kind: 'merge_requests',
      filters: { state: 'opened', reviewer_username: login },
    };
  }
  return lists;
}

/** The API names the label filter `labels`; the web page names it `label_name[]`. */
function apiQuery(filters: Record<string, string>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    params.set(key === 'label_name' ? 'labels' : key, value);
  }
  return params.toString();
}

function webQuery(filters: Record<string, string>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    params.set(key === 'label_name' ? 'label_name[]' : key, value);
  }
  return params.toString();
}

/**
 * The account the token acts as. A 401 or 403 on `/user` means the token has no user to ask
 * about (GitLab refuses it for some token kinds); the overview then leaves out the actor's own
 * facts. Any other failure fails the read.
 */
async function readActor(fetchImpl: Fetch, token: string, api: string): Promise<string | undefined> {
  try {
    return (await gitlabGet(fetchImpl, token, `${api}/user`, gitlabUserSchema)).username;
  } catch (cause) {
    if (cause instanceof GitLabError && cause.detail.kind === 'authorization') return undefined;
    throw cause;
  }
}

/** Whether the project has the bug label; GitLab answers 404 when it does not. */
async function hasBugLabel(fetchImpl: Fetch, token: string, projectApi: string): Promise<boolean> {
  try {
    await gitlabGet(
      fetchImpl,
      token,
      `${projectApi}/labels/${encodeURIComponent(BUG_LABEL)}`,
      z.looseObject({ name: z.string() })
    );
    return true;
  } catch (cause) {
    if (cause instanceof GitLabError && cause.detail.kind === 'not_found') return false;
    throw cause;
  }
}

/**
 * The newest release, or null when the project has none. A project with releases turned off
 * or hidden from this token answers 403/404; that is a fact this plugin does not have, so the
 * field is left out (undefined) rather than reported as "no release".
 */
async function readLatestRelease(
  fetchImpl: Fetch,
  token: string,
  projectApi: string,
  webProject: string
): Promise<RepoOverview['latest_release'] | undefined> {
  try {
    const [release] = await gitlabGet(
      fetchImpl,
      token,
      `${projectApi}/releases?order_by=released_at&sort=desc&per_page=1`,
      z.array(releaseSchema)
    );
    if (!release) return null;
    return {
      name: release.tag_name,
      url: release._links?.self ?? `${webProject}/-/releases/${encodeURIComponent(release.tag_name)}`,
    };
  } catch (cause) {
    if (
      cause instanceof GitLabError &&
      (cause.detail.kind === 'authorization' || cause.detail.kind === 'not_found')
    ) {
      return undefined;
    }
    throw cause;
  }
}

export async function handleGitLabRepoOverview(
  request: OverviewRequest,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const where = location(request.repo);
  const projectApi = `${where.api}/projects/${where.id}`;
  const limit = request.limit ?? REPO_OVERVIEW_DEFAULT_LIMIT;
  const newest = `state=opened&order_by=updated_at&sort=desc&per_page=${String(limit)}`;

  const [project, login, bugLabel, latestRelease, mergeRequests, issues] = await Promise.all([
    gitlabGet(fetchImpl, token, projectApi, projectSchema),
    readActor(fetchImpl, token, where.api),
    hasBugLabel(fetchImpl, token, projectApi),
    readLatestRelease(fetchImpl, token, projectApi, where.webProject),
    gitlabGet(fetchImpl, token, `${projectApi}/merge_requests?${newest}`, z.array(gitlabMergeRequestSchema)),
    gitlabGet(fetchImpl, token, `${projectApi}/issues?${newest}`, z.array(gitlabIssueSchema)),
  ]);

  const lists = statLists(request.since, login);
  if (!bugLabel) delete lists.issues_bugs;
  const counted = await Promise.all(
    (Object.entries(lists) as [Stat, StatList][]).map(async ([stat, list]) => {
      const count = await gitlabCount(fetchImpl, token, `${projectApi}/${list.kind}?${apiQuery(list.filters)}`);
      return [stat, list, count] as const;
    })
  );
  const stats: RepoOverview['stats'] = {};
  for (const [stat, list, count] of counted) {
    if (count === null) continue;
    stats[stat] = { count, url: `${project.web_url}/-/${list.kind}?${webQuery(list.filters)}` };
  }

  const value: RepoOverview = {
    repo: request.repo,
    since: request.since,
    url: project.web_url,
    name: project.path_with_namespace,
    description: project.description,
    stars: project.star_count,
    forks: project.forks_count,
    ...(project.default_branch ? { default_branch: project.default_branch } : {}),
    ...(latestRelease === undefined ? {} : { latest_release: latestRelease }),
    ...(login === undefined ? {} : { actor: { login } }),
    stats,
    pull_requests: mergeRequests.map(mr => ({
      ref: { repo: request.repo, number: mr.iid },
      kind: 'pr' as const,
      url: mr.web_url,
      state: 'open' as const,
      title: mr.title,
      updatedAt: timestamp(mr.updated_at),
      author: toActor(request.repo.host, mr.author),
      labels: mr.labels ?? [],
      is_draft: isDraft(mr),
    })),
    issues: issues.map(issue => ({
      ref: { repo: request.repo, number: issue.iid },
      kind: 'issue' as const,
      url: issue.web_url,
      state: 'open' as const,
      title: issue.title,
      updatedAt: timestamp(issue.updated_at),
      author: toActor(request.repo.host, issue.author),
      labels: issue.labels ?? [],
    })),
  };
  return { operationId: request.operationId, ok: true, result: { op: request.op, value } };
}
