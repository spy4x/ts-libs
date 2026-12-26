/**
 * Record a short clip from the microphone, and release the microphone however the recording ends.
 *
 * Nothing here reads `navigator` or `MediaRecorder` at import time: both are options, read from the
 * globals only when the caller passes none, so the module is safe to import during a server render
 * and testable with fakes.
 *
 * @example
 * ```ts
 * import { recordMicrophone } from "@spy4x/platform/browser/microphone"
 *
 * const cancel = new AbortController()
 * const started = await recordMicrophone({ maxMs: 60_000, signal: cancel.signal })
 * if (started.ok) {
 *   setTimeout(started.value.stop, 5_000)
 *   const clip = await started.value.done
 *   if (clip.ok) console.log(clip.value.size, clip.value.type)
 * }
 * ```
 *
 * @module
 */

import { err, ok, type Result } from "../universal/result.ts"

/** Why a recording could not start. */
export type MicrophoneErrorCode = "unsupported" | "denied" | "not-found" | "unavailable" | "failed"

/** What {@link recordMicrophone} takes. */
export interface MicrophoneOptions {
  /** Longest recording in ms; it then stops by itself and keeps the clip. */
  maxMs: number
  /** Cancels at any moment, the open permission prompt included. */
  signal?: AbortSignal
  /** Default 32_000: speech. */
  audioBitsPerSecond?: number
  /** Where the microphone comes from: `navigator.mediaDevices` by default, `null` for none. */
  devices?: Pick<MediaDevices, "getUserMedia"> | null
  /** What records it: the global `MediaRecorder` by default, `null` for none. */
  recorder?: typeof MediaRecorder | null
}

/** A recording in progress. */
export interface MicrophoneRecording {
  /** Ends the recording and keeps the clip. A second call, or one after the end, does nothing. */
  stop(): void
  /** Settles once, never rejects: the clip, `"cancelled"`, or "failed". */
  done: Promise<Result<Blob, "cancelled" | "failed">>
}

const PREFERRED_TYPES = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"]

const ERROR_CODES = new Map<string, MicrophoneErrorCode>([
  ["NotAllowedError", "denied"],
  ["SecurityError", "denied"],
  ["NotFoundError", "not-found"],
  ["OverconstrainedError", "not-found"],
  ["NotReadableError", "unavailable"],
  ["AbortError", "unavailable"],
])

function release(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop()
}

/**
 * Ask for the microphone and start recording it.
 *
 * Every ending, `stop()`, `maxMs`, an abort, an unplugged microphone or a recorder error, stops
 * every track of the stream. An abort while the permission prompt is open answers `"cancelled"` at
 * once, and a stream the person grants afterwards is stopped as soon as it arrives.
 *
 * @param options How long to record at most, how to cancel, and what to record with.
 * @returns The recording once it has started, or why it did not.
 */
export function recordMicrophone(
  options: MicrophoneOptions,
): Promise<Result<MicrophoneRecording, MicrophoneErrorCode | "cancelled">> {
  const { maxMs, signal, audioBitsPerSecond } = options
  const devices = options.devices === undefined
    ? (globalThis as { navigator?: { mediaDevices?: MediaDevices } }).navigator?.mediaDevices
    : options.devices
  const Recorder = options.recorder === undefined
    ? (globalThis as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder
    : options.recorder
  if (!devices || !Recorder) return Promise.resolve(err("unsupported"))
  if (signal?.aborted) return Promise.resolve(err("cancelled"))

  return new Promise((resolve) => {
    const cancel = () => resolve(err("cancelled"))
    signal?.addEventListener("abort", cancel, { once: true })
    // The executor turns a synchronous throw of `getUserMedia` into a rejection.
    new Promise<MediaStream>((grant) => grant(devices.getUserMedia({ audio: true }))).then(
      (stream) => {
        signal?.removeEventListener("abort", cancel)
        // The caller was already told "cancelled", so nobody else will stop this stream.
        if (signal?.aborted) return release(stream)
        // Synchronous, so no abort can fall between the grant and the recorder's own listener.
        resolve(startRecording(Recorder, stream, { maxMs, signal, audioBitsPerSecond }))
      },
      (error) => {
        signal?.removeEventListener("abort", cancel)
        resolve(err(ERROR_CODES.get((error as Error | null)?.name ?? "") ?? "failed"))
      },
    )
  })
}

/** Record a granted stream, with one `settle` that every ending goes through. */
function startRecording(
  Recorder: typeof MediaRecorder,
  stream: MediaStream,
  { maxMs, signal, audioBitsPerSecond = 32_000 }: MicrophoneOptions,
): Result<MicrophoneRecording, "failed"> {
  let recorder: MediaRecorder
  try {
    const mimeType = PREFERRED_TYPES.find((type) => Recorder.isTypeSupported(type))
    recorder = new Recorder(stream, { mimeType, audioBitsPerSecond })
    recorder.start()
  } catch {
    release(stream)
    return err("failed")
  }

  const done = new Promise<Result<Blob, "cancelled" | "failed">>((resolve) => {
    let clip: Blob | undefined
    const settle = (result: Result<Blob, "cancelled" | "failed">) => {
      release(stream)
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
      resolve(result)
    }
    const cancel = () => settle(err("cancelled"))
    const timer = setTimeout(() => recorder.stop(), maxMs)
    signal?.addEventListener("abort", cancel, { once: true })
    recorder.addEventListener("dataavailable", (event) => clip = event.data)
    // `error` comes before the last `dataavailable` and `stop`, so it wins over the clip.
    recorder.addEventListener("error", () => settle(err("failed")))
    recorder.addEventListener("stop", () => settle(clip?.size ? ok(clip) : err("failed")))
  })

  return ok({ stop: () => recorder.stop(), done })
}
