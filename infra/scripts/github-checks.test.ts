// `.github/workflows/checks.yml` runs some pull-request steps of `.woodpecker.yml` on GitHub's
// machines. Woodpecker skips those steps there, and still runs them on `main` and on a tag, which
// publishes. This test keeps the two files in step.

import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { parse } from "@std/yaml"

const root = new URL("../../", import.meta.url)
const read = (path: string) => Deno.readTextFile(new URL(path, root))

interface Job {
  needs?: string[]
  if?: string
  name?: string
  "runs-on": string
  "timeout-minutes": number
  container?: { image: string }
  env?: Record<string, string>
  steps: {
    uses?: string
    run?: string
    if?: string
    with?: Record<string, unknown>
    env?: Record<string, string>
  }[]
}

interface Step {
  image: string
  commands: string[]
  depends_on?: (string | { name: string; optional?: boolean })[]
  environment?: Record<string, unknown>
  when?: unknown
}

const source = await read(".github/workflows/checks.yml")
const github = parse(source) as {
  name: string
  on: unknown
  permissions: unknown
  concurrency: unknown
  jobs: Record<string, Job>
}
const woodpecker = parse(await read(".woodpecker.yml")) as {
  when: { event: string | string[] }[]
  steps: Record<string, Step>
}

/** The Woodpecker steps GitHub runs on a pull request; each job has its step's name. */
const MOVED = ["check", "runtimes", "vips"]

/** The `run` lines of a job. */
const runs = (job: Job) => job.steps.flatMap(({ run }) => run ? [run.trim()] : [])

/** A step's commands as the shell sees them, after Woodpecker turns `$$` into `$`. */
const commands = (step: Step) => step.commands.map((line) => line.replaceAll("$$", "$").trim())

/** Every step `name` waits for, directly or not. */
function waitsFor(name: string, seen = new Set<string>()): Set<string> {
  for (const dependency of woodpecker.steps[name].depends_on ?? []) {
    // An optional dependency can be left out of a run, so it holds nothing back for sure.
    if (typeof dependency !== "string" || seen.has(dependency)) continue
    seen.add(dependency)
    waitsFor(dependency, seen)
  }
  return seen
}

describe(".github/workflows/checks.yml", () => {
  it("starts only on a push to a pull request to main, read-only and without a secret", () => {
    // No `types`: a title edit would start a run that replaces the finished one.
    expect(github.name).toBe("checks")
    expect(github.on).toEqual({ pull_request: { branches: ["main"] } })
    expect(github.permissions).toEqual({ contents: "read" })
    expect(github.concurrency).toEqual({
      group: "checks-${{ github.event.pull_request.number }}",
      "cancel-in-progress": true,
    })
    expect(source).not.toMatch(/secrets\b|github\.token|continue-on-error|permissions:[^]*write/)
  })

  it("pins every allowed action by commit, keeps no credentials and caches nothing", () => {
    for (const job of Object.values(github.jobs)) {
      expect(job["runs-on"]).toBe("ubuntu-latest")
      expect(job["timeout-minutes"]).toBeGreaterThan(0)
      for (const step of job.steps) {
        expect(step.if).toBeUndefined()
        if (!step.uses) continue
        expect(step.uses).toMatch(/^(actions\/checkout|denoland\/setup-deno)@[0-9a-f]{40}$/)
        expect(step.with?.cache).toBeUndefined()
        if (step.uses.startsWith("actions/checkout@")) {
          expect(step.with?.["persist-credentials"]).toBe(false)
        }
      }
    }
  })

  it("runs each moved step's commands", () => {
    expect(Object.keys(github.jobs)).toEqual([...MOVED, "checks"])
    for (const name of MOVED) {
      expect({ name, if: github.jobs[name].if }).toEqual({ name, if: undefined })
      expect({ name, runs: runs(github.jobs[name]) }).toEqual({
        name,
        runs: commands(woodpecker.steps[name]),
      })
    }
  })

  it("runs runtimes and vips in their steps' images, which fix the tool versions", () => {
    for (const name of ["runtimes", "vips"]) {
      expect(github.jobs[name].container).toEqual({ image: woodpecker.steps[name].image })
    }
  })

  it("runs check with the step's Deno version and the history lines:check needs", () => {
    const { steps, container, env } = github.jobs.check
    const version = woodpecker.steps.check.image.match(/^denoland\/deno:([\d.]+)@/)![1]
    const using = (action: string) => steps.find(({ uses }) => uses?.startsWith(`${action}@`))
    expect(using("denoland/setup-deno")?.with).toEqual({ "deno-version": `v${version}` })
    // The runner has git, so `lines:check` takes its own base: it needs all of `origin/main`.
    expect(using("actions/checkout")?.with?.["fetch-depth"]).toBe(0)
    expect([container, env]).toEqual([undefined, undefined])
  })

  it("has a `checks` job that fails unless every other job passed", () => {
    const names = Object.keys(github.jobs).filter((name) => name !== "checks")
    const { needs, if: condition, name, steps } = github.jobs.checks
    expect(needs).toEqual(names)
    expect(condition).toBe("always()")
    expect(name).toBeUndefined()
    const variable = (job: string) => job.toUpperCase()
    expect(steps).toHaveLength(1)
    expect(steps[0].env).toEqual(Object.fromEntries(
      names.map((job) => [variable(job), `\${{ needs.${job}.result }}`]),
    ))
    expect(steps[0].run?.trim().split("\n").at(-1)).toBe(
      names.map((job) => `[ "$${variable(job)}" = success ]`).join(" && "),
    )
  })
})

describe(".woodpecker.yml beside the GitHub workflow", () => {
  it("skips the moved steps, and the diff only check reads, on pull requests alone", () => {
    for (const name of [...MOVED, "added-lines"]) {
      expect({ name, when: woodpecker.steps[name].when }).toEqual({
        name,
        when: [{ event: ["push", "tag"] }],
      })
    }
    const events = woodpecker.when.flatMap(({ event }) => event)
    expect(events).toContain("push")
    expect(events).toContain("tag")
  })

  it("keeps the other checks on pull requests, needing no skipped step there", () => {
    for (const name of ["jsr-exists", "integration", "integration-postgres-18"]) {
      const { when, depends_on = [] } = woodpecker.steps[name]
      expect({ name, when }).toEqual({ name, when: undefined })
      // Woodpecker refuses a pipeline whose step needs a filtered one, unless that is optional.
      for (const dependency of depends_on) {
        expect({ name, dependency }).toEqual({
          name,
          dependency: { name: expect.any(String), optional: true },
        })
      }
    }
  })

  it("still starts integration after check where check runs", () => {
    for (const name of ["integration", "integration-postgres-18"]) {
      expect(woodpecker.steps[name].depends_on).toEqual([{ name: "check", optional: true }])
    }
  })

  it("publishes only after every moved step", () => {
    const before = [...waitsFor("publish")]
    for (const name of MOVED) expect(before).toContain(name)
  })
})
