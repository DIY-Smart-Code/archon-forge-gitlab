import { describe, expect, test } from 'bun:test';
import { runForgeMutationConformance } from '@archon/forge/conformance';
import {
  contentDigest,
  forgeRequestSchema,
  forgeResponseSchema,
  type ForgeMutationRequest,
  type ForgeResponse,
} from '@archon/forge/operations';
import type { Fetch } from './api';
import { gitlabPluginMetadata, handleGitLabOperation } from './operations';
import { fakeGitLab, noSleep, repo, type RecordedCall, type Reply, type Route } from './test-support';

const P = '/projects/group/app';
type Json = Record<string, unknown>;
type Mode = 'ok' | 'refused' | 'unknown' | 'unverified';

const ada = { id: 9, username: 'ada', name: 'Ada' };
const grace = { id: 12, username: 'Grace', name: 'Grace Hopper' };
const ref = { repo, number: 7 };
const marker = '<!-- archon-discovery abc -->';

function issueJson(over: Json = {}): Json {
  return {
    id: 1007,
    iid: 7,
    project_id: 5,
    title: 'Bug',
    description: 'Body',
    state: 'opened',
    web_url: 'https://gitlab.com/group/app/-/issues/7',
    author: ada,
    assignees: [],
    labels: [],
    created_at: '2026-11-02T10:00:00.000Z',
    updated_at: '2026-11-04T10:00:00.000Z',
    closed_at: null,
    _links: { self: 'https://gitlab.com/api/v4/projects/5/issues/7' },
    ...over,
  };
}

function mrJson(over: Json = {}): Json {
  return {
    id: 2004,
    iid: 4,
    project_id: 5,
    title: 'Feature',
    description: '',
    state: 'opened',
    draft: false,
    source_branch: 'feat',
    target_branch: 'main',
    source_project_id: 5,
    target_project_id: 5,
    sha: 'abc123',
    web_url: 'https://gitlab.com/group/app/-/merge_requests/4',
    author: ada,
    labels: [],
    created_at: '2026-11-02T10:00:00.000Z',
    updated_at: '2026-11-05T10:00:00.000Z',
    ...over,
  };
}

function labelJson(name: string, over: Json = {}): Json {
  return { id: name.length, name, color: '#d9534f', description: null, is_project_label: true, ...over };
}

/** What GitLab keeps of a description it is given: no carriage returns, nothing trailing. */
function stored(text: string): string {
  return text.replaceAll('\r', '').trimEnd();
}

/** What a PUT on an issue or merge request does to it. */
function applyUpdate(item: Json, body: Json, users: Json[]): void {
  let labels = item.labels as string[];
  if (typeof body.labels === 'string') labels = body.labels === '' ? [] : body.labels.split(',');
  if (typeof body.add_labels === 'string')
    labels = [...labels, ...body.add_labels.split(',').filter(name => !labels.includes(name))];
  if (typeof body.remove_labels === 'string') {
    const gone = body.remove_labels.split(',');
    labels = labels.filter(name => !gone.includes(name));
  }
  item.labels = labels;
  if (typeof body.description === 'string') item.description = stored(body.description);
  if (body.state_event === 'close') item.state = 'closed';
  if (Array.isArray(body.assignee_ids)) {
    const ids = body.assignee_ids as number[];
    item.assignees = ids.includes(0)
      ? []
      : ids.flatMap(id => users.filter(user => user.id === id));
  }
}

function failWrite(mode: Mode): Reply | undefined {
  if (mode === 'refused') return { status: 403, body: { message: '403 Forbidden' } };
  if (mode === 'unknown') throw new Error('connection lost');
  return undefined;
}

/**
 * One project with issue 7, merge request 4 and a few labels, behaving as GitLab does. A write
 * in mode `refused` is answered 403, in `unknown` it never answers, and in `unverified` it is
 * answered as if it took effect and then does not show on the next read.
 */
