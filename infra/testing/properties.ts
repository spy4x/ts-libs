/**
 * Runs `fn` with properties of `target` replaced, and puts every one back when `fn` returns,
 * throws or, when it returns a promise, settles.
 *
 * A value of `undefined` removes the property, so `"Deno" in globalThis` is false inside `fn`. A
 * property that did not exist before is deleted again afterwards. Swaps nest: an inner call
 * restores what the outer one set. Only a real `Promise` delays the restore; any other thenable is
 * treated as a plain value and the swap ends when `fn` returns.
 *
 * ```ts
 * withProperties(globalThis, { Deno: undefined, process: { env: {} } }, () => readEnv())
 * await withProperties(Deno, { Command: FakeCommand }, () => runCommand(["tool"]))
 * ```
 */
export function withProperties<Target extends object, Result>(
  target: Target,
  values: { [K in keyof Target]?: Target[K] },
  fn: () => Result,
): Result {
  const saved = Object.keys(values).map((name) =>
    [name, Object.getOwnPropertyDescriptor(target, name)] as const
  )
  const restore = () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(target, name, descriptor)
      else Reflect.deleteProperty(target, name)
    }
  }
  let restoresLater = false
  try {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) {
        if (!Reflect.deleteProperty(target, name)) throw new TypeError(`cannot remove ${name}`)
      } else {
        Object.defineProperty(target, name, {
          value,
          configurable: true,
          enumerable: true,
          writable: true,
        })
      }
    }
    const result = fn()
    if (result instanceof Promise) {
      restoresLater = true
      return result.finally(restore) as Result
    }
    return result
  } finally {
    if (!restoresLater) restore()
  }
}

/** Runs `fn` with `console.error` recorded instead of printed, and returns what it logged. */
export async function loggedErrors(fn: () => Promise<unknown>): Promise<unknown[][]> {
  const logged: unknown[][] = []
  await withProperties(console, { error: (...args: unknown[]) => logged.push(args) }, fn)
  return logged
}
