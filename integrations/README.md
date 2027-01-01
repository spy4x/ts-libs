# @spy4x/integrations

Outbound integration clients and inbound webhook verification. No vendor SDKs: every client is a
thin `fetch` wrapper with an injectable transport.

## Install

```bash
deno add jsr:@spy4x/integrations
```

Runs on: server.

## Modules

Each module's usage is in its module doc, shown by `deno doc` and on JSR.

- [`@spy4x/integrations`](mod.ts): Outbound integration clients and inbound webhook verification.
  It leaves out the Web Push modules (`push`, `push-file-store`, `push-reminders`), which load
  `@negrel/webpush` and a file store, `telegram` and `slack`: import those by their own path.
- [`@spy4x/integrations/webhooks`](webhooks.ts): Inbound webhook verification.
- [`@spy4x/integrations/ntfy`](ntfy.ts): Ntfy push client — failure-only, retrying, header-safe.
- [`@spy4x/integrations/healthchecks`](healthchecks.ts): Healthchecks.io dead-man's-switch client.
- [`@spy4x/integrations/cloudflare`](cloudflare.ts): Cloudflare cache purge by URL.
- [`@spy4x/integrations/indexnow`](indexnow.ts): IndexNow.
- [`@spy4x/integrations/devto`](devto.ts): Dev.to (Forem API v1).
- [`@spy4x/integrations/hashnode`](hashnode.ts): Hashnode (GraphQL API).
- [`@spy4x/integrations/linkedin`](linkedin.ts): LinkedIn sign-in and shares on a member's profile.
- [`@spy4x/integrations/youtube`](youtube.ts): YouTube sign-in, token refresh, signed-in
  channel, resumable video upload, caption upload, custom thumbnail upload, videos by id, and
  video analytics.
- [`@spy4x/integrations/mastodon`](mastodon.ts): Mastodon: post a status and read back how it did.
- [`@spy4x/integrations/bluesky`](bluesky.ts): Bluesky (AT Protocol): sign in with an app
  password, post a link with its card or a video, find that post again, and read back how it did.
- [`@spy4x/integrations/share-results`](share-results.ts): The numbers a channel reports for one shared copy of a post, in one shape for every channel.
- [`@spy4x/integrations/reddit`](reddit.ts): Reddit: read how a submitted post did, and find the posts that link to an address.
- [`@spy4x/integrations/hackernews`](hackernews.ts): Hacker News: read how a story did, and find the stories that link to an address.
- [`@spy4x/integrations/umami`](umami.ts): A small client for a self-hosted Umami (v3): short links, a website's numbers, and its goals and funnels kept as code.
- [`@spy4x/integrations/push`](push.ts): Web Push sender.
- [`@spy4x/integrations/push-file-store`](push-file-store.ts): A push subscription store for an app with no database.
- [`@spy4x/integrations/push-reminders`](push-reminders.ts): The glue between a reminder runner and a Web Push sender.
- [`@spy4x/integrations/telegram`](telegram.ts): Telegram bots.
- [`@spy4x/integrations/slack`](slack.ts): Slack apps: install with OAuth v2, post as the bot,
  verify Slack's signed requests, and read button presses and uninstall events.
- [`@spy4x/integrations/llm`](llm.ts): A JSON chat client for any OpenAI-compatible model API.
- [`@spy4x/integrations/transcribe`](transcribe.ts): A speech-to-text client for
  any OpenAI-compatible provider.
- [`@spy4x/integrations/cited-answer`](cited-answer.ts): Answer a question from the records an app
  passes, through a language model, and return the ids of the records it rests on.
- [`@spy4x/integrations/exchange-rates`](exchange-rates.ts): Daily exchange rates from Frankfurter, exchangerate-api.com and CoinGecko behind one interface, `ExchangeRateSource`, and `withFallback`, which asks the next source only for the quotes the sources before it lacked.
  On the free plan, use `createExchangeRateApiRates({ apiKey }).latest("USD", ["EUR"])`.
  Each rate carries the UTC date of the provider's last update, which may be earlier than today.
  `daily` requires history access and never substitutes current rates.
- [`@spy4x/integrations/security-prices`](security-prices.ts): End-of-day prices of stocks, funds
  and other listed securities from Twelve Data.
- [`@spy4x/integrations/victorialogs`](victorialogs.ts): VictoriaLogs: read the log lines a LogsQL
  query matches, and count them grouped by a field.
- [`@spy4x/integrations/victoriametrics`](victoriametrics.ts): VictoriaMetrics and vmalert: run an
  instant PromQL query, and list the alerts that fire.
- [`@spy4x/integrations/glitchtip`](glitchtip.ts): GlitchTip: list one project's unresolved errors,
  most frequent first.
- [`@spy4x/integrations/gatus`](gatus.ts): Gatus: read every endpoint's status and its recent
  checks.
- [`@spy4x/integrations/woodpecker`](woodpecker.ts): Woodpecker CI: list a repository's recent
  pipelines.
