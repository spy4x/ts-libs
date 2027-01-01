import { expect } from "@std/expect"
import { parse } from "@std/yaml"
import { releasePass } from "./release-pass.ts"

const commit = "a".repeat(40)
const push = {
  number: 42,
  event: "push",
  branch: "main",
  ref: "refs/heads/main",
  commit,
  status: "success",
}
const hourly = { ...push, event: "cron", cron: "hourly" }
const steps = [
  "added-lines",
  "check",
  "runtimes",
  "jsr-exists",
  "integration",
  "integration-postgres-18",
  "vips",
]
const children = steps.map((name) => ({ name, state: "success" }))
const workflows = [{ state: "success", children }]

function history(
  pushes: unknown[],
  ticks: unknown[] = [],
  detail: unknown = { ...push, workflows },
) {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    const url = new URL(String(input))
    const rows = url.searchParams.get("event") === "push" ? pushes : ticks
    const offset = (Number(url.searchParams.get("page")) - 1) * 50
    return Promise.resolve(
      Response.json(url.pathname.endsWith("/pipelines") ? rows.slice(offset, offset + 50) : detail),
    )
  }
}

Deno.test("a full push on the exact main commit permits release", async () => {
  expect(await releasePass(commit, history([push]))).toBe("ready")
})

Deno.test("only the lowest hourly number counts across pages", async () => {
  const ticks = [...Array.from({ length: 50 }, (_, i) => ({ ...hourly, number: 43 + i })), hourly]
  const full = { ...hourly, workflows }
  expect(await releasePass(commit, history([], ticks, full))).toBe("ready")
  ticks[50] = { ...hourly, status: "failure" }
  await expect(releasePass(commit, history([], ticks, full))).rejects.toThrow("failure")
})

const newer = { ...push, number: 43 }
const newerDetail = { ...newer, workflows }

Deno.test("a green restart replaces a stopped push run in either row order", async () => {
  for (const status of ["canceled", "failure", "error", "killed"]) {
    for (const rows of [[{ ...push, status }, newer], [newer, { ...push, status }]]) {
      expect(await releasePass(commit, history(rows, [], newerDetail))).toBe("ready")
    }
  }
})

Deno.test("a newer stopped push run blocks an older green one", async () => {
  for (const status of ["failure", "error", "killed", "canceled"]) {
    const api = history([{ ...newer, status }, push])
    await expect(releasePass(commit, api, true)).rejects.toThrow(`#43: ${status}`)
  }
})

Deno.test("a newer active push run waits over an older finished one", async () => {
  for (const older of ["success", "failure"]) {
    for (const status of ["pending", "running"]) {
      const api = history([{ ...newer, status }, { ...push, status: older }])
      expect(await releasePass(commit, api, true)).toBe("pending")
      await expect(releasePass(commit, api)).rejects.toThrow("pending")
    }
  }
})

Deno.test("an active restarted push run waits over a failed hourly run", async () => {
  for (const status of ["pending", "running"]) {
    const rows = [{ ...newer, status }, { ...push, status: "canceled" }]
    const api = history(rows, [{ ...hourly, number: 40, status: "failure" }])
    expect(await releasePass(commit, api, true)).toBe("pending")
    await expect(releasePass(commit, api)).rejects.toThrow("pending")
  }
})

Deno.test("a green restarted push run outweighs a failed hourly run", async () => {
  const ticks = [{ ...hourly, number: 40, status: "failure" }]
  const api = history([newer, { ...push, status: "canceled" }], ticks, newerDetail)
  expect(await releasePass(commit, api)).toBe("ready")
})

Deno.test("a green hourly run outweighs a failed newest push run", async () => {
  const rows = [{ ...newer, status: "failure" }, push]
  const full = { ...hourly, number: 40, workflows }
  expect(await releasePass(commit, history(rows, [{ ...hourly, number: 40 }], full))).toBe("ready")
})

Deno.test("a failed push run stops the recipe while an hourly run is active", async () => {
  const api = history([{ ...push, status: "failure" }], [{ ...hourly, status: "running" }])
  await expect(releasePass(commit, api, true)).rejects.toThrow("#42: failure")
})

