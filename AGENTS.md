# AGENTS.md — ts-libs

TypeScript libraries on web standards for Deno, Node and Bun, published to JSR as `@spy4x/*`. A
Deno workspace: one package per top-level directory, listed with what it holds and what it runs on
in `README.md` ("Packages"). `CONTRIBUTING.md` has the repository rules, `docs/testing.md` the test
tiers. The global agent instructions own Git Flow, review, commits and cleanup; this file adds what
holds in this repo.

## Commands

```bash
deno task check                    # format, lint, types, unit tier; 2-3 min, quiet unless it fails
deno task check:cold               # the same as CI runs it: CI=true and an empty DENO_DIR
deno task check:push               # format and line width only; about a second, no limiter
deno task test net/                # one package's unit tests, seconds
deno task test net/ip.test.ts      # one file
deno task services:up && deno task test:integration   # the integration tier (Docker)
deno task test:integration server/outbox/postgres-repository.integration.test.ts   # one integration file
deno task llms:check               # build llms.txt in memory and check it; writes nothing
```

A plain `deno test` runs the integration files too; `deno task test` is the unit tier. `deno task check:all` is `check`, then the
integration tier.

## Runtime

New code, and the old functions you change anyway, runs unchanged on Deno, Node and Bun: web
standards and `@std/*`. A runtime call (`Deno.*`, `process`, `Bun.*`, `node:*`) goes behind an
adapter in `@spy4x/platform` (`platform/server/process.ts`, `runtime-fs.ts`, `serve.ts` and the
other `server/*` entries). What each package runs on today is the "Runs on"
column of the README's package table. Deno is the toolchain: tasks, tests, formatting, linting and
publishing run through it, with no `package.json` and no npm, pnpm or Yarn commands. Node and Bun
commands appear only to run the code on those runtimes, in a check or a doc.

## Adding a package

1. Add `"./<dir>"` to the `"workspace"` list in the root `deno.jsonc`.
2. Create `<dir>/deno.json` with `name` `@spy4x/<dir>`, the `version` every other package has, and
   `exports` listing exactly the entry points that exist.
3. Add the package's row to the table in `README.md` and its entry to `infra/jsr-metadata.json`.
   Add `@spy4x/<dir>` to the `jsr` list in `.ringmaster/release.json`
   (a test fails until you do). Create the package on jsr.io
   (`https://jsr.io/new?scope=spy4x&package=<dir>`) before the PR merges: CI's `jsr-exists` step
   (`deno task jsr:exists`) fails every PR and tag build while a member is missing there.

Rules for a package config:

- No `imports` block unless the package needs a specifier the root does not provide. Shared deps
  (arktype, `@std/*`, hono, postgres) live in the root import map, so every package resolves one
  copy.
- Sibling imports use the member name: `import { normalizeUrlShape } from "@spy4x/net"`.
- No package-level `lint` or `fmt` block: the root config is the single source.

Type-checking, formatting, linting and tests find files by walking the tree, so a new package needs
no other root change.

## What belongs in this library

Code belongs here when it has no UI, a server or a page could use it, and a future project can
reuse it, even if only one app uses it today: date and time, formatting, parsing, validation,
security, networking, integrations. A Preact component, icon, design token or signals helper goes
to `spy4x/preact-components` instead. What disqualifies code: business wording, one app's data
model, or a renamed copy of something generic that already exists. Before adding a function, search
both libraries for one that does the same job under another name, and extend it rather than adding
a second one.

