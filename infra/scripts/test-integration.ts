/**
 * `deno task test:integration [paths] [flags]`: the integration tier, or only the files named.
 *
 * `deno task` appends its extra arguments after the command, and its shell has no `$@` to put them
 * anywhere else. A task that held the tier's glob would therefore run the whole tier plus the path
 * given, so this script decides instead: when an argument names a path, those paths replace the
 * `**\/*.integration.test.ts` glob; when none does (no arguments, or flags only, such as
 * `--filter`), the glob selects the whole tier, as CI runs it.
 *
 * An argument is a path when it does not start with `-` and is not the value of a flag in
 * `VALUE_FLAGS`. Any other flag that takes a value has to be written `--flag=value`.
 */

/** The child `deno test` grants, and the reasons for them, are in the comment on the task. */
const BASE_ARGS = [
  `test`,
  `--no-prompt`,
  `--allow-read`,
  `--allow-env`,
  `--allow-net`,
  `--allow-write=.volumes`,
  `--ignore=.volumes`,
]

const TIER_GLOB = `**/*.integration.test.ts`

/** `deno test` flags whose value may follow as a separate argument. */
const VALUE_FLAGS = new Set([`--filter`, `--reporter`, `--junit-path`])

/** The arguments after `deno`: the tier's flags, the arguments given, and the glob if no path is. */
export function integrationTestArgs(args: string[]): string[] {
  const hasPath = args.some((arg, index) =>
    !arg.startsWith(`-`) && !VALUE_FLAGS.has(args[index - 1] ?? ``)
  )
  return [...BASE_ARGS, ...args, ...(hasPath ? [] : [TIER_GLOB])]
}

if (import.meta.main) {
  const command = new Deno.Command(`deno`, {
    args: integrationTestArgs(Deno.args),
    stdin: `inherit`,
    stdout: `inherit`,
    stderr: `inherit`,
  })
  const status = await command.spawn().status
  Deno.exit(status.code)
}
