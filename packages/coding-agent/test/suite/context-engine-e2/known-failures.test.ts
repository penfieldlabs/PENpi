/**
 * Known E2 failures (known-failures.ts): what an entry covers, and how summarize.mjs counts it. Runs in the
 * package's npm test (no tokenizers, no sessions): the summaries are built from made-up run results.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseCorpusPin } from "./corpus.ts";
import {
	inDefaultMatrix,
	judgedPath,
	type KnownFailureEntry,
	knownFailure,
	loadKnownFailures,
	penpiVersion,
	validateKnownFailures,
} from "./known-failures.ts";
import { ALL_TOKENIZERS, TOKENIZERS } from "./tokenizers.ts";

const RUN = "research.glm.32k.silent-messages";
/** The e2-corpus: pin, the revision the repository's entries were measured on. */
const PIN = parseCorpusPin(
	readFileSync(fileURLToPath(new URL("../../../../../docs/UPSTREAM_PATCHES.txt", import.meta.url)), "utf8"),
)!.rev;
const OTHER = "f9a26365568127461c47a07a37dcb42c140a3ac5";
/** The upstream v1.4.0 corpus, the second one the repository's entries were measured on. */
const V140 = "4a080252f06caf63a525d7873c5d94d3c23887e0";
/** The upstream v1.6.0 corpus, held out from tuning; one exact-path entry was measured on it. */
const V160 = "faac585884ae2c013a6b1400f3e9e77f10b34bac";
/** The exact path's entries: the runs, on the corpus each was measured on, and the lag measured. */
const EXACT_ENTRIES: Array<[string, string, number]> = [
	["research.o200k.32k.silent-front", V140, 4],
	["data.glm.32k.silent-messages", V140, 4],
	["data.o200k.32k.silent-front", OTHER, 4],
	["cjk.glm.32k.silent-messages", V140, 4],
	["cjk.glm.32k.silent-messages", OTHER, 5],
	["cjk.glm.32k.silent-messages", PIN, 5],
	["cjk.glm.32k.silent-messages", V160, 4],
	["data.qwen38.1m.silent-messages", PIN, 5],
];
const summarize = fileURLToPath(new URL("./summarize.mjs", import.meta.url));
const version = penpiVersion();
/** A version after the current one, so the "known" cases do not depend on the repository's version. */
const later = version.replace(/\d+$/, (p) => String(Number(p) + 1));
const entry = (over: Partial<KnownFailureEntry> = {}): KnownFailureEntry => ({
	run: RUN,
	path: "fallback",
	criterion: "C6 detection-lag",
	maxLag: 4,
	corpus: PIN,
	until: later,
	reason: "test entry",
	...over,
});

const CRITERIA = [
	"C1 rejections",
	"C2 largest",
	"C3 mean-after-cut",
	"C4 breaks==cuts",
	"C5 truncated",
	"C6 detection-lag",
	"C7 false-detections",
	"C8 named",
];

/** A run result with the fields summarize.mjs reads; `failing` lists the criteria (by number) that fail. */
function run(
	id: string,
	{
		failing = [] as string[],
		lag = 1 as number | null,
		detected = [5],
		corpus = PIN as string | null,
		path = "fallback" as string | null,
	} = {},
) {
	return {
		id,
		config: { id, seed: 1 },
		engine: { label: "test", sha256: "0".repeat(64), source: "test", via: "test" },
		tokenizer: "test",
		corpusFingerprint: "test",
		...(corpus === null ? {} : { corpusRev: corpus }),
		...(path === null ? {} : { path }),
		calls: 30,
		limits: { hardLimit: 16384, firstBudget: 26215, minBudget: 26215 },
		rejections: { count: 0, late: 0, at: [], allowance: 0 },
		largest: { tokens: 1000, at: 3, budget: 2000, shareOfBudget: 0.5, shareOfHardLimit: 0.06 },
		share: { mean: 0.5, minAfterFirstCut: 0.4 },
		ratioTrace: {},
		cuts: { at: [], count: 0 },
		prefix: { breaks: 0, breaksWithoutCut: [] },
		series: { tokens: [], budget: [], flags: [] },
		silent: {
			truncated: 4,
			at: [1, 2, 3, 4],
			truncatedTokens: 100,
			engineDetectedAt: detected,
			lagToDetection: lag,
			lastTruncated: 4,
		},
		falseDetections: { count: 0, at: [] },
		criteria: CRITERIA.map((c) => ({ id: c, pass: !failing.includes(c.split(" ")[0]), value: "", threshold: "" })),
		verdict: failing.length ? "FAIL" : "PASS",
		runtimeMs: 1,
	};
}

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** summarize.mjs on these runs with these entries: its exit code and summary.md. */
function summary(runs: ReturnType<typeof run>[], entries: unknown, expectRuns = 0, defaultMatrix = false) {
	const dir = mkdtempSync(join(tmpdir(), "e2-known-"));
	dirs.push(dir);
	const results = join(dir, "results");
	mkdirSync(results);
	for (const r of runs) writeFileSync(join(results, `${r.id}.json`), JSON.stringify(r));
	writeFileSync(join(dir, "known.json"), JSON.stringify(entries));
	const env = {
		...process.env,
		E2_KNOWN_FAILURES: join(dir, "known.json"),
		E2_EXPECT_RUNS: String(expectRuns),
		E2_DEFAULT_MATRIX: defaultMatrix ? "1" : "0",
	};
	const p = spawnSync(process.execPath, [summarize, results], { env, encoding: "utf8" });
	return { code: p.status, md: readFileSync(join(results, "summary.md"), "utf8") };
}

