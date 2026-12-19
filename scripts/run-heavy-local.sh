#!/usr/bin/env bash
# The heavy test runs on a local machine (macOS on Apple Silicon, or Linux), isolated as ./test.sh is, with one
# compact bundle to hand back. Portable bash: it runs on the bash 3.2 macOS ships, and uses no flock, timeout,
# /proc, readlink -f, GNU sed -i or GNU date on macOS.
#
#   scripts/run-heavy-local.sh [--parts engine,honest,e2] [--e2-modes MODE,...] [--workers N] [--out DIR]
#                              [--honest-seeds N] [--engine-files "f1 f2"] [--set NAME=VALUE]...
#
# Parts (default engine,honest,e2):
#   engine    the full engine suite (npm run test:context-engine)
#   honest    the honest test's full run (shipped and claude profiles) on its three corpora,
#             then the Power bar over the shipped profile's parts
#   e2        the release's E2 matrix on v1.4.0, v1.5.0 and v1.5.1 (96 runs each)
#
# --workers N overrides the workers chosen from the machine's cores and memory. --honest-seeds N runs only the
# first N seeds of each corpus's range; --engine-files names engine suite files; --set passes an E2_ or HONEST_
# selection variable (E2_MIXES, E2_MODES, HONEST_MIXES, ...) to the parts. These three are for a short trial
# run; a bundle made with them says so.
#
# Before it starts: the checkout must be clean, Node must be 22, node_modules must be installed (npm ci), the
# packages built (npm run build, which leaves the checkout clean), and the honest and E2 parts need the upstream
# history holding their corpora (a full clone; a shallow one fails).
# Each part runs with env -i, an empty temporary home and no API keys. The tokenizer setup downloads only from
# the npm registry (the lockfile's packages) and huggingface.co (files at pinned revisions, checked by hash).
#
# On Linux, PENPI_HEAVY_LOCK=<file> runs each part under flock on that file, and PENPI_MEMGUARD=<script> under that
# memory guard, when flock and the script are there. The bundle holds no home paths, user names or host names.
set -o pipefail

die() {
	echo "run-heavy-local: $*" >&2
	exit 2
}

esc="$(printf '\033')"
# A log's failures for the bundle: the failing tests and checks, and under each FAIL its first error line. Vitest
# colours its FAIL markers, so the colours come out first.
failures() {
	sed -e "s/$esc\[[0-9;]*m//g" "$1" 2>/dev/null | awk '
		/^ *(FAIL|×) |^not ok / { sub(/^ */, ""); print "    " $0; if (++n >= 12) exit; want = /^ *FAIL /; next }
		want && /Error: / { sub(/^ */, ""); print "      " $0; want = 0 }
	'
}
# --failures <log>: print what the bundle shows of a log's failures, and stop (for its test).
if [ "${1:-}" = --failures ]; then
	failures "$2"
	exit 0
fi

root="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "$root" || die "cannot enter the checkout"

parts="engine,honest,e2"
e2_modes="default"
workers=""
out=""
honest_seeds=""
engine_files=()
sets=()
trial=""
while [ $# -gt 0 ]; do
	case "$1" in
		--parts) parts="$2"; shift 2 ;;
		--e2-modes) e2_modes="$2"; shift 2 ;;
		--workers) workers="$2"; shift 2 ;;
		--out) out="$2"; shift 2 ;;
		--honest-seeds) honest_seeds="$2"; trial="yes"; shift 2 ;;
		--engine-files)
			IFS=' ' read -r -a extra_engine_files <<< "$2"
			if [ "${#extra_engine_files[@]}" -gt 0 ]; then
				engine_files+=("${extra_engine_files[@]}")
			fi
			trial="yes"
			shift 2
			;;
		--set)
			case "$2" in
				E2_OUT=* | E2_SCRATCH=* | E2_FRESH=* | HONEST_OUT=* | HONEST_DETECTION=*) die "--set $2: not a selection variable" ;;
				E2_*=* | HONEST_*=*) sets+=("$2"); trial="yes" ;;
				*) die "--set $2: only E2_ and HONEST_ selection variables" ;;
			esac
			shift 2
			;;
		-h | --help) sed -n '2,28p' "$0"; exit 0 ;;
		*) die "unknown argument $1 (see --help)" ;;
	esac
done
for p in $(echo "$parts" | tr ',' ' '); do
	case "$p" in engine | honest | e2) ;; *) die "unknown part $p (engine, honest, e2)" ;; esac
