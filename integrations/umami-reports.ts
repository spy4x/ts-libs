/**
 * An Umami website's Goal and Funnel reports kept as code: {@link syncUmamiReports}. Private to the
 * package: import `./umami.ts`, which re-exports all of it.
 * @module
 */

import { readRedirectFailure } from "./_redirect.ts"
import {
  checkConnection,
  cleanMessage,
  describeApiFailure,
  describeThrown,
  getJson,
  isName,
  readFailure,
  readJson,
  toCount,
  type UmamiConnection,
  type UmamiReadResult,
  UUID_PATTERN,
} from "./_umami-shared.ts"

/** Saved reports asked for per page, and the most pages read before a list counts as endless. */
const REPORT_PAGE_SIZE = 100
const MAX_REPORT_PAGES = 20

/**
 * One thing a visitor does: views a page (`path`; a leading or trailing `*` matches any text there,
 * so `/docs/*` is every docs page) or sends a custom event (`event`, by its name).
 */
export interface UmamiStep {
  /** `path` for a page view, `event` for a custom event. */
  type: "path" | "event"
  /** The path or the event's name. */
  value: string
}

/** A saved Goal report: how many visitors did one thing. */
export interface UmamiGoalReport {
  /** Always `goal`. */
  type: "goal"
  /** The report's name in Umami, unique among the reports passed: reports are matched by it. */
  name: string
  /** What the report answers; empty by default. */
  description?: string
  /** What counts as reaching the goal. */
  parameters: UmamiStep
}

/** A saved Funnel report: of the visitors who did the first step, how many went on to each next. */
export interface UmamiFunnelReport {
  /** Always `funnel`. */
  type: "funnel"
  /** The report's name in Umami, unique among the reports passed: reports are matched by it. */
  name: string
  /** What the report answers; empty by default. */
  description?: string
  /** `window`: minutes a visitor has from the first step to the last; `steps`: two or more. */
  parameters: { window: number; steps: UmamiStep[] }
}

/** A Goal or Funnel report as code wants it to exist in Umami. */
export type UmamiReport = UmamiGoalReport | UmamiFunnelReport

/** Options for {@link syncUmamiReports}. */
export interface UmamiReportsSync extends UmamiConnection {
  /** A Bearer token of an Umami user who may edit the website's reports. Never logged. */
  token: string
  /** The website's id, from its settings in Umami. */
  websiteId: string
  /** Every report to exist, matched to the saved ones by name. */
  reports: UmamiReport[]
  /** Read and plan, but send no write. */
  dryRun?: boolean
  /**
   * Saved reports to delete: one whose name is exactly one of `names`, that `reports` does not
   * declare, and whose description contains `marker`. A report made by hand lacks the marker and
   * stays. Keep a name here after its deletion, so an instance that missed that run is cleaned too.
   */
  retire?: { names: string[]; marker: string }
}

/** What {@link syncUmamiReports} did, or would do in a dry run, to one report. */
export interface UmamiReportChange {
  /** `create`, `update`, `unchanged` or `delete`. */
  action: "create" | "update" | "unchanged" | "delete"
  /** The report's name. */
  name: string
  /** The saved report's id; for a create, the id Umami gave it, `null` in a dry run. */
  id: string | null
}

/** Outcome of {@link syncUmamiReports}: the changes in order, or why not, with the HTTP status. */
export type UmamiReportsResult = UmamiReadResult<UmamiReportChange[]>

interface SavedReport {
  id: string
  name: string
  type: string
  description: string
  parameters: unknown
}

const isStep = (value: unknown): value is UmamiStep => {
  const { type, value: text } = (value ?? {}) as Record<string, unknown>
  return (type === "path" || type === "event") && isName(text)
}

/** Why `report` cannot be saved, or `undefined` when it can. */
const checkReport = (report: unknown, at: string): string | undefined => {
  const { type, name, description, parameters } = (report ?? {}) as Record<string, unknown>
  if (type !== "goal" && type !== "funnel") return `${at}.type must be "goal" or "funnel"`
  if (!isName(name)) return `${at}.name is empty`
  if (description !== undefined && typeof description !== "string") {
    return `${at}.description must be text`
  }
  if (type === "goal") {
    return isStep(parameters) ? undefined : `${at}.parameters must be a path or an event`
  }
  const { window, steps } = (parameters ?? {}) as Record<string, unknown>
  return Number.isInteger(window) && (window as number) > 0 && Array.isArray(steps) &&
      steps.length >= 2 && steps.every(isStep)
    ? undefined
    : `${at}.parameters must be a window of whole minutes and two or more steps`
}

