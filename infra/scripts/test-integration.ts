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

import { ADDRESS_VARS, addressEnv, composeArgs, currentProject, unsetOnly } from "./services.ts"

/** The child `deno test` grants, and the reasons for them, are in the comment on the task. */
const BASE_ARGS = [
  `test`,
  `--no-prompt`,
  `--allow-read`,
  `--allow-env`,
  `--allow-net`,
  `--allow-write=.volumes`,
  `--ignore=.volumes`,
  // The file system contract reads the umask its new files are masked by (#1408).
  `--allow-sys=umask`,
]

/**
 * Node's `process`, which Deno provides as a global. It is read from `globalThis` rather than
 * imported from `node:process`: that import brings Node's global types into the type check every
 * file shares, and `setTimeout` elsewhere then returns a Node `Timeout` instead of a number.
 */
const process = (globalThis as unknown as { process: { umask(mask: number): number } }).process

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

/**
 * The addresses of this checkout's services, read from `docker compose ps`, for every address
 * variable not set already. CI sets all of them, so it never calls `docker`. When `docker` fails,
 * the tests run on the harness defaults: they fail with its "start the services" message, unless a
 * stack started before #1055 still holds those fixed ports.
 */
async function serviceEnv(): Promise<Record<string, string>> {
  if (ADDRESS_VARS.every((name) => Deno.env.get(name)?.trim())) return {}
  try {
    const { success, stdout, stderr } = await new Deno.Command(`docker`, {
      args: composeArgs(await currentProject(), [`ps`, `--format`, `json`]),
      stdin: `null`,
    }).output()
    if (!success) throw new Error(new TextDecoder().decode(stderr).trim())
    return unsetOnly(addressEnv(new TextDecoder().decode(stdout)), (name) => Deno.env.get(name))
  } catch (error) {
    console.error(`Could not read the integration services' ports from docker compose: ${error}`)
    return {}
  }
}

if (import.meta.main) {
  // The tests create files and folders without a `mode` as controls that a `mode` changes the bits,
  // so the child needs the usual umask: under `077` a default file is owner-only already (#1407).
  process.umask(0o022)
  const command = new Deno.Command(`deno`, {
    args: integrationTestArgs(Deno.args),
    env: await serviceEnv(),
    stdin: `inherit`,
    stdout: `inherit`,
    stderr: `inherit`,
  })
  const status = await command.spawn().status
  Deno.exit(status.code)
}
