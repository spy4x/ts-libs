import { type } from "arktype"

const sha = /^[0-9a-f]{40}$/
const pipeline = type({
  number: "number.integer > 0",
  event: "string > 0",
  "cron?": "string | null",
  branch: "string > 0",
  ref: "string > 0",
  commit: sha,
  status: "string > 0",
})
const history = pipeline.array()
const detail = pipeline.and({
  workflows: type({
    state: "'success'",
    children: type({ name: "string", state: "string" }).array(),
  }).array(),
})
const required = [
  "added-lines",
  "check",
  "runtimes",
  "jsr-exists",
  "integration",
  "integration-postgres-18",
  "vips",
]

/** Only the release recipe can defer tagging to its next tick. */
export async function releasePass(commit: string, fetchImpl: typeof fetch, wait = false) {
  if (!sha.test(commit)) throw new Error("Expected a full commit SHA")
  const signal = AbortSignal.timeout(25_000)
  async function read(path: string) {
    signal.throwIfAborted()
    const response = await fetchImpl("https://ci.antonshubin.com/api/repos/10/pipelines" + path, {
      signal,
    })
    if (!response.ok) throw new Error(`Woodpecker returned HTTP ${response.status}`)
    return response.json()
  }

  let failure: string | undefined
  let activePush = false
  for (const event of ["push", "cron"]) {
    const matches = (row: typeof pipeline.infer) =>
      row.branch === "main" && row.ref === "refs/heads/main" && row.commit === commit &&
      row.event === event && (event === "push" || row.cron === "hourly")
    let run: typeof pipeline.infer | undefined
    for (let page = 1;; page++) {
      const rows = history.assert(await read(`?event=${event}&branch=main&perPage=50&page=${page}`))
      // Push: the newest run decides, as a restart gets a higher number. Hourly: the lowest
      // decides, as hourly.ts makes every duplicate skip its work yet report success.
      for (const row of rows) {
        const wins = !run || (event === "push" ? row.number > run.number : row.number < run.number)
        if (matches(row) && wins) run = row
      }
      if ((event === "push" && run) || rows.length < 50) break
    }
    if (!run) continue
    if (["pending", "running"].includes(run.status)) {
      activePush ||= event === "push"
      continue
    }
    if (run.status !== "success") {
      failure = `Woodpecker #${run.number}: ${run.status}`
      continue
    }
    const result = detail.assert(await read(`/${run.number}`))
    if (!matches(result) || result.number !== run.number || result.status !== "success") {
      throw new Error(`Woodpecker #${run.number} mismatch for ${commit}`)
    }
    const steps = result.workflows.flatMap((workflow) => workflow.children)
    for (const name of required) {
      const checks = steps.filter((step) => step.name === name)
      if (checks.length !== 1 || checks[0].state !== "success") {
        throw new Error(`Woodpecker #${run.number} missing successful ${name}`)
      }
    }
    return "ready"
  }
  // A push run still going can pass yet, and the background lead never retries an error.
  if (failure && !activePush) throw new Error(failure)
  if (wait) return "pending"
  throw new Error(`Full pass pending for ${commit}`)
}

if (import.meta.main) {
  const [mode, commit] = Deno.args
  if (Deno.args.length !== 2 || !["recipe", "require"].includes(mode)) {
    throw new Error("Expected release-pass.ts recipe|require <SHA>")
  }
  console.log(await releasePass(commit, fetch, mode === "recipe"))
}
