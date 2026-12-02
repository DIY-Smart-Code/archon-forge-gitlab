/** `workitem.search`: issues and merge requests in one project that match free text. */

import { z } from 'zod';
import {
  WORKITEM_SEARCH_DEFAULT_LIMIT,
  type ForgeRequest,
  type ForgeResponse,
  type ForgeSubjectRecord,
} from '@archon/forge/operations';
import { GitLabError, gitlabResponseError, gitlabSend, projectUrl, type Fetch } from './api';
import {
  gitlabIssueSchema,
  gitlabMergeRequestSchema,
  issueRecord,
  mergeRequestSubject,
  timestamp,
} from './records';

type SearchRequest = Extract<ForgeRequest, { op: 'workitem.search' }>;
type State = NonNullable<SearchRequest['state']>;

/** GitLab's own state names for each kind. A merged merge request is closed to the contract. */
const ISSUE_STATE: Record<State, string[]> = { open: ['opened'], closed: ['closed'], any: ['all'] };
const MERGE_REQUEST_STATE: Record<State, string[]> = {
  open: ['opened'],
  closed: ['closed', 'merged'],
  any: ['all'],
};

interface SearchItem extends ForgeSubjectRecord {
  readonly title: string;
  readonly updatedAt: string;
}

/**
 * One page of at most `limit` matches, most recently updated first, and whether GitLab says
 * more matched. `x-next-page` is empty on the last page; a proxy that strips it leaves only a
 * full page as evidence of more.
 */
async function searchPage<T>(
  fetchImpl: Fetch,
  token: string,
  url: string,
  limit: number,
  readRows: (raw: unknown) => T[]
): Promise<{ rows: T[]; more: boolean }> {
  const response = await gitlabSend(fetchImpl, token, `${url}&per_page=${String(limit)}&page=1`);
  if (!response.ok) throw await gitlabResponseError(response);
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (cause) {
    throw new GitLabError(
      { kind: 'forge_error', message: 'GitLab API returned invalid JSON' },
      false,
      { cause }
    );
  }
  const rows = readRows(raw);
  const next = response.headers.get('x-next-page');
  return { rows, more: next === null ? rows.length >= limit : next !== '' };
}

/**
 * The text is handed to GitLab's search of titles and descriptions as written, so its matching
 * is GitLab's own. Issues and merge requests are separate collections, and a merge request's
 * closed state is two GitLab states, so a search asks once for each: each answer holds that
 * collection's most recently updated matches, so the newest `limit` of them together are the
 * newest overall.
 */
export async function handleGitLabWorkItemSearch(
  request: SearchRequest,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { repo } = request;
  const limit = request.limit ?? WORKITEM_SEARCH_DEFAULT_LIMIT;
  const state = request.state ?? 'open';
  const text = encodeURIComponent(request.text);
  const url = (collection: string, gitlabState: string) =>
    projectUrl(
      repo,
      `/${collection}?search=${text}&in=title,description&state=${gitlabState}&scope=all&order_by=updated_at&sort=desc`
    );

  const issues =
    request.kind === 'pr'
      ? []
      : ISSUE_STATE[state].map(async gitlabState => {
          const page = await searchPage(fetchImpl, token, url('issues', gitlabState), limit, raw =>
            z.array(gitlabIssueSchema).parse(raw)
          );
          return {
            more: page.more,
            items: page.rows.map(
              (issue): SearchItem => ({
                ...issueRecord(repo, issue),
                title: issue.title,
                updatedAt: timestamp(issue.updated_at),
              })
            ),
          };
        });
  const mergeRequests =
    request.kind === 'issue'
      ? []
      : MERGE_REQUEST_STATE[state].map(async gitlabState => {
          const page = await searchPage(
            fetchImpl,
            token,
            url('merge_requests', gitlabState),
            limit,
            raw => z.array(gitlabMergeRequestSchema).parse(raw)
          );
          return {
            more: page.more,
            items: page.rows.map(
              (mr): SearchItem => ({
                ...mergeRequestSubject(repo, mr),
                title: mr.title,
                updatedAt: timestamp(mr.updated_at),
              })
            ),
          };
        });

  const pages = await Promise.all([...issues, ...mergeRequests]);
  const found = pages
    .flatMap(page => page.items)
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: request.op,
      value: {
        repo,
        text: request.text,
        items: found.slice(0, limit),
        truncated: found.length > limit || pages.some(page => page.more),
      },
    },
  };
}
