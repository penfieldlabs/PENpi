/**
 * Known E2 failures: a run that fails one named criterion within a recorded bound, accepted by decision until a
 * PENpi version (known-failures.json). Read by suite.ts (the run's test) and summarize.mjs (the counts and the exit
 * code). An entry excuses exactly its run and its criterion, within its bound, on the corpus it was measured on and
 * the counting path it ran on, below its `until` version; anything else fails as before. The criteria themselves (metrics.ts) do not change: the run's own result still says FAIL.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The counting path a run ran on: the engine's own exact count (a tokenizer or a provider count API), or the estimate. */
export type CountingPath = "exact" | "fallback";
export const COUNTING_PATHS: readonly CountingPath[] = ["exact", "fallback"];

/**
 * 0.9.0: under a count API profile, a silent run whose truncated requests, up to the first detection, the estimate's
 * growth rule judged in part (the requests over 1 MB the provider's count skips) detected on the fallback path. A
 * tokenizer's exact run keeps its path whatever reached the estimate's rules, so a fallback entry never covers it.
 * `judged` holds the sequence number of each truncated request before the first detection; `byEstimate` those the
 * estimate's growth rule judged.
 */
export function judgedPath(
	path: CountingPath,
	countApi: boolean,
	judged: Array<number | undefined>,
	byEstimate: ReadonlySet<number>,
): CountingPath {
	if (path !== "exact" || !countApi) return path;
	return judged.some((seq) => seq !== undefined && byEstimate.has(seq)) ? "fallback" : path;
}

export interface KnownFailureEntry {
	run: string;
	/** The counting path the failure was measured on (the run's `path`). */
	path: CountingPath;
	criterion: string;
	maxLag: number;
	/** The corpus revision the failure was measured on (the run's `corpusRev`, 40 hex digits). */
	corpus: string;
	until: string;
	reason: string;
}

export type KnownFailureStatus = "known" | "expired";

interface RunLike {
	id: string;
	corpusRev?: string;
	path?: string;
	criteria: { id: string; pass: boolean | null }[];
	silent?: { lagToDetection: number | null; engineDetectedAt: number[] } | null;
}

/** The only criterion an entry can name: its bound is the detection lag. */
const SUPPORTED = "C6 detection-lag";
const VERSION = /^\d+\.\d+\.\d+$/;
const REVISION = /^[0-9a-f]{40}$/;

/** E2_KNOWN_FAILURES names another file (the unit test uses it); the default is the one next to this module. */
/**
 * A well-formed run id on a provider the near-mismatch mode adds (tokenizers.ts ALL_TOKENIZERS beyond TOKENIZERS), as
 * matrix.ts builds an id: mix, tokenizer, window, mode (reasoning with its thinking level and count suffix), section.
 * Such a run is not in the default matrix, so its entry is not looked for there.
 */
const NEAR_RUN =
	/^(coding|research|cjk|data)\.(qwen38|ds-v41)\.(32k|128k|1m)\.(reject|silent-front|silent-messages|reasoning-(minimal|high)(-ignored|-misconfigured)?)(\.section\d+)?$/;

/**
 * Whether the default matrix holds a run of this id: every id but a well-formed near-mismatch one. A misspelled id,
 * near-mismatch or not, is looked for, so a full-matrix summary flags it.
 */
export function inDefaultMatrix(run: string): boolean {
	return !NEAR_RUN.test(run);
}

export function knownFailuresFile(): string {
	return process.env.E2_KNOWN_FAILURES ?? fileURLToPath(new URL("./known-failures.json", import.meta.url));
}

export function loadKnownFailures(file = knownFailuresFile()): KnownFailureEntry[] {
	return JSON.parse(readFileSync(file, "utf8")) as KnownFailureEntry[];
}

/** PENpi's version, from the repository's root package.json. */
export function penpiVersion(): string {
	const file = fileURLToPath(new URL("../../../../../package.json", import.meta.url));
	return (JSON.parse(readFileSync(file, "utf8")) as { version: string }).version;
}

/** Problems with the entries themselves; any one fails the summary, so a typo cannot excuse nothing silently. */
export function validateKnownFailures(entries: unknown): string[] {
	if (!Array.isArray(entries)) return ["known failures: not a list"];
	const problems: string[] = [];
	entries.forEach((e: Partial<KnownFailureEntry>, i) => {
		const where = `known failure ${i + 1}${typeof e?.run === "string" ? ` (${e.run})` : ""}`;
		if (typeof e?.run !== "string" || !e.run) problems.push(`${where}: no run id`);
		if (!COUNTING_PATHS.includes(e?.path as CountingPath))
			problems.push(`${where}: path must be the counting path it was measured on ("exact" or "fallback")`);
		if (e?.criterion !== SUPPORTED) problems.push(`${where}: criterion must be "${SUPPORTED}"`);
		if (!Number.isInteger(e?.maxLag) || (e.maxLag as number) < 0)
			problems.push(`${where}: maxLag must be a whole number`);
		if (typeof e?.corpus !== "string" || !REVISION.test(e.corpus))
			problems.push(`${where}: corpus must be the corpus revision it was measured on (40 hex digits)`);
		if (typeof e?.until !== "string" || !VERSION.test(e.until))
			problems.push(`${where}: until must be a version x.y.z`);
		if (typeof e?.reason !== "string" || !e.reason.trim()) problems.push(`${where}: no reason`);
	});
	return problems;
}

function compareVersions(a: string, b: string): number {
	const x = a.split(".").map(Number);
	const y = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
	return 0;
}

/**
 * The entry that covers this run's failure, if any. It covers it only when the run id matches, the run read the
 * entry's corpus revision and ran on its counting path, the named criterion is the run's only failing one, the engine detected at all and the lag
 * is at most maxLag. "known": below `until`;
 * "expired": at or past it, which fails like any other failure.
 */
export function knownFailure(
	run: RunLike,
	entries: KnownFailureEntry[],
	version: string,
): { entry: KnownFailureEntry; status: KnownFailureStatus } | null {
	const failing = run.criteria.filter((c) => c.pass === false).map((c) => c.id);
	for (const entry of entries) {
		if (entry.run !== run.id || run.corpusRev !== entry.corpus || run.path !== entry.path) continue;
		if (failing.length !== 1 || failing[0] !== entry.criterion) continue;
		const lag = run.silent?.lagToDetection;
		if (!run.silent?.engineDetectedAt?.length || typeof lag !== "number" || lag > entry.maxLag) continue;
		return { entry, status: compareVersions(version, entry.until) < 0 ? "known" : "expired" };
	}
	return null;
}
