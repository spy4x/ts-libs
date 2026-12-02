/**
 * Calls one listener so that its failure costs only itself.
 *
 * Internal to the package: every place that tells several listeners about one event calls each of
 * them through this, so a listener that throws cannot silence the ones registered after it or stop
 * the work that follows the dispatch.
 *
 * @module
 */

/**
 * Call `listener` with `args`. A throw, or a rejection of the promise an async listener returns,
 * is logged with `console.error` and swallowed, so it never becomes an unhandled rejection.
 *
 * The failure is not reported through any `onError` listener, because that listener may be the one
 * that threw. `name` says which listener it was, for the log line.
 */
export function callListener<Arguments extends unknown[]>(
  name: string,
  listener: (...args: Arguments) => unknown,
  ...args: Arguments
): void {
  const log = (error: unknown) => console.error(`realtime: ${name} listener threw`, error)
  try {
    const result = listener(...args)
    if (result instanceof Promise) result.catch(log)
  } catch (error) {
    log(error)
  }
}
