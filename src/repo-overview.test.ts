import { describe, expect, test } from 'bun:test';
import { forgeResponseSchema } from '@archon/forge/operations';
import { handleGitLabRepoOverview } from './repo-overview';
import { fakeGitLab, repo, type Route } from './test-support';

const P = '/projects/group/app';
const since = '2026-11-01T00:00:00.000Z';
const author = { id: 9, username: 'ada', name: 'Ada' };
const mr = {
  id: 1,
  iid: 4,
  project_id: 5,
  title: 'Add feature',
  description: '',
  state: 'opened',
  draft: true,
  source_branch: 'feat',
  target_branch: 'main',
  source_project_id: 5,
  target_project_id: 5,
  sha: 'abc',
  web_url: 'https://gitlab.com/group/app/-/merge_requests/4',
  author,
  labels: ['ui'],
  created_at: '2026-11-02T10:00:00.000Z',
  updated_at: '2026-11-03T10:00:00.000Z',
};
const issue = {
  id: 2,
  iid: 7,
  project_id: 5,
  title: 'Bug',
  description: null,
  state: 'opened',
  web_url: 'https://gitlab.com/group/app/-/issues/7',
  author,
  labels: [],
  created_at: '2026-11-02T10:00:00.000Z',
  updated_at: '2026-11-04T10:00:00Z',
};

function routes(overrides: Route[] = []): Route[] {
  return [
    ...overrides,
    [
      `GET ${P}`,
      {
        body: {
          path_with_namespace: 'group/app',
          description: 'An app',
          web_url: 'https://gitlab.com/group/app',
          star_count: 3,
          forks_count: 1,
          default_branch: 'main',
        },
      },
    ],
    ['GET /user', { body: { id: 9, username: 'ada' } }],
    [`GET ${P}/labels/bug`, { body: { name: 'bug' } }],
    [
      `GET ${P}/releases`,
      { body: [{ tag_name: 'v1.0.0', _links: { self: 'https://gitlab.com/group/app/-/releases/v1.0.0' } }] },
    ],
    [
      `GET ${P}/merge_requests`,
      call => (call.query.get('per_page') === '1' ? { body: [], headers: { 'x-total': '2' } } : { body: [mr] }),
    ],
    [
      `GET ${P}/issues`,
      call => (call.query.get('per_page') === '1' ? { body: [], headers: { 'x-total': '5' } } : { body: [issue] }),
    ],
  ];
}

function overviewRequest() {
  return { operationId: 'op-1', op: 'repo.overview' as const, repo, since, limit: 3 };
}

describe('repo.overview', () => {
  test('reports facts, counts with web links, and newest open items', async () => {
    const gitlab = fakeGitLab(routes());
    const response = forgeResponseSchema.parse(
      await handleGitLabRepoOverview(overviewRequest(), gitlab.fetch, 't')
    );
    expect(response.ok).toBe(true);
    if (!response.ok || response.result.op !== 'repo.overview') throw new Error('unexpected');
    const value = response.result.value;
    expect(value).toMatchObject({
      name: 'group/app',
      stars: 3,
      forks: 1,
      default_branch: 'main',
      latest_release: { name: 'v1.0.0' },
      actor: { login: 'ada' },
    });
    expect(Object.keys(value.stats).sort()).toEqual([
      'issues_assigned_to_actor',
      'issues_bugs',
      'issues_open',
      'issues_unlabeled',
      'prs_draft',
      'prs_merged_since',
      'prs_open',
      'prs_review_requested_from_actor',
    ]);
    expect(value.stats.issues_unlabeled?.url).toBe(
      'https://gitlab.com/group/app/-/issues?state=opened&label_name%5B%5D=None'
    );
    expect(value.pull_requests?.[0]).toMatchObject({ kind: 'pr', is_draft: true, labels: ['ui'] });
    expect(value.issues?.[0]?.updatedAt).toBe('2026-11-04T10:00:00.000Z');
    const unlabeled = gitlab.calls.find(call => call.query.get('labels') === 'None');
    expect(unlabeled?.path).toBe(`${P}/issues`);
    const merged = gitlab.calls.find(call => call.query.get('state') === 'merged');
    expect(merged?.query.get('merged_after')).toBe(since);
  });

  test('without a bug label, a user account or releases, those facts are left out', async () => {
    const gitlab = fakeGitLab(
      routes([
        [`GET ${P}/labels/bug`, { status: 404, body: { message: '404 Label Not Found' } }],
        ['GET /user', { status: 403, body: { message: '403 Forbidden' } }],
        [`GET ${P}/releases`, { status: 403, body: { message: '403 Forbidden' } }],
      ])
    );
    const response = await handleGitLabRepoOverview(overviewRequest(), gitlab.fetch, 't');
    if (!response.ok || response.result.op !== 'repo.overview') throw new Error('unexpected');
    const value = response.result.value;
    expect(value.actor).toBeUndefined();
    expect('latest_release' in value).toBe(false);
    expect(value.stats.issues_bugs).toBeUndefined();
    expect(value.stats.issues_assigned_to_actor).toBeUndefined();
    expect(value.stats.issues_open?.count).toBe(5);
  });

  test('a project with no releases reports null', async () => {
    const gitlab = fakeGitLab(routes([[`GET ${P}/releases`, { body: [] }]]));
    const response = await handleGitLabRepoOverview(overviewRequest(), gitlab.fetch, 't');
    if (!response.ok || response.result.op !== 'repo.overview') throw new Error('unexpected');
    expect(response.result.value.latest_release).toBeNull();
  });

  test('a missing project fails the read', async () => {
    const gitlab = fakeGitLab(routes([[`GET ${P}`, { status: 404, body: { message: '404 Project Not Found' } }]]));
    await expect(handleGitLabRepoOverview(overviewRequest(), gitlab.fetch, 't')).rejects.toThrow('404');
  });
});
