import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { FakeTime } from "@std/testing/time"

import { err, ok } from "../universal/result.ts"
import { type MicrophoneOptions, type MicrophoneRecording, recordMicrophone } from "./microphone.ts"

const CLIP = new Blob(["voice"], { type: "audio/webm;codecs=opus" })

interface Fakes {
  supported?: string[]
  clip?: Blob
  throwsOn?: "construct" | "start"
  getUserMedia?: () => Promise<MediaStream>
}

/** A microphone of two tracks and a recorder that answers `stop()` a microtask later. */
function fakes(
  { supported = ["audio/webm;codecs=opus"], clip = CLIP, throwsOn, getUserMedia }: Fakes = {},
) {
  const tracks = [0, 1].map(() => ({
    readyState: "live",
    stop() {
      this.readyState = "ended"
    },
  }))
  const stream = { getTracks: () => tracks } as unknown as MediaStream
  const recorders: FakeRecorder[] = []
  const asked: MediaStreamConstraints[] = []

  class FakeRecorder extends EventTarget {
    static isTypeSupported = (type: string) => supported.includes(type)
    state = "inactive"

    constructor(_stream: MediaStream, readonly options: MediaRecorderOptions) {
      super()
      if (throwsOn === "construct") throw new DOMException("", "NotSupportedError")
      recorders.push(this)
    }

    start() {
      if (throwsOn === "start") throw new DOMException("", "SecurityError")
      this.state = "recording"
    }

    stop() {
      if (this.state === "inactive") return
      this.state = "inactive"
      queueMicrotask(() => this.flush())
    }

    /** What a browser fires at the end of a recording. */
    flush() {
      this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: clip }))
      this.dispatchEvent(new Event("stop"))
    }
  }

  const options: MicrophoneOptions = {
    maxMs: 60_000,
    devices: {
      getUserMedia: (constraints) => {
        asked.push(constraints!)
        return getUserMedia ? getUserMedia() : Promise.resolve(stream)
      },
    },
    recorder: FakeRecorder as unknown as typeof MediaRecorder,
  }
  const states = () => tracks.map((track) => track.readyState)
  return { options, stream, tracks, states, recorders, asked }
}

async function started(options: MicrophoneOptions): Promise<MicrophoneRecording> {
  const result = await recordMicrophone(options)
  if (!result.ok) throw new Error(result.error)
  return result.value
}

/** A signal that reports how many `abort` listeners are still on it. */
function watchedSignal() {
  const controller = new AbortController()
  const listeners = new Set<unknown>()
  const { signal } = controller
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  signal.addEventListener = (type: string, listener: EventListenerOrEventListenerObject) => {
    listeners.add(listener)
    add(type, listener)
  }
  signal.removeEventListener = (type: string, listener: EventListenerOrEventListenerObject) => {
    listeners.delete(listener)
    remove(type, listener)
  }
  return { controller, signal, listening: () => listeners.size }
}

const ENDED = ["ended", "ended"]

