/**
 * The triggers of a table or a view.
 *
 * @module
 */

import { required, type Trigger } from "./catalog.ts"
import { comment, sorted } from "./text.ts"

const STATES: Record<string, string> = { D: "DISABLE", R: "ENABLE REPLICA", A: "ENABLE ALWAYS" }

/** `CREATE TRIGGER` with its enabled state, and the comments, both ordered by name. */
export function triggerStatements(
  triggers: Trigger[],
  relation: string,
): { create: string[]; comments: string[] } {
  const ordered = sorted(triggers, (trigger) => trigger.name)
  return {
    create: ordered.flatMap((trigger) => [
      `${required(trigger.definition, trigger.name)};`,
      ...(trigger.enabled === "O"
        ? []
        : [`ALTER TABLE ${relation} ${STATES[trigger.enabled]} TRIGGER ${trigger.ident};`]),
    ]),
    comments: ordered.flatMap((t) => comment(`TRIGGER ${t.ident} ON ${relation}`, t.comment)),
  }
}
