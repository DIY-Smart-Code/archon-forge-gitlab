#!/usr/bin/env bun
/**
 * The executable Archon runs: `archon-forge-gitlab metadata` prints the plugin's metadata;
 * `archon-forge-gitlab op <op>` reads one JSON request on stdin and writes one JSON response
 * on stdout. The host passes the selected credential as `ARCHON_FORGE_TOKEN`.
 */
import { forgeRequestSchema, type ForgeResponse } from '@archon/forge/operations';
import { configureApiOrigin } from './api';
import { currentPluginMetadata, handleGitLabOperation } from './operations';

/**
 * Write one JSON document to stdout and wait until the pipe has taken it, so a large response
 * is not cut off when the process exits.
 */
export async function respond(value: unknown): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(value)}\n`, error => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function invalidRequest(operationId: string, message: string): ForgeResponse {
  return { operationId, ok: false, error: { kind: 'invalid_request', message } };
}

/** Leading `--api-origin=<url>` options, which `forge.hosts.<host>.args` places before the operation. */
const API_ORIGIN = '--api-origin=';

export async function runGitLabPlugin(
  argv: readonly string[],
  readStdin: () => Promise<string> = () => Bun.stdin.text(),
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  let args = argv;
  while (args[0]?.startsWith(API_ORIGIN)) {
    try {
      configureApiOrigin(args[0].slice(API_ORIGIN.length));
    } catch (cause) {
      await respond(invalidRequest('invalid', cause instanceof Error ? cause.message : String(cause)));
      return 1;
    }
    args = args.slice(1);
  }
  if (args.length === 1 && args[0] === 'metadata') {
    await respond(currentPluginMetadata());
    return 0;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(await readStdin()) as unknown;
  } catch {
    await respond(invalidRequest('invalid', 'stdin must contain one UTF-8 JSON request'));
    return 1;
  }
  const operationId =
    typeof raw === 'object' &&
    raw !== null &&
    'operationId' in raw &&
    typeof raw.operationId === 'string' &&
    raw.operationId !== ''
      ? raw.operationId
      : 'invalid';
  const request = forgeRequestSchema.safeParse(raw);
  if (!request.success) {
    await respond(invalidRequest(operationId, 'stdin does not match the forge request schema'));
    return 1;
  }
  if (args.length !== 2 || args[0] !== 'op' || args[1] !== request.data.op) {
    await respond(invalidRequest(operationId, `expected executable arguments: op ${request.data.op}`));
    return 1;
  }

  const response = await handleGitLabOperation(request.data, { token: env.ARCHON_FORGE_TOKEN });
  await respond(response);
  return response.ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = await runGitLabPlugin(process.argv.slice(2));
