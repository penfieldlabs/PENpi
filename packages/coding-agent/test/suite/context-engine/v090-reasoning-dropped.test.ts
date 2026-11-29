/**
 * 0.9.0: a template that stops rendering earlier turns' reasoning (exact.ts reasoningDropped). At a drop template's new
 * user message (a steer in a tool loop included, and on openai-completions a tool result with an image), or an
 * after-final template's new final answer, the provider's count falls by the reasoning it no longer renders, which the
 * append's own growth can't show. From the model's pinned rule, the estimate's rules leave that append's growth
 * unjudged, on the estimate path and wherever the exact path hands a sample to them; exact growth judges it on the
 * rendered totals. A real truncation is still detected, and a keep template is as before.
 */
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { type ExactSession, endExactSessions, exactReady, exactSession } from "./exact-session.ts";
import { syntheticText } from "./helpers.ts";
import { o200kTokens } from "./tokenizers.ts";

type Rule = "drop" | "after-final" | "keep";
type Path = "estimate" | "exact";
type Shape = "prompt" | "steer" | "image";
const MODEL = "srv-think";
const PNG = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
};

/**
 * Reasoning of about `tokens` tokens, signed as OpenRouter's reasoning field is, so Pi's openai-completions converter
 * replays it (as E2's reasoning mode does).
 */
const thinking = (tokens: number, seed: number) => ({
	type: "thinking" as const,
	thinking: `Let me work it out. ${syntheticText(tokens, seed)}`,
	thinkingSignature: "reasoning",
});

let api: ExtensionAPI | undefined;

/**
 * A tool that steers the session (a user message inside the tool loop), one whose result holds an image, and one to
 * take out of the tool list.
 */
function shapeTools(pi: ExtensionAPI): void {
	api = pi;
	pi.registerTool({
		name: "lookup",
		label: "lookup",
		description: "Look something up.",
		parameters: Type.Object({ q: Type.String() }),
		execute: async (_id, { q }) => ({ content: [{ type: "text", text: `found ${q}` }], details: {} }),
	});
	pi.registerTool({
		name: "steerwork",
		label: "steerwork",
		description: "Work, then the user steers.",
		parameters: Type.Object({ seed: Type.Number(), note: Type.Optional(Type.String()) }),
		execute: async (_id, { seed }) => {
			void pi.sendUserMessage(`Also check part ${seed}.`, { deliverAs: "steer" });
			return { content: [{ type: "text", text: syntheticText(300, seed) }], details: {} };
		},
	});
	pi.registerTool({
		name: "look",
		label: "look",
		description: "Take a screenshot.",
		parameters: Type.Object({ seed: Type.Number() }),
		execute: async (_id, { seed }) => ({
			content: [{ type: "text", text: `screenshot ${seed}` }, PNG],
			details: {},
		}),
	});
}

/**
 * `rule` is the engine's pinned rule and `template` what the server renders (by default the same). The estimate path
 * runs every sample on the estimate's rules; the exact path counts with o200k, and hands its boundary samples to them
 * before the gate sets.
 */
async function session(rule: Rule, options: { path?: Path; template?: Rule; sim?: Record<string, unknown> } = {}) {
	const path = options.path ?? "estimate";
	const template = options.template ?? rule;
	// Detections with the count of truncated requests the provider had answered by then.
	const detections: number[] = [];
	let s: ExactSession | undefined;
	s = await exactSession(MODEL, {
		window: 200_000,
		tools: [shapeTools],
		...(path === "exact" ? { count: o200kTokens } : {}),
		engine: {
			env: { PENPI_TOKENIZER: path === "exact" ? "local" : "estimate" },
			exactModels: { [`faux/${MODEL}`]: { entry: "o200k", reasoning: rule } },
			// The template's image boundary is openai-completions'.
			serializeAs: { [`faux/${MODEL}`]: "openai-completions" },
			log: (line: string) => {
				s?.lines.push(line);
				if (line.includes("silent truncation:"))
					detections.push(s!.sim.calls.filter((c) => c.truncatedInput).length);
			},
		},
		sim: { ...(template === "keep" ? {} : { reasoningTemplate: template }), ...options.sim },
	});
	if (path === "exact") await exactReady(s);
	return { s, detections };
}

/** A tool-call turn with reasoning, as a reasoning model answers. */
const turn = (tool: string, seed: number, args: Parameters<typeof fauxToolCall>[1]) => () =>
	fauxAssistantMessage(
		[thinking(400, seed), fauxText(`Step ${seed}.`), fauxToolCall(tool, args, { id: `call-${seed}` })],
		{ stopReason: "toolUse" },
	);

/**
 * A prompt: three tool turns and a final answer, each with reasoning. "steer" makes the second turn's tool steer the
 * session, "image" makes it return an image; "prompt" leaves the boundary at the next prompt.
 */
