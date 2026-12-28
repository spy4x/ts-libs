/**
 * A reminder runner: on a timer, it reads the current tasks, works out which reminders became due
 * since its last run, and hands each one to the caller's `notify`.
 *
 * What it promises:
 *
 *  - Every tick asks for the tasks again, so a task that was completed, snoozed or moved by
 *    another client before its moment is simply not due. Nothing is scheduled ahead.
 *  - It remembers when it last ran and which reminders it already sent, in a state port the
 *    caller supplies. After a restart it skips reminders recorded in the saved state and catches
 *    up on those that came due while the server was down.
 *  - After a long stop it catches up at most `catchUpMs` (an hour by default). A reminder older
 *    than that is dropped: a notification hours late is noise. While it runs it skips nothing,
 *    however long a tick takes: `catchUpMs` is never less than `intervalMs + tickTimeoutMs`, the
 *    longest two ticks can be apart.
 *  - Ticks never overlap. The next one is scheduled when the current one has finished, and a
 *    `tick()` called while one runs joins it.
 *  - A failure is reported through `onError` and never stops the next tick. When the tasks cannot
 *    be read, or `notify` fails, the next tick retries the window, skipping recorded reminders.
 *    A reminder that keeps failing is dropped once it is older than `catchUpMs`.
 *  - A reader of several sources (several task lists) may answer per source. Then one source
 *    that fails does not hold back the others: their reminders go out in the same tick, and the
 *    failed source's go out on its next successful read.
 *  - A tick has a deadline (`tickTimeoutMs`, two minutes by default). A `listTasks`, `notify` or
 *    state call that has not settled by then is abandoned and reported, its abort signal fires,
 *    and the runner keeps ticking. After a `notify` timeout, the same runner starts after that
 *    reminder if it is still due, then wraps around to retry it.
 *  - The very first run, with no stored state, starts from "now" and sends nothing older.
 *  - `stop()` clears the timer and ends a running tick: the tick's abort signal fires, the
 *    `listTasks` or `notify` in flight is no longer waited for, and nothing more is started. A
 *    read or write of the state that is in flight is given until the tick's deadline to finish.
 *
 * The clock and the timer are parameters, so a test needs no real time. Runs on any runtime:
 * nothing here touches `Deno.*`.
 *
 * @example
 * ```ts
 * declare function fetchTaskIcsTexts(): Promise<string[]>
 * // `createReminderNotify` of `@spy4x/integrations/push-reminders` makes one; a hand-written one
 * // answers "delivered", "retry" or "drop"
 * declare const notify: ReminderRunnerOptions["notify"]
 * declare const state: ReminderStatePort // where the runner keeps what it has sent
 *
 * const runner = createReminderRunner({
 *   listTasks: () => fetchTaskIcsTexts(),
 *   notify,
 *   state,
 *   zone: "Europe/Berlin",
 *   onError: (error, step) => console.error(`reminders: ${step} failed`, error),
 * })
 * runner.start()
 * ```
 *
 * @deprecated Import from `@spy4x/tasks/reminder-runner`. `@spy4x/platform/server/reminder-runner`
 * hands out the same names and stays until 2.0.
 * @module
 */
import { type } from "arktype"
import { type DueReminder, dueReminders } from "@spy4x/time/ical-tasks-reminders"
import { isValidTimeZone } from "@spy4x/time/tz"
import { type Clock, systemClock, systemTimerPort, type TimerPort } from "../universal/time.ts"

/** How often the runner ticks unless `intervalMs` says otherwise: once a minute. */
export const DEFAULT_REMINDER_INTERVAL_MS = 60_000
/** How far back the runner catches up unless `catchUpMs` says otherwise: one hour. */
export const DEFAULT_REMINDER_CATCH_UP_MS = 3_600_000
/** How long one tick may take unless `tickTimeoutMs` says otherwise: two minutes. */
export const DEFAULT_REMINDER_TICK_TIMEOUT_MS = 120_000

