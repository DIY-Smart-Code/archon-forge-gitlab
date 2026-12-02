/** The GitLab REST v4 boundary shared by every read and write operation of this plugin. */

import { z } from 'zod';
import type { ForgeError } from '@archon/forge/operations';
import { parseRemoteUrl, type RepoRef } from '@archon/forge';

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The wait inside a write's read-back; tests replace it so they do not sleep. */
export type Sleep = (ms: number) => Promise<unknown>;

/** GitLab's maximum `per_page` on list endpoints. */
export const PAGE_LIMIT = 100;

/** The most pages one list read follows, so a runaway collection fails instead of hanging. */
const MAX_PAGES = 100;

export class GitLabError extends Error {
  constructor(
    readonly detail: ForgeError,
    /**
     * Whether GitLab decided against the request rather than losing it. A 4xx is GitLab's
     * own answer, so nothing was written; anything else leaves a submitted write's fate unknown.
     */
    readonly definitiveRefusal = false,
    options?: ErrorOptions
  ) {
    super(detail.message, options);
  }
}

/**
 * A GitLab project path: a namespace of one or more groups, then the project. Every segment is
 * a plain path component; `-` alone is GitLab's separator before routes like `-/merge_requests`
 * and never names a group or project.
 */
export function projectPath(path: string): string | null {
  const trimmed = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  const segments = trimmed.split('/');
  if (segments.length < 2) return null;
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || segment === '-') return null;
    if (!/^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(segment)) return null;
  }
  return segments.join('/');
}

function validateHost(host: string): string {
  let url: URL;
  try {
    url = new URL(`https://${host}`);
  } catch (cause) {
    throw new GitLabError({ kind: 'invalid_request', message: 'GitLab host is not valid' }, true, {
      cause,
    });
  }
  if (url.host.toLowerCase() !== host.toLowerCase() || url.pathname !== '/' || url.username) {
    throw new GitLabError({ kind: 'invalid_request', message: 'GitLab host is not valid' }, true);
  }
  return url.host;
}

/** Where one qualified repository lives: its REST root, its web page and its encoded project id. */
export interface ProjectLocation {
  /** `https://<host>/api/v4` */
  readonly api: string;
  /** `https://<host>` */
  readonly web: string;
  /** The project's web page, `https://<host>/<group>/<project>`. */
  readonly webProject: string;
  /** The URL-encoded full path GitLab accepts wherever an endpoint takes `:id`. */
  readonly id: string;
  /** The full project path, `group/subgroup/project`. */
  readonly path: string;
}

/**
 * Instances not served at `https://<host>`, keyed by their `host[:port]`. Archon passes no API
 * origin to a non-GitHub plugin, so an operator names one with `--api-origin=<url>` in the
 * plugin's `args` under `forge.hosts` in their own Archon config (never repository config).
 * Filled once by the executable's argument parsing, before any operation runs.
 */
const configuredOrigins = new Map<string, string>();

/**
 * Accept `--api-origin=<url>`: an HTTP(S) base URL with an optional path for an instance under a
 * relative URL root, and no credentials, query or fragment. It applies to the repository host
 * equal to the URL's `host[:port]`.
 */
