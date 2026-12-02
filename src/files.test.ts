import { describe, expect, test } from 'bun:test';
import {
  forgeResponseSchema,
  type ForgeRequest,
  type ForgeResponse,
  type PluginMetadata,
} from '@archon/forge/operations';
import { GitLabError, type Fetch } from './api';
import {
  REPO_FILE_MAX_BYTES,
  handleGitLabPrFiles,
  handleGitLabRepoFile,
  readMergeRequestFiles,
} from './files';
import { FORGE_PLUGIN_MAX_OUTPUT_BYTES } from '../vendor/forge/src/plugin-process';
import { matchesForgeOperationResponse } from '../vendor/forge/src/response-match';
import { fakeGitLab, repo, type RecordedCall, type Reply, type Route } from './test-support';

const SHA = 'a'.repeat(40);
const MOVED = 'b'.repeat(40);
const PROJECT = '/projects/group/app';
const MR = `${PROJECT}/merge_requests/7`;
const prRef = { repo, number: 7 };
const metadata = {} as PluginMetadata;

function expectContract(request: ForgeRequest, response: ForgeResponse): void {
  expect(forgeResponseSchema.safeParse(response).success).toBe(true);
  expect(matchesForgeOperationResponse(request, response, metadata, 'gitlab.com')).toBe(true);
}

function mergeRequest(extra: Record<string, unknown> = {}) {
  return {
    iid: 7,
    sha: SHA,
    diff_refs: { base_sha: 'd'.repeat(40), head_sha: SHA, start_sha: 'e'.repeat(40) },
    changes_count: '4',
    ...extra,
  };
}

function diff(path: string, extra: Record<string, unknown> = {}) {
  return {
    old_path: path,
    new_path: path,
    a_mode: '100644',
    b_mode: '100644',
    diff: `@@ -1 +1 @@\n-old ${path}\n+new ${path}`,
    collapsed: false,
    too_large: false,
    new_file: false,
    renamed_file: false,
    deleted_file: false,
    generated_file: false,
    ...extra,
  };
}

const request: Extract<ForgeRequest, { op: 'pr.files' }> = {
  operationId: 'op-1',
  op: 'pr.files',
  ref: prRef,
};

async function files(routes: readonly Route[]) {
  const gitlab = fakeGitLab(routes);
  const response = await handleGitLabPrFiles(request, gitlab.fetch, 'secret-token');
  expectContract(request, response);
  if (!response.ok || response.result.op !== 'pr.files') throw new Error('expected pr.files');
  return { value: response.result.value, gitlab };
}

