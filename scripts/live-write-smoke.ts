/**
 * Runs every write operation, and the reads that verify them, against a real GitLab project.
 * IT WRITES: use a test project. Everything it makes is on fresh `archon-smoke-<run>` branches;
 * its merge lands on a scratch base branch, never the default branch. Issues, labels, notes and
 * uploads it creates stay behind, named with the run id.
 *
 *   GITLAB_TOKEN=... bun run scripts/live-write-smoke.ts <host> <group/project> [--api-origin=<url>]
 */
import { forgeRequestSchema, forgeResponseSchema, type ForgeResponse } from '@archon/forge/operations';
import { configureApiOrigin, location } from '../src/api';
import { handleGitLabOperation } from '../src/operations';

const [host, path] = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
const origin = process.argv.find(arg => arg.startsWith('--api-origin='))?.slice('--api-origin='.length);
const token = process.env.GITLAB_TOKEN;
if (!host || !path || !token) {
  console.error('usage: GITLAB_TOKEN=... bun run scripts/live-write-smoke.ts <host> <group/project> [--api-origin=<url>]');
  process.exit(2);
}
if (origin) configureApiOrigin(origin);
const repo = { host, path };
const where = location(repo);
const projectApi = `${where.api}/projects/${where.id}`;
const run = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);

async function api(method: string, suffix: string, body?: unknown): Promise<any> {
  const response = await fetch(`${projectApi}${suffix}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${suffix} -> ${response.status} ${await response.text()}`);
  return response.status === 204 ? null : response.json();
}

let failures = 0;
let step = 0;
type Expect = { ok: true; changed?: boolean } | { ok: false; outcome?: string; kind?: string };

