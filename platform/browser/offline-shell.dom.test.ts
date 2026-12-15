/// <reference lib="dom" />
import { it } from "@std/testing/bdd"

import { clearShellRuntimeEntries } from "./offline-shell.ts"

it("accepts the real page global scope for clearing (checked by the compiler, never run)", () => {
  // `deno test` type-checks this file under the DOM lib; the function is not called.
  const clear = () => clearShellRuntimeEntries(window, { shellUrls: ["/"] })
  void clear
})