function world(mode: Mode = 'ok', extra: Route[] = [], options: { loseCreateAnswer?: boolean } = {}) {
  const issues = new Map<number, Json>([[7, issueJson()]]);
  const mrs = new Map<number, Json>([[4, mrJson()]]);
  const labels: Json[] = ['bug', 'queued', 'other'].map(name => labelJson(name));
  const users = [ada, grace];
  const iid = (call: RecordedCall) => Number(call.path.split('/').pop());
  const read = (store: Map<number, Json>) => (call: RecordedCall): Reply => {
    const item = store.get(iid(call));
    return item ? { body: structuredClone(item) } : { status: 404, body: { message: '404 Not found' } };
  };
  const update = (store: Map<number, Json>) => (call: RecordedCall): Reply => {
    const denied = failWrite(mode);
    if (denied) return denied;
    const item = store.get(iid(call));
    if (!item) return { status: 404, body: { message: '404 Not found' } };
    const target = mode === 'unverified' ? structuredClone(item) : item;
    applyUpdate(target, call.body as Json, users);
    return { body: structuredClone(target) };
  };
  const fake = fakeGitLab([
    ...extra,
    [new RegExp(`^GET ${P}/issues/\\d+$`), read(issues)],
    [new RegExp(`^PUT ${P}/issues/\\d+$`), update(issues)],
    [new RegExp(`^GET ${P}/merge_requests/\\d+$`), read(mrs)],
    [new RegExp(`^PUT ${P}/merge_requests/\\d+$`), update(mrs)],
    [
      `GET ${P}/issues`,
      call => {
        const search = call.query.get('search')?.toLowerCase();
        return {
          body: [...issues.values()].filter(
            item => search === undefined || String(item.description ?? '').toLowerCase().includes(search)
          ),
        };
      },
    ],
    [
      `POST ${P}/issues`,
      call => {
        const denied = failWrite(mode);
        if (denied) return denied;
        const body = call.body as Json;
        const created = issueJson({
          id: 1008,
          iid: 8,
          title: String(body.title).trim(),
          description: stored(String(body.description)),
          web_url: 'https://gitlab.com/group/app/-/issues/8',
        });
        if (mode !== 'unverified') issues.set(8, created);
        if (options.loseCreateAnswer) throw new Error('committed but the answer was lost');
        return { status: 201, body: created };
      },
    ],
    [
      `GET ${P}/labels`,
      call => {
        const search = call.query.get('search')?.toLowerCase();
        return {
          body: labels.filter(
            label => search === undefined || String(label.name).toLowerCase().includes(search)
          ),
        };
      },
    ],
    [
      `POST ${P}/labels`,
      call => {
        const denied = failWrite(mode);
        if (denied) return denied;
        const body = call.body as Json;
        const created = labelJson(String(body.name), {
          color: body.color,
          description: body.description === '' ? null : body.description,
        });
        if (mode !== 'unverified') labels.push(created);
        return { status: 201, body: created };
      },
    ],
    [
      'GET /users',
      call => {
        const wanted = call.query.get('username')?.toLowerCase();
        return { body: users.filter(user => String(user.username).toLowerCase() === wanted) };
      },
    ],
  ]);
  return { fake, issues, mrs, labels };
}

const options = (fake: { fetch: Fetch }) => ({ token: 'secret', fetch: fake.fetch, sleep: noSleep });

function request(op: string, fields: Json): ReturnType<typeof forgeRequestSchema.parse> {
  return forgeRequestSchema.parse({ operationId: `op-${op}`, op, ...fields });
}

function run(w: { fake: { fetch: Fetch } }, op: string, fields: Json): Promise<ForgeResponse> {
  return handleGitLabOperation(request(op, fields), options(w.fake));
}

type ForgeResult = Extract<ForgeResponse, { ok: true }>['result'];
/** The result of a successful response, after the contract's own schema has accepted it. */
function resultOf<Op extends ForgeResult['op']>(
  response: ForgeResponse,
  op: Op
): Extract<ForgeResult, { op: Op }>['value'] {
  const parsed = forgeResponseSchema.parse(response);
  if (!parsed.ok || parsed.result.op !== op) throw new Error(`expected ${op}: ${JSON.stringify(response)}`);
  // The check above is the proof; TypeScript cannot narrow the union by a generic op.
  return parsed.result.value as never;
}

describe('workitem.view', () => {
  test('reads the issue with its labels and author', async () => {
    const w = world('ok', [
      [
        `GET ${P}/issues/7`,
        { body: issueJson({ description: null, labels: ['bug', 'queued'] }) },
      ],
    ]);
    const view = resultOf(await run(w, 'workitem.view', { ref }), 'workitem.view');
    expect(view).toEqual({
      ref,
      kind: 'issue',
      url: 'https://gitlab.com/group/app/-/issues/7',
      state: 'open',
      title: 'Bug',
      body: '',
      labels: ['bug', 'queued'],
      author: { host: 'gitlab.com', id: '9', login: 'ada', type: null },
    });
    expect(w.fake.calls.map(call => `${call.method} ${call.path}`)).toEqual([`GET ${P}/issues/7`]);
  });

  test('a closed issue is closed, and a deleted author is null', async () => {
    const w = world('ok', [
      [`GET ${P}/issues/7`, { body: issueJson({ state: 'closed', author: null }) }],
    ]);
    expect(resultOf(await run(w, 'workitem.view', { ref }), 'workitem.view')).toMatchObject({
      state: 'closed',
      author: null,
    });
  });

  test('a missing issue is not_found and points at pr.view', async () => {
    const w = world();
    const response = await run(w, 'workitem.view', { ref: { repo, number: 99 } });
    expect(response).toMatchObject({ ok: false, error: { kind: 'not_found', status: 404 } });
    expect(!response.ok && response.error.message).toContain('pr.view');
  });
});

