# 36. Exact token counts: the model's own tokenizer, or the provider's count API

- Status: Superseded by ADR-0037
- Date: 2026-11-28

## Context

The context engine plans every request against a token estimate, scaled by a ratio it learns from the usage the
provider reports (ADR 0032). Its silent-truncation detector compares each request's reported usage with what the
request added, judged on that estimate. The estimate's honest error per request is a few percent, and more per kind of
content, so a truncation that loses less than that reads as honest growth (ADR 0033, ADR 0035). E2's
`data.o200k.1m.silent-messages` fails its lag bar by one request for that reason on the upstream v1.5.1 and v1.4.0
corpora (ADR 0035).

Many models have a public tokenizer file, and two families without one, Claude and Gemini, have a free counting
endpoint on their own API. With exact counts, the budget follows the real count, and growth can be judged on raw token
deltas, with a tolerance of the template's tokens a message, plus 16, plus 10% of the append, instead of a share of
the estimate.

## Decision

**The engine counts a model exactly where it can, by one of two paths, and keeps the estimate everywhere else.**

### The model's own tokenizer

- **The table:** one entry per distinct tokenizer file, by SHA-256, each pinned to a repository revision, a size and a
  hash (`engine/tokenizers/table.ts`). o200k and cl100k ship with js-tiktoken; 33 files download from Hugging Face. A
  classifier places each of pi-ai's chat models on an entry, on an assumed name, or on the estimate (`classify.ts`).
  `docs/tokenizers.md` lists them with their licenses.
- **Downloads** (`download.ts`), under the `tokenizer` setting: `auto` (the default) downloads a file the first time a
  model needs it, `local` uses only files already in the cache, and `estimate` uses none. Pi's `--offline` makes `auto`
  act as `local`. Every hop is HTTPS, at most 5 redirects, through Pi's HTTP settings. A file is used only when its size
  and SHA-256 match, and the tokenizer is built from exactly the bytes hashed. Files live in
  `<agent dir>/cache/penpi/tokenizers/`, named by their hash, and nothing is evicted.
- **The worker** (`tokenizer-worker.mjs`, `counter.ts`): the tokenizer runs in a worker thread whose heap is capped at 768 MB, one
  family at a time, with no network, file system or crypto; the entry-graph check enforces its imports. Request counts
  jump the background count; chunks are sized by the family's measured rate to about 50 ms; a test holds the main
  thread's longest block under 100 ms. A crash or a watchdog miss restarts the worker once; a second failure puts the session on
  the estimate, with a notice.
- **The context handler** awaits the request's uncounted parts for 200 ms, or as long as the family's rate predicts,
  and not at all when that is over a second: the request then goes out on the estimate and the counts land later. Counts are
  keyed by the session's own message objects, and request-side copies by content.
- **The budget** is the exact count times a ratio keyed by the tokenizer, whose prior is 1; the fallback ratio keeps
  learning on every sample, so it is warm after a resume, a model switch or a load. Text holding special-token strings
  is counted both ways, and the budget takes the larger.

### The provider's count API

- **Where:** Claude on Anthropic's own API and Gemini on Google's Gemini API, each with an API key, under `countApi`
  `auto` (the default). A login, OpenRouter, a cloud platform (Bedrock, Vertex, Foundry), a proxy at another address,
  plain HTTP, Pi's `--offline`, or `countApi` `off` gets no count. A count never follows a redirect: fetch would carry the key to the new
  origin.
- **What it sends:** the payload at the engine's `before_provider_request` handler, to the same provider. Claude's
  `count_tokens` gets the body without its output fields, `metadata` or a `thread` field, with the request's betas as
  `anthropic-beta`. Gemini's `countTokens` gets the contents, system instruction and tools. The cache warmer's request
  is never counted, and a payload is counted only when it ends as the engine planned.
- **When:** beside the request, never before it, given 2 seconds and never retried. A count still out when its sample
  is judged makes that sample a fallback sample. A 429 pauses counting for its `Retry-After`, or 60 s; three other
  failures in a row turn counting off for the session, with a notice naming the reason. Above 1 MB of body only the
  requests near the largest reported usage, and the one before each, are counted.

### Detection on exact counts

- **The exactness gate** sets after 3 judged samples in a row whose raw deltas match the exact delta of what they
  appended, within the tolerance, and whose totals are consistent: on a tokenizer, reported at least the request's
  exact text count less the special-token band; on a count API, billed within 4 tokens of the count on both sides. So
  a provider that already drops messages, or a count with a constant excess, never sets it. Assumed names never set
  it. It drops only on a provider switch or a model or tokenizer change.
- **Once it is set:**
  - **exact growth:** a shortfall of the delta beyond the tolerance (template tokens a message, plus a constant) and a
    10% drift share, and at least 64 tokens, is evidence; a surplus is a fallback sample, logged;
  - **the absolute bound:** a sample under its own exact text count (system prompt, user and tool-result text,
    trimmed), less the band, the tolerance and 10%, is evidence whatever its delta;
  - **the exact repeat, reversed:** a repeat of exactly the largest usage is evidence only when the request's exact
    size is above that maximum by more than the tolerance; an identical resend's exact size is the maximum's.
