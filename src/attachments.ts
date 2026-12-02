/**
 * `attachment.put` on GitLab: an image uploaded to the project, so a comment can embed it.
 *
 * GitLab's project upload (`POST /projects/:id/uploads`) stores the file under a random secret
 * and answers with its path. The file is named by the sha256 of its bytes, so no caller-supplied
 * name reaches GitLab. An upload is as visible as the project: anyone who can read the project
 * can open the link, and nothing prunes it.
 *
 * The upload answers with where the file now is, which is the read-back: the answer must name the
 * file that was sent, on the instance that was asked. GitLab offers no read of an upload that
 * every token holding the right to upload may use, so the bytes are not fetched back. Because the
 * secret is random, GitLab cannot tell that it already holds identical bytes: a put always stores
 * a new upload, and `changed` is always true.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ForgeMutationRequest, ForgeResponse } from '@archon/forge/operations';
import { gitlabRequest, location } from './api';
import type { WriteContext } from './lifecycle';
import { applied, unverified } from './mutation-outcome';

type PutRequest = Extract<ForgeMutationRequest, { op: 'attachment.put' }>;

const EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
} satisfies Record<PutRequest['contentType'], string>;

/** `url` is relative to the project (`/uploads/<secret>/<name>`), `full_path` to the instance. */
const uploadSchema = z.looseObject({
  url: z.string().min(1),
  full_path: z.string().min(1),
});

function lastSegment(path: string): string | undefined {
  return path.split('/').at(-1);
}

export async function putAttachment(request: PutRequest, ctx: WriteContext): Promise<ForgeResponse> {
  const where = location(request.repo);
  const bytes = Buffer.from(request.content, 'base64');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const name = `${digest}.${EXTENSIONS[request.contentType]}`;
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: request.contentType }), name);
  ctx.submit('submitted');
  const answer = await gitlabRequest(
    ctx.fetch,
    ctx.token,
    `${where.api}/projects/${where.id}/uploads`,
    { method: 'POST', body: form },
    () => {
      ctx.submit('acknowledged');
    }
  );
  const leaveBehind = `an upload named ${name} may remain in ${request.repo.path}`;
  const upload = uploadSchema.safeParse(answer);
  if (!upload.success || lastSegment(upload.data.url) !== name) {
    return unverified(request, 'GitLab did not answer with the upload it stored', leaveBehind);
  }
  const link = new URL(upload.data.full_path, where.web);
  if (link.origin !== new URL(where.web).origin || lastSegment(link.pathname) !== name) {
    return unverified(request, 'GitLab answered with a link to another file or host', leaveBehind);
  }
  return applied(request, {
    changed: true,
    attachment: {
      url: link.href,
      digest,
      bytes: bytes.byteLength,
      contentType: request.contentType,
    },
  });
}