describe('workitem.list', () => {
  function listRoutes(issueRows: (page: number) => Json[], mrRows: Json[]): Route[] {
    return [
      [
        `GET ${P}/issues`,
        call => {
          const page = Number(call.query.get('page'));
          return { body: issueRows(page), headers: { 'x-next-page': page === 1 ? '2' : '' } };
        },
      ],
      [`GET ${P}/merge_requests`, { body: mrRows }],
    ];
  }

  test('lists open issues and merge requests with the exact label, newest change first', async () => {
    const queued = (iid: number, over: Json = {}) =>
      issueJson({
        iid,
        web_url: `https://gitlab.com/group/app/-/issues/${String(iid)}`,
        labels: ['queued'],
        ...over,
      });
    const fake = fakeGitLab(
      listRoutes(
        page =>
          page === 1
            ? Array.from({ length: 100 }, (_, index) =>
                queued(index + 1, { updated_at: `2026-11-01T00:00:${String(index % 60).padStart(2, '0')}Z` })
              )
            : // GitLab's filter ignores case; the contract's names are exact.
              [queued(101), issueJson({ iid: 102, labels: ['Queued'] })],
        [mrJson({ iid: 4, labels: ['queued'], updated_at: '2026-12-01T00:00:00.000Z' })]
      )
    );
    const response = await handleGitLabOperation(
      request('workitem.list', { repo, label: 'queued' }),
      options(fake)
    );
    const { items } = resultOf(response, 'workitem.list');
    expect(items).toHaveLength(102);
    expect(items[0]).toEqual({
      ref: { repo, number: 4 },
      kind: 'pr',
      url: 'https://gitlab.com/group/app/-/merge_requests/4',
      state: 'open',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(items.filter(item => item.kind === 'issue')).toHaveLength(101);
    expect(items.map(item => item.ref.number)).not.toContain(102);
    const issueCalls = fake.calls.filter(call => call.path === `${P}/issues`);
    expect(issueCalls.map(call => call.query.get('page'))).toEqual(['1', '2']);
    for (const call of fake.calls) {
      expect(call.query.get('state')).toBe('opened');
      expect(call.query.get('labels')).toBe('queued');
    }
  });

  test('a merged merge request is not listed because GitLab lists only opened ones', async () => {
    const fake = fakeGitLab(listRoutes(() => [], []));
    const { items } = resultOf(
      await handleGitLabOperation(request('workitem.list', { repo, label: 'queued' }), options(fake)),
      'workitem.list'
    );
    expect(items).toEqual([]);
  });

  test.each(['a,b', 'None', 'any', 'No+Label'])('refuses a label GitLab cannot filter by: %s', async label => {
    const fake = fakeGitLab([]);
    expect(
      await handleGitLabOperation(request('workitem.list', { repo, label }), options(fake))
    ).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(fake.calls).toHaveLength(0);
  });
});

describe('repo.labels.list', () => {
  test('reads every page of the project labels', async () => {
    const fake = fakeGitLab([
      [
        `GET ${P}/labels`,
        call =>
          call.query.get('page') === '1'
            ? { body: [labelJson('bug')], headers: { 'x-next-page': '2' } }
            : { body: [labelJson('queued')], headers: { 'x-next-page': '' } },
      ],
    ]);
    const value = resultOf(
      await handleGitLabOperation(request('repo.labels.list', { repo }), options(fake)),
      'repo.labels.list'
    );
    expect(value).toEqual({ repo, labels: [{ name: 'bug' }, { name: 'queued' }] });
  });
});

describe('workitem.create', () => {
  const body = `${marker}\nBody`;
  const create = { repo, title: 'Title', body, marker };

  test('creates the issue once and reads it back', async () => {
    const w = world();
    const value = resultOf(await run(w, 'workitem.create', create), 'workitem.create');
    expect(value).toMatchObject({
      outcome: 'applied',
      changed: true,
      target: repo,
      workitem: { ref: { repo, number: 8 }, kind: 'issue', state: 'open' },
      markerDigest: contentDigest(marker),
      titleDigest: contentDigest('Title'),
      bodyDigest: contentDigest(body),
    });
    const post = w.fake.writes();
    expect(post).toHaveLength(1);
    expect(post[0]?.body).toEqual({ title: 'Title', description: body });
    const search = w.fake.calls.find(call => call.path === `${P}/issues` && call.method === 'GET');
    expect(search?.query.get('search')).toBe(marker);
    expect(search?.query.get('in')).toBe('description');
    expect(search?.query.get('state')).toBe('all');
    expect(w.fake.calls.at(-1)).toMatchObject({ method: 'GET', path: `${P}/issues/8` });
  });

  test.each([
    ['a trailing newline', `${marker}\nBody\n`],
    ['carriage returns and trailing blank lines', `${marker}\r\nBody\r\n\r\n  \n`],
    ['a marker as the whole body, then a newline', `${marker}\n`],
  ])('a body with %s is created and verified as GitLab stores it', async (_name, text) => {
    const w = world();
    const fields = { repo, title: '  Title ', body: text, marker };
    const value = resultOf(await run(w, 'workitem.create', fields), 'workitem.create');
    expect(value).toMatchObject({
      outcome: 'applied',
      changed: true,
      markerDigest: contentDigest(marker),
      // The digests are those of the requested content, which the host checks against its request.
      titleDigest: contentDigest('  Title '),
      bodyDigest: contentDigest(text),
    });
    expect(w.fake.writes()[0]?.body).toEqual({ title: '  Title ', description: text });
    expect(w.issues.get(8)?.title).toBe('Title');
    // The marker is found again on the body as stored, so repeating creates nothing.
    expect(
      resultOf(await run(w, 'workitem.create', fields), 'workitem.create')
    ).toMatchObject({ changed: false, workitem: { ref: { repo, number: 8 } } });
    expect(w.fake.writes()).toHaveLength(1);
  });

  test('a marker on the first line of a stored body that GitLab trimmed is still found', async () => {
    const w = world();
    w.issues.set(7, issueJson({ description: `${marker}\nBody` }));
    expect(
      resultOf(await run(w, 'workitem.create', { repo, title: 'T', body: `${marker}\nBody\n\n`, marker }), 'workitem.create')
    ).toMatchObject({ changed: false, workitem: { ref } });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('a stored body or title that differs beyond that normalization is a verification failure', async () => {
    const body = `${marker}\nBody\n`;
    for (const readBack of [
      issueJson({ iid: 8, title: 'Title', description: `${marker}\nOther` }),
      issueJson({ iid: 8, title: 'Other', description: `${marker}\nBody` }),
    ]) {
      const w = world('ok', [[`GET ${P}/issues/8`, { body: readBack }]]);
      expect(await run(w, 'workitem.create', { repo, title: 'Title', body, marker })).toMatchObject({
        ok: false,
        mutation: { outcome: 'verification_failed' },
      });
    }
  });

  test.each([
    ['a command', `${marker}\n/close\nBody`, 2],
    ['an unknown command', `${marker}\nBody\n/not-a-command`, 3],
  ])('a body with %s that GitLab would run as a quick action is refused untouched', async (_name, text, line) => {
    const w = world();
    const response = await run(w, 'workitem.create', { repo, title: 'T', body: text, marker });
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_request' },
      mutation: { outcome: 'refused' },
    });
    expect(!response.ok && response.error.message).toContain(`Line ${String(line)}`);
    expect(w.fake.calls).toHaveLength(0);
  });

  test('a slash inside a fenced code block is not a quick action', async () => {
    const w = world();
    const text = `${marker}\n\`\`\`\n/close\n\`\`\``;
    expect(
      resultOf(await run(w, 'workitem.create', { repo, title: 'T', body: text, marker }), 'workitem.create')
    ).toMatchObject({ changed: true });
  });

  test('a marker already on an issue returns that issue without a write, closed or edited', async () => {
    const w = world();
    w.issues.set(
      7,
      issueJson({ state: 'closed', title: 'Edited', description: `${marker}\nEdited later` })
    );
    const value = resultOf(await run(w, 'workitem.create', create), 'workitem.create');
    expect(value).toMatchObject({
      changed: false,
      workitem: { ref, state: 'closed' },
      titleDigest: contentDigest('Edited'),
      bodyDigest: contentDigest(`${marker}\nEdited later`),
    });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('a marker that is not the first line is not a match', async () => {
    const w = world();
    w.issues.set(7, issueJson({ description: `Quoting\n${marker}` }));
    const value = resultOf(await run(w, 'workitem.create', create), 'workitem.create');
    expect(value.changed).toBe(true);
    expect(w.fake.writes()).toHaveLength(1);
  });

  test('two issues with the marker are refused before writing', async () => {
    const w = world();
    w.issues.set(7, issueJson({ description: body }));
    w.issues.set(9, issueJson({ iid: 9, description: body }));
    expect(await run(w, 'workitem.create', create)).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { outcome: 'refused' },
    });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('a failed lookup never creates', async () => {
    const w = world('ok', [[`GET ${P}/issues`, { status: 500, body: { message: 'down' } }]]);
    expect(await run(w, 'workitem.create', create)).toMatchObject({
      ok: false,
      mutation: { outcome: 'refused' },
    });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('a lost answer is unknown, and repeating the create finds the issue it made', async () => {
    const w = world('ok', [], { loseCreateAnswer: true });
    expect(await run(w, 'workitem.create', create)).toMatchObject({
      ok: false,
      mutation: { outcome: 'outcome_unknown' },
    });
    expect(resultOf(await run(w, 'workitem.create', create), 'workitem.create')).toMatchObject({
      changed: false,
      workitem: { ref: { repo, number: 8 } },
    });
    expect(w.fake.writes()).toHaveLength(1);
  });

  test('an acknowledged create whose read-back differs is a verification failure', async () => {
    const w = world('ok', [
      [`GET ${P}/issues/8`, { body: issueJson({ iid: 8, title: 'Wrong', description: body }) }],
    ]);
    expect(await run(w, 'workitem.create', create)).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed', workitem: { ref: { repo, number: 8 } } },
    });
  });

  test('an acknowledged create whose read-back fails is a verification failure', async () => {
    const w = world('ok', [[`GET ${P}/issues/8`, { status: 500, body: { message: 'down' } }]]);
    expect(await run(w, 'workitem.create', create)).toMatchObject({
      ok: false,
      error: { kind: 'unavailable' },
      mutation: { outcome: 'verification_failed' },
    });
    expect(w.fake.writes()).toHaveLength(1);
  });

  test('GitLab refusing the create is a refusal', async () => {
    const w = world('refused');
    expect(await run(w, 'workitem.create', create)).toMatchObject({
      ok: false,
      error: { kind: 'authorization' },
      mutation: { outcome: 'refused' },
    });
  });

  test('the search term survives GitLab collapsing whitespace, and a short one lists the project', async () => {
    const searchOf = async (text: string) => {
      const w = world();
      await run(w, 'workitem.create', { ...create, marker: text, body: `${text}\nBody` });
      return w.fake.calls.find(call => call.path === `${P}/issues` && call.method === 'GET')?.query;
    };
    expect((await searchOf('<!-- a   marker with gaps  and a longer tail -->'))?.get('search')).toBe(
      'and a longer tail -->'
    );
    expect((await searchOf('<!-- tab\tseparated -->'))?.get('search')).toBe('separated -->');
    expect((await searchOf('ab'))?.get('search')).toBeNull();
    const long = `<!-- ${'word '.repeat(60)}-->`;
    expect((await searchOf(long))?.get('search')?.length).toBeLessThanOrEqual(200);
  });
});

describe('workitem.labels.set', () => {
  const set = (labels: string[]) => ({ ref, labels });

  test('replaces the set, and an equal set writes nothing', async () => {
    const w = world();
    w.issues.set(7, issueJson({ labels: ['other'] }));
    expect(
      resultOf(await run(w, 'workitem.labels.set', set(['other'])), 'workitem.labels.set')
    ).toMatchObject({ changed: false, labels: ['other'] });
    expect(w.fake.writes()).toHaveLength(0);
    expect(
      resultOf(await run(w, 'workitem.labels.set', set(['bug', 'queued'])), 'workitem.labels.set')
    ).toMatchObject({ changed: true, labels: ['bug', 'queued'] });
    expect(w.fake.writes()).toHaveLength(1);
    expect(w.fake.writes()[0]).toMatchObject({
      method: 'PUT',
      path: `${P}/issues/7`,
      body: { labels: 'bug,queued' },
    });
    expect(w.fake.calls.at(-1)).toMatchObject({ method: 'GET', path: `${P}/issues/7` });
  });

  test('an empty set clears the labels', async () => {
    const w = world();
    w.issues.set(7, issueJson({ labels: ['other'] }));
    expect(
      resultOf(await run(w, 'workitem.labels.set', set([])), 'workitem.labels.set')
    ).toMatchObject({ changed: true, labels: [] });
    expect(w.fake.writes()[0]?.body).toEqual({ labels: '' });
  });

  test('a label the project lacks is refused before writing, never created', async () => {
    const w = world();
    expect(await run(w, 'workitem.labels.set', set(['bug', 'missing']))).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
      mutation: { outcome: 'refused' },
    });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('a write that does not show on the read-back is a verification failure', async () => {
    const w = world('unverified');
    expect(await run(w, 'workitem.labels.set', set(['bug']))).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed', workitem: { ref } },
    });
  });
});

describe('workitem.label.add and workitem.label.remove', () => {
  const subject = (kind: 'issue' | 'pr') => ({ kind, ref: { repo, number: kind === 'pr' ? 4 : 7 } });

  test('adds one label through add_labels and reports the complete set', async () => {
    const w = world();
    w.issues.set(7, issueJson({ labels: ['other'] }));
    const value = resultOf(
      await run(w, 'workitem.label.add', { subject: subject('issue'), name: 'queued' }),
      'workitem.label.add'
    );
    expect(value).toMatchObject({ changed: true, labels: ['other', 'queued'], workitem: { kind: 'issue' } });
    expect(w.fake.writes()).toHaveLength(1);
    expect(w.fake.writes()[0]).toMatchObject({ path: `${P}/issues/7`, body: { add_labels: 'queued' } });
  });

  test('a merge request is labelled through the merge request endpoints', async () => {
    const w = world();
    const added = resultOf(
      await run(w, 'workitem.label.add', { subject: subject('pr'), name: 'queued' }),
      'workitem.label.add'
    );
    expect(added).toMatchObject({
      changed: true,
      labels: ['queued'],
      workitem: { kind: 'pr', ref: { repo, number: 4 } },
    });
    const removed = resultOf(
      await run(w, 'workitem.label.remove', { subject: subject('pr'), name: 'queued' }),
      'workitem.label.remove'
    );
    expect(removed).toMatchObject({ changed: true, labels: [], workitem: { kind: 'pr' } });
    expect(w.fake.writes().map(call => `${call.method} ${call.path}`)).toEqual([
      `PUT ${P}/merge_requests/4`,
      `PUT ${P}/merge_requests/4`,
    ]);
    expect(w.fake.writes()[1]?.body).toEqual({ remove_labels: 'queued' });
    expect(w.fake.calls.some(call => call.path.includes('/issues/'))).toBe(false);
  });

  test('a label already carried, or already absent, writes nothing', async () => {
    const w = world();
    w.issues.set(7, issueJson({ labels: ['queued'] }));
    expect(
      resultOf(
        await run(w, 'workitem.label.add', { subject: subject('issue'), name: 'queued' }),
        'workitem.label.add'
      )
    ).toMatchObject({ changed: false, labels: ['queued'] });
    expect(
      resultOf(
        await run(w, 'workitem.label.remove', { subject: subject('issue'), name: 'bug' }),
        'workitem.label.remove'
      )
    ).toMatchObject({ changed: false, labels: ['queued'] });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('removing one label leaves the others', async () => {
    const w = world();
    w.issues.set(7, issueJson({ labels: ['other', 'queued'] }));
    expect(
      resultOf(
        await run(w, 'workitem.label.remove', { subject: subject('issue'), name: 'queued' }),
        'workitem.label.remove'
      )
    ).toMatchObject({ changed: true, labels: ['other'] });
  });

  test.each(['missing', 'Queued'])('adding a label the project lacks is refused before writing: %s', async name => {
    const w = world();
    expect(await run(w, 'workitem.label.add', { subject: subject('issue'), name })).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
      mutation: { outcome: 'refused' },
    });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('an item of the other kind is not found, whatever its number', async () => {
    const w = world();
    expect(
      await run(w, 'workitem.label.add', { subject: { kind: 'pr', ref }, name: 'queued' })
    ).toMatchObject({ ok: false, error: { kind: 'not_found' }, mutation: { outcome: 'refused' } });
    expect(w.fake.calls[0]?.path).toBe(`${P}/merge_requests/7`);
  });

  test('a write that does not show on the read-back is a verification failure', async () => {
    const w = world('unverified');
    expect(
      await run(w, 'workitem.label.add', { subject: subject('pr'), name: 'queued' })
    ).toMatchObject({ ok: false, mutation: { outcome: 'verification_failed' } });
    const removing = world('unverified');
    removing.issues.set(7, issueJson({ labels: ['queued'] }));
    expect(
      await run(removing, 'workitem.label.remove', { subject: subject('issue'), name: 'queued' })
    ).toMatchObject({ ok: false, mutation: { outcome: 'verification_failed' } });
  });
});

describe('repo.label.ensure', () => {
  const ensure = { repo, name: 'new', color: 'ABCDEF', description: 'A new label' };

  test('creates a missing label with its color and description and reads it back', async () => {
    const w = world();
    const value = resultOf(await run(w, 'repo.label.ensure', ensure), 'repo.label.ensure');
    expect(value).toMatchObject({
      changed: true,
      label: { name: 'new', color: 'abcdef', descriptionDigest: contentDigest('A new label') },
    });
    expect(w.fake.writes()).toHaveLength(1);
    expect(w.fake.writes()[0]).toMatchObject({
      method: 'POST',
      path: `${P}/labels`,
      body: { name: 'new', color: '#abcdef', description: 'A new label' },
    });
    expect(w.fake.calls.at(-1)).toMatchObject({ method: 'GET', path: `${P}/labels` });
  });

  test('an existing label is reported as it is and never changed', async () => {
    const w = world();
    w.labels.push(labelJson('new', { color: '#123456', description: 'operator' }));
    const value = resultOf(await run(w, 'repo.label.ensure', ensure), 'repo.label.ensure');
    expect(value).toMatchObject({
      changed: false,
      label: { color: '123456', descriptionDigest: contentDigest('operator') },
    });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('an empty description is read back as no description', async () => {
    const w = world();
    expect(
      resultOf(await run(w, 'repo.label.ensure', { ...ensure, description: '' }), 'repo.label.ensure')
    ).toMatchObject({ changed: true, label: { descriptionDigest: contentDigest('') } });
  });

  test('a label created meanwhile makes GitLab refuse, which is a refusal', async () => {
    const w = world('ok', [[`POST ${P}/labels`, { status: 409, body: { message: 'Label already exists' } }]]);
    expect(await run(w, 'repo.label.ensure', ensure)).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { outcome: 'refused', target: repo },
    });
  });

  test('a stored color or description that differs from the request is a verification failure', async () => {
    const w = world('ok', [
      [`POST ${P}/labels`, { status: 201, body: labelJson('new') }],
      [
        `GET ${P}/labels`,
        // Absent before the write; present with another color after it.
        [
          { body: [] },
          { body: [labelJson('new', { color: '#000000', description: 'A new label' })] },
        ],
      ],
    ]);
    expect(await run(w, 'repo.label.ensure', ensure)).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed', label: { name: 'new', color: '000000' } },
    });
  });

  test('a label the read-back does not find is a verification failure', async () => {
    const w = world('unverified');
    expect(await run(w, 'repo.label.ensure', ensure)).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed' },
    });
  });
});

