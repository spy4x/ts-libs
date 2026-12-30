import { type } from "arktype"

const ci = "https://ci.antonshubin.com"
const github = "https://api.github.com/repos/spy4x/ts-libs/issues"
const bot = "github-actions[bot]"
const marker = "<!-- hourly-report -->"
const history = type({
  number: "number.integer > 0",
  commit: /^[0-9a-f]{40}$/,
  branch: "string > 0",
  event: "string > 0",
  cron: "string > 0",
  status: "string > 0",
}).array()
const message = type({ user: { login: "string" }, body: "string | null" })
const issue = message.and({
  number: "number.integer > 0",
  state: "'open' | 'closed'",
  "pull_request?": "object",
})

/** Every page of `main`'s cron runs; an HTTP error or a malformed row throws. */
async function cronHistory(fetchImpl: typeof fetch) {
  const first = new Map<string, typeof history.infer[number]>()
  const endpoint = `${ci}/api/repos/10/pipelines?event=cron&branch=main&perPage=50`
  for (let page = 1;; page++) {
    const response = await fetchImpl(`${endpoint}&page=${page}`, {
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`Woodpecker history returned HTTP ${response.status}`)
    const runs = history.assert(await response.json())
    for (const run of runs) {
      if (run.event !== "cron" || run.branch !== "main" || run.cron !== "hourly") continue
      const prior = first.get(run.commit)
      if (!prior || run.number < prior.number) first.set(run.commit, run)
    }
    if (runs.length < 50) return Array.from(first.values()).sort((a, b) => a.number - b.number)
  }
}

/** Each serialized poll reconciles all failed runs against bot posts, including closed issues. */
export async function reportHourly(token: string, fetchImpl: typeof fetch = fetch) {
  const runs = await cronHistory(fetchImpl)
  if (!runs.some((run) => ["failure", "error", "success"].includes(run.status))) return

  async function request(path: string, data?: object, method = "POST") {
    const response = await fetchImpl(github + path, {
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      method: data ? method : "GET",
      body: data && JSON.stringify(data),
    })
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`)
    return response.json()
  }

  const reported = new Set<number>()
  const open: { number: number; latest: number }[] = []
  function acknowledge(body: string, report: { latest: number }) {
    for (const match of body.matchAll(/<!-- hourly-run:(\d+) -->/g)) {
      const number = Number(match[1])
      reported.add(number)
      report.latest = Math.max(report.latest, number)
    }
  }

  for (let page = 1;; page++) {
    const reports = issue.array().assert(
      await request(`?creator=${encodeURIComponent(bot)}&state=all&per_page=100&page=${page}`),
    )
    for (const report of reports) {
      if (report.pull_request || report.user.login !== bot || !report.body?.includes(marker)) {
        continue
      }
      const incident = { number: report.number, latest: 0 }
      if (report.state === "open") open.push(incident)
      acknowledge(report.body, incident)
      for (let i = 1;; i++) {
        const comments = message.array().assert(
          await request(`/${report.number}/comments?per_page=100&page=${i}`),
        )
        for (const comment of comments) {
          if (comment.user.login === bot && comment.body) acknowledge(comment.body, incident)
        }
        if (comments.length < 100) break
      }
    }
    if (reports.length < 100) break
  }
  // Replay success boundaries in pipeline order, including incidents missed between polls.
  open.sort((a, b) => b.latest - a.latest)
  const agent = "<!-- agent -->"
  let remaining = 200
  let lines: string[] = []
  let deferred = false
  for (const run of [...runs, undefined]) {
    if (run && run.status !== "success") {
      if ((run.status === "failure" || run.status === "error") && !reported.has(run.number)) {
        if (!remaining) {
          deferred = true
          continue
        }
        const { number, commit } = run
        lines.push(
          `- [Run ${number}](${ci}/repos/10/pipeline/${number}) failed on ${commit}. ` +
            `<!-- hourly-run:${number} -->`,
        )
        remaining--
      }
      continue
    }
    // An older green cannot close a report for a newer failure that finished first.
    const recovered = run?.status === "success"
    const current = open.at(-1)
    let incident = current && (!recovered || current.latest < run.number)
      ? open.pop()?.number
      : undefined
    if (lines.length && incident) {
      await request(`/${incident}/comments`, { body: [agent, ...lines].join("\n") })
    } else if (lines.length) {
      const created = await request("", {
        title: "Hourly checks failed on main",
        labels: ["p1-critical"],
        body: [
          agent,
          '<!-- issue-origin {"v":1,"provider":"unknown","model":"unknown","effort":"unknown",' +
          '"actor":"background","trigger":"other","why":"Hourly checks failed on main."} -->',
          marker,
          "A later successful hourly suite on main closes this issue automatically.",
          "",
          ...lines,
        ].join("\n"),
      })
      incident = type({ number: "number.integer > 0" }).assert(created).number
    }
    if (deferred) return
    if (incident && recovered) {
      await request(`/${incident}`, { state: "closed" }, "PATCH")
    }
    lines = []
  }
}

if (import.meta.main) {
  const token = Deno.env.get("GITHUB_TOKEN")
  if (!token) throw new Error("Missing GITHUB_TOKEN")
  await reportHourly(token)
}
