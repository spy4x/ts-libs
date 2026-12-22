/**
 * `@spy4x/platform/server` — server helpers: filesystem writes, the running process, and a
 * shutdown signal. `process` and `runtime-fs` run on Deno, Node and Bun.
 *
 * Every filesystem module here takes a `FileSystemPort`, and a `Clock` or `TimerPort` from
 * `@spy4x/platform/universal/time` where it reads the time or waits (`ClockPort`, `TimerPort`,
 * `systemClockPort` and `systemTimerPort`, exported here, are deprecated aliases of those), instead
 * of calling `Deno.*` directly, because the root `test` task grants `--allow-read --allow-env` and
 * **no `--allow-write`**. The decision logic (what to write, when to flush, which entry to skip) is
 * tested against an in-memory fake.
 *
 * {@link denoFileSystem} and `denoByteReader` (`server/deno-fs.ts`) are the Deno-bound filesystem
 * adapters; `server/runtime-fs` picks `denoFileSystem` on Deno and `nodeFileSystem`
 * (`node:fs/promises`) on Node and Bun. `server/process`, {@link shutdownSignal}, `runCommand` and
 * `connectTcp` pick their Deno or Node default at call time, so they run on all three. The
 * read side of `denoFileSystem` is unit-tested in `server/deno-fs.test.ts`; the write side needs
 * `--allow-write`, so `server/deno-fs.integration.test.ts` and
 * `server/runtime-fs.integration.test.ts` hold the real adapters to the shared contract in
 * `server/fs-contract.test.ts`, which the unit tier also runs on the in-memory fake.
 *
 * This entry point imports `Deno` types transitively: keep it out of a browser bundle.
 *
 * @module
 */

export * from "./server/atomic-json.ts"
export * from "./server/deno-fs.ts"
export * from "./server/file-lock.ts"
export * from "./server/interval-runner.ts"
export * from "./server/jsonl-logger.ts"
export * from "./server/ports.ts"
export * from "./server/process.ts"
export * from "./server/reminder-runner.ts"
export * from "./server/run-command.ts"
export * from "./server/runtime-fs.ts"
export * from "./server/shutdown-signal.ts"
export * from "./server/tcp.ts"
export * from "./server/throttled-saver.ts"
