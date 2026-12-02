import { describe, expect, test } from 'bun:test';
import { forgeRequestSchema, forgeResponseSchema, type ForgeResponse } from '@archon/forge/operations';
import { handleGitLabOperation } from './operations';
import { fakeGitLab, noSleep, repo, type Route } from './test-support';

const P = '/projects/group/app';
type Json = Record<string, unknown>;

async function call(
  routes: Route[],
  op: string,
  fields: Json
): Promise<{ response: ForgeResponse; fake: ReturnType<typeof fakeGitLab> }> {
  const fake = fakeGitLab(routes);
  const response = await handleGitLabOperation(
    forgeRequestSchema.parse({ operationId: `op-${op}`, op, ...fields }),
    { token: 'secret', fetch: fake.fetch, sleep: noSleep }
  );
  return { response, fake };
}

type ForgeResult = Extract<ForgeResponse, { ok: true }>['result'];
function resultOf<Op extends ForgeResult['op']>(
  response: ForgeResponse,
  op: Op
): Extract<ForgeResult, { op: Op }>['value'] {
  const parsed = forgeResponseSchema.parse(response);
  if (!parsed.ok || parsed.result.op !== op) throw new Error(`expected ${op}: ${JSON.stringify(response)}`);
  // The check above is the proof; TypeScript cannot narrow the union by a generic op.
  return parsed.result.value as never;
}

describe('actor.self', () => {
  test('is the account GitLab says the token belongs to', async () => {
    const { response, fake } = await call(
      [['GET /user', { body: { id: 9, username: 'ada', name: 'Ada', bot: false } }]],
      'actor.self',
      { repo }
    );
    expect(resultOf(response, 'actor.self')).toEqual({
      repo,
      actor: { host: 'gitlab.com', id: '9', login: 'ada', type: 'user' },
    });
    expect(fake.calls.map(entry => entry.path)).toEqual(['/user']);
  });

  test('an access token acts as a bot', async () => {
    const { response } = await call(
      [['GET /user', { body: { id: 31, username: 'project_5_bot_abc', bot: true } }]],
      'actor.self',
      { repo }
    );
    expect(resultOf(response, 'actor.self').actor).toMatchObject({ id: '31', type: 'bot' });
  });

  test('an answer that does not say whether the account is a bot reports no type', async () => {
    const { response } = await call(
      [['GET /user', { body: { id: 9, username: 'ada' } }]],
      'actor.self',
      { repo }
    );
    expect(resultOf(response, 'actor.self').actor.type).toBeNull();
  });

  test('a token GitLab rejects is an authorization failure', async () => {
    const { response } = await call(
      [['GET /user', { status: 401, body: { message: '401 Unauthorized' } }]],
      'actor.self',
      { repo }
    );
    expect(response).toMatchObject({ ok: false, error: { kind: 'authorization', status: 401 } });
  });

  test('the request is made at the repository host', async () => {
    const hosted = { host: 'git.example.com', path: 'group/app' };
    const { response, fake } = await call(
      [['GET /user', { body: { id: 9, username: 'ada' } }]],
      'actor.self',
      { repo: hosted }
    );
    expect(resultOf(response, 'actor.self').actor.host).toBe('git.example.com');
    expect(fake.calls).toHaveLength(1);
  });
});

describe('workitem.opened', () => {
  const author = { id: 7, username: 'reporter', name: 'Reporter' };
  const since = '2026-11-23T10:00:00Z';
  function issue(iid: number, createdAt: string, over: Json = {}): Json {
    return {
      id: 1000 + iid,
      iid,
      project_id: 5,
      title: 'New',
      description: null,
      state: 'opened',
      web_url: `https://gitlab.com/group/app/-/issues/${String(iid)}`,
      author,
      labels: [],
      created_at: createdAt,
      updated_at: createdAt,
      ...over,
    };
  }

  test('lists the open issues created since, newest first, across pages', async () => {
    const pageOne = Array.from({ length: 100 }, (_, index) => issue(300 - index, '2026-11-23T12:00:00.000Z'));
    const { response, fake } = await call(
      [
        [
          `GET ${P}/issues`,
          callEntry =>
            callEntry.query.get('page') === '1'
              ? { body: pageOne, headers: { 'x-next-page': '2' } }
              : { body: [issue(200, '2026-11-23T10:00:00.000Z', { author: null })], headers: { 'x-next-page': '' } },
        ],
      ],
      'workitem.opened',
      { repo, since }
    );
    const value = resultOf(response, 'workitem.opened');
    expect(value.since).toBe(since);
    expect(value.items).toHaveLength(101);
    expect(value.items[0]).toEqual({
      ref: { repo, number: 300 },
      kind: 'issue',
      url: 'https://gitlab.com/group/app/-/issues/300',
      state: 'open',
      createdAt: '2026-11-23T12:00:00.000Z',
      author: { host: 'gitlab.com', id: '7', login: 'reporter', type: null },
    });
    expect(value.items.at(-1)).toMatchObject({ ref: { number: 200 }, author: null });
    expect(fake.calls.map(entry => entry.query.get('page'))).toEqual(['1', '2']);
    for (const entry of fake.calls) {
      expect(entry.path).toBe(`${P}/issues`);
      expect(entry.query.get('state')).toBe('opened');
      expect(entry.query.get('order_by')).toBe('created_at');
      expect(entry.query.get('sort')).toBe('desc');
      expect(entry.query.get('created_after')).toBe(since.replace('Z', '.000Z'));
    }
  });

  test('an issue before the cutoff is dropped even if GitLab returned it', async () => {
    const { response } = await call(
      [
        [
          `GET ${P}/issues`,
          { body: [issue(2, '2026-11-23T10:00:00Z'), issue(1, '2026-11-23T09:59:59Z')] },
        ],
      ],
      'workitem.opened',
      { repo, since }
    );
    expect(resultOf(response, 'workitem.opened').items.map(item => item.ref.number)).toEqual([2]);
  });

  test('a cutoff with an offset is sent as UTC and echoed as given', async () => {
    const offset = '2026-11-23T11:00:00+01:00';
    const { response, fake } = await call(
      [[`GET ${P}/issues`, { body: [issue(2, '2026-11-23T10:00:00Z')] }]],
      'workitem.opened',
      { repo, since: offset }
    );
    expect(resultOf(response, 'workitem.opened')).toMatchObject({
      since: offset,
      items: [{ ref: { number: 2 } }],
    });
    expect(fake.calls[0]?.query.get('created_after')).toBe('2026-11-23T10:00:00.000Z');
  });

  test('merge requests are never read', async () => {
    const { fake } = await call([[`GET ${P}/issues`, { body: [] }]], 'workitem.opened', { repo, since });
    expect(fake.calls.every(entry => entry.path === `${P}/issues`)).toBe(true);
  });
});

