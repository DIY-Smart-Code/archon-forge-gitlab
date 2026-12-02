import { describe, expect, test } from 'bun:test';
import { forgeRequestSchema, forgeResponseSchema, type ForgeResponse } from '@archon/forge/operations';
import { handleGitLabOperation } from './operations';
import { fakeGitLab, noSleep, repo, type Route } from './test-support';

const P = '/projects/group/app';
type Json = Record<string, unknown>;

const author = { id: 9, username: 'ada', name: 'Ada' };

function issueJson(iid: number, updatedAt: string, over: Json = {}): Json {
  return {
    id: 1000 + iid,
    iid,
    project_id: 5,
    title: `Issue ${String(iid)}`,
    description: null,
    state: 'opened',
    web_url: `https://gitlab.com/group/app/-/issues/${String(iid)}`,
    author,
    labels: [],
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: updatedAt,
    ...over,
  };
}

function mrJson(iid: number, updatedAt: string, over: Json = {}): Json {
  return {
    id: 2000 + iid,
    iid,
    project_id: 5,
    title: `Merge request ${String(iid)}`,
    description: '',
    state: 'opened',
    source_branch: 'feat',
    target_branch: 'main',
    source_project_id: 5,
    target_project_id: 5,
    sha: 'abc',
    web_url: `https://gitlab.com/group/app/-/merge_requests/${String(iid)}`,
    author,
    labels: [],
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: updatedAt,
    ...over,
  };
}

async function search(routes: Route[], fields: Json = {}): Promise<{
  response: ForgeResponse;
  fake: ReturnType<typeof fakeGitLab>;
}> {
  const fake = fakeGitLab(routes);
  const response = await handleGitLabOperation(
    forgeRequestSchema.parse({
      operationId: 'op-search',
      op: 'workitem.search',
      repo,
      text: 'retry backoff',
      ...fields,
    }),
    { token: 'secret', fetch: fake.fetch, sleep: noSleep }
  );
  return { response, fake };
}

function items(response: ForgeResponse) {
  const parsed = forgeResponseSchema.parse(response);
  if (!parsed.ok || parsed.result.op !== 'workitem.search') throw new Error(JSON.stringify(response));
  return parsed.result.value;
}

