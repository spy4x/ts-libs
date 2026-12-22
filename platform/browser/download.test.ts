import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { withProperties } from "@integration-testing"

import {
  downloadCsv,
  type DownloadDocument,
  downloadResponseAsFile,
  type ObjectUrlAdapter,
  type TimerAdapter,
} from "./download.ts"

/** Records every call this helper makes to the anchor, the body and the object URL, in order. */
function callLog() {
  return [] as string[]
}

/** A fake anchor that records what was set on it and whether it was clicked. */
function fakeAnchor(log: string[], onClick?: () => void) {
  return {
    href: "",
    download: "",
    click() {
      log.push("click")
      onClick?.()
    },
  } as unknown as HTMLAnchorElement
}

function fakeDocument(anchor: HTMLAnchorElement, log: string[]): DownloadDocument {
  return {
    createElement: () => anchor,
    body: {
      appendChild: (node) => {
        expect(node).toBe(anchor)
        log.push("appendChild")
      },
      removeChild: (node) => {
        expect(node).toBe(anchor)
        log.push("removeChild")
      },
    },
  }
}

function fakeObjectUrl(
  log: string[],
  url = "blob:fake-url",
): ObjectUrlAdapter & { revoked: string[] } {
  return {
    revoked: [] as string[],
    create: () => {
      log.push("create")
      return url
    },
    revoke(revokedUrl: string) {
      log.push("revoke")
      this.revoked.push(revokedUrl)
    },
  }
}

/** A timer that never fires on its own; the test fires it by calling `run()`. */
function fakeTimer(log: string[]): TimerAdapter & { run: () => void } {
  let scheduled: (() => void) | undefined
  return {
    setTimeout: (callback, _delayMs) => {
      log.push("setTimeout")
      scheduled = callback
      return 0
    },
    run: () => {
      scheduled?.()
    },
  }
}

