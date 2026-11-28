#!/usr/bin/env bash
# E2 in one command: tokenizer setup, engine snapshot, self-test + the full matrix
# (4 mixes x 2 tokenizers x 3 windows x {reject, silent-front, silent-messages, reasoning} = 96 runs; P3 added
# reasoning, E2_MODES=reject,silent-front,silent-messages gives the 72 runs of r5), summary.
# Exit code 0 only if the self-test passes and every run PASSes (non-zero on any FAIL or error).
#
#   test/suite/context-engine-e2/run-e2.sh                         # the engine PENpi ships (.pi/extensions/penpi/engine)
#   CONTEXT_ENGINE_BASELINE=1 test/suite/context-engine-e2/run-e2.sh   # the frozen first version
#   E2_ENGINE=/path/to/engine/index.ts E2_ENGINE_LABEL=mine test/suite/context-engine-e2/run-e2.sh   # entry file; its
#   relative imports are snapshotted with it
#
# Selection and knobs (see matrix.ts): E2_MIXES E2_TOKENIZERS E2_WINDOWS E2_MODES E2_TURNS E2_SEED
# E2_SILENT_LIMIT E2_ENGINE_OPTIONS E2_PROBE_CONFIRMATIONS; E2_WORKERS (parallel vitest workers, default 2);
# E2_OUT (results directory); E2_SKIP_SETUP=1 (tokenizers already installed); E2_SKIP_SELFTEST=1.
# A retry keeps the runs that passed and reruns only the missing, failed or changed ones (resume.ts says which);
# E2_FRESH=1 starts over.
# E2_SCRATCH (temp files and the sessions' working directory; default /tmp/penpi-e2-scratch, see below).
#
# 0.9.0: E2_SET=<set> runs one mode of the release's E2 (README, "The release's E2"), on the corpus E2_CORPUS_REV names
# (default the e2-corpus: pin). Each set fills in its selections; a variable already set wins.
#   exact                  the engine on the simulator's own tokenizer (E2_EXACT=1, PENPI_TOKENIZER=local), with
#                          planted special-token strings, usage reported split, 2 template tokens a message the engine
#                          doesn't know, and a template that drops earlier turns' reasoning
#   fallback-forced        PENPI_TOKENIZER=estimate: the fallback path
#   mismatch               the engine on GLM-5.3-Flash against an o200k provider (48 runs); no false detection
#   near-qwen              the engine on Qwen 3 against a Qwen 3.8 provider, with planted strings Qwen 3 lacks (48 runs)
#   near-deepseek          the engine on DeepSeek V3.2 against a V4.1-Flash provider, likewise (48 runs)
#   count-claude-exact     Claude's count API, a small variable excess and scattered faults (48 runs)
#   count-claude-constant  Claude's count API, a constant excess beyond the tolerance; the gate must never set (48 runs)
#   count-gemini-flash     Gemini's count API, Flash, exact counts and scattered faults (48 runs)
#   count-gemini-gemini4   Gemini's count API, Gemini 4's signed tool calls and images (48 runs)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
pkg="$(cd "$here/../../.." && pwd)" # packages/coding-agent
started=$(date +%s)

preset() { local name="${1%%=*}"; [ -n "${!name+x}" ] || export "$1"; }
exact_path() { preset E2_EXACT=1; preset PENPI_TOKENIZER=local; }
case "${E2_SET:-}" in
	"") ;;
	exact) exact_path; preset E2_PLANTED=1; preset E2_CACHE_SPLIT=1; preset E2_TEMPLATE_TOKENS=2; preset E2_REASONING_TEMPLATE=drop ;;
	fallback-forced) preset PENPI_TOKENIZER=estimate ;;
	mismatch) exact_path; preset E2_TOKENIZERS=o200k; preset E2_ENGINE_ENTRY=glm5 ;;
	near-qwen) exact_path; preset E2_TOKENIZERS=qwen38; preset E2_ENGINE_ENTRY=qwen3; preset E2_PLANTED=1 ;;
	near-deepseek) exact_path; preset E2_TOKENIZERS=ds-v41; preset E2_ENGINE_ENTRY=ds-v32; preset E2_PLANTED=1 ;;
	count-claude-exact | count-claude-constant | count-gemini-flash | count-gemini-gemini4)
		api="${E2_SET#count-}"; preset E2_COUNT_API="${api%%-*}"; preset E2_COUNT_PROFILE="${api#*-}"
		preset E2_TOKENIZERS=o200k
		[ "$E2_SET" = count-claude-constant ] && preset E2_EXPECT_GATE=never
		;;
	*) echo "E2: unknown E2_SET $E2_SET (see the head of this script)" >&2; exit 3 ;;
esac
[ -n "${E2_SET:-}" ] && preset E2_ENGINE_LABEL="$E2_SET"

