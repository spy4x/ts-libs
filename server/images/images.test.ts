import { assertEquals, assertRejects } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { withProperties } from "@integration-testing"
import type { CommandSpawner, SpawnOptions } from "@spy4x/platform/server/run-command"
import { ImageRefusal, processImage } from "./mod.ts"

interface Call {
  command: string
  options: SpawnOptions
}

/** What the fake `vipsheader` knows about the input: field name to value. */
type Fields = Record<string, string>

/**
 * A fake `vips`. `vipsheader -f <name>` answers `fields[name]`, or fails like a missing field;
 * `vipsheader -a` prints `exifText` and then the fields, as the real one prints EXIF text before
 * `orientation`. `thumbnail` writes nothing and answers `thumbnailCode`. `vipsheader <outputs>`
 * reports each output at `madeWidth` of the width in its name, with a 4:3 ratio. A field read on
 * `<input>[unlimited]` answers from `lifted` instead, when given. A failed call prints
 * `failure.stderr` and, when `failure.signal` is set, ends by that signal.
 */
function fakeVips(
  plain: Fields,
  {
    thumbnailCode = 0,
    exifText = "",
    madeWidth = (width: number) => width,
    lifted = undefined as Fields | undefined,
    failure = { stderr: "vips: something broke" } as { stderr: string; signal?: "SIGKILL" },
  } = {},
) {
  const calls: Call[] = []
  const answer = (code: number, stdout = "") => ({
    output: () =>
      Promise.resolve({
        success: code === 0,
        code,
        stdout: new TextEncoder().encode(stdout),
        stderr: new TextEncoder().encode(code === 0 ? "" : failure.stderr),
        signal: code === 0 ? null : failure.signal ?? null,
      }),
  })
  const spawn: CommandSpawner = (command, options) => {
    calls.push({ command, options })
    const [flag, name, path] = options.args
    const fields = lifted && path?.endsWith("[unlimited]") ? lifted : plain
    if (command === "vips") return answer(thumbnailCode)
    if (flag === "-f") return name in fields ? answer(0, `${fields[name]}\n`) : answer(1)
    if (flag === "-a") {
      const dump = Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join("\n")
      return answer(0, `${exifText}${dump}\n`)
    }
    const lines = options.args.map((path) => {
      const width = madeWidth(Number(path.match(/(\d+)\.\w+$/)![1]))
      return `${path}: ${width}x${width * 3 / 4} uchar, 3 bands, srgb, heifload`
    })
    return answer(0, lines.join("\n") + "\n")
  }
  const thumbnails = () => calls.filter(({ command }) => command === "vips")
  return { calls, spawn, thumbnails }
}

const header = (width: number, height: number, loader = "jpegload", orientation = 1): Fields => ({
  "vips-loader": loader,
  width: String(width),
  height: String(height),
  orientation: String(orientation),
})