/** What the runner remembers between ticks and across restarts. */
export interface ReminderRunnerState {
  /** The end of the last window that was fully handled, in milliseconds since the epoch. */
  lastRunAt: number
  /** The reminders already sent: `DueReminder.key` to its moment in milliseconds. */
  sent: Record<string, number>
}

/**
 * Where the runner keeps its {@link ReminderRunnerState}. `state(name)` of the file push store in
 * `@spy4x/integrations/push-file-store` fits.
 */
export interface ReminderStatePort {
  /** The stored state, or `null` when there is none. The runner validates what it gets. */
  load(): Promise<unknown>
  /** Stores `state`, replacing what was there. */
  save(state: ReminderRunnerState): Promise<void>
}

/** Which part of a tick failed, as {@link ReminderRunnerOptions.onError} is told. */
export type ReminderRunnerStep = "load-state" | "list-tasks" | "notify" | "save-state"

/**
 * What `notify` says about one reminder:
 *
 *  - `"delivered"` (or nothing): the runner skips the reminder once it records the result.
 *  - `"retry"`: not delivered for a reason that may pass. The whole call is repeated on the next
 *    tick, until the reminder is older than `catchUpMs`. A rejection means the same.
 *  - `"drop"`: it can never be delivered, such as a payload the push service will always refuse.
 *    The runner reports it through `onError` and skips it once recorded.
 *
 * An interruption before the runner records delivery can cause a repeat. For example, one device
 * may accept the reminder while another is still pending when the tick times out.
 */
export type ReminderNotifyResult = "delivered" | "retry" | "drop"

/**
 * What a reader says about one source of tasks, such as one CalDAV list: its tasks' iCalendar
 * texts, or the error its read failed with. The error goes to `onError` unchanged, with the step
 * `"list-tasks"`, so name the source in it. The other sources' reminders are sent in the same
 * tick; this one's are sent on its next successful read. An entry with an `error` key
 * counts as failed, whatever the key holds.
 */
export type ReminderSourceResult =
  | { source: string; tasks: readonly string[] }
  | { source: string; error: unknown }

/** Options of {@link createReminderRunner}. */
export interface ReminderRunnerOptions {
  /**
   * The iCalendar text of every task that may carry a reminder, read fresh on each call. The
   * signal aborts when the tick's deadline passes or the runner is stopped: hand it to `fetch`.
   *
   * A reader of several sources, such as several CalDAV lists, may instead answer one
   * {@link ReminderSourceResult} per source, so that one failing source does not hold back the
   * others. A rejection still fails the whole read. Answer a source you could not read as
   * `{ source, error }`: a source left out counts as one with no tasks, and is not retried.
   */
  listTasks: (
    signal: AbortSignal,
  ) =>
    | Promise<readonly string[] | readonly ReminderSourceResult[]>
    | readonly string[]
    | readonly ReminderSourceResult[]
  /**
   * Delivers one due reminder and says how it went; see {@link ReminderNotifyResult}.
   *
   * A `"retry"` or a rejection repeats the whole call on the next tick, for every device. Answer
   * `"delivered"` if any device succeeded or no device is subscribed. Answer `"retry"` if none
   * succeeded and at least one failure may be temporary, even if another subscription expired.
   * `createReminderNotify` in `@spy4x/integrations/push-reminders` does exactly this for a Web
   * Push sender. The signal aborts when the tick's deadline passes or the runner is stopped.
   */
  notify: (
    reminder: DueReminder,
    signal: AbortSignal,
  ) => Promise<ReminderNotifyResult | void> | ReminderNotifyResult | void
  /** After a restart the runner skips reminders recorded in this state. */
  state: ReminderStatePort
  /** Told about every failure; the runner carries on. The error is the caller's own, unchanged. */
  onError: (error: unknown, step: ReminderRunnerStep) => void
  /** IANA zone that date-only and floating task dates are read in. An unknown one is refused. */
  zone: string
  /** The time of day (`HH:MM`) a date-only due or start date stands for. Default `00:00`. */
  dateOnlyTime?: string
  /** Milliseconds between the end of one tick and the start of the next. Default one minute. */
  intervalMs?: number
  /**
   * The longest stretch a tick looks back over, in milliseconds: a reminder older than this when
   * a tick runs is not sent. Default one hour. Never less than `intervalMs + tickTimeoutMs`. A
   * tick ends within its deadline and the next one starts an interval later, so two ticks are at
   * most that far apart, and a shorter stretch would skip the reminders that came due at the
   * start of it. A reminder whose `notify` failed is tried again only while it is younger than
   * this, so the least value leaves a slow or failed tick no second try.
   */
  catchUpMs?: number
  /**
   * How long one tick may take, in milliseconds, before what it waits on is abandoned and
   * reported. Default two minutes.
   */
  tickTimeoutMs?: number
  /** Defaults to the system clock. */
  clock?: Clock
  /** Defaults to real timers. */
  timers?: TimerPort
}

