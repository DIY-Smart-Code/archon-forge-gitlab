import { afterEach, describe, expect, test } from 'bun:test';
import {
  GitLabError,
  clearApiOrigin,
  configureApiOrigin,
  gitlabCount,
  gitlabPages,
  gitlabRequest,
  location,
  parseRemote,
  parseSubjectUrl,
  projectPath,
} from './api';
import { fakeGitLab } from './test-support';

describe('parseRemote', () => {
  test.each([
    ['https://gitlab.com/group/app.git', 'gitlab.com', 'group/app'],
    ['https://gitlab.com/group/sub/deeper/app', 'gitlab.com', 'group/sub/deeper/app'],
    ['git@gitlab.com:group/sub/app.git', 'gitlab.com', 'group/sub/app'],
    ['ssh://git@gitlab.example.com:2222/team/app.git', 'gitlab.example.com', 'team/app'],
    ['https://GitLab.Example.com:8443/team/app.git', 'gitlab.example.com:8443', 'team/app'],
  ])('%s', (remote, host, path) => {
    expect(parseRemote(remote)).toEqual({ host, path });
  });

  test('a single path segment is not a project', () => {
    expect(parseRemote('https://gitlab.com/app.git')).toBeNull();
  });

  test('a local path or empty remote resolves to nothing', () => {
    expect(parseRemote(null)).toBeNull();
    expect(parseRemote('  ')).toBeNull();
    expect(parseRemote('/home/me/app')).toBeNull();
  });

  test('credentials, queries and fragments are refused', () => {
    expect(() => parseRemote('https://user:secret@gitlab.com/group/app.git')).toThrow(GitLabError);
    expect(() => parseRemote('https://oauth2@gitlab.com/group/app.git')).toThrow(GitLabError);
    expect(() => parseRemote('https://gitlab.com/group/app.git?x=1')).toThrow(GitLabError);
  });
});

describe('parseSubjectUrl', () => {
  test('a merge request URL, with a tab and fragment', () => {
    expect(
      parseSubjectUrl('https://gitlab.com/group/sub/app/-/merge_requests/42/diffs#note_1')
    ).toEqual({
      repo: { host: 'gitlab.com', path: 'group/sub/app' },
      subject: { kind: 'pr', number: 42 },
    });
  });

  test('issue and work item URLs are issues', () => {
    expect(parseSubjectUrl('https://gitlab.com/group/app/-/issues/7')?.subject).toEqual({
      kind: 'issue',
      number: 7,
    });
    expect(parseSubjectUrl('https://gitlab.com/group/app/-/work_items/8')?.subject).toEqual({
      kind: 'issue',
      number: 8,
    });
  });

  test('other project pages name no subject', () => {
    expect(parseSubjectUrl('https://gitlab.com/group/app/-/pipelines/7')).toBeNull();
    expect(parseSubjectUrl('https://gitlab.com/group/app')).toBeNull();
  });
});

describe('location', () => {
  test('encodes the full project path as the id', () => {
    expect(location({ host: 'gitlab.com', path: 'group/sub/app' })).toEqual({
      api: 'https://gitlab.com/api/v4',
      web: 'https://gitlab.com',
      webProject: 'https://gitlab.com/group/sub/app',
      id: 'group%2Fsub%2Fapp',
      path: 'group/sub/app',
    });
  });

  test('refuses a path that is not a project', () => {
    expect(() => location({ host: 'gitlab.com', path: 'app' })).toThrow(GitLabError);
    expect(projectPath('group/-/app')).toBeNull();
    expect(projectPath('group/../app')).toBeNull();
  });

  test('refuses a host with a path', () => {
    expect(() => location({ host: 'gitlab.com/evil', path: 'group/app' })).toThrow(GitLabError);
  });
});

