/**
 * `@spy4x/server/images` — turns an uploaded photo into images a public page can show:
 * upright, with every metadata block stripped (EXIF, XMP, GPS, ICC), as AVIF and WebP at a few
 * widths for a `srcset` (`responsiveImage` of `@spy4x/platform/universal/srcset`).
 *
 * It runs the `vips` and `vipsheader` command-line tools of libvips 8.15 or newer, which read
 * HEIC through libheif. On Debian: `libvips-tools`, `libheif-plugin-libde265` (HEIC) and
 * `libheif-plugin-aomenc` (AVIF). The tools work on files, so the caller downloads the upload to
 * a file of its own, passes its path and a folder for the variants, and stores what comes back.
 *
 * Only JPEG (Ultra HDR too), PNG, WebP and HEIC (or AVIF) are read, whatever the file's name, and
 * libvips's untrusted loaders are blocked on every call. An image over `maxPixels` is refused
 * before it is decoded. Running it twice on the same file writes the same files. Check the
 * upload's bytes with `matchesContentType` of `@spy4x/server/storage` first: this module trusts
 * libvips to tell a format by its content, not the type the browser claimed.
 *
 * `processImage(input, outputDir, options?)` turns the photo at `input`, a JPEG, PNG, WebP or HEIC,
 * into AVIF and WebP files at 480, 960 and 1600 pixels wide (`widths` names others), never wider
 * than the photo. Each is turned upright by the photo's orientation and keeps no metadata: no EXIF,
 * no XMP, no GPS position, no ICC profile (colours are turned to sRGB first). It answers
 * `{ success, output, error }`: the variants with their paths, types, widths and heights, AVIF
 * first and narrowest first, ready for `responsiveImage` of `@spy4x/platform/universal/srcset`.
 *
 * ```ts
 * import { processImage } from "@spy4x/server/images"
 *
 * declare function store(path: string, type: string, width: number): Promise<void>
 *
 * const result = await processImage("/tmp/upload-1", "/tmp/upload-1-out", {
 *   signal: AbortSignal.timeout(120_000),
 * })
 * if (result.success) { for (const v of result.output) await store(v.path, v.type, v.width) }
 * ```
 *
 * - **A refusal** (`ImageRefusal`) is final: a file libvips cannot read, a format other than the
 *   four (libvips names its loader, whatever the file is called), more than `maxPixels` (100
 *   million by default), or a variant wider or taller than WebP's 16,383-pixel limit per side,
 *   refused before any variant is encoded.
 * - **A throw** is worth a retry: `vips` missing, stopped by `signal` or killed, out of memory or
 *   open files while reading the header, or failing to write a variant. A job keeps the original
 *   until the variants exist. Variants written before the failure stay in `outputDir`; remove the
 *   folder or run again, which writes the same names.
 * - **An unknown fault is final while reading, worth a retry while writing.** A header read that
 *   fails with a message other than those above is taken as the file's fault and never throws. The
 *   loader is read once more with libheif's limits lifted, and only a HEIC passes that way; a
 *   failed orientation read means the photo is upright; any other such failure refuses
 *   (`ImageRefusal.Unreadable`). A damaged or hostile upload prints messages no list can name, and
 *   retrying it repeats the same work. Once the header was read, any failure to write a variant
 *   throws, since the fault may be the machine's.
 * - **Check the bytes first.** Run `matchesContentType` on the upload before `processImage`:
 *   libvips picks a loader by content and ignores the type the browser claimed.
 * - **Header fields are read one at a time** (`vipsheader -f`), since `vipsheader -a` also prints
 *   the photo's EXIF text, where an uploader could forge an `orientation:` line, and a repeated
 *   `-f` is not reliable across libvips versions: it stops at the first missing field.
 * - **Same input, same files.** A second run on the same photo writes the same bytes to the same
 *   names, so a retried job does not pile up variants.
 * - **What it needs.** libvips 8.15 or newer with its command-line tools and libheif. On Debian 13:
 *   `libvips-tools`, `libheif-plugin-libde265` (reads HEIC), `libheif-plugin-aomenc` (writes AVIF).
 *   Every call sets `VIPS_BLOCK_UNTRUSTED=1`, which blocks libvips's loaders that are not meant
 *   for untrusted files, and runs `vips` with no other variable than `PATH` and `TMPDIR`, so a
 *   decoder bug cannot read the caller's secrets from its environment. It refuses a path that
 *   `vips` would read as an option (a leading `-` or a `[`). A HEIC is read with libheif's
 *   limits lifted (`[unlimited]`), since libvips 8.17+ refuses an iPhone's tiled HEIC otherwise:
 *   `maxPixels`, checked before decoding, and the caller's `signal` are the guards.
 *
 * @module
 */