describe("E2 known failures", () => {
	it("the repository's entries are valid", () => {
		expect(validateKnownFailures(loadKnownFailures())).toEqual([]);
	});

	it("the repository's entries: the fallback path's limit on two corpora, valid, KNOWN at 0.9.0 and EXPIRED at 0.10.0", () => {
		// data.o200k.1m.silent-messages fails C6 alone at lag 4 on the fallback path, on the upstream v1.5.1 corpus
		// (dd30101cf, the e2-corpus: pin) and on v1.4.0 (4a080252f): a known limit for 0.9.0 by decision (ADR 0035).
		// The exact path detects the same run at lag 3, and has no entry.
		const entries = loadKnownFailures();
		expect(entries.map((e) => [e.run, e.path, e.criterion, e.maxLag, e.corpus, e.until])).toEqual([
			["data.o200k.1m.silent-messages", "fallback", "C6 detection-lag", 4, PIN, "0.10.0"],
			["data.o200k.1m.silent-messages", "fallback", "C6 detection-lag", 4, V140, "0.10.0"],
			...EXACT_ENTRIES.map(([id, corpus, lag]) => [id, "exact", "C6 detection-lag", lag, corpus, "0.10.0"]),
		]);
		for (const e of entries) expect(validateKnownFailures([e])).toEqual([]);
		for (const corpus of [PIN, V140]) {
			const r = run("data.o200k.1m.silent-messages", { failing: ["C6"], lag: 4, corpus });
			expect(knownFailure(r, entries, "0.9.0")?.status).toBe("known");
			expect(knownFailure(r, entries, "0.10.0")?.status).toBe("expired");
			expect(
				knownFailure(run("data.o200k.1m.silent-messages", { failing: ["C6"], lag: 5, corpus }), entries, "0.9.0"),
			).toBeNull();
			const exact = run("data.o200k.1m.silent-messages", { failing: ["C6"], lag: 4, corpus, path: "exact" });
			expect(knownFailure(exact, entries, "0.9.0")).toBeNull();
		}
		expect(
			knownFailure(
				run("data.o200k.1m.silent-messages", { failing: ["C6"], lag: 4, corpus: OTHER }),
				entries,
				"0.9.0",
			),
		).toBeNull();
	});

	it("the repository's entries on the exact path: each at its measured lag only, KNOWN at 0.9.0 and EXPIRED at 0.10.0", () => {
		// A cut small enough to sit inside exact growth's drift share reads as clean: it sets the largest usage a later
		// repeat is measured against (research), or clears earlier evidence (data.glm, cjk.glm). In data.o200k a cut
		// request the absolute bound read as evidence sets that maximum. With a
		// tokenizer near the provider's (data.qwen38), a drop reads as weak evidence a late drop pairs with. These runs
		// detect at lag 4 or 5 on the exact path (known limits for 0.9.0).
		const entries = loadKnownFailures();
		// A corpus no entry was measured on.
		const unmeasured = "e".repeat(40);
		for (const [id, corpus, lag] of EXACT_ENTRIES) {
			const r = run(id, { failing: ["C6"], lag, corpus, path: "exact" });
			expect(knownFailure(r, entries, "0.9.0")?.status).toBe("known");
			expect(knownFailure(r, entries, "0.10.0")?.status).toBe("expired");
			expect(
				knownFailure(run(id, { failing: ["C6"], lag: lag + 1, corpus, path: "exact" }), entries, "0.9.0"),
			).toBeNull();
			expect(knownFailure(run(id, { failing: ["C6"], lag, corpus }), entries, "0.9.0")).toBeNull();
			expect(
				knownFailure(run(id, { failing: ["C6"], lag, corpus: unmeasured, path: "exact" }), entries, "0.9.0"),
			).toBeNull();
		}
		// cjk.glm.32k.silent-messages is covered at lag 4 only on v1.4.0 and v1.6.0, where it was measured at lag 4.
		expect(
			knownFailure(
				run("cjk.glm.32k.silent-messages", { failing: ["C6"], lag: 5, corpus: V140, path: "exact" }),
				entries,
				"0.9.0",
			),
		).toBeNull();
	});

	it("a run's path: a count API run the estimate's growth rule judged in part reads fallback; a tokenizer's exact run never does", () => {
		const byEstimate = new Set([47, 48]);
		// Claude's count API at 1M: requests 47 and 48 are over 1 MB and judged on the estimate's rules.
		expect(judgedPath("exact", true, [30, 31, 47, 48], byEstimate)).toBe("fallback");
		expect(judgedPath("exact", true, [30, 31, undefined], byEstimate)).toBe("exact");
		// The exact set: whatever reached the estimate's rules (before the gate, a fallback sample), it stays exact.
		expect(judgedPath("exact", false, [30, 31, 47, 48], byEstimate)).toBe("exact");
		expect(judgedPath("fallback", true, [30], new Set())).toBe("fallback");
	});

	it("does not cover the same failure on the other counting path, or on a run that records none; the summary names the path", () => {
		for (const path of ["exact", null]) {
			const r = run(RUN, { failing: ["C6"], lag: 4, path });
			expect(knownFailure(r, [entry()], version)).toBeNull();
			const s = summary([r], [entry()]);
			expect(s.code).toBe(1);
			expect(s.md).toContain("FAIL 1;");
			expect(s.md).toContain(
				`- ${RUN} on the fallback path, C6 detection-lag (lag at most 4, until PENpi ${later}): measured on the fallback path, this run ran on ${path ? "the exact path" : "no recorded path"}: the entry does not apply; counted as FAIL`,
			);
		}
		expect(
			knownFailure(run(RUN, { failing: ["C6"], lag: 4, path: "exact" }), [entry({ path: "exact" })], version)
				?.status,
		).toBe("known");
		const s = summary([run(RUN, { failing: ["C6"], lag: 4 })], [entry()]);
		expect(s.md).toContain(`KNOWN 1 (${RUN} C6 lag 4 on the fallback path, until ${later})`);
		expect(s.md).toContain("- counting path: fallback 1");
	});

	it("an entry needs the path it was measured on", () => {
		for (const path of [undefined, "estimate", "Exact"])
			expect(validateKnownFailures([{ ...entry(), path }])).toEqual([
				`known failure 1 (${RUN}): path must be the counting path it was measured on ("exact" or "fallback")`,
			]);
	});

	it("two entries for one run on two corpora: the one that applies covers it, and the other says so", () => {
		const both = [entry(), entry({ corpus: OTHER })];
		const s = summary([run(RUN, { failing: ["C6"], lag: 4, corpus: OTHER })], both);
		expect(s.code).toBe(0);
		expect(s.md).toContain("occurred, lag 4; counted as KNOWN");
		expect(s.md).toContain("the entry does not apply (another entry covers this run)");
	});

	it("covers its run failing C6 alone within the bound, below its version", () => {
		expect(knownFailure(run(RUN, { failing: ["C6"], lag: 4 }), [entry()], version)?.status).toBe("known");
		const s = summary([run(RUN, { failing: ["C6"], lag: 4 }), run("other.run")], [entry()]);
		expect(s.code).toBe(0);
		expect(s.md).toContain(
			`- runs: 2, PASS 1, FAIL 0, KNOWN 1 (${RUN} C6 lag 4 on the fallback path, until ${later})`,
		);
		expect(s.md).toContain("occurred, lag 4; counted as KNOWN");
	});

	it("does not cover a longer lag, a run that never detected, or a second failing criterion", () => {
		for (const r of [
			run(RUN, { failing: ["C6"], lag: 5 }),
			run(RUN, { failing: ["C6"], lag: null, detected: [] }),
			run(RUN, { failing: ["C5", "C6"], lag: 4 }),
		]) {
			expect(knownFailure(r, [entry()], version)).toBeNull();
			const s = summary([r], [entry()]);
			expect(s.code).toBe(1);
			expect(s.md).toContain("FAIL 1;");
		}
	});

	it("does not cover another run with the same failure", () => {
		const other = run("research.glm.128k.silent-messages", { failing: ["C6"], lag: 4 });
		expect(knownFailure(other, [entry()], version)).toBeNull();
		expect(summary([other], [entry()]).code).toBe(1);
	});

	it("does not cover the same failure on another corpus, or on a run that records none", () => {
		for (const corpus of [OTHER, null]) {
			const r = run(RUN, { failing: ["C6"], lag: 4, corpus });
			expect(knownFailure(r, [entry()], version)).toBeNull();
			const s = summary([r], [entry()]);
			expect(s.code).toBe(1);
			expect(s.md).toContain("FAIL 1;");
			expect(s.md).toContain(`measured on corpus ${PIN.slice(0, 9)}, this run read`);
			expect(s.md).toContain("the entry does not apply; counted as FAIL");
		}
		// A run on another corpus that passes is not told to remove the entry.
		const passed = summary([run(RUN, { corpus: OTHER })], [entry()]);
		expect(passed.code).toBe(0);
		expect(passed.md).toContain("the entry does not apply (the run passed)");
	});

	it("an entry needs the corpus revision it was measured on", () => {
		expect(validateKnownFailures([entry()])).toEqual([]);
		for (const corpus of [undefined, "dd30101cf", PIN.toUpperCase(), 7])
			expect(validateKnownFailures([{ ...entry(), corpus }])).toEqual([
				`known failure 1 (${RUN}): corpus must be the corpus revision it was measured on (40 hex digits)`,
			]);
	});

	it("an entry at or past its version is expired and fails", () => {
		const r = run(RUN, { failing: ["C6"], lag: 4 });
		expect(knownFailure(r, [entry({ until: version })], version)?.status).toBe("expired");
		const s = summary([r], [entry({ until: version })]);
		expect(s.code).toBe(1);
		expect(s.md).toContain("**EXPIRED**");
	});

	it("a run that passes is reported, not failed", () => {
		const s = summary([run(RUN)], [entry()]);
		expect(s.code).toBe(0);
		expect(s.md).toContain("did not occur (the run passed): remove the entry");
	});

	it("an entry for a run the full matrix does not have fails; an invalid entry excuses nothing", () => {
		expect(summary([run("other.run")], [entry({ run: "no.such.run" })], 1, true).code).toBe(1);
		// A near-mismatch provider's run is never in the default matrix: its entry is not run there, not a failure.
		const near = summary([run("other.run")], [entry({ run: "data.qwen38.1m.silent-messages" })], 1, true);
		expect(near.code).toBe(0);
		expect(near.md).toContain("data.qwen38.1m.silent-messages on the fallback path");
		expect(near.md).toContain("not run in this directory");
		expect(ALL_TOKENIZERS.filter((t) => !inDefaultMatrix(`data.${t}.1m.reject`))).toEqual(
			ALL_TOKENIZERS.filter((t) => !TOKENIZERS.includes(t)),
		);
		expect(inDefaultMatrix("cjk.ds-v41.128k.reasoning-high-ignored.section6000")).toBe(false);
		// A near-mismatch id misspelled outside its tokenizer is looked for, and flagged.
		for (const typo of [
			"data.qwen38.1m.silent-mesages",
			"dta.qwen38.1m.silent-messages",
			"data.qwen38.1M.silent-messages",
		]) {
			expect(inDefaultMatrix(typo)).toBe(true);
			const s = summary([run("other.run")], [entry({ run: typo })], 1, true);
			expect(s.code).toBe(1);
			expect(s.md).toContain("no such run in the full matrix");
		}
		expect(summary([run("other.run")], [entry({ run: "no.such.run" })]).md).toContain("not run in this directory");
		const bad = summary([run(RUN, { failing: ["C6"], lag: 4 })], [entry({ criterion: "C5 truncated" })]);
		expect(bad.code).toBe(1);
		expect(bad.md).toContain("FAIL 1;");
		expect(validateKnownFailures([{ run: RUN }])).toHaveLength(6);
	});

	it("a complete set that is not the default matrix (the misconfigured runs, a selection) reports the entry as not run", () => {
		// The release gate's 8 misconfigured runs: every run present, the entry's run not among them.
		const misconfigured = ["coding", "research", "cjk", "data"].flatMap((mix) =>
			["glm", "o200k"].map((tok) => {
				const id = `${mix}.${tok}.128k.reasoning-high-misconfigured`;
				const r = run(id);
				return {
					...r,
					config: { ...r.config, replayMisconfigured: true },
					engineStats: { replayWarnings: ["replayed reasoning is counted by the provider"] },
				};
			}),
		);
		const s = summary(misconfigured, [entry()], 8);
		expect(s.code).toBe(0);
		expect(s.md).toContain(
			`- ${RUN} on the fallback path, C6 detection-lag (lag at most 4, until PENpi ${later}): not run in this directory`,
		);
		// A complete selection of two default-matrix runs without the entry's run.
		const selection = [run("coding.glm.32k.silent-messages"), run("coding.glm.32k.reasoning-minimal")];
		expect(summary(selection, [entry()], 2).code).toBe(0);
		// The same runs as the default matrix: the entry's run is missing there, which fails.
		expect(summary(selection, [entry()], 2, true).code).toBe(1);
	});
});