/** A runner built by {@link createReminderRunner}. */
export interface ReminderRunner {
  /** Runs a tick now and then one every interval. A second call while started does nothing. */
  start(): void
  /**
   * Clears the timer and ends a running tick: its abort signal fires, the `listTasks` or `notify`
   * in flight is no longer waited for, and nothing more is started. A tick that was cut short
   * tells `onError` once; its reminders are sent by the next tick or after a restart. A read or
   * write of the state that is in flight is finished first, within the tick's deadline. Resolves
   * when the tick has ended and no timer is left. Never rejects.
   */
  stop(): Promise<void>
  /**
   * Runs one tick now, or joins the one that is running. Never rejects: failures go to `onError`.
   */
  tick(): Promise<void>
}

const stateSchema = type({
  lastRunAt: "number",
  sent: "Record<string, number>",
})

/** The state in memory once it was loaded; the port is read once per process. */
interface Memory {
  lastRunAt: number | undefined
  sent: Map<string, number>
}

/** Starts `work` and waits for it, or rejects with the signal's reason once the signal fired. */
type Within = <T>(work: () => Promise<T> | T) => Promise<T>

function until(signal: AbortSignal): Within {
  const fired = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
  // Nothing may be waiting on it when the signal fires.
  fired.catch(() => {})
  // `work` starts in this very turn or never, so nothing begins after the signal fired.
  return <T>(work: () => Promise<T> | T): Promise<T> =>
    signal.aborted ? fired : Promise.race([new Promise<T>((resolve) => resolve(work())), fired])
}

/**
 * Turns what the state port loaded into the state in memory: nothing stored starts empty, and a
 * stored state of the wrong shape answers `undefined`.
 */
function toMemory(loaded: unknown): Memory | undefined {
  const valid = loaded === null || loaded === undefined ? undefined : stateSchema(loaded)
  if (valid instanceof type.errors) return undefined
  return { lastRunAt: valid?.lastRunAt, sent: new Map(Object.entries(valid?.sent ?? {})) }
}

/**
 * Collects the task texts of what `listTasks` answered, reporting each failed source. `delivered`
 * is false when a source failed: that source's window stays open.
 */
function collectTasks(
  listed: readonly (string | ReminderSourceResult)[],
  report: (error: unknown, step: ReminderRunnerStep) => void,
): { tasks: string[]; delivered: boolean } {
  let delivered = true
  const tasks = listed.flatMap((entry) => {
    if (typeof entry === "string") return [entry]
    if ("error" in entry) {
      report(entry.error, "list-tasks")
      delivered = false
      return []
    }
    return entry.tasks
  })
  return { tasks, delivered }
}

/**
 * Fills in the defaults of the options and checks them.
 *
 * @throws {RangeError} when `intervalMs` or `tickTimeoutMs` is not positive, `catchUpMs` is less
 * than `intervalMs + tickTimeoutMs`, or `zone` is not a time zone this runtime knows.
 * @throws {TypeError} when `dateOnlyTime` is not a time of day.
 */
