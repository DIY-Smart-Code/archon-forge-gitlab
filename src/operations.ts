/** The plugin's metadata and top-level dispatch. */

import {
  PR_VIEW_ANY_STATE,
  RESOLVE_SUBJECT,
  isMutationRequest,
  mutationAttempt,
  mutationTarget,
  type ForgeError,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
  type PluginMetadata,
} from '@archon/forge/operations';
import {
  configuredHost,
  gitlabErrorDetail,
  parseRemote,
  parseSubjectUrl,
  type Fetch,
  type Sleep,
} from './api';
import { handleGitLabChecksCommit, handleGitLabChecksLogs, handleGitLabChecksState } from './checks';
import { handleGitLabWorkItemComments } from './comments';
import {
  handleGitLabActorSelf,
  handleGitLabWorkItemLabelAdded,
  handleGitLabWorkItemOpened,
} from './events';
import { handleGitLabPrFiles, handleGitLabRepoFile } from './files';
import { handleGitLabMutation } from './lifecycle';
import { handleGitLabPrMergeState } from './merge-state';
import { handleGitLabPrView } from './pull-requests';
import { handleGitLabRepoOverview } from './repo-overview';
import { handleGitLabPrReviews, handleGitLabPrThreads } from './reviews';
import { handleGitLabWorkItemSearch } from './search';
import {
  handleGitLabRepoLabelsList,
  handleGitLabWorkItemList,
  handleGitLabWorkItemView,
} from './workitems';

export const gitlabPluginMetadata = {
  protocol: 1,
  name: 'gitlab',
  version: '1',
  forge: 'gitlab',
  hosts: ['gitlab.com'],
  capabilities: [
    'resolve',
    RESOLVE_SUBJECT,
    'checks.state',
    'checks.commit',
    'checks.logs',
    'checks.rerun',
    'workitem.view',
    'workitem.comments',
    'workitem.create',
    'workitem.close',
    'workitem.labels.set',
    'workitem.label.add',
    'workitem.label.remove',
    'workitem.assignee.add',
    'workitem.assignee.remove',
    'workitem.comment.upsert',
    'workitem.edit-body',
    'workitem.list',
    'workitem.label.added',
    'workitem.opened',
    'workitem.search',
    'repo.labels.list',
    'repo.label.ensure',
    'repo.file',
    'repo.overview',
    'pr.view',
    PR_VIEW_ANY_STATE,
    'pr.create',
    'pr.edit-body',
    'pr.ready',
    'pr.draft',
    'pr.close',
    'pr.merge',
    'pr.merge-state',
    'pr.reviews',
    'pr.threads',
    'pr.thread.reply',
    'pr.thread.resolve',
    'pr.review.submit',
    'pr.files',
    'comment.upsert',
    'attachment.put',
    'actor.self',
  ],
  display: { name: 'GitLab' },
  mutationConditions: { 'pr.merge': ['head'] },
  token_env: ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN'],
  remedies: {
    unsupported_op:
      '`archon plugin update DIY-Smart-Code/archon-forge-gitlab` installs the latest released ' +
      'GitLab plugin, which may not support this operation either.',
    no_credential:
      "Set `GITLAB_TOKEN` to a GitLab access token with the `api` scope in Archon's env file " +
      '(`~/.archon/.env`, `ARCHON_HOME/.env` when configured, or `/.archon/.env` in Docker), ' +
      'or name another variable with `token_env` under `forge.hosts` in `~/.archon/config.yaml`.',
  },
} satisfies PluginMetadata;

/**
 * The metadata this invocation reports. With `--api-origin`, the invocation serves one
 * self-managed instance: Archon discovers it beside any plain install of the same binary, so it
 * takes its own name (`gitlab-<host>`) and claims only that host, never `gitlab.com`. Archon
 * refuses two plugins with one name or one host claim.
 */
export function currentPluginMetadata(): PluginMetadata {
  const host = configuredHost();
  if (!host) return gitlabPluginMetadata;
  return {
    ...gitlabPluginMetadata,
    name: `gitlab-${host.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`,
    hosts: [host],
  };
}