describe('errors', () => {
  async function kindFor(status: number, headers: Record<string, string> = {}) {
    const gitlab = fakeGitLab([['GET /x', { status, body: { message: 'nope' }, headers }]]);
    try {
      await gitlabRequest(gitlab.fetch, 't', 'https://gitlab.com/api/v4/x');
    } catch (cause) {
      return cause instanceof GitLabError ? cause : null;
    }
    return null;
  }

  test.each([
    [401, {}, 'authorization'],
    [403, {}, 'authorization'],
    [403, { 'ratelimit-remaining': '0' }, 'rate_limited'],
    [429, {}, 'rate_limited'],
    [404, {}, 'not_found'],
    [405, {}, 'conflict'],
    [409, {}, 'conflict'],
    [422, {}, 'conflict'],
    [400, {}, 'invalid_request'],
    [502, {}, 'unavailable'],
  ] as const)('HTTP %d %p is %s', async (status, headers, kind) => {
    const error = await kindFor(status, headers);
    expect(error?.detail.kind).toBe(kind);
    expect(error?.detail.status).toBe(status);
    expect(error?.definitiveRefusal).toBe(status < 500);
  });

  test("GitLab's reason is shown in the message", async () => {
    expect((await kindFor(409))?.message).toContain('nope');
  });

  test('a lost request is unavailable and not a definitive refusal', async () => {
    const failing = async (): Promise<Response> => {
      throw new TypeError('connection reset');
    };
    const error: unknown = await gitlabRequest(failing, 't', 'https://gitlab.com/api/v4/x').catch(
      (e: unknown) => e
    );
    if (!(error instanceof GitLabError)) throw new Error('expected a GitLabError');
    expect(error.detail.kind).toBe('unavailable');
    expect(error.definitiveRefusal).toBe(false);
  });

  test('sends the token as a bearer credential', async () => {
    const gitlab = fakeGitLab([['GET /x', { body: {} }]]);
    await gitlabRequest(gitlab.fetch, 'secret', 'https://gitlab.com/api/v4/x');
    expect(gitlab.calls[0]?.headers.authorization).toBe('Bearer secret');
  });
});

describe('pagination', () => {
  test('follows x-next-page until it is empty', async () => {
    const gitlab = fakeGitLab([
      [
        'GET /items',
        call =>
          call.query.get('page') === '1'
            ? { body: [1, 2], headers: { 'x-next-page': '2', 'x-total': '3' } }
            : { body: [3], headers: { 'x-next-page': '', 'x-total': '3' } },
      ],
    ]);
    const values = await gitlabPages(gitlab.fetch, 't', 'https://gitlab.com/api/v4/items', v => v as number[]);
    expect(values).toEqual([1, 2, 3]);
    expect(gitlab.calls.map(call => call.query.get('per_page'))).toEqual(['100', '100']);
  });

  test('counts a list from x-total without reading it', async () => {
    const gitlab = fakeGitLab([['GET /items', { body: [1], headers: { 'x-total': '57' } }]]);
    expect(await gitlabCount(gitlab.fetch, 't', 'https://gitlab.com/api/v4/items?state=opened')).toBe(57);
    expect(gitlab.calls[0]?.query.get('per_page')).toBe('1');
  });

  test('an uncounted list has no count', async () => {
    const gitlab = fakeGitLab([['GET /items', { body: [1] }]]);
    expect(await gitlabCount(gitlab.fetch, 't', 'https://gitlab.com/api/v4/items')).toBeNull();
  });
});

describe('--api-origin', () => {
  afterEach(() => clearApiOrigin());

  test('an HTTP instance is reached at its configured origin', () => {
    configureApiOrigin('http://192.0.2.10');
    expect(location({ host: '192.0.2.10', path: 'team/app' })).toMatchObject({
      api: 'http://192.0.2.10/api/v4',
      webProject: 'http://192.0.2.10/team/app',
    });
    expect(parseRemote('http://192.0.2.10/team/app.git')).toEqual({ host: '192.0.2.10', path: 'team/app' });
  });

  test('an instance under a relative URL root keeps the root out of project paths', () => {
    configureApiOrigin('https://code.example.test:8443/gitlab/');
    const repo = { host: 'code.example.test:8443', path: 'team/app' };
    expect(location(repo).api).toBe('https://code.example.test:8443/gitlab/api/v4');
    expect(parseRemote('https://code.example.test:8443/gitlab/team/app.git')).toEqual(repo);
    expect(parseRemote('https://code.example.test:8443/elsewhere/app.git')).toBeNull();
    expect(
      parseSubjectUrl('https://code.example.test:8443/gitlab/team/app/-/merge_requests/3')
    ).toEqual({ repo, subject: { kind: 'pr', number: 3 } });
  });

  test('other hosts stay on HTTPS', () => {
    expect(location({ host: 'gitlab.com', path: 'group/app' }).api).toBe('https://gitlab.com/api/v4');
  });

  test('may be given once per process', () => {
    configureApiOrigin('http://192.0.2.10');
    expect(() => configureApiOrigin('http://192.0.2.11')).toThrow('once');
  });

  test.each(['ftp://x.test', 'http://u:p@x.test', 'http://x.test/?a=1', 'not a url'])(
    'refuses %s',
    value => {
      expect(() => configureApiOrigin(value)).toThrow();
    }
  );
});