describe('workitem.search', () => {
  test('searches both kinds and answers the most recently updated first', async () => {
    const { response, fake } = await search([
      [`GET ${P}/issues`, { body: [issueJson(7, '2026-11-04T10:00:00Z'), issueJson(3, '2026-11-01T10:00:00Z')] }],
      [`GET ${P}/merge_requests`, { body: [mrJson(4, '2026-11-05T10:00:00.000Z')] }],
    ]);
    const value = items(response);
    expect(value.text).toBe('retry backoff');
    expect(value.truncated).toBe(false);
    expect(value.items.map(item => [item.kind, item.ref.number])).toEqual([
      ['pr', 4],
      ['issue', 7],
      ['issue', 3],
    ]);
    expect(value.items[0]).toEqual({
      ref: { repo, number: 4 },
      kind: 'pr',
      url: 'https://gitlab.com/group/app/-/merge_requests/4',
      state: 'open',
      title: 'Merge request 4',
      updatedAt: '2026-11-05T10:00:00.000Z',
    });
    for (const call of fake.calls) {
      expect(call.query.get('search')).toBe('retry backoff');
      expect(call.query.get('in')).toBe('title,description');
      expect(call.query.get('state')).toBe('opened');
      expect(call.query.get('order_by')).toBe('updated_at');
      expect(call.query.get('sort')).toBe('desc');
      expect(call.query.get('per_page')).toBe('30');
      expect(call.query.get('page')).toBe('1');
    }
  });

  test('a kind searches one collection only', async () => {
    const issues = await search(
      [[`GET ${P}/issues`, { body: [issueJson(7, '2026-11-04T10:00:00Z')] }]],
      { kind: 'issue' }
    );
    expect(items(issues.response).items.map(item => item.kind)).toEqual(['issue']);
    expect(issues.fake.calls.map(call => call.path)).toEqual([`${P}/issues`]);
    const prs = await search(
      [[`GET ${P}/merge_requests`, { body: [mrJson(4, '2026-11-05T10:00:00Z')] }]],
      { kind: 'pr' }
    );
    expect(items(prs.response).items.map(item => item.kind)).toEqual(['pr']);
    expect(prs.fake.calls.map(call => call.path)).toEqual([`${P}/merge_requests`]);
  });

  test('closed asks for closed and merged merge requests, and a merged one is closed', async () => {
    const { response, fake } = await search(
      [
        [`GET ${P}/issues`, { body: [] }],
        [
          `GET ${P}/merge_requests`,
          call =>
            call.query.get('state') === 'merged'
              ? { body: [mrJson(5, '2026-11-06T10:00:00Z', { state: 'merged', merged_at: '2026-11-06T10:00:00Z' })] }
              : { body: [mrJson(4, '2026-11-05T10:00:00Z', { state: 'closed' })] },
        ],
      ],
      { state: 'closed' }
    );
    expect(items(response).items.map(item => [item.ref.number, item.state])).toEqual([
      [5, 'closed'],
      [4, 'closed'],
    ]);
    expect(
      fake.calls.filter(call => call.path.endsWith('/merge_requests')).map(call => call.query.get('state'))
    ).toEqual(['closed', 'merged']);
    expect(fake.calls.find(call => call.path.endsWith('/issues'))?.query.get('state')).toBe('closed');
  });

  test('any state asks GitLab for all', async () => {
    const { fake } = await search(
      [
        [`GET ${P}/issues`, { body: [] }],
        [`GET ${P}/merge_requests`, { body: [] }],
      ],
      { state: 'any' }
    );
    expect(fake.calls.map(call => call.query.get('state'))).toEqual(['all', 'all']);
  });

  test('the limit bounds the answer and says when more matched', async () => {
    const { response, fake } = await search(
      [
        [
          `GET ${P}/issues`,
          { body: [issueJson(7, '2026-11-04T10:00:00Z'), issueJson(3, '2026-11-01T10:00:00Z')] },
        ],
        [`GET ${P}/merge_requests`, { body: [mrJson(4, '2026-11-05T10:00:00Z')] }],
      ],
      { limit: 2 }
    );
    const value = items(response);
    expect(value.items.map(item => item.ref.number)).toEqual([4, 7]);
    expect(value.truncated).toBe(true);
    expect(fake.calls.every(call => call.query.get('per_page') === '2')).toBe(true);
  });

  test('GitLab naming a next page means more matched, an empty one means no more', async () => {
    const more = await search(
      [
        [`GET ${P}/issues`, { body: [issueJson(7, '2026-11-04T10:00:00Z')], headers: { 'x-next-page': '2' } }],
        [`GET ${P}/merge_requests`, { body: [], headers: { 'x-next-page': '' } }],
      ],
      { limit: 5 }
    );
    expect(items(more.response).truncated).toBe(true);
    const done = await search(
      [
        [`GET ${P}/issues`, { body: [issueJson(7, '2026-11-04T10:00:00Z')], headers: { 'x-next-page': '' } }],
        [`GET ${P}/merge_requests`, { body: [], headers: { 'x-next-page': '' } }],
      ],
      { limit: 5 }
    );
    expect(items(done.response).truncated).toBe(false);
  });

  test('without paging headers a full page is the only sign of more', async () => {
    const { response } = await search(
      [
        [`GET ${P}/issues`, { body: [issueJson(7, '2026-11-04T10:00:00Z')] }],
        [`GET ${P}/merge_requests`, { body: [] }],
      ],
      { limit: 1 }
    );
    expect(items(response).truncated).toBe(true);
  });

  test('the words are sent as one encoded value', async () => {
    const { fake } = await search(
      [
        [`GET ${P}/issues`, { body: [] }],
        [`GET ${P}/merge_requests`, { body: [] }],
      ],
      { text: 'a&b=c #1' }
    );
    for (const call of fake.calls) expect(call.query.get('search')).toBe('a&b=c #1');
  });

  test('a failed search is a failure, never an empty answer', async () => {
    const { response } = await search([
      [`GET ${P}/issues`, { body: [] }],
      [`GET ${P}/merge_requests`, { status: 500, body: { message: 'down' } }],
    ]);
    expect(response).toMatchObject({ ok: false, error: { kind: 'unavailable', status: 500 } });
  });
});