export function configureApiOrigin(value: string): void {
  if (configuredOrigins.size > 0) {
    // One invocation serves one instance: its metadata names and claims that instance alone.
    throw new Error('--api-origin may be given once');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`--api-origin is not a URL: ${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('--api-origin must be an http:// or https:// URL');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('--api-origin must not contain credentials, a query or a fragment');
  }
  const base = `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  configuredOrigins.set(url.host.toLowerCase(), base);
}

/** Forget the configured origin. Only tests call it; the executable configures once per process. */
export function clearApiOrigin(): void {
  configuredOrigins.clear();
}

/** The `host[:port]` the invocation was configured for with `--api-origin`, if any. */
export function configuredHost(): string | undefined {
  return [...configuredOrigins.keys()][0];
}

/** The relative URL root of a configured instance, such as `/gitlab`, or '' for none. */
export function configuredRoot(host: string): string {
  const base = configuredOrigins.get(host.toLowerCase());
  return base ? new URL(base).pathname.replace(/\/+$/, '') : '';
}

/**
 * GitLab is reached at `https://<host>` unless `--api-origin` configured the host otherwise; the
 * API is `<base>/api/v4`.
 */
export function location(repo: RepoRef): ProjectLocation {
  const path = projectPath(repo.path);
  if (!path) {
    throw new GitLabError(
      { kind: 'invalid_request', message: 'GitLab repository path must be <namespace>/<project>' },
      true
    );
  }
  const host = validateHost(repo.host);
  const web = configuredOrigins.get(host.toLowerCase()) ?? `https://${host}`;
  return {
    api: `${web}/api/v4`,
    web,
    webProject: `${web}/${path}`,
    id: encodeURIComponent(path),
    path,
  };
}

/** `https://<host>/api/v4/projects/<id>` followed by `suffix`. */
export function projectUrl(repo: RepoRef, suffix = ''): string {
  const where = location(repo);
  return `${where.api}/projects/${where.id}${suffix}`;
}

function headerRecord(headers: RequestInit['headers']): Record<string, string> {
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return { ...(headers ?? {}) } as Record<string, string>;
}

/** One authenticated GitLab API call, answered with any status or lost in transit. */
export async function gitlabSend(
  fetchImpl: Fetch,
  token: string,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const isForm = typeof FormData !== 'undefined' && init.body instanceof FormData;
  try {
    return await fetchImpl(url, {
      ...init,
      headers: {
        accept: 'application/json',
        // GitLab accepts personal, project and group access tokens and OAuth tokens as Bearer.
        authorization: `Bearer ${token}`,
        ...(init.body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}),
        'user-agent': 'archon-forge-gitlab',
        ...headerRecord(init.headers),
      },
    });
  } catch (cause) {
    throw new GitLabError({ kind: 'unavailable', message: 'GitLab API request failed' }, false, {
      cause,
    });
  }
}

/**
 * One GitLab API call.
 *
 * `acknowledge` runs once GitLab has answered a write with a success status: the moment the
 * write stops being merely submitted and becomes one whose effect must be verified.
 */
export async function gitlabRequest(
  fetchImpl: Fetch,
  token: string,
  url: string,
  init: RequestInit = {},
  acknowledge?: () => void,
  responseMode: 'json' | 'text' | 'empty' = 'json'
): Promise<unknown> {
  const response = await gitlabSend(fetchImpl, token, url, init);
  if (!response.ok) throw await gitlabResponseError(response);
  acknowledge?.();
  if (responseMode === 'empty') return undefined;
  if (responseMode === 'text') return await response.text();
  try {
    return await response.json();
  } catch (cause) {
    throw new GitLabError(
      { kind: 'forge_error', message: 'GitLab API returned invalid JSON' },
      false,
      { cause }
    );
  }
}

/** A read whose response is parsed by `schema`; a mismatch is a `forge_error`. */
export async function gitlabGet<T>(
  fetchImpl: Fetch,
  token: string,
  url: string,
  schema: z.ZodType<T>
): Promise<T> {
  return schema.parse(await gitlabRequest(fetchImpl, token, url));
}