function resolveSettings(options: ReminderRunnerOptions) {
  const clock = options.clock ?? systemClock
  const timers = options.timers ?? systemTimerPort
  const intervalMs = options.intervalMs ?? DEFAULT_REMINDER_INTERVAL_MS
  const catchUpMs = options.catchUpMs ?? DEFAULT_REMINDER_CATCH_UP_MS
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError("intervalMs must be a positive number")
  }
  const tickTimeoutMs = options.tickTimeoutMs ?? DEFAULT_REMINDER_TICK_TIMEOUT_MS
  if (!Number.isFinite(tickTimeoutMs) || tickTimeoutMs <= 0) {
    throw new RangeError("tickTimeoutMs must be a positive number")
  }
  // Two ticks read the clock at most `intervalMs + tickTimeoutMs` apart: a tick ends within its
  // deadline and the next starts one interval later. A window shorter than that would leave a gap.
  if (!Number.isFinite(catchUpMs) || catchUpMs < intervalMs + tickTimeoutMs) {
    throw new RangeError("catchUpMs must be a number of at least intervalMs + tickTimeoutMs")
  }
  // With a zone it does not know, every date-only and floating task would silently never remind.
  if (!isValidTimeZone(options.zone)) {
    throw new RangeError("zone is not a time zone this runtime knows")
  }
  const reading = { zone: options.zone, dateOnlyTime: options.dateOnlyTime }
  // A bad `dateOnlyTime` is a configuration error: found here, not at the first tick.
  dueReminders("", { after: new Date(0), upTo: new Date(0) }, reading)
  return { clock, timers, intervalMs, catchUpMs, tickTimeoutMs, reading }
}

/**
 * Builds a runner; nothing runs until {@link ReminderRunner.start} or {@link ReminderRunner.tick}.
 *
 * @throws {RangeError} when `intervalMs` or `tickTimeoutMs` is not positive, `catchUpMs` is less
 * than `intervalMs + tickTimeoutMs`, or `zone` is not a time zone this runtime knows.
 * @throws {TypeError} when `dateOnlyTime` is not a time of day.
 */
