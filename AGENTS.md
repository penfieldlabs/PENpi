# AGENTS.md — PENpi

Engineering rules for humans and AI agents working on PENpi. PENpi is a fork of [Pi](README.pi.md): Pi's upstream rules remain in [AGENTS.pi.md](AGENTS.pi.md) for `packages/**`, while this file governs PENpi as a whole and takes precedence wherever they conflict.

## What PENpi Is
A non-compacting FIFO context engine, silent-truncation detector, `context_search` / `context_recall` pager, and Penfield MCP memory integration living in `.pi/extensions/penpi/`, paired with a strictly bounded set of host defaults tracked in `docs/UPSTREAM_PATCHES.txt`. Preserve `LICENSE`, `README.pi.md`, and upstream Pi attribution. Never credit or name AI models, assistants, or vendors as authors, designers, or reviewers in docs, comments, commit messages, or git trailers (`Co-Authored-By`, etc.).

## Verification Loops & Commands
Scale verification to the blast radius of your edit:
- **Targeted inner loop (~1–2 s):**
  `npx vitest run <path/to/file.test.ts>` and `npm run check:penpi` (`tsc -p .pi/extensions/penpi/tsconfig.json`)
  Keep single-file unit runs fast, portable, and offline—do not trigger full-monorepo builds or multi-thousand-case corpus sweeps during inner-loop iteration.
- **Fast PENpi local gate (< 1–2 min):**
  `npm run setup:tokenizers` (once on a fresh clone), then `npm run check` (Biome, pinned-deps, lockfile, `docs/UPSTREAM_PATCHES.txt`, `tsc`, `check:penpi`, browser smoke when staged) and `npm run test:penpi`. Run `check` and `test:penpi` on every PENpi change.
- **Full monorepo suite (before merge when `packages/**` or shared config changes, and in CI):**
  `npm test`
- **Live API, OAuth & eval suites (strictly opt-in):**
  Default test runs (`npm run test:penpi`, `npm test`, `vitest`) must be **zero-cost and network-blackholed** (pointing outbound proxy variables at a dead local port in `test.sh`), and must **never** read, refresh, or overwrite `~/.pi/agent/auth.json`, hit live LLM providers, or call Penfield servers unless `PI_LIVE_E2E=1` (`npm run test:live` or `npm run eval`) is explicitly set. User session logs and transcripts are strictly **read-only** in dev and tests.

---

## Safety, Spend & Boundary Invariants (Non-Negotiable)

1. **Fail-closed on credentials, API spend, and memory fences:**
   - Secrets and tokens never enter git (stored outside the repo, mode `0600`, zero host/local user paths in tracked files or summaries).
   - Idle/background features that spend user credits without a user turn (`cacheWarming` defaulting to `"off"`, documented in release notes so users who want idle cache keepalives can opt into `"idle"`) and redundant `agent_end` Penfield syncs on zero-delta turns must not spend tokens unprompted.
   - Hidden prompt layers (`hiddenCustomTypes`: `penpi-briefing`, Penfield memory blocks) and sanitization fences (`ADR 0024`, `ADR 0029`) must hold identically across **both** `context_search` and `context_recall`—never leak unfenced prompt state through a sibling tool path.
2. **Keep the upstream fork footprint minimal:**
   - Implement PENpi behavior inside `.pi/extensions/penpi/` first. Touch `packages/**` only when no extension hook can express the contract, record every modified upstream file in `docs/UPSTREAM_PATCHES.txt`, and delete fork-only patches in the same PR when upstream absorbs equivalent support.

---

## Core Engineering Standards

### 1. Right Primitives — Zero Heuristic Rabbit Holes
- **Honest token accounting & complete wire serialization:** Use the exact local tokenizer where public (e.g., OpenAI `o200k_base`), or a single cached local stand-in BPE tokenizer (keyed by `entry.id`) with a measured per-provider ratio where the vendor's tokenizer is proprietary (Claude, Gemini, Grok), reconciled against provider-reported usage when responses return. **Never** stack per-content-type regex rules, character-run heuristics, periodicity scanners, ReDoS-prone patterns, or growing exception tables (`estimator.ts` / `detector.ts`). Explicitly model every active Pi wire converter (`openai-completions`, `openai-responses`, `anthropic-messages`, `bedrock-converse-stream`, Gemini) in `serializer.ts`.
- **Complete session-entry contracts:** Every session entry type that contributes or holds user-visible execution output (including `bashExecution` and tool call/result pairs) must be handled consistently across planning, eviction, `context_search`, and `context_recall`.
- **Subtract in the same PR:** When replacing an internal heuristic, fallback branch, or dead test harness, **delete the superseded code in the same PR** while keeping persisted user settings and session JSONL compatibility intact (or cleanly migrated). Dead code kept alive only by tests is a bug.

### 2. Honor the ADR Commitment — Without Paperwork Drag
- **Decisions get ADRs:** Record genuine architectural, protocol, and behavioral choices in short, clear ADRs under `docs/adr/` ([ADR 0001](docs/adr/0001-record-architecture-decisions.md)). Read `docs.penfield.app` and upstream specs before making protocol claims; discover endpoints rather than hardcoding ([ADR 0008](docs/adr/0008-oauth-endpoint-discovery.md)).
- **Supersede cleanly:** Do not stack multi-round amendment logs onto old ADRs or hash-lock markdown files; git history preserves prior versions. When a design changes, write a concise new ADR and mark the old one `Superseded by ADR-XXXX`.
- **Present-tense code comments:** Comments explain current invariants and *why* they exist—never write inline changelogs citing past release gates, candidate runs, or review rounds (e.g., no `// 0.6.1 gate candidate s10`).

### 3. Code & Test Hygiene
- **Erasable TypeScript only:** No `enum`, `namespace`, parameter properties, or `import =`; avoid `any`; match repo formatting (tabs, width 120).
- **Pin external dependencies exactly** ([ADR 0014](docs/adr/0014-pin-third-party-dependencies.md)) and bump consciously.
- Fold regression cases (`*_gh<N>`) cleanly into the relevant package or extension test file—never commit one-off live API sweep scripts or hardcoded install-path token assertions.

### 4. Push Back Before Building Complexity
- If a review request or edge case pushes toward a multi-hundred-line heuristic workaround, an uncached per-turn cost, or deeper divergence from upstream Pi, **push back directly with concrete evidence before writing code**.
