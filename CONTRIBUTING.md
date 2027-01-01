# Contributing to ts-libs

How this repository is built, tested and released. The pitch and the package list are in
[README.md](README.md); agent-specific rules are in [AGENTS.md](AGENTS.md).

Each package's own `README.md` lists its entry points. [`llms.txt`](llms.txt) lists every export
of every entry point, one tab-separated line each, for agents in other repositories. Only
`deno task release:bump` regenerates it, in the release PR, so between releases it lists the last
release's exports; never edit it by hand. Exported names and signatures are frozen since 1.0:
they change only additively until 2.0.

## Rules

- **arktype only.** No zod. Sources that carry zod are ported, not copied — schemas are rewritten
  at extraction time. No `{parse, safeParse}` adapter: that would institutionalise a second
  validator.
- **Deno is the toolchain; Deno, Node and Bun are supported runtimes.** Tasks, tests, formatting,
  linting and publishing run through Deno. No `package.json`, and no npm, pnpm or Yarn commands,
  not in tasks, not in CI, not in docs. Node and Bun commands are allowed only to run the code on
  those runtimes: a check that it works there, locally or in CI, or a doc that shows how to run it
  there. `npm:` specifiers run through Deno where unavoidable. What a published package
  itself runs on at the consumer's end is the "Runs on" column of the
  [package table](README.md#packages).
- **Port the behaviour, not the dependency.** A bug found in an app's copy is fixed here, and the
  app moves to the released import.
- **Lines are at most 100 columns.** `deno fmt` wraps code but not long strings, comments or
  Markdown prose, so `deno task lines:check`, part of `deno task check`, fails on a line over 100
  that a change adds against its merge base with `origin/main`. Older long lines are wrapped when
  someone touches them. It skips `llms.txt`, fixture and `testdata` directories, Markdown table
  rows (which `deno fmt` aligns), and files other than `.ts`, `.tsx`, `.js`, `.mjs` and `.md`.
- **MIT.**

## Tests

Three tiers. `deno task test` is the unit tier: fakes only, no network, no Docker, and it is part of
`deno task check`. `deno task test:integration` is the integration tier: files named
`*.integration.test.ts`, run against real Postgres, S3-compatible, mail, Redis and CalDAV servers,
all started by `deno task services:up`. An integration test whose service is missing fails with the
address and the command that starts it — it never skips. `deno task test:vips` is the vips tier:
files named `*.vips.test.ts`, run against the `vips` and `exiftool` programs.
[docs/testing.md](docs/testing.md) has the details.

### Release a batch or hotfix

Group routine changes into one daily batch at the end of the lead's wave or session.
An open app PR blocked on a release or a security or data-loss fix can go sooner.
The daily batch adds no scheduled release. Follow [Releasing](AGENTS.md#releasing) for
the version bump, cold checks and review in either case.

A PR with an upgrade note adds its own file, such as `changelog.d/add-jobs-index.md` holding
``- `JOBS_POSTGRES_SCHEMA` has a new index: run the export again.`` The bump folds every such file
into the version's section of `CHANGELOG.md` and deletes it.

After merge the recipe polls `deno task release:ready <merge-sha>`. Only a Woodpecker run on
`main` for that exact commit counts: the newest push run, or the first hourly run. One of them
must succeed, and all seven checks in it must pass. Later hourly runs skip the work. Missing or
active runs return `pending` for another tick, and so does an active newest push run beside a
failed hourly run. A failed newest push run beside an active hourly run is an error. Once ready,
the recipe pushes the tag. The tag build verifies the same pass and runs its own suite before
publishing.

For an urgent release from a clean checkout of the merged bump, run
`deno task release:hotfix <full-merge-sha> v<version>`. It checks HEAD, ancestry and package
versions, requires the same pass immediately and pushes only the checked SHA.

On failure inspect the main run. If it was cancelled or failed for a passing reason, restart
it in Woodpecker on the same commit and rerun the gate. The background lead stops a release for
good once the check exits with an error. A restart helps its recipe only if the restarted run
exists before the next tick. After that, when the restarted run is green, run
`deno task release:hotfix <full-merge-sha> v<version>` to tag the same bump. If the API is
unavailable, wait for recovery. If code failed, fix or revert it through review and release
the corrected commit with a new bump. Retry a stalled publish on its original tag.
Never move a tag. To roll back a published version, pin consumers to the previous version
until the corrected release is available.

### Hourly main

In Woodpecker Settings → Crons, create `hourly` on `main` with schedule `0 * * * *`.
Leave cancellation of previous cron runs off. Keep push checks enabled during verification.
Confirm a new SHA runs all seven steps after `hourly` and a second tick on it skips their work.
Disable or delete the cron to roll back.

| Hourly history for the current main SHA                       | Result                              |
| ------------------------------------------------------------- | ----------------------------------- |
| First tick                                                    | Run all checks.                     |
| Earlier tick, regardless of status                            | Skip the suite.                     |
| Ticks start out of order                                      | The lowest pipeline number runs.    |
| Different SHA, branch, event or cron                          | Ignore that row.                    |
| Full page                                                     | Read the next page before deciding. |
| Missing current row, malformed history, HTTP or network error | Fail the guard.                     |

The guard reads public pipeline history for repository 10. Follow the pipeline number in its
log and retry failures there. A green duplicate says nothing about recovery. Woodpecker still
starts the services and step containers on duplicates.

Enable GitHub Actions and allow the [hourly reporter](.github/workflows/hourly-report.yml)
to read contents and write issues with the built-in token. Keep the `p1-critical` label.
At minute 23 each hour it reads public history independently of pull requests. Only the
lowest-numbered hourly main pipeline per commit counts. Failure or error opens a bot issue.
Further failures appear in comments until a later full success closes it. The next failure
opens a new issue.

Keep the hidden markers on issues and comments, including closed ones. Each poll checks
them before posting up to 200 missed failures. If a request fails, inspect the Actions log.
The next poll resumes from GitHub and Woodpecker history. To roll back, disable **Report
failed hourly checks** in Actions and cancel any active report job. The cron keeps running.

## Relationship to other repos

These repositories import `@spy4x/*` from JSR. None shares a workspace with this repo; each pins
an exact version in its own manifest, so read the version there.

- `spy4x/preact-components` — the Preact layer. Imports `platform`, `time` and `validation`.
- `spy4x/seed` — the SaaS app template. Imports `billing`, `email`, `integrations`, `net`,
  `platform`, `realtime`, `server` and `validation`, and runs the `server` env-age64 CLI for its
  `env:*` tasks.
- `spy4x/antonshubin.com` — imports `email`, `integrations`, `net`, `platform`, `server` and
  `time`.
- `spy4x/pursekin` — imports `platform` and `server`.
- `spy4x/mig` — the meeting scheduler. Imports `email`, `integrations`, `net`, `platform`, `server`
  and `time`.
- `spy4x/caldav-tasks-web` — imports `caldav`, `integrations`, `net`, `platform`, `realtime`,
  `server` and `time`.
- `spy4x/caldav-mcp` — imports `caldav`, `net`, `platform`, `server` and `time`.
- `spy4x/rostok` — imports `platform` and `server` in its CLI, and runs its env-age64 CLI for its encrypt and
  decrypt tasks.
- `spy4x/dotfiles` — imports `platform`, `server` and `validation`.

## Maintaining

**CI.** The CI badge at the top of [README.md](README.md) links the Woodpecker pipeline at
`ci.antonshubin.com` (repo id `10`). Its pipeline and publish logs are public and were checked for
secret values before the badge was added (no token, password or connection string with embedded
credentials appears in the most recent push build or the most recent tag/publish build — see the
PR that added this section for the exact commands run). Publishing stays on Woodpecker.

**Scheduled checks.** A Woodpecker cron on `main` runs the same checks as a push. Only a `v*` tag
can publish. Configure the schedule separately in Woodpecker. To stop scheduled checks, disable
the schedule there or remove `cron` from the workflow and step event lists in `.woodpecker.yml`
and update `infra/scripts/github-checks.test.ts` to match.

### Pull request checks

Review and both required statuses still gate every merge. GitHub's `checks` requires the cold
install, `check` (including unit tests and schema verification) and dry publish. Woodpecker's
`ci/woodpecker/pr/woodpecker` requires JSR package verification and a redacted Gitleaks scan of
the commits since the merge base. Woodpecker applies the same checks on eligible metadata edits.

Both workflows use `infra/scripts/pr-mode.ts`. Only listed Markdown docs and ordinary TypeScript
files directly under `time/`, `search/` and `tasks/` qualify for quick checks. Sensitive names
(including migrations, payments and sign-in), unknown paths and empty changes require full checks.
Both sides of renames count. Full checks add Node and Bun, image tools and both database integration
suites. Pushes to main, hourly checks and release tags keep their full coverage.

To restore full checks on every PR, make `prMode` return `"full"` for every input and update
the quick cases in `infra/scripts/pr-mode.test.ts` to expect full. Verify both integration suites,
`runtimes` and `vips` run on a docs PR. Leave branch protection and the scan in place.

### CI cancel setting

Woodpecker's repository setting "Cancel previous pipelines" lives only in its
UI and API, so it is written down here (#1238). It cancels on `pull_request` and
`pull_request_metadata` (#1368), so two quick edits of a ready pull request leave one run; never on
`push`: the push pipeline on `main` is the first run of the merged tree, and two green PRs can break
`main` together, which shows only when that pipeline finishes. A token with admin rights on the
repository applies it:

```sh
curl -fsS -X PATCH -H "Authorization: Bearer <token>" -H 'Content-Type: application/json' \
  --data '{"cancel_previous_pipeline_events":["pull_request","pull_request_metadata"]}' \
  https://ci.antonshubin.com/api/repos/10
```

**JSR package metadata** (description, linked GitHub repository, runtime-compatibility flags) is
config, not something clicked in the JSR UI: it lives in `infra/jsr-metadata.json` and is applied by
`deno task jsr:metadata`, which calls JSR's package API (`PATCH
https://api.jsr.io/scopes/spy4x/packages/<package>`). Every tag build's `jsr-metadata` step
applies it with the publish token (the `JSR_TOKEN` secret, tag builds only), then runs
`deno task jsr:metadata -- --check`, which reads the pages back and fails the build, listing each
field, when JSR still differs. A change to the file therefore reaches JSR with the next release.
To apply it sooner, or to look before a release:

1. `deno task jsr:metadata -- --check` compares JSR with the file and needs no token.
2. `deno task jsr:metadata -- --dry-run` prints the exact requests without sending them and needs
   no token.
3. `JSR_API_TOKEN=<token> deno task jsr:metadata` applies them, with a JSR token that may update
   packages in the `spy4x` scope.

**Provenance** (JSR's cryptographically signed proof that a version was built from this repo's
source, via Sigstore) is not something this repo's Woodpecker pipeline can produce: JSR only issues
a provenance statement for a publish that runs through GitHub Actions' native OIDC integration
(`jsr publish`/`deno publish` from a GitHub Actions workflow), not from a self-hosted CI system.
Adding it would mean running the release publish from GitHub Actions instead of Woodpecker, which
is a bigger change than this task's scope — the exact shape, for whenever that trade-off is made:

1. A workflow at `.github/workflows/publish.yml`, triggered on the same `v*` tag Woodpecker's
   `publish` step reacts to today, running `deno publish` (no `--no-provenance` flag) with
   `permissions: { id-token: write }` and no `JSR_TOKEN` secret — OIDC replaces the token.
2. Each package's page on JSR needs its "Link repository" setting pointed at `spy4x/ts-libs`
   (the `githubRepository` field `jsr:metadata` already sets) — JSR checks the workflow's identity
   against that link before it will attach a provenance statement.