done
# The E2 runs, one per entry: "<label>:<corpus revision>".
e2_runs=""
for m in $(echo "$e2_modes" | tr ',' ' '); do
	case "$m" in
		default) for r in 4a080252f f9a263655 dd30101cf; do e2_runs="$e2_runs $m:$r"; done ;;
		*) die "unknown E2 mode $m (default)" ;;
	esac
done
has() { case ",$parts," in *",$1,"*) return 0 ;; esac; return 1; }

# ---------------------------------------------------------------- refusals
[ -z "$(git status --porcelain --untracked-files=normal)" ] || die "the checkout is not clean; commit or stash first"
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)" || die "node not found"
[ "$node_major" = 22 ] || die "Node $(node -v) found; these runs need Node 22"
[ -d node_modules ] || die "node_modules is missing; run npm ci first"
# The workspace packages resolve to their built entries (main, ./dist/index.js); fail if missing or older than src/.
unbuilt="$(node -e '
	const fs = require("fs"), path = require("path");
	function newestMtime(dir) {
		let max = 0;
		for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, ent.name);
			if (ent.isDirectory()) max = Math.max(max, newestMtime(p));
			else if (ent.isFile() && /\.(ts|tsx|js|mjs|json)$/.test(ent.name)) max = Math.max(max, fs.statSync(p).mtimeMs);
		}
		return max;
	}
	for (const d of fs.readdirSync("packages")) {
		const file = path.join("packages", d, "package.json");
		if (!fs.existsSync(file)) continue;
		const main = JSON.parse(fs.readFileSync(file, "utf8")).main;
		if (!main) continue;
		const distMain = path.join("packages", d, main);
		if (!fs.existsSync(distMain)) { console.log(distMain + " (missing)"); continue; }
		const srcDir = path.join("packages", d, "src");
		if (fs.existsSync(srcDir) && newestMtime(srcDir) > fs.statSync(distMain).mtimeMs + 1000)
			console.log(distMain + " (stale)");
	}' 2>/dev/null)"
[ -z "$unbuilt" ] || die "the packages aren't built cleanly ($(echo "$unbuilt" | head -1)); run npm run build first"
commit="$(git rev-parse HEAD)"
# The honest test's corpora, one per seed range: upstream Pi v1.4.0, v1.5.0 and v1.5.1 (v1.6.0 is held out).
honest_corpora="4a080252f:0-16 f9a263655:17-33 dd30101cf:34-49"
need_rev() {
	git cat-file -e "$1^{commit}" 2>/dev/null ||
		die "the $2 part reads its corpus from upstream commit $1, which this checkout doesn't hold. It needs the full history: clone without --depth, or run git fetch --unshallow"
}
if has honest; then for c in $honest_corpora; do need_rev "${c%%:*}" honest; done; fi
if has e2; then for r in $e2_runs; do need_rev "${r#*:}" e2; done; fi

# ---------------------------------------------------------------- the machine
os="$(uname -s)"
cores="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)"
if [ "$os" = Darwin ]; then
	mem_kb=$(($(sysctl -n hw.memsize) / 1024))
	cpu="$(sysctl -n machdep.cpu.brand_string 2>/dev/null || uname -m)"
	os_name="macOS $(sw_vers -productVersion 2>/dev/null)"
else
	mem_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
	cpu="$(awk -F': ' '/^model name/ {print $2; exit}' /proc/cpuinfo)"
	os_name="$os $(uname -r)"
fi
mem_gb=$((mem_kb / 1048576))
if [ -z "$workers" ]; then
	# A worker holds a Pi session and up to two tokenizers: about 2 GB each, and one core left free.
	workers=$((cores - 1))
	[ $((mem_gb / 2)) -lt "$workers" ] && workers=$((mem_gb / 2))
	[ "$workers" -ge 1 ] || workers=1
fi
case "$workers" in *[!0-9]* | "") die "--workers needs a number" ;; esac

stamp="$(date +%Y%m%d-%H%M%S)"
[ -n "$out" ] || out="$root/.cache/heavy/${commit:0:12}-$stamp"
mkdir -p "$out" || die "cannot create $out"
out="$(cd "$out" && pwd -P)"

