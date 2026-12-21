/**
 * VictoriaMetrics and vmalert: run an instant PromQL query, and list the alerts that fire. Read
 * only.
 *
 * - **`queryVictoriaMetrics({ baseUrl, query, auth? })`** reads `/api/v1/query` and answers the
 *   samples of a vector result, each with its labels, its time and its value. A result that is no
 *   vector (a scalar, a matrix) fails the call: wrap the expression in a vector function, such as
 *   `vector(…)`, to read a scalar.
 * - **`readFiringVmalertAlerts({ baseUrl, auth? })`** reads vmalert's `/api/v1/alerts` and
 *   answers the alerts in the `firing` state; pending ones are left out. `baseUrl` is vmalert's
 *   own address, or VictoriaMetrics' with the `/vmalert` path it proxies vmalert under.
 *
 * `auth` is a Bearer token or a user name and password, for a server behind a proxy. Values are
 * numbers: `NaN`, `+Inf` and `-Inf` included. Every answer is checked with arktype. Nothing throws,
 * and no credential reaches an error.
 *
 * Shapes from the Prometheus HTTP API (`prometheus.io/docs/prometheus/latest/querying/api`), which
 * both implement.
 *
 * @module
 */

import { type } from "arktype"
import { cleanText, failure } from "./_json-request.ts"
import {
  isoFromText,
  isoTime,
  type OpsAuth,
  type OpsConnection,
  opsGet,
  type OpsReadResult,
  opsSuccess,
} from "./_ops-read.ts"

export type { OpsAuth, OpsConnection, OpsReadResult } from "./_ops-read.ts"

const MAX_BYTES = 8 * 1024 * 1024

/** Options for {@link queryVictoriaMetrics}. */
export interface QueryVictoriaMetricsOptions extends OpsConnection {
  /** A PromQL or MetricsQL expression, such as `sum(rate(http_requests_total[1h])) by (code)`. */
  query: string
  /** Credentials, for a server behind a proxy; none by default. */
  auth?: OpsAuth
}

/** Options for {@link readFiringVmalertAlerts}. */
export interface ReadFiringVmalertAlertsOptions extends OpsConnection {
  /** Credentials, for a vmalert behind a proxy; none by default. */
  auth?: OpsAuth
}

/** One sample of a vector result. */
export interface VictoriaMetricsSample {
  /** The series' labels, `__name__` included when the result keeps it. */
  labels: Record<string, string>
  /** When the sample was evaluated, ISO 8601 UTC. */
  time: string
  /** The sample's value; `NaN`, `Infinity` and `-Infinity` included. */
  value: number
}

/** One firing alert. */
export interface VmalertAlert {
  /** The alerting rule's name (`alertname`). */
  name: string
  /** The alert's labels, `alertname` and `severity` included when the rule sets them. */
  labels: Record<string, string>
  /** The rule's annotations, such as `summary`; empty when it has none. */
  annotations: Record<string, string>
  /** When the alert became active, ISO 8601 UTC. */
  activeAt: string
  /** The expression's value when the alert was last evaluated. */
  value: number
}

const Labels = type({ "[string]": "string" })
const Query = type({
  status: "'success'",
  data: { resultType: "string", result: "unknown[]" },
})
const Sample = type({ metric: Labels, value: ["number", "string"] })
const Alert = type({
  "name?": "string",
  state: "string",
  labels: Labels,
  "annotations?": Labels.or("null"),
  activeAt: "string",
  value: "string",
})
const Alerts = type({ status: "'success'", data: { alerts: Alert.array() } })

/** A Prometheus sample value: a decimal number, `NaN`, `+Inf` or `-Inf`. */
const toValue = (text: string): number | undefined => {
  if (text === "NaN") return NaN
  if (text === "+Inf" || text === "Inf") return Infinity
  if (text === "-Inf") return -Infinity
  if (text.trim() === "") return undefined
  const value = Number(text)
  return Number.isFinite(value) ? value : undefined
}

/**
 * Runs an instant query and answers its vector's samples. Never throws.
 *
 * @example
 * ```ts
 * const read = await queryVictoriaMetrics({
 *   baseUrl: "https://metrics.example.com",
 *   query: "up == 0",
 * })
 * if (read.success) for (const sample of read.output) console.log(sample.labels.job)
 * ```
 */
export const queryVictoriaMetrics = async (
  options: QueryVictoriaMetricsOptions,
): Promise<OpsReadResult<VictoriaMetricsSample[]>> => {
  if (typeof options !== "object" || options === null) {
    return failure("invalid options: expected an options object")
  }
  if (typeof options.query !== "string" || options.query.trim() === "") {
    return failure("invalid options: query is empty")
  }
  const read = await opsGet({
    service: "victoriametrics",
    options,
    auth: options.auth,
    path: "/api/v1/query",
    query: { query: options.query },
    maxBytes: MAX_BYTES,
  })
  if (!read.ok) return failure(read.error)
  const answer = Query(read.body)
  if (answer instanceof type.errors) {
    return failure("victoriametrics answer is not a query result")
  }
  if (answer.data.resultType !== "vector") {
    return failure(
      `victoriametrics answered a ${cleanText(answer.data.resultType, [])}, not a vector`,
    )
  }
  const samples: VictoriaMetricsSample[] = []
  for (const item of answer.data.result) {
    const sample = Sample(item)
    const time = sample instanceof type.errors ? undefined : isoTime(sample.value[0] * 1000)
    const value = sample instanceof type.errors ? undefined : toValue(sample.value[1])
    if (sample instanceof type.errors || time === undefined || value === undefined) {
      return failure("victoriametrics answered a sample that is not [time, value]")
    }
    samples.push({ labels: sample.metric, time, value })
  }
  return opsSuccess(samples)
}

/**
 * Lists the alerts vmalert has in the `firing` state. Never throws.
 *
 * @example
 * ```ts
 * const read = await readFiringVmalertAlerts({ baseUrl: "https://alerts.example.com" })
 * if (read.success) for (const alert of read.output) console.log(alert.name, alert.activeAt)
 * ```
 */
export const readFiringVmalertAlerts = async (
  options: ReadFiringVmalertAlertsOptions,
): Promise<OpsReadResult<VmalertAlert[]>> => {
  if (typeof options !== "object" || options === null) {
    return failure("invalid options: expected an options object")
  }
  const read = await opsGet({
    service: "vmalert",
    options,
    auth: options.auth,
    path: "/api/v1/alerts",
    maxBytes: MAX_BYTES,
  })
  if (!read.ok) return failure(read.error)
  const answer = Alerts(read.body)
  if (answer instanceof type.errors) return failure("vmalert answer is not an alerts list")
  const alerts: VmalertAlert[] = []
  for (const alert of answer.data.alerts) {
    if (alert.state !== "firing") continue
    const name = alert.name ?? alert.labels.alertname
    const activeAt = isoFromText(alert.activeAt)
    const value = toValue(alert.value)
    if (name === undefined || activeAt === undefined || value === undefined) {
      return failure("vmalert answered an alert without a name, a valid activeAt or a value")
    }
    alerts.push({
      name,
      labels: alert.labels,
      annotations: alert.annotations ?? {},
      activeAt,
      value,
    })
  }
  return opsSuccess(alerts)
}