export interface GitLabOperationOptions {
  readonly token: string | undefined;
  readonly fetch?: Fetch;
  /** The wait inside a write's read-back; tests replace it so they do not sleep. */
  readonly sleep?: Sleep;
}

function failure(operationId: string, error: ForgeError): ForgeResponse {
  return { operationId, ok: false, error };
}

type ReadOp = Exclude<ForgeRequest['op'], 'resolve' | ForgeMutationRequest['op']>;
type ReadHandler<Op extends ReadOp> = (
  request: Extract<ForgeRequest, { op: Op }>,
  fetchImpl: Fetch,
  token: string
) => Promise<ForgeResponse>;

const readHandlers: { [Op in ReadOp]: ReadHandler<Op> } = {
  'actor.self': handleGitLabActorSelf,
  'workitem.opened': handleGitLabWorkItemOpened,
  'workitem.label.added': handleGitLabWorkItemLabelAdded,
  'workitem.view': handleGitLabWorkItemView,
  'workitem.list': handleGitLabWorkItemList,
  'workitem.search': handleGitLabWorkItemSearch,
  'workitem.comments': handleGitLabWorkItemComments,
  'repo.labels.list': handleGitLabRepoLabelsList,
  'repo.overview': handleGitLabRepoOverview,
  'pr.view': handleGitLabPrView,
  'pr.reviews': handleGitLabPrReviews,
  'pr.threads': handleGitLabPrThreads,
  'pr.merge-state': handleGitLabPrMergeState,
  'pr.files': handleGitLabPrFiles,
  'repo.file': handleGitLabRepoFile,
  'checks.state': handleGitLabChecksState,
  'checks.commit': handleGitLabChecksCommit,
  'checks.logs': handleGitLabChecksLogs,
};

type ResolveValue = Extract<Extract<ForgeResponse, { ok: true }>['result'], { op: 'resolve' }>['value'];

/**
 * Resolution is offline: it parses the remote or URL and claims it for GitLab. The host only
 * routes a remote here when its host is `gitlab.com` or mapped to this plugin in `forge.hosts`.
 */
function resolveGitLab(remote: string | null, web: boolean): ResolveValue {
  const subject = web ? parseSubjectUrl(remote) : null;
  const repo = web ? subject?.repo : parseRemote(remote);
  if (!repo) return { kind: 'none', forge: 'none' };
  const plugin = currentPluginMetadata();
  const resolved = {
    kind: 'resolved' as const,
    forge: 'gitlab',
    repo,
    plugin: { name: plugin.name, version: plugin.version },
  };
  return subject ? { ...resolved, subject: subject.subject } : resolved;
}

export async function handleGitLabOperation(
  request: ForgeRequest,
  options: GitLabOperationOptions
): Promise<ForgeResponse> {
  try {
    if (request.op === 'resolve') {
      return {
        operationId: request.operationId,
        ok: true,
        result: { op: 'resolve', value: resolveGitLab(request.remote, request.web === true) },
      };
    }

    if (!options.token) {
      const error = {
        kind: 'no_credential' as const,
        message: 'ARCHON_FORGE_TOKEN is required for GitLab operations',
      };
      return isMutationRequest(request)
        ? {
            operationId: request.operationId,
            ok: false,
            error,
            mutation: {
              op: request.op,
              target: mutationTarget(request),
              outcome: 'refused',
              ...mutationAttempt(request),
            },
          }
        : failure(request.operationId, error);
    }

    const fetchImpl = options.fetch ?? globalThis.fetch;
    const sleep = options.sleep ?? Bun.sleep;
    if (isMutationRequest(request)) {
      return await handleGitLabMutation(request, fetchImpl, options.token, sleep);
    }
    const read = readHandlers[request.op] as ReadHandler<ReadOp>;
    return await read(request, fetchImpl, options.token);
  } catch (cause) {
    return failure(request.operationId, gitlabErrorDetail(cause));
  }
}