describe('workitem.assignee.add and workitem.assignee.remove', () => {
  const add = (login: string) => ({ ref, login });

  test('assigns a user found by username, after the existing assignees', async () => {
    const w = world();
    w.issues.set(7, issueJson({ assignees: [ada] }));
    const value = resultOf(
      await run(w, 'workitem.assignee.add', add('grace')),
      'workitem.assignee.add'
    );
    expect(value).toMatchObject({ changed: true, assignees: ['ada', 'Grace'] });
    expect(w.fake.writes()).toHaveLength(1);
    expect(w.fake.writes()[0]).toMatchObject({
      method: 'PUT',
      path: `${P}/issues/7`,
      body: { assignee_ids: [9, 12] },
    });
    expect(w.fake.calls.find(call => call.path === '/users')?.query.get('username')).toBe('grace');
  });

  test('a user already assigned, in any case, writes nothing and looks nobody up', async () => {
    const w = world();
    w.issues.set(7, issueJson({ assignees: [grace] }));
    expect(
      resultOf(await run(w, 'workitem.assignee.add', add('GRACE')), 'workitem.assignee.add')
    ).toMatchObject({ changed: false, assignees: ['Grace'] });
    expect(w.fake.writes()).toHaveLength(0);
    expect(w.fake.calls.some(call => call.path === '/users')).toBe(false);
  });

  test('a username GitLab does not know is refused as not_found before writing', async () => {
    const w = world();
    expect(await run(w, 'workitem.assignee.add', add('nobody'))).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
      mutation: { outcome: 'refused' },
    });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('GitLab answering with the assignees unchanged is a refusal, nothing was written', async () => {
    const w = world('ok', [
      [`PUT ${P}/issues/7`, { body: issueJson({ assignees: [ada] }) }],
    ]);
    w.issues.set(7, issueJson({ assignees: [ada] }));
    const response = await run(w, 'workitem.assignee.add', add('grace'));
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { outcome: 'refused' },
    });
    expect(w.fake.calls.at(-1)).toMatchObject({ method: 'PUT' });
  });

  test('unassigns one user and leaves the others', async () => {
    const w = world();
    w.issues.set(7, issueJson({ assignees: [ada, grace] }));
    expect(
      resultOf(await run(w, 'workitem.assignee.remove', add('grace')), 'workitem.assignee.remove')
    ).toMatchObject({ changed: true, assignees: ['ada'] });
    expect(w.fake.writes()[0]?.body).toEqual({ assignee_ids: [9] });
    expect(w.fake.calls.some(call => call.path === '/users')).toBe(false);
  });

  test('unassigning the last user clears the list with 0, as GitLab documents', async () => {
    const w = world();
    w.issues.set(7, issueJson({ assignees: [grace] }));
    expect(
      resultOf(await run(w, 'workitem.assignee.remove', add('grace')), 'workitem.assignee.remove')
    ).toMatchObject({ changed: true, assignees: [] });
    expect(w.fake.writes()[0]?.body).toEqual({ assignee_ids: [0] });
  });

  test('a user who is not assigned is already unassigned', async () => {
    const w = world();
    expect(
      resultOf(await run(w, 'workitem.assignee.remove', add('grace')), 'workitem.assignee.remove')
    ).toMatchObject({ changed: false, assignees: [] });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('an answer that shows the change but a read-back that does not is a verification failure', async () => {
    const w = world('unverified');
    expect(await run(w, 'workitem.assignee.add', add('grace'))).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed', workitem: { ref } },
    });
  });
});

