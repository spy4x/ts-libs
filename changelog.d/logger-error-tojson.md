- `createLogger` now ignores an error's own `toJSON()`, so extra fields it added, or a message it
  redacted, no longer apply: log the fields you need by name.