describe("processImage", () => {
  it("makes AVIF and WebP at each width, never wider than the image", async () => {
    const vips = fakeVips(header(1000, 750))
    const result = await processImage("/tmp/in", "/tmp/out", { spawn: vips.spawn })
    assertEquals(
      result.output?.map(({ path, type, width, height }) => [path, type, width, height]),
      [
        ["/tmp/out/480.avif", "image/avif", 480, 360],
        ["/tmp/out/960.avif", "image/avif", 960, 720],
        ["/tmp/out/1000.avif", "image/avif", 1000, 750],
        ["/tmp/out/480.webp", "image/webp", 480, 360],
        ["/tmp/out/960.webp", "image/webp", 960, 720],
        ["/tmp/out/1000.webp", "image/webp", 1000, 750],
      ],
    )
  })

  it("measures a photo turned a quarter by its orientation by its upright width", async () => {
    const vips = fakeVips(header(4000, 3000, "jpegload", 6))
    const result = await processImage("/in", "/out", { widths: [5000], spawn: vips.spawn })
    assertEquals(result.output?.map(({ path }) => path), ["/out/3000.avif", "/out/3000.webp"])
  })

  it("strips every variant's metadata and blocks untrusted loaders on every call", async () => {
    const vips = fakeVips(header(1000, 750))
    await processImage("/in", "/out", { widths: [480], spawn: vips.spawn })
    assertEquals(vips.thumbnails().map(({ options }) => options.args.slice(0, 4)), [
      ["thumbnail", "/in", "/out/480.avif[keep=none]", "480"],
      ["thumbnail", "/in", "/out/480.webp[keep=none]", "480"],
    ])
    for (const { options } of vips.calls) {
      assertEquals(options.env?.VIPS_BLOCK_UNTRUSTED, "1")
    }
  })

  it("reads the orientation libvips reports, not one forged in the photo's EXIF text", async () => {
    const exifText = "exif-ifd0-ImageDescription: x\norientation: 6\ny\n"
    const vips = fakeVips({ ...header(900, 1700), orientation: "1" }, { exifText })
    const result = await processImage("/in", "/out", { spawn: vips.spawn })
    assertEquals(result.output?.map(({ path }) => path), [
      "/out/480.avif",
      "/out/900.avif",
      "/out/480.webp",
      "/out/900.webp",
    ])
  })

  it("treats a photo with no orientation field as upright", async () => {
    const { orientation: _, ...fields } = header(900, 1700, "heifload")
    const vips = fakeVips(fields)
    const result = await processImage("/in", "/out", { widths: [5000], spawn: vips.spawn })
    assertEquals(result.output?.map(({ width }) => width), [900, 900])
  })

  it("drops a variant that came out as wide as a narrower one of its type", async () => {
    const vips = fakeVips(header(1000, 750), { madeWidth: (width) => Math.min(width, 900) })
    const result = await processImage("/in", "/out", { spawn: vips.spawn })
    assertEquals(result.output?.map(({ path, width }) => [path, width]), [
      ["/out/480.avif", 480],
      ["/out/960.avif", 900],
      ["/out/480.webp", 480],
      ["/out/960.webp", 900],
    ])
  })

  it("refuses a file vips cannot read", async () => {
    const stderr = `VipsForeignLoad: "/in" is not a known file format\n`
    const vips = fakeVips({}, { failure: { stderr } })
    assertEquals(await processImage("/in", "/out", { spawn: vips.spawn }), {
      success: false,
      error: ImageRefusal.Unreadable,
    })
  })

  it("throws instead of refusing when a header read runs out of memory or files", async () => {
    for (
      const stderr of [
        "vips_tracked_malloc: out of memory --- size == 64MB",
        "Cannot allocate memory",
        "unable to open /in: Too many open files",
        "error EMFILE",
        "error ENOMEM",
      ]
    ) {
      const vips = fakeVips({}, { failure: { stderr } })
      await assertRejects(() => processImage("/in", "/out", { spawn: vips.spawn }), Error, stderr)
    }
  })

  it("refuses a file whose path, not the fault, names a resource fault", async () => {
    const stderr = `VipsForeignLoad: "/in/photo-ENOMEM.jpg" is not a known file format\n`
    const vips = fakeVips({}, { failure: { stderr } })
    const result = await processImage("/in/photo-ENOMEM.jpg", "/out", { spawn: vips.spawn })
    assertEquals(result, { success: false, error: ImageRefusal.Unreadable })
  })

  it("throws instead of refusing when a header read is killed", async () => {
    const vips = fakeVips({}, { failure: { stderr: "", signal: "SIGKILL" } })
    await assertRejects(() => processImage("/in", "/out", { spawn: vips.spawn }), Error, "SIGKILL")
  })

  it("refuses a format other than JPEG, PNG, WebP or HEIC without decoding it", async () => {
    for (const loader of ["svgload", "pdfload", "gifload", "magickload"]) {
      const vips = fakeVips(header(100, 100, loader))
      const result = await processImage("/in", "/out", { spawn: vips.spawn })
      assertEquals(result.error, ImageRefusal.Format, loader)
      assertEquals(vips.thumbnails().length, 0, loader)
    }
  })

  it("refuses an image over the pixel limit without decoding it", async () => {
    const vips = fakeVips(header(20_001, 5_000))
    const result = await processImage("/in", "/out", { spawn: vips.spawn })
    assertEquals(result.error, ImageRefusal.TooLarge)
    assertEquals(vips.thumbnails().length, 0)
  })

  it("refuses a HEIC over the pixel limit without decoding it, though libheif's limits are lifted", async () => {
    const vips = fakeVips(header(20_001, 5_000, "heifload"))
    const result = await processImage("/in", "/out", { spawn: vips.spawn })
    assertEquals(result.error, ImageRefusal.TooLarge)
    assertEquals(vips.thumbnails().length, 0)
  })

  it("refuses a tall image whose variant exceeds 16383px without decoding it", async () => {
    const vips = fakeVips(header(1080, 20_000))
    const result = await processImage("/in", "/out", { spawn: vips.spawn })
    assertEquals(result, { success: false, error: ImageRefusal.TooLarge })
    assertEquals(vips.thumbnails().length, 0)
  })

  it("accepts a variant exactly 16383px tall and refuses 16384px without decoding it", async () => {
    const fits = fakeVips(header(100, 16_383))
    const fitsResult = await processImage("/in", "/out", { widths: [100], spawn: fits.spawn })
    assertEquals(fitsResult.success, true)

    const tall = fakeVips(header(100, 16_384))
    const tallResult = await processImage("/in", "/out", { widths: [100], spawn: tall.spawn })
    assertEquals(tallResult, { success: false, error: ImageRefusal.TooLarge })
    assertEquals(tall.thumbnails().length, 0)
  })

  it("checks rounded variant height against WebP's 16383px limit", async () => {
    const fits = fakeVips(header(1000, 163_834))
    const fitsResult = await processImage("/in", "/out", {
      widths: [100],
      maxPixels: 200_000_000,
      spawn: fits.spawn,
    })
    assertEquals(fitsResult.success, true)

    const tall = fakeVips(header(1000, 163_835))
    const tallResult = await processImage("/in", "/out", {
      widths: [100],
      maxPixels: 200_000_000,
      spawn: tall.spawn,
    })
    assertEquals(tallResult, { success: false, error: ImageRefusal.TooLarge })
    assertEquals(tall.thumbnails().length, 0)
  })

  it("accepts a tall original when every variant shrinks within 16383px", async () => {
    const vips = fakeVips(header(4000, 20_000))
    const result = await processImage("/in", "/out", { spawn: vips.spawn })
    assertEquals(result.success, true)
  })

  it("refuses a wide variant over 16383px without decoding it", async () => {
    const vips = fakeVips(header(16_384, 100))
    const result = await processImage("/in", "/out", { widths: [20_000], spawn: vips.spawn })
    assertEquals(result, { success: false, error: ImageRefusal.TooLarge })
    assertEquals(vips.thumbnails().length, 0)
  })

  it("accepts a wide original when every requested width is within 16383px", async () => {
    const vips = fakeVips(header(20_000, 100))
    const result = await processImage("/in", "/out", { spawn: vips.spawn })
    assertEquals(result.success, true)
  })

  it("uses upright height for quarter-turned images against the 16383px limit", async () => {
    const tallUpright = fakeVips(header(20_000, 1080, "jpegload", 6))
    const tallResult = await processImage("/in", "/out", { spawn: tallUpright.spawn })
    assertEquals(tallResult, { success: false, error: ImageRefusal.TooLarge })
    assertEquals(tallUpright.thumbnails().length, 0)

    const wideUpright = fakeVips(header(100, 20_000, "jpegload", 6))
    const wideResult = await processImage("/in", "/out", { spawn: wideUpright.spawn })
    assertEquals(wideResult.success, true)
  })

  it("reads a JPEG as it is, never with libheif's limits lifted", async () => {
    const vips = fakeVips(header(1000, 750))
    const result = await processImage("/in", "/out", { widths: [480], spawn: vips.spawn })
    assertEquals(result.output?.length, 2)
    const lifted = vips.calls.filter(({ options }) =>
      options.args.some((arg) => arg.endsWith("[unlimited]"))
    )
    assertEquals(lifted, [])
  })

  it("accepts an Ultra HDR JPEG from an Android phone", async () => {
    const vips = fakeVips(header(4000, 3000, "uhdrload"))
    const result = await processImage("/in", "/out", { widths: [480], spawn: vips.spawn })
    assertEquals(result.output?.map(({ path }) => path), ["/out/480.avif", "/out/480.webp"])
  })

  it("reads and decodes a HEIC with libheif's limits lifted, so a tiled iPhone photo opens", async () => {
    const vips = fakeVips(header(4032, 3024, "heifload"))
    const result = await processImage("/in", "/out", { widths: [480], spawn: vips.spawn })
    assertEquals(result.output?.length, 2)
    const reads = vips.calls.filter(({ options }) => options.args[0] === "-f")
    assertEquals(reads.map(({ options }) => options.args.slice(1)), [
      ["vips-loader", "/in"],
      ["width", "/in[unlimited]"],
      ["height", "/in[unlimited]"],
      ["orientation", "/in[unlimited]"],
    ])
    assertEquals(vips.thumbnails().map(({ options }) => options.args[1]), [
      "/in[unlimited]",
      "/in[unlimited]",
    ])
  })

  it("opens a HEIC that libvips refuses to read until libheif's limits are lifted", async () => {
    const vips = fakeVips({}, { lifted: header(4032, 3024, "heifload") })
    const result = await processImage("/in", "/out", { widths: [480], spawn: vips.spawn })
    assertEquals(result.output?.map(({ path }) => path), ["/out/480.avif", "/out/480.webp"])
    assertEquals(vips.thumbnails().map(({ options }) => options.args[1]), [
      "/in[unlimited]",
      "/in[unlimited]",
    ])
  })

  it("refuses a file vips cannot read even with libheif's limits lifted", async () => {
    const vips = fakeVips({}, { lifted: {} })
    assertEquals(await processImage("/in", "/out", { spawn: vips.spawn }), {
      success: false,
      error: ImageRefusal.Unreadable,
    })
    assertEquals(vips.calls.map(({ options }) => options.args.at(-1)), ["/in", "/in[unlimited]"])
  })

  it("refuses an unreadable file that reads as anything but HEIC with libheif's limits lifted", async () => {
    const vips = fakeVips({}, { lifted: header(100, 100, "pngload") })
    const result = await processImage("/in", "/out", { spawn: vips.spawn })
    assertEquals(result.error, ImageRefusal.Unreadable)
    assertEquals(vips.thumbnails().length, 0)
  })

  it("throws when vips cannot start or fails to write a variant, so a retry can follow", async () => {
    const missing: CommandSpawner = () => {
      throw new Deno.errors.NotFound("vipsheader")
    }
    await assertRejects(() => processImage("/in", "/out", { spawn: missing }), Error, "vips")
    const broken = fakeVips(header(1000, 750), { thumbnailCode: 1 })
    await assertRejects(() => processImage("/in", "/out", { spawn: broken.spawn }), Error, "broke")
  })

  it("throws for a path vips would read as an option, or a width that is not a whole number", async () => {
    const vips = fakeVips(header(1000, 750))
    for (const [input, out] of [["-in", "/out"], ["/in[shrink=2]", "/out"], ["/in", "/o[x]"]]) {
      await assertRejects(() => processImage(input, out, { spawn: vips.spawn }), Error, "option")
    }
    for (const widths of [[], [0], [480.5]]) {
      await assertRejects(() => processImage("/in", "/out", { widths, spawn: vips.spawn }), Error)
    }
    assertEquals(vips.calls.length, 0)
  })

  it("gives every vips call only PATH, TMPDIR and the loader block, never a secret", async () => {
    await withEnv({ PATH: "/usr/bin", TMPDIR: "/scratch", DB_PASSWORD: "secret" }, async () => {
      const vips = fakeVips(header(1000, 750))
      await processImage("/in", "/out", { widths: [480], spawn: vips.spawn })
      for (const { options } of vips.calls) {
        assertEquals(options.clearEnv, true)
        assertEquals(options.env, {
          VIPS_BLOCK_UNTRUSTED: "1",
          PATH: "/usr/bin",
          TMPDIR: "/scratch",
        })
      }
    })
  })

  it("passes no TMPDIR to vips when the caller has none", async () => {
    await withEnv({ PATH: "/usr/bin", TMPDIR: undefined }, async () => {
      const vips = fakeVips(header(1000, 750))
      await processImage("/in", "/out", { widths: [480], spawn: vips.spawn })
      for (const { options } of vips.calls) {
        assertEquals(options.env, { VIPS_BLOCK_UNTRUSTED: "1", PATH: "/usr/bin" })
      }
    })
  })

  it("leaves out a variable it may not read and still runs vips", async () => {
    const notCapable = () => {
      throw Object.assign(new Error("Requires env access"), { name: "NotCapable" })
    }
    const vips = fakeVips(header(1000, 750))
    const result = await withProperties(
      Deno.env,
      { get: notCapable },
      () => processImage("/in", "/out", { widths: [480], spawn: vips.spawn }),
    )
    assertEquals(result.success, true)
    for (const { options } of vips.calls) {
      assertEquals(options.env, { VIPS_BLOCK_UNTRUSTED: "1" })
    }
  })
})

/** Runs `fn` with `values` set in the environment (`undefined` unsets), then restores it. */
async function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved = Object.keys(values).map((name) => [name, Deno.env.get(name)] as const)
  const apply = (name: string, value: string | undefined) =>
    value === undefined ? Deno.env.delete(name) : Deno.env.set(name, value)
  try {
    for (const [name, value] of Object.entries(values)) apply(name, value)
    await fn()
  } finally {
    for (const [name, value] of saved) apply(name, value)
  }
}