describe("downloadResponseAsFile", () => {
  it("clicks an anchor built from the object URL and the given filename", async () => {
    const log = callLog()
    const anchor = fakeAnchor(log)
    const doc = fakeDocument(anchor, log)
    const objectUrl = fakeObjectUrl(log, "blob:report")
    const timer = fakeTimer(log)

    await downloadResponseAsFile(new Response("data"), "report.csv", {
      document: doc,
      objectUrl,
      timer,
    })

    expect(anchor.href).toBe("blob:report")
    expect(anchor.download).toBe("report.csv")
    expect(log).toContain("click")
  })

  it("attaches the anchor before the click and detaches it in the same task, revoking only once the timer fires", async () => {
    const log = callLog()
    const anchor = fakeAnchor(log)
    const doc = fakeDocument(anchor, log)
    const objectUrl = fakeObjectUrl(log)
    const timer = fakeTimer(log)

    await downloadResponseAsFile(new Response("data"), "f.csv", {
      document: doc,
      objectUrl,
      timer,
    })
    expect(log).toEqual(["create", "appendChild", "click", "removeChild", "setTimeout"])

    timer.run()
    expect(log).toEqual(["create", "appendChild", "click", "removeChild", "setTimeout", "revoke"])
  })

  it("asks the timer to wait five seconds before the revoke", async () => {
    const doc = fakeDocument(fakeAnchor([]), [])
    const objectUrl = fakeObjectUrl([])
    let requestedDelayMs: number | undefined
    const timer: TimerAdapter = {
      setTimeout: (callback, delayMs) => {
        requestedDelayMs = delayMs
        callback()
        return 0
      },
    }

    await downloadResponseAsFile(new Response("data"), "f.csv", { document: doc, objectUrl, timer })

    // A literal, not the module's own constant: this pins the actual number the module asks
    // for, rather than comparing the source against itself if the constant were ever changed.
    expect(requestedDelayMs).toBe(5000)
  })

  it("passes the module's own delay to the platform's setTimeout when no timer is injected", async () => {
    const anchor = fakeAnchor([])
    const doc = fakeDocument(anchor, [])
    const objectUrl = fakeObjectUrl([], "blob:default-timer")

    // No `timer` in options: this exercises `options.timer ?? platformTimer`, the real
    // `setTimeout`. The platform `setTimeout` is swapped for a stand-in that records the delay
    // it was asked for and never fires, so nothing here waits five real seconds or needs a fake
    // clock library; the original is always restored, even if the assertions below throw.
    let requestedDelayMs: number | undefined
    const setTimeout = ((_callback: () => void, delayMs?: number) => {
      requestedDelayMs = delayMs
      return 0
    }) as typeof globalThis.setTimeout
    await withProperties(
      globalThis,
      { setTimeout },
      () => downloadResponseAsFile(new Response("data"), "f.csv", { document: doc, objectUrl }),
    )

    expect(anchor.href).toBe("blob:default-timer")
    expect(requestedDelayMs).toBe(5000)
  })

  it("falls back to the platform's URL.createObjectURL when no objectUrl option is given", async () => {
    // No `objectUrl` in options: this exercises `options.objectUrl ?? platformObjectUrl`, the
    // real `URL.createObjectURL` / `URL.revokeObjectURL`. Deno implements both, so this needs no
    // DOM and no fake `URL` global — the anchor's `href` is asserted to come from a real blob URL.
    const log = callLog()
    const anchor = fakeAnchor(log)
    const doc = fakeDocument(anchor, log)
    const timer = fakeTimer(log)

    await downloadResponseAsFile(new Response("data"), "f.csv", { document: doc, timer })

    expect(anchor.href.startsWith("blob:")).toBe(true)
  })

  it("keeps the object URL alive when the call resolves, and revokes it once the timer fires", async () => {
    const log = callLog()
    const doc = fakeDocument(fakeAnchor(log), log)
    const objectUrl = fakeObjectUrl(log, "blob:revoke-me")
    const timer = fakeTimer(log)

    await downloadResponseAsFile(new Response("data"), "f.csv", { document: doc, objectUrl, timer })
    expect(objectUrl.revoked).toEqual([])

    timer.run()
    expect(objectUrl.revoked).toEqual(["blob:revoke-me"])
  })

  it("still schedules the revoke when the click throws, and revokes only once the timer fires", async () => {
    const log = callLog()
    const anchor = fakeAnchor(log, () => {
      throw new Error("popup blocked")
    })
    const doc = fakeDocument(anchor, log)
    const objectUrl = fakeObjectUrl(log, "blob:leak-check")
    const timer = fakeTimer(log)

    await expect(
      downloadResponseAsFile(new Response("data"), "f.csv", { document: doc, objectUrl, timer }),
    ).rejects.toThrow("popup blocked")
    expect(objectUrl.revoked).toEqual([])

    timer.run()
    expect(objectUrl.revoked).toEqual(["blob:leak-check"])
  })

  it("still revokes the object URL once the timer fires, even when removeChild throws", async () => {
    const log = callLog()
    const anchor = fakeAnchor(log)
    const doc: DownloadDocument = {
      createElement: () => anchor,
      body: {
        appendChild: (node) => {
          expect(node).toBe(anchor)
          log.push("appendChild")
        },
        removeChild: () => {
          log.push("removeChild")
          throw new DOMException("node is not a child of this node", "NotFoundError")
        },
      },
    }
    const objectUrl = fakeObjectUrl(log, "blob:detach-fails")
    const timer = fakeTimer(log)

    await expect(
      downloadResponseAsFile(new Response("data"), "f.csv", { document: doc, objectUrl, timer }),
    ).rejects.toThrow("node is not a child of this node")
    expect(objectUrl.revoked).toEqual([])

    timer.run()
    expect(objectUrl.revoked).toEqual(["blob:detach-fails"])
  })

  it("still schedules the revoke when appendChild throws, and revokes only once the timer fires", async () => {
    const log = callLog()
    const anchor = fakeAnchor(log)
    const doc: DownloadDocument = {
      createElement: () => anchor,
      body: {
        appendChild: () => {
          log.push("appendChild")
          throw new DOMException("body refused the anchor", "HierarchyRequestError")
        },
        removeChild: (node) => {
          expect(node).toBe(anchor)
          log.push("removeChild")
        },
      },
    }
    const objectUrl = fakeObjectUrl(log, "blob:attach-fails")
    const timer = fakeTimer(log)

    await expect(
      downloadResponseAsFile(new Response("data"), "f.csv", { document: doc, objectUrl, timer }),
    ).rejects.toThrow("body refused the anchor")
    expect(objectUrl.revoked).toEqual([])

    timer.run()
    expect(objectUrl.revoked).toEqual(["blob:attach-fails"])
  })

  it("rejects without a document rather than touching a global one", async () => {
    await expect(
      downloadResponseAsFile(new Response("data"), "f.csv", {
        objectUrl: fakeObjectUrl(callLog()),
      }),
    ).rejects.toThrow("needs a document")
  })
})

describe("downloadCsv", () => {
  it("saves the rows as a UTF-8 CSV file under the given name", async () => {
    const log = callLog()
    const anchor = fakeAnchor(log)
    const blobs: Blob[] = []
    const objectUrl = {
      create: (blob: Blob) => {
        blobs.push(blob)
        return "blob:csv"
      },
      revoke: () => {},
    }

    await downloadCsv(
      [{ key: "name" as const, header: "Name" }],
      [{ name: "Ada" }, { name: "=SUM(A1)" }],
      "people.csv",
      { document: fakeDocument(anchor, log), objectUrl, timer: fakeTimer(log) },
    )

    expect(anchor.download).toBe("people.csv")
    expect(anchor.href).toBe("blob:csv")
    expect(log).toContain("click")
    expect(blobs).toHaveLength(1)
    expect(blobs[0].type).toBe("text/csv;charset=utf-8")
    const bytes = new Uint8Array(await blobs[0].arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(new TextDecoder().decode(bytes)).toBe("Name\r\nAda\r\n'=SUM(A1)\r\n")
  })
})
