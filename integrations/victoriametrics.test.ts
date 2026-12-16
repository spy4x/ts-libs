import { assert, assertEquals } from "@std/assert"
import { queryVictoriaMetrics, readFiringVmalertAlerts } from "./victoriametrics.ts"
import { json, recorded, stub } from "./fixtures/ops-stub.ts"

const BASE = "https://metrics.example.com"
const TOKEN = "vm_tok_0123456789abcdef"

Deno.test("reads an instant query's vector samples with typed values", async () => {
  const { calls, fetcher } = stub(() => recorded("victoriametrics/query-vector.json"))
  const read = await queryVictoriaMetrics({ baseUrl: BASE, query: "up == 0", fetch: fetcher })
  assert(read.success)
  assertEquals(read.output.length, 3)
  assertEquals(read.output[0], {
    labels: { __name__: "up", instance: "api:8000", job: "api" },
    time: "2024-01-01T00:00:00.500Z",
    value: 0,
  })
  assert(Number.isNaN(read.output[1].value))
  assertEquals(read.output[2].value, 1500)
  assertEquals(calls[0].url.href, `${BASE}/api/v1/query?query=up+%3D%3D+0`)
})

Deno.test("fails on a result that is no vector", async () => {
  const { fetcher } = stub(() =>
    json({ status: "success", data: { resultType: "scalar", result: [1704067200, "1"] } })
  )
  const read = await queryVictoriaMetrics({ baseUrl: BASE, query: "1", fetch: fetcher })
  assertEquals(read, {
    success: false,
    output: null,
    error: "victoriametrics answered a scalar, not a vector",
  })
})

Deno.test("fails on a sample whose value is not a number", async () => {
  const { fetcher } = stub(() =>
    json({
      status: "success",
      data: { resultType: "vector", result: [{ metric: {}, value: [1704067200, "abc"] }] },
    })
  )
  const read = await queryVictoriaMetrics({ baseUrl: BASE, query: "x", fetch: fetcher })
  assert(!read.success)
})

Deno.test("reports VictoriaMetrics' own message for a bad query", async () => {
  const { fetcher } = stub(() =>
    json({ status: "error", errorType: "422", error: 'cannot parse "up =="' }, 422)
  )
  const read = await queryVictoriaMetrics({ baseUrl: BASE, query: "up ==", fetch: fetcher })
  assertEquals(read, {
    success: false,
    output: null,
    error: 'victoriametrics answered HTTP 422: cannot parse "up =="',
  })
})

Deno.test("lists only firing alerts, named from alertname when vmalert gives none", async () => {
  const { calls, fetcher } = stub(() => recorded("victoriametrics/vmalert-alerts.json"))
  const read = await readFiringVmalertAlerts({ baseUrl: `${BASE}/vmalert`, fetch: fetcher })
  assertEquals(read, {
    success: true,
    output: [
      {
        name: "DiskAlmostFull",
        labels: { alertname: "DiskAlmostFull", instance: "db:9100", severity: "warning" },
        annotations: { summary: "Disk on db is 93% full" },
        activeAt: "2024-01-01T03:00:00.123Z",
        value: 0.93,
      },
      {
        name: "TargetDown",
        labels: { alertname: "TargetDown", job: "worker" },
        annotations: {},
        activeAt: "2024-01-01T02:00:00.000Z",
        value: 1,
      },
    ],
    error: "",
  })
  assertEquals(calls[0].url.href, `${BASE}/vmalert/api/v1/alerts`)
})

Deno.test("fails on an alerts answer of another shape", async () => {
  const { fetcher } = stub(() => json({ status: "success", data: { groups: [] } }))
  const read = await readFiringVmalertAlerts({ baseUrl: BASE, fetch: fetcher })
  assertEquals(read, {
    success: false,
    output: null,
    error: "vmalert answer is not an alerts list",
  })
})

Deno.test("never puts the VictoriaMetrics token in an error", async () => {
  const { fetcher } = stub(() => json({ error: `unknown token ${TOKEN}` }, 401))
  for (
    const read of [
      await queryVictoriaMetrics({
        baseUrl: BASE,
        query: "up",
        auth: { token: TOKEN },
        fetch: fetcher,
      }),
      await readFiringVmalertAlerts({ baseUrl: BASE, auth: { token: TOKEN }, fetch: fetcher }),
    ]
  ) {
    assert(!read.success)
    assert(!read.error.includes(TOKEN), read.error)
    assert(read.error.endsWith("HTTP 401: unknown token <REDACTED:TOKEN>"), read.error)
  }
})

Deno.test("cleans the result type it quotes in an error", async () => {
  const resultType = `matrix\nfake log line${"x".repeat(500)}`
  const { fetcher } = stub(() => json({ status: "success", data: { resultType, result: [] } }))
  const read = await queryVictoriaMetrics({ baseUrl: BASE, query: "1", fetch: fetcher })
  assert(!read.success)
  assert(!/\p{Cc}/u.test(read.error), read.error)
  assert(read.error.length < 300, read.error)
  assert(read.error.startsWith("victoriametrics answered a matrix fake log line"), read.error)
})
