import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { addressEnv, composeArgs, projectName, unsetOnly } from "./services.ts"

describe("projectName", () => {
  it("names the project after the checkout's folder", async () => {
    expect(await projectName("/code/worktrees/ts-libs/test/integration-isolation")).toMatch(
      /^ts-libs-it-integration-isolation-[0-9a-f]{6}$/,
    )
  })

  it("gives two checkouts whose folders share a name two projects", async () => {
    const a = await projectName("/code/worktrees/ts-libs/fix/same-name")
    const b = await projectName("/code/worktrees/ts-libs/feat/same-name")
    expect(a).not.toBe(b)
  })

  it("gives the same checkout the same project every time", async () => {
    expect(await projectName("/code/ts-libs")).toBe(await projectName("/code/ts-libs"))
  })

  it("turns a folder name compose refuses into one it accepts", async () => {
    expect(await projectName("/code/_My Libs.v2/")).toMatch(/^ts-libs-it-my-libs-v2-[0-9a-f]{6}$/)
  })

  it("uses the override when one is set", async () => {
    expect(await projectName("/code/ts-libs", "ts-libs-it-lane-a")).toBe("ts-libs-it-lane-a")
  })

  it("refuses an override that could name another project, so down -v never removes it", async () => {
    for (const other of ["seed", "ts-libs-it", "lane-a", "ts-libs-itx-a"]) {
      await expect(projectName("/code/ts-libs", other)).rejects.toThrow(RangeError)
    }
  })

  it("refuses an override compose would refuse", async () => {
    await expect(projectName("/code/ts-libs", "ts-libs-it-Lane A")).rejects.toThrow(RangeError)
  })
})

describe("unsetOnly", () => {
  it("keeps every address the caller set and fills only the unset or blank ones", () => {
    const current: Record<string, string> = {
      TS_LIBS_IT_REDIS_PORT: "6379",
      TS_LIBS_IT_SMTP_PORT: "  ",
    }
    expect(
      unsetOnly(
        {
          TS_LIBS_IT_REDIS_PORT: "40006",
          TS_LIBS_IT_SMTP_PORT: "40004",
          TS_LIBS_IT_SMTP_HOST: "x",
        },
        (name) => current[name],
      ),
    ).toEqual({ TS_LIBS_IT_SMTP_PORT: "40004", TS_LIBS_IT_SMTP_HOST: "x" })
  })
})

describe("composeArgs", () => {
  it("addresses the project and the integration compose file", () => {
    expect(composeArgs("lane-a", ["down", "-v"])).toEqual([
      "compose",
      "-p",
      "lane-a",
      "-f",
      "infra/compose.integration.yml",
      "down",
      "-v",
    ])
  })
})

const container = (Service: string, ports: [number, number][]) => ({
  Service,
  Publishers: ports.map(([TargetPort, PublishedPort]) => ({ TargetPort, PublishedPort })),
})

describe("addressEnv", () => {
  it("points every variable at the port Docker published for its service", () => {
    const ps = [
      container("postgres", [[5432, 40001]]),
      container("minio", [[9000, 40002], [9001, 0]]),
      container("garage", [[3900, 40003]]),
      container("mailpit", [[1025, 40004], [8025, 40005]]),
      container("redis", [[6379, 40006]]),
      container("redis-auth", [[6379, 40007]]),
      container("radicale", [[5232, 40008]]),
      container("stalwart", [[8080, 40009]]),
    ].map((c) => JSON.stringify(c)).join("\n")
    expect(addressEnv(ps)).toEqual({
      TS_LIBS_IT_POSTGRES_URL:
        "postgres://integration-test-only:integration-test-only@127.0.0.1:40001/integration-test-only",
      TS_LIBS_IT_S3_ENDPOINT: "http://127.0.0.1:40002",
      TS_LIBS_IT_GARAGE_ENDPOINT: "http://127.0.0.1:40003",
      TS_LIBS_IT_SMTP_HOST: "127.0.0.1",
      TS_LIBS_IT_SMTP_PORT: "40004",
      TS_LIBS_IT_MAILPIT_URL: "http://127.0.0.1:40005",
      TS_LIBS_IT_REDIS_HOST: "127.0.0.1",
      TS_LIBS_IT_REDIS_PORT: "40006",
      TS_LIBS_IT_REDIS_AUTH_HOST: "127.0.0.1",
      TS_LIBS_IT_REDIS_AUTH_PORT: "40007",
      TS_LIBS_IT_RADICALE_URL: "http://127.0.0.1:40008",
      TS_LIBS_IT_STALWART_URL: "http://127.0.0.1:40009",
    })
  })

  it("reads the array form older compose versions print", () => {
    expect(addressEnv(JSON.stringify([container("redis", [[6379, 40006]])]))).toEqual({
      TS_LIBS_IT_REDIS_HOST: "127.0.0.1",
      TS_LIBS_IT_REDIS_PORT: "40006",
    })
  })

  it("sets nothing for a service that is not running or publishes no port", () => {
    expect(addressEnv("")).toEqual({})
    expect(addressEnv(JSON.stringify({ Service: "postgres", Publishers: null }))).toEqual({})
    expect(addressEnv(JSON.stringify(container("postgres", [[5432, 0]])))).toEqual({})
  })
})
