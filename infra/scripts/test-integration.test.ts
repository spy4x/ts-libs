import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { integrationTestArgs } from "./test-integration.ts"

const GLOB = `**/*.integration.test.ts`
const FILE = `server/outbox/postgres-repository.integration.test.ts`

describe(`integrationTestArgs`, () => {
  it(`runs the whole tier when no argument is given`, () => {
    expect(integrationTestArgs([]).at(-1)).toBe(GLOB)
  })

  it(`runs only the named file, without the tier glob`, () => {
    const args = integrationTestArgs([FILE])
    expect(args.at(-1)).toBe(FILE)
    expect(args).not.toContain(GLOB)
  })

  it(`runs the whole tier when only a filter is given`, () => {
    expect(integrationTestArgs([`--filter`, `claims`]).slice(-3)).toEqual([
      `--filter`,
      `claims`,
      GLOB,
    ])
  })

  it(`runs only the named file when a filter comes with it`, () => {
    const args = integrationTestArgs([`--filter`, `claims`, FILE])
    expect(args.slice(-3)).toEqual([`--filter`, `claims`, FILE])
    expect(args).not.toContain(GLOB)
  })

  it(`keeps the tier's grants in every form`, () => {
    expect(integrationTestArgs([FILE]).slice(0, 8)).toEqual([
      `test`,
      `--no-prompt`,
      `--allow-read`,
      `--allow-env`,
      `--allow-net`,
      `--allow-write=.volumes`,
      `--ignore=.volumes`,
      `--allow-sys=umask`,
    ])
  })
})
