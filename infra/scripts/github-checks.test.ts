// `.github/workflows/checks.yml` runs some pull-request steps of `.woodpecker.yml` on GitHub's
// machines. Woodpecker skips those steps there, and still runs them on `main` and on a tag, which
// publishes. This test keeps the two files in step.

import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { parse } from "@std/yaml"

const root = new URL("../../", import.meta.url)
const read = (path: string) => Deno.readTextFile(new URL(path, root))

interface WorkflowStep {
  uses?: string
  run?: string
  if?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
  shell?: string
  "working-directory"?: string
  "continue-on-error"?: boolean
}

interface Job {
  needs?: string[]
  if?: string
  name?: string
  "runs-on": string
  "timeout-minutes": number
  container?: { image: string }
  env?: Record<string, string>
  defaults?: unknown
  steps: WorkflowStep[]
}

interface Workflow {
  name: string
  on: unknown
  permissions: unknown
  concurrency: unknown
  env?: Record<string, string>
  defaults?: unknown
  jobs: Record<string, Job>
}

interface Step {
  image: string
  commands: string[]
  depends_on?: (string | { name: string; optional?: boolean })[]
  environment?: Record<string, unknown>
  when?: unknown
}

const source = await read(".github/workflows/checks.yml")
const github = parse(source) as Workflow
const woodpecker = parse(await read(".woodpecker.yml")) as {
  when: { event: string | string[] }[]
  steps: Record<string, Step>
}

/** The Woodpecker steps GitHub runs on a pull request; each job has its step's name. */
const MOVED = ["check", "runtimes", "vips"]

const skipDuplicate = 'if [ "$CI_PIPELINE_EVENT" = cron ] && ' +
  "[ -f /woodpecker/skip-hourly ]; then exit 0; fi"

/** Compare commands after the separately checked cron guard and Woodpecker's dollar expansion. */
const commands = (step: Step) =>
  step.commands.slice(1).map((line) => line.replaceAll("$$", "$").trim())

/** Normalizes a step's `run` string while keeping every key so unexpected overrides fail. */
const normalizeStep = (step: WorkflowStep) =>
  typeof step.run === "string" ? { ...step, run: step.run.trim() } : step

/** Normalizes a job's steps without dropping any job or step keys. */
const normalizeJob = (job: Job) => ({ ...job, steps: job.steps.map(normalizeStep) })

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

