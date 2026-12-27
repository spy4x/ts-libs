import { sleep } from "@spy4x/platform/universal/async"

/** Garage can return 503 while SQLite is locked. Replacing the same part is idempotent. */
export async function putPart(
  store: string,
  part: number,
  url: string,
  body: Uint8Array<ArrayBuffer>,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
  wait = sleep,
): Promise<string> {
  for (let attempt = 1;; attempt++) {
    const context = `${store} UploadPart ${part} attempt ${attempt}`
    let put: Response
    try {
      put = await send(url, { method: "PUT", body })
      await put.body?.cancel()
    } catch {
      // A fetch error can contain the signed URL.
      throw new Error(`${context}: request failed`)
    }
    if (put.status === 200) return put.headers.get("etag") ?? ""
    if (store !== "Garage" || put.status !== 503 || attempt >= 3) {
      throw new Error(`${context}: HTTP ${put.status}`)
    }
    await wait(100)
  }
}
