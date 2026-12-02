/**
 * Consolidated detector regression tests: pre-cut notice accounting in growth checks,
 * marginal-pair detection, and chain-ratio rescaling when naming truncated answers.
 */
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../harness.ts";
import { resetEntryIds } from "./deterministic-ids.ts";
import { createContextEngine, newStats } from "./engine.ts";
import {
	finalTurn,
	installProviderSim,
	type ProviderSim,
	runPrompts,
	scriptedModel,
	syntheticText,
	workExtension,
} from "./helpers.ts";

describe("growth check counts the request's own pre-cut notice", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("an honest provider: every judged sample's expected growth matches its reported growth, the notice request included", async () => {
		resetEntryIds();
		const stats = newStats();
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [workExtension, createContextEngine({ stats, notice: true, noticeFraction: 0.5 })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		installProviderSim(harness, {});
		const model = scriptedModel(harness);
		for (let i = 0; i < 200 && stats.notices === 0; i++) {
			model.push(
				() =>
					fauxAssistantMessage(
						[fauxText(`Step ${i}.`), fauxToolCall("work", { size: 120, seed: i }, { id: `w-${i}` })],
						{ stopReason: "toolUse" },
					),
				finalTurn(`done ${i}`),
			);
			await harness.session.prompt(`Batch ${i}.`);
		}
		expect(stats.notices, "a notice was given").toBeGreaterThan(0);
		model.push(finalTurn("one more"));
		await harness.session.prompt("One more batch.");
		expect(stats.cuts, "no cut in between").toHaveLength(0);

		const at = model.requests.findIndex((r) => r.at(-1)?.includes("[context-engine notice]"));
		expect(at, "a request carried the notice").toBeGreaterThan(0);
		const notice = stats.growthChecks.find((c) => c.seq === at + 1);
		expect(notice, "the notice request was judged").toBeDefined();
		const steps = stats.growthChecks.filter((c) => c.seq !== notice!.seq && c.delta >= 30);
		const ratios = steps.map((c) => c.grow / c.delta).sort((a, b) => a - b);
		const usual = ratios[Math.floor(ratios.length / 2)];
		const own = notice!.grow / notice!.delta;
		expect(Math.abs(own - usual) / usual, "the notice request against the usual ratio").toBeLessThan(0.3);
	});
});