/** Validates the whole GitHub workflow shape and raw source against `.woodpecker.yml`. */
function assertGithubWorkflow(workflow: Workflow, raw = source) {
  const { jobs, ...top } = workflow
  // No `types`: a title edit would start a run that replaces the finished one.
  expect(top).toEqual({
    name: "checks",
    on: { pull_request: { branches: ["main"] } },
    permissions: { contents: "read" },
    concurrency: {
      group: "checks-${{ github.event.pull_request.number }}",
      "cancel-in-progress": true,
    },
  })
  expect(raw).not.toMatch(/secrets\b|github\.token|continue-on-error|permissions:[^]*write/)

  expect(Object.keys(jobs)).toEqual([...MOVED, "checks"])
  for (const job of Object.values(jobs)) {
    expect(job["timeout-minutes"]).toBeGreaterThan(0)
  }

  const denoInstallPattern = new RegExp(
    "https://github\\.com/denoland/deno/releases/download/v([\\d.]+)/" +
      "deno-x86_64-unknown-linux-gnu\\.zip\\n" +
      'echo "([a-f0-9]{64}) {2}/tmp/deno\\.zip" \\| sha256sum -c -',
  )
  const bunInstallPattern = new RegExp(
    "https://github\\.com/oven-sh/bun/releases/download/bun-v([\\d.]+)/" +
      "bun-linux-x64\\.zip\\n" +
      'echo "([a-f0-9]{64}) {2}/tmp/bun\\.zip" \\| sha256sum -c -',
  )
  const checkCommands = commands(woodpecker.steps.check)
  const checkInstall = checkCommands[0]
  const denoMatch = checkInstall.match(denoInstallPattern)!
  expect(denoMatch).not.toBeNull()
  const [, denoVersion] = denoMatch
  const bunMatch = checkInstall.match(bunInstallPattern)!
  expect(bunMatch).not.toBeNull()
  const [, bunVersion, bunSha256] = bunMatch
  const runtimesInstall = commands(woodpecker.steps.runtimes)[0]
  const runtimesBunMatch = runtimesInstall.match(bunInstallPattern)!
  expect(runtimesBunMatch).not.toBeNull()
  expect([runtimesBunMatch[1], runtimesBunMatch[2]]).toEqual([bunVersion, bunSha256])
  expect(normalizeJob(jobs.check)).toEqual({
    outputs: { mode: "${{ steps.scope.outputs.mode }}" },
    "runs-on": "ubuntu-latest",
    "timeout-minutes": expect.any(Number),
    steps: [
      {
        uses: expect.stringMatching(/^actions\/checkout@[0-9a-f]{40}$/),
        // The runner has git, so `lines:check` takes its own base: it needs all of `origin/main`.
        with: { "fetch-depth": 0, "persist-credentials": false },
      },
      {
        uses: expect.stringMatching(/^denoland\/setup-deno@[0-9a-f]{40}$/),
        with: { "deno-version": `v${denoVersion}` },
      },
      {
        run: [
          `curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 -o /tmp/bun.zip ` +
          `https://github.com/oven-sh/bun/releases/download/bun-v${bunVersion}/bun-linux-x64.zip`,
          `echo "${bunSha256}  /tmp/bun.zip" | sha256sum -c -`,
          `mkdir -p "$HOME/.bun/bin"`,
          `unzip -q -o -j /tmp/bun.zip bun-linux-x64/bun -d "$HOME/.bun/bin"`,
          `chmod +x "$HOME/.bun/bin/bun"`,
          `echo "$HOME/.bun/bin" >> "$GITHUB_PATH"`,
        ].join("\n"),
      },
      {
        id: "scope",
        env: {
          BASE: "${{ github.event.pull_request.base.sha }}",
          HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
        },
        run: [
          'base=$(git merge-base "$BASE" "$HEAD_SHA")',
          'git diff --no-renames --name-only -z "$base" "$HEAD_SHA" > "$RUNNER_TEMP/paths"',
          'mode=$(deno run --no-config --allow-read infra/scripts/pr-mode.ts "$RUNNER_TEMP/paths")',
          'echo "mode=$mode" >> "$GITHUB_OUTPUT"',
        ].join("\n"),
      },
      ...checkCommands.slice(1).map((run) => ({ run })),
    ],
  })

  for (const name of ["runtimes", "vips"]) {
    expect(normalizeJob(jobs[name])).toEqual({
      needs: ["check"],
      if: "needs.check.outputs.mode == 'full'",
      "runs-on": "ubuntu-latest",
      "timeout-minutes": expect.any(Number),
      container: { image: woodpecker.steps[name].image },
      steps: [
        {
          uses: expect.stringMatching(/^actions\/checkout@[0-9a-f]{40}$/),
          with: { "persist-credentials": false },
        },
        ...commands(woodpecker.steps[name]).map((run) => ({ run })),
      ],
    })
  }

  const variable = (job: string) => job.toUpperCase()
  expect(normalizeJob(jobs.checks)).toEqual({
    needs: MOVED,
    if: "always()",
    "runs-on": "ubuntu-latest",
    "timeout-minutes": expect.any(Number),
    steps: [
      {
        env: {
          MODE: "${{ needs.check.outputs.mode }}",
          ...Object.fromEntries(
            MOVED.map((job) => [variable(job), `\${{ needs.${job}.result }}`]),
          ),
        },
        run: [
          'case "$MODE:$CHECK:$RUNTIMES:$VIPS" in',
          "  quick:success:skipped:skipped|full:success:success:success) exit 0 ;;",
          "  *) exit 1 ;;",
          "esac",
        ].join("\n"),
      },
    ],
  })
}