export function createReminderRunner(options: ReminderRunnerOptions): ReminderRunner {
  const { listTasks, notify, state: port } = options
  const { clock, timers, intervalMs, catchUpMs, tickTimeoutMs, reading } = resolveSettings(options)

  const report = (error: unknown, step: ReminderRunnerStep): void => {
    try {
      options.onError(error, step)
    } catch {
      // A failing error handler must not stop the runner either.
    }
  }

  let memory: Memory | undefined
  let timedOutKey: string | undefined
  let running: Promise<void> | undefined
  let handle: ReturnType<TimerPort["set"]> | undefined
  let started = false
  /** Fires the signal of the running tick, for `stop()`. */
  let cutShort: (() => void) | undefined

  async function save(within: Within, lastRunAt: number, sent: Map<string, number>): Promise<void> {
    try {
      await within(() => port.save({ lastRunAt, sent: Object.fromEntries(sent) }))
    } catch (error) {
      report(error, "save-state")
    }
  }

  async function runTick(): Promise<void> {
    // `late` fires at the tick's deadline. `calls` is the signal of `listTasks` and `notify`: it
    // fires at the deadline too, and on `stop()`.
    const late = new AbortController()
    const calls = new AbortController()
    const deadline = timers.set(() => {
      const error = new Error(`the tick took longer than ${tickTimeoutMs} ms and was abandoned`)
      late.abort(error)
      calls.abort(error)
    }, tickTimeoutMs)
    cutShort = () => calls.abort(new Error("the runner was stopped before the tick finished"))
    try {
      await runSteps(calls.signal, late.signal)
    } finally {
      cutShort = undefined
      timers.clear(deadline)
    }
  }

  async function runSteps(signal: AbortSignal, late: AbortSignal): Promise<void> {
    // A call of the caller's ends with its signal. The state is the runner's own record, so a
    // read or write of it is given up at the deadline only: a stop waits for it.
    const within = until(signal)
    const state = until(late)
    if (!memory) {
      let loaded: unknown
      try {
        loaded = await state(() => port.load())
      } catch (error) {
        return report(error, "load-state")
      }
      memory = toMemory(loaded)
      if (!memory) {
        // Reported, then replaced by the next save: the runner starts over from now.
        report(new Error("the stored reminder state is not valid; starting from now"), "load-state")
        memory = { lastRunAt: undefined, sent: new Map() }
      }
    }

    const now = clock.now()
    const floor = now - catchUpMs
    // No state yet: start from now. After a clock that moved back, `after` is later than `now`:
    // that window is empty, and the next one starts at `now`.
    const after = Math.max(memory.lastRunAt ?? now, floor)
    // Kept even when this tick fails, so a first run that cannot read the tasks still starts here.
    memory.lastRunAt = after
    // A key at or before the floor can never be in a later window, so it is forgotten.
    for (const [key, at] of memory.sent) if (at <= floor) memory.sent.delete(key)

    let listed: readonly (string | ReminderSourceResult)[]
    try {
      listed = await within(() => listTasks(signal))
    } catch (error) {
      return report(error, "list-tasks")
    }
    // A source that failed keeps the window open, as a failed notify does: the next tick reads
    // it again, `sent` skips what the healthy sources already delivered, and the failed source's
    // reminders go out once.
    const { tasks, delivered: allRead } = collectTasks(listed, report)
    let delivered = allRead
    const window = { after: new Date(after), upTo: new Date(now) }
    const due = tasks.flatMap((ics) => dueReminders(ics, window, reading))
      .sort((left, right) => left.at.getTime() - right.at.getTime())

    // Resume after the timeout. Repeated keys across lists must not trap us in the same cycle.
    let pending = due
    if (timedOutKey !== undefined) {
      const seen = new Set<string>()
      const unique = due.filter(({ key }) => {
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      const start = unique.findIndex((r) => r.key === timedOutKey) + 1
      pending = unique.slice(start).concat(unique.slice(0, start))
      timedOutKey = undefined
    }
    for (const reminder of pending) {
      if (memory.sent.has(reminder.key)) continue
      let result: ReminderNotifyResult | void
      try {
        result = await within(() => notify(reminder, signal))
      } catch (error) {
        report(error, "notify")
        // Past the deadline, or after a stop, nothing more is started: the window stays open.
        if (late.aborted) timedOutKey = reminder.key
        if (signal.aborted) return
        delivered = false
        continue
      }
      if (result === "retry") {
        delivered = false
        report(new Error("a reminder was not delivered and will be tried again"), "notify")
        continue
      }
      if (result === "drop") {
        report(new Error("a reminder can never be delivered and was dropped"), "notify")
      }
      memory.sent.set(reminder.key, reminder.at.getTime())
      // Saved at once, so a crash later in this tick does not send it again.
      await save(state, after, memory.sent)
      if (late.aborted) return
    }
    // The window is closed only when every source was read and everything in it was delivered.
    memory.lastRunAt = delivered ? now : after
    await save(state, memory.lastRunAt, memory.sent)
  }

  function tick(): Promise<void> {
    running ??= runTick()
      // Every awaited step reports for itself; what is left is a `listTasks` result of the wrong
      // shape: not a list, or an entry that is neither a text nor a source result.
      .catch((error) => report(error, "list-tasks"))
      .finally(() => {
        running = undefined
      })
    return running
  }

  async function loop(): Promise<void> {
    handle = undefined
    await tick()
    if (started && handle === undefined) handle = timers.set(() => void loop(), intervalMs)
  }

  return {
    tick,
    start() {
      if (started) return
      started = true
      void loop()
    },
    async stop() {
      started = false
      if (handle !== undefined) timers.clear(handle)
      handle = undefined
      cutShort?.()
      await running
    },
  }
}
