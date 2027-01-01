- `@spy4x/integrations/llm`: a `user` message takes `images` (JPEG, PNG or WebP, 10 MiB
  together). A spend guard must count the new `SpendRequest.imageBytes`.
- `@spy4x/bank-statements/entry`: `readReceipt` reads a receipt photo into the same draft as
  `readEntry`.