describe(".github/workflows/checks.yml", () => {
  it("matches the strict workflow specification", () => {
    assertGithubWorkflow(github, source)
  })

  it("rejects checkout ref overrides", () => {
    for (const name of MOVED) {
      const mutated = structuredClone(github)
      const checkout = mutated.jobs[name].steps.find(({ uses }) =>
        uses?.startsWith("actions/checkout@")
      )!
      checkout.with = { ...checkout.with, ref: "main" }
      expect(() => assertGithubWorkflow(mutated, source), name).toThrow()
    }
  })

  it("rejects environment overrides on workflow, job, or check step", () => {
    const cases: [string, (workflow: Workflow) => void][] = [
      ["check step env", (workflow) => {
        const step = workflow.jobs.check.steps.find(({ run }) => run?.includes("deno task"))!
        step.env = { LINE_WIDTH_DIFF: "/dev/null" }
      }],
      ["check job env", (workflow) => {
        workflow.jobs.check.env = { LINE_WIDTH_DIFF: "/dev/null" }
      }],
      ["workflow env", (workflow) => {
        workflow.env = { LINE_WIDTH_DIFF: "/dev/null" }
      }],
    ]
    for (const [label, mutate] of cases) {
      const mutated = structuredClone(github)
      mutate(mutated)
      expect(() => assertGithubWorkflow(mutated, source), label).toThrow()
    }
  })

  it("rejects shell, defaults, working-directory, if, and continue-on-error overrides", () => {
    const cases: [string, (workflow: Workflow) => void][] = [
      ["workflow defaults shell", (workflow) => {
        workflow.defaults = { run: { shell: "true {0}" } }
      }],
      ["job defaults shell", (workflow) => {
        workflow.jobs.check.defaults = { run: { shell: "true {0}" } }
      }],
      ["step shell", (workflow) => {
        const step = workflow.jobs.check.steps.find(({ run }) => run?.includes("deno task"))!
        step.shell = "true {0}"
      }],
      ["step if", (workflow) => {
        const step = workflow.jobs.check.steps.find(({ run }) => run?.includes("deno task"))!
        step.if = "false"
      }],
      ["step working-directory", (workflow) => {
        const step = workflow.jobs.check.steps.find(({ run }) => run?.includes("deno task"))!
        step["working-directory"] = "/tmp"
      }],
      ["step continue-on-error", (workflow) => {
        const step = workflow.jobs.check.steps.find(({ run }) => run?.includes("deno task"))!
        step["continue-on-error"] = true
      }],
    ]
    for (const [label, mutate] of cases) {
      const mutated = structuredClone(github)
      mutate(mutated)
      expect(() => assertGithubWorkflow(mutated, source), label).toThrow()
    }
  })
})

