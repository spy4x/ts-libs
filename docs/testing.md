# Testing ts-libs

Three tiers. They differ in what they may touch, not in how carefully they are written. The file
name alone puts a test in a tier.

|              | Unit                       | Integration                                                    | vips                                                        |
| ------------ | -------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------- |
| File name    | `*.test.ts`                | `*.integration.test.ts`                                        | `*.vips.test.ts`                                            |
| Task         | `deno task test`           | `deno task test:integration`                                   | `deno task test:vips`                                       |
| Talks to     | fakes only                 | Postgres, MinIO, Garage, Mailpit, Redis x2, Radicale, Stalwart | the `vips` and `exiftool` programs                          |
| Permissions  | `--allow-read --allow-env` | the unit grants, `--allow-net` and `--allow-write=.volumes`    | the unit grants, `--allow-write=.volumes` and `--allow-run` |
| Needs Docker | no                         | yes                                                            | no, but the programs (below)                                |

`deno task check` runs the unit tier and formats, lints and type-checks every tier. Use
`deno task test` for the unit tier: a plain `deno test` runs the integration files too, since the
root `test.exclude` leaves out only the vips tier.

The unit tier keeps `--allow-env`: without it, 14 tests fail, among them the platform's env
adapter, the JSR token check, `createSql` and `requireDbConnection` reading the process
environment, and the date exports that set a time zone. The email tests no longer need it.

## The unit tier on Node and Bun

`deno task test:runtimes` runs the unit tests of `bank-statements`, `net`, `platform/rate-limit`,
`platform/server`, `platform/universal`, `search`, `time` and `validation`, and three single files
of `server` (`server/db/migrate-reader-runtime.test.ts`, `server/db/sqlite-runtime.test.ts`,
`server/subscribers/file-store-runtime.test.ts`), and the integration files in
`RUNTIME_INTEGRATION_TESTS`, which need no container, on Node and on Bun, as CI's `runtimes`
step does (the subscriber file test checks the custom-`fs` path and that the default file
system throws at construction on Node and Bun); `deno task test:runtimes node` or `bun` runs
one. It needs `node` and `bun` on `PATH`,
at the versions that step pins. Each test file is bundled with `deno bundle`, and a small
`Deno.test` built on `node:test` or `bun:test` runs it, while `globalThis.Deno` stays undefined,
so the code takes its Node or Bun branch.

Every workspace package and every `platform/` subfolder either has a root in `RUNTIME_TEST_ROOTS`
or is listed in `RUNTIME_DENO_ONLY` with its reason, and the run fails on one that is in neither.
A new package or `platform/` folder is added to one of them.

A test that needs Deno itself (`Deno.readTextFile` for fixtures, `Deno.errors`, `Deno.env`) cannot
run there. Neither runs a test that only measures time, nor one that fails on Node or Bun today
(a request with a stream body and the zip-bomb cap on Node, a timing bound on Bun).
`infra/scripts/test-runtimes.ts` lists each such file, or each such test or step by its exact
name, with the reason. A new test file under those folders runs on Node and Bun by default,
so write it without `Deno.*`, or add it to the list. Elsewhere in `server`, add a file written for
every runtime to `RUNTIME_TEST_ROOTS` by its path. A listed file or name that no longer exists
fails the run.

## Running one test: `--filter` and `describe`

`deno test --filter "<text>"` matches the names of top-level tests only. A `describe` block is one
top-level test, and each `it` inside it is a step, so a filter on an `it` name runs nothing and
still reports success: `ok | 0 passed | 0 failed | 3 filtered out`. Filter on the `describe` name
(it runs every `it` in that block), or run the whole file:

```bash
deno task test --filter "projectName" infra/scripts/services.test.ts   # one describe block
deno task test infra/scripts/services.test.ts                          # the whole file
```

A filtered run that says `0 passed` tested nothing: read the count before you trust the result.

## Running the integration tier

```bash
deno task services:up          # the eight services; returns when all are healthy
deno task test:integration
deno task services:down        # stops them and drops their volumes
```

Paths after the task run only those files or folders, and flags such as `--filter` pass through:

```bash
deno task test:integration server/outbox/postgres-repository.integration.test.ts
deno task test:integration --filter "removeProcessed" server/outbox/
```

A `--filter` here matches a `describe` name, as above: `removeProcessed against a real server` is
one.

