import { type } from "arktype"

const history = type({
  number: "number.integer > 0",
  branch: "string > 0",
  event: "string > 0",
  cron: "string > 0",
  commit: /^[0-9a-f]{40}$/,
}).array()

/** Only the lowest pipeline number may run, even when a later tick starts first. */
export async function runHourly(
  number: number,
  commit: string,
  fetchImpl: typeof fetch,
  mark: (first: string) => Promise<void>,
): Promise<void> {
  const endpoint =
    "https://ci.antonshubin.com/api/repos/10/pipelines?event=cron&branch=main&perPage=50"
  const signal = AbortSignal.timeout(30_000)
  let first = number
  let found = false
  for (let page = 1;; page++) {
    const response = await fetchImpl(`${endpoint}&page=${page}`, { signal })
    if (!response.ok) throw new Error(`Woodpecker history returned HTTP ${response.status}`)
    const rows = history.assert(await response.json())
    for (const row of rows) {
      if (
        row.event !== "cron" || row.branch !== "main" || row.cron !== "hourly" ||
        row.commit !== commit
      ) continue
      if (row.number === number) found = true
      first = Math.min(first, row.number)
    }
    if (rows.length < 50) break
  }
  if (!found) throw new Error(`Missing hourly main #${number} for ${commit} in Woodpecker history`)
  console.log(`Hourly main ${commit}: see #${first} for the full suite`)
  if (first !== number) {
    console.log(`Skipping duplicate #${number}`)
    await mark(String(first))
  }
}

if (import.meta.main) {
  const number = Number(Deno.env.get("CI_PIPELINE_NUMBER"))
  const commit = Deno.env.get("CI_COMMIT_SHA")
  if (!commit || !number) throw new Error("Missing CI_COMMIT_SHA or CI_PIPELINE_NUMBER")
  await runHourly(
    number,
    commit,
    fetch,
    (first) => Deno.writeTextFile("/woodpecker/skip-hourly", first),
  )
}