# ---------------------------------------------------------------- isolation, as ./test.sh does
work="$(mktemp -d "${TMPDIR:-/tmp}/penpi-heavy.XXXXXX")" || die "mktemp failed"
work="$(cd "$work" && pwd -P)"
mkdir -p "$work/home/.config" "$work/tmp" "$work/cache/npm"
trap 'rm -rf "$work"' EXIT
iso=(
	"PATH=$PATH"
	"HOME=$work/home"
	"USERPROFILE=$work/home"
	"TMPDIR=$work/tmp"
	"TMP=$work/tmp"
	"TEMP=$work/tmp"
	"XDG_CONFIG_HOME=$work/home/.config"
	"XDG_CACHE_HOME=$work/cache"
	"LANG=C"
	"LC_ALL=C"
	"TZ=UTC"
	"GIT_CONFIG_NOSYSTEM=1"
	"GIT_CONFIG_GLOBAL=/dev/null"
	"GIT_TERMINAL_PROMPT=0"
	"NPM_CONFIG_CACHE=$work/cache/npm"
	"PI_NO_LOCAL_LLM=1"
	"AWS_EC2_METADATA_DISABLED=true"
)
[ -z "${NODE_EXTRA_CA_CERTS:-}" ] || iso+=("NODE_EXTRA_CA_CERTS=$NODE_EXTRA_CA_CERTS")

wrap=()
if [ -n "${PENPI_HEAVY_LOCK:-}" ] && command -v flock >/dev/null 2>&1; then wrap+=(flock "$PENPI_HEAVY_LOCK"); fi
if [ -n "${PENPI_MEMGUARD:-}" ] && [ -x "$PENPI_MEMGUARD" ]; then wrap+=("$PENPI_MEMGUARD"); fi

results="$out/results.txt"
: >"$results"
# step <name> <log> <dir> <command...>: one step, isolated; appends "name<TAB>rc<TAB>seconds" to the results.
step() {
	name="$1"; log="$2"; dir="$3"; shift 3
	echo "run-heavy-local: $name ($(date +%H:%M:%S))"
	started=$(date +%s)
	(cd "$dir" && ${wrap[@]+"${wrap[@]}"} env -i "${iso[@]}" ${sets[@]+"${sets[@]}"} "$@") >"$log" 2>&1
	rc=$?
	printf '%s\t%s\t%s\n' "$name" "$rc" $(($(date +%s) - started)) >>"$results"
	return $rc
}

cd "$root" || exit 2
step setup "$out/setup.log" "$root" npm run setup:tokenizers
setup_rc=$?
pkg="$root/packages/coding-agent"
engine_sha="$(node packages/coding-agent/test/suite/context-engine-e2/snapshot-engine.ts "$root/.pi/extensions/penpi/engine/index.ts" | cut -f1)"

if [ "$setup_rc" = 0 ]; then
	if has engine; then
		step engine "$out/engine.log" "$pkg" npx vitest --run --config test/suite/context-engine/vitest.config.ts \
			--maxWorkers="$workers" ${engine_files[@]+"${engine_files[@]}"}
	fi
	if has honest; then
		for profile in shipped claude; do
			p="$profile"
			[ "$p" = shipped ] && p=""
			for c in $honest_corpora; do
				rev="${c%%:*}"
				seeds="${c#*:}"
				if [ -n "$honest_seeds" ]; then
					from="${seeds%-*}"
					seeds="$from-$((from + honest_seeds - 1))"
				fi
				step "honest $profile $rev $seeds" "$out/honest-$profile-$rev.log" "$pkg" \
					HONEST_DETECTION=1 HONEST_PROFILE="$p" HONEST_SEEDS="$seeds" E2_CORPUS_REV="$rev" \
					HONEST_OUT="$out/honest-$profile/$rev" \
					npx vitest --run --config test/suite/context-engine/vitest.config.ts \
					test/suite/context-engine/v090-honest-detection.test.ts
			done
		done
		if [ -z "$honest_seeds" ]; then
			step "honest Power, summed" "$out/honest-power.log" "$pkg" HONEST_POWER_SUM=1 HONEST_OUT="$out/honest-shipped" \
				npx vitest --run --config test/suite/context-engine/vitest.config.ts \
				test/suite/context-engine/v090-honest-detection.test.ts
		fi
	fi
	if has e2; then
		for r in $e2_runs; do
			set_name="${r%%:*}"
			rev="${r#*:}"
			step "e2 $set_name $rev" "$out/e2-$set_name-$rev.log" "$pkg" E2_SKIP_SETUP=1 E2_WORKERS="$workers" \
				E2_CORPUS_REV="$rev" E2_OUT="$out/e2-$set_name-$rev" \
				test/suite/context-engine-e2/run-e2.sh
		done
	fi
