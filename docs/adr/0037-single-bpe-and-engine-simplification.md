# 37. Single cached BPE counter and engine simplification

- Status: Accepted
- Date: 2026-11-30
- Supersedes: ADR-0033, ADR-0034, ADR-0035, ADR-0036

## Context

Between 0.5.0 and 0.9.0, PENpi's context engine accumulated two overlapping token-accounting and silent-truncation stacks:

1. **Heuristic character-class estimator and multi-arm floor (`estimator.ts`, ADRs 0033–0035):** character-class `DENSITY` multipliers, a 7-arm `textTokensFloor` with `zlib.deflateRawSync`, run/periodicity scanners, and ~30k lines of sweep fixtures (`claude-counts.txt`, `floor-sweep*`, `reference/{p2,r1}` engines) to patch over estimator over-counting on repetitive text and non-Latin scripts.
2. **Exact-counting subsystem (`0.9.0`, ADR 0036):** a 3,646-line stack comprising a HuggingFace tokenizer downloader, a 768 MB worker thread (`@huggingface/tokenizers`), a 467-line model-to-URL table, a 640-line Jinja chat-template reasoning rule table, and a 581-line shadow HTTP `countapi.ts` uploader (sending up to 4 MB per turn to provider count endpoints with wall-clock `COUNT_WAIT_MS` races).

Maintaining both stacks introduced high memory overhead, runtime network downloads, non-deterministic timing branches, and tens of thousands of lines of code that drifted far from PENpi's two core goals: non-compacting FIFO windowing with verbatim recall, and native Penfield memory.

## Decision

Unify the context engine on **one** simple, offline, deterministic token-accounting primitive and a single-path silent-truncation detector:

1. **Single cached local BPE counter (`estimator.ts`):**
   - Count text with a lazy-loaded `o200k_base` BPE encoder (`js-tiktoken/lite` + `js-tiktoken/ranks/o200k_base`, exact-pinned) using heap-accelerated `O(N log N)` byte-pair merging with a bounded per-piece cache (`16,384` entries) and per-message `WeakMap` cache.
   - Bound single pre-tokenized regex matches at `256` characters (respecting UTF-16 surrogate pairs) so pathological unspaced blobs, base64, and long CJK spans count in milliseconds without event-loop stalls.
   - Reconcile proprietary tokenizers (Claude, Gemini, Grok, GLM, etc.) against provider-reported `usage.input + cacheRead + cacheWrite` via the per-model EMA calibration ratio (`ratioFloor: 0.5`, `ratioCeiling: 6`, Claude initial prior `1.15`).
2. **Remove both superseded stacks in the same release:**
   - Delete `engine/exact.ts`, `engine/countapi.ts`, `engine/tokenizer-worker.mjs`, `engine/tokenizers/*`, and `@huggingface/tokenizers` from `.pi/extensions/penpi/package.json` and `package-lock.json`.
   - Delete `DENSITY`, `textTokensFloor`, `zlib.deflateRawSync`, `claude-counts*`, `floor-sweep*`, `reference/{p2,r1}`, and obsolete `docs/tokenizers.md`.
   - Retire `penpi.tokenizer` and `penpi.countApi` settings with clean startup warnings (preserving settings compatibility).
3. **Single-path silent-truncation detector (`detector.ts`):**
   - Delete `judgeExact`, `EXACT_*`, `TEMPLATE_TOKENS`, `exactTolerance`, and `appendedSlack`.
   - Judge append-only growth deltas directly against the `o200k_base` BPE append count (capping the ratio multiplier at `min(ratioBefore, 1)` so unmeasured server-side prefix overhead cannot trigger false shortfalls), preserving zero-growth strong evidence, marginal-pair detection, exact-repeat detection with same-request guard, provider-switch state parking, chain-ratio naming, and session opt-out via `penpi.silentDetection: "off"`.

## Consequences

- **Net subtraction:** ~50,000 lines deleted across engine code, tokenizer tables, worker harnesses, and sweep ballast, with zero runtime HuggingFace downloads, zero background worker RAM, and zero shadow HTTP count-API requests.
- **Honest accuracy:** Exact for OpenAI `o200k_base` models and close (~0.85–1.25x) for all other modern BPE tokenizers across English, code, JSON, CJK, Cyrillic, and repetitive text, with zero false positives across the honest-provider suites.
- **Simpler operations:** No tokenizer cache directory or offline download failures to troubleshoot; `/penpi doctor` reports the single `local o200k_base BPE` calibration line.