function nonNegativeHeader(response: Response, name: string): number | null {
  const header = response.headers.get(name);
  if (header === null || header === '') return null;
  const value = Number(header);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Read every page of a GitLab list endpoint. GitLab names the next page in `x-next-page`,
 * empty on the last one; `x-total` is returned when GitLab counted the collection, which it
 * skips for very large ones.
 */
export async function gitlabPagesWithTotal<T>(
  fetchImpl: Fetch,
  token: string,
  baseUrl: string,
  readPage: (value: unknown) => readonly T[],
  perPage = PAGE_LIMIT
): Promise<{ values: T[]; total: number | null }> {
  const values: T[] = [];
  let total: number | null = null;
  let page = 1;
  for (let read = 0; read < MAX_PAGES; read++) {
    const separator = baseUrl.includes('?') ? '&' : '?';
    const response = await gitlabSend(
      fetchImpl,
      token,
      `${baseUrl}${separator}per_page=${String(perPage)}&page=${String(page)}`
    );
    if (!response.ok) throw await gitlabResponseError(response);
    total = nonNegativeHeader(response, 'x-total') ?? total;
    let raw: unknown;
    try {
      raw = await response.json();
    } catch (cause) {
      throw new GitLabError(
        { kind: 'forge_error', message: 'GitLab API returned invalid JSON' },
        false,
        { cause }
      );
    }
    const rows = readPage(raw);
    values.push(...rows);
    const next = nonNegativeHeader(response, 'x-next-page');
    if (next !== null) {
      if (next <= page || rows.length === 0) return { values, total };
      page = next;
      continue;
    }
    // No `x-next-page` at all (not merely empty) means a proxy stripped it: fall back to a short page.
    if (response.headers.has('x-next-page') || rows.length < perPage) return { values, total };
    page += 1;
  }
  throw new GitLabError(
    { kind: 'forge_error', message: `GitLab list exceeded ${String(MAX_PAGES)} pages` },
    false
  );
}

/** Read every page of a GitLab list endpoint and discard the total. */
export async function gitlabPages<T>(
  fetchImpl: Fetch,
  token: string,
  baseUrl: string,
  readPage: (value: unknown) => readonly T[],
  perPage = PAGE_LIMIT
): Promise<T[]> {
  return (await gitlabPagesWithTotal(fetchImpl, token, baseUrl, readPage, perPage)).values;
}

/**
 * The count of a list without reading it: one row, then GitLab's `x-total`. Null when GitLab
 * did not count the collection.
 */
export async function gitlabCount(
  fetchImpl: Fetch,
  token: string,
  baseUrl: string
): Promise<number | null> {
  const separator = baseUrl.includes('?') ? '&' : '?';
  const response = await gitlabSend(fetchImpl, token, `${baseUrl}${separator}per_page=1&page=1`);
  if (!response.ok) throw await gitlabResponseError(response);
  await response.body?.cancel();
  return nonNegativeHeader(response, 'x-total');
}

function parseUrlRemote(value: string): RepoRef | null {
  let parsed: ReturnType<typeof parseRemoteUrl>;
  try {
    parsed = parseRemoteUrl(value);
  } catch (cause) {
    throw new GitLabError(
      { kind: 'invalid_request', message: 'GitLab remote is not a valid URL' },
      true,
      { cause }
    );
  }
  const { url, host, pathname } = parsed;
  if (!['http:', 'https:', 'ssh:'].includes(url.protocol)) return null;
  if (url.password !== '' || (url.protocol !== 'ssh:' && url.username !== '')) {
    throw new GitLabError(
      { kind: 'invalid_request', message: 'GitLab remote must not contain credentials' },
      true
    );
  }
  if (value.includes('?') || value.includes('#')) {
    throw new GitLabError(
      { kind: 'invalid_request', message: 'GitLab remote must not contain a query or fragment' },
      true
    );
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\\')) return null;
  // An SSH remote's port belongs to the SSH transport, not the HTTPS API.
  const forgeHost = url.protocol === 'ssh:' ? url.hostname.toLowerCase() : host.toLowerCase();
  // An instance under a relative URL root serves projects below it over HTTP(S).
  const root = url.protocol === 'ssh:' ? '' : configuredRoot(forgeHost);
  if (root && !decoded.startsWith(`${root}/`)) return null;
  const path = projectPath(root ? decoded.slice(root.length) : decoded);
  if (!path) return null;
  return { host: forgeHost, path };
}

/** A git remote, in URL or SCP-like form, as a qualified repository; null when it names none. */
export function parseRemote(remote: string | null): RepoRef | null {
  if (!remote?.trim()) return null;
  const value = remote.trim();
  if (value.includes('://')) return parseUrlRemote(value);
  // Git's SCP-like SSH form. Its optional user is transport identity, discarded here.
  const match = /^(?:[^@/:\s]+@)?([^/:\s]+):(.+)$/.exec(value);
  if (!match?.[1] || !match[2]) return null;
  const path = projectPath(match[2]);
  if (!path) return null;
  return { host: match[1].toLowerCase(), path };
}

/**
 * The GitLab web URL of an issue or merge request: `<project>/-/issues/<n>`,
 * `<project>/-/work_items/<n>` or `<project>/-/merge_requests/<n>`, with an optional trailing
 * tab such as `/diffs`. A query or fragment is ignored; any other URL names no subject.
 */
export function parseSubjectUrl(
  value: string | null
): { repo: RepoRef; subject: { kind: 'issue' | 'pr'; number: number } } | null {
  const trimmed = value?.trim().replace(/[?#].*$/, '') ?? '';
  const match =
    /^(https?:\/\/[^/]+\/.+?)\/-\/(issues|work_items|merge_requests)\/([1-9]\d*)(?:\/[a-z_]+)?\/?$/.exec(
      trimmed
    );
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const repo = parseUrlRemote(match[1]);
  if (!repo) return null;
  return {
    repo,
    subject: { kind: match[2] === 'merge_requests' ? 'pr' : 'issue', number: Number(match[3]) },
  };
}

/** Translate a thrown cause into the wire error a caller can act on. */
export function gitlabErrorDetail(cause: unknown): ForgeError {
  if (cause instanceof GitLabError) return cause.detail;
  if (cause instanceof z.ZodError) {
    return {
      kind: 'forge_error',
      message: `GitLab API response did not match its documented shape: ${cause.issues[0]?.message ?? 'invalid response'}`,
    };
  }
  return { kind: 'forge_error', message: cause instanceof Error ? cause.message : String(cause) };
}

/** GitLab answers a rate limit with 429, or a 403 carrying `retry-after` or `ratelimit-remaining: 0`. */
function rateLimited({ status, headers }: Response): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  return headers.has('retry-after') || headers.get('ratelimit-remaining') === '0';
}

/**
 * The error kind is chosen from the status and documented headers only, never from message
 * text. 405, 406, 409 and 422 are GitLab's refusals of a write the resource's state forbids,
 * such as merging a merge request that cannot merge.
 */
function responseKind(response: Response): ForgeError['kind'] {
  const { status } = response;
  if (rateLimited(response)) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  if (status === 404) return 'not_found';
  if (status === 401 || status === 403) return 'authorization';
  if (status === 405 || status === 406 || status === 409 || status === 422) return 'conflict';
  if (status === 400) return 'invalid_request';
  return 'forge_error';
}

/**
 * GitLab's own `message`/`error` field is included in the error message (truncated) so an
 * operator sees why GitLab refused. It is shown, never parsed to choose behavior.
 */
export async function gitlabResponseError(response: Response): Promise<GitLabError> {
  let reason = '';
  try {
    const text = (await response.text()).slice(0, 2000);
    const body = JSON.parse(text) as { message?: unknown; error?: unknown };
    const detail = body.message ?? body.error;
    if (detail !== undefined) {
      reason = typeof detail === 'string' ? detail : JSON.stringify(detail);
    }
  } catch {
    // A body that is not JSON carries no reason worth showing.
  }
  const suffix = reason ? `: ${reason.slice(0, 300)}` : '';
  return new GitLabError(
    {
      kind: responseKind(response),
      message: `GitLab API request failed with HTTP ${String(response.status)}${suffix}`,
      status: response.status,
    },
    response.status >= 400 && response.status < 500
  );
}
