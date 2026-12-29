import { runWithRetry, sleep } from "@spy4x/platform/universal/async"

/** Garage can return 503 while SQLite is locked. Replacing the same part is idempotent. */
export async function putPart(
  store: string,
  part: number,
  url: string,
  body: Uint8Array<ArrayBuffer>,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
  wait = sleep,
): Promise<string> {
  const context = `${store} UploadPart ${part} attempt`
  const { attempts, result: put } = await runWithRetry({
    policy: {
      maxAttempts: store === "Garage" ? 3 : 1,
      baseDelayMs: 100,
      maxDelayMs: 100,
      totalBudgetMs: Infinity,
      jitterRatio: 0,
    },
    sleep: wait,
    attempt: async (attempt) => {
      try {
        const value = await send(url, { method: "PUT", body })
        await value.body?.cancel()
        return { failed: value.status === 503, value }
      } catch {
        // A fetch error can contain the signed URL.
        throw new Error(`${context} ${attempt}: request failed`)
      }
    },
  })
  if (put.status === 200) return put.headers.get("etag") ?? ""
  throw new Error(`${context} ${attempts}: HTTP ${put.status}`)
}