Deno.test("a partial newest push run never falls back to an older full one", async () => {
  for (const step of children) {
    const skipped = { ...step, state: "skipped" }
    for (
      const partial of [
        children.filter((c) => c !== step),
        children.map((c) => c === step ? skipped : c),
      ]
    ) {
      const detail = { ...newer, workflows: [{ state: "success", children: partial }] }
      await expect(releasePass(commit, history([newer, push], [], detail))).rejects.toThrow(
        `#43 missing successful ${step.name}`,
      )
    }
  }
})

Deno.test("the newest push run is found on a later history page", async () => {
  const other = { ...push, commit: "b".repeat(40) }
  const rows = [
    ...Array.from({ length: 50 }, (_, i) => ({ ...other, number: 93 - i })),
    { ...push, status: "canceled" },
    newer,
  ]
  expect(await releasePass(commit, history(rows, [], newerDetail))).toBe("ready")
})

Deno.test("missing, unrelated and active runs wait only in the release recipe", async () => {
  for (
    const rows of [[], [{ ...push, status: "pending" }], [{ ...push, status: "running" }], [
      { ...push, commit: "b".repeat(40) },
      { ...push, branch: "topic" },
      { ...push, ref: "refs/tags/v1" },
      { ...push, event: "pull_request" },
    ]]
  ) {
    const api = history(rows, [{ ...hourly, cron: "nightly" }])
    expect(await releasePass(commit, api, true)).toBe("pending")
    await expect(releasePass(commit, api)).rejects.toThrow("pending")
  }
})

Deno.test("failed and canceled pipelines stop even the release recipe", async () => {
  for (const status of ["failure", "error", "killed", "canceled"]) {
    await expect(releasePass(commit, history([{ ...push, status }]), true)).rejects.toThrow(status)
  }
})

Deno.test("a partial or skipped suite cannot authorize a tag", async () => {
  for (const step of children) {
    const skipped = { ...step, state: "skipped" }
    const incomplete = [
      children.filter((c) => c !== step),
      [...children, skipped],
      children.map((c) => c === step ? skipped : c),
    ]
    for (const partial of incomplete) {
      const detail = { ...push, workflows: [{ state: "success", children: partial }] }
      await expect(releasePass(commit, history([push], [], detail))).rejects.toThrow(step.name)
    }
  }
})

Deno.test("detail must still identify the successful main run", async () => {
  for (
    const change of [
      { number: 1 },
      { commit: "b".repeat(40) },
      { event: "cron" },
      { ref: "refs/heads/other" },
      { branch: "other" },
      { status: "failure" },
    ]
  ) {
    const detail = { ...push, workflows, ...change }
    await expect(releasePass(commit, history([push], [], detail))).rejects.toThrow("mismatch")
  }
})

Deno.test("invalid SHA, malformed data and unavailable history fail closed", async () => {
  await expect(releasePass("HEAD", history([push]))).rejects.toThrow("SHA")
  await expect(releasePass(commit, history([{}]), true)).rejects.toThrow()
  await expect(releasePass(commit, history([push], [], {}))).rejects.toThrow()
  const down = () => Promise.resolve(new Response(null, { status: 503 }))
  await expect(releasePass(commit, down, true)).rejects.toThrow("503")
})

const read = (path: string) => Deno.readTextFile(new URL("../../" + path, import.meta.url))

Deno.test("the recipe waits for the exact release commit before tagging", async () => {
  const recipe = JSON.parse(await read(".ringmaster/release.json"))
  expect(recipe.readiness, "Set readiness in .ringmaster/release.json to gate the tag.").toEqual([
    "deno",
    "task",
    "release:ready",
    "{commit}",
  ])
})

Deno.test("tag-version requires the prior full pass before publishing", async () => {
  const ci = parse(await read(".woodpecker.yml")) as {
    steps: Record<string, { commands: string[] }>
  }
  expect(ci.steps["tag-version"].commands, "Gate tag-version in .woodpecker.yml on the tagged SHA.")
    .toContain('deno task release:pass "$${CI_COMMIT_SHA}"')
})
