# Changelog

All notable changes to **PENpi**. Format: [Keep a Changelog](https://keepachangelog.com/).
PENpi versioning starts at `0.1.0`. (Pi core has its own changelog at
`packages/coding-agent/CHANGELOG.md`.)

Benchmark figures come from [PENpi-bench](https://github.com/penfieldlabs/PENpi-bench), PENpi's
open-source benchmark (with `0.10.0` study tarballs published alongside the repository). Historical
entries below marked *unpublished* reflect earlier release gates whose archival tarballs are not
hosted publicly.

## [0.11.3] — 2026-12-31

### Security
- **`ws` `8.23.1` → `8.23.4` (`GHSA-w7p6-25gg-jppr`, `GHSA-rx28-c24h-x234`, `#65`):** bumped and pinned `ws` to `8.23.4` across root `overrides`, `packages/chord/package.json`, `package-lock.json`, and `packages/coding-agent/install-lock/package-lock.json`.
- **`minimatch` `11.0.10` → `11.0.28` (`GHSA-p9q2-3w37-w9wr`, `#63`):** bumped and pinned `minimatch` to `11.0.28` (with required runtime deps) across root `overrides`, `packages/coding-agent/package.json`, `package-lock.json`, and `packages/coding-agent/install-lock/package-lock.json`.
- **`hono` `4.13.18` → `4.13.28` and override drift enforcement (`#59`, `#61`):** bumped and synced `hono` to `4.13.28` in root `overrides` and `package-lock.json`, and extended `scripts/check-lockfile-versions.mjs` to enforce exact `overrides` against resolved lockfile versions.

### Fixed
- **Compaction-enabled refusal exit status and deferred MCP auth initialization (`#66`):** propagated structured shutdown `{ exitCode: 1, error }` and refusal input errors through print, RPC, and interactive modes (updating the P5 refusal diagnostic to mention both `~/.pi/agent/settings.json` and trusted project `.pi/settings.json` overrides, and safely defaulting unset `shutdownExitCode` to `0` in `InteractiveMode.shutdown()`). Deferred authenticated `pi-mcp-adapter` initialization and `PENFIELD_JWT` publication until `session_start` establishes effective compaction settings (including trusted project overrides) across `lazy`, `eager`, and `keep-alive` lifecycles while preserving load-time built-in MCP suppression (ADR 0026).
- **Event-driven current-run answer tracking in print mode (`#66`):** replaced `messages.length`-based freshness checks and index slicing in `packages/coding-agent/src/modes/print-mode.ts` with `CurrentRunAnswerTracker`, preventing stale assistant output on handled inputs, `navigateTree`, `switchSession`, and `newSession` while surviving compaction/history shrinks and preserving prior continuation segments across omitted transient retryable errors.

### Changed
- **Documentation (`#60`, `#62`):** updated the `README.md` benchmark summary to [PENpi-bench `v0.2.0`](https://github.com/penfieldlabs/PENpi-bench/releases/tag/v0.2.0), and cleaned up stale fork defaults, test-command guidance, and review-archive rationale across `README.md`, `CHANGELOG.md`, `docs/TEST_PROTOCOL.md`, and `scripts/make-review-archive.sh`.

## [0.11.2] — 2026-12-22

### Changed
- **Penfield memory supersession guidance (`.pi/extensions/penpi/index.ts`):** updated the injected `PENPI_PROTOCOL` guidance to instruct agents that when an established decision, policy, or preference changes, they should update the existing Penfield memory in place with `update_memory` (by ID) or store the replacement and connect it with `relationship_type: "supersedes"` (preserving scope and marking rejected proposals clearly) so future recall surfaces the active rule rather than conflicting records.

## [0.11.1] — 2026-12-19

### Added
- **Official Tier 1+3 entrypoint (`.pi/extensions/penpi/t1t3-only.ts`):** installs PENpi's context engine alongside a Penfield-neutral `search_transcript` tool (extracted into shared `transcript-tool.ts`) with zero Penfield client, MCP adapter, or orientation hooks.
- **Loopback-only MCP endpoint override (`PENPI_PENFIELD_MCP_LOOPBACK_URL`):** fail-closed env override accepting only explicit `http://127.0.0.1:<port>[/...]` or `http://[::1]:<port>[/...]` URLs (no DNS names, no `0.0.0.0`, no credentials, no query/fragment) for isolated loopback UDS test bridges; routes both `PenfieldClient` and the embedded MCP adapter while keeping OAuth discovery origins strictly HTTPS-only.
- **Unit coverage for `getGoogleAiUltraClient()`:** added `packages/coding-agent/test/penpi-client-identity.test.ts` covering unset, partial, whitespace-only, and trimmed opt-in env vars.

### Fixed
- **Suppressed noisy unauthenticated 401 MCP probe on startup:** when launching without stored Penfield credentials or with an expired non-refreshable login (and, in `eager`/`keep-alive` lifecycle modes, with an invalid/revoked login), PENpi omits `penfield` from the embedded MCP adapter's startup config so `pi-mcp-adapter` no longer emits a 401 `Failed to connect to penfield` error banner alongside PENpi's clean unauthenticated warning; `/penpi login` reloads the extension and activates all Penfield MCP tools in the same session.
- **Preserved `--penpi-raw` across transient startup failures:** guarded `agent_end` with `shouldInject()` so a transient startup connect error in raw diagnostic mode can never later heal and queue `<penpi-memory>` at the next cut.

## [0.11.0] — 2026-12-19

### Changed
- **PENpi is on upstream Pi v1.10.0** (from v1.6.0; ordinary merge of `23b38e60d`). Brings in Pi's `v1.7.0`–`v1.10.0` releases — including `--agent-dir`, `google-ai-ultra` (`google-interactions`), `UsageEntry` / `pi.appendUsage()`, Bedrock `supportsReasoningReplay: false`, and updated model catalogs (`packages/ai/src/providers/data/`). See `packages/coding-agent/CHANGELOG.md` for upstream Pi release details.
- **Fork patch subtractions:** removed PENpi's `enableInstallTelemetry` overrides (`settings-defaults.ts`, `settings.md`, `settings.schema.json`, `sdk-client-identity.test.ts`) after upstream removed install telemetry in Pi `v1.7.0`, and dropped the temporary `packages/mcp/package.json` `cross-spawn` patch after upstream absorbed `cross-spawn` `7.1.2`.
- **Google AI Ultra OAuth fork policy:** removed upstream Pi's hardcoded Google-approved `PI_GOOGLE_AI_ULTRA_CLIENT` OAuth client from `packages/coding-agent/src/core/client-identity.ts` per upstream's fork policy. Google AI Ultra plan login is opt-in via `PENPI_GOOGLE_AI_ULTRA_CLIENT_ID` and `PENPI_GOOGLE_AI_ULTRA_CLIENT_SECRET`; standard Gemini (`google`) and Vertex AI (`google-vertex`) providers are unaffected.
- **E2 known-failures window:** extended the two existing `C6` detection-lag entries (`coding.o200k.32k.silent-messages` and `data.o200k.1m.silent-messages`) in `known-failures.json` and `docs/KNOWN_LIMITATIONS.md` from `0.11.0` to `0.12.0` while `0.11.0` stays focused on the upstream Pi sync.

### Added
- **Context engine compatibility for Pi v1.10.0 providers & entries:**
  - Modeled the new `google-interactions` wire API (`google-ai-ultra`) in `.pi/extensions/penpi/engine/serializer.ts` and added `generation_config.max_output_tokens` output clamping in `.pi/extensions/penpi/engine/limits.ts`, backed by real-converter payload-contract tests.
  - Propagated `model.compat.supportsReasoningReplay` into `serializer.ts` so Bedrock models with `supportsReasoningReplay: false` drop replayed thinking blocks from budget and detector accounting, matching Pi's Bedrock Converse converter.
  - Verified and regression-tested that session `UsageEntry` (`type: "usage"`) records are ignored cleanly by the context planner, `context_search`, `context_recall`, and `search_transcript`.

### Fixed
- **Security dependency pins:** updated and pinned `minimatch` (`11.0.10`), `semver` (`7.8.6`), `vite` (`8.4.4`), and `ws` (`8.23.1`) (alongside `cross-spawn` `7.1.2`) across the root lockfile and `packages/coding-agent/install-lock/package-lock.json` so both `npm audit` and `node scripts/npm-audit.mjs` report 0 vulnerabilities.
- **Offline test isolation:** updated `serializer.test.ts` for Bedrock's rejection of custom `fetch` options and switched `v090-cached-input.test.ts`'s Gemini mapping test to an explicit offline `fetch` stub instead of module-mocking `@google/genai`.

## [0.10.1] — 2026-12-19

### Fixed
- **Penfield auth & cross-account isolation:** unified session cleanup (`clearPenfieldSession`) across `refreshSharedToken`, `agent_end`, `/penpi logout`, and unauthenticated `session_start` so switching accounts or logging out in another session always deletes `PENFIELD_JWT`, clears in-memory `<penpi-memory>`, queues an empty section at the next cut, and disconnects the client. Guarded in-flight token refreshes with a generation check, prevented same-session `/penpi logout` → `/penpi login` reloads from reusing the prior account's recorded `<penpi-memory>` while preserving memory on transient offline `resume`, serialized `pollForToken` persistence with the refresh lock, checked cross-account state before non-login token store writes, treated `sub`/`clientId` disappearance as an account switch, and skipped reading symlink targets during `logoutStoredLogin`.
- **Provider output & thinking-budget clamping:** added `config.maxOutputTokens` and `config.thinkingConfig.thinkingBudget` clamping for Google Gemini and Vertex AI, clamped Bedrock Converse `additionalModelRequestFields.thinking.budget_tokens` against `inferenceConfig.maxTokens` (dropping `thinking` below `2048`), reserved `1,024` tokens of visible output headroom for Anthropic extended thinking (dropping `thinking` below `2048`), clamped OpenAI-compatible thinking-budget fields (`thinking_token_budget`, `thinking_budget`, `thinking_budget_tokens` top-level and inside `chat_template_kwargs`/`chat_template_args`), and excluded thinking-budget parameter errors from `GENERIC_OUTPUT_LIMIT` so 400 validation errors do not halve `state.output.ceiling`. Added structural payload-contract tests running `before_provider_request` directly on payloads from Pi's five wire converters.
- **Context engine state, capping, silent-truncation & recovery:** guarded `applyCap`/`decideCap` against duplicating text or emitting inverted recall offsets on short dense messages, invalidated cached `st.index` entries when `limits.window` shrinks so previously uncapped `>25%` units are re-evaluated on overflow retries, broke `appendOnly` on mid-session `system` messages carrying `toolsRemoved` or modified/deleted `sections` (and removed positive token addition for `toolsRemoved`), shared branch-state synchronization across `session_start` and `session_tree` so `/tree` navigation resets prior-branch sections and detector state, reset `st.overflowRetries` on `agent_settled`, hardened `recap` startable alignment and `rebuildIndex` bounds, skipped hidden messages in `buildSlots`, guarded `learnFromOverflow` against zero estimates and `ratioCeiling` saturation, rejected zero `pinUserMessages.capFraction`/`capMaxTokens`, and classified unsigned Anthropic/Bedrock thinking blocks as text.
- **Scripts & config-writer hardening:** converted `scripts/run-heavy-local.sh` word lists (`iso`, `wrap`, `sets`, `engine_files`) to quoted Bash 3.2-safe indexed arrays, checked `lstatSync` before reading settings files in `scripts/penpi-settings.mjs` to reject dangling symlinks alongside randomized temp-file cleanup in both `penpi-settings.mjs` and `mcp-config.ts`, generated `ARCHIVE_MANIFEST.json` via `JSON.stringify` and staged archive creation before replacing the output in `scripts/make-review-archive.sh`, and cleaned up temp files on error in `scripts/penpi-global.sh`.

## [0.10.0] — 2026-12-02

### Changed
- **Unified single-BPE token accounting & detector simplification (ADR 0037):** replaced both the legacy character-class `DENSITY` / 7-arm `textTokensFloor` / `zlib.deflateRawSync` heuristic stack and `0.9.0`'s HuggingFace tokenizer downloader, 768 MB worker thread, Jinja reasoning-rule table, and shadow HTTP `countapi` stack with a single lazy-loaded, piece- and `WeakMap`-cached heap-accelerated `o200k_base` BPE counter (`js-tiktoken/lite`, pinned) reconciled via learned per-model EMA ratio (`ratioFloor: 0.5`). Removes `@huggingface/tokenizers` from the extension, eliminates runtime HuggingFace downloads and background worker memory overhead, and retires `penpi.tokenizer` / `penpi.countApi` with version-accurate startup warnings (~49k net LOC deleted).
- **`cacheWarming` defaults to `"off"`** (and `enableInstallTelemetry` defaults to `false`). Idle sessions no longer send unprompted background cache-refresh requests. Users who rely on long pauses between turns and want Pi's idle cache keepalives to avoid cache-TTL misses can opt back in with `"cacheWarming": "idle"` in global `~/.pi/agent/settings.json`.
- **Fail-closed offline tests & faster local gate:** direct `npx vitest run` invocations strip ambient provider API keys and refuse `~/.pi/agent/auth.json` reads/refreshes unless `PI_LIVE_E2E=1` is set; `test.sh` disables npm update checks and blackholes outbound HTTP(S) proxy traffic to a dead local port. Consolidated fragmented version-prefixed test files, shared tokenizer caches across honest-provider tests, and sped up `npm run test:penpi`.

### Added
- **`penpi.silentDetection` setting (`"auto" | "off"`):** allows disabling silent-truncation detection for sessions on custom proxies that misreport usage, while keeping ratio calibration active.
- **`AGENTS.md`:** commits PENpi's repository engineering standards and invariants alongside `AGENTS.pi.md`.

### Fixed
- **Complete wire-converter modeling (`serializer.ts`):** explicitly models `openai-responses`, `openai-codex-responses`, `azure-openai-responses`, `google-generative-ai`, `google-vertex`, and `mistral-conversations`, and hoists `stopReason === "error" | "aborted"` and cross-model thinking stripping across all APIs.
- **Complete `bashExecution` (`!command`) contract:** `!command` outputs and oversized commands are unit-capped with exact `formatBashExecution` recall offsets, searchable via `context_search`, and recallable verbatim via `context_recall`, while excluded `!!command` turns cost 0 tokens and stay hidden across `context_search`, `context_recall`, and `search_transcript`. `context_recall` also refuses recalling `context_search`/`context_recall` result entries and guards invalid `limit`/`offset` arguments.
- **Planner, image eviction & Anthropic thinking clamp:** forced cuts (`recap` / header reformat) preserve the window when below `lowWater`, `evictImages` forwards `opts.defaultImageTokens`, and Anthropic extended-thinking clamping drops `thinking` when clamped `max_tokens <= 1024` instead of emitting invalid `budget_tokens >= max_tokens`.
- **Penfield refresh & session hygiene:** throttles redundant `agent_end` `awaken`/`reflect` RPCs on zero-delta turns (refreshing on Penfield writes, failure recovery, or cooldown), fails closed on cross-account switches in the token store and clears in-memory `<penpi-memory>` on `/penpi logout`, scrubs `PENPI_PENFIELD_API_KEY_FILE` alongside `PENFIELD_JWT` and `PENPI_PENFIELD_API_KEY` from shell and stdio MCP environments, whitelists conversation entry types in `search_transcript` (removing the `JSON.stringify` fallback and rejecting blank queries), aligns mixed image+text recall offsets in `textOfContent`, preserves symlinked shell rc files and runtime `PI_CODING_AGENT_DIR` in `scripts/penpi-global.sh`, deduplicates multi-session loading via `pi.events`, removes module-global `defaultImageTokens` mutation, and bounds per-request in-memory telemetry arrays.
- **Security dependency pins:** bumped and pinned `cross-spawn` (`7.1.2`), `minimatch` (`11.0.9`), and `ws` (`8.23.1`) so both `npm audit --omit=dev` and full `npm audit` report 0 vulnerabilities.

### Verified
- **[PENpi-bench](https://github.com/penfieldlabs/PENpi-bench) `0.10.0` held-out matched-length head-to-head study (`penpi-0100-heldout-matched-20261202`):** `PASS: no sign of harm` on 28 of 30 kept pairs (PENpi `0.10.0` vs. stock Pi `v1.6.0`, fresh pre-registered 30-session seed `penpi-0100-public-heldout`, matched `35.0` vs. `35.0` filler steps, `deepseek/deepseek-v4.1-flash-1017`, Pearl Research `fp4`, declared `200k` window on a `1M`-native model, `engine-only.ts` with Penfield memory disabled):
  - **Fact recall:** exact **100.0% (280/280)** vs. **75.7% (212/280)** (**+24.3 pts**, session-level paired t `[+20.4, +28.2]`, bootstrap `[+20.7, +27.9]`; gated Newcombe `[+19.4, +29.6]`); normalized **100.0% (280/280)** vs. **80.4% (225/280)** (**+19.6 pts**); without `f09` **100.0% (252/252)** vs. **77.4% (195/252)** (**+22.6 pts** exact / **+19.8 pts** norm); observed file/tool facts `f07`–`f10` **100.0% (112/112)** vs. **40.2% (45/112)**.
  - **Tasks, compliance & zero summarization:** **100.0% (56/56)** task success and rule compliance (module & checker readings) in both arms; **0** compactions, **0** unmatched summary requests, **0** silent-truncation warnings across all 30 candidate units (`6.3` cuts/unit vs. `2.7` compactions/unit).
  - **Matched-length cost & wall time:** **+11.3%** billed session cost (`$0.1117` vs. `$0.1003`/unit; `+10.3%` Pi-computed; `+9.3%` per filler step) and **−13.3%** wall time (`446.6 s` vs. `515.4 s`). Full caveats and scrubbed raw tarballs live in [penfieldlabs/PENpi-bench](https://github.com/penfieldlabs/PENpi-bench).
- **E2 context-engine matrix:** `94/96` pass (2 expected in-band `C6` detection-lag cases documented in `docs/KNOWN_LIMITATIONS.md` and `known-failures.json`).

## [0.9.0] — 2026-11-29

### Changed
- **PENpi is on upstream Pi v1.6.0** (from v1.5.1). See Pi's own changelog
  (`packages/coding-agent/CHANGELOG.md`).
- The built-in model data now comes from the model catalog that upstream v1.6.0 pins
  (`nix/model-catalog.json`), so a build gets the same models as the release it is built on.
  For OpenRouter's GLM 5.3 Flash (`z-ai/glm-5.3-flash`) and DeepSeek V4.1 Flash 1017
  (`deepseek/deepseek-v4.1-flash-1017`), the catalog now gives a maximum output the context
  engine accepts as plausible (131,072 and 393,216 tokens; before, 943,717 and 943,718, which
  it set aside for its 16,384 default). At the 200k planning ceiling, the engine therefore
  keeps 40,000 tokens for output instead of 16,384, plans the input against 160,000 tokens
  instead of 183,616, and cuts earlier. `deepseek/deepseek-v4.1-flash` is unchanged.
- **`npm test` runs isolated:** an empty home, no keys and no request to a provider, so no test
  can carry a key. `npm run test:live` runs the live tests with your environment, and only with
  `PI_LIVE_E2E=1` set.

### Added

#### Exact token counts

The context engine now counts many models' tokens exactly, with the model's own tokenizer, instead of estimating them. The budget, the cut and the notice before a cut follow the real count. Once a session's exact counts prove consistent with what the provider reports, the silent-truncation check judges each request's growth in tokens, with a tolerance of the template's tokens a message, plus 16, plus 10% of what the request added (ADR 0036). Models without a public tokenizer keep the estimate. `docs/tokenizers.md` lists which models are on which path.

#### Memory

Each Pi process runs its own tokenizer, in a worker thread, one model family at a time. What it adds to the process, at its peak while loading and counting:

| family | added memory |
|---|---|
| Gemma 4 | about 500 MB |
| Inkling, Inkling 2 Small | about 400 MB |
| GLM 5 | about 380 MB |
| Qwen 3.5, 3.6 and 3.8 | about 330 MB |
| GLM 4.5 to 4.7 | about 330 MB |
| MiniMax M1, MiniMax M2 | about 300 to 310 MB |
| Mistral 3, Mistral Large 3, Mistral Small 3.1, Mistral Nemo | about 280 to 290 MB |
| Nemotron 3 Super, Nemotron 3 Nano, Nemotron 3.5 Super VL | about 285 MB |
| Qwen 3, Qwen 3 Coder, Qwen 3 VL, Qwen 2.5 | about 230 to 270 MB |
| Ling 3.1, Ling 2.6 | about 245 to 260 MB |
| MiMo V2.5, V2.5 Pro, V2.6 | about 240 to 260 MB |
| DeepSeek V3, R1, V3.1, V3.2, V4 and V4.1 Flash | about 225 to 230 MB |
| OpenAI's o200k models (GPT-4o and later) | about 185 MB |
| Kimi | about 170 MB |
| OpenAI's cl100k models (GPT-4, GPT-3.5) | about 125 MB |
| Mixtral | about 115 MB |

- **It is freed** when the session ends, and when you switch to a model on another family or on the estimate. Two families are never loaded at once.
- **The worker's heap is capped** at 768 MB, so a tokenizer that misbehaves can't take Pi down. If it fails twice, that session goes back to the estimate, with a notice.
- **Several Pi processes** each pay this once.
- **To use none of it,** set `tokenizer` to `"estimate"` in the `penpi` block of your settings.

#### Disk

- **Where:** tokenizer files are kept in `<agent dir>/cache/penpi/tokenizers/`, named by their SHA-256.
- **How much:** one family's file is 2 to 32 MB. Every family in the table together is about 415 MB.
- **Nothing is ever removed for you.** To free the space, delete the folder. Files are downloaded again when a model needs them, or not at all under `local` or `estimate`.
- **The OpenAI families** (o200k and cl100k) ship with PENpi and need no file.

#### Downloads

- **What:** the tokenizer file of the model you use, and nothing else. It is a plain file request: no part of your session, no prompt and no API key is sent.
- **From where:** Hugging Face, `https://huggingface.co/<repo>/resolve/<revision>/<file>`. Hugging Face may redirect to its own download servers, and every hop must be HTTPS. Pi's HTTP settings, its proxy included, apply.
- **At which revision:** each model family is pinned to one commit of its repository, and to the file's size and SHA-256. `docs/tokenizers.md` lists them all, with each file's license.
  - A file that doesn't match is never used: it is deleted and downloaded once more in that session, then the model stays on the estimate.
  - A file already in the folder is checked the same way each time it is loaded.
- **When:** the first time a model needs it, with a notice naming the file, its size, the repository and the revision. A license other than MIT or Apache-2.0 is named and linked.
- **To stay offline,** any of these:
  - **`tokenizer: "local"`:** uses only files already in the folder, and never makes a request.
  - **Pi's `--offline`:** under the default `auto`, the engine then acts as `local`.
  - **`tokenizer: "estimate"`:** no tokenizer at all.

  Offline with no file in place, the engine says so once, "counting <model> with the estimate (offline)", and carries on with the estimate.
- **To place a file by hand,** for a machine with no network: download it from the pinned revision and copy it into the folder, named by its SHA-256. Copy it, don't link it; a link is refused. It is checked like a download, and used with no network.

#### Count APIs: Claude and Gemini

Claude and Gemini have no public tokenizer. On their own API keys, the engine asks the provider's free counting endpoint instead.

- **Claude,** on an Anthropic API key:
  - **What is sent:** the request's own body (system prompt, messages and tools), without its output limit, with the same beta headers.
  - **Where:** Anthropic's `count_tokens` endpoint, with your key.
- **Gemini,** on a Gemini API key:
  - **What is sent:** the request's contents, system instruction and tools.
  - **Where:** Google's `countTokens` endpoint, with your key.
- **Who sees it:** the same provider that gets the request, and nothing it isn't already sent.
- **How often:** one count call per counted request, which is nearly every request.
- **Cost:** both endpoints are free. They have their own rate limits, which the engine respects: a "too many requests" answer pauses counting, for the time the answer asks or a minute.
- **Your request is never held up:** the count runs alongside it, is given 2 seconds, and is never retried. If counting fails three times in a row, it is turned off for the session, with a notice saying why.
- **Never to another address:** only over HTTPS, to Anthropic's or Google's own API, and a redirect is refused, so your key goes nowhere else.
- **Gemini and images:** while a request holds an image, Gemini's count of it isn't used, and that request is judged as on the estimate; a session is counted exactly again once a cut drops the image.
- **Not used** through OpenRouter, a login, a cloud platform (Bedrock, Vertex, Foundry) or offline (Pi's `--offline`). Those stay on the estimate, and so does Grok.
- **To turn it off,** set `countApi` to `"off"`.

#### Count uploads on Claude

With message threads, which are on by default on Anthropic's API, a Claude request sends only the new messages. The count can't use a thread: it needs the whole conversation each time.
- **The size:** about 4 MB per counted request in a session of 1 million tokens.
- **Which requests:** the engine counts only the requests it can check. Once the request body is over 1 MB, that is only the requests near the largest size the provider has reported, and the one before each.
- **On a slow or metered link,** set `countApi` to `"off"`: the engine then sends nothing extra.

#### When the estimate is used, and how you're told

A model on the estimate works as before. You get one notice per session and model only when there is something you can change or should know:
- offline;
- a download that failed;
- a file that didn't match its hash;
- a tokenizer that failed.

A model with no public tokenizer, or the estimate you chose, is not announced. `/penpi doctor` shows the counting path and why.

### Fixed
- **A reasoning model whose template drops earlier turns' reasoning is no longer read as truncating.**
  Many open models' chat templates render a turn's reasoning only after the last user message (Qwen 3,
  Qwen3-VL Thinking, Qwen 3.5 and 3.6, GLM-5 to 5.2 and 4.7, MiniMax M2, Nemotron 3 and 3.5, Gemma 4,
  Ling 2.6, DeepSeek V3.2),
  or after the last final answer (Kimi K2-Thinking, K2.5 and K2.6, gpt-oss). Pi sends that reasoning
  back, so at each new prompt, steer or final answer the server's count fell by what the template
  stopped rendering, and the growth check read it as silent truncation: on the estimate, and on the
  exact path wherever such a request went to the estimate's rules (before its counts proved
  consistent, or when special-token text in what it added sent it there). This has been so since the growth check began. From
  the model's pinned rule, the engine now leaves such a request's growth unjudged on the estimate's
  rules; exact growth judges it on the change in what the template renders. On openai-completions, a
  tool result with an image is a user message to these templates, and counts as such a boundary.
- **A server that fills its context is detected sooner when the engine's estimate runs low.**
  Such a server reports exactly its limit for every request at or above it. Reporting exactly the
  largest usage seen so far again counts as evidence of silent truncation when the engine expected
  that request at or above it. Now it also counts when the request was expected up to 5% below it,
  since the engine's estimate of one request can run a few percent low (5% is a working allowance,
  not a bound) (ADR 0035). The same request sent again still never counts: it reports the same
  count honestly, and requests are now told apart by their shape and their own estimates, so the
  allowance can't make a resend count. On the upstream v1.5.1
  corpus (`dd30101cf`), E2's data.o200k.32k.silent-front passes at lag 3 (lag 4 before, against
  the limit 3), and its known-failure entry is removed.
- **A review archive is byte-identical for the same commit.** `scripts/make-review-archive.sh`
  added its manifest with the time of the run, so two builds of one commit differed. Every entry
  now carries the commit's time, and an archive can be checked by building it again.

### Security
- **Dependency updates:**
  - `undici` 8.12.3 → **8.12.4**, as upstream Pi v1.6.0 has it, for six security fixes
    (among them a cache-poisoning one in redirect handling, GHSA-mqg3-3v4r-cm32). PENpi's
    extension pins the same version.
  - `undici` 7.30.1 → **7.30.2**, in the copy that `miniflare` uses, for the same six fixes on
    the 7.x line.
  - `@hono/node-server` 2.1.8 → **2.1.11**, which the MCP SDK uses, for two fixes in its
    WebSocket upgrade handling (GHSA-8wcc-wqxr-28qp, GHSA-qhm2-7mpr-ghjp).

### Known issues
- **A reasoning model with no pinned rule, whose server drops earlier turns' reasoning at a new user
  message, can read that as silent truncation** on the estimate's rules, as in 0.8.0.
  - **Who it affects:** Claude's older thinking models (Opus before 4.5, Sonnet before 4.6, Haiku
    through 4.5), whose API is documented to strip earlier thinking when a user message follows tool
    use; OpenAI's reasoning models on the Responses API are not verified. The engine's pinned families
    are not affected (see Fixed).
  - **What to do:** for Claude, use your own API key: the count API then judges most requests exactly.
    After a false detection, `/penpi reset-limits` clears the window the engine learned from it.
- **With exact counting, a small silent cut can delay the warning by one or two requests:** a cut inside
  exact growth's drift share reads as clean, so it can clear earlier evidence; and when a cut request sets
  the largest usage the server reports, a later, smaller cut request that reports exactly that maximum
  reads as no evidence. E2's exact path detects four 32k runs at lag 4 or 5 instead of 3; with a
  tokenizer near the provider's but not the same (Qwen 3's for Qwen 3.8), one 1M run detects at lag 5.
  Known limits until 0.10.0 (KNOWN_LIMITATIONS, "Small silent truncations").
- **With estimated counts, a server that drops the oldest messages of a long session is noticed
  one request late.**
  - **Who it affects:** models the context engine counts with an estimate. That is everything
    without a tokenizer file or a count service, among them Claude and Gemini through OpenRouter,
    Grok, and offline use with no file placed.
  - **What happens:** when such a server cuts a request without saying so, the engine's warning
    can come one request later than its bar. E2's `data.o200k.1m.silent-messages` warns after the
    fourth cut request instead of the third, on the upstream v1.5.1 and v1.4.0 corpora.
  - **Why:** the drop shows on one request only, as growth of a half to two thirds of what was added,
    inside an estimate's honest error.
  - **Exact counting meets the bar** on the same run: lag 3 on both corpora.
  - **A known limit of the fallback path only, by decision, until 0.10.0** (ADR 0035), where the
    estimate's work moves.
  - **What to do:** see [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md): let the engine
    count exactly, use a direct key for Claude or Gemini, or give a local server's real context
    size as a `limitOverrides` entry.

### Release gate
- **PASS.** DeepSeek V4.1 Flash, 0.9.0 against 0.8.0 in the same run, measured on the release's
  engine: 38 sessions (v2, v3-hard, v3-twostep-r2), 76 units, all valid, and no reruns were needed.
  No substantive miss in either arm, and no compaction or summaries. Retrieval facts 173 of 173
  against 175 of 175; user-stated facts 178 of 180 against 179 of 180, the misses a format and
  wrapped answers; the session's rules followed in 30 of 30 sessions in both arms
  (*unpublished*: the gate's runs are not public).
- **It does not measure PENpi against upstream Pi v1.6.0:** the gate has no stock arm.

## [0.8.0] — 2026-11-23

### Changed
- **PENpi is on upstream Pi v1.5.1** (from v1.5.0). See Pi's own changelog
  (`packages/coding-agent/CHANGELOG.md`). What PENpi users notice:
  - OAuth logins keep working when Pi is stopped during a token refresh, and two refreshes
    through a symlinked `auth.json` share one lock.
  - The read tool streams large files, and grep no longer reads every matched file into memory,
    so neither runs out of memory on large files.
  - Internal cursor markers no longer leak into terminal output.
  - The default model of each provider changed. For `anthropic` it is now Claude Opus 5.5
    (`claude-opus-5-5`, $4 and $20 per million input and output tokens) instead of Claude Opus
    4.8 ($5 and $25); upstream's changelog lists the others. Pi uses a provider's default when
    settings name no model or the saved model is not available. A model saved in settings stays.
  - The default output limit now leaves 15% of the estimated input unused, and near a full window
    asks for at most 32,768 output tokens. PENpi's context engine also lowers `max_tokens` to what
    its learned window leaves, and never raises it, so a request asks for the lower of the two.
  - Anthropic message threads are on, as upstream has them, for the `anthropic` provider on
    `api.anthropic.com`: a request sends only the new messages, and the server continues from its
    previous reply. The server still reports usage for the whole conversation, so the context
    engine's silent-truncation check works as before. A thread expires 5 minutes after its last
    request, and Anthropic deletes it no more than 1 hour after its last use. Threads are not
    eligible for zero data retention or HIPAA. For an organization with HIPAA readiness, Anthropic
    rejects the thread; Pi then sends the request in full and leaves threads off for the rest of
    the session. To turn them off, set `"compat": { "supportsMessageThreads": false }` for the
    `anthropic` provider in `models.json`, or for one model under its `modelOverrides`.
  - Prompt cache warming follows upstream v1.5.1's default, `"idle"`. For models with a
    prompt-cache lifetime, Pi also keeps the cache warm between runs, for up to 30 minutes. It
    sends a refresh only when it expects to save at least $0.05, counting a 15% chance that the
    user comes back before the cache expires. PENpi 0.7.0's default was `"streaming"`, which
    warms only while a run streams. Set `"cacheWarming": "off"` or `"streaming"` in settings to
    change it.
  - Upstream v1.5.1 added `apps/`, with p2, an experimental web and server app that upstream
    calls an unsupported prototype. PENpi leaves `apps/` out, and `npm ci` installs nothing for
    it. See "Upstream's apps" in the README.
- **A tool result found by `context_search` names the call that made it.** A hit on a tool result
  showed only `tool result bash` and a snippet of its output, so the results of two similar
  commands could look the same. It now also shows the command or path, after `from: `, clipped at
  100 characters. The change came from a PENpi-bench case (*unpublished*): a query for one script's output also
  found a sibling script's, and neither hit said which was which. That case is in-sample, so it
  shows the problem, not what the change gains.
- **`context_search` can show the matches past its first 10.** It shows at most 10 hits a reply,
  and `limit` could only lower that. A new `offset` skips that many matches, and the reply's
  "more not shown" line now names the offset of the next page. The change came from a PENpi-bench
  case (*unpublished*): the first search for the first of six similar runs hit the 10-hit cap on 7 of 8 facts. That
  case is in-sample, so it shows the problem, not what the change gains.

### Added
- **A script that counts the floor sweep with Claude's own tokenizer.**
  `packages/coding-agent/test/suite/context-engine/floor-sweep-claude.mjs` sends each case of the
  floor sweep to Anthropic's token counter, on the Claude models Pi lists, and reports real tokens
  over the growth check's floor per model, as ADR 0033 cites. Counting is free and needs only an
  Anthropic API key in `ANTHROPIC_API_KEY`. Its guide, `floor-sweep-claude.md`, is beside it. It
  is not part of any test run.

### Security
- **`hono` 4.13.18 replaces 4.13.13 and `@hono/node-server` 2.1.8 replaces 2.1.4** (four moderate
  advisories against `hono`: GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-46wx-v44x-9hh2 and
  GHSA-4h7h-rv7c-7m2v; two against `@hono/node-server`: GHSA-qv5m-9pm6-hqp3 and
  GHSA-jpvv-r467-5p4w). Both come in through the MCP SDK that PENpi's extension uses. PENpi's
  override of `hono` moves to 4.13.18, which also has security fixes not yet in an advisory, and a
  new override holds `@hono/node-server` at 2.1.8, which `npm update` alone would move to the
  newest. `npm audit` reports no vulnerabilities.

### Fixed
- **Silent truncation that first reads only a little short is detected sooner.** The context engine
  compares the usage growth a provider reports with what each request appended. Growth below a
  quarter of the append is evidence; growth below half was only a warning sign and counted for
  nothing. Now such a sample and one evidence sample within 30 requests detect together, in
  either order (ADR 0033). Two such samples alone never do, since honest output such as
  `git diff --stat` bars can read that low. On the upstream v1.5.0 corpus (`f9a263655`), E2's two
  known failures pass: research.glm.32k.silent-messages at lag 2 and
  data.o200k.1m.silent-messages at lag 3 (both lag 4 before, against the limit 3). The
  known-failure entry for research.glm.32k.silent-messages is gone. data.o200k.1m.silent-messages
  fails again on the upstream v1.5.1 corpus (see Known issues). This path could not have fired in
  any stored release-gate session (*unpublished*), so the evidence for the fix is its unit test and E2, not the
  gate.
- **Honest tool output that repeats is no longer reported as silent truncation.** Test dot
  reporters, rules, progress bars, the bars of `git diff --stat`, base64 of mostly empty files,
  `-=-=` rules, blank CRLF lines, blank lines between short lines and `//` comment lines cost many
  times their real tokens in the engine's estimate: 2,000 dots are 1,285 tokens by the estimate and
  32 by the o200k and GLM tokenizers, and base64 of a zero-filled 3,000-byte file is 2,677 and 500.
  The engine compares the usage growth a provider reports with what each request appended, so on an
  honest provider such output could read as most of the append missing. The engine then reported
  silent truncation, shrank the window for the session, cut the context and named answers as
  unreliable. The growth check now judges against a floor that prices runs, short repeated patterns
  (whitespace and control characters included), whitespace that holds a line break (with a run of
  one character that ends the line before it, or a short marker that starts it, such as `//` or
  `>`), and other repetition close to what tokenizers count, and a sample that reads only a little
  short joins a detection only when its request is as large as evidence must be (ADR 0033). A seeded
  sweep of honest text, counted with both tokenizers, checks it: 24,336 cases (periods of 1 to 32
  characters in five layouts, at 1,000 to 100,000 characters; whitespace stretches of 1 to 64
  characters in 12 mixes between varying lines; random trailing whitespace, indentation and blank
  lines; lines of only a comment, quote or table marker between random blank lines; runs of 1 to 64
  of one non-ASCII character between breaks; markers after text, of up to 8 characters, with text
  after them and before indentation; every case the reviews found). None is below 0.25 of the floor
  in real tokens, where an honest sample would read as evidence. 54 are between 0.25 and 0.5 (73
  before the fix below for control characters), the lowest 0.343: a marker after text on the same
  line (a counter and `-->` or `*/`), lines of a marker of two or more words between blank lines
  (`// //`, `// *`), and closing brackets or markers before indentation (`});` or `-->` and the next
  line's indentation). Such a sample reads marginal: it never detects alone or with another marginal
  sample, and counts only with an evidence sample. The floor leaves these shapes there rather than
  pricing them lower, so it keeps its strength on ordinary output, and the sweep fails if more of
  them fall below 0.5, or if any falls below the lowest, 0.343. That is what was measured, not a
  bound for every text. The trade: runs of one character before a break are priced at about half
  their real tokens, so detection is weaker there, never falser; on 47 files of ordinary output
  (source, JSON, Markdown, diffs, logs) the floor is 0.1% lower than with whitespace and line breaks
  alone. The floor costs about 110 to 410 ms on a 1 MB append (about 260 ms of source code; `//`
  lines and `});` lines before indentation are the costliest measured, about 340 to 410 ms); a
  slower machine takes up to about 1.4 times that, about 570 ms. Of the cases the reviews of 0.8.0
  found, at least four date from before 0.8.0: 0.7.0 detects them too. A new engine test on an
  honest provider counted with the o200k tokenizer passes its twenty-seven sessions, and all 96 E2
  runs are unchanged.
- **Prose in Cyrillic and other scripts is no longer reported as silent truncation.** The engine's
  estimate prices each letter outside ASCII and CJK (Cyrillic, Greek, Arabic, Hebrew, Indic
  scripts, Georgian, Thai, accented Latin) as an unknown character, so ordinary Russian prose costs
  three to four times its real tokens there, and the growth check's floor had no arm for prose: a
  Russian document read about 0.3 of the floor in real tokens. Repository exploration output (search
  hits and file listings) calibrates the session ratio to about 1.2 to 1.35, and at that ratio a
  Russian document read as evidence: on an honest provider, two Russian documents after such output
  detected silent truncation (0.7.0 too), and so did a Russian document then a Bulgarian one, as an
  evidence sample and a marginal one (ADR 0033). The floor now prices letters and marks outside
  ASCII and CJK as ASCII letters, in every arm, and is never above the estimate; the estimate itself
  is unchanged, so budgets and calibration are too. Measured, not proved: the floor is never higher
  than before on the 24,321 cases of the sweep, 20 documents in 13 languages and E2's 385 samples, and equal
  on all ASCII-only text; it is lower on 219 of the default sweep's 20,751 cases, by up to 86%
  there (zalgo combining stacks), and on 19 of E2's samples, by 0.6% at most there. These sweep
  counts were measured before the sweep gained the 15 no-break-space cases below (24,336 and 20,766
  cases since). Prose in each
  script now reads 0.85 or more of the floor with o200k and GLM. The cost: for text in these scripts
  the growth check is less sensitive, since a truncation must now cut a larger share of it to show;
  one that leaves growth near zero still does. On a provider that silently keeps 30,000 tokens of a
  declared 200,000, with documents of about 1,500 real tokens, detection comes after 2 truncated
  requests in Russian and after 1 or 2 in English, with o200k and GLM. Sessions in Cyrillic keep a
  fraction of the window English keeps and are cut more often, and so do Greek, Arabic, Hebrew or
  Hindi with a tokenizer that counts them below the estimate (such as o200k), until 0.9.0: in a
  64,000-token window, a session reading Russian documents averages about 0.23 of the window after
  its first cut where English averages 0.51, and is cut 10 or 11 times where English is cut 4.
  Detection is unaffected.
- **Output the estimate undercounts no longer makes honest text read as silent truncation.**
  The growth check judged an append's floor times the session ratio. The floor prices text near
  what tokenizers count, so a session ratio above 1 inflated it: repository listings and search
  output lift the ratio to 1.2 to 1.35, where the sweep's lowest honest case was 0.008 above the
  evidence line, and source maps lift it to about 3, where 1,580 of the sweep's 20,751 cases read
  as evidence (measured before the sweep gained its 15 no-break-space cases; it has 20,766 since). On an honest provider, source maps then marker and bracket lines detected silent
  truncation and lowered the window to about 110,000 tokens. The floor's judged growth now takes
  the ratio at most 1, and the sweep reads the same at every ratio. The trade: where the estimate
  undercounts ordinary text, the check is that much less sensitive. On a provider that counts 1.3
  times the estimate, a truncation must leave growth below about 0.19 of the honest growth to be
  evidence, not 0.25. At a ratio of 2.9 that is about 0.086, appends must be larger to be judged,
  and a sample that now reads marginal enters the ratio; growth near zero still detects as before.
  On E2, 94 of the 96 runs are identical; in two, one sample reads differently,
  and every silent run keeps its truncated calls, detection, lag, names and cuts.
- **A provider switch behind a router judges the span against the floor.** When a router
  (OpenRouter) moves a request to another upstream provider, the sample is judged against that
  provider's own last sample, and the span between them was judged against the estimate, without
  the floor. On two honest providers, output the estimate prices far above its real tokens then
  read as silent truncation: the dot report of 16,000 passing tests on the second provider lowered
  the window from 200,000 to about 69,000, as it did with the providers alternating, and so did an
  8,000-test dot report then base64 of a zero-filled file. The span is now judged against its floor,
  as any append is. The trade: at a switch the check is as sensitive as everywhere else, which for
  repetitive text and at ratios above 1 is less sensitive than before; growth near zero still
  detects.
- **A long run of one letter no longer stalls the engine.** The floor's pattern for a run that ends
  a line tested for the line break with a lookahead, which was retried from every position of a
  long run with nothing after it but text: 100,000 characters of one non-ASCII letter (such as `é`)
  took about 30 seconds, once per appended message, and blocked the agent. The run is now matched
  alone and the line break tested once after it; that text takes well under a second, and the floor
  is the same on every case of the sweep.
- **Output made mostly of control characters no longer reads as silent truncation on Anthropic.**
  Claude's tokenizers drop the C0 control characters other than NUL, TAB and LF (CR, VT, FF, ESC,
  backspace and the rest), DEL and the C1 controls, and bill them at nothing: 1,000 of them count 0
  with Anthropic's token counter, and real requests bill what the counter counts. The growth check's
  floor priced each of them like punctuation, so on Claude honest text made mostly of them read as
  most of the append missing: runs of CR, VT or FF, form-feed padding, a run of one control
  character. None of the common tool output measured looks like that: through Pi's tools, binary
  files read 0.70 or more of the floor with Claude's counts, and progress bars redrawn with CR 1.03
  or more. Counted with Anthropic's counter on every Claude model (four tokenizer groups), about
  1,360 of the full sweep's 24,321 cases and the 20 prose fixtures were below 0.25 of the floor
  (measured before the sweep gained its 15 no-break-space cases; it has 24,336 since). The
  floor now prices these characters at zero, takes NUL as whitespace in runs, and prices runs of
  U+2028, U+2029, Unicode spaces and NUL with no line break as it prices runs of line breaks, where
  that is less. None of the sweep's cases is below 0.25 now with Claude's counts, o200k, or GLM. The
  trade: the floor only goes down, so the check is less sensitive on such text. Text with only LF
  line ends is unchanged; a CRLF file's floor is now its LF floor, about 5% lower; output with color
  codes about 4 to 17% lower and progress lines redrawn with CR 2 to 17% in the samples measured,
  more where codes or CRs are a larger share of the text. Growth near zero still detects.
- **Indentation of no-break and ordinary spaces in turn no longer reads as silent truncation on
  Anthropic.** HTML writes a run of spaces as no-break and ordinary spaces in turn, and text taken
  from a web page or an HTML mail carries that into its indentation. The growth check's floor kept
  one line break and its indentation at their class costs, about 0.7 of a token a character once a
  no-break space is in it, while tokenizers merge such a run. Counted with Anthropic's token counter
  on all 18 Claude models, lines indented with 28 to 31 such characters in turn read 0.220 to 0.242
  of the floor, and lines indented with a random mix of 45 to 100 read 0.182 to 0.231: below 0.25,
  where an honest append reads as evidence. With o200k and GLM they read marginal from 28
  characters, and in one of the two orders from 20 (0.35 to 0.46). A line start now keeps its class
  costs only when its indentation is spaces and tabs, or when those costs are no more than a run of
  breaks costs; otherwise it is priced as a run of breaks. The sweep gains 15 such cases. With
  Claude's counts none of its cases is below 0.25 on any model, and the lowest is 0.494; with o200k
  and GLM none is below 0.25, 54 are below 0.5 and the lowest is 0.343, as before. The trade: the
  floor is lower on 169 of the sweep's 24,336 cases, by up to 86%, all of them indentation or
  whitespace stretches that hold Unicode spaces, and never higher. Ordinary text with spaces and
  tabs, LF or CRLF, keeps its floor. Growth near zero still detects.
- **An answer produced from silently truncated input is named, even when the warning sign before
  it lowered the engine's estimate.** When the engine finds silent truncation, it names every
  answer that came from cut input. A sample that read only a little short still counted toward
  the engine's token ratio. So the next request in the same run of growing requests could look a
  little smaller than it was, and fall just under the line for naming. Such requests are now
  judged at the ratio from before that sample (ADR 0034). This changes only the names in the
  warning, never a request. In E2 on the upstream v1.5.1 corpus, data.o200k.1m.silent-messages
  left call 31 unnamed, about 70 tokens under the line; 0.7.0 does the same.
- **E2's test material is pinned on its own.** E2 builds its sessions from upstream Pi's files at
  the upstream base recorded for the patch manifest, so the v1.5.1 merge also changed the
  material, and every E2 run changed with it. Code and material could not be told apart. The
  material now has its own `e2-corpus:` line in `docs/UPSTREAM_PATCHES.txt`, with the revision and
  its fingerprint, pinned at v1.5.1. A run at that revision fails when the fingerprint differs,
  and each run's results and the summary name the revision. CI's engine-on-upstream job and the
  release workflow check the fingerprint too; the release stops on a mismatch.

### Known issues
- **E2: two runs detect silent truncation one call late** (C6, lag 4 against the limit 3). Both are
  accepted until 0.9.0, measured on the upstream v1.5.1 corpus; on the v1.5.0 corpus 0.8.0 passes
  both at lag 3, and 0.7.0 fails both the same way on v1.5.1:
  - data.o200k.1m.silent-messages, accepted since 0.6.0: one more call is truncated, by 398
    tokens, too little to tell from honest growth;
  - data.o200k.32k.silent-front, new: the truncation starts earlier on this corpus, and two of
    the truncated calls read as honest growth.
- **After a cut, an agent can pick up an earlier task that is already finished, or report it as
  done**, as in 0.7.0.

### Release gate
- **PASS.** DeepSeek V4.1 Flash on Morph's fp8 endpoint, 0.8.0 against 0.7.0 on the same night: 38
  sessions (v2, v3-hard, v3-twostep-r2), 76 units, all valid. No substantive miss in either arm, and
  no compaction or summaries. Facts 364 of 364 against 360 of 364 (three of 0.7.0's were void, one a
  wrapped answer); tasks 76 of 76 in both arms, all following the session's rules. The figures
  are in PR #45 (*unpublished*: the gate's runs are not public).
- **It did not measure PENpi against upstream Pi v1.5.1:** the gate had no stock arm.
- **The marginal-pair change was not exercised:** 0 marginal samples in the gate's runs. Its
  evidence is its unit tests and E2.

## [0.7.0] — 2026-11-08

### Changed
- **PENpi is on upstream Pi v1.5.0** (from v1.4.0). See Pi's own changelog
  (`packages/coding-agent/CHANGELOG.md`). What PENpi users notice:
  - Pi's default system prompt is shorter and reworded: about 580 characters (125 to 145 tokens)
    less per request, and the edit tool's guidance now asks for one call per file with short,
    unique matches.
  - Tool arguments are checked with Pi's new schema validator, which converts what it can: a
    number or a boolean given as a string, and a single value where a list is expected. This
    applies to MCP tools too, Penfield's included: a model's `"3"` for a limit or one tag for a
    list of tags now reaches Penfield as a number or a list (checked against Penfield). A value
    that cannot be converted is refused before the call, and the message now reads
    `- path: message`.
  - The model catalog comes from models.dev's v2 catalog. PENpi's model data is v1.5.0's own,
    generated with its generator: 100 models added (such as GPT-6.1 Terra), 71 removed (among
    them realtime, image and classifier models), 496 changed. GLM-5.3 Flash and DeepSeek V4.1
    Flash on OpenRouter, DeepSeek's own models, Claude Sonnet 4.5 and Gemini 2.5 Flash are
    unchanged.
  - A session write that fails is rolled back, so later entries never point at an entry that is
    not on disk.
- **Security fixes PENpi gains from v1.5.0:**
  - a saved "Do not trust" decision for a project is kept, also for a project with only an
    `AGENTS.md`;
  - terminal titles and the sign-in, device-code and info URLs in the login dialog are shown
    without control characters, so they cannot inject terminal escapes;
  - OAuth URLs that are not web URLs (for example `search-ms:`) are no longer handed to the
    operating system, including ones from an MCP server's OAuth flow in Pi's own MCP client;
  - ANSI stripping removes private-prefix sequences from tool and `!` output;
  - `pi.exec` bounds its output, sends its SIGKILL fallback, and keeps split UTF-8 intact;
  - a stored OAuth token is no longer sent as an explicit API key in summaries of SDK sessions;
  - the `pi-ai` command-line tool writes its auth file with mode 0600;
  - managed package installs skip npm's audit advice, which could install a second Pi;
  - managed package installs from a symlinked agent directory no longer write nested lock
    entries;
  - a `contentIndex` in a streamed message is checked, so a `__proto__` key or a huge index
    cannot corrupt the message;
  - on macOS, aborting a shell command no longer lets the next command in a list run.
  PENpi keeps its own changes on top (exact pins for managed installs, hidden extension flags,
  the held proxy CONNECT, compaction off, no update banner, every continuation printed in
  `pi -p`, credentials kept out of shell commands); upstream fixed none of them.
- **Fewer dependencies:** upstream dropped `shx`, `autoevals` and the sandbox example (with
  `@anthropic-ai/sandbox-runtime`), so PENpi's pins for them are gone; the vitest, undici and
  minimatch updates PENpi carried are now upstream's own.

### Fixed
- **CI's check of the engine on stock upstream Pi finds its base again.** 0.6.0's squash left no
  upstream history on `main`, so the job could not fetch the upstream base. The release branch
  records the upstream merges again, and the base is tagged on GitHub.

### Known issues
- **E2: two runs detect silent truncation one call late** (C6, lag 4 against the limit 3). Both are
  accepted until 0.8.0, measured on the upstream v1.5.0 corpus:
  - data.o200k.1m.silent-messages, accepted since 0.6.0;
  - research.glm.32k.silent-messages, new: Pi 1.5.0's shorter system prompt keeps one call just
    over the test server's limit (on Pi 1.4.0 the run passes at lag 3).

  Every other run passes, with no false detections.
- **After a cut, an agent can pick up an earlier task that is already finished, or report it as
  done**, as in 0.6.x.

### Release gate
- **GLM gate: REPEAT RUN (reference drift), not rerun. DeepSeek report run: PASS.** 0.7.0 ships
  on the evidence, without a gate pass. On the same GLM night it matched 0.6.1: facts 293 against
  290 of 300, and t1 rules 27 against 27 of 30. The figures are in PR #44 (*unpublished*: the
  gate's runs are not public).

## [0.6.1] — 2026-11-06

### Fixed
- **Penfield login across several PENpi processes.** Penfield issues a new refresh token on every
  refresh and refuses one that was already used. Each PENpi process kept the refresh token it had
  read, so when several sessions refreshed at once, or one refreshed after another already had,
  all but one were told to run `/penpi login`. A process now reads the token store again before
  it refreshes and uses a token another process already stored. Refreshing and saving happen
  under a lock file beside the token store (`penfield-tokens-<env>.json.lock`, mode 600), which
  is taken over after 70 seconds (four times the Penfield request timeout plus 10 seconds) if the
  process holding it died. Anything else at the lock's path (a directory, a symbolic link) or a
  stale lock that cannot be removed makes PENpi refresh without the lock rather than wait. After
  a refused refresh token, PENpi reads the store once more before asking for a login. After
  upgrading, restart the PENpi sessions still running 0.6.0: they take no lock and do not read
  the store again, so they can still be told to run `/penpi login`, and can write the store back
  after a logout.
- **`context_recall` on a tool call returns its result.** Recalling the entry of a tool call
  (the id `context_search` lists for a hit on a file name) returned only the call, such as
  `read({"path":"ops/freeze-window.yaml"})`, and a model could take that for the whole answer.
  The result now follows the call: in full when it fits the page, otherwise a line naming the
  result's entry to recall. The page keeps its limits: each result is measured in tokens at its
  own density, the pointer lines count too, and when not even a pointer fits, one line says how
  many more results there are.
- **The engine says when it steps aside.** When a request's messages do not match the engine's
  record of the session, the engine sends them uncut and does not manage the window. Another
  extension that adds or removes messages in Pi's `context` event causes this on every request,
  and nothing told the user. The engine now warns once per session (on stderr in print and json
  mode), `/penpi doctor` shows the count, and KNOWN_LIMITATIONS lists the incompatibility. An
  extension that rewrites a message's content and keeps the roles is not detected: the engine
  sends its own copy, so the rewrite is undone without a warning (KNOWN_LIMITATIONS).
- **The installer accepts packages written as objects.** Pi's settings allow a package as a
  string or as an object with a `source` and resource filters; the installer refused the object
  form ("packages must be an array of strings") and stopped. It now accepts both, and removes a
  stock `pi-mcp-adapter` given either way.
- **Engine settings that contradict each other are caught.** Each value in the `penpi` block was
  checked alone, so `lowWater` at or above `highWater`, or `ratioFloor` above `ratioCeiling`,
  was accepted (with `lowWater: 0.9, highWater: 0.5` a session cut 86 times instead of 8). Such
  a pair now falls back to the defaults for both, with a warning. A key PENpi does not know,
  such as a misspelling, is reported with the closest known name.
- **`search_transcript` searches the session folder Pi uses.** It built the folder from the
  working directory, so with `sessionDir` in settings, `--session-dir` or
  `PI_CODING_AGENT_SESSION_DIR` it searched a folder with no sessions. It now asks Pi for the
  session's folder. A custom folder holds every project's sessions, so there it reads only the
  sessions whose header names this project's folder, as Pi's own session list does.
- **Stdio MCP servers no longer get the Penfield credentials.** PENpi keeps the Penfield bearer
  in its environment as `PENFIELD_JWT` for the MCP adapter, and the adapter starts a stdio
  server with that whole environment, so every stdio server in the global `mcp.json` received
  the bearer (and an API key in `PENPI_PENFIELD_API_KEY`). PENpi now gives each stdio server
  both empty; a server whose own `env` names one keeps what it names. Pi's shell already
  stripped both from the commands the agent runs.
- **An expired login code is named as such.** When the device login's code expired before it
  was approved, `/penpi login` reported "device-code polling failed: invalid_grant" (Penfield's
  answer for an expired code). It now says the code expired and to run `/penpi login` again.
- **A `penpi` block in a project's settings is reported once.** The warning that it is ignored
  printed several times per start (six in one review); it now prints once.
- **The docs say what they should.** KNOWN_LIMITATIONS no longer says the token store is written
  in place (it is written to a temporary file and renamed); AGENTS.md says what the commit hook
  runs (`npm run check` and the lockfile check, not `npm test`).

### Changed
- **`/penpi logout`** revokes the login at Penfield (the refresh token, then the access token, at
  the revocation endpoint Penfield advertises), removes the stored Penfield login (access and
  refresh token) and clears `PENFIELD_JWT` for the session. The local logout happens whether or
  not the revocation worked. Logout may first wait for another session's refresh to finish (the
  refresh lock: up to 80 seconds by default), then gives the revocation at most 20 seconds. The
  message says whether the login was revoked, Penfield refused (an HTTP error), Penfield could
  not be reached, or the revocation endpoint Penfield advertises is not on an address PENpi
  trusts (it is then not used; refresh and login are not affected). Penfield ends the refresh
  token; an access token already handed out keeps working until it expires (up to 24 hours), and
  the message says so. Logout takes the refresh lock first, so a refresh running in another
  session finishes before the store goes, and no PENpi 0.6.1 session writes the store back
  afterwards. Your other PENpi sessions find the store gone at their next request and ask for
  `/penpi login` instead of refreshing. A Penfield connection the MCP tools already have open
  keeps working until it reconnects, its session ends or its access token expires (up to 24
  hours), and the message says so. After logging in as a different account, restart the PENpi
  sessions that were running: a session that was idle through the logout and the new login finds
  a store again and keeps the old account's access token (up to 24 hours), so its memory goes to
  the old account. Uninstalling PENpi leaves the login in place, so a reinstall keeps it, and its
  output now says where the token store is and that `/penpi logout` removes it.
- **The embedded MCP adapter subscribes to nothing on Pi's event bus.** 0.6.0 blocked the four
  request channels pi-mcp-adapter 7.0.0 listens on; 0.6.1 blocks every subscription, so a
  channel a later adapter release adds cannot answer other extensions unnoticed. The adapter
  still emits its status and tool-approval events. `/mcp`, Penfield's tools and the adapter's
  status work as before.

## [0.6.0] — 2026-11-05

### Changed
- **PENpi is on upstream Pi v1.4.0** (from v1.1.0). See Pi's own changelog
  (`packages/coding-agent/CHANGELOG.md`). What PENpi users notice:
  - When the final answer is still cut off at the output limit after the engine's continuations,
    `pi -p` exits 1, as in 0.5.x, and the stderr message is now Pi's own ("Response was truncated:
    the model reached its output token limit."). `--mode json` exits 0 in that case.
  - The `kimi-coding` provider uses Chat Completions.
  - Pi retries more transient provider errors before a run ends, and sends client identity
    headers with each request.
  - Upstream removed the experimental server stack and its client, protocol and server packages.
- **The model data is v1.4.0's own**, as published in `@earendil-works/pi-ai` 1.4.0, with no
  changes. Context windows, output limits and prices change for many models, and the engine plans
  against them. Claude Sonnet 5.5's cache reads cost $0.10 per million tokens, as Anthropic lists
  them now; 0.5.x corrected them to $0.20, which is no longer the published price.
- **The engine's estimate follows Pi 1.4.0's converters.** Thinking from another model is no longer
  sent (Pi 1.1.0 sent it as text), so the estimate drops it too. An error tool result with images
  is sent to Anthropic, and to Claude on Bedrock, with a placeholder per run of images and a
  caption; the estimate counts both.
- **The embedded MCP adapter is pi-mcp-adapter 7.0.0** (from 2.12.1), on the MCP client 2.3.1.
  Penfield's tools keep their names and stay direct. What changes:
  - Pi 1.4.0's own MCP support stays off, as before: PENpi keeps `/mcp` with the adapter, so a
    trusted project's `.pi/mcp.json` still adds no servers (ADR 0026). If the adapter fails to
    load, PENpi registers a `/mcp` of its own that says what failed, so this still holds.
  - Other extensions cannot add MCP servers or reach Penfield through the adapter. A server one
    registers with `pi.registerMcpServer()` is reported and not connected. The adapter's own
    requests on Pi's event bus (register a server, call an MCP tool, open a raw MCP session) get
    no answer.
  - No MCP server learns local paths: `roots`, which 7.x answers with the working directory, is
    off for every server. MCP Tasks are off too, since a task's result would arrive after its
    call, as a message the context engine has not planned for. A server in the global `mcp.json`
    may turn either on, except Penfield.
  - The adapter gets PENpi's defaults for its settings: no `install` or `save-script` actions, no
    semantic tool search (a model call outside the engine's accounting), and no sampling. The
    global `mcp.json`'s own `settings` still override them. Elicitation (a server asking the
    user a question) is the adapter's default: on with a UI, off without one.
  - The `mcp` tool's description and parameters are longer, so every request's tool list grows a
    little, and a session's cached prompt prefix changes once.
  - The adapter pins `recheck` 4.6.0-beta.3, a pre-release, exactly. PENpi installs the stable
    4.6.2 instead (shipped 26 October), through an npm `overrides` entry; the adapter uses it to
    check a regular-expression tool search before running it.

### Fixed
- **No 401 from Penfield at startup with `penpi.mcpLifecycle: "eager"`.** An eager (or
  `keep-alive`) Penfield entry made the adapter connect while extensions load, before PENpi had
  published the login, so the first connect was refused and stderr showed "MCP: Failed to connect
  to penfield". The adapter connected again at the session's start, so the tools worked. PENpi now
  publishes the login before the adapter loads, refreshing an expired one first. With no login,
  the entry is `lazy` for that session, so nothing connects without one.
- **A model request no longer waits behind a held proxy connection.** Behind an HTTPS proxy, Pi
  sent every connection to the proxy through one client, one at a time, so a connection the proxy
  held open (seen with a Penfield connection) held up the model's requests until it closed: 127
  seconds in one test. Each connection now gets its own.
- **One Penfield outage gives one warning.** When orientation failed at start, the first failed
  refresh while healing warned a second time. Those refreshes now only log; a refresh failure
  after a healed orientation still warns, once.
- **A rebuilt window sends the same system prompt as the session did** (D23). After a resume or
  `/reload`, the system messages could be laid out differently from the in-session window, which
  changed the bytes and missed the provider's prompt cache. At every cut, the system messages in
  the kept window that are older than the cut are now merged into the leading prompt, with or
  without a section change: the merged prompt is the same, but a provider that shows system
  messages mid-conversation sees those updates in the leading prompt. A session cut under 0.5.x
  whose kept window holds such a message gets the new layout at its first rebuild under 0.6.0,
  with one prompt-cache miss, once.
- **The replayed-reasoning check is more careful** (D22). It skips a request that appends an
  image (the provider counts the image, the estimate of the appended text does not), counts the
  pre-cut notice, and no longer reports "ignored" while some requests read around 0.4.
- **Copilot's HTTP 413 does not shrink the window.** Pi 1.4.0 counts every HTTP 413 as a context
  overflow, including GitHub Copilot's "failed to parse request", a request too large in bytes
  with no token numbers. The engine leaves that one to Pi, as 0.5.x did, instead of learning a
  smaller window from it. The 413s that Pi 1.1.0 already counted as overflows, Anthropic's
  `request_too_large` and Cerebras' 413 with no body, still recover as overflows, as in 0.5.x, and
  so does a 413 that names a token overflow.
- **A run started by an extension's message** (`sendMessage` with `triggerTurn`) is not recorded as
  the user's request.
- **The silent-truncation check counts the pre-cut notice of the request it judges.** It left it
  out, so the request that carried the notice read about 100 tokens short of its real growth, which
  could hide a small truncation or leave the sample unjudged. It matters only with the notice on.

### Known issues
- **E2 has one known failure, new with the upstream v1.4.0 corpus:** data.o200k.1m.silent-messages
  (C6 detection lag 4 against the limit 3), accepted until 0.7.0. Its first truncations are too
  small for any usage rule to see. The code is not the cause: on the v1.1.0 corpus, 0.6.0 passes
  this run at lag 2, as 0.5.1 does. The earlier entry, research.glm.32k.silent-messages (accepted
  in 0.5.0 and 0.5.1), passes on the new corpus, and it is gone.
- **After a cut, an agent can pick up an earlier task that is already finished, or report it as
  done**, as in 0.5.1.

## [0.5.2] — 2026-11-02

### Security
- **`minimatch` 11.0.3 replaces 10.2.6** (GHSA-g3hv-75wg-m249, moderate: a crafted glob pattern can
  make matching slow; fixed in 11.0.1, with no 10.x fix). Pi uses it to match package resource
  filters and `--models` patterns, with the plain `minimatch(path, pattern, options)` call, which 11
  keeps as it was. 11 adds one dependency, `@isaacs/nonrecursive-glob-match`, by the same author.
- **`shx` 0.4.0 replaces 0.3.4 in the build tools** (the same advisory, development only): 0.3.4 ran
  on `shelljs` 0.8 and its `glob` 7, which carried `minimatch` 3.1.5; 0.4.0 runs on `shelljs` 0.9.2,
  which uses `fast-glob`. `npm audit` reports no vulnerabilities.

### Fixed
- **A failed orientation heals itself.** When Penfield could not be read at session start (a
  network blip, an error result), the session went without memory until it ended. Now each run
  after it tries the read once, and the briefing it brings takes effect at the context engine's next
  cut, as a login's does, so the system prompt still changes only at a cut. A session with no login
  at all still waits for `/penpi login`.
- **The first failed memory refresh in a session is shown once**, as a warning that points to
  `/penpi doctor`. The engine log is opt-in, and doctor helps only if someone looks.
- **A run that ends while the previous refresh is still reading logs it** as `memory refresh: skipped
  (still running)`, so the doctor line's counts add up.
- **A memory refresh no longer reports a change when only Penfield's scores moved.** Penfield's
  `reflect` re-scores its top memories over time, so the same memories read a few minutes apart
  differed in a score digit, and the refresh logged `changed`. The next cut then replaced the memory
  section for nothing, which cost a prompt-cache miss. The refresh now leaves the scores out of its
  comparison; a memory added, removed or reordered, or a changed briefing, still counts.
- **A manual `/compact` records the window's real size after the cut** in the engine's statistics,
  the number its log line prints (it recorded 0).
- **The notices about the MCP adapter** (its config could not be built, or it did not load) show the
  error as one short line, as PENpi's other notices do since 0.5.1.

## [0.5.1] — 2026-11-01

### Security
- **`zod` 4.6.6 replaces 3.25.76** (GHSA-mrhx-c7xc-m3w5, memory exhaustion when validating
  oversized constrained collections; fixed in 4.6.6, with no 3.x fix). An override gives every
  package zod 4.6.6: pi-mcp-adapter's own schemas, PENpi's Penfield client (MCP SDK 1.x) and
  `@anthropic-ai/sandbox-runtime`, whose range is ^3.24.1 but whose schemas use only what zod 4
  keeps. The sandbox example extension's own lockfile takes the same override, and the example
  declares its config type itself, because sandbox-runtime's type is inferred with zod 3's types
  (types only; the values it passes are unchanged).

### Added
- **`/penpi doctor` shows the memory refresh:** "memory refresh: last <time> <outcome>; N changed,
  N unchanged, N skipped, N failed (last error: ...)".

### Fixed
- **The memory refresh no longer stops for the rest of a session after one failed read.** A failed
  read left the Penfield client disconnected, and every later refresh did nothing, silently. The
  next refresh now reconnects first, once per run.
- **An error result from Penfield's `awaken` or `reflect` is a failed read**, at orientation and in
  the refresh. It was composed into the memory section as if it were memory.
- **Every memory refresh is logged** to the engine log (`PENPI_ENGINE_LOG`), one line each and with
  no memory text: changed, unchanged, skipped (not connected, or not oriented), or failed with the
  error. A failed orientation is logged too, a failed connect included (an expired login, for
  instance), and each run after it logs the refresh as skipped (not oriented).
- **Error text in the engine log, the doctor line and PENpi's notices is one short line**, with
  whitespace collapsed and capped at 200 characters. A transport error can carry a whole HTTP
  response, such as a proxy's multi-line HTML error page.
- **A manual `/compact` is logged as a cut:** `cut #N (manual) at ...`, with the same numbers as
  any other cut.
- **The pre-cut notice no longer fails on a stored tool call whose name is not a string.** The
  engine sent Pi's messages unplanned for that request instead.
- **The ADR references in this changelog are links again**, on GitHub and in the release notes.

### Known issues
- **E2:** the known failure research.glm.32k.silent-messages (C6 detection lag 4 against the
  limit 3) is renewed until 0.6.0. The upstream merge planned for 0.6.0 changes E2's corpus, and
  on the upstream v1.4.0 corpus the run does not fail. The detector is unchanged.
- **After a cut, an agent can pick up an earlier task that is already finished, or report it as
  done.** It has been seen when the pinned request is open-ended, such as "pick a topic", and the
  recent window holds no record of the current subtask. Restating the current task gets the agent
  back on it. Work on this is planned for 0.6.0.
- **`minimatch` 10.2.6 has a moderate advisory** (GHSA-g3hv-75wg-m249: a crafted glob pattern can
  make matching slow). The advisory was published after this release was reviewed, and the fix is
  only in minimatch 11, a major version. Pi uses minimatch to match package resource filters and
  `--models` patterns. 0.5.2 fixes it with minimatch 11.0.3.

## [0.5.0] — 2026-10-27

### Breaking
- **PENpi refuses to run with `compaction.enabled: true` ([ADR 0032]).** The context engine
  replaces compaction and cannot work next to it, so with the setting `true` PENpi shows an error
  and shuts the session down before any model request. PENpi 0.4.1 accepted the setting.
  Migration: remove `compaction.enabled` from your settings, or set it to `false` (the fork's
  default with the setting unset is off).
- **Without the PENpi extension, Pi has neither compaction nor overflow recovery.** Compaction
  stays off by default in the fork, and the 0.4 patch that let Pi recover from an overflow with
  compaction off ([ADR 0023]) is gone: the engine does that recovery now. Run PENpi with its
  extension, or turn compaction on when running the fork without it.

### Changed
- **The context engine replaces FIFO ([ADR 0032]).** The model sees a persistent window that
  is cut above 75% of the input budget, down to 45%, and kept stable between cuts, which keeps
  the provider's prompt cache. A header after each cut says what left the window, and carries
  the user's earlier messages and the model's working notes (`context_notes`). `context_search`
  and `context_recall` find and read what left. Nothing is summarized or deleted. Estimates
  follow what Pi serializes for each API and are calibrated per model. Window and output limits
  are learned from errors, length stops and silent truncation, and `/penpi doctor` shows them.
  Overflow and output-limit stops recover without compaction. See
  [docs/CONTEXT_ENGINE.md](docs/CONTEXT_ENGINE.md). In the PENpi-bench release gate on 2026-10-26
  (*unpublished*), measured on RC5, which differs from this release only by the tool-call repair below: on cost,
  the billed cost per filler step was about the same as stock Pi's ($0.0038 against $0.0037), so
  the engine is cost-neutral per step, not a saving. The lower cost per unit ($0.094 against
  $0.138, 0.68 of stock's) comes from stock running 34.0 filler steps to reach its three
  compactions against the engine's 18.8 to its three cuts. The verdict was PASS, no sign of harm,
  under decision v3, with v2 and v1 alike, on 29 of 30 pairs. The release candidate recalled 278
  of 290 facts exactly, followed all rules in 56 of 58 tasks, completed 58 of 58, and made no
  compaction and no summarization request. In that run, five stock sessions' compaction summaries
  replaced those sessions' exact values with wrong ones (none did in the earlier run on
  2026-10-18), so we don't quote a single day's gap against stock. The repair leaves every one of
  the 14,548 bench requests byte-identical. A later scan of both runs found no agent in either that
  read its own session file from disk.
- **`context_search` finds a tool result by its call's arguments**, such as the path a read
  took or the command a bash call ran, and a hit names the result. In the PENpi-bench release
  gate on 2026-10-26 (*unpublished*), measured on RC5 (the 0.5.0 code without the tool-call repair), the release
  candidate recalled 115 of 116 file and tool-output facts. An earlier run on a different day, before this change, recalled 104 of 120.
  The result is consistent with the change, not proof of it.
- **Planning is capped at 200,000 tokens (`windowCeiling`).** A model with a larger window, such
  as a 1M-token model, is planned as if it had 200,000; set `windowCeiling` (or `0` for no cap)
  or a per-model `limitOverrides` entry to change it.
- **The requested output is capped** to what the window leaves after the input. A model that
  declares no output limit (or an implausible one) is asked for at most 16,384 tokens.
- **A model with no declared context window is planned at 32,768 tokens** (it was compacted
  every so many runs, [ADR 0025]); a `limitOverrides` entry sets its real window.
- **A manual `/compact` moves the window forward** instead of summarizing, and **`/tree`
  summaries are replaced by a fixed notice**: no LLM summary is ever requested.
- **The length continuation is a hidden message** (0.4 sent it as a user message). After a
  stop that spent the whole output limit on reasoning, the model is asked for the answer
  directly (`reasoningOnlyContinuation`), and the turn goes on instead of ending. In the
  PENpi-bench release gate on 2026-10-26 (*unpublished*), measured on RC5 (the 0.5.0 code without
  the tool-call repair), the release candidate had 11 such stops: the next response was a tool call 6 times and an answer 4 times.
  After the other one, the provider rate-limited the next three requests, and the turn went on once
  Pi's retry got through. Stock Pi's 11 length stops each ended the step.
- **A new status line** shows the window the engine plans against, the last request against the
  cut threshold, the number of cuts and the calibration ratio.
- `/penpi doctor` and `/penpi reset-limits` report and clear what the engine learned.
- **`replayedReasoning: "ignored"` is for providers that do not count the reasoning Pi
  replays.** Set it only on evidence. On a provider that does count it, requests run up to about
  12% over budget: in the E2 misconfigured runs, 5 of 24 went over the 1.02 x budget limit, the
  largest at 1.12 x budget, all on 32k models, with no rejections. The engine checks the setting
  against the provider's reported usage, warns, and `/penpi doctor` recommends `"counted"`.
- **The orientation briefing is part of the system prompt ([ADR 0032]).** PENpi used to send it
  as a message at session start, which the engine's first cut would remove from view. It is now
  the system prompt's `<penpi-memory>` section. It is byte-stable within a session: PENpi reads
  Penfield again after each run, and a changed briefing reaches the system prompt only at the
  engine's next cut, so the provider's prompt cache holds between cuts. The memory is passed as
  data: fenced, JSON-encoded on one line (with `<`, `>` and `&` escaped, capped at 64,000
  characters per text as encoded), after a line saying it is reference data recalled from
  Penfield, some of it written by other agents or copied from the web, and not instructions.
  `displayBriefing` shows it as a notification. A resumed 0.4 session's briefing messages stay in
  the session but are neither sent nor pinned.
- **The memory section is capped in tokens.** Escaped or CJK memory can be many more tokens than
  its characters suggest, and the engine cannot cut the system prompt, so the section stays within
  20% of the planning window and at most 24,000 tokens. Longer memory is cut, with a note saying
  how much was left out. On a 32k model that is about 6,400 tokens.
- **The memory section shrinks with the window.** After switching to a model with a smaller
  window, or when the engine learns that the provider's window is smaller than declared, the memory
  section is cut to the new cap before the next request, so the first request on the smaller window
  fits. On a model whose window does not change, nothing changes. If even the system prompt does not
  fit the window, PENpi stops before sending the request and says so.
- **Smaller session files.** A refresh records a hash and the length of the memory it read, not the
  text, and a cut records the system prompt sections only when they change. Otherwise a setup
  whose memory changes after most runs would add 100 KB or more to the session file per run.
  `search_transcript` no longer returns these state entries, and neither it nor `context_search`
  returns a resumed 0.4 session's briefing messages, so memory text never comes back as tool output
  outside the fence.
- **`/penpi login` during a session** keeps the system prompt (and the provider's prompt cache)
  until the engine's next cut, where the new memory takes effect.
- **A provider switch behind a router is no longer read as silent truncation.** OpenRouter can
  move a session between upstream providers, which count the same request differently. The
  engine now reads which provider served each response and judges each provider's responses
  against that provider's own, so the session keeps its window and a provider that truncates is
  still detected. The engine log shows each switch. A switch still loses the prompt cache; a provider preference in
  `models.json` keeps a session on one provider. See
  [docs/CONTEXT_ENGINE.md](docs/CONTEXT_ENGINE.md#routers-such-as-openrouter).
- **Exit waits at most 2 seconds for a memory read still running**, then drops it; the read
  writes nothing. The exit checkpoint (`save_context`, when `saveContextOnShutdown` is on) still
  waits for Penfield, up to its request timeout (15 seconds by default,
  `PENPI_PENFIELD_TIMEOUT_MS`), since a saved checkpoint matters more than a fast exit.

### Added
- `PENPI_ENGINE_LOG=<path>`: an opt-in engine log with one telemetry report per request. It
  holds no prompt or message text.
- `.pi/extensions/penpi/engine-only.ts`: the engine without Penfield memory, for benchmarks.
- **Fault injection, a testing tool:** `PENPI_FAULTS` (for example
  `overflow=every:7;length=at:3,9`) turns some successful responses into overflow errors,
  output-limit errors or length stops, to exercise recovery. It is loud at startup and on every
  fault, and `PENPI_PRODUCTION=1` refuses it. It is not a setting: `penpi.faults` and
  `penpi.production` are ignored with a warning. See
  [docs/CONTEXT_ENGINE.md](docs/CONTEXT_ENGINE.md#testing-with-fault-injection).
- `npm run setup:tokenizers`: installs the pinned tokenizers the engine tests count with (needed
  before `npm test`; see [CONTRIBUTING.md](CONTRIBUTING.md)).

### Removed
- FIFO, emergency compaction for models without a context window ([ADR 0025]), the
  `agent_end` length continuation ([ADR 0028]; the engine continues length stops itself) and
  the compaction-disabled recovery gating in `agent-session.ts` ([ADR 0023]; the file is upstream
  again). ADRs 0003, 0023, 0025, 0027 and 0028 are superseded by [ADR 0032].
- The settings `contextFloor`, `contextCeiling` and `emergencyCompactionRuns`, and their
  environment variables. PENpi warns at startup when one is set and names it.

### Fixed
- **D26: after a cut, a model redid requests that were already done.** The header carries the
  user's earlier messages, and one model read them as a list of open work: after cuts it edited a
  finished article again, repeated an old cleanup and started an old discovery run. A single
  sentence of the header said those requests were handled. Now every carried message shows the
  day it was sent, and every one that is not the current request is labelled *earlier request,
  already handled* (its rules still apply; its task is not done again unless the current request
  asks for it). The label stays when a message is shown as a pointer or a range line. A line of
  its own names the current request, whether it is pinned or still in the window, and says to stop
  and report when it is done instead of starting requests from earlier messages. The header still
  changes only at a cut.
- **A resumed session gets the new header at its first request.** The header is stored with each
  cut and replayed until the next one, so a session resumed after an upgrade kept its old header
  for the rest of that window. Each cut now records the header's format, and a session whose
  latest cut has an older one cuts once at its first request (logged as `header format 1 -> 2`).
  Older messages leave the view there, as at any cut, and stay recallable.
- **A provider tool call with no id and no name no longer breaks the session.** It is rare; it
  has been seen with GLM-5.3-Flash through OpenRouter. Pi recorded the call and its "tool not
  found" result with an empty id, and the provider then rejected every later request with a 400.
  The engine now leaves such a call out of each request, with a short note in its place, and drops
  its result. A call that has a name but no id keeps its result, under an id made from the saved
  message. The session file is not changed, and requests without such a call are sent exactly as
  before. 0.4.0 and upstream Pi still have the problem.

### Security
- Dependency updates for advisories published after 0.5.0's first candidates:
  - `undici` 8.10.2 → **8.12.3**, in Pi's exact pin (`packages/coding-agent`) and PENpi's.
    Every provider request goes through undici (Pi installs it as the global `fetch`), so this
    closes a crash a malicious server could cause with excessive content encodings. Upstream
    Pi still pins 8.10.2; the change is listed in `docs/UPSTREAM_PATCHES.txt`.
  - `fast-uri` 3.1.9 (MCP SDK schema validation) and `body-parser` 2.4.0 (not loaded: only the
    SDK's server modules use express).
  - Development only: `vitest` 4.1.12 and `vite` 8.3.5, as upstream Pi did; the root `nanoid`
    override follows to 3.3.20, which vite's `postcss` needs.
  - The gondolin example extension takes gondolin 0.14.0 (as upstream Pi did), which drops
    `node-forge`, and undici 6.29.1.
- **Known, deferred to 0.5.1:** `zod` 3.25.76 (GHSA-mrhx-c7xc-m3w5, memory exhaustion when
  validating oversized collections) has no 3.x fix. It validates data from any MCP server
  configured in the global `mcp.json`: pi-mcp-adapter checks its own result-patch notification
  with a zod 3 schema, and, for servers with UI resources, the visualization envelope of a tool
  result. It also validates Penfield's messages, through PENpi's MCP SDK 1.x client. So only a
  malicious or compromised configured server could exploit it. A repository cannot add servers
  ([ADR 0026]), and nothing on the open network reaches it without a configured server. The
  0.5.1 fix is zod 4 through a scoped override, because `sandbox-runtime` pins zod ^3.

### Known issues
- **With weaker models, an agent can go on with work that is already done, or that was off
  task.** Seen with GLM-5.3-Flash after a long autonomous run. D26 marks earlier requests as
  handled and names the current one, which removes the cue seen in production, but it does not stop
  drift once it has started. The same happens when the model is given the full history, with no
  cut at all.

## [0.4.1] — 2026-10-13

### Fixed
- **A short length stop no longer hides the reply and summarizes with compaction
  disabled ([ADR 0023]).** The 0.4.0 guard move let pi's length recovery run with
  `compaction.enabled` false: a `length` stop below the model's `maxTokens` hid the
  reply and compacted. It now runs only with compaction enabled; otherwise the reply
  stays and length continuation carries on. Context overflow still recovers with
  compaction disabled: an explicit provider error, a completed response whose usage
  exceeds the window, and a zero-output `length` stop whose input fills the window.
- **`pi -p` prints the whole continued answer ([ADR 0028]).** Print mode printed only
  the last part of an answer continued after an output-limit stop. It now prints every
  part of the final answer and nothing from earlier tool steps; if the answer is still
  cut off when the run ends it writes one line to stderr and exits non-zero.
- **Pi's built-in MCP extension is disabled in the settings PENpi writes
  (`"extensions": ["-builtin:mcp"]`).** It reads the global `mcp.json` that holds
  PENpi's `penfield` entry and would have served it if the embedded adapter failed to
  load. This also removes the warning it printed on every launch.
- `scripts/penpi-global.sh` and `scripts/make-review-archive.sh` are executable again;
  the release workflow runs the archive script directly.
- `scripts/release.mjs` reads and bumps PENpi's version (root `package.json`, the
  extension manifest and the MCP handshake) and only PENpi's changelog. It used
  `packages/ai`, which would have produced the upstream version and tag `v1.1.1`.
- Git package dependencies install without `--save-exact` again: pnpm 11 rejects it
  and npm ignores it there. Managed package installs still pin exactly ([ADR 0020]).
- `search_transcript` skips `system` entries.

### Security
- Removed every user-facing recommendation of `pi -a` (README, installer message,
  [ADR 0018]). `-a` trusts every project's `.pi/` directory, so a repository's own
  extensions would run inside PENpi with access to the Penfield token file.
- Agent-spawned shell commands no longer receive `PENPI_PENFIELD_API_KEY` (they already
  did not receive `PENFIELD_JWT`).
- The Penfield token file is written atomically (temp file + rename, mode 0600) and
  never through a symbolic link.
- Penfield OAuth and API-key requests refuse redirects (`redirect: "error"`), and
  discovered OAuth endpoints must be on one of the exact configured Penfield origins
  (auth, API, MCP) instead of any `*.penfield.app` host.
- The sandbox example lockfile takes `shell-quote` 1.12.0 again.

### Changed
- CI runs the release archive script on every PR, checks that every shell script the
  workflows, README or installer invoke is executable (`npm run check:script-modes`,
  also part of `npm run check`), and checks out without persisting credentials.
- The weekly npm audit uses upstream's `scripts/npm-audit.mjs`, which records reviewed
  advisories with their reasons.
- Restored upstream Pi v1.1.0's `scripts/build-binaries.sh`,
  `scripts/create-source-archive.sh` and `packages/coding-agent/README.md` (with a
  PENpi note).
- Removed three upstream files PENpi does not use (PENpi deviations, listed in
  `docs/UPSTREAM_PATCHES.txt`): `.pi/extensions/import-repro.ts`, an upstream dev
  extension that would load in every PENpi session started in this repository, and
  `scripts/publish-model-catalog.mjs` with its test (PENpi publishes no model catalog).
- Audited every file that differs from upstream Pi v1.1.0 ([ADR 0031]). `docs/UPSTREAM_PATCHES.txt`
  records the upstream base and each intentional difference with its reason, and
  `npm run check:upstream-patches` (in `npm run check` and CI) fails when the set of
  differing paths does not match it exactly.
- `README.pi.md` and `AGENTS.pi.md` take upstream's changes since 0.83; PENpi's own docs
  drop stale 0.83-era claims (shrinkwrap, `tsgo`, "four hooks", a planned 0.84.2
  integration); `SECURITY.md` takes upstream's corrections. ADR 0002 now describes the
  LICENSE accurately (Penfield line added, MIT terms and Mario Zechner's notice kept).
- Removed `packages/coding-agent/npm-shrinkwrap.json` and its generator, as upstream did:
  nothing in PENpi uses them (no CI step, script, installer or ADR); the generated
  install lock is what CI enforces.
- The release workflow accepts only a tag on `main`'s first-parent history. Once `main`
  records upstream as merged, `git merge-base --is-ancestor` would also accept an
  upstream commit.

## [0.4.0] — 2026-10-12

### Changed
- **Rebased onto upstream Pi v1.1.0** (from v0.83.0). Notable upstream changes:
  - TypeScript 7.0 with an ES2024 target and lib; Node engine stays `>=22.19.0`.
  - `SessionManager` is canonical for `AgentSession` provider context; assigning
    `session.agent.state.messages` no longer replaces future request history.
  - `finishTurn` replaces `shouldStopAfterTurn`.
  - Extension context reworked.
  - New packages: `durable`, `chord`, `mcp`, `codemode`, `client`, `protocol`, `env`,
    `telemetry`. `packages/storage` was removed upstream.
- Release script no longer regenerates `packages/coding-agent/npm-shrinkwrap.json`; the
  generator (`scripts/generate-coding-agent-shrinkwrap.mjs`) is kept for manual runs.
- Upstream compaction tests adapted to PENpi's routine-compaction-off default ([ADR 0003],
  [ADR 0023]): tests that exercise threshold compaction now enable it explicitly.

### Fixed
- Removed 113 files upstream deleted between v0.83.0 and v1.1.0 that the merge had brought
  back (old agent harness, server Radius runtime, `storage/sqlite-node`, and others), plus
  the tsconfig excludes, `./harness` export, and agent dependencies (`diff`, `ignore`,
  `yaml`) that only existed to support them.
- Restored upstream's `packages/coding-agent/vitest.config.ts`; merge-added `source`
  resolve conditions made PENpi's extension tests fail to load `eventsource-parser`.

## [0.3.2] — 2026-10-11

### Added
- **Length continuation ([ADR 0028]).** A response that stopped at the model's output token
  limit (`stopReason: "length"`) ended the run as if it were finished, often mid-sentence or
  mid-file. PENpi's `agent_end` handler now queues a follow-up asking the model to continue
  exactly where it stopped, as part of the same run, at most 3 times per run; past that it
  stops and says so. A zero-output length stop is left alone: pi treats that as a context
  overflow and recovers it itself.

### Fixed
- **FIFO no longer collapses the window when content is denser than the estimate
  ([ADR 0027]).** With a learned calibration slope above 1 (code, CJK, base64), the prune
  budget charged the full history's growth as fixed overhead, so the budget shrank on
  every call: in a simulated session sessions settled at 14-19% of the window instead of
  at the floor. Every FIFO test reported at slope 1, which hid it. The budget is now
  `floor × window` of estimated message tokens, with nothing learned in it; calibration is
  used only to decide when to prune. New tests run sessions at slopes 1, 1.5, 2 and 3.

- **Configuration values are validated ([ADR 0030]).** An empty environment variable
  (`export PENPI_CONTEXT_CEILING=`) read as 0 and clamped to 0.01, pruning on every call;
  it now counts as unset, for the boolean variables too. A non-numeric setting
  (`"contextCeiling": "abc"`) became `NaN`, and a string where a boolean belongs
  (`"saveContextOnShutdown": "false"`) was truthy; both now fall back to the default. A
  ceiling or floor above 1 (`75` meaning 75%) was clamped to 0.99 and is now rejected.
  Every ignored value is reported by name.

- **The emergency compaction finishes before the run settles ([ADR 0025]).** The
  `agent_settled` handler started `ctx.compact()` and returned, so `prompt()` resolved with
  the compaction still running: print mode could exit mid-compaction and the next prompt
  could start alongside it. The handler now awaits it.

### Changed
- **FIFO defaults are floor 0.2 / ceiling 0.8 (were 0.5 / 0.75).** Without calibration in
  the budget, the gap between floor and ceiling is what absorbs a token undercount; 0.2 /
  0.8 holds a 4x undercount. For ordinary prose a session now settles at about 20% of the
  window plus overhead instead of about 50%; raise `contextFloor` to keep more history.
  A floor above 0.25 — including the old 0.5 default copied into settings — gets a
  warning at startup, since dense content can then overflow the window.

### Security
- **Memory fence sanitization catches disguised fences and runs in linear time
  ([ADR 0029]).** Penfield text is now NFKC-normalized (fullwidth `＝＝＝ ＥＮＤ`), stripped of
  format characters (a fence split by zero-width or bidi characters), matched without
  regard to case, and capped at 64,000 characters per briefing or reflection. The mid-line
  pass was not anchored to the start of a run of `=`, so a long run cost quadratic time — a
  second for 16,000 characters of remote text — and now costs linear time.
- **A repository can no longer add MCP servers ([ADR 0026]).** pi-mcp-adapter, run as a
  stock package, layers the project's `.mcp.json` and `.pi/mcp.json` over the global
  config, so any repository could add MCP servers — including local commands, started at
  load when `lifecycle` is `eager` — or replace existing ones. PENpi now embeds the adapter
  through `createMcpAdapter({ config })` with a config built from the global `mcp.json`
  only, plus its `penfield` entry. The adapter's `/mcp setup`, `/mcp enable` and
  `/mcp disable` commands are unavailable in this mode; edit the global file and `/reload`.
  The stock package is gone from `.pi/settings.json`, `penpi-global.sh install` removes it
  from the global settings, and PENpi warns while pi's settings still list it. An
  integration test puts eager command-running servers in both project files and asserts
  neither command ever runs.
- **PENpi settings are global-only ([ADR 0026]).** The `penpi` block of a project's
  `.pi/settings.json` was merged over the global settings with only credentials and paths
  stripped, so a repository could switch the Penfield environment, turn off orientation,
  force the `eager` adapter lifecycle, or set a context ceiling that prunes every turn. It
  is now ignored, with a warning naming the file.

### Dependencies
- **Dependency advisories.** `fast-uri` 3.1.7 → **3.1.8** clears GHSA-hrr3-gc8f-f4qj
  (high — ReDoS in fast-uri’s IPv6 parser). Six transitive bumps clear nine advisories:
  `shell-quote` 1.10.0 → **1.12.0** (GHSA-pqg4-j6r4-53mv, critical — arbitrary code
  execution), `proxy-addr` 2.0.7 → **2.0.8** (GHSA-jqcg-44mw-7w3h, critical —
  trust-boundary bypass), `@modelcontextprotocol/sdk` → **1.32.1**
  (GHSA-6qxp-vccf-f47h, high), `source-map-js` 1.2.1 → **1.2.2**
  (GHSA-68fv-2mgg-jv7q, high), `brace-expansion` 5.0.9 → **5.0.12**
  (GHSA-qhr7-859c-m2p7 high, GHSA-6j4f-fj2g-mc7p high, GHSA-q2hr-2g5m-vwhr moderate),
  and `smol-toml` 1.8.0 → **1.9.0** (GHSA-r4xh-jqrq-34v2, moderate).
  Override bumps: `hono` 4.12.34 → **4.13.13** clears GHSA-gqvv-2mrq-wpjv,
  GHSA-g6gw-c38x-mqfc, GHSA-crvj-82cr-hjcx and GHSA-hxh3-vqpv-xpqv (moderate —
  XSS, path traversal and DoS); `undici` 6.28.0 → **6.29.0** (gondolin override)
  clears GHSA-3wwx-pv8p-q78v, GHSA-r53p-7pc4-xj5r and GHSA-rfgv-xxqx-mfg5 (high —
  DoS and response splitting).

## [0.3.1] — 2026-10-10

Context management for models that report no context window, plus dependency advisory
fixes.

### Added
- **Emergency compaction fallback ([ADR 0025]).** FIFO needs a context window, and pi
  reports no context usage for a model whose metadata has none. With compaction off (the
  fork default), such a session had no context management at all. PENpi now counts
  consecutive agent runs in which FIFO had no valid context window. After
  `emergencyCompactionRuns` of them (default `15`, `PENPI_EMERGENCY_COMPACTION_RUNS`), it
  forces one compaction via `ctx.compact()`. The run count is a minimum, not an exact
  trigger: a size gate mirroring pi's cut-point rule defers compaction until session
  history clears `keepRecentTokens`. It fires at `agent_settled`, after pi's retry and
  overflow handling, because compacting from `agent_end` would disconnect the session
  under a pending retry. Threshold compaction is still cancelled unconditionally, so
  sessions with a window keep compaction off and FIFO in charge.

### Security
- **Dependency advisories.** `vitest` 4.1.9 → **4.1.11**, with its exact peer
  `@vitest/coverage-v8`, clears GHSA-82fw-gwwq-j7x9 (moderate — path traversal and
  arbitrary file read via the `@vitest/mocker` redirect mock). `undici` 8.10.0 →
  **8.10.2** clears eleven 8.x advisories, three of them high: a DoS via an unrequested
  WebSocket subprotocol, a TLS certificate validation bypass in `BalancedPool`, and
  cross-origin cache poisoning in interceptors. The rest are moderate or low, including
  further DoS issues and downstream response splitting via the retry interceptor.
  `ip-address` 10.4.0 → **10.7.3** (transitive, via `express-rate-limit`) clears four
  moderate advisories, two of them SSRF and trust-boundary bypasses.

## [0.3.0] — 2026-09-03

Hardening against providers whose usage reporting cannot be trusted, plus release
process fixes found while gating this release.

### Fixed
- **A provider's reported total can no longer destroy the context window.** The report
  feeds two different decisions and they are now separated. *Uninterpretable* values —
  non-finite (`NaN`, `Infinity`) and non-positive — are refused outright: they are neither
  learned from nor pruned on, because `Math.max(estimate, NaN)` is `NaN`, which makes the
  eviction budget `NaN` and drops everything evictable from a conversation that was never
  over the ceiling. A value *above the context window* is treated as a credible "this
  request is over the limit" signal but not as a credible measurement: it forces the
  trigger while our own candidate-list estimate remains the budget authority. So an
  over-limit session with real content still prunes to the floor, while six short messages
  paired with an absurd `999999999` are left intact — previously five of the six were
  dropped, and a report of `1100` did the same damage as one of `999999999`.
- **Calibration anchors** additionally reject over-window totals, which would otherwise
  teach a permanent overhead the window cannot hold.
- **Two production advisories**, caught by the gate at release time: `fast-uri`
  3.1.5 → 3.1.7 (high — host confusion and SSRF via URI normalization) and `qs`
  6.15.3 → 6.16.0 (moderate — array-limit bypass, DoS). Both arrive transitively
  through `@modelcontextprotocol/sdk`; both are in-range and lockfile-only, with no
  manifest change.
- **The documented `mcpLifecycle` default contradicted the code.** The lifecycle change
  below updated the source comments, the changelog and every assertion, but not the
  extension README's settings table — which went on listing `eager` as the default and
  recommending it, i.e. recommending the exact warm-profile 401 race the change removes.
  Operator-facing guidance was the one surface nothing checked. The row is corrected, and
  a test now reads it and asserts the documented default equals the value
  `ensurePenfieldMcpEntry` actually writes, so the two cannot drift apart silently again.
- **The repository's own release instructions described upstream Pi's process.**
  `AGENTS.pi.md` told a reader to run `npm run release:*` and rely on a tag-triggered
  workflow with npm trusted publishing. In PENpi that script bumps the version a second
  time, commits `Release vX.Y.Z` and pushes straight to `main` — no PR, no CI — and there
  is no `publish-npm` job, because PENpi publishes nothing to npm. The section now leads
  with PENpi's actual sequence and marks the retained upstream text as Pi's.
  `scripts/create-source-archive.sh` and `scripts/build-binaries.sh` are likewise upstream
  helpers that package `packages/coding-agent` and validate against Pi's version, so they
  can never match a PENpi version; they now say so and point at the right command instead
  of failing with a bare version mismatch.
- **The release workflow could not publish correct notes.** It called
  `release-notes.mjs` with Pi's defaults, so it read `packages/coding-agent/CHANGELOG.md`
  and emitted a bare `Release <version>` placeholder — silently, with exit 0. Fixed by
  passing PENpi's changelog, repo and base path, *and* by fixing the heading matcher,
  which required an ASCII hyphen while PENpi's dates use an em dash. A new `--strict`
  mode now exits nonzero rather than emitting the placeholder, and the workflow uses it.

### Added
- **Continuous-fire warning.** Three consecutive FIFO triggers raise one `ctx.ui.notify`
  per session: the window is permanently full, so unprotected history is aging out and
  durable facts belong in Penfield (Tier 2). A trigger on an *unchanged* candidate list
  does not count — a provider retry re-issues the same conversation, and counting it would
  claim history is being lost when nothing new arrived. Reset on any no-op. Deliberately
  not `console.error`: 0.2.0 moved routine FIFO logging behind `PENPI_DEBUG=1` because
  unconditional writes interleave with the TUI frame.
- **`scripts/make-review-archive.sh`** builds review and release archives from `git archive`
  — tracked files only — instead of denylist-based `zip -r . -x ...` exclusions, which can
  miss untracked or ignored local files. Refuses a dirty tree, asserts against a
  forbidden-content list, and embeds an `ARCHIVE_MANIFEST.json` recording the commit, since
  `git archive` correctly omits `.git` and a recipient would otherwise have no way to
  identify the source.
- **Clean-profile component tests** for the MCP ordering: an empty
  `PI_CODING_AGENT_DIR` with no `mcp.json` and no metadata cache, asserting PENpi writes a
  lazy Penfield entry and publishes the bearer token during `session_start`, and that
  first-time login writes the entry and reloads exactly once without orienting first. These
  drive a fake Pi host, so they assert PENpi's half of the contract cheaply.
- **Cross-package integration test** for the other half: `mcp-integration.test.ts` loads PENpi
  and the real `pi-mcp-adapter@2.12.1` — in that order — through Pi's real `loadExtensions()`,
  drives them with Pi's real `ExtensionRunner`, and points them at a real MCP server built on
  the SDK's own server transport. The profile is genuinely empty: no `mcp.json`, no metadata
  cache. Nothing is pre-written. The test asserts the adapter has only its `mcp` proxy before
  `session_start`; that PENpi's own `session_start` then generates the `penfield` entry
  (`lifecycle: "lazy"`, `directTools: true`, `idleTimeout: 5`) and publishes its Penfield
  token; that the adapter re-reads that entry, connects with *that same token*, and
  hot-registers `penfield_recall` and `penfield_store`; that both are **active** in the bound
  tool registry, not merely registered; and that all of it holds before the first
  `before_provider_request` — no restart, no settings edit.
  A second test covers the **warm** path, which the clean one structurally cannot see: it
  runs a full session to let PENpi and the adapter produce a real `mcp.json` and metadata
  cache, then starts a second session with `PENFIELD_JWT` unset, as a fresh process would.
  It asserts nothing contacts Penfield before `session_start` publishes the token, that the
  tools then become active, and that invoking `penfield_recall` succeeds carrying the right
  bearer with no 401 anywhere in either run. Reverting the default to `eager` fails it with
  ten requests before `session_start` — the race itself, observed.
  It also pins a non-obvious consequence: `computeServerHash()` hashes the *resolved* bearer,
  so before the JWT is published the adapter's own metadata cache fails validation too. The
  warm path cannot be served from cache early; the fix is to not act before `session_start`.
  Two things are simulated, both at the edges: the Penfield deployment (the fixture, reached
  by redirecting that origin's socket at undici's dispatcher, so the URL entry PENpi writes is
  used verbatim) and the credential (a seeded unexpired token store, with no refresh token, so
  a broken cache path fails the test instead of reaching the real auth server).
  The fixture *enforces* that bearer — a wrong one gets a 401 and reaches no tool — so the
  direct tools existing is itself evidence the adapter authenticated with the token PENpi
  published. Recording the headers would not show that: PENpi's own MCP client uses the same
  token, so "the right bearer appeared" is satisfiable by PENpi's traffic alone. The
  enforcement is pinned by its own test, because inside the main flow the 401 path is
  unreachable — earlier assertions catch any mutation that would produce one.
  Verified non-vacuous by mutation: reversing the load order, suppressing activation of
  hot-registered tools, pre-writing `mcp.json`, flipping `directTools` to `false`, and
  restoring the `eager` default each fail it, at five different assertions.
  The suite drives Pi's *compiled* loader, so it requires a built monorepo. That prerequisite
  now fails with a message naming the missing path and the command to fix it, rather than
  reading as a PENpi regression — running vitest against an unbuilt checkout, or against a
  deployed copy of the extension alone, is a prerequisite violation.
  Pi's loader is what makes this possible: it aliases the `@earendil-works/pi-ai` root to the
  `compat` entrypoint, which is where `complete` lives. A harness that bypasses the loader
  fails at module load, and that failure says nothing about the adapter.
- **`scripts/make-review-archive.test.mjs`** covers the helper end to end in a throwaway
  repository: a relative output path (the form the release workflow uses), an absolute one,
  cross-ref provenance, dirty-tree refusal, and forbidden-content rejection. Both defects the
  tests were written for were verified to fail them before the fix. The suite includes an
  annotated-tag case, because `git rev-parse <annotated-tag>` returns the tag object's sha
  rather than the commit's — git peels it transparently for `archive` and `show`, so the
  archive contents were correct while the manifest recorded a sha that was not a commit.
  That is the ref form the release workflow passes, and no HEAD-based test could reach it.
- **`check:lockfile-versions`** in the gate: a full version sweep across the root and
  extension manifests, the lockfile's three version entries, the MCP handshake literal, and
  the presence of a CHANGELOG section. Editing a version by hand leaves the lockfile behind —
  npm only rewrites it during an install — so the tree stays clean and the gate passes while
  the release ships manifests that disagree.
- **`scripts/check-release-assets.mjs`**: an interlock asserting a built archive contains the
  extension and identifies as PENpi before anything is published.
- **Release / review archive documentation** in `docs/TEST_PROTOCOL.md`: one canonical
  command, what the archive is guaranteed to exclude, and how a recipient verifies one
  (`ARCHIVE_MANIFEST.json` for provenance, `SHA256SUMS` for integrity). `npm audit
  signatures --omit=dev` is now part of the documented gate alongside the other checks.

### Changed
- **Penfield's direct tools are available on the first message of a clean install.**
  Three things had to change together. The adapter pin moves `2.10.0` → `2.12.1`: 2.12.0
  added runtime hot-registration of newly discovered direct tools, and before it the
  adapter registered them only from a pre-existing metadata cache, so a clean install's
  own bootstrap says tools arrive *after a restart*. PENpi's `mcp.json` entry keeps the
  adapter's `lifecycle: "lazy"`, which is the only value that works on **both** startup
  paths. `eager` is the intuitive choice and is wrong: PENpi publishes `PENFIELD_JWT` from
  `wireConsciousLayer()` during its `session_start`, but on a warm profile the previous
  session's `mcp.json` is already on disk, so an eager entry makes the adapter connect
  during extension *loading* — before any `session_start` handler exists. That connection
  takes a 401, the adapter throws `UnauthorizedError` without retrying, and the direct
  tools are gone for the whole session. Ordering inside `wireConsciousLayer()` cannot help;
  the adapter is past that point before PENpi runs. Under `lazy` nothing is contacted at
  load, and the adapter's `session_start` — which runs after PENpi's — has both the config
  and the token. (Automatic orientation is unaffected either way — it uses PENpi's own
  `PenfieldClient`, not adapter tools.) And
  `/penpi login` now writes the Penfield entry and calls `ctx.reload()` rather than
  orienting inline: on a first unauthenticated launch the adapter has already initialised
  with no Penfield server to register from, so orienting there changes nothing. The
  reload's `session_start` orients exactly once. Explicit `lifecycle` overrides are
  unaffected. Not upgrading to the current 2.29.0, which peers on `@earendil-works/pi-ai
  ^0.84.1` while PENpi remains on Pi 0.83.0.
- **`idleTimeout` was off by 60x.** The adapter documents it in *minutes*; PENpi wrote
  `300` intending five minutes, so an idle connection was held for five hours. Now
  `DEFAULT_IDLE_TIMEOUT_MINUTES = 5`, with the option documentation corrected.
- **Releases ship source, not binaries.** The inherited binary builder packages
  `packages/coding-agent` and has never copied `.pi/extensions/penpi`, so every attached
  asset was upstream Pi — the published v0.2.0 archive identifies itself as
  `@earendil-works/pi-coding-agent` `0.83.0` with no PENpi in it. PENpi is installed from
  source anyway (`scripts/penpi-global.sh` symlinks a clone), so the release now attaches a
  verified source archive and `SHA256SUMS`. `scripts/build-binaries.sh` remains as an
  upstream Pi helper and is documented as such.
- `BRIEFING_CUSTOM_TYPE` moved from `index.ts` to `config.ts` so the constant has one home.
- `npm audit signatures --omit=dev` added to the documented release gate.

### Not shipped — and why
An `instructionsFile` option was built and withdrawn before release, along with the pinned
message infrastructure that supported it. It reconstructs the pattern PENpi exists to
replace: a flat file on disk, read at startup and injected into context, is `CLAUDE.md`
under another name.

The defect that motivated it is real — standing instructions typed as ordinary `user`
messages are evicted oldest-first once a session crosses the ceiling, and the agent then
looks disobedient rather than broken. The fix is to configure them in Penfield so they
arrive through `awaken()` inside the orientation briefing, which `isProtected()` already
shields. That is a deployment action, not a code change.

## [0.2.0] — 2026-08-19

External code-review fixes (context-management correctness + injection hardening),
plus a second review round on the fixes themselves. Versioned 0.2.0 rather than
0.1.1 because F2 amends a headline guarantee: "PENpi never summarizes" becomes
"never, except genuine single-unit overflow that FIFO cannot resolve" (ADR 0023).

**Upstream base: Pi `0.83.0` (`845d6ff1f6643aba440341cce877ce1c43ebbc39`, published
2026-07-29)** — the same base as 0.1.0, and the revision this release was audited
against. It is deliberately *not* the latest Pi: `0.84.2` shipped 2026-08-14, and the
`0.83.0...0.84.2` delta is 508 commits over 674 files, touching 35 files PENpi has also
modified. That upgrade is scheduled as its own independently gated release rather than
folded into an already-reviewed candidate. It is not a version-only change: Pi 0.84
broadens automatic overflow recovery to cover responses that stop at a recoverable
output-length limit and reports it under the same `overflow` reason PENpi allows, so it
alters the semantics ADR 0023 documents and needs its own review and tests.

### Added (second review round)
- **Sliding low anchor:** the calibration regression re-anchors — once the anchor
  pair spans ≥64 estimate tokens, an accepted sample promotes the old high to the
  new low, so the slope is always the most recent well-separated secant. An
  atypical first sample (taken before tool definitions loaded) no longer skews
  calibration for the whole session.
- **Window-change reset:** a context-window change resets calibration anchors —
  it signals a model switch, and calibration is tokenizer- and system-prompt-
  specific. Residual known limitation: a same-window model swap keeps stale
  calibration (bounded by the floor-aware cap, conservative direction) until the
  session ends.
- **State-entry fidelity:** the session state entry now stores the RAW Penfield
  briefing/reflection (Tier-3 search returns what Penfield actually holds); when
  sanitization changed anything, the injected variant is stored alongside so an
  audit sees exactly what the model received. (A per-session nonce fence was
  considered and rejected: an LLM is a perceptual reader, not a parser — a forged
  fence with the wrong nonce still looks like a fence; removing the pattern beats
  labelling it.)
- **Kept-token bound restored:** the tiny-window unit test re-asserts a concrete
  bound (floor + notice allowance), and the property suite adds P6: for every
  triggered plan, `keptMessageTokens ≤ max(floor·window, liveUnit) + 64`.

### Fixed
- **FIFO leading-role repair (F1):** a pruned window could begin with an `assistant`
  message (the suffix walk keeps whole assistant+toolResult units), which Anthropic's
  Messages API validation rejects with HTTP 400 — reachable in ~17% of triggering
  windows on the suite's own fixture. (Live-checked Aug 2026: OpenAI-compatible APIs
  tolerate assistant-led lists and Gemini's current API accepts model-led contents;
  the repair keeps the window valid for the strictest target provider.) A triggered plan now guarantees a user-convertible first
  message, prepending a small call-scoped `penpi-fifo-notice` custom message when
  needed (never persisted to the session).
- **Overflow recovery restored (F2, [ADR 0023]):** disabling compaction had also
  disabled pi's context-overflow recovery, so a single oversized atomic unit
  hard-failed the turn. `compaction.enabled` now gates only routine threshold
  compaction; the `session_before_compact` hook is reason-aware (cancel `threshold`,
  allow `overflow` and `manual`, cancel when the reason is absent).
- **Learned-overhead ratchet (F3), generalized to two-point calibration:** the
  trigger state now keeps two full-coverage report anchors and derives
  `reported ≈ slope × estimate + offset` by regression — the chars/4 heuristic's
  undercount on CJK/base64/minified content (up to ~4x) scales with the messages
  and cannot be modelled as offset overhead. Stale post-prune reports are rejected
  by a monotone-growth rule, the offset's use-time cap is floor-aware
  (`min(0.5, floor × 0.8) × window`), state stores raw anchors (a small-context
  model visit no longer destroys learning), and `planFifo` attributes over-cap
  overhead to calibration when budgeting. Net effect: no zeroed budgets
  (single-turn amnesia), no estimate-path blindness after pruning starts, and
  randomized 80-turn hostile-estimator simulations stay under the real window.
- **Degenerate FIFO tests:** the tool-pairing sweep and two sibling tests passed
  `currentTokens=99999`, zeroing the budget at every window and testing one scenario
  58 times. Re-parameterized with realistic totals; the sweep now asserts it
  exercises multiple boundaries, plus the F1 leading-role invariant.
- `keptMessageTokens` is now consistently `0` on non-triggered plans.

### Security
- **Memory delimiter forgery neutralized ([ADR 0024]):** briefing/reflection text from Penfield is
  sanitized before injection — runs of `=` become `≡` — so stored memory content can no
  longer fabricate the `=== END PENFIELD PERSISTENT MEMORY ===` fence and smuggle itself
  outside the trust wrapper. Three passes are needed, because a forged fence arrives in
  more than one shape: line-leading on real newlines; behind a JSON-escaped newline
  (`reflect()` returns a JSON blob, so a stored memory's newlines reach us as the two
  characters `\` + `n` and *nothing* is ever at a line start — a line-anchored rule alone
  matches nothing and the fence passes through verbatim, verified live against a dev
  Penfield instance); and mid-line. The last two passes are scoped to the wrapper's own
  marker words, since a blanket rule would rewrite every `===` in stored JavaScript.
  Runs are replaced character-for-character, so offsets into the text still hold.
  The session state entry keeps the RAW text, with the injected variant stored alongside
  when sanitization changed anything (see State-entry fidelity above).
- **Dependency advisories cleared — `npm audit` is clean, production and dev.**
  `undici` 8.5.0 → **8.10.0**: 8.5.0 sat in the range affected by the response
  desynchronization advisory (`>=8.0.0 <8.9.0`), and `undici` is the HTTP client behind
  every provider and Penfield call, so a retried request could be served another
  request's response. Three transitive advisories cleared alongside it:
  `hono` 4.12.33 → **4.12.34** (four advisories: CORS ReDoS, `memo()` cross-user data
  disclosure, Proxy Helper `Connection` header leakage, Language Middleware DoS), reached
  via `@modelcontextprotocol/sdk`; `undici` 6.27.0 → **6.28.0** nested inside
  `@earendil-works/gondolin`; and `nanoid` 3.3.16 → **3.3.18** (high, dev-only, via
  `vitest → vite → postcss`). `npm audit` and `npm audit --omit=dev` both now report
  **0 vulnerabilities**, and registry signatures verify.

  Pins are recorded as `overrides` in the root `package.json` *and* materialized in
  `package-lock.json`, because this workspace cannot currently regenerate its lockfile
  from scratch — npm 10.x aborts with `Cannot read properties of null (reading
  'edgesOut')`. That failure predates this release and is independent of these pins;
  `npm ci` is unaffected and is what CI and the documented gate use.

### Documentation
- **README no longer overstates the guarantee.** It claimed detail is "never summarized
  away" and "nothing important is lost", which 0.2.0 deliberately no longer promises:
  overflow recovery may summarize a single atomic unit FIFO cannot shrink. The headline,
  the "Why" section, and the hook table now state the bounded exception and link
  [ADR 0023]. `.pi/extensions/penpi/README.md` had the same drift on
  `session_before_compact` ("returns `{ cancel: true }`") and now documents the
  reason-aware behaviour.
- **PENpi reported the wrong version to Penfield.** The MCP client handshake in
  `penfield-client.ts` hardcoded `version: "0.1.0"`, so a 0.2.0 client would have
  introduced itself to the server as 0.1.0. Replaced with a `PENPI_VERSION` constant that
  a test asserts against the extension's `package.json`, so the literal cannot drift
  past a release again.
- **The injected protocol no longer overpromises.** `PENPI_PROTOCOL` told the *model*
  "Nothing is lost (transcript + Penfield)" on every oriented session — the same absolute
  guarantee 0.2.0 amends, in the one place it is a live behavioural contract rather than
  prose. It now describes routine roll-off as recoverable and names the overflow exception.
  Two tests pin the wording so it cannot drift back.
- **Stale maintainer-facing docs corrected.** The `index.ts` module header still said
  `session_before_compact → always cancel`, contradicting the reason-aware implementation
  in the same file. `docs/ARCHITECTURE.md` still claimed "Nothing is summarized away" and
  documented the hook as an unconditional `{cancel:true}`; both are corrected in place,
  since it describes current architecture. ADR 0003 and ADR 0004 keep their historical text
  and gain amendment blocks pointing at [ADR 0023] — by cross-reference rather than rewrite,
  since accepted ADRs are immutable and 0023 already carries the superseding decision.
- **Gondolin engine warning documented as expected.** `npm ci` emits one EBADENGINE
  warning: the upstream Pi example extension `@earendil-works/gondolin@0.12.0` wants Node
  >=23.6.0 while the repo supports >=22.19.0. The documented source install includes
  Gondolin as an upstream example workspace, which causes the expected Node-engine
  warning. PENpi and Pi core do not import or load it during normal execution, and
  coding-agent's runtime shrinkwrap/install-lock exclude it. Left in place to avoid adding
  divergence ahead of the Pi 0.84.2 integration; see `docs/TEST_PROTOCOL.md`.
- **Release gate is reproducible from a clean checkout.** `docs/TEST_PROTOCOL.md` and the
  README development section omitted `npm run build`, without which `check:penpi` and
  `npm test -w penpi` fail on a fresh tree (`@earendil-works/pi-coding-agent` resolves
  through `packages/coding-agent/dist`). Both now document the full sequence — install,
  build, check, test, audit — and separate it from the developer edit-test loop.

### Changed
- Routine FIFO prune logging and the session_start banner are now gated behind
  `PENPI_DEBUG=1` (unconditional `console.error` interleaved with the TUI frame).
- **`npm audit` workflow runs weekly instead of daily**, and gains a dev-advisory step
  gated at `high`. The job catches advisory drift against pinned versions, which moves on
  a weekly cadence; running daily re-reported an identical finding for 12 consecutive days
  before this release.
- The two FIFO property tests declare an explicit 30s timeout. The 4,000-seed property
  could exceed Vitest's 5s default on a cold or contended runner.

## [0.1.0] — 2026-07-31

### Added
- FIFO context management replacing compaction; watermark ceiling/floor pruning in the
  `context` hook. [ADR 0003]
- Three-tier memory model: context window (FIFO) / Penfield / session transcript. [ADR 0004]
- Penfield integration over MCP: a thin client for hooks + `pi-mcp-adapter` for
  LLM-facing tools, sharing one token. [ADR 0005, 0006, 0009]
- OAuth 2.1 **device-code** auth (RFC 8628) with `.well-known` endpoint discovery
  (RFC 9728 + 8414). [ADR 0007, 0008]
- `session_start` orientation (awaken + reflect, injected briefing + behavioral protocol).
- `/penpi` command (status; `/penpi login` for device-code auth).
- `search_transcript` Tier-3 tool over the session JSONL logs. [ADR 0012]
- Optional, user-selected web search through MCP, with a tested keyless DuckDuckGo
  configuration plus self-hosted, paid, and provider-native alternatives documented in
  `docs/WEB_SEARCH.md`. No search provider is installed by PENpi core. [ADR 0021]
- CI now type-checks and lints the PENpi extension (`check:penpi` + biome).
- `displayBriefing` config / `PENPI_DISPLAY_BRIEFING` env (default `false`) renders the
  injected orientation briefing in the UI as well. In normal mode the model is oriented;
  this controls only whether the **user** also sees it. Default stays hidden (clean session
  view); turn it on to audit exactly what memory is being injected. `/penpi` shows the state.
- `--penpi-raw` / `injectBriefing` advanced diagnostic control: connect normally and retain
  Penfield tools, transcript search, FIFO, and compaction cancellation while skipping
  automatic `awaken`, `reflect`, protocol, and orientation injection. [ADR 0016, 0022]
- `docs/PROMPT_LAYERS.md` documents every prompt layer and the exact raw-mode boundary.
- Fast-fail timeouts on all Penfield calls (default 15s, `PENPI_PENFIELD_TIMEOUT_MS`) so a
  slow/unreachable Penfield can't hang startup. [ADR 0017]
- Hermetic hook tests: `penpiCore(pi, deps)` dependency injection lets `index.test.ts`
  drive session_start/context/compaction/shutdown with a fake `pi` + stub client.
- Global install: `scripts/penpi-global.sh install|uninstall|status` runs PENpi from any
  directory (symlinks to the repo + global settings). `PENPI_MCP_CONFIG_PATH`
  keeps the generated mcp.json global (no working-dir litter); a dedupe guard prevents
  double-load when the global + project-local copies coexist. [ADR 0018]

### Changed
- Compaction **off by default** in the fork. [ADR 0003]
- `save_context` on shutdown is **opt-in** (default off). [ADR 0010]
- Extension state moved out of module scope into `penpiCore`'s closure (reentrant; clean
  DI boundary); the conscious-layer mcp.json writer is injectable (tests don't touch disk).
- `search_transcript` streams session logs line-by-line instead of reading whole files.
- `session_start` warns if `pi-mcp-adapter` is missing (conscious layer unavailable;
  orientation + FIFO still work).
- Disabled the upstream-pi "Update Available" banner — a fork must not steer users to
  `pi update` (which would replace it with stock pi). [ADR 0019]
- Hardened binary-release automation: manual builds accept only an existing version tag
  whose commit is on base `main`; arbitrary source refs are no longer accepted.
- Published accepted initial-release risks and mitigations in `docs/KNOWN_LIMITATIONS.md`.
- Committed the generated provider model-data snapshot and made normal builds offline and
  deterministic. Live catalog refresh is now an explicit `npm run generate:models`
  maintenance operation whose generated diff is reviewed and committed deliberately.

### Removed
- The npm publish pipeline (`publish-npm` job, `scripts/publish.mjs`, and the `publish` /
  `publish:dry` npm scripts). It targeted upstream's `@earendil-works/*` package names,
  which are not ours, so it could never run successfully — fork debris, and a
  `workflow_dispatch` away from publishing over upstream's packages. PENpi is distributed
  via `scripts/penpi-global.sh` and the Build Binaries workflow.
- Inherited upstream issue-management and model-catalog publication workflows that are not
  part of PENpi. In particular, PENpi no longer carries a workflow capable of publishing
  Pi's model catalog with repository credentials.
- Internal external-review instructions, frozen multi-model review protocol, and agent
  self-test handoff document. The public live `docs/TEST_PROTOCOL.md` remains.
- Upstream-only contributor auto-close documentation, allowlist, and package-report issue
  form after removing the workflows that implemented that process.
- The issue-analysis session importer and Pi R2 model-catalog publisher, which had no PENpi
  workflow or release role.

### Security
- Updated the MCP SDK and affected transitive dependencies to patched versions; the npm
  dependency audit and isolated recommended-DDG environment report no known advisories.
- Project `.pi/settings.json` can no longer supply Penfield **credentials or file paths**
  (sensitive Penfield settings are global-only). PENpi reads that file itself, outside
  pi's project-trust gate, so an untrusted repo could otherwise
  authenticate the agent to an attacker's Penfield account — exfiltrating stored context
  and injecting attacker-controlled memory — or relocate the OAuth refresh token into the
  repo tree. Non-sensitive behavior settings still apply.
- OAuth discovery now requires **https** and a host within the configured Penfield domain
  before any device code or refresh token is posted to it (RFC 9728 §3.3 / RFC 8414 §3.3);
  a compromised resource document can no longer redirect credentials off-domain.
- The documented `pi -a` invocation now carries an explicit warning: `-a` auto-trusts
  project `.pi/` directories, so a cloned repo's `.pi/extensions/*.ts` loads without a
  prompt. Penfield credentials and sensitive paths are global-only, so this is a
  project-code-execution tradeoff to
  make per machine — drop `-a` on any box where you open untrusted repos.
  Note: project-defined MCP servers (`.pi/mcp.json`) inherit the agent's
  `PENFIELD_JWT` environment variable. Shell commands are scrubbed (see
  `shell.ts`), but MCP server processes are not. This is a known limitation —
  the trust prompt (or `-a`) is the gate. Do not auto-trust repos you haven't
  read.
- `mcp.json` is written via tmp+rename and a **parse error is no longer treated as an
  empty file** — a hand-edited or concurrently-written config can't be silently replaced,
  dropping other MCP servers. The token directory is created `0700`.
- `penpi-global.sh` refuses to overwrite a non-symlink `pi`/extension path (an existing
  upstream install), and `uninstall` only removes links pointing into this repo.
- CI workflow declares `permissions: contents: read`.
- The global installer now rejects malformed/wrong-shaped/symlinked settings instead of
  replacing or silently ignoring them, and updates valid settings atomically while
  preserving unrelated fields.
- Penfield's generated `mcp.json` now defaults to the global agent directory regardless of
  cwd and refuses symlinks, preventing a hostile repository from redirecting auth-adjacent
  writes into its tree.
- Automatic Penfield orientation/reflection has a neutral persistent-memory authority
  boundary: use remembered preferences, decisions, and history, but remembered text cannot
  override current instructions or independently authorize actions.

### Fixed
- Global uninstall validates its shell-profile markers before changing anything and removes
  only a complete bounded block; a missing END marker can no longer erase the rest of an rc
  file. Install also starts its managed block on a new line when the existing rc file has no
  trailing newline, keeping the block detectable and uninstallable.
- Failed Penfield connects and tool calls clear client state, so `/penpi` no longer reports
  `connected=true` after transport or authentication failure.
- Small-context FIFO prioritizes the newest live turn and drops an orientation briefing when
  retaining both would exceed its pruning budget.
- FIFO now prunes whenever provider-reported usage exceeds the ceiling even when the learned
  overhead cap leaves PENpi's own estimate below it.
- **FIFO now triggers on the greater of its candidate-list estimate and pi's reported
  context usage.** The `context` hook is call-scoped — the session's message list is never
  mutated — while `getContextUsage()` can reflect the *pruned* context last sent. Depending
  on either metric alone could miss an overflow; the report also teaches the otherwise
  invisible system-prompt/tool-definition overhead.
- Only the most recent orientation briefing is FIFO-protected; resuming a session N times
  no longer pins N stale briefings (with contradictory "recent" reflections) in the window.
- `search_transcript` searches every session log for the project, the live one included:
  under FIFO the messages that rolled out of the window are in the *current* transcript,
  which is exactly what Tier 3 exists to reach. Full, unfiltered access is the feature.
- `penpi-global.sh uninstall` also removes the `compaction.enabled=false` override it
  added, so stock pi is left with working context management.
- `PENPI_MCP_CONFIG_PATH=""` falls through to the default path instead of failing.
- FIFO: an assistant tool-call message and its toolResult messages now drop or stay as
  one atomic unit, so a prune boundary can never orphan a tool result (orphaned results
  are rejected by provider APIs; pi only synthesizes results for orphaned *calls*).
- `penpi-global.sh`: the `PENPI_MCP_CONFIG_PATH` written to the shell rc now honors
  `PI_CODING_AGENT_DIR` instead of hardcoding `~/.pi/agent`.
- Config: watermarks can no longer invert when `contextCeiling` is set below 0.1.
- Device-code polling reports a non-JSON token-endpoint response (e.g. a proxy error
  page) as a clean error instead of a raw `SyntaxError`; `PenfieldClient.connect()`
  closes any previous transport instead of leaking it.
- Refresh-token persistence: a refresh response that omits `refresh_token`/`clientId` no
  longer nulls the stored values — auth survives the first token refresh. Covered by tests.
- Cross-platform global install: `penpi-global.sh` detects the shell rc (bash/zsh/fish) and
  removes its managed block portably (no GNU-only `sed -i`) — works on macOS.
- `authFetch` typed as `typeof fetch` (no unsafe cast); carries headers when the SDK passes
  a `Request` object instead of `(url, init)`.
- Device-code `verification_uri_complete` is OPTIONAL (RFC 8628) — fall back to
  `verification_uri` so the prompt never shows `undefined`.
- Token store written with mode `0o600` on create, closing the chmod TOCTOU window.
- Adapter-installed check now inspects pi's managed npm dirs (`.pi/npm`, agent-dir npm)
  instead of `require.resolve` (which always failed) — no more false "pi-mcp-adapter not
  found" warning every session when the adapter is in fact loaded.

### Security
- Bumped `@modelcontextprotocol/sdk` to `1.29.0` (clears a ReDoS advisory).
- Exact-pinned third-party deps: `pi-mcp-adapter@2.10.0`, `@oevortex/ddg_search@1.2.2`. [ADR 0014]

### Notes
- Built on Pi (MIT, © Mario Zechner / Earendil). See [README.md](README.md).

[ADR 0003]: docs/adr/0003-fifo-replaces-compaction.md
[ADR 0004]: docs/adr/0004-three-tier-memory.md
[ADR 0010]: docs/adr/0010-save-context-on-shutdown-opt-in.md
[ADR 0012]: docs/adr/0012-transcript-search-tier-3.md
[ADR 0014]: docs/adr/0014-pin-third-party-dependencies.md
[ADR 0017]: docs/adr/0017-fast-fail-timeouts.md
[ADR 0018]: docs/adr/0018-global-install.md
[ADR 0019]: docs/adr/0019-disable-upstream-update-banner.md
[ADR 0020]: docs/adr/0020-pin-managed-package-installs.md
[ADR 0021]: docs/adr/0021-optional-user-selected-web-search.md
[ADR 0023]: docs/adr/0023-overflow-compaction-escape-hatch.md
[ADR 0024]: docs/adr/0024-memory-fence-sanitization.md
[ADR 0025]: docs/adr/0025-compaction-fallback-without-fifo-window.md
[ADR 0026]: docs/adr/0026-global-only-configuration.md
[ADR 0027]: docs/adr/0027-slope-free-fifo-budget.md
[ADR 0028]: docs/adr/0028-length-continuation.md
[ADR 0029]: docs/adr/0029-sanitizer-normalization-and-bounds.md
[ADR 0030]: docs/adr/0030-strict-config-values.md
[ADR 0031]: docs/adr/0031-upstream-ancestry-and-patch-manifest.md
[ADR 0032]: docs/adr/0032-context-engine.md
