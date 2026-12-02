import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  forgeResponseSchema,
  type ForgeMutationRequest,
  type ForgeResponse,
  type PluginMetadata,
} from '@archon/forge/operations';
import { GitLabError, type Fetch } from './api';
import { putAttachment } from './attachments';
import { handleGitLabMutation, type WriteContext } from './lifecycle';
import { matchesForgeOperationResponse } from '../vendor/forge/src/response-match';
import { fakeGitLab, noSleep, repo, type Route } from './test-support';

const metadata = {} as PluginMetadata;
const UPLOADS = 'POST /projects/group/app/uploads';

// An image's first bytes; the plugin stores what it is given and never looks inside.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function putRequest(
  bytes: Buffer = PNG,
  contentType: Extract<ForgeMutationRequest, { op: 'attachment.put' }>['contentType'] = 'image/png'
): Extract<ForgeMutationRequest, { op: 'attachment.put' }> {
  return {
    operationId: 'op-1',
    op: 'attachment.put',
    repo,
    contentType,
    content: bytes.toString('base64'),
  };
}

/** What GitLab answers an upload with; `name` is the stored file's name. */
function upload(name: string, secret = '66dbcd21ec5d24ed6ea225176098d52b') {
  return {
    id: 5,
    alt: name.split('.')[0],
    url: `/uploads/${secret}/${name}`,
    full_path: `/-/project/1234/uploads/${secret}/${name}`,
    markdown: `![${name}](/uploads/${secret}/${name})`,
  };
}

function context(routes: readonly Route[]) {
  const gitlab = fakeGitLab(routes);
  const phases: string[] = [];
  const ctx: WriteContext = {
    fetch: gitlab.fetch,
    token: 'secret-token',
    sleep: noSleep,
    submit: phase => {
      phases.push(phase);
    },
  };
  return { gitlab, phases, ctx };
}

function expectContract(request: ForgeMutationRequest, response: ForgeResponse): void {
  expect(forgeResponseSchema.safeParse(response).success).toBe(true);
  expect(matchesForgeOperationResponse(request, response, metadata, 'gitlab.com')).toBe(true);
}