A domain model that a family of the owner's apps shares is welcome, and it lives in a package named
for that domain, never under a general name in `platform/` or `time/`: the to-do model that the
CalDAV task apps share goes to a `tasks` package (#600).

Code flows both ways. An app feeds this library and `spy4x/preact-components` with anything a
future project could reuse, and every app, old or new, imports from them instead of keeping its own
copy. Each app tracks that switch in an issue of its own. Because apps import from here, removing an
export breaks them: move every app that imports it onto a replacement, or back onto its own copy,
before the export goes.

**Port the behaviour, not the dependency.** Prefer platform primitives (`URL`, `crypto`, `Intl`,
`fetch`) over a JS reimplementation of them, and `@std/*` over a bespoke helper.

## Releasing

Every package carries the same version, and all of them are released together. Since 1.0.0, an
exported name, parameter or return type changes only additively, or it waits for 2.0. That covers
an interface an app implements (`BillingProvider`, a store, the double an app writes for its
tests): a new member is optional, or it waits for 2.0 (#565).

1. One PR sets the new version in every `<dir>/deno.json` and regenerates `llms.txt` at it with
   `deno task release:bump <version>`, and passes
   `deno task check:cold install:frozen install:frozen:bun check publish:dry`. The background lead
   cuts releases from `.ringmaster/release.json`: that bump, those checks, the tag `v{version}` and
   the JSR package list.
   Every upgrade note goes in its own file, `changelog.d/<slug>.md`, as a bullet list, never by
   hand in `CHANGELOG.md`: only `release:bump` writes that file (#1935). A change to any
   `*_POSTGRES_*` SQL export needs a note naming it in backticks, saying what an app must run
   (#1432). `schemas:check` and `release:bump` refuse the change without it, and a malformed note.
2. Tag the merged bump on `main` only after Woodpecker records a full pass on that commit.
   The recipe waits for it. The tag build verifies it again and runs its own checks before
   `publish` runs `deno publish` with the `JSR_TOKEN` secret. See
   [Release a batch or hotfix](CONTRIBUTING.md#release-a-batch-or-hotfix).

A version already on JSR is skipped, so the `publish` step retries a failed or stalled
`deno publish` itself, three attempts of 10 minutes each; restart the pipeline only after all
three fail. The `jsr-published` step then checks that every package lists the new version on JSR
and notifies the owner through ntfy when one does not, even when `publish` failed. Every Deno
step downloads its dependencies through `deno task install:retry` (`check` through `check:cold`),
three attempts each, so a dropped download does not fail the tag build (#392). Releases are cut in batches, never after every merge, at the times the global rule for
shared libraries allows.

## Pull requests

- One package per PR, so diffs stay disjoint.
- Commit scope: the package directory (`net`, `time`, `server`, …) or `deps`; none when repo-wide.

## Generated files

`llms.txt` lists every export for agents in other repositories, one line each: name, kind, import
specifier and summary, separated by tabs. Each entry point has a `module` line with the first
sentence of its module doc, and an export several entry points reach under one name is listed
once: where it is not deprecated, then where its own file declares it, then under the entry point
with the fewest exports (`homeEntries` in `infra/scripts/llms.ts`). A type that describes the
parameters of the function or class it is named after (`FooOptions` next to `foo`) has no line,
and lines that are not exports start with `#`.

Only `deno task release:bump` writes `llms.txt`, in the release PR; never edit it by hand. Any
other PR leaves it as it is, so `main` lists the exports of the last release, which is what
consumers can install. A PR that changed it before this rule restores it with
`git checkout origin/main -- llms.txt`. `deno task llms:check`, part of `check`, builds the file in
memory and fails on an empty or name-only summary, or when a known search (`SEARCHES` in
`infra/scripts/llms.ts`) misses its module line; fix that in the module doc's first sentence.

Only `release:bump` writes `infra/postgres-schemas.json` too: the SQL of every `*_POSTGRES_*`
export as of the last release, which `schemas:check` compares the code with.

## Checks

For hourly setup and rollback, see [CONTRIBUTING.md](CONTRIBUTING.md#hourly-main).

`deno task check` runs `fmt:check`, `package:check`, `lint`, `lines:check`, `ts:check`,
`doc:examples`, `doc:lint`, `llms:check`, `schemas:check`, `test`, `test:bundle` and `test:heavy`
in parallel and prints one line per task; a failing task also prints its errors
(`infra/scripts/check.ts`). It needs no containers, so a package PR can be verified anywhere. `fmt`
and `fmt:check` run `dprint` through Bun (`dprint.json`), and `package:check` verifies that
`package.json` matches `deno.jsonc` and every member's `deno.json` (`deno task package:sync`
regenerates it).

On a pull request GitHub runs `check` and Woodpecker runs `jsr-exists` and `pr-scan`. Full runs
add GitHub's `runtimes` and `vips` and both Woodpecker integration suites. See
[CONTRIBUTING.md](CONTRIBUTING.md#pull-request-checks) for scope and rollback. `main` and tag
builds run the full suite on Woodpecker without the PR scan. Change a moved step in both workflows.
`infra/scripts/github-checks.test.ts` fails when they drift.

Run `deno task check:push` as the last command before every push, after any edit since the last
`check`: it runs `fmt:check` and `lines:check` in about a second without the limiter, so a
formatting or line-width failure never costs a CI round.

`check`, `test:integration`, `test:runtimes`, `test:vips` and `demo-video` run through
`infra/scripts/heavy.sh`: it takes a slot of the dotfiles limiter `tools/heavy.sh` when that file
is executable (`HEAVY_SH` overrides the path) and runs the command plainly elsewhere, as in CI.
Exit code `75` means no slot came free in time; nothing ran.

`deno task check:cold [task…]` runs the named tasks (default `check`) with `CI=true` and an empty
`DENO_DIR` and `BUN_INSTALL_CACHE_DIR` under `.volumes/denodir/`, removed afterwards, and fails
when the run rewrote `deno.lock` or `bun.lock` (`infra/scripts/cold-check.ts`). Use it instead of a
hand-written cache block. A cold run that wants to rewrite a lockfile is a failure: run the task
that needs the new dependency once with network access and commit `deno.lock` and `bun.lock`. CI
runs `deno task check:cold install:frozen install:frozen:bun check publish:dry`: `install:frozen`
fails on a lockfile entry that no task in `check` resolves.

## Tests

Unit tests use fakes only. An integration test (`*.integration.test.ts`) fails loudly instead of
skipping, takes a unique name for every schema, key and mail recipient, and cleans up in a
`finally`. How to write and run one: `docs/testing.md`.

## Code style

The global TS style applies, with two overrides: double quotes by default, backticks for
interpolated or multi-line strings (this overrides the global "backticks for strings" rule); and an
explicit `throw` on any missing required value, not only a missing env value. `dprint` (`bun run
fmt`) is the arbiter.

## Dependencies

**Pin exactly. Never `^`, never `~`, never a floating tag.** The lockfile is committed. A version
bump is its own commit with scope `deps`, and it states the reason. Pins live in the root
`deno.jsonc` import map, with two exceptions: `email/deno.json` pins `nodemailer`, and the
IndexedDB tests import `npm:fake-indexeddb@<version>` inline, so a bump of it edits each of them
(`grep -rl npm:fake-indexeddb@`).

Adding an import-map entry is a root-file change: it needs the issue number that needs the
dependency in the PR body. No speculative entries.
