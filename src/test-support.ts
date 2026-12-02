/**
 * A scripted GitLab for tests: each route answers one method and path, and every call is
 * recorded so a test can assert what was sent. Not shipped: only `*.test.ts` files import it.
 */

import type { Fetch } from './api';

export interface RecordedCall {
  readonly method: string;
  /** Path after `/api/v4`, decoded, such as `/projects/group/app/merge_requests/7`. */
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
  readonly headers: Record<string, string>;
}

export interface Reply {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

/**
 * A route matches `METHOD /path` exactly (after `/api/v4`, decoded) or by a regular expression
 * against the same string. A handler may answer a sequence: an array is consumed one reply per
 * call, and the last reply repeats.
 */
export type Route = readonly [matcher: string | RegExp, reply: Reply | Reply[] | ((call: RecordedCall) => Reply)];

export interface FakeGitLab {
  readonly fetch: Fetch;
  readonly calls: RecordedCall[];
  /** Calls whose method is not GET. */
  writes(): RecordedCall[];
}

export function fakeGitLab(routes: readonly Route[]): FakeGitLab {
  const calls: RecordedCall[] = [];
  const cursors = new Map<number, number>();
  const fetchImpl: Fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = decodeURIComponent(url.pathname.replace(/^\/api\/v4/, ''));
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    } else {
      body = init?.body;
    }
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const call: RecordedCall = { method, path, query: url.searchParams, body, headers };
    calls.push(call);
    const key = `${method} ${path}`;
    const index = routes.findIndex(([matcher]) =>
      typeof matcher === 'string' ? matcher === key : matcher.test(key)
    );
    const route = routes[index];
    if (!route) {
      return new Response(JSON.stringify({ message: `no fake route for ${key}` }), { status: 404 });
    }
    const handler = route[1];
    let reply: Reply;
    if (typeof handler === 'function') reply = handler(call);
    else if (Array.isArray(handler)) {
      const at = cursors.get(index) ?? 0;
      reply = handler[Math.min(at, handler.length - 1)] ?? {};
      cursors.set(index, at + 1);
    } else reply = handler as Reply;
    const status = reply.status ?? 200;
    const payload = status === 204 || reply.body === undefined ? null : JSON.stringify(reply.body);
    return new Response(payload, {
      status,
      headers: { 'content-type': 'application/json', ...(reply.headers ?? {}) },
    });
  };
  return {
    fetch: fetchImpl,
    calls,
    writes: () => calls.filter(call => call.method !== 'GET'),
  };
}

/** A sleep that returns at once, for read-back waits. */
export const noSleep = async (): Promise<void> => {};

export const repo = { host: 'gitlab.com', path: 'group/app' } as const;