describe('workitem.close', () => {
  const close = (reason: string) => ({ ref, reason });

  test('closes the issue as completed and reads the closed state back', async () => {
    const w = world();
    const value = resultOf(await run(w, 'workitem.close', close('completed')), 'workitem.close');
    expect(value).toMatchObject({
      changed: true,
      reason: 'completed',
      workitem: { ref, kind: 'issue', state: 'closed' },
    });
    expect(w.fake.writes()).toHaveLength(1);
    expect(w.fake.writes()[0]).toMatchObject({
      method: 'PUT',
      path: `${P}/issues/7`,
      body: { state_event: 'close' },
    });
  });

  test('an issue already closed as completed is left alone', async () => {
    const w = world();
    w.issues.set(7, issueJson({ state: 'closed' }));
    expect(
      resultOf(await run(w, 'workitem.close', close('completed')), 'workitem.close')
    ).toMatchObject({ changed: false, reason: 'completed' });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('an issue closed as a duplicate is applied for duplicate and a conflict for completed', async () => {
    const w = world();
    w.issues.set(
      7,
      issueJson({
        state: 'closed',
        _links: { closed_as_duplicate_of: 'https://gitlab.com/api/v4/projects/5/issues/3' },
      })
    );
    expect(
      resultOf(await run(w, 'workitem.close', close('duplicate')), 'workitem.close')
    ).toMatchObject({ changed: false, reason: 'duplicate', workitem: { state: 'closed' } });
    expect(await run(w, 'workitem.close', close('completed'))).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { outcome: 'refused' },
    });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('a duplicate close of an open issue is unsupported, since GitLab needs the original', async () => {
    const w = world();
    expect(await run(w, 'workitem.close', close('duplicate'))).toMatchObject({
      ok: false,
      error: { kind: 'unsupported_op' },
      mutation: { outcome: 'refused' },
    });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test('not_planned is unsupported, open or closed, and reads nothing', async () => {
    const w = world();
    expect(await run(w, 'workitem.close', close('not_planned'))).toMatchObject({
      ok: false,
      error: { kind: 'unsupported_op' },
      mutation: { outcome: 'refused' },
    });
    expect(w.fake.calls).toHaveLength(0);
  });

  test('every refusal passes the host check on its evidence', async () => {
    const closedDuplicate = world();
    closedDuplicate.issues.set(
      7,
      issueJson({ state: 'closed', _links: { closed_as_duplicate_of: 'https://gitlab.com/x' } })
    );
    for (const [w, reason] of [
      [world(), 'not_planned'],
      [world(), 'duplicate'],
      [closedDuplicate, 'completed'],
    ] as const) {
      expect(
        await runForgeMutationConformance(
          req => handleGitLabOperation(req, options(w.fake)),
          gitlabPluginMetadata,
          [
            {
              name: reason,
              request: request('workitem.close', close(reason)) as ForgeMutationRequest,
              expectedOutcome: 'refused',
            },
          ]
        )
      ).toEqual([]);
    }
  });

  test('an issue closed, then reopened by the read-back, is a verification failure', async () => {
    const w = world('unverified');
    expect(await run(w, 'workitem.close', close('completed'))).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed', workitem: { state: 'open' } },
    });
  });
});

describe('workitem.edit-body', () => {
  test('replaces the body and reads it back', async () => {
    const w = world();
    const value = resultOf(
      await run(w, 'workitem.edit-body', { ref, body: 'New body' }),
      'workitem.edit-body'
    );
    expect(value).toMatchObject({ changed: true, bodyDigest: contentDigest('New body') });
    expect(w.fake.writes()[0]).toMatchObject({ path: `${P}/issues/7`, body: { description: 'New body' } });
  });

  test('an equal body, a null one against an empty request included, writes nothing', async () => {
    const w = world();
    expect(
      resultOf(await run(w, 'workitem.edit-body', { ref, body: 'Body' }), 'workitem.edit-body')
    ).toMatchObject({ changed: false });
    w.issues.set(7, issueJson({ description: null }));
    expect(
      resultOf(await run(w, 'workitem.edit-body', { ref, body: '' }), 'workitem.edit-body')
    ).toMatchObject({ changed: false, bodyDigest: contentDigest('') });
    expect(w.fake.writes()).toHaveLength(0);
  });

  test.each([
    ['a trailing newline', 'New body\n'],
    ['carriage returns and trailing blank lines', 'New\r\nbody\r\n\r\n  '],
  ])('a body with %s is applied once and is then unchanged', async (_name, text) => {
    const w = world();
    const first = resultOf(
      await run(w, 'workitem.edit-body', { ref, body: text }),
      'workitem.edit-body'
    );
    expect(first).toMatchObject({ outcome: 'applied', changed: true, bodyDigest: contentDigest(text) });
    expect(w.fake.writes()[0]?.body).toEqual({ description: text });
    const again = resultOf(
      await run(w, 'workitem.edit-body', { ref, body: text }),
      'workitem.edit-body'
    );
    // The digest stays that of the requested body, which is what the host compares it with.
    expect(again).toMatchObject({ changed: false, bodyDigest: contentDigest(text) });
    expect(w.fake.writes()).toHaveLength(1);
  });

  test('a body that GitLab would run as a quick action is refused untouched', async () => {
    const w = world();
    const response = await run(w, 'workitem.edit-body', { ref, body: 'Text\n/assign @ada' });
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_request' },
      mutation: { outcome: 'refused' },
    });
    expect(!response.ok && response.error.message).toContain('Line 2');
    expect(w.fake.calls).toHaveLength(0);
    expect(w.issues.get(7)?.description).toBe('Body');
  });

  test('a body that does not show on the read-back is a verification failure', async () => {
    const w = world('unverified');
    expect(await run(w, 'workitem.edit-body', { ref, body: 'New body' })).toMatchObject({
      ok: false,
      mutation: { outcome: 'verification_failed', workitem: { ref } },
    });
  });
});

