# `@spy4x/bank-statements`

Bank statements read into dated, signed amounts in minor units, and checked against their own
balances. Standard formats need nothing else: OFX and QFX, QIF, CAMT.053 and MT940. A bank's own
CSV, or its PDF statement's text, is read through a profile, which describes its format as data, so
a household's mapping, a built-in profile and an AI proposal all go through the same tested parser. A check that fails
names the lines that do not add up. A household's history from another money app (Firefly III,
YNAB, Actual Budget, Wallet by BudgetBakers, Toshl, Spendee, Cashew, Zenmoney) reads into accounts, categories, entries and transfers. No UI and no storage.

## Install

```bash
deno add jsr:@spy4x/bank-statements
```

Runs on: shared — both the server and a browser bundle. Its sources use no `Deno.*` API. The
`./pdf` entry runs pdf.js through [unpdf](https://github.com/unjs/unpdf); a bundle of it was run on
Deno 2.9, Node 26 and Bun 1.4, and unpdf itself asks for Node 24 or later. `parseActualBudget`
opens SQLite with [sql.js](https://github.com/sql-js/sql.js), its build with the WebAssembly
inlined, so it reads no file and fetches nothing; it was run on Deno 2.9, Node 26 and Bun 1.4, and
not yet in a browser.

## Modules

Usage is in the module doc, shown by `deno doc` and on JSR.

- [`@spy4x/bank-statements`](mod.ts): `readStatement`, the parsers, profiles and
  `verifyStatement`, and `payeeKey`, which reduces a row's payee to a key that stays the same across
  card numbers and references. For large CSV files,
  `parseProfileBatches(() => file.stream(), builtInProfiles)`
  detects an exact match and reopens the file. Pass a single profile to read once. Stage each
  batch and commit only after successful completion. Discard staged changes on early exit or error.
- [`@spy4x/bank-statements/pdf`](pdf.ts): `extractPdfLines`, which reads a PDF's text into lines
  of positioned words, and `parsePdfStatement`, which reads those lines with a profile's `pdf`
  layout. A separate entry, so pdf.js stays out of apps that do not read PDF. The layout can join
  a description the bank wraps onto the next lines (`wrappedDescriptions`) and read the opening
  and closing balance lines by their words (`openingBalanceLabel`, `closingBalanceLabel`), so
  `verifyStatement` checks the first and last rows too. A label can start a line or match the
  entire description cell on a dated line.
- [`@spy4x/bank-statements/pdf-worker`](pdf-worker.ts): the worker entry `extractPdfLines` reads
  in, so a slow PDF stops at its deadline. A bundled app bundles it as a file of its own and passes
  its URL as `worker` (below).
- [`@spy4x/bank-statements/infer`](infer.ts): `inferProfile`, which asks a language model for a
  profile when no known one reads a file, `maskSample` and `profilePrompt`. The model is a port the
  app passes in, so this package sends nothing by itself.
- [`@spy4x/bank-statements/entry`](entry.ts): `readEntry` asks a model for one typed income or
  expense. Send `instructions` as the system message and `data` as the user message. The draft
  uses the supplied reference day and default currency and keeps only unique, exact name matches.
  `readReceipt` makes the same draft from a receipt photo (JPEG, PNG or WebP, at most 10 MiB),
  with an optional caption as a hint. Send `image` with the user message, to a model that reads
  images.
- [`@spy4x/bank-statements/purchase`](purchase.ts): `readPurchase`, which asks a language model
  for a draft expense (merchant, total, currency, date, items) from the text of an order, receipt
  or billing page, with `purchaseInstructions` and `purchasePage`. The model is a port here too.
- [`@spy4x/bank-statements/app-exports`](app-exports.ts): `parseFireflyIii`, `parseYnab`,
  `parseActualBudget`, `parseBudgetBakersWallet`, `parseToshl`, `parseSpendee`, `parseCashew` and
  `parseZenmoney`, which read another money app's export into accounts, categories, entries and
  transfers (`ParsedHistory`): Firefly III's transactions export, YNAB's "Export Plan" zip or its
  register (`.csv` or `.tsv`), Actual Budget's `Export data` zip, and the CSV exports of the phone
  apps Wallet by BudgetBakers, Toshl, Spendee, Cashew and Zenmoney. Zenmoney writes a transfer as
  one row. The other four write two rows, one on each account, and their readers pair the two into
  one transfer. `readZenmoneyBatches` takes a factory that reopens the same UTF-8 bytes and yields
  up to 128 rows per batch. Merge accounts and categories by name, dropping conflicting or missing
  currencies permanently. Stage until iteration finishes successfully. sql.js loads only when an
  Actual Budget export is read.
  For a large transactions CSV, `readFireflyIiiBatches(() => file.stream())` yields up to 64 rows
  at a time, including errors. Merge account and category observations across batches as described
  in the function docs. Commit staged writes only after iteration completes.

For two-row transfers, use `readBudgetBakersWalletBatches`, `readToshlBatches`,
`readSpendeeBatches` or `readCashewBatches`. Each takes `(open, scratch, options?)`.
Return the same UTF-8 bytes in bounded chunks on every open. Give each import a fresh private
disk-backed `TransferScratch` with asynchronous string `get`, `set` and `clear`. Preserve exact keys
(including multiline notes), return `undefined` for absent keys, and reject on storage errors.
The reader stages transfer legs there, resolves exact matches before currency conversions,
then replays the file in batches of up to 128 source rows. A transfer appears at its outgoing
line. Merge metadata as for Zenmoney. Pass `options.signal` to pending I/O too. The reader
clears scratch on completion, failure or early exit. Commit only after successful exhaustion,
discarding staged batches otherwise.

## Safety

`parseProfileBatches` checks the byte and row limits as it reads. For trusted migrations, pass
`{ maxBytes: Infinity, maxRows: Infinity }` to lift those limits. Fields still have a 10,000
character limit and records a 1,000 column limit. A single field of spaces counts as a blank
line even when quoted. Malformed CSV ends iteration with an error.

For buffered uploads, `maxBytes` (10 MiB) is checked before decoding and
`maxRows` (100,000) before any row is read, and again as a CAMT.053 batch entry splits into one
row per transaction; the XML formats refuse a DTD; OFX 1 is read by a
linear tokenizer. A file refused whole throws `StatementError`; a row that does not read is a row
error with its line, and a statement with one never verifies. A buffered app export has the same
limits, and a cell over 10,000 characters is a row error. The four two-row transfer readers,
`readZenmoneyBatches` and `readFireflyIiiBatches` have no total file size or row cap in batch mode.
A CSV fault, more than 1,000 columns or a cell over 10,000 characters aborts the stream.

In an Actual Budget export an overlong name, note, amount or date is a row error and an overlong
currency setting is ignored. An overlong ID or sort order, or over 32 Mi characters of text in all,
refuses the file. A YNAB or Actual Budget zip is read by a small
reader of its own (stored and deflate entries only, at most 1,000 of them, no encryption or zip64):
the zip is checked against `maxBytes`, and the entry's declared size against its own limit before
it is inflated (`maxBytes` for YNAB's register, `maxDatabaseBytes` for Actual's database). The
entry is inflated 1 KiB of input at a time, its output counted, and stopped the moment it passes
the declared size, so a zip bomb or a header that lies is stopped about 1 MiB past that size at
worst. An Actual Budget zip may be 32 MiB and its database 128 MiB. The database is opened only
after its SQLite header is checked and its schema is measured in the file's bytes: over 1,000
tables, indexes, views and triggers, or over 1 MiB of schema SQL, refuses it, since SQLite parses
the whole schema before any query runs. It is read only by fixed
queries, after every table read is checked to be a plain table without generated columns. Each
read stops one row past `maxRows`, and that extra row refuses the file.

A PDF is checked against `maxBytes` before pdf.js opens it. A preflight refuses files whose
non-image streams with a direct `FlateDecode` filter expand past 4 MiB in total. It counts a
reused stream once and does not resolve indirect filters or decode other encodings. This limits
memory use before pdf.js yields text, but cannot bound it for every PDF. The reader checks
`maxPages` (50) before reading any page, then `maxCharacters` (1,000,000) and `maxLines` as
text streams in. The whole read is capped at `timeoutMs` (10 seconds), so a small file whose page
inflates into hundreds of megabytes of drawing commands is refused as `"too-large"` too;
`timeoutMs` outside 1 to 2^31 - 1 rejects with a `RangeError`. The read stops at the deadline, CPU
work included, only in a module worker on the `pdf-worker` entry, which is then terminated; each
read pays about 0.3 seconds to start it. `extractPdfLines` starts that worker by itself when it
runs from source (`deno run`, `deno test`), and reads in the calling thread when that worker cannot
load (a `deno compile` binary run where its source files are gone). In a bundle (`deno bundle`,
Vite, esbuild) it cannot find the entry, so the app bundles the entry as a second file and passes
its URL; a `worker` that cannot load refuses every file as `"malformed"`, so a missing file shows:

```ts ignore
// deno bundle --platform deno -o dist/pdf-worker.js jsr:@spy4x/bank-statements/pdf-worker
const lines = await extractPdfLines(upload, { worker: new URL("./pdf-worker.js", import.meta.url) })
```

In Deno, grant read access to that file with `--allow-read=dist/pdf-worker.js`. Without access,
the named worker cannot load and even a valid statement is refused as `"malformed"`.

Without a worker, and on Node, which has no `Worker`, the read runs in the calling thread: a
page crafted to be slow holds the thread and the CPU until pdf.js finishes it, and only then is
the file refused as `"too-large"`. pdf.js loads with
`isEvalSupported: false` and no fonts, and renders nothing. A scan without a text layer is refused
as `"no-text-layer"` and a password-protected file as `"encrypted"`. A profile's line pattern is a
list of typed tokens (`date`, `amount`, `text`, a literal), never a regular expression, because a
profile can come from an AI reply.

`inferProfile` sends a model only a masked sample: at most 20 lines, every digit turned into `9`
and every letter into `x` or `X`, with spacing and separators kept. Invisible characters that can
spell text (format and tag characters, lone surrogates, private-use and unassigned code points,
line and paragraph separators) become `x` too. In the row taken for the header, only words from a
fixed vocabulary of column names ("Datum", "Betrag", "Saldo", "Дата") keep their letters, and only
when no piece of the row reads as a date or an amount; a wrong guess of the header row therefore
shows no name. The date pattern and number format are read here from the real values; a reply
that is not a valid profile is refused as `"invalid-reply"`, and a proposal is accepted only when
it reads every row and the file's balances add up; a file without balances is refused as
`"unverifiable"`. When every day of the file is 12 or lower and another date order also verifies,
the statement's `datePatterns` lists both, as for a guessed profile and a QIF; the app asks the
person.

`readPurchase` sends a model the page text as given, trimmed and clipped to at most 20,000
characters (`maxChars`) without splitting an emoji, inside `<page>` tags that a `</page>` in the
text cannot close. Nothing is masked, so a caller sends only the text the person chose to share.
The instructions are a separate message that never holds page text and tell the model to ignore
instructions in the page.
The reply is checked here: an ISO 4217 currency, a total above zero, no negative item, and no
amount with more fraction digits than the currency allows.

The test fixtures in `fixtures/` are all synthetic.