describe(".woodpecker.yml beside the GitHub workflow", () => {
  it("checks hourly main history before any suite command", () => {
    const steps = woodpecker.steps
    expect(steps.hourly?.when, "Run .woodpecker.yml's hourly guard only on hourly main.")
      .toEqual({ event: "cron", branch: "main", cron: "hourly" })
    expect(
      steps.hourly.commands,
      "Run hourly.ts in .woodpecker.yml before checking for duplicates.",
    )
      .toEqual([expect.stringMatching(/^deno run .* infra\/scripts\/hourly\.ts$/)])
    expect(steps["added-lines"].depends_on, "Wait for hourly in .woodpecker.yml when present.")
      .toEqual([{ name: "hourly", optional: true }])
    for (
      const name of [
        ...MOVED,
        "added-lines",
        "jsr-exists",
        "integration",
        "integration-postgres-18",
      ]
    ) {
      expect(steps[name].commands[0], `Guard ${name} first in .woodpecker.yml.`).toBe(skipDuplicate)
    }
  })

  it("accepts cron only on main and keeps the push, PR, metadata and tag filters", () => {
    expect(woodpecker.when, "Restrict .woodpecker.yml to the supported events and refs.").toEqual([
      { event: ["push", "pull_request", "cron"], branch: "main" },
      {
        event: "pull_request_metadata",
        branch: "main",
        evaluate: 'CI_PIPELINE_EVENT_REASON contains "edited" && ' +
          'not (CI_COMMIT_MESSAGE startsWith "[WIP]")',
      },
      { event: "tag", ref: "refs/tags/v*" },
    ])
  })

  it("runs the moved checks and their diff on pushes, tags and cron only", () => {
    for (const name of [...MOVED, "added-lines"]) {
      expect(woodpecker.steps[name].when, `Run .woodpecker.yml's ${name} on push, tag and cron.`)
        .toEqual([{ event: ["push", "tag", "cron"] }])
    }
  })

  it("reserves release steps for v* tags and keeps notification on failed releases", () => {
    const tag = { event: "tag", ref: "refs/tags/v*" }
    for (const name of ["tag-version", "on-main", "publish", "jsr-metadata"]) {
      expect(woodpecker.steps[name].when, `.woodpecker.yml must limit ${name} to v* tags`).toEqual(
        tag,
      )
    }
    expect(woodpecker.steps["jsr-published"].when, "Keep .woodpecker.yml tag failure alerts.")
      .toEqual({ ...tag, status: ["success", "failure"] })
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

  it("requires a redacted scan and JSR on PRs and metadata edits", () => {
    const steps = woodpecker.steps
    expect(steps["pr-scan"], "Require pr-scan in .woodpecker.yml.").toEqual({
      image: expect.stringMatching(/^ghcr\.io\/gitleaks\/gitleaks:v[\d.]+@sha256:[a-f0-9]{64}$/),
      depends_on: [],
      when: { event: ["pull_request", "pull_request_metadata"] },
      commands: [
        "git fetch --no-tags --depth=2147483647 origin main",
        "base=$$(git merge-base FETCH_HEAD HEAD)",
        'git diff --no-renames --name-only -z "$${base}" HEAD > /woodpecker/pr-paths',
        'gitleaks git --redact --log-opts="$${base}..HEAD" .',
      ],
    })
    expect(steps["jsr-exists"].commands).toEqual([
      skipDuplicate,
      "deno task install:retry",
      "deno task jsr:exists",
    ])
    expect(steps["jsr-exists"]).not.toHaveProperty("failure")
  })

  it("runs both integrations after check or scan unless the PR is quick", () => {
    for (const name of ["integration", "integration-postgres-18"]) {
      const step = woodpecker.steps[name]
      expect(step).not.toHaveProperty("failure")
      expect(step.depends_on).toEqual([
        { name: "check", optional: true },
        { name: "pr-scan", optional: true },
      ])
      expect(step.commands.map((cmd) => cmd.trim())).toEqual([
        skipDuplicate,
        [
          'case "$CI_PIPELINE_EVENT" in',
          "  pull_request|pull_request_metadata)",
          "    mode=$$(deno run --no-config --allow-read infra/scripts/pr-mode.ts " +
          "/woodpecker/pr-paths)",
          '    if [ "$${mode}" = quick ]; then exit 0; fi ;;',
          "esac",
        ].join("\n"),
        "deno task install:retry",
        "deno task test:integration",
      ])
    }
  })

  it("publishes only after every moved step", () => {
    const before = [...waitsFor("publish")]
    for (const name of MOVED) expect(before).toContain(name)
  })

  it("publishes only after tag-version checks the tag against package versions", () => {
    expect([...waitsFor("publish")]).toContain("tag-version")
    const step = woodpecker.steps["tag-version"]
    expect(step?.commands).toContain('deno task jsr:versions "$${CI_COMMIT_TAG}"')
  })
})