async function think(
	s: ExactSession,
	seed: number,
	shape: Shape = "prompt",
	options: { short?: boolean; band?: boolean; heavy?: boolean } = {},
): Promise<void> {
	const base = seed * 10;
	s.model.push(turn("work", base, { size: 1_200, seed: base }));
	if (options.short) {
		s.model.push(() => fauxAssistantMessage([thinking(300, seed), fauxText(`done ${seed}`)]));
		await s.harness.session.prompt(`Task ${seed}: ${syntheticText(300, seed)}`);
		return;
	}
	s.model.push(
		shape === "steer"
			? turn("steerwork", base + 1, {
					seed: base + 1,
					// A large argument: the steer's append is heavy with tool calls.
					...(options.heavy ? { note: syntheticText(600, base + 1) } : {}),
				})
			: shape === "image"
				? turn("look", base + 1, { seed: base + 1 })
				: turn("work", base + 1, { size: 1_200, seed: base + 1 }),
	);
	s.model.push(turn("work", base + 2, { size: 1_200, seed: base + 2 }));
	s.model.push(() => fauxAssistantMessage([thinking(300, seed), fauxText(`done ${seed}`)]));
	// A special-token string in the prompt gives the boundary append a band.
	await s.harness.session.prompt(`Task ${seed}: ${syntheticText(300, seed)}${options.band ? " <|endoftext|>" : ""}`);
}

const judged = (s: ExactSession) => s.lines.filter((l) => l.includes("silent truncation"));
const skipped = (s: ExactSession) => s.lines.filter((l) => l.includes("its growth is not judged")).length;

describe("0.9.0: a template that drops earlier reasoning", () => {
	afterEach(endExactSessions);

	const cases: Array<[Rule, Shape]> = [
		["drop", "prompt"],
		["drop", "steer"],
		["drop", "image"],
		["after-final", "prompt"],
		["after-final", "steer"],
	];
	for (const path of ["estimate", "exact"] as const)
		for (const [rule, shape] of cases)
			it(`${rule}, ${shape}, ${path} path: an honest server is no evidence`, async () => {
				const { s } = await session(rule, { path });
				// On the exact path, a first prompt of one tool turn puts a boundary before the gate sets: the estimate's
				// rules judge it. The later ones are exact growth's (a special-token string in each prompt).
				const exact = path === "exact";
				for (let i = 1; i <= 6; i++) await think(s, i, shape, { short: exact && i === 1, band: exact });
				expect(judged(s)).toEqual([]);
				// The estimate's rules left the boundary appends they saw unjudged (on the exact path, those before the gate).
				if (path === "estimate") expect(skipped(s)).toBeGreaterThan(0);
			});

	for (const rule of ["drop", "after-final"] as const)
		it(`${rule}: a real truncation is still detected, at the next judged sample`, async () => {
			// A server that keeps only its limit and reports exactly it. The first truncated request may be a boundary
			// append, which isn't judged; the next one is.
			const { s, detections } = await session(rule, { sim: { silentLimit: 12_000 } });
			for (let i = 1; i <= 14; i++) await think(s, i);
			expect(s.sim.calls.some((c) => c.truncatedInput)).toBe(true);
			expect(detections.length).toBeGreaterThan(0);
			// Detected after one or two truncated requests, never before the truncation starts.
			expect(detections[0]).toBeGreaterThan(0);
			expect(detections[0]).toBeLessThanOrEqual(2);
		});

	// After the gate sets, a boundary the exact rules hand to the estimate's rules (an append that skips exact growth).
	for (const rule of ["drop", "after-final"] as const)
		it(`${rule}, exact path after the gate: a tool-list change at each boundary is no evidence`, async () => {
			const { s } = await session(rule, { path: "exact" });
			await think(s, 1, "prompt", { short: true, band: true });
			for (let i = 2; i <= 4; i++) await think(s, i, "prompt", { band: true });
			expect(s.lines.some((l) => l.includes("exactness gate set"))).toBe(true);
			const all = api!.getActiveTools();
			for (let i = 5; i <= 8; i++) {
				api!.setActiveTools(i % 2 ? all.filter((t) => t !== "lookup") : all);
				await think(s, i, "prompt", { band: true });
			}
			expect(s.lines.some((l) => l.includes("exact growth not judged: a change to the tool list"))).toBe(true);
			expect(judged(s)).toEqual([]);
		});

	it("drop, exact path after the gate: a steer whose append is heavy with tool calls is no evidence", async () => {
		const { s } = await session("drop", { path: "exact" });
		await think(s, 1, "prompt", { short: true, band: true });
		for (let i = 2; i <= 4; i++) await think(s, i, "prompt", { band: true });
		expect(s.lines.some((l) => l.includes("exactness gate set"))).toBe(true);
		for (let i = 5; i <= 8; i++) await think(s, i, "steer", { band: true, heavy: true });
		expect(s.lines.some((l) => l.includes("exact growth not judged: tool calls"))).toBe(true);
		expect(judged(s)).toEqual([]);
	});

	it("keep: nothing is left unjudged, and an honest server is no evidence", async () => {
		const { s } = await session("keep");
		for (let i = 1; i <= 6; i++) await think(s, i);
		expect(skipped(s)).toBe(0);
		expect(judged(s)).toEqual([]);
	});
});