describe('pr.files', () => {
  test('maps added, removed, renamed and modified files, with the head they belong to', async () => {
    const { value, gitlab } = await files([
      [`GET ${MR}`, { body: mergeRequest() }],
      [
        `GET ${MR}/diffs`,
        {
          body: [
            diff('src/new.ts', { new_file: true, diff: '@@ -0,0 +1 @@\n+hello' }),
            diff('src/gone.ts', { deleted_file: true, diff: '@@ -1 +0,0 @@\n-bye' }),
            diff('src/after.ts', {
              old_path: 'src/before.ts',
              renamed_file: true,
              diff: '@@ -1 +1 @@\n-a\n+b',
            }),
            diff('src/same.ts'),
          ],
        },
      ],
    ]);
    expect(value).toEqual({
      ref: prRef,
      head_revision: SHA,
      files: [
        { path: 'src/new.ts', previous_path: null, status: 'added', patch: '@@ -0,0 +1 @@\n+hello' },
        { path: 'src/gone.ts', previous_path: null, status: 'removed', patch: '@@ -1 +0,0 @@\n-bye' },
        {
          path: 'src/after.ts',
          previous_path: 'src/before.ts',
          status: 'renamed',
          patch: '@@ -1 +1 @@\n-a\n+b',
        },
        {
          path: 'src/same.ts',
          previous_path: null,
          status: 'modified',
          patch: '@@ -1 +1 @@\n-old src/same.ts\n+new src/same.ts',
        },
      ],
    });
    expect(gitlab.calls.every(call => call.method === 'GET')).toBe(true);
    expect(gitlab.calls.every(call => call.headers.authorization === 'Bearer secret-token')).toBe(
      true
    );
  });

  test('a file with no hunk, such as a binary or a too-large one, has a null patch', async () => {
    const { value } = await files([
      [`GET ${MR}`, { body: mergeRequest({ changes_count: '3' }) }],
      [
        `GET ${MR}/diffs`,
        {
          body: [
            diff('logo.png', { diff: '' }),
            diff('big.sql', { diff: '', too_large: true }),
            diff('lock.json', { diff: '', collapsed: true, generated_file: true }),
          ],
        },
      ],
    ]);
    expect(value.files.map(file => file.patch)).toEqual([null, null, null]);
    expect(value.files.map(file => file.status)).toEqual(['modified', 'modified', 'modified']);
  });

  test('reads every page of the list', async () => {
    const page = (call: RecordedCall): Reply =>
      call.query.get('page') === '2'
        ? { body: [diff('c.ts'), diff('d.ts')], headers: { 'x-next-page': '' } }
        : { body: [diff('a.ts'), diff('b.ts')], headers: { 'x-next-page': '2' } };
    const { value, gitlab } = await files([
      [`GET ${MR}`, { body: mergeRequest() }],
      [`GET ${MR}/diffs`, page],
    ]);
    expect(value.files.map(file => file.path)).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts']);
    expect(
      gitlab.calls.filter(call => call.path.endsWith('/diffs')).map(call => call.query.get('page'))
    ).toEqual(['1', '2']);
  });

  test('a merge request with no changes lists no files', async () => {
    const { value } = await files([
      [`GET ${MR}`, { body: mergeRequest({ changes_count: '0' }) }],
      [`GET ${MR}/diffs`, { body: [] }],
    ]);
    expect(value.files).toEqual([]);
  });

  test('a list shorter than the merge request changes is refused, not answered', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mergeRequest({ changes_count: '5' }) }],
      [`GET ${MR}/diffs`, { body: [diff('a.ts'), diff('b.ts')] }],
    ]);
    await expect(handleGitLabPrFiles(request, gitlab.fetch, 't')).rejects.toMatchObject({
      detail: {
        kind: 'forge_error',
        message: 'GitLab listed 2 of the 5 files merge request 7 changes',
      },
    });
  });

  test('a merge request GitLab caps at 1000+ files is refused', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mergeRequest({ changes_count: '1000+' }) }],
      [`GET ${MR}/diffs`, { body: [diff('a.ts')] }],
    ]);
    await expect(handleGitLabPrFiles(request, gitlab.fetch, 't')).rejects.toMatchObject({
      detail: { kind: 'forge_error' },
    });
    expect(gitlab.calls.some(call => call.path.endsWith('/diffs'))).toBe(false);
  });

  test.each([[null], [''], [undefined]])(
    'a merge request GitLab has not counted yet (%p) is unavailable, so the host may retry',
    async count => {
      const gitlab = fakeGitLab([
        [`GET ${MR}`, { body: mergeRequest({ changes_count: count }) }],
        [`GET ${MR}/diffs`, { body: [] }],
      ]);
      await expect(handleGitLabPrFiles(request, gitlab.fetch, 't')).rejects.toMatchObject({
        detail: { kind: 'unavailable' },
      });
    }
  );

  test('a head that moved while the list was read is refused', async () => {
    const gitlab = fakeGitLab([
      [
        `GET ${MR}`,
        [{ body: mergeRequest() }, { body: mergeRequest({ sha: MOVED }) }],
      ],
      [`GET ${MR}/diffs`, { body: [diff('a.ts'), diff('b.ts'), diff('c.ts'), diff('d.ts')] }],
    ]);
    await expect(handleGitLabPrFiles(request, gitlab.fetch, 't')).rejects.toMatchObject({
      detail: {
        kind: 'forge_error',
        message: `Merge request 7's head moved from ${SHA} to ${MOVED} while its files were read`,
      },
    });
  });

  test('the head falls back to the diff refs when the sha is absent', async () => {
    const { value } = await files([
      [`GET ${MR}`, { body: mergeRequest({ sha: null, changes_count: '0' }) }],
      [`GET ${MR}/diffs`, { body: [] }],
    ]);
    expect(value.head_revision).toBe(SHA);
  });

  test('a merge request without a head commit is refused', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mergeRequest({ sha: null, diff_refs: null }) }],
    ]);
    await expect(handleGitLabPrFiles(request, gitlab.fetch, 't')).rejects.toBeInstanceOf(GitLabError);
  });

  test('a merge request that does not exist is not_found', async () => {
    const gitlab = fakeGitLab([[`GET ${MR}`, { status: 404, body: { message: '404 Not found' } }]]);
    await expect(readMergeRequestFiles(gitlab.fetch, 't', prRef)).rejects.toMatchObject({
      detail: { kind: 'not_found', status: 404 },
    });
  });

  test('a diff that does not match the documented shape is a forge_error', async () => {
    const gitlab = fakeGitLab([
      [`GET ${MR}`, { body: mergeRequest({ changes_count: '1' }) }],
      [`GET ${MR}/diffs`, { body: [{ new_path: 'a.ts' }] }],
    ]);
    await expect(handleGitLabPrFiles(request, gitlab.fetch, 't')).rejects.toThrow();
  });
});