describe('attachment.put', () => {
  test('uploads the image under a name made from its digest and returns where it is', async () => {
    const digest = digestOf(PNG);
    const { gitlab, phases, ctx } = context([[UPLOADS, { status: 201, body: upload(`${digest}.png`) }]]);
    const request = putRequest();
    const response = await putAttachment(request, ctx);
    expectContract(request, response);
    expect(response).toEqual({
      operationId: 'op-1',
      ok: true,
      result: {
        op: 'attachment.put',
        value: {
          target: repo,
          outcome: 'applied',
          changed: true,
          attachment: {
            url: `https://gitlab.com/-/project/1234/uploads/66dbcd21ec5d24ed6ea225176098d52b/${digest}.png`,
            digest,
            bytes: PNG.byteLength,
            contentType: 'image/png',
          },
        },
      },
    });
    expect(phases).toEqual(['submitted', 'acknowledged']);
    expect(gitlab.writes()).toHaveLength(1);
    const call = gitlab.writes()[0];
    expect(call?.headers.authorization).toBe('Bearer secret-token');
    // A multipart body: the content type is left for fetch to set with its boundary.
    expect(call?.headers['content-type']).toBeUndefined();
    const file = (call?.body as FormData).get('file');
    expect(file).toBeInstanceOf(Blob);
    expect((file as File).name).toBe(`${digest}.png`);
    expect((file as File).type).toBe('image/png');
    expect(Buffer.from(await (file as File).arrayBuffer()).equals(PNG)).toBe(true);
  });

  test.each([
    ['image/jpeg', 'jpg'],
    ['image/gif', 'gif'],
    ['image/webp', 'webp'],
  ] as const)('a %s image is stored as .%s', async (contentType, extension) => {
    const bytes = Buffer.from(`not really a ${contentType}`);
    const name = `${digestOf(bytes)}.${extension}`;
    const { gitlab, ctx } = context([[UPLOADS, { status: 201, body: upload(name) }]]);
    const request = putRequest(bytes, contentType);
    const response = await putAttachment(request, ctx);
    expectContract(request, response);
    expect(response.ok).toBe(true);
    expect(((gitlab.writes()[0]?.body as FormData).get('file') as File).name).toBe(name);
  });

  test('no name from the caller reaches GitLab: the same bytes always get the same name', async () => {
    const { gitlab, ctx } = context([
      [UPLOADS, call => ({ status: 201, body: upload(((call.body as FormData).get('file') as File).name) })],
    ]);
    await putAttachment(putRequest(), ctx);
    await putAttachment(putRequest(), ctx);
    const names = gitlab.writes().map(call => ((call.body as FormData).get('file') as File).name);
    expect(names[0]).toBe(names[1]);
  });

  test('putting the same bytes again stores a new upload, since GitLab cannot recognise it', async () => {
    const digest = digestOf(PNG);
    const { gitlab, ctx } = context([
      [
        UPLOADS,
        [
          { status: 201, body: upload(`${digest}.png`, 'a'.repeat(32)) },
          { status: 201, body: upload(`${digest}.png`, 'b'.repeat(32)) },
        ],
      ],
    ]);
    const first = await putAttachment(putRequest(), ctx);
    const second = await putAttachment(putRequest(), ctx);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    const urls = [first, second].map(response =>
      response.result.op === 'attachment.put' ? response.result.value.attachment.url : ''
    );
    expect(urls[0]).not.toBe(urls[1]);
    for (const response of [first, second]) {
      expect(response.result.op === 'attachment.put' && response.result.value.changed).toBe(true);
    }
    expect(gitlab.writes()).toHaveLength(2);
  });

  test('a self-managed instance with a port gets a link on its own origin', async () => {
    const digest = digestOf(PNG);
    const { ctx } = context([
      [UPLOADS, { status: 201, body: upload(`${digest}.png`) }],
    ]);
    const response = await putAttachment(
      { ...putRequest(), repo: { host: 'gitlab.example.com:8443', path: 'group/app' } },
      ctx
    );
    // The fake answers the request whatever its host; the link is built from the asked instance.
    expect(response.ok && response.result.op === 'attachment.put' && response.result.value.attachment.url).toBe(
      `https://gitlab.example.com:8443/-/project/1234/uploads/66dbcd21ec5d24ed6ea225176098d52b/${digest}.png`
    );
  });

  describe('read-back', () => {
    test('an answer that names another file is a verification failure', async () => {
      const { phases, ctx } = context([[UPLOADS, { status: 201, body: upload('other.png') }]]);
      const request = putRequest();
      const response = await putAttachment(request, ctx);
      expectContract(request, response);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'invalid_response' },
        mutation: {
          op: 'attachment.put',
          target: repo,
          outcome: 'verification_failed',
          leaveBehind: `an upload named ${digestOf(PNG)}.png may remain in group/app`,
        },
      });
      expect(phases).toEqual(['submitted', 'acknowledged']);
    });

    test('an answer without the upload paths is a verification failure', async () => {
      const { ctx } = context([[UPLOADS, { status: 201, body: { message: 'created' } }]]);
      const response = await putAttachment(putRequest(), ctx);
      expect(response).toMatchObject({
        ok: false,
        mutation: { outcome: 'verification_failed' },
      });
    });

    test('a link to another host is a verification failure', async () => {
      const digest = digestOf(PNG);
      const { ctx } = context([
        [
          UPLOADS,
          {
            status: 201,
            body: { ...upload(`${digest}.png`), full_path: `https://evil.example/uploads/x/${digest}.png` },
          },
        ],
      ]);
      const response = await putAttachment(putRequest(), ctx);
      expect(response).toMatchObject({
        ok: false,
        error: { message: 'GitLab answered with a link to another file or host' },
        mutation: { outcome: 'verification_failed' },
      });
    });

    test('a full path that names another file is a verification failure', async () => {
      const digest = digestOf(PNG);
      const { ctx } = context([
        [
          UPLOADS,
          {
            status: 201,
            body: { ...upload(`${digest}.png`), full_path: '/-/project/1234/uploads/x/other.png' },
          },
        ],
      ]);
      const response = await putAttachment(putRequest(), ctx);
      expect(response).toMatchObject({ ok: false, mutation: { outcome: 'verification_failed' } });
    });
  });

  describe('through the write dispatcher', () => {
    async function dispatch(fetchImpl: Fetch, request = putRequest()) {
      const response = await handleGitLabMutation(request, fetchImpl, 'secret-token', noSleep);
      expectContract(request, response);
      return response;
    }

    test('an upload GitLab refuses is refused: nothing was stored', async () => {
      const gitlab = fakeGitLab([[UPLOADS, { status: 403, body: { message: '403 Forbidden' } }]]);
      const response = await dispatch(gitlab.fetch);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'authorization', status: 403 },
        mutation: { op: 'attachment.put', target: repo, outcome: 'refused' },
      });
    });

    test('an upload rate limited is refused', async () => {
      const gitlab = fakeGitLab([
        [UPLOADS, { status: 429, body: { message: 'Retry later' }, headers: { 'retry-after': '60' } }],
      ]);
      const response = await dispatch(gitlab.fetch);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'rate_limited' },
        mutation: { outcome: 'refused' },
      });
    });

    test('a request GitLab never answered leaves the outcome unknown', async () => {
      const lost: Fetch = () => Promise.reject(new Error('socket closed'));
      const response = await dispatch(lost);
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'unavailable' },
        mutation: { outcome: 'outcome_unknown' },
      });
    });

    test('a server error leaves the outcome unknown, as the upload may have been stored', async () => {
      const gitlab = fakeGitLab([[UPLOADS, { status: 502, body: { message: 'bad gateway' } }]]);
      const response = await dispatch(gitlab.fetch);
      expect(response).toMatchObject({ ok: false, mutation: { outcome: 'outcome_unknown' } });
    });

    test('an invalid repository path is refused before anything is sent', async () => {
      const gitlab = fakeGitLab([]);
      const response = await dispatch(gitlab.fetch, { ...putRequest(), repo: { host: 'gitlab.com', path: 'app' } });
      expect(response).toMatchObject({
        ok: false,
        error: { kind: 'invalid_request' },
        mutation: { outcome: 'refused' },
      });
      expect(gitlab.calls).toEqual([]);
    });

    test('an upload that succeeds is applied through the dispatcher', async () => {
      const digest = digestOf(PNG);
      const gitlab = fakeGitLab([[UPLOADS, { status: 201, body: upload(`${digest}.png`) }]]);
      const response = await dispatch(gitlab.fetch);
      expect(response).toMatchObject({
        ok: true,
        result: { op: 'attachment.put', value: { outcome: 'applied', changed: true } },
      });
    });
  });

  test('a refusal is a GitLabError that decided against the request', async () => {
    const { phases, ctx } = context([[UPLOADS, { status: 403, body: { message: '403 Forbidden' } }]]);
    const failure = await putAttachment(putRequest(), ctx).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(GitLabError);
    expect((failure as GitLabError).definitiveRefusal).toBe(true);
    // The write was sent but never acknowledged.
    expect(phases).toEqual(['submitted']);
  });
});
