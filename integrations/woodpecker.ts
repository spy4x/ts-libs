/**
 * Woodpecker CI: list a repository's recent pipelines. Read only.
 *
 * - **`readWoodpeckerPipelines({ baseUrl, token, repoId })`** reads
 *   `GET /api/repos/<repoId>/pipelines` and answers the first page, newest first, each pipeline
 *   with its number, status, event, branch, commit and times.
 *
 * Pass a personal `token` for Bearer auth or `null` for public access. `repoId` is the repository's
 * numeric id in Woodpecker (its settings page shows it), not its name. Every answer is checked
 * with arktype; a pipeline without a number, a status or its creation time fails the call.
 * Nothing throws, and the token never reaches an error.
 *
 * Shapes from Woodpecker's source (`server/model/pipeline.go`, v3): `created`, `started` and
 * `finished` are Unix seconds, `0` when the step has not happened.
 *
 * @module
 */

import { type } from "arktype"
import { failure } from "./_json-request.ts"
import { isoTime, type OpsConnection, opsGet, type OpsReadResult, opsSuccess } from "./_ops-read.ts"

export type { OpsConnection, OpsReadResult } from "./_ops-read.ts"

const MAX_BYTES = 8 * 1024 * 1024

/** Options for {@link readWoodpeckerPipelines}. */
export interface ReadWoodpeckerPipelinesOptions extends OpsConnection {
  /** A personal token from the user settings. Never logged. */
  token: string
  /** The repository's numeric id in Woodpecker. */
  repoId: number
  /** Positive page size. Omit to use the server's default. */
  perPage?: number
  /** Set to false for a single attempt when the caller schedules retries. */
  retry?: false
}

/** One pipeline run. */
export interface WoodpeckerPipeline {
  /** The run's number in its repository, as Woodpecker shows it. */
  number: number
  /** Such as `success`, `failure`, `running`, `pending`, `killed`, `error`. */
  status: string
  /** What started it, such as `push`, `pull_request`, `tag`, `cron`, `manual`. */
  event: string
  /** The branch it ran on; for a pull request, its source branch. */
  branch: string
  /** The commit's SHA. */
  commit: string
  /** ISO 8601 UTC. */
  createdAt: string
  /** ISO 8601 UTC; `null` before it starts. */
  startedAt: string | null
  /** ISO 8601 UTC; `null` before it finishes. */
  finishedAt: string | null
}

const Seconds = "number.integer >= 0"
const Pipelines = type({
  number: "number.integer > 0",
  status: "string",
  event: "string",
  branch: "string",
  commit: "string",
  created: Seconds,
  "started?": Seconds,
  "finished?": Seconds,
}).array()

/** Unix seconds as ISO 8601, or `null` for `0` (not yet). */
const timeOf = (seconds: number | undefined): string | null =>
  seconds === undefined || seconds === 0 ? null : isoTime(seconds * 1000) ?? null

/**
 * Lists a repository's recent pipelines, newest first. Pass `token: null` for public access.
 * Never throws.
 *
 * @example
 * ```ts
 * const read = await readWoodpeckerPipelines({
 *   baseUrl: "https://ci.example.com",
 *   token: "<Woodpecker personal token>",
 *   repoId: 7,
 * })
 * if (read.success) console.log(read.output.filter((run) => run.status === "failure").length)
 * ```
 */
export const readWoodpeckerPipelines = async (
  options:
    | ReadWoodpeckerPipelinesOptions
    | (Omit<ReadWoodpeckerPipelinesOptions, "token"> & { token: null }),
): Promise<OpsReadResult<WoodpeckerPipeline[]>> => {
  if (typeof options !== "object" || options === null) {
    return failure("invalid options: expected an options object")
  }
  const { repoId, token, perPage, retry } = options
  if (!Number.isSafeInteger(repoId) || repoId <= 0) {
    return failure("invalid options: repoId must be a positive integer")
  }
  if (perPage !== undefined && (!Number.isSafeInteger(perPage) || perPage <= 0)) {
    return failure("invalid options: perPage must be a positive integer")
  }
  if (retry !== undefined && retry !== false) {
    return failure("invalid options: retry must be false or omitted")
  }
  const read = await opsGet({
    service: "woodpecker",
    options,
    auth: token === null ? undefined : { token },
    query: perPage === undefined ? undefined : { perPage: String(perPage) },
    retry,
    path: `/api/repos/${repoId}/pipelines`,
    maxBytes: MAX_BYTES,
  })
  if (!read.ok) return failure(read.error)
  const answer = Pipelines(read.body)
  if (answer instanceof type.errors) return failure("woodpecker answer is not a pipeline list")
  const pipelines: WoodpeckerPipeline[] = []
  for (const pipeline of answer) {
    const createdAt = timeOf(pipeline.created)
    if (createdAt === null) return failure(`woodpecker pipeline ${pipeline.number} has no time`)
    pipelines.push({
      number: pipeline.number,
      status: pipeline.status,
      event: pipeline.event,
      branch: pipeline.branch,
      commit: pipeline.commit,
      createdAt,
      startedAt: timeOf(pipeline.started),
      finishedAt: timeOf(pipeline.finished),
    })
  }
  return opsSuccess(pipelines)
}