import { processEnv } from "@spy4x/platform/server/process"
import { type CommandSpawner, runCommand } from "@spy4x/platform/server/run-command"

/** The widths made unless the caller names others. */
export const IMAGE_WIDTHS: readonly number[] = [480, 960, 1600]

/** The largest image read unless the caller names another limit: 100 megapixels. */
export const IMAGE_MAX_PIXELS = 100_000_000

/** The formats every width is stored in, the preferred one first. */
const FORMATS = [
  { extension: "avif", type: "image/avif" },
  { extension: "webp", type: "image/webp" },
] as const

/**
 * The libvips loaders an upload may go through: JPEG, PNG, WebP, and HEIC or AVIF. libvips 8.17+
 * reads an Ultra HDR JPEG (Android phones) with `uhdrload`; the variants drop its gain map.
 */
const LOADERS = new Set(["jpegload", "uhdrload", "pngload", "webpload", "heifload"])

/**
 * What a failed `vipsheader` prints when the machine failed it, not the file: memory or file
 * handles ran out (`out of memory`, `Cannot allocate memory`, `ENOMEM`, `Too many open files`,
 * `EMFILE`), in any case, outside the input path it repeats. Such a read throws, since a retry may
 * pass; any other failure is taken as the file's and does not throw (see the module doc).
 */
const RESOURCE_FAULT = /out of memory|cannot allocate memory|enomem|too many open files|emfile/i

/** WebP's maximum dimension in pixels per side; larger variants fail in `webpsave`. */
const WEBP_MAX_SIDE = 16_383

/** Orientations (EXIF 5 to 8) that turn the image a quarter, so its width becomes its height. */
const QUARTER_TURNS = new Set([5, 6, 7, 8])

/** Why an image was not processed. Retrying will not change it. */
export enum ImageRefusal {
  /** libvips cannot read the file. */
  Unreadable = 1,
  /** A format other than JPEG, PNG, WebP or HEIC. */
  Format = 2,
  /** More pixels than `maxPixels`, or a variant side over WebP's 16,383-pixel limit. */
  TooLarge = 3,
}

/** One stored variant: its file, `Content-Type` and size in pixels. */
export interface ImageVariant {
  /** The variant's file, inside the output directory. */
  path: string
  /** The variant's `Content-Type`. */
  type: "image/avif" | "image/webp"
  /** Width in pixels. */
  width: number
  /** Height in pixels. */
  height: number
}

/** `{ success, output, error }`: the variants, AVIF then WebP, narrowest first, or the refusal. */
export type ImageResult =
  | { success: true; output: ImageVariant[]; error?: undefined }
  | { success: false; output?: undefined; error: ImageRefusal }

/** Options for {@link processImage}. */
export interface ProcessImageOptions {
  /** The widths to make; one wider than the image is made at the image's own width. */
  widths?: readonly number[]
  /** The largest width times height read; more is refused. */
  maxPixels?: number
  /** Aborting it stops the running `vips`, and the call throws. */
  signal?: AbortSignal
  /** Spawner override, for tests. */
  spawn?: CommandSpawner
}

/**
 * Makes the variants of the image at `input` in `outputDir`, named `<width>.avif` and
 * `<width>.webp`, and answers them, or why the image was refused. Each variant is turned upright
 * by the image's orientation and keeps no metadata.
 *
 * @throws {Error} When a path starts with `-` or holds `[`, which `vips` would read as an option;
 * when a width is not a positive whole number; when `vips` cannot start, is stopped or killed,
 * runs out of memory or open files reading the header, or fails to write a variant. Those are
 * worth a retry; a refusal is not. The variants written before a failure stay in `outputDir`:
 * remove the folder, or run again, which writes the same names.
 */