# The sessions' working directory is under the scratch path, and Pi puts it in the system prompt, so request sizes
# depend on the path's length (README, Determinism). One fixed path, whatever the checkout's location, keeps runs
# comparable between CI, the gate and any machine. E2_SCRATCH overrides it; keep the same length to compare runs.
# One run at a time per path: the run directories are named after the run, not made unique.
export E2_SCRATCH="${E2_SCRATCH:-/tmp/penpi-e2-scratch}"
mkdir -p "$E2_SCRATCH" || { echo "E2: cannot create $E2_SCRATCH" >&2; exit 3; }
if command -v flock >/dev/null; then
	exec 9>"$E2_SCRATCH/.lock"
	flock -n 9 || { echo "E2: another run is using $E2_SCRATCH; wait, or set E2_SCRATCH to another path" >&2; exit 3; }
fi

if [ "${E2_SKIP_SETUP:-0}" != 1 ]; then
	"$here/setup-tokenizers.sh" || { echo "E2: tokenizer setup failed" >&2; exit 3; }
fi
# The near-mismatch sets' four tokenizer files, from their pinned revisions (fetch-cousins.ts), whatever E2_SKIP_SETUP.
case "${E2_SET:-}" in
	near-*) node "$here/fetch-cousins.ts" || { echo "E2: the near-mismatch tokenizer files could not be fetched" >&2; exit 3; } ;;
esac

# Resolve the engine once and snapshot it, so every worker loads the same bytes.
if [ -n "${E2_ENGINE:-}" ]; then
	src="$E2_ENGINE"; label="${E2_ENGINE_LABEL:-custom}"
elif [ "${CONTEXT_ENGINE_BASELINE:-}" = 1 ]; then
	src="${E2_BASELINE_FILE:-$here/../context-engine/reference/r1-context-engine.ts}"; label="${E2_ENGINE_LABEL:-baseline}"
else
	src="$pkg/../../.pi/extensions/penpi/engine/index.ts"; label="${E2_ENGINE_LABEL:-revised}"
fi
[ -f "$src" ] || { echo "E2: engine file $src not found" >&2; exit 3; }
src="$(realpath "$src")"
# The entry file and everything it imports, copied into .engine/<sha12>/ (snapshot-engine.ts).
snapline="$(node "$here/snapshot-engine.ts" "$src")" || { echo "E2: could not snapshot $src" >&2; exit 3; }
IFS=$'\t' read -r sha snapentry nfiles <<<"$snapline"
export E2_ENGINE="$snapentry" E2_ENGINE_LABEL="$label" E2_ENGINE_SOURCE="$src"
out="${E2_OUT:-${E2_OUT_ROOT:-$here/.cache/results}/$label-${sha:0:12}}"
export E2_OUT="$out"
mkdir -p "$out"
node "$here/resume.ts" start "$out" "$sha" || { echo "E2: could not start the attempt in $out" >&2; exit 3; }
E2_RESUME=0
[ -e "$out/.resuming" ] && E2_RESUME=1
export E2_RESUME
echo "E2: engine $label sha256 $sha ($nfiles files, from $src); results in $out; scratch $E2_SCRATCH"

# Expected number of runs for the summary check.
count() { local v="$1" d="$2"; [ -n "$v" ] && echo "$v" | tr ',' '\n' | grep -c . || echo "$d"; }
expect=$(( $(count "${E2_MIXES:-}" 4) * $(count "${E2_TOKENIZERS:-}" 2) * $(count "${E2_WINDOWS:-}" 3) * $(count "${E2_MODES:-}" 4) ))
# The default matrix (no selection, no system section): only there must every known failure's run be present.
default_matrix=0
[ -z "${E2_MIXES:-}${E2_TOKENIZERS:-}${E2_WINDOWS:-}${E2_MODES:-}${E2_SYSTEM_SECTION_TOKENS:-}" ] && default_matrix=1

files=(test/suite/context-engine-e2/e2-coding.e2.ts test/suite/context-engine-e2/e2-research.e2.ts test/suite/context-engine-e2/e2-cjk.e2.ts test/suite/context-engine-e2/e2-data.e2.ts)
[ "${E2_SKIP_SELFTEST:-0}" = 1 ] || files=(test/suite/context-engine-e2/sim.e2.ts "${files[@]}")
cd "$pkg"
npx vitest --run --config test/suite/context-engine-e2/vitest.config.ts "${files[@]}" 2>&1 | tee "$out/vitest.log"
vitest_exit=${PIPESTATUS[0]}
node "$here/resume.ts" report "$out"

E2_EXPECT_RUNS=$expect E2_DEFAULT_MATRIX=$default_matrix node "$here/summarize.mjs" "$out"
summary_exit=$?
elapsed=$(( $(date +%s) - started ))
echo "E2: vitest exit $vitest_exit, summary exit $summary_exit, ${elapsed}s total; engine $label $sha; summary $out/summary.md"
[ "$vitest_exit" = 0 ] && [ "$summary_exit" = 0 ]