describe('workitem.label.added', () => {
  const user = { id: 7, name: 'Maintainer', username: 'maintainer', state: 'active' };
  const event = (id: number, name: string | null, at: string, action = 'add', over: Json = {}): Json => ({
    id,
    user,
    created_at: at,
    resource_type: 'Issue',
    resource_id: 253,
    label: name === null ? null : { id: id + 1000, name, color: '#34495E', description: '' },
    action,
    ...over,
  });
  const subject = { kind: 'issue', ref: { repo, number: 7 } } as const;

  function paged(pageOne: Json[], pageTwo: Json[]): Route {
    return [
      `GET ${P}/issues/7/resource_label_events`,
      entry =>
        entry.query.get('page') === '1'
          ? { body: pageOne, headers: { 'x-next-page': '2' } }
          : { body: pageTwo, headers: { 'x-next-page': '' } },
    ];
  }

  test('reads the latest add of the exact label across pages', async () => {
    const { response, fake } = await call(
      [
        paged(
          [
            event(1, 'factory', '2026-11-20T10:00:00.000Z'),
            event(2, 'factory', '2026-11-21T10:00:00.000Z', 'remove'),
            ...Array.from({ length: 98 }, (_, index) => event(100 + index, 'other', '2026-11-21T11:00:00.000Z')),
          ],
          [
            event(3, 'factory', '2026-11-22T10:00:00.000Z'),
            // Another case is another label; a label deleted since reads as null.
            event(4, 'Factory', '2026-11-23T10:00:00.000Z'),
            event(5, null, '2026-11-24T10:00:00.000Z'),
          ]
        ),
      ],
      'workitem.label.added',
      { subject, name: 'factory' }
    );
    expect(resultOf(response, 'workitem.label.added')).toEqual({
      subject,
      name: 'factory',
      added: {
        id: '3',
        at: '2026-11-22T10:00:00.000Z',
        actor: { host: 'gitlab.com', id: '7', login: 'maintainer', type: null },
      },
    });
    expect(fake.calls.map(entry => entry.query.get('page'))).toEqual(['1', '2']);
  });

  test('a label never added reads none, and a remove alone is not an add', async () => {
    const { response } = await call(
      [paged([event(1, 'factory', '2026-11-20T10:00:00.000Z', 'remove')], [])],
      'workitem.label.added',
      { subject, name: 'factory' }
    );
    expect(resultOf(response, 'workitem.label.added').added).toBeNull();
  });

  test('a re-add is a new add with its own id, and an equal time is told apart by id', async () => {
    const same = '2026-11-22T10:00:00.000Z';
    const { response } = await call(
      [paged([event(9, 'factory', same), event(8, 'factory', same)], [])],
      'workitem.label.added',
      { subject, name: 'factory' }
    );
    expect(resultOf(response, 'workitem.label.added').added?.id).toBe('9');
  });

  test('an add by an account GitLab no longer has reports no actor', async () => {
    const { response } = await call(
      [paged([event(1, 'factory', '2026-11-20T10:00:00.000Z', 'add', { user: null })], [])],
      'workitem.label.added',
      { subject, name: 'factory' }
    );
    expect(resultOf(response, 'workitem.label.added').added).toMatchObject({ id: '1', actor: null });
  });

  test('a merge request is read through its own endpoint', async () => {
    const prSubject = { kind: 'pr', ref: { repo, number: 4 } } as const;
    const { response, fake } = await call(
      [
        [
          `GET ${P}/merge_requests/4/resource_label_events`,
          { body: [event(1, 'queued', '2026-11-20T10:00:00.000Z', 'add', { resource_type: 'MergeRequest' })] },
        ],
      ],
      'workitem.label.added',
      { subject: prSubject, name: 'queued' }
    );
    expect(resultOf(response, 'workitem.label.added')).toMatchObject({
      subject: prSubject,
      added: { id: '1' },
    });
    expect(fake.calls.map(entry => entry.path)).toEqual([`${P}/merge_requests/4/resource_label_events`]);
  });

  test('an item GitLab does not have is not_found', async () => {
    const { response } = await call([], 'workitem.label.added', { subject, name: 'factory' });
    expect(response).toMatchObject({ ok: false, error: { kind: 'not_found' } });
  });
});