export async function processImage(
  input: string,
  outputDir: string,
  options: ProcessImageOptions = {},
): Promise<ImageResult> {
  const widths = options.widths ?? IMAGE_WIDTHS
  for (const path of [input, outputDir]) {
    if (path.startsWith("-") || path.includes("[")) {
      throw new Error(`vips would read this path as an option: ${path}`)
    }
  }
  if (widths.length === 0 || !widths.every((w) => Number.isSafeInteger(w) && w > 0)) {
    throw new Error(`Image widths must be positive whole numbers: ${widths.join(", ")}`)
  }
  const env = vipsEnv()
  const vips = (args: string[]) =>
    runCommand(args, {
      clearEnv: true,
      env,
      signal: options.signal,
      spawn: options.spawn,
    })

  // One field at a time: `vipsheader -a` also prints the photo's EXIF text, which its uploader
  // writes, so a forged `orientation: 6` line there could stand in for the real one.
  const field = async (name: string, path = input) => {
    const read = await vips(["vipsheader", "-f", name, path])
    // libvips repeats the path in its message, and a path can hold the uploader's file name.
    const transient = read.signal !== undefined ||
      RESOURCE_FAULT.test(read.stderr.replaceAll(input, ""))
    if (read.error !== undefined || transient) throw vipsFailure(read)
    return read.success ? read.stdout.trim() : undefined
  }
  // libvips 8.17+ refuses a HEIC grid of more than 16 tiles, and every iPhone photo is one.
  // `unlimited` lifts libheif's limits; `maxPixels` below stays the guard. Of the loaders read,
  // only `heifload` takes it here. Safe to append: `input` holds no `[` (checked above).
  const lifted = `${input}[unlimited]`
  let loader = await field("vips-loader")
  if (loader === undefined) {
    if (await field("vips-loader", lifted) !== "heifload") {
      return { success: false, error: ImageRefusal.Unreadable }
    }
    loader = "heifload"
  }
  if (!LOADERS.has(loader)) return { success: false, error: ImageRefusal.Format }
  const source = loader === "heifload" ? lifted : input
  const storedWidth = Number(await field("width", source))
  const storedHeight = Number(await field("height", source))
  if (!(storedWidth > 0 && storedHeight > 0)) {
    return { success: false, error: ImageRefusal.Unreadable }
  }
  if (storedWidth * storedHeight > (options.maxPixels ?? IMAGE_MAX_PIXELS)) {
    return { success: false, error: ImageRefusal.TooLarge }
  }
  // A photo with no orientation (a HEIC, whose rotation libheif applies) has no such field.
  const turned = QUARTER_TURNS.has(Number(await field("orientation", source)))
  const uprightWidth = turned ? storedHeight : storedWidth
  const uprightHeight = turned ? storedWidth : storedHeight
  const targets = [...new Set(widths.map((w) => Math.min(w, uprightWidth)))].sort((a, b) => a - b)
  if (
    targets.some((width) =>
      width > WEBP_MAX_SIDE || Math.round((uprightHeight * width) / uprightWidth) > WEBP_MAX_SIDE
    )
  ) {
    return { success: false, error: ImageRefusal.TooLarge }
  }

  const paths: { path: string; type: ImageVariant["type"] }[] = []
  for (const { extension, type } of FORMATS) {
    for (const width of targets) {
      const path = `${outputDir}/${width}.${extension}`
      // `thumbnail` turns the image upright, `--size down` never enlarges it, the export profile
      // turns its colours to sRGB before `keep=none` drops every metadata block, the profile too.
      const made = await vips([
        "vips",
        "thumbnail",
        source,
        `${path}[keep=none]`,
        String(width),
        "--height",
        "10000000",
        "--size",
        "down",
        "--export-profile",
        "srgb",
      ])
      if (!made.success) throw vipsFailure(made)
      paths.push({ path, type })
    }
  }

  const sizes = await vips(["vipsheader", ...paths.map(({ path }) => path)])
  if (!sizes.success) throw vipsFailure(sizes)
  const output = paths.map(({ path, type }) => {
    const line = sizes.stdout.split("\n").find((line) => line.startsWith(`${path}: `)) ?? ""
    const [, width, height] = line.slice(path.length + 2).match(/^(\d+)x(\d+) /) ?? []
    if (width === undefined) throw new Error(`vipsheader did not report the size of ${path}`)
    return { path, type, width: Number(width), height: Number(height) }
  })
  // A variant as wide as a narrower one of its type is a copy; a `srcset` may not list it twice.
  return {
    success: true,
    output: output.filter((v, i) =>
      !output.some((o, j) => j < i && o.type === v.type && o.width === v.width)
    ),
  }
}

/**
 * The whole environment `vips` runs with: the untrusted-loader block, plus the caller's `PATH` and
 * `TMPDIR` when set. A variable the caller may not read (Deno without `--allow-env` for it) is left
 * out.
 */
function vipsEnv(): Record<string, string> {
  const env: Record<string, string> = { VIPS_BLOCK_UNTRUSTED: "1" }
  for (const name of ["PATH", "TMPDIR"]) {
    try {
      const value = processEnv.get(name)
      if (value !== undefined) env[name] = value
    } catch {
      // No permission to read it: vips runs without it.
    }
  }
  return env
}

function vipsFailure(result: { code: number; stderr: string; signal?: string }): Error {
  const how = result.signal ? `was stopped by ${result.signal}` : `exited with ${result.code}`
  return new Error(`vips ${how}: ${result.stderr.trim().slice(0, 500)}`)
}