async function call(label: string, raw: Record<string, unknown>, expect: Expect): Promise<any> {
  step++;
  const request = forgeRequestSchema.parse({ operationId: `smoke-${run}-${String(step)}`, ...raw });
  const response: ForgeResponse = await handleGitLabOperation(request, { token });
  const parsed = forgeResponseSchema.safeParse(response);
  const r = response as any;
  const got = r.ok
    ? `ok${r.result?.value?.changed === undefined ? '' : ` changed=${String(r.result.value.changed)}`}`
    : `fail ${r.error.kind}${r.mutation ? ` outcome=${r.mutation.outcome}` : ''}: ${r.error.message}`;
  let pass = parsed.success && r.ok === expect.ok;
  if (pass && expect.ok && expect.changed !== undefined) pass = r.result.value.changed === expect.changed;
  if (pass && !expect.ok && expect.outcome) pass = r.mutation?.outcome === expect.outcome;
  if (pass && !expect.ok && expect.kind) pass = r.error.kind === expect.kind;
  if (!parsed.success) console.log(`   schema: ${parsed.error.issues.slice(0, 2).map(i => `${i.path.join('.')} ${i.message}`).join('; ')}`);
  if (!pass) failures++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label.padEnd(40)} ${got.slice(0, 220)}`);
  return r.ok ? r.result.value : null;
}

// ---- setup outside the plugin: a scratch base branch and a head branch with one commit
const project = await api('GET', '');
const base = `archon-smoke-${run}-base`;
const head = `archon-smoke-${run}`;
await api('POST', `/repository/branches?branch=${base}&ref=${encodeURIComponent(project.default_branch)}`);
const commit = await api('POST', '/repository/commits', {
  branch: head,
  start_branch: base,
  commit_message: `archon smoke ${run}`,
  actions: [{ action: 'create', file_path: `archon-smoke/${run}.md`, content: 'line one\nline two\nline three\n' }],
});
console.log(`setup: ${base} <- ${head} @ ${commit.id.slice(0, 10)}\n`);

// ---- merge requests
const created = await call('pr.create (draft)', {
  op: 'pr.create', repo, headRepo: repo, head, headRevision: commit.id, base,
  title: `Archon smoke ${run}`, body: 'Smoke body\n', draft: true,
}, { ok: true });
const number = created?.pr?.number as number;
const ref = { repo, number };
// The caller decides whether a branch has an MR (an open-head pr.view); a second create is refused.
await call('pr.create again (same head) refused', {
  op: 'pr.create', repo, headRepo: repo, head, headRevision: commit.id, base,
  title: `Archon smoke ${run}`, body: 'Smoke body\n', draft: true,
}, { ok: false, outcome: 'refused', kind: 'conflict' });
await call('pr.view by number', { op: 'pr.view', selector: { kind: 'number', ref } }, { ok: true });
await call('pr.view by head', { op: 'pr.view', selector: { kind: 'head', repo, headRepo: repo, head } }, { ok: true });
await call('pr.ready', { op: 'pr.ready', ref }, { ok: true, changed: true });
await call('pr.ready again', { op: 'pr.ready', ref }, { ok: true, changed: false });
await call('pr.draft', { op: 'pr.draft', ref }, { ok: true, changed: true });
await call('pr.ready (back)', { op: 'pr.ready', ref }, { ok: true, changed: true });
await call('pr.edit-body (trailing newline)', { op: 'pr.edit-body', ref, body: `Edited ${run}\n\n- a\n- b\n` }, { ok: true, changed: true });
await call('pr.edit-body same body', { op: 'pr.edit-body', ref, body: `Edited ${run}\n\n- a\n- b\n` }, { ok: true, changed: false });
await call('pr.edit-body /merge refused', { op: 'pr.edit-body', ref, body: 'Notes\n/merge\n' }, { ok: false, outcome: 'refused' });

// ---- comments
const marker = `<!-- archon-smoke ${run} -->`;
await call('comment.upsert create', { op: 'comment.upsert', ref, marker, body: `${marker}\nfirst` }, { ok: true, changed: true });
await call('comment.upsert edit', { op: 'comment.upsert', ref, marker, body: `${marker}\nsecond` }, { ok: true, changed: true });
await call('comment.upsert same', { op: 'comment.upsert', ref, marker, body: `${marker}\nsecond` }, { ok: true, changed: false });

// ---- labels
const label = `archon-smoke-${run}`;
await call('repo.label.ensure create', { op: 'repo.label.ensure', repo, name: label, color: '1f75cb', description: 'smoke' }, { ok: true, changed: true });
await call('repo.label.ensure again', { op: 'repo.label.ensure', repo, name: label, color: '1f75cb', description: 'smoke' }, { ok: true, changed: false });
await call('workitem.label.add on MR', { op: 'workitem.label.add', subject: { kind: 'pr', ref }, name: label }, { ok: true, changed: true });
await call('workitem.label.added on MR', { op: 'workitem.label.added', subject: { kind: 'pr', ref }, name: label }, { ok: true });
await call('workitem.list by label', { op: 'workitem.list', repo, label }, { ok: true });
await call('workitem.label.remove on MR', { op: 'workitem.label.remove', subject: { kind: 'pr', ref }, name: label }, { ok: true, changed: true });

// ---- issues
const issueMarker = `<!-- archon-smoke-issue ${run} -->`;
const issueBody = `${issueMarker}\nCreated by the archon-forge-gitlab smoke test.\n`;
const issue = await call('workitem.create', { op: 'workitem.create', repo, title: `Archon smoke issue ${run}`, body: issueBody, marker: issueMarker }, { ok: true, changed: true });
const issueRef = { repo, number: issue?.workitem?.ref?.number as number };
await call('workitem.create again (same marker)', { op: 'workitem.create', repo, title: `Archon smoke issue ${run}`, body: issueBody, marker: issueMarker }, { ok: true, changed: false });
await call('workitem.view', { op: 'workitem.view', ref: issueRef }, { ok: true });
await call('workitem.edit-body', { op: 'workitem.edit-body', ref: issueRef, body: `${issueMarker}\nEdited.\n` }, { ok: true, changed: true });
await call('workitem.labels.set', { op: 'workitem.labels.set', ref: issueRef, labels: [label] }, { ok: true, changed: true });
const me = await call('actor.self', { op: 'actor.self', repo }, { ok: true });
await call('workitem.assignee.add', { op: 'workitem.assignee.add', ref: issueRef, login: me?.login ?? 'root' }, { ok: true, changed: true });
await call('workitem.assignee.remove', { op: 'workitem.assignee.remove', ref: issueRef, login: me?.login ?? 'root' }, { ok: true, changed: true });
await call('workitem.comment.upsert', { op: 'workitem.comment.upsert', subject: { kind: 'issue', ref: issueRef }, marker, body: `${marker}\non the issue` }, { ok: true, changed: true });
await call('workitem.comments', { op: 'workitem.comments', subject: { kind: 'issue', ref: issueRef } }, { ok: true });
await call('workitem.search', { op: 'workitem.search', repo, text: `smoke issue ${run}`, state: 'any' }, { ok: true });
await call('workitem.close duplicate refused', { op: 'workitem.close', ref: issueRef, reason: 'duplicate' }, { ok: false, outcome: 'refused' });
await call('workitem.close completed', { op: 'workitem.close', ref: issueRef, reason: 'completed' }, { ok: true, changed: true });
await call('workitem.close completed again', { op: 'workitem.close', ref: issueRef, reason: 'completed' }, { ok: true, changed: false });

// ---- upload (a 1x1 PNG)
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
await call('attachment.put', { op: 'attachment.put', repo, contentType: 'image/png', content: png }, { ok: true });

// ---- reviews and threads
await call('pr.files', { op: 'pr.files', ref }, { ok: true });
await call('pr.review.submit (inline)', {
  op: 'pr.review.submit', ref, commit: commit.id, key: `smoke-${run}`, summary: 'Smoke review summary',
  comments: [{ path: `archon-smoke/${run}.md`, line: 2, body: 'Inline smoke comment' }],
}, { ok: true });
await call('pr.review.submit again (same key)', {
  op: 'pr.review.submit', ref, commit: commit.id, key: `smoke-${run}`, summary: 'Smoke review summary',
  comments: [{ path: `archon-smoke/${run}.md`, line: 2, body: 'Inline smoke comment' }],
}, { ok: true, changed: false });
const threads = await call('pr.threads', { op: 'pr.threads', ref }, { ok: true });
const thread = threads?.threads?.find((t: any) => !t.resolved)?.id as string | undefined;
if (thread) {
  await call('pr.thread.reply', { op: 'pr.thread.reply', ref, thread, body: 'Smoke reply' }, { ok: true });
  await call('pr.thread.resolve', { op: 'pr.thread.resolve', ref, thread }, { ok: true, changed: true });
  await call('pr.thread.resolve again', { op: 'pr.thread.resolve', ref, thread }, { ok: true, changed: false });
} else {
  failures++;
  console.log('FAIL  pr.threads returned no unresolved thread from the inline review');
}
await call('pr.reviews', { op: 'pr.reviews', ref }, { ok: true });

// ---- checks (the project may have no pipeline; these must still answer)
await call('checks.state', { op: 'checks.state', ref }, { ok: true });
await call('checks.commit', { op: 'checks.commit', repo, at: { kind: 'revision', revision: commit.id } }, { ok: true });
await call('pr.merge-state', { op: 'pr.merge-state', ref }, { ok: true });

// ---- merge
await call('pr.merge stale head refused', {
  op: 'pr.merge', ref, method: 'merge', conditions: { head: '0'.repeat(40) },
}, { ok: false, outcome: 'refused' });
await call('pr.merge base condition refused', {
  op: 'pr.merge', ref, method: 'merge', conditions: { head: commit.id, base: '0'.repeat(40) },
}, { ok: false, outcome: 'refused' });
await call('pr.merge (merge, pinned head)', { op: 'pr.merge', ref, method: 'merge', conditions: { head: commit.id } }, { ok: true });
await call('pr.merge again (already merged)', { op: 'pr.merge', ref, method: 'merge', conditions: { head: commit.id } }, { ok: false, outcome: 'refused' });
await call('pr.view merged', { op: 'pr.view', selector: { kind: 'number', ref } }, { ok: true });

// ---- close a second MR
const head2 = `${head}-close`;
const commit2 = await api('POST', '/repository/commits', {
  branch: head2, start_branch: base, commit_message: `archon smoke close ${run}`,
  actions: [{ action: 'create', file_path: `archon-smoke/${run}-close.md`, content: 'x\n' }],
});
const second = await call('pr.create (to close)', {
  op: 'pr.create', repo, headRepo: repo, head: head2, headRevision: commit2.id, base,
  title: `Archon smoke close ${run}`, body: 'to close', draft: false,
}, { ok: true });
const ref2 = { repo, number: second?.pr?.number as number };
await call('pr.close', { op: 'pr.close', ref: ref2 }, { ok: true, changed: true });
await call('pr.close again', { op: 'pr.close', ref: ref2 }, { ok: true, changed: false });

await call('repo.overview', { op: 'repo.overview', repo, since: new Date(Date.now() - 86_400_000).toISOString() }, { ok: true });

console.log(`\n${failures === 0 ? 'all passed' : `${String(failures)} failed`} (${String(step)} operations). Left behind: branches ${base}, ${head}, ${head2}; label ${label}; issue #${String(issueRef.number)}; MRs !${String(number)} (merged into ${base}) and !${String(ref2.number)} (closed).`);
process.exit(failures === 0 ? 0 : 1);