Each checkout runs its own stack, so worktrees can run the tier at the same time and
`services:down` in one never stops another's containers. The `services:*` tasks
(`infra/scripts/services.ts`) name the compose project `ts-libs-it-<folder>-<hash>` after the
checkout's folder and path, and print it; `TS_LIBS_IT_PROJECT=ts-libs-it-<name>` overrides it, for
example to run two stacks from one checkout. An override must start with `ts-libs-it-`, so
`services:down`, which drops the project's volumes, can never remove another project. Every port is bound to `127.0.0.1` on a port Docker picks, so two
stacks never clash on ports. `deno task test:integration` reads those ports back with
`docker compose ps` and passes them to the tests through the variables below, for each one not set
already. A plain `deno test` of an integration file does not, so run the tier through the task.

CI runs the tier twice: on Postgres 19, the compose file's version, and in the
`integration-postgres-18` step on Postgres 18, with only `TS_LIBS_IT_POSTGRES_URL` changed. The
compose file has no Postgres 18 service. To run that pass locally, start a `postgres:18` container
and set `TS_LIBS_IT_POSTGRES_URL` to it before `deno task test:integration`, which keeps a variable
already set.

## Writing an integration test

Import the harness from `@integration-testing` (`infra/testing/`, which is not published):

```ts
import { postgresSettings, requireReachable, uniqueIdentifier } from "@integration-testing"

const settings = postgresSettings()
await requireReachable(settings.address) // fails loudly when the container is not there
const schema = uniqueIdentifier("it_db") // unique per run
```

Three rules, because every file of a run, and every rerun, shares the same containers:

- **Fail loudly, never skip.** Call `requireReachable` before touching a service. No `ignore`, no
  early `return`, no `try`/`catch` that turns a missing container into a pass.
- **Isolate every global name.** Take a fresh suffix (`uniqueIdentifier`, `uniqueKeyPrefix`,
  `uniqueRecipient`) for every schema, object key and mail recipient. Never truncate a shared table
  or empty the mailbox.
- **Clean up in a `finally`**, also when the test failed: drop your schema, delete your objects,
  mail and prefixed Redis keys. Never `FLUSHDB` or `FLUSHALL`.

A test that needs a real folder calls `createScratchFolder(prefix)`, which creates
`.volumes/it/<prefix>_<suffix>` inside the tier's write grant, and `removeScratchFolder(path)` in
its `finally`. `Deno.makeTempDir()` is refused: it writes outside `.volumes`.

Addresses come from one environment variable each. Locally `deno task test:integration` sets them
to this checkout's stack; CI sets them to the Woodpecker service names. The harness defaults below
are the fixed ports the compose file used before #1055, kept for a stack you point at by hand:

```
TS_LIBS_IT_POSTGRES_URL          postgres://…@127.0.0.1:55432/…
TS_LIBS_IT_S3_ENDPOINT           http://127.0.0.1:59000
TS_LIBS_IT_S3_ACCESS_KEY_ID      integration-test-only
TS_LIBS_IT_S3_SECRET_ACCESS_KEY  integration-test-only
TS_LIBS_IT_S3_BUCKET             ts-libs-integration
TS_LIBS_IT_S3_REGION             us-east-1
TS_LIBS_IT_GARAGE_ENDPOINT       http://127.0.0.1:53900   (key and bucket fixed, see the harness)
TS_LIBS_IT_SMTP_HOST             127.0.0.1
TS_LIBS_IT_SMTP_PORT             51025
TS_LIBS_IT_MAILPIT_URL           http://127.0.0.1:58025
TS_LIBS_IT_REDIS_HOST            127.0.0.1
TS_LIBS_IT_REDIS_PORT            56379
TS_LIBS_IT_REDIS_AUTH_HOST       127.0.0.1   (the Redis started with a password)
TS_LIBS_IT_REDIS_AUTH_PORT       56380
TS_LIBS_IT_RADICALE_URL          http://127.0.0.1:55232
TS_LIBS_IT_STALWART_URL          http://127.0.0.1:58080   (JMAP admin and DAV)
```

Every container that takes a credential uses `integration-test-only` as user, password and
database name; the second Redis (`redis-auth`) uses it as its password: throw-away data, loopback
only, and unmistakable in a log. Two other test credentials are committed: Garage's all-zero key
(`GARAGE_CREDENTIALS` in `infra/testing/services.ts`, since Garage refuses that string) and the
age key files under `server/env-age64/__fixtures__/`.

## The vips tier

`@spy4x/server/images` runs the `vips` command line. CI's `vips` step runs in the Deno image with
the programs baked in (`infra/ci/vips.dockerfile`); locally, run the tier in the same image:

```bash
podman run --rm --name ts-libs-vips --pids-limit=500 --memory=8g -v "$PWD:/w:Z" -w /w \
  antonshubin/ts-libs-ci:vips-deno2.9.7-2 deno task test:vips
```
