import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveOptions } from "./options.ts";
import {
	closestSetting,
	engineOptionsFromSettings,
	PENPI_OWN_SETTINGS,
	RETIRED_ENV,
	RETIRED_SETTINGS,
	retiredEnvWarnings,
} from "./settings.ts";

function read(settings: Record<string, unknown>) {
	const warnings: string[] = [];
	return { options: engineOptionsFromSettings(settings, (m) => warnings.push(m)), warnings };
}

describe("engine settings (penpi block)", () => {
	it("no settings: no options, so every default applies", () => {
		const { options, warnings } = read({});
		expect(options).toEqual({});
		expect(warnings).toEqual([]);
		expect(resolveOptions(options)).toEqual(resolveOptions({}));
	});

	it("reads the prototype's names and passes valid values through", () => {
		const { options, warnings } = read({
			windowCeiling: 100_000,
			highWater: 0.7,
			maxLengthContinuations: 0,
			notice: true,
			limitOverrides: { "openrouter/z-ai/glm-5.3-flash": { contextWindow: 131_072 } },
			serializeAs: { "faux/x": "openai-completions" },
			replayedReasoning: { "openrouter/z-ai/glm-5.3-flash": "counted" },
			reasoningOnlyContinuation: "continue",
			pinUserMessages: { capFraction: 0.05, sources: ["interactive"] },
			// PENpi's own settings are not engine settings and are left alone.
			penfield: { env: "prod" },
			injectBriefing: true,
		});
		expect(warnings).toEqual([]);
		expect(options).toEqual({
			windowCeiling: 100_000,
			highWater: 0.7,
			maxLengthContinuations: 0,
			notice: true,
			limitOverrides: { "openrouter/z-ai/glm-5.3-flash": { contextWindow: 131_072 } },
			serializeAs: { "faux/x": "openai-completions" },
			replayedReasoning: { "openrouter/z-ai/glm-5.3-flash": "counted" },
			reasoningOnlyContinuation: "continue",
			pinUserMessages: { capFraction: 0.05, sources: ["interactive"] },
		});
	});

	it("retired tokenizer and countApi settings warn cleanly", () => {
		const { options, warnings } = read({ tokenizer: "local", countApi: "off" });
		expect(options).toEqual({});
		expect(warnings).toHaveLength(2);
		expect(warnings[0]).toContain("penpi.tokenizer");
		expect(warnings[1]).toContain("penpi.countApi");
	});

	it("0 or null disables the ceiling and null disables the pin", () => {
		expect(read({ windowCeiling: 0 }).options.windowCeiling).toBeNull();
		expect(read({ windowCeiling: null }).options.windowCeiling).toBeNull();
		expect(read({ pinUserMessages: null }).options.pinUserMessages).toBeNull();
	});

	it("ignores a value of the wrong type or range with a warning naming it (ADR 0030: no coercion)", () => {
		const { options, warnings } = read({
			highWater: "0.7",
			lowWater: 1.5,
			notice: "yes",
			replayedReasoning: { "a/b": "maybe" },
			reasoningOnlyContinuation: "skip",
			pinUserMessages: { capFraction: 2, sources: ["email"] },
			limitOverrides: { "a/b": { contextWindow: -1, extra: 1 } },
		});
		expect(options).toEqual({ replayedReasoning: {}, pinUserMessages: {}, limitOverrides: {} });
		for (const name of [
			"penpi.highWater",
			"penpi.lowWater",
			"penpi.notice",
			'penpi.replayedReasoning["a/b"]',
			"penpi.reasoningOnlyContinuation",
			"penpi.pinUserMessages.capFraction",
			"penpi.pinUserMessages.sources",
			'penpi.limitOverrides["a/b"]',
		])
			expect(warnings.some((w) => w.includes(name))).toBe(true);
	});

	it("fault injection is not a setting: penpi.faults and penpi.production are ignored with a warning", () => {
		const { options, warnings } = read({ faults: "overflow=every:2", production: false });
		expect(options).toEqual({});
		expect(warnings.some((w) => w.startsWith("ignoring penpi.faults") && w.includes("PENPI_FAULTS"))).toBe(true);
		expect(warnings.some((w) => w.startsWith("ignoring penpi.production") && w.includes("PENPI_PRODUCTION"))).toBe(
			true,
		);
	});

	it("names retired settings as no longer used with their actual retirement version", () => {
		const { options, warnings } = read({
			contextFloor: 0.2,
			contextCeiling: 0.8,
			emergencyCompactionRuns: 15,
			tokenizer: "local",
			countApi: "auto",
		});
		expect(options).toEqual({});
		expect(warnings).toHaveLength(RETIRED_SETTINGS.length);
		for (const name of RETIRED_SETTINGS)
			expect(warnings.some((w) => w.startsWith(`penpi.${name} is no longer used`))).toBe(true);
		expect(warnings.find((w) => w.startsWith("penpi.contextFloor"))).toContain("PENpi 0.5.0");
		expect(warnings.find((w) => w.startsWith("penpi.tokenizer"))).toContain("PENpi 0.10.0");
		expect(warnings.find((w) => w.startsWith("penpi.countApi"))).toContain("PENpi 0.10.0");
	});

	it("names PENpi 0.4's FIFO environment variables as no longer used", () => {
		const warnings: string[] = [];
		retiredEnvWarnings(
			{ PENPI_CONTEXT_FLOOR: "0.3", PENPI_CONTEXT_CEILING: "0.9", PENPI_EMERGENCY_COMPACTION_RUNS: "5" },
			(m) => warnings.push(m),
		);
		expect(warnings).toHaveLength(RETIRED_ENV.length);
		for (const name of RETIRED_ENV)
			expect(warnings.some((w) => w.startsWith(`${name} is no longer used`))).toBe(true);
		const none: string[] = [];
		retiredEnvWarnings({ PENPI_ENGINE_LOG: "/tmp/x" }, (m) => none.push(m));
		expect(none).toEqual([]);
	});

	it("0.6.1: lowWater not below highWater falls back to the defaults for both, with a warning", () => {
		const { options, warnings } = read({ lowWater: 0.9, highWater: 0.5 });
		expect(options).toEqual({});
		expect(warnings).toEqual([
			"penpi.lowWater=0.9 and penpi.highWater=0.5 contradict each other (lowWater must be below highWater): both fall back to the defaults (0.45 and 0.75)",
		]);
		// One value set alone is checked against the other's default.
		expect(read({ lowWater: 0.8 }).warnings[0]).toContain("penpi.lowWater=0.8 and penpi.highWater=0.75");
		expect(read({ lowWater: 0.5, highWater: 0.7 })).toEqual({
			options: { lowWater: 0.5, highWater: 0.7 },
			warnings: [],
		});
	});

	it("0.6.1: ratioFloor above ratioCeiling falls back to the defaults for both, with a warning", () => {
		const { options, warnings } = read({ ratioFloor: 3, ratioCeiling: 2 });
		expect(options).toEqual({});
		expect(warnings).toEqual([
			"penpi.ratioFloor=3 and penpi.ratioCeiling=2 contradict each other (ratioFloor must be at most ratioCeiling): both fall back to the defaults (0.5 and 6)",
		]);
		expect(read({ ratioFloor: 2, ratioCeiling: 2 }).warnings).toEqual([]);
	});

	it("0.6.1: an unknown key is reported, naming the closest known one", () => {
		const { options, warnings } = read({ highwater: 0.7, lowWatr: 0.4, notices: true, somethingElse: 1 });
		expect(options).toEqual({});
		expect(warnings).toEqual([
			"ignoring penpi.highwater: not a PENpi setting; did you mean penpi.highWater?",
			"ignoring penpi.lowWatr: not a PENpi setting; did you mean penpi.lowWater?",
			"ignoring penpi.notices: not a PENpi setting; did you mean penpi.notice?",
			"ignoring penpi.somethingElse: not a PENpi setting",
		]);
		expect(closestSetting("saveContextOnShutdwn")).toBe("saveContextOnShutdown");
	});

	it("0.6.1: PENpi's own keys are the ones config.ts reads (PenpiSettings)", () => {
		const source = readFileSync(join(import.meta.dirname, "..", "config.ts"), "utf8");
		const block = source.slice(
			source.indexOf("interface PenpiSettings {"),
			source.indexOf("}\n", source.indexOf("interface PenpiSettings {")),
		);
		const keys = [...block.matchAll(/^\t(\w+)\?:/gm)].map((m) => m[1]);
		expect(keys.sort()).toEqual([...PENPI_OWN_SETTINGS].sort());
	});

	it("validates silentDetection (auto | off) and warns on invalid values", () => {
		expect(read({ silentDetection: "off" })).toEqual({ options: { silentDetection: "off" }, warnings: [] });
		expect(read({ silentDetection: "auto" })).toEqual({ options: { silentDetection: "auto" }, warnings: [] });
		expect(read({ silentDetection: "strict" })).toEqual({
			options: {},
			warnings: ['ignoring penpi.silentDetection="strict": "auto" or "off"'],
		});
	});

	it("rejects zero for pinUserMessages.capFraction and capMaxTokens (no uncapped verbatim bypass)", () => {
		const r = read({ pinUserMessages: { capFraction: 0, capMaxTokens: 0 } });
		expect(r.options.pinUserMessages).toEqual({});
		expect(r.warnings.some((w) => /capFraction/.test(w))).toBe(true);
		expect(r.warnings.some((w) => /capMaxTokens/.test(w))).toBe(true);
	});
});
