import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  forgeRequestSchema,
  forgeResponseSchema,
  pluginMetadataSchema,
} from '@archon/forge/operations';
import { gitlabPluginMetadata, handleGitLabOperation } from './operations';
import { runGitLabPlugin } from './plugin';
import { clearApiOrigin } from './api';

let written: string[] = [];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  written = [];
  spy = spyOn(process.stdout, 'write').mockImplementation(((chunk: string, cb?: (e?: Error) => void) => {
    written.push(chunk);
    cb?.();
    return true;
  }) as typeof process.stdout.write);
});
afterEach(() => {
  spy.mockRestore();
  clearApiOrigin();
});

const output = (): unknown => JSON.parse(written.join(''));

describe('metadata', () => {
  test('is valid protocol-1 metadata that advertises every operation the contract defines', async () => {
    expect(await runGitLabPlugin(['metadata'])).toBe(0);
    const metadata = pluginMetadataSchema.parse(output());
    expect(metadata.forge).toBe('gitlab');
    const ops = forgeRequestSchema.options.map(option => option.shape.op.value);
    for (const op of ops) expect(metadata.capabilities).toContain(op);
  });
});

describe('executable protocol', () => {
  test('resolves a remote offline, with no credential', async () => {
    const code = await runGitLabPlugin(
      ['op', 'resolve'],
      async () => JSON.stringify({ operationId: 'r1', op: 'resolve', remote: 'git@gitlab.com:group/sub/app.git' }),
      {}
    );
    expect(code).toBe(0);
    const response = forgeResponseSchema.parse(output());
    expect(response).toMatchObject({
      ok: true,
      result: { value: { kind: 'resolved', forge: 'gitlab', repo: { host: 'gitlab.com', path: 'group/sub/app' } } },
    });
  });

  test('resolves a merge request web URL to its subject', async () => {
    await runGitLabPlugin(
      ['op', 'resolve'],
      async () =>
        JSON.stringify({
          operationId: 'r2',
          op: 'resolve',
          remote: 'https://gitlab.com/group/app/-/merge_requests/12',
          web: true,
        }),
      {}
    );
    expect(forgeResponseSchema.parse(output())).toMatchObject({
      ok: true,
      result: { value: { kind: 'resolved', subject: { kind: 'pr', number: 12 } } },
    });
  });

  test('a remote that names no project resolves to none', async () => {
    await runGitLabPlugin(
      ['op', 'resolve'],
      async () => JSON.stringify({ operationId: 'r3', op: 'resolve', remote: null }),
      {}
    );
    expect(output()).toMatchObject({ ok: true, result: { value: { kind: 'none' } } });
  });

  test('refuses stdin that is not JSON', async () => {
    expect(await runGitLabPlugin(['op', 'resolve'], async () => 'nope', {})).toBe(1);
    expect(output()).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
  });

  test('refuses arguments that do not name the request operation', async () => {
    const code = await runGitLabPlugin(
      ['op', 'pr.view'],
      async () => JSON.stringify({ operationId: 'r4', op: 'resolve', remote: null }),
      {}
    );
    expect(code).toBe(1);
    expect(output()).toMatchObject({ operationId: 'r4', ok: false, error: { kind: 'invalid_request' } });
  });
});

describe('credentials', () => {
  const repo = { host: 'gitlab.com', path: 'group/app' };

  test('a read without a token is no_credential and sends nothing', async () => {
    let sent = 0;
    const response = await handleGitLabOperation(
      { operationId: 'c1', op: 'pr.view', selector: { kind: 'number', ref: { repo, number: 1 } } },
      { token: undefined, fetch: async () => (sent++, new Response('{}')) }
    );
    expect(response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
    expect(sent).toBe(0);
  });

  test('a write without a token is a refusal with mutation evidence', async () => {
    const response = forgeResponseSchema.parse(
      await handleGitLabOperation(
        { operationId: 'c2', op: 'pr.close', ref: { repo, number: 1 } },
        { token: undefined }
      )
    );
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'no_credential' },
      mutation: { op: 'pr.close', outcome: 'refused' },
    });
  });

  test('the token is sent to GitLab and never appears in a response', async () => {
    const token = 'glpat-secret-value';
    let auth = '';
    const response = await handleGitLabOperation(
      { operationId: 'c3', op: 'actor.self', repo },
      {
        token,
        fetch: async (_url, init) => {
          auth = new Headers(init?.headers).get('authorization') ?? '';
          return new Response(JSON.stringify({ message: '401 Unauthorized' }), { status: 401 });
        },
      }
    );
    expect(auth).toBe(`Bearer ${token}`);
    expect(response).toMatchObject({ ok: false, error: { kind: 'authorization' } });
    expect(JSON.stringify(response)).not.toContain(token);
  });
});

test('the advertised capabilities are exactly the dispatcher operations plus capability tokens', () => {
  const ops = new Set(forgeRequestSchema.options.map(option => option.shape.op.value));
  const extra = gitlabPluginMetadata.capabilities.filter(capability => !ops.has(capability as never));
  expect(extra.sort()).toEqual(['pr.view:any-state', 'resolve:subject']);
});

describe('--api-origin argument', () => {
  test('names its own instance: a distinct plugin name claiming only that host', async () => {
    expect(await runGitLabPlugin(['--api-origin=http://198.51.100.7:8929', 'metadata'])).toBe(0);
    const metadata = pluginMetadataSchema.parse(output());
    expect(metadata).toMatchObject({ forge: 'gitlab', name: 'gitlab-198-51-100-7-8929', hosts: ['198.51.100.7:8929'] });
    expect(metadata.capabilities).toEqual(gitlabPluginMetadata.capabilities);
  });

  test('is applied before the operation', async () => {
    const code = await runGitLabPlugin(
      ['--api-origin=http://198.51.100.7:8929', 'op', 'resolve'],
      async () =>
        JSON.stringify({ operationId: 'o1', op: 'resolve', remote: 'http://198.51.100.7:8929/team/app.git' }),
      {}
    );
    expect(code).toBe(0);
    expect(output()).toMatchObject({
      ok: true,
      result: {
        value: {
          kind: 'resolved',
          repo: { host: '198.51.100.7:8929', path: 'team/app' },
          plugin: { name: 'gitlab-198-51-100-7-8929' },
        },
      },
    });
  });

  test('an invalid origin fails with invalid_request', async () => {
    expect(await runGitLabPlugin(['--api-origin=ftp://nope', 'metadata'])).toBe(1);
    expect(output()).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
  });
});
