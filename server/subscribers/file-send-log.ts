import { type } from "arktype"
import { atomicWriteJson, atomicWriteText, readJsonFile } from "@spy4x/platform/server/atomic-json"
import { FileLock } from "@spy4x/platform/server/file-lock"
import { processId } from "@spy4x/platform/server/process"
import { runtimeFileSystem } from "@spy4x/platform/server/runtime-fs"
import type { FileSystemPort } from "@spy4x/platform/server/ports"
import { assertLockSupported } from "./_assert-lock.ts"
import { type SendLog, type SendLogEntry, SendMarks } from "./send-log.ts"

/** Options for {@link createFileSendLog}. */
export interface FileSendLogOptions {
  /** The JSON file, such as `data/newsletter-log.json`. Its folder is created on the first write.
   * The send lock is the file `<path>.lock` beside it, and recipients recorded since the last
   * rewrite are appended to `<path>.journal`. */
  path: string
  /** Defaults to the real disk (Deno-only; Node and Bun lack advisory file locking); a test
   * passes a fake. */
  fs?: FileSystemPort
}

/** One entry as the file holds it: antonshubin.com's `newsletter-log.json`, keyed by `slug`. */
const storedEntry = type({
  slug: "string",
  subject: "string",
  startedAt: "string",
  "audience?": "string[]",
  "recipients?": "string[]",
  "refused?": "string[]",
  "deferred?": "string[]",
  "sent?": "number",
  "failed?": "number",
  "completedAt?": "string",
})
const storedEntries = storedEntry.array()
type StoredEntry = typeof storedEntry.infer

/** One line of `<path>.journal`: a recipient recorded since the file was last written. */
const journalLine = type({
  slug: "string",
  mark: "string",
  "kind?": "'permanent' | 'temporary'",
})

function fromStored(row: StoredEntry): SendLogEntry {
  const { slug, startedAt, completedAt, ...rest } = row
  return {
    ...rest,
    issue: slug,
    startedAt: new Date(startedAt),
    ...(completedAt !== undefined && { completedAt: new Date(completedAt) }),
  }
}

/**
 * A {@link SendLog} kept in one JSON file, reading antonshubin.com's `newsletter-log.json`
 * unchanged: an array with one object per issue, keyed by
 * `slug`.
 *
 * - The send lock is an exclusive lock on `<path>.lock`, held by the OS, so a crashed run frees it.
 *   It covers the whole file, so only one issue sends at a time.
 * - `start` and `finish` read the file, edit it and write it back through a temp file and a rename,
 *   so a crash or a full disk never leaves a torn log. `record` appends one line to
 *   `<path>.journal` instead of rewriting the file, so a send to n people costs n small appends,
 *   not n rewrites of a file that grows with every one. Every read folds the journal in, and the
 *   next rewrite stores it in the file and removes it. A crash or a full disk can tear only the
 *   journal's last line. Reads ignore it, and before a log object first appends for an issue, or
 *   appends again after a failed append, it rewrites the journal without it, so the next mark never
 *   joins the torn text. At most the mail
 *   in flight is sent again.
 * - Changes made by one log object queue behind each other. Take {@link SendLog.lock} before
 *   sending: two processes that change the file without it can lose a recipient.
 * - A file that does not parse, is not an array or has a row of the wrong shape is never
 *   overwritten: its text is copied to `<path>.invalid` (the first copy stays), the call throws
 *   and the file stays for a person to repair. A corrupt log must stop a send, not allow a second
 *   one.
 * - With the default file system this log is Deno-only: it requires advisory file locking and
 *   throws at construction on Node and Bun (or when passed `nodeFileSystem`) unless a custom `fs`
 *   with `lock()` is passed.
 */
