import { expect } from "@std/expect"
import { prMode } from "./pr-mode.ts"

for (
  const [label, paths, mode] of [
    ["ordinary docs", "README.md\0docs/testing.md\0time/README.md\0", "quick"],
    ["ordinary sources", "time/date.test.ts\0search/mod.ts\0tasks/edit.ts\0", "quick"],
    ["migration", "time/migrate.ts\0", "full"],
    ["schema", "tasks/schema.test.ts\0", "full"],
    ["payment", "search/payments.ts\0", "full"],
    ["billing", "tasks/billing.ts\0", "full"],
    ["authentication", "time/oauth.ts\0", "full"],
    ["sign-in", "time/sign-in.ts\0", "full"],
    ["login", "time/log_in.ts\0", "full"],
    ["session", "tasks/session.ts\0", "full"],
    ["credentials", "search/credentials.ts\0", "full"],
    ["tokens", "time/token.ts\0", "full"],
    ["unknown package", "new/mod.ts\0", "full"],
    ["config", "time/deno.json\0", "full"],
    ["infra", "infra/scripts/check.ts\0", "full"],
    ["shared code", "platform/mod.ts\0", "full"],
    ["empty diff", "", "full"],
    ["truncated diff", "time/date.ts", "full"],
    ["ambiguous path", "time/a\nsearch/mod.ts\0", "full"],
    ["rename out of auth", "auth/mod.ts\0time/date.ts\0", "full"],
    ["mixed risk", "time/date.ts\0server/mod.ts\0", "full"],
  ]
) {
  Deno.test(`${label} requires ${mode} checks`, () => {
    expect(prMode(paths)).toBe(mode)
  })
}