describe('repo.file', () => {
  const fileRequest = (path = 'src/app.test.ts'): Extract<ForgeRequest, { op: 'repo.file' }> => ({
    operationId: 'op-2',
    op: 'repo.file',
    repo,
    path,
    revision: SHA,
  });

  /** The raw endpoint answers bytes, which the JSON-only fake cannot serve. */
  function serving(answer: Response | ((url: URL) => Response)): {
    fetch: Fetch;
    urls: string[];
    headers: Headers[];
  } {
    const urls: string[] = [];
    const headers: Headers[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      urls.push(url.href);
      headers.push(new Headers(init?.headers));
      return typeof answer === 'function' ? answer(url) : answer;
    };
    return { fetch: fetchImpl, urls, headers };
  }

  async function read(path: string, answer: Response | ((url: URL) => Response)) {
    const served = serving(answer);
    const req = fileRequest(path);
    const response = await handleGitLabRepoFile(req, served.fetch, 'secret-token');
    expectContract(req, response);
    if (!response.ok || response.result.op !== 'repo.file') throw new Error('expected repo.file');
    return { value: response.result.value, served };
  }

  test('returns the file text at the revision', async () => {
    const { value, served } = await read('src/app.test.ts', new Response('test("a", () => {});\n'));
    expect(value).toEqual({
      repo,
      path: 'src/app.test.ts',
      revision: SHA,
      text: 'test("a", () => {});\n',
    });
    // The path is one encoded segment, as GitLab requires, and the revision is the ref.
    expect(served.urls).toEqual([
      `https://gitlab.com/api/v4/projects/group%2Fapp/repository/files/src%2Fapp.test.ts/raw?ref=${SHA}`,
    ]);
    expect(served.headers[0]?.get('authorization')).toBe('Bearer secret-token');
  });

  test('a path with spaces and non-ASCII characters is encoded', async () => {
    const { served } = await read('docs/my file é.md', new Response('x'));
    expect(served.urls[0]).toContain('/repository/files/docs%2Fmy%20file%20%C3%A9.md/raw?ref=');
  });

  test('preserves multibyte text and a byte order mark exactly', async () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('héllo 世界')]);
    const { value } = await read('a.txt', new Response(bytes));
    expect(value.text).toBe('﻿héllo 世界');
  });

  test('an empty file is an empty text', async () => {
    const { value } = await read('empty.txt', new Response(null));
    expect(value.text).toBe('');
  });

  test('a path that is no file at that commit is not_found', async () => {
    const served = serving(new Response('{"message":"404 File Not Found"}', { status: 404 }));
    await expect(handleGitLabRepoFile(fileRequest('src'), served.fetch, 't')).rejects.toMatchObject({
      detail: { kind: 'not_found', status: 404 },
    });
  });

  test('a token without access is an authorization error', async () => {
    const served = serving(new Response('{"message":"403 Forbidden"}', { status: 403 }));
    await expect(handleGitLabRepoFile(fileRequest(), served.fetch, 't')).rejects.toMatchObject({
      detail: { kind: 'authorization', status: 403 },
    });
  });

  test('a file that is not UTF-8 text is refused, not returned mangled', async () => {
    const served = serving(new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff])));
    await expect(handleGitLabRepoFile(fileRequest('logo.png'), served.fetch, 't')).rejects.toMatchObject({
      detail: { kind: 'forge_error', message: `logo.png at ${SHA} is not UTF-8 text` },
    });
  });

  test('a file over the bound is refused while it streams', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(512 * 1024).fill(0x61);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
        if (pulled > 100) controller.close();
      },
    });
    const served = serving(new Response(body));
    await expect(handleGitLabRepoFile(fileRequest(), served.fetch, 't')).rejects.toMatchObject({
      detail: { kind: 'forge_error' },
    });
    // The read stopped near the bound instead of taking the whole body.
    expect(pulled).toBeLessThan(10);
  });

  test('a file whose size GitLab declares over the bound is refused before it is read', async () => {
    const served = serving(
      new Response('tiny', { headers: { 'x-gitlab-size': String(REPO_FILE_MAX_BYTES + 1) } })
    );
    await expect(handleGitLabRepoFile(fileRequest(), served.fetch, 't')).rejects.toMatchObject({
      detail: {
        kind: 'forge_error',
        message: `src/app.test.ts at ${SHA} is larger than the ${String(REPO_FILE_MAX_BYTES)} bytes repo.file returns`,
      },
    });
  });

  test('a file of exactly the bound is returned', async () => {
    const { value } = await read('big.txt', new Response('a'.repeat(REPO_FILE_MAX_BYTES)));
    expect(value.text).toHaveLength(REPO_FILE_MAX_BYTES);
  });

  test('a download cut off mid-body is unavailable', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('connection reset'));
      },
    });
    const served = serving(new Response(body));
    await expect(handleGitLabRepoFile(fileRequest(), served.fetch, 't')).rejects.toMatchObject({
      detail: { kind: 'unavailable' },
    });
  });

  test('the bound leaves room for JSON escaping inside the host plugin output limit', () => {
    // A text byte escapes to at most six (`\u00XX`) in the JSON answer.
    expect(REPO_FILE_MAX_BYTES * 6).toBeLessThanOrEqual(FORGE_PLUGIN_MAX_OUTPUT_BYTES);
  });
});
