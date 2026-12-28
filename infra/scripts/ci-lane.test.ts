/**
 * Holds the agent lane of the CI workflow: a release tag takes the reserved `now/` lane, every
 * other event the first four characters of its source branch. Woodpecker fills `${VAR}` in the
 * whole file, the matrix row's variables included, before it parses the YAML; this test does the
 * same.
 */

import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { parse } from "@std/yaml"

const file = Deno.readTextFileSync(
  new URL("../../.woodpecker.yml", import.meta.url),
)

function labels(event: string, branch: string): Record<string, string> {
  const { matrix } = parse(file) as { matrix?: { include: Record<string, string>[] } }
  const env: Record<string, string> = {
    ...matrix?.include[0],
    CI_PIPELINE_EVENT: event,
    CI_COMMIT_SOURCE_BRANCH: branch,
  }
  const text = file.replace(
    /(?<!\$)\$\{(\w+)(:0:4)?\}/g,
    (_, name: string, cut?: string) => (env[name] ?? "").slice(0, cut ? 4 : undefined),
  )
  return (parse(text) as { labels: Record<string, string> }).labels
}

describe("the agent lane of the CI workflow", () => {
  const cases = [
    ["tag", "", "now/"],
    ["pull_request", "fix/x", "fix/"],
    ["pull_request", "now/x", "now/"],
    ["pull_request_metadata", "fix/x", "fix/"],
    ["pull_request_metadata", "now/x", "now/"],
    ["pull_request_closed", "fix/x", "fix/"],
    ["push", "", ""],
    ["cron", "", ""],
    ["release", "", ""],
    ["deployment", "", ""],
    ["manual", "", ""],
  ]
  for (const [event, branch, lane] of cases) {
    it(`sends ${event}${branch && ` of ${branch}`} to "${lane}"`, () => {
      expect(labels(event, branch)).toEqual({ lane })
    })
  }
})