describe('conformance', () => {
  const issueSubject = { kind: 'issue', ref };
  const cases: { name: string; fields: Json; seed?: (w: ReturnType<typeof world>) => void }[] = [
    { name: 'workitem.create', fields: { repo, title: 'T', body: `${marker}\nB`, marker } },
    { name: 'workitem.labels.set', fields: { ref, labels: ['bug'] } },
    { name: 'workitem.label.add', fields: { subject: issueSubject, name: 'bug' } },
    {
      name: 'workitem.label.remove',
      fields: { subject: { kind: 'pr', ref: { repo, number: 4 } }, name: 'bug' },
      seed: w => w.mrs.set(4, mrJson({ labels: ['bug'] })),
    },
    { name: 'workitem.assignee.add', fields: { ref, login: 'grace' } },
    {
      name: 'workitem.assignee.remove',
      fields: { ref, login: 'grace' },
      seed: w => w.issues.set(7, issueJson({ assignees: [grace] })),
    },
    { name: 'workitem.close', fields: { ref, reason: 'completed' } },
    { name: 'workitem.edit-body', fields: { ref, body: 'New body' } },
    { name: 'repo.label.ensure', fields: { repo, name: 'new', color: 'abcdef', description: 'D' } },
  ];
  const modes: [Mode, 'applied' | 'refused' | 'outcome_unknown' | 'verification_failed'][] = [
    ['ok', 'applied'],
    ['refused', 'refused'],
    ['unknown', 'outcome_unknown'],
    ['unverified', 'verification_failed'],
  ];

  for (const { name, fields, seed } of cases) {
    for (const [mode, expected] of modes) {
      test(`${name} is ${expected} when the write is ${mode}`, async () => {
        const w = world(mode);
        seed?.(w);
        const mutation = request(name, fields) as ForgeMutationRequest;
        const failures = await runForgeMutationConformance(
          req => handleGitLabOperation(req, options(w.fake)),
          gitlabPluginMetadata,
          [{ name: `${name}:${mode}`, request: mutation, expectedOutcome: expected }]
        );
        expect(failures).toEqual([]);
        expect(w.fake.writes()).toHaveLength(1);
      });
    }
  }
});