describe("marginal sample and evidence sample within the span detect together", () => {
	const harnesses: Harness[] = [];
	const MARGINAL = 560;
	const EVIDENCE = 800;
	const FROM = 12;
	const evidenceLines = (lines: string[]) =>
		lines.filter((l) => l.includes("silent truncation evidence ") && !l.includes("evidence cleared"));
	const marginalLines = (lines: string[]) => lines.filter((l) => l.includes("silent truncation marginal sample:"));

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function run(from: number, drops: number[], options: Record<string, unknown> = {}) {
		const stats = newStats();
		const lines: string[] = [];
		let sim: ProviderSim | undefined;
		let detectedAtCall: number | undefined;
		const harness = await createHarness({
			models: [{ id: "srv-200k", contextWindow: 200_000, maxTokens: 8_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				workExtension,
				createContextEngine({
					stats,
					...options,
					log: (line) => {
						lines.push(line);
						if (
							detectedAtCall === undefined &&
							line.includes("silent truncation: ") &&
							line.includes("window ->")
						)
							detectedAtCall = sim?.calls.length;
					},
				}),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const offset = (index: number) => drops.slice(0, Math.max(0, index - from + 1)).reduce((sum, d) => sum + d, 0);
		sim = installProviderSim(harness, {
			servedBy: (index) => ({ offset: index < from ? undefined : offset(index) }),
		});
		const model = scriptedModel(harness);
		await runPrompts(harness, model, { prompts: 1, turns: from + drops.length + 4, min: 4_000, spread: 0 });
		const ratios = stats.growthChecks.filter((g) => g.grow >= 256).map((g) => g.delta / g.grow);
		return { stats, lines, detectedAtCall, ratios };
	}

	it("a marginal sample, then evidence: detection after the evidence", async () => {
		const r = await run(FROM, [MARGINAL, EVIDENCE]);
		const short = r.ratios.filter((x) => x < 0.5);
		expect(short).toHaveLength(2);
		expect(short[0]).toBeGreaterThan(0.25);
		expect(short[1]).toBeLessThan(0.25);
		expect(short[1]).toBeGreaterThan(0.15);
		expect(marginalLines(r.lines)).toHaveLength(1);
		expect(r.lines.some((l) => l.includes("1 marginal sample(s) earlier in the span join this evidence"))).toBe(true);
		expect(r.stats.plateaus).toHaveLength(1);
		expect(r.detectedAtCall).toBe(FROM + 2);
	});

	it("evidence, then a marginal sample: detection after the marginal one, which is quarantined", async () => {
		const r = await run(FROM, [EVIDENCE, MARGINAL]);
		const short = r.ratios.filter((x) => x < 0.5);
		expect(short).toHaveLength(2);
		expect(short[0]).toBeLessThan(0.25);
		expect(short[1]).toBeGreaterThan(0.25);
		expect(evidenceLines(r.lines)).toHaveLength(2);
		expect(r.lines.some((l) => l.includes("a marginal sample with evidence earlier in the span"))).toBe(true);
		expect(r.stats.plateaus).toHaveLength(1);
		expect(r.detectedAtCall).toBe(FROM + 2);
	});

	it("two marginal samples alone do not detect", async () => {
		const r = await run(FROM, [MARGINAL, MARGINAL]);
		const short = r.ratios.filter((x) => x < 0.5);
		expect(short).toHaveLength(2);
		for (const x of short) expect(x).toBeGreaterThan(0.25);
		expect(marginalLines(r.lines)).toHaveLength(2);
		expect(evidenceLines(r.lines)).toHaveLength(0);
		expect(r.stats.plateaus).toHaveLength(0);
	});

	it("a clean sample above everything reported in between forgets the marginal sample: evidence then waits for a second", async () => {
		const r = await run(FROM, [MARGINAL, 0, EVIDENCE]);
		expect(r.ratios.filter((x) => x < 0.5)).toHaveLength(2);
		expect(r.lines.some((l) => l.includes("silent truncation marginal samples cleared"))).toBe(true);
		expect(evidenceLines(r.lines)).toHaveLength(1);
		expect(r.stats.plateaus).toHaveLength(0);
	});

	it("control: with the rule off, a marginal sample and evidence do not detect", async () => {
		const r = await run(FROM, [MARGINAL, EVIDENCE], { silentMarginalPair: false });
		expect(r.ratios.filter((x) => x < 0.5)).toHaveLength(2);
		expect(evidenceLines(r.lines)).toHaveLength(1);
		expect(r.stats.plateaus).toHaveLength(0);
	});
});

describe("chain-ratio rescaling when naming truncated answers", () => {
	const MODEL = { id: "srv-200k", contextWindow: 200_000, maxTokens: 16_384 };
	const LIMIT = 60_000;
	const RESCALE_LINE = "named at the ratio from before their chain's first doubtful sample";
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function session(options: Record<string, unknown>) {
		const stats = newStats();
		const lines: string[] = [];
		resetEntryIds();
		const clock = vi.spyOn(Date, "now").mockReturnValue(1_792_000_000_000);
		const random = vi.spyOn(Math, "random").mockReturnValue(0.25);
		const created = createHarness({
			models: [MODEL],
			settings: { compaction: { enabled: false } },
			extensionFactories: [workExtension, createContextEngine({ stats, ...options, log: (l) => lines.push(l) })],
		});
		clock.mockRestore();
		random.mockRestore();
		const harness = await created;
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return { stats, lines, harness };
	}

	const namedTurns = (stats: ReturnType<typeof newStats>) =>
		stats.plateauReports.flatMap((r) => r.turns.map((t) => t.turn ?? 0)).sort((a, b) => a - b);

	async function caseTwo(rescale: boolean) {
		const s = await session({ silentNameRescale: rescale });
		const sim = installProviderSim(s.harness, { silentLimit: LIMIT, silentReport: "remainder" });
		const model = scriptedModel(s.harness, 200);
		let phase: "grow" | "fill" | "a" | "b" | "drop" | "after" = "grow";
		const step = (n: number) => () => {
			const tokens = sim.calls.at(-1)?.promptTokens ?? 0;
			if (phase === "grow" && tokens + 8_000 >= LIMIT - 4_000) phase = "fill";
			else if (phase === "fill") phase = "a";
			else if (phase === "a") phase = "b";
			else if (phase === "b") phase = "drop";
			else if (phase === "drop") phase = "after";
			const size =
				phase === "grow"
					? 8_000
					: phase === "fill"
						? LIMIT - 1_500 - tokens - 20
						: phase === "a"
							? 1_900
							: phase === "b"
								? 150
								: phase === "drop"
									? 3_000
									: 200;
			return fauxAssistantMessage(
				[
					fauxText(`Step ${n}.`),
					fauxToolCall("work", { size: Math.max(1, size) * 4, seed: n }, { id: `call-${n}` }),
				],
				{ stopReason: "toolUse" },
			);
		};
		for (let n = 0; n < 14; n++) model.push(step(n));
		model.push(finalTurn("done"));
		await s.harness.session.prompt(`First task: ${syntheticText(4_500, 3).replace(/\s+/g, " ")}`);
		return { ...s, sim };
	}

	async function honestFall(rescale: boolean, from: number, last: number) {
		const s = await session({ silentNameRescale: rescale });
		let sim: ProviderSim | undefined;
		sim = installProviderSim(s.harness, {
			servedBy: (index) => ({
				offset: index < from ? undefined : 560 + 150 * (index - from),
				drops: index === last ? (sim?.calls.at(-2)?.promptTokens ?? 0) - 1_000 : undefined,
			}),
		});
		const model = scriptedModel(s.harness);
		await runPrompts(s.harness, model, { prompts: 1, turns: last + 3, min: 4_000, spread: 0 });
		return { ...s, sim };
	}

	it("the answer after a marginal truncated one, grown by exactly its append, is named only with rescaling", async () => {
		const on = await caseTwo(true);
		const off = await caseTwo(false);
		const calls = on.sim.calls;
		const a = calls.findIndex((c) => c.truncatedInput);
		const b = a + 1;
		expect(calls[a].droppedMessages).toBe(1);
		expect(on.lines.filter((l) => l.includes("silent truncation marginal sample:"))).toHaveLength(1);
		expect(calls[b].truncatedInput).toBe(true);
		expect(calls[b].droppedMessages).toBe(1);
		expect(calls[b].processedTokens - calls[a].processedTokens).toBe(calls[b].promptTokens - calls[a].promptTokens);
		expect(on.stats.plateaus).toHaveLength(1);
		expect(off.sim.calls.map((c) => c.promptTokens)).toEqual(calls.map((c) => c.promptTokens));
		expect(off.stats.plateaus).toEqual(on.stats.plateaus);
		expect(namedTurns(off.stats)).not.toContain(b + 1);
		expect(namedTurns(on.stats)).toEqual([...namedTurns(off.stats), b + 1].sort((x, y) => x - y));
		expect(on.lines.some((l) => l.includes(`1 more answer(s) ${RESCALE_LINE}`))).toBe(true);
	});

	it("an honest marginal sample and a real fall of the ratio in the same chain: no extra names", async () => {
		const FROM = 14;
		const LAST = 22;
		const on = await honestFall(true, FROM, LAST);
		const off = await honestFall(false, FROM, LAST);
		expect(on.lines.filter((l) => l.includes("silent truncation marginal sample:"))).toHaveLength(1);
		expect(on.lines.some((l) => l.includes("silent truncation marginal samples cleared"))).toBe(true);
		expect(on.sim.calls.slice(0, LAST).some((c) => c.truncatedInput)).toBe(false);
		expect(on.sim.calls[LAST].truncatedInput).toBe(true);
		expect(on.stats.plateaus).toHaveLength(1);
		expect(namedTurns(on.stats)).toEqual(namedTurns(off.stats));
		expect(on.lines.some((l) => l.includes(RESCALE_LINE))).toBe(false);
	});
});