fi

# ---------------------------------------------------------------- the bundle
bundle="$out/bundle.md"
user="$(id -un 2>/dev/null)"
host="$(uname -n 2>/dev/null)"
host_short="${host%%.*}"
# A name under three characters would match inside ordinary words; such a name isn't scrubbed.
[ ${#user} -ge 3 ] || user=""
[ ${#host} -ge 3 ] || host=""
[ ${#host_short} -ge 3 ] || host_short=""
# Terminal colours out; home paths, the checkout's path, the temp folder, user and host names (whole words) as placeholders.
scrub() {
	S_WORK="$work" S_OUT="$out" S_ROOT="$root" S_HOME="$HOME" S_USER="$user" S_HOST="$host" S_HOST_SHORT="$host_short" node -e '
		const fs = require("fs");
		let s = fs.readFileSync(0, "utf8").replace(/\x1b\[[0-9;]*m/g, "");
		const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		for (const [val, rep] of [
			[process.env.S_WORK, "<temp>"],
			[process.env.S_OUT, "<out>"],
			[process.env.S_ROOT, "<checkout>"],
			[process.env.S_HOME, "~"],
		]) if (val) s = s.split(val).join(rep);
		for (const [val, rep] of [
			[process.env.S_USER, "<user>"],
			[process.env.S_HOST, "<host>"],
			[process.env.S_HOST_SHORT, "<host>"],
		]) if (val) s = s.replace(new RegExp(`(?<![A-Za-z0-9_])${esc(val)}(?![A-Za-z0-9_])`, "g"), rep);
		process.stdout.write(s);
	'
}
{
	echo "# PENpi heavy local run"
	echo
	echo "- commit: $commit"
	echo "- engine files: sha256 $engine_sha"
	echo "- machine: $os_name, $(uname -m), $cpu, $cores cores, $mem_gb GB"
	echo "- Node: $(node -v); workers: $workers"
	has e2 && echo "- E2 modes: $e2_modes"
	engine_files_str=""
	[ "${#engine_files[@]}" -eq 0 ] || engine_files_str="${engine_files[*]}"
	sets_str=""
	[ "${#sets[@]}" -eq 0 ] || sets_str="${sets[*]}"
	echo "- parts: $parts$([ -n "$trial" ] && echo " (a trial selection:${honest_seeds:+ honest seeds $honest_seeds a corpus;}${engine_files_str:+ engine files $engine_files_str;}${sets_str:+ set $sets_str})")"
	echo "- started: $stamp"
	echo
	echo "| step | result | time |"
	echo "|---|---|---|"
	while IFS="$(printf '\t')" read -r name rc secs; do
		echo "| $name | $([ "$rc" = 0 ] && echo pass || echo "**fail** (exit $rc)") | ${secs} s |"
	done <"$results"
	echo
	for log in "$out"/*.log; do
		[ -f "$log" ] || continue
		tail="$(grep -aE 'Test Files |Tests |^# (pass|fail)|Power: ' "$log" | tail -4 | sed -e 's/^ *//')"
		f="$(failures "$log")"
		[ -n "$tail$f" ] || continue
		echo "**$(basename "$log" .log):** $(echo "$tail" | tr '\n' ';' | sed -e 's/;$//' -e 's/;/; /g')"
		[ -z "$f" ] || { echo; echo "$f"; }
		echo
	done
	for dir in "$out"/e2-*; do
		d="$(basename "$dir")"
		[ -f "$out/$d/summary.json" ] || continue
		echo "## E2 (${d#e2-})"
		echo
		grep -aE '^- (runs|counting path):' "$out/$d/summary.md" | head -2
		echo
		node -e '
			const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
			const silent = (s.runs ?? []).filter((r) => r.silent);
			if (silent.length) {
				console.log("| silent run | verdict | truncated | lag |");
				console.log("|---|---|---|---|");
				for (const r of silent)
					console.log(`| ${r.id} | ${r.verdict} | ${r.silent.truncated ?? "-"} | ${r.silent.lagToDetection ?? "undetected"} |`);
			}
			const fails = (s.runs ?? []).filter((r) => r.verdict !== "PASS").map((r) => r.id);
			if (fails.length) console.log(`\nNot passing: ${fails.join(", ")}`);
		' "$out/$d/summary.json"
		echo
	done
} | scrub >"$bundle"
echo "run-heavy-local: bundle $bundle"
awk -F'\t' '$2 != 0 { bad = 1 } END { exit bad }' "$results"
