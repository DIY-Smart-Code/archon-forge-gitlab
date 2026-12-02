# archon-forge-gitlab

A [forge plugin](https://archon.diy/guides/publishing-plugins/) that lets
[Archon](https://github.com/coleam00/Archon) workflows work on **GitLab**: gitlab.com and
self-managed instances. Workflows, scripts and the SDLC pack reach it through `archon forge <op>`,
exactly as they reach GitHub through Archon's GitHub plugin.

It implements every operation of Archon's forge contract (protocol 1, Archon v0.18.0), against
the GitLab REST v4 API:

| Area | Operations |
| --- | --- |
| Resolve | `resolve` (git remotes and MR/issue web URLs, nested groups, SSH and HTTPS) |
| Merge requests | `pr.view` (by number, or by head branch, open or any state), `pr.create`, `pr.edit-body`, `pr.ready`, `pr.draft`, `pr.close`, `pr.merge` (pinned to the approved head), `pr.merge-state`, `pr.files` |
| Reviews | `pr.reviews` (approvals, reviewer states, review notes), `pr.threads` (resolvable discussions), `pr.thread.reply`, `pr.thread.resolve`, `pr.review.submit` (summary plus inline comments, published as one review) |
| Pipelines | `checks.state`, `checks.commit`, `checks.logs` (job traces), `checks.rerun` (job retry) |
| Issues | `workitem.view`, `workitem.list`, `workitem.search`, `workitem.opened`, `workitem.create` (marker-idempotent), `workitem.edit-body`, `workitem.close`, `workitem.comments`, `workitem.label.added` |
| Labels and people | `workitem.labels.set`, `workitem.label.add`, `workitem.label.remove`, `repo.labels.list`, `repo.label.ensure`, `workitem.assignee.add`, `workitem.assignee.remove`, `actor.self` |
| Comments and files | `comment.upsert`, `workitem.comment.upsert` (one marked note, edited in place), `repo.file`, `attachment.put` (project uploads), `repo.overview` |

Every write follows the contract: at most one change, then a read-back, and exactly one reported
outcome (`applied`, `refused`, `verification_failed` or `outcome_unknown`).

## Install

```sh
archon plugin add DIY-Smart-Code/archon-forge-gitlab
```

This downloads the release binary for your platform, checks it against the release's
`checksums.txt`, and records it under `ARCHON_HOME/plugins/`. Pin a version with `@v0.1.0`.
Update with `archon plugin update DIY-Smart-Code/archon-forge-gitlab`. Restart a running Archon
server afterwards.

Installing runs code from this repository as your OS user. The checksum proves the download is
intact, not who published it.

## Configure

Create a GitLab access token with the **`api`** scope. A personal, project or group access token
works. Then put it in Archon's env file (`~/.archon/.env`, or `ARCHON_HOME/.env`):

```sh
GITLAB_TOKEN=glpat-...
```

The plugin also reads `GITLAB_ACCESS_TOKEN`. Check access before a run spends anything:

```sh
archon forge check --json --data '{"repo":{"host":"gitlab.com","path":"group/project"},"operations":["pr.view","pr.create","pr.merge"]}'
```

### Self-managed GitLab

The plugin claims `gitlab.com`. Map your own instance to it in `~/.archon/config.yaml`:

```yaml
forge:
  hosts:
    gitlab.example.com:
      plugin: gitlab
      token_env: GITLAB_EXAMPLE_TOKEN # optional; defaults to GITLAB_TOKEN / GITLAB_ACCESS_TOKEN
```

The instance must serve its API over HTTPS at `https://<host>/api/v4`. Archon passes no API
origin to non-GitHub plugins, so plain HTTP and installs under a relative URL path
(`https://example.com/gitlab`) are not supported.

## How GitLab maps onto the contract

- **Numbers:** a pull request is a merge request, numbered by its `iid`. An issue is an issue,
  also by `iid`. GitLab numbers the two independently, so the operation or subject kind decides
  which one a number means. `workitem.view` reads issues; read an MR with `pr.view`.
- **Drafts:** draft state is GitLab's `Draft:` title prefix. `pr.ready` and `pr.draft` edit the
  title with `lock_version`, so a concurrent title edit is refused rather than overwritten.
- **Merges:** `pr.merge` passes the approved head as GitLab's `sha` parameter, so GitLab refuses
  the merge if the head moved. Only the `head` condition is enforced; `base` and `tree` are
  refused before writing. `squash` maps to GitLab's `squash` flag. The project's merge method
  (merge commit, semi-linear, fast-forward) still applies.
- **Checks:** a check is a pipeline job, named `<stage> / <job>`. External commit statuses are
  reported too. `allow_failure` jobs don't gate. Pipelines that ran in a fork project are not
  read, because their jobs can't be addressed under the target project.
- **Reviews:** `pr.review.submit` posts a summary note, or draft notes plus a bulk publish when
  there are inline comments. GitLab approvals and reviewer states (`requested_changes`,
  `reviewed`) show up in `pr.reviews`.
- **Close reasons:** GitLab issues have no close reason. `workitem.close` with `completed`
  closes the issue. `duplicate` is accepted only for an issue GitLab already shows as closed
  as a duplicate, and `not_planned` is refused as `unsupported_op`. Both would otherwise record
  a reason the read-back cannot confirm. GitLab marks a duplicate only against its original
  issue, which the close request does not carry.

## Develop

Needs [Bun](https://bun.sh) 1.3 or newer.

```sh
bun install
bun run type-check
bun run test                               # offline, against a scripted fake GitLab
bun run scripts/live-read-smoke.ts         # every read against a real public gitlab.com project
bun run build                              # dist/archon-forge-gitlab-<os>-<arch>[.exe]
```

The live smoke test never writes. Without `GITLAB_TOKEN` it calls anonymously, and gitlab.com
then refuses the endpoints that need a signed-in user (notes, discussions, labels, job logs).
Set the token to cover them.

To try a local build with Archon, copy the binary into `ARCHON_HOME/plugins/` as
`archon-forge-gitlab` (`.exe` on Windows).

### The vendored contract

Archon's `@archon/forge` contract and `@archon/paths` are not on npm, so they are copied into
`vendor/` at the Archon commit pinned in `archon-contract.json`. `bun run vendor:check`, run in
CI, fails when the copy differs from the pin. To move to a newer Archon, update the pin and run
`bun run vendor`. See `vendor/VENDORED.md`.

### Releases

Push a `v*` tag. CI builds binaries for linux, darwin (x64 and arm64) and windows x64, writes
`checksums.txt`, and attaches them to the GitHub release that `archon plugin add` installs from.

## Credits

The forge contract under `vendor/` is Archon's, MIT, Copyright (c) Cole Medin. The module layout
follows Archon's GitHub plugin and the community
[archon-forge-forgejo](https://github.com/KIntegrated/archon-forge-forgejo) plugin.

## License

MIT
