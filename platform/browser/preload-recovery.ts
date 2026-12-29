/**
 * Recover from a missing lazy chunk after a deploy by reloading once per tab.
 *
 * @module
 */

/** The parts of a browser window needed for preload recovery. */
export interface PreloadRecoveryTarget
  extends Pick<EventTarget, "addEventListener" | "removeEventListener"> {
  /** Whether the browser is online. */
  navigator: Pick<Navigator, "onLine">
  /** Reloads the current page. */
  location: Pick<Location, "reload">
  /** Holds the retry marker across reloads. */
  sessionStorage: Pick<Storage, "getItem" | "setItem">
}

/**
 * Reload once on a Vite preload error if online and safe to discard page state.
 * Without session storage the page stays put. The import still rejects in all cases.
 * Call the returned function to stop listening.
 */
export function installPreloadRecovery(
  canReload: () => boolean,
  target: PreloadRecoveryTarget = window,
): () => void {
  const marker = "spy4x:preload-recovery"
  function recover() {
    if (!target.navigator.onLine || !canReload()) return
    try {
      const storage = target.sessionStorage
      if (storage.getItem(marker) !== null) return
      storage.setItem(marker, "1")
    } catch {
      return
    }
    target.location.reload()
  }
  target.addEventListener("vite:preloadError", recover)
  return () => target.removeEventListener("vite:preloadError", recover)
}