describe("recordMicrophone", () => {
  it("is unsupported where the runtime has no microphone or recorder of its own", async () => {
    expect(await recordMicrophone({ maxMs: 1000 })).toEqual(err("unsupported"))
  })

  it("is unsupported without devices or without a recorder, and asks for nothing", async () => {
    const { options, asked } = fakes()

    expect(await recordMicrophone({ ...options, devices: null })).toEqual(err("unsupported"))
    expect(await recordMicrophone({ ...options, recorder: null })).toEqual(err("unsupported"))
    expect(asked).toEqual([])
  })

  it("does not ask for the microphone when the signal is already aborted", async () => {
    const { options, asked } = fakes()

    const result = await recordMicrophone({ ...options, signal: AbortSignal.abort() })

    expect(result).toEqual(err("cancelled"))
    expect(asked).toEqual([])
  })

  for (
    const [name, code] of [
      ["NotAllowedError", "denied"],
      ["SecurityError", "denied"],
      ["NotFoundError", "not-found"],
      ["OverconstrainedError", "not-found"],
      ["NotReadableError", "unavailable"],
      ["AbortError", "unavailable"],
      ["TypeError", "failed"],
    ] as const
  ) {
    it(`answers ${code} when the request is rejected with ${name}`, async () => {
      const { signal, listening } = watchedSignal()
      const { options } = fakes({
        getUserMedia: () => Promise.reject(new DOMException("", name)),
      })

      expect(await recordMicrophone({ ...options, signal })).toEqual(err(code))
      expect(listening()).toBe(0)
    })
  }

  it("answers failed when the request throws instead of returning a promise", async () => {
    const { options } = fakes({
      getUserMedia: () => {
        throw new Error("broken")
      },
    })

    expect(await recordMicrophone(options)).toEqual(err("failed"))
  })

  it("answers cancelled while the prompt is open, and stops a stream granted later", async () => {
    const grant = Promise.withResolvers<MediaStream>()
    const { options, stream, states, recorders } = fakes({ getUserMedia: () => grant.promise })
    const controller = new AbortController()
    const pending = recordMicrophone({ ...options, signal: controller.signal })

    controller.abort()
    expect(await pending).toEqual(err("cancelled"))

    grant.resolve(stream)
    await grant.promise
    await Promise.resolve()
    expect(states()).toEqual(ENDED)
    expect(recorders).toEqual([])
  })

  it("swallows a refusal that arrives after the cancel", async () => {
    const grant = Promise.withResolvers<MediaStream>()
    const { options } = fakes({ getUserMedia: () => grant.promise })
    const controller = new AbortController()
    const pending = recordMicrophone({ ...options, signal: controller.signal })

    controller.abort()
    expect(await pending).toEqual(err("cancelled"))

    // An unhandled rejection would fail this test.
    grant.reject(new DOMException("", "NotAllowedError"))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it("records speech in the first preferred type the browser supports", async () => {
    const { options, recorders, asked } = fakes({
      supported: ["audio/mp4", "audio/ogg;codecs=opus"],
    })
    const recording = await started(options)

    expect(asked).toEqual([{ audio: true }])
    expect(recorders[0].options).toEqual({
      mimeType: "audio/ogg;codecs=opus",
      audioBitsPerSecond: 32_000,
    })
    recording.stop()
    await recording.done
  })

  it("leaves the type to the browser when it supports none of the preferred ones", async () => {
    const { options, recorders } = fakes({ supported: [] })
    const recording = await started({ ...options, audioBitsPerSecond: 64_000 })

    expect(recorders[0].options.mimeType).toBeUndefined()
    expect(recorders[0].options.audioBitsPerSecond).toBe(64_000)
    recording.stop()
    await recording.done
  })

  for (const throwsOn of ["construct", "start"] as const) {
    it(`stops the tracks and answers failed when the recorder throws on ${throwsOn}`, async () => {
      using time = new FakeTime()
      const { signal, listening } = watchedSignal()
      const { options, states } = fakes({ throwsOn })

      expect(await recordMicrophone({ ...options, signal })).toEqual(err("failed"))
      expect(states()).toEqual(ENDED)
      expect(listening()).toBe(0)
      expect(time.next()).toBe(false)
    })
  }

  it("keeps the clip and stops the tracks on stop()", async () => {
    using time = new FakeTime()
    const { signal, listening } = watchedSignal()
    const { options, states } = fakes()
    const recording = await started({ ...options, signal })
    expect(states()).toEqual(["live", "live"])

    recording.stop()

    expect(await recording.done).toEqual(ok(CLIP))
    expect(states()).toEqual(ENDED)
    expect(listening()).toBe(0)
    expect(time.next()).toBe(false)
  })

  it("stops by itself at maxMs and keeps the clip", async () => {
    using time = new FakeTime()
    const { options, states, recorders } = fakes()
    const recording = await started({ ...options, maxMs: 1000 })

    time.tick(999)
    expect(recorders[0].state).toBe("recording")
    time.tick(1)

    expect(recorders[0].state).toBe("inactive")
    expect(await recording.done).toEqual(ok(CLIP))
    expect(states()).toEqual(ENDED)
  })

  it("keeps the clip when the microphone is unplugged", async () => {
    using time = new FakeTime()
    const { options, tracks, recorders } = fakes()
    const recording = await started(options)

    tracks.forEach((track) => track.stop())
    recorders[0].flush()

    expect(await recording.done).toEqual(ok(CLIP))
    expect(time.next()).toBe(false)
  })

  it("answers failed on a recorder error, even though data follows", async () => {
    using time = new FakeTime()
    const { options, states, recorders } = fakes()
    const recording = await started(options)

    recorders[0].dispatchEvent(new Event("error"))
    expect(states()).toEqual(ENDED)
    recorders[0].flush()

    expect(await recording.done).toEqual(err("failed"))
    expect(time.next()).toBe(false)
  })

  it("answers failed when the clip is empty", async () => {
    const { options, states } = fakes({ clip: new Blob([]) })
    const recording = await started(options)

    recording.stop()

    expect(await recording.done).toEqual(err("failed"))
    expect(states()).toEqual(ENDED)
  })

  it("stops the tracks at once and drops the clip on abort while recording", async () => {
    using time = new FakeTime()
    const { controller, signal, listening } = watchedSignal()
    const { options, states, recorders } = fakes()
    const recording = await started({ ...options, signal })

    controller.abort()
    expect(states()).toEqual(ENDED)
    recorders[0].flush()

    expect(await recording.done).toEqual(err("cancelled"))
    expect(listening()).toBe(0)
    expect(time.next()).toBe(false)
  })

  it("keeps to the signal it was called with when the caller reuses the options", async () => {
    const { options, states } = fakes()
    const controller = new AbortController()
    const reused = { ...options, signal: controller.signal }
    const starting = started(reused)
    reused.signal = new AbortController().signal
    const recording = await starting

    controller.abort()

    expect(states()).toEqual(ENDED)
    expect(await recording.done).toEqual(err("cancelled"))
  })

  it("drops the clip on abort after stop() and before the data arrives", async () => {
    const { options, states } = fakes()
    const controller = new AbortController()
    const recording = await started({ ...options, signal: controller.signal })

    recording.stop()
    controller.abort()

    expect(states()).toEqual(ENDED)
    expect(await recording.done).toEqual(err("cancelled"))
  })

  it("ignores a second stop() and an abort after the end", async () => {
    const { options } = fakes()
    const controller = new AbortController()
    const recording = await started({ ...options, signal: controller.signal })

    recording.stop()
    recording.stop()
    expect(await recording.done).toEqual(ok(CLIP))
    recording.stop()
    controller.abort()

    expect(await recording.done).toEqual(ok(CLIP))
  })
})