export function createFileSendLog(options: FileSendLogOptions): SendLog {
  const { path } = options
  const journal = `${path}.journal`
  const fs = options.fs ?? runtimeFileSystem
  assertLockSupported(fs, "createFileSendLog")
  let sequence = 0
  let queue: Promise<unknown> = Promise.resolve()
  /** Issues this object has seen started, so `record` appends without reading the whole log. */
  const started = new Set<string>()

  /** Keeps the first damaged copy of the file in `<path>.invalid` and says what happened. A later
   * one does not replace it, and the file itself is never touched. */
  async function keepCopy(raw: string): Promise<string> {
    const invalid = `${path}.invalid`
    try {
      if (await fs.exists(invalid)) return `an earlier copy is already kept in ${invalid}`
      await fs.writeText(invalid, raw)
      return `its text is kept in ${invalid}`
    } catch {
      return `its text could not be kept in ${invalid}`
    }
  }

  async function load(): Promise<StoredEntry[]> {
    const result = await readJsonFile<unknown>(fs, path)
    if (result.kind === "missing") return []
    if (result.kind === "invalid") {
      const kept = await keepCopy(result.raw)
      throw new Error(
        `${path} does not parse (${result.reason}); ${kept}. Fix it by hand before sending`,
      )
    }
    if (!Array.isArray(result.value)) {
      const kept = await keepCopy((await fs.readText(path)) ?? ``)
      throw new Error(`${path} is not a JSON array; ${kept}. Fix it by hand before sending`)
    }
    const rows = storedEntries(result.value)
    if (rows instanceof type.errors) {
      const kept = await keepCopy((await fs.readText(path)) ?? ``)
      throw new Error(
        `${path} has a row that is not a send-log entry (${rows.summary}); ${kept}. ` +
          `Fix it by hand before sending`,
      )
    }
    const byIssue = new Map(rows.map((row) => [row.slug, row]))
    const changes = new Map<StoredEntry, SendMarks>()
    for (const { slug, mark, kind } of await loadJournal()) {
      const row = byIssue.get(slug)
      if (!row) continue
      let marks = changes.get(row)
      if (!marks) {
        marks = new SendMarks(row)
        changes.set(row, marks)
      }
      marks.record(mark, kind)
    }
    for (const [row, marks] of changes) {
      delete row.deferred
      Object.assign(row, marks.snapshot())
    }
    return rows
  }

  /** The journal's complete lines. The text after the last newline is empty, or a write a crash
   * cut short, and is ignored. */
  async function loadJournal(): Promise<(typeof journalLine.infer)[]> {
    const lines = ((await fs.readText(journal)) ?? ``).split(`\n`).slice(0, -1)
    return lines.map((line) => {
      try {
        const parsed = journalLine(JSON.parse(line))
        if (!(parsed instanceof type.errors)) return parsed
      } catch {
        // Reported below, as a line that is not a recorded mark.
      }
      throw new Error(
        `${journal} has a line that is not a recorded mark. Fix it by hand before sending`,
      )
    })
  }

  /** Rewrites the journal without a last line a crash cut short, through a temp file and a
   * rename, flushing the temp file before the rename and the folder after it, so the next append
   * starts on a line of its own. */
  async function dropTornTail(): Promise<void> {
    const text = await fs.readText(journal)
    if (text === null || text === `` || text.endsWith(`\n`)) return
    const complete = text.slice(0, text.lastIndexOf(`\n`) + 1)
    await atomicWriteText(fs, {
      path: journal,
      text: complete,
      pid: processId() ?? 0,
      sequence: ++sequence,
    })
  }

  /** Runs `change` on the loaded entries, one call at a time, and writes them back when it says
   * so. */
  function update<T>(change: (rows: StoredEntry[]) => { value: T; save: boolean }): Promise<T> {
    const run = queue.then(async () => {
      const rows = await load()
      const { value, save } = change(rows)
      if (save) {
        await atomicWriteJson(fs, path, rows, { pid: processId() ?? 0, sequence: ++sequence })
        // The file now holds every journaled mark. A crash before this removal folds them in
        // again, which changes nothing.
        await fs.remove(journal)
      }
      return value
    })
    queue = run.catch(() => {})
    return run
  }

  const stored = (rows: StoredEntry[], issue: string): StoredEntry => {
    const row = rows.find((r) => r.slug === issue)
    if (row === undefined) throw new Error(`send log: issue ${issue} was never started`)
    return row
  }

  function record(issue: string, mark: string, kind?: "permanent" | "temporary") {
    const run = queue.then(async () => {
      if (!started.has(issue)) {
        const row = stored(await load(), issue)
        await dropTornTail()
        started.add(issue)
        if (row.recipients?.includes(mark)) return
      }
      // A mark appended twice is stored once when the journal is folded in.
      try {
        await fs.appendText(journal, `${JSON.stringify({ slug: issue, mark, kind })}\n`)
      } catch (error) {
        // The append may have written part of its line. Forgetting the issue makes the next
        // `record` drop that torn tail first, so a retry starts on a line of its own.
        started.delete(issue)
        throw error
      }
    })
    queue = run.catch(() => {})
    return run
  }

  return {
    async lock(_issue) {
      const lock = new FileLock({ fs, path: `${path}.lock` })
      if (!(await lock.tryAcquire())) return undefined
      return { release: () => lock.release() }
    },

    async find(issue) {
      const rows = await queue.then(load)
      const row = rows.find((r) => r.slug === issue)
      return row && fromStored(row)
    },

    start({ issue, subject, audience, at }) {
      return update((rows) => {
        const row = rows.find((r) => r.slug === issue)
        if (row === undefined) {
          const created: StoredEntry = {
            slug: issue,
            subject,
            startedAt: at.toISOString(),
            audience: [...audience],
            recipients: [],
          }
          rows.push(created)
          started.add(issue)
          return { value: fromStored(created), save: true }
        }
        if (row.recipients !== undefined && row.audience === undefined) {
          row.audience = [...audience]
          return { value: fromStored(row), save: true }
        }
        return { value: fromStored(row), save: false }
      })
    },

    record,
    recordFailure: record,

    finish({ issue, failed, at }) {
      return update((rows) => {
        const row = stored(rows, issue)
        row.sent = row.recipients?.length ?? 0
        row.failed = failed
        if (failed === 0) row.completedAt = at.toISOString()
        return { value: undefined, save: true }
      })
    },
  }
}
