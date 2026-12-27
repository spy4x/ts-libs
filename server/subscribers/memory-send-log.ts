import { type SendLog, type SendLogEntry, SendMarks } from "./send-log.ts"

/**
 * A {@link SendLog} held in this process, for tests and single-process prototypes. It holds to the
 * same contract as the file log and loses everything on restart. Every read hands out copies, so a
 * caller cannot change a stored entry.
 */
export function createMemorySendLog(): SendLog {
  interface Entry extends SendLogEntry {
    marks: SendMarks
  }
  const entries = new Map<string, Entry>()
  const locked = new Set<string>()
  const copy = ({ marks, ...entry }: Entry): SendLogEntry => ({
    ...entry,
    startedAt: new Date(entry.startedAt),
    ...(entry.audience && { audience: [...entry.audience] }),
    ...marks.snapshot(),
    ...(entry.completedAt && { completedAt: new Date(entry.completedAt) }),
  })
  const stored = (issue: string): Entry => {
    const entry = entries.get(issue)
    if (entry === undefined) throw new Error(`send log: issue ${issue} was never started`)
    return entry
  }

  return {
    lock(issue) {
      if (locked.has(issue)) return Promise.resolve(undefined)
      locked.add(issue)
      let held = true
      return Promise.resolve({
        release() {
          if (held) locked.delete(issue)
          held = false
          return Promise.resolve()
        },
      })
    },

    find(issue) {
      const entry = entries.get(issue)
      return Promise.resolve(entry && copy(entry))
    },

    start({ issue, subject, audience, at }) {
      let entry = entries.get(issue)
      if (entry === undefined) {
        entry = {
          issue,
          subject,
          startedAt: new Date(at),
          audience: [...audience],
          marks: new SendMarks(),
        }
        entries.set(issue, entry)
      }
      return Promise.resolve(copy(entry))
    },

    // `async`, so a never-started issue rejects like the other adapters instead of throwing.
    // deno-lint-ignore require-await
    async record(issue, mark) {
      stored(issue).marks.record(mark)
    },

    // deno-lint-ignore require-await
    async recordFailure(issue, mark, kind) {
      stored(issue).marks.record(mark, kind)
    },

    // deno-lint-ignore require-await
    async finish({ issue, failed, at }) {
      const entry = stored(issue)
      entry.sent = entry.marks.recipients.size
      entry.failed = failed
      if (failed === 0) entry.completedAt = new Date(at)
    },
  }
}
