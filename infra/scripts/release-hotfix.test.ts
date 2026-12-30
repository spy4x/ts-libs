import { expect } from "@std/expect"
import { releaseHotfix } from "./release-hotfix.ts"

const sha = "a".repeat(40)
const tag = "v1.2.3"
const commands = [
  "git rev-parse HEAD",
  "git status --porcelain",
  "git fetch --no-tags origin main",
  `git merge-base --is-ancestor ${sha} FETCH_HEAD`,
  `deno task jsr:versions ${tag}`,
  `deno task release:pass ${sha}`,
  `git push origin ${sha}:refs/tags/${tag}`,
]

function fixture(failure?: string, status = "") {
  const calls: string[] = []
  function run(...argv: string[]) {
    const command = argv.join(" ")
    calls.push(command)
    const output = command === commands[0] ? `${sha}\n` : command === commands[1] ? status : ""
    return { success: command !== failure, stdout: new TextEncoder().encode(output) }
  }
  return { calls, run }
}

for (const [index, command] of commands.entries()) {
  Deno.test(`hotfix stops on failed ${command}`, () => {
    const { calls, run } = fixture(command)
    expect(() => releaseHotfix([sha, tag], run)).toThrow()
    expect(calls).toEqual(commands.slice(0, index + 1))
  })
}

Deno.test("hotfix pushes only the checked main SHA after versions and strict release pass", () => {
  const { calls, run } = fixture()
  releaseHotfix([sha, tag], run)
  expect(calls).toEqual(commands)
})

Deno.test("hotfix rejects a dirty checkout before fetching", () => {
  const { calls, run } = fixture(undefined, "?? untracked\n")
  expect(() => releaseHotfix([sha, tag], run)).toThrow()
  expect(calls).toEqual(commands.slice(0, 2))
})

Deno.test("hotfix rejects a different HEAD, short SHA, missing v or extra arguments", () => {
  for (const args of [["b".repeat(40), tag], ["aaaa", tag], [sha, "1.2.3"], [sha, tag, "x"]]) {
    const { calls, run } = fixture()
    expect(() => releaseHotfix(args, run)).toThrow()
    expect(calls).toEqual(args[0] === "b".repeat(40) ? [commands[0]] : [])
  }
})
