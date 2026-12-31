/** An in-memory repository for the release script tests: the unit tier cannot write files. */
import type { ReleaseFiles } from "./release-bump.ts"

/** The root URL of the repository `fakeFiles` holds. */
export const FAKE_ROOT = new URL("file:///repo/")

/**
 * A repository holding `initial`, keyed by path from the root. `log` records each write and
 * removal in order. A folder exists while some path is under it.
 */
export function fakeFiles(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial))
  const log: string[] = []
  const at = (url: URL) => decodeURIComponent(url.pathname.slice(FAKE_ROOT.pathname.length))
  const port: ReleaseFiles = {
    readTextFile(url) {
      const text = files.get(at(url))
      if (text === undefined) return Promise.reject(new Deno.errors.NotFound(at(url)))
      return Promise.resolve(text)
    },
    async *readDir(url) {
      const under = [...files.keys()].filter((path) => path.startsWith(at(url)))
      if (under.length === 0) throw new Deno.errors.NotFound(at(url))
      for (const path of under) {
        const [name, ...rest] = path.slice(at(url).length).split("/")
        yield await Promise.resolve({ name, isFile: rest.length === 0 })
      }
    },
    writeTextFile(url, text) {
      log.push(`write ${at(url)}`)
      files.set(at(url), text)
      return Promise.resolve()
    },
    remove(url) {
      log.push(`remove ${at(url)}`)
      files.delete(at(url))
      return Promise.resolve()
    },
  }
  return { files, log, port }
}