/** The body Umami stores for `report`, with only the fields Umami reads. */
const reportBody = (websiteId: string, report: UmamiReport) => ({
  websiteId,
  type: report.type,
  name: report.name,
  description: report.description ?? "",
  parameters: report.type === "goal"
    ? { type: report.parameters.type, value: report.parameters.value }
    : {
      window: report.parameters.window,
      steps: report.parameters.steps.map(({ type, value }) => ({ type, value })),
    },
})

/** `value` as JSON with object keys sorted, so key order never counts as a change. */
const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)}}`
  }
  return JSON.stringify(value)
}

/** Saved parameters, which an older Umami returns as a JSON string. */
const savedParameters = (value: unknown): unknown => {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/** One page of `GET /api/reports`, or `undefined` when the answer is not one. */
const parseReportPage = (body: unknown): { data: SavedReport[]; count: number } | undefined => {
  const { data, count } = (body ?? {}) as Record<string, unknown>
  const total = toCount(count)
  if (!Array.isArray(data) || total === undefined) return undefined
  const reports: SavedReport[] = []
  for (const row of data) {
    const { id, name, type, description, parameters } = (row ?? {}) as Record<string, unknown>
    if (typeof id !== "string" || typeof name !== "string" || typeof type !== "string") {
      return undefined
    }
    if (description !== null && description !== undefined && typeof description !== "string") {
      return undefined
    }
    reports.push({ id, name, type, description: description ?? "", parameters })
  }
  return { data: reports, count: total }
}

/**
 * Makes a website's saved Goal and Funnel reports match `reports`, and returns what it changed.
 * Never throws.
 *
 * It lists every saved report of the website (all pages), matches each declared report by name,
 * updates a match whose type, description or parameters differ, creates a missing one, deletes
 * the retired ones `retire` names, and leaves every other report alone. Idempotent: a second run
 * plans only `unchanged`. A failed write ends the run and names the report; the writes before it
 * stay, and a second run finishes the rest. With `dryRun`, it returns the plan after the list and
 * sends no write.
 *
 * @example
 * ```ts
 * declare const token: string, websiteId: string
 *
 * const result = await syncUmamiReports({
 *   baseUrl: "https://stats.example.com",
 *   token,
 *   websiteId,
 *   reports: [
 *     { type: "goal", name: "Goal: signup", parameters: { type: "event", value: "signup" } },
 *     {
 *       type: "funnel",
 *       name: "Funnel: /pricing → signup",
 *       parameters: {
 *         window: 60,
 *         steps: [{ type: "path", value: "/pricing" }, { type: "event", value: "signup" }],
 *       },
 *     },
 *   ],
 * })
 * if (!result.success) console.error(result.error)
 * ```
 */
export const syncUmamiReports = async (options: UmamiReportsSync): Promise<UmamiReportsResult> => {
  const checked = checkReportSync(options)
  if (!checked.success) return checked
  const listed = await listReports(options, checked.websiteId)
  if (!listed.success) return listed
  const plan = planReports(checked, listed.output)
  if (checked.dryRun) return { success: true, output: plan.map(({ change }) => change), error: "" }
  return applyReports(checked, plan)
}

/** Validate the whole declaration before the first request. */
const checkReportSync = (options: UmamiReportsSync) => {
  if (typeof options !== "object" || options === null) {
    return readFailure("invalid options: expected an options object")
  }
  const connection = checkConnection(options)
  if (typeof connection === "string") return readFailure(connection)
  const { token, websiteId, reports, dryRun = false, retire } = options
  const refuse = (why: string) => readFailure(`invalid options: ${why}`)
  if (!isName(token)) return refuse("token is empty")
  if (typeof websiteId !== "string" || !UUID_PATTERN.test(websiteId)) {
    return refuse("websiteId must be a UUID")
  }
  if (!Array.isArray(reports)) return refuse("reports must be a list")
  const names = new Set<string>()
  for (const [index, report] of reports.entries()) {
    const why = checkReport(report, `reports[${index}]`)
    if (why !== undefined) return refuse(why)
    if (names.has(report.name)) return refuse(`report "${report.name}" is declared twice`)
    names.add(report.name)
  }
  if (typeof dryRun !== "boolean") return refuse("dryRun must be true or false")
  if (retire !== undefined) {
    if (!Array.isArray(retire?.names) || !retire.names.every(isName)) {
      return refuse("retire.names must be a list of report names")
    }
    // An empty marker is in every description, so it would delete reports made by hand.
    if (!isName(retire.marker)) return refuse("retire.marker is empty")
  }
  return { success: true as const, connection, token, websiteId, reports, dryRun, retire, names }
}

type CheckedSync = Extract<ReturnType<typeof checkReportSync>, { success: true }>

/** Read all saved reports before planning any changes. */
const listReports = async (
  options: UmamiReportsSync,
  websiteId: string,
): Promise<UmamiReadResult<SavedReport[]>> => {
  const saved: SavedReport[] = []
  for (let page = 1;; page++) {
    if (page > MAX_REPORT_PAGES) {
      return readFailure(`listing reports failed (more than ${MAX_REPORT_PAGES} pages)`)
    }
    const read = await getJson(
      options,
      "reports",
      { websiteId, page, pageSize: REPORT_PAGE_SIZE },
      parseReportPage,
    )
    if (!read.success) return readFailure(`listing reports failed: ${read.error}`, read.status)
    saved.push(...read.output.data)
    if (read.output.data.length === 0 || saved.length >= read.output.count) break
  }
  return { success: true, output: saved, error: "" }
}

/** Match declarations by name, then append eligible retirements. */
const planReports = ({ reports, websiteId, retire, names }: CheckedSync, saved: SavedReport[]) => {
  const plan: Array<{ change: UmamiReportChange; body?: ReturnType<typeof reportBody> }> = []
  for (const report of reports) {
    const body = reportBody(websiteId, report)
    const match = saved.find((row) => row.name === report.name)
    if (match === undefined) {
      plan.push({ change: { action: "create", name: report.name, id: null }, body })
      continue
    }
    const same = match.type === body.type && match.description === body.description &&
      stableJson(savedParameters(match.parameters)) === stableJson(body.parameters)
    plan.push({
      change: { action: same ? "unchanged" : "update", name: report.name, id: match.id },
      ...(same ? {} : { body }),
    })
  }
  for (const row of saved) {
    if (
      retire !== undefined && retire.names.includes(row.name) && !names.has(row.name) &&
      row.description.includes(retire.marker)
    ) {
      plan.push({ change: { action: "delete", name: row.name, id: row.id } })
    }
  }
  return plan
}

/** Write changes in order, stopping at the first failure. */
const applyReports = async (
  { connection, token }: CheckedSync,
  plan: ReturnType<typeof planReports>,
): Promise<UmamiReportsResult> => {
  const { base, doFetch, requestTimeoutMs } = connection
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  }
  const output: UmamiReportChange[] = []
  for (const { change, body } of plan) {
    if (change.action === "unchanged") {
      output.push(change)
      continue
    }
    const path = change.id === null ? "" : `/${encodeURIComponent(change.id)}`
    const failed = (why: string, status: number | null = null) =>
      readFailure(`${change.action} "${cleanMessage(change.name, token)}" failed (${why})`, status)
    try {
      const response = await doFetch(`${base}/api/reports${path}`, {
        method: change.action === "delete" ? "DELETE" : "POST",
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // Following a redirect would carry the bearer token to wherever `Location` points.
        redirect: "manual",
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
      const redirected = await readRedirectFailure(response)
      if (redirected !== undefined) return failed(redirected, response.status)
      const answer = await readJson(response)
      if (!response.ok) {
        return failed(describeApiFailure(answer, response.status, token), response.status)
      }
      const id = (answer as { id?: unknown } | undefined)?.id
      output.push(
        change.action === "create" ? { ...change, id: typeof id === "string" ? id : null } : change,
      )
    } catch (cause) {
      return failed(`request failed: ${describeThrown(cause, requestTimeoutMs)}`)
    }
  }
  return { success: true, output, error: "" }
}