- **Fallback samples** are judged on the estimate's rules (ADR 0033, ADR 0035): before the gate sets, on an assumed
  name, on a sample with any part uncounted, after a late or failed count, on Claude when another model served the
  request or the request named fallbacks and the response named none, on Gemini when the request holds an image, and on
  an append across a user message after reasoning, for a model whose template's reasoning rule isn't pinned.
- **Appends that skip exact growth only,** and the gate's match, keeping the absolute bound and the reversed repeat,
  which count no tool calls:
  - **on a tokenizer, an append whose tool calls are more than 10% of its own exact size** (`EXACT_CALL_SHARE`), counted
    as the engine sends them, JSON. A server renders a call through its template, and GLM's writes string values raw,
    so a file write's escapes count 4% to 12% more than the server sees, which growth would read as a shortfall. A
    count API counts its own rendering, so the rule is the tokenizer's only;
  - **an append that holds a system message:** a change to the tool list or the system prompt. Pi's `setActiveTools`
    appends it without breaking the append chain, but the provider applies it to the request's tools and prompt, so a
    tool removed mid-session reads as a shortfall of its declaration's size, and two such changes in a span (plan mode
    on and off twice) would detect.
- **Templates that drop earlier reasoning** are pinned per model from the model's own chat template, tested against the
  template rendered (`reasoning-rules.test.ts`). Exact growth judges such a boundary on the change in what the template
  renders. The estimate's rules can't see it, so from the same pinned rule, on every path, they leave a boundary
  append's growth unjudged: a `drop` template's user message (a steer included, and on openai-completions a tool result
  with an image), an after-final template's final answer. The band and the calls' share are judged against the append's
  own size, so a boundary's negative delta keeps it with exact growth.
- **Cached input** is summed per provider mapping, so the total is the request's whole size.

**Gemini's two measured exceptions.** Gemini 4 counts a tool call that carries its `thoughtSignature` 8 tokens below
billed, and an image about 29 above. The first gets a directional allowance: 16 a call appended on the surplus side of
a delta only, and 8 a call in the history on the upper side of totals, so it never widens the room a truncation could
hide in. The image's excess is measured on one small image, and whether it is the same in every count of that image is
not yet shown; if it varies, growth would read the variation as shortfalls. So any Gemini request that holds an image
is a fallback sample.

## Results

- **E2's exact mode,** the engine counting with o200k, detects `data.o200k.1m.silent-messages` at lag 3 on the v1.5.1
  and v1.4.0 corpora, the bar, with no false detection (ADR 0035, Consequences). The fallback path keeps lag 4 there,
  a known limit until 0.10.0.
- **E2's count API profiles,** simulated: Claude's small variable excess sets the gate in all 16 runs and its
  constant excess in none; Gemini's Flash and Gemini 4 profiles pass all 16 runs each, with no false detection.
- **Appends the provider renders its own way:** E2's exact mode on GLM detected silent truncation on an honest
  provider in `coding.glm.32k.silent-messages`, from two file writes whose JSON escapes the engine counted and GLM's
  template doesn't render, and the near-mismatch DeepSeek run did the same. With such appends skipping exact growth,
  neither does, and a truncating provider is still detected. A tool removed mid-session (`setActiveTools`) read as a
  shortfall of its declaration, 419 tokens in the session test; an append with a system message now skips growth too.
- **Templates that drop earlier reasoning:** E2's exact mode under its drop template detected silent truncation on an
  honest provider in every reasoning run, from the estimate's rules judging the boundary samples (before the gate
  sets, and where the band sent them there). The same holds on the estimate path, and in 0.8.0. With the boundary left
  to exact growth, or unjudged, neither does; a reasoning model with no pinned rule keeps the limit (KNOWN_LIMITATIONS).
- **The honest test on exact counts** and the session tests (`v090-exact-*.test.ts`, `v090-count-api*.test.ts`) pin
  the rules above; BEHAVIOURS lists them under E9.

## Consequences

- **Memory:** each Pi process runs its own worker, 115 to 500 MB more by family (the CHANGELOG has the table);
  `tokenizer` `estimate` uses none.
- **Disk:** about 415 MB for every family's file, with no eviction.
- **Downloads:** a plain file request to Hugging Face, with no part of the session; `local`, `--offline` and
  `estimate` make none.
- **Count uploads on Claude:** with message threads, the request sends only the new messages, but the count sends the
  whole conversation, about 4 MB a counted request at 1 million tokens. The counted requests are limited above 1 MB.
  `countApi` `off` sends nothing extra.
- **Known limits:**
  - an extension loaded after PENpi that changes the payload makes the count wrong: a constant change keeps the gate
    unset, a varying one that removes content can read as a shortfall;
  - on Gemini 4, a truncation under 8 tokens per signed tool call in the history hides in the totals' allowance, and a
    session holding an image is on the fallback rules until a cut drops it;
  - the estimate's late case stays for every model on the estimate (ADR 0035): Claude and Gemini through OpenRouter or
    a cloud platform, Grok, and any model offline with no file.
- **For 0.10.0:** a measure of Gemini's image excess on large images and across counts; more models counted exactly;
  xAI's `tokenize-text`, which counts text only and so gives growth but no total.
