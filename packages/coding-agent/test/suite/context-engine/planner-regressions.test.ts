/**
 * Planner, cut-logging, pre-cut notice, custom-triggered runs, error-image serialization,
 * HTTP 413 handling, and alignment-mismatch warning regressions.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, createTestUiContext, type Harness } from "../harness.ts";
import { resetEntryIds } from "./deterministic-ids.ts";
import { createContextEngine, newStats, serializedParts, textTokens } from "./engine.ts";
import { finalTurn, installProviderSim, rng, scriptedModel, toolTurn, workExtension } from "./helpers.ts";

describe("manual cut logging", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("/compact logs a cut #N (manual) line with the cut's numbers", async () => {
		resetEntryIds();
		const stats = newStats();
		const lines: string[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false, keepRecentTokens: 1_000 } },
			extensionFactories: [workExtension, createContextEngine({ stats, log: (l) => lines.push(l) })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const model = scriptedModel(harness);
		for (let p = 0; p < 3; p++) {
			for (let s = 0; s < 3; s++) {
				const step = p * 3 + s;
				model.push(() =>
					fauxAssistantMessage(
						[fauxText(`Step ${step}.`), fauxToolCall("work", { size: 600, seed: step }, { id: `call-${step}` })],
						{ stopReason: "toolUse" },
					),
				);
			}
			model.push(finalTurn(`Done ${p}.`));
			await harness.session.prompt(`Task ${p}`);
		}
		expect(stats.cuts).toHaveLength(0);

		const compactError = await harness.session.compact().then(
			() => "",
			(e: Error) => e.message,
		);
		expect(compactError).not.toMatch(/Nothing to compact/);

		expect(stats.cuts).toHaveLength(1);
		expect(stats.cuts[0]).toMatchObject({ seq: 1, where: "manual" });
		const cutLines = lines.filter((l) => /\bcut #\d+/.test(l));
		expect(cutLines).toHaveLength(1);
		expect(cutLines[0]).toMatch(
			/^\[a\] cut #1 \(manual\) at \d+ entry=\S+ \d+ -> \d+ \(budget \d+, ratio \d+\.\d{3}\)$/,
		);
		const [, at, before, after] = cutLines[0].match(/ at (\d+) entry=\S+ (\d+) -> (\d+)/)!;
		expect(Number(at)).toBe(stats.cuts[0].omitted);
		expect(Number(after)).toBeLessThan(Number(before));
		expect(Math.round(stats.cuts[0].before)).toBe(Number(before));
		expect(Math.round(stats.cuts[0].after)).toBe(Number(after));
	});
});

describe("pre-cut notice with malformed tool call name", () => {
	const MARKER = "[context-engine notice]";
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("a call whose name is not a string: the engine gives the notice and cuts, with no engine error", async () => {
		resetEntryIds();
		const stats = newStats();
		const lines: string[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [workExtension, createContextEngine({ stats, notice: true, log: (l) => lines.push(l) })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const model = scriptedModel(harness);

		const broken = fauxToolCall("work", { size: 40, seed: 0 }, { id: "call-broken" });
		(broken as { name: unknown }).name = undefined;
		model.push(() => fauxAssistantMessage([fauxText("Looking."), broken], { stopReason: "toolUse" }));
		const next = rng(51);
		let s = 1;
		for (let p = 0; p < 5; p++) {
			for (let t = 0; t < 12; t++, s++) {
				const step = s;
				const size = 1_000 + Math.floor(next() * 3_000);
				model.push(() =>
					fauxAssistantMessage(
						[
							fauxText(`Step ${step}.`),
							fauxToolCall("work", { size, seed: step, path: `src/m-${step}.ts` }, { id: `call-${step}` }),
						],
						{ stopReason: "toolUse" },
					),
				);
			}
			model.push(finalTurn(`Done ${p}.`));
			await harness.session.prompt(p === 0 ? "Work through the modules." : `Next batch ${p}.`);
		}

		expect(lines.filter((l) => l.includes("context_with_system error"))).toEqual([]);
		expect(model.requests.some((r) => r.some((m) => m.includes(MARKER)))).toBe(true);
		expect(stats.cuts.length).toBeGreaterThan(0);
	});
});

describe("a run started by a custom message", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("a custom-triggered run records no run prompt; the user's prompts around it are recorded", async () => {
		resetEntryIds();
		const stats = newStats();
		const lines: string[] = [];
		let api: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				workExtension,
				(pi: ExtensionAPI) => {
					api = pi;
				},
				createContextEngine({ stats, log: (l) => lines.push(l) }),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const model = scriptedModel(harness);

		model.push(finalTurn("First done."));
		await harness.session.prompt("Fix the parser.");
		model.push(finalTurn("Reminder handled."));
		api!.sendMessage(
			{ customType: "reminder", content: "A scheduled reminder fired.", display: true },
			{ triggerTurn: true },
		);
		await harness.session.waitForIdle();
		model.push(finalTurn("Second done."));
		await harness.session.prompt("And the lexer.");

		expect(model.requests).toHaveLength(3);
		expect(lines.filter((l) => l.includes("context_with_system error"))).toEqual([]);
		const runs = lines.filter((l) => l.includes("run prompt ("));
		expect(runs).toEqual(["[a] run prompt (run, 15 chars)", "[a] run prompt (run, 14 chars)"]);
		const recorded = harness.sessionManager
			.getEntries()
			.filter((e) => e.type === "custom" && (e as { data?: { kind?: string } }).data?.kind === "run")
			.map((e) => (e as { data: { prompt?: string } }).data.prompt);
		expect(recorded).toEqual(["Fix the parser.", "And the lexer."]);
	});
});

describe("error tool results with images", () => {
	const PLACEHOLDER = "(image attached after the tool results)";
	const IMAGE = { type: "image", data: "aGVsbG8gd29ybGQ=", mimeType: "image/png" };
	const result = (isError: boolean) =>
		({
			role: "toolResult",
			toolCallId: "call-7",
			toolName: "screenshot",
			isError,
			content: [{ type: "text", text: "Render failed:" }, IMAGE, IMAGE, { type: "text", text: "and again:" }, IMAGE],
			timestamp: 0,
		}) as never;
	const target = (api: string, modelId: string) => ({ api, provider: "p", modelId, thinkingAsText: false });
	const extra =
		2 * textTokens(PLACEHOLDER) + textTokens("Images from the error result of tool call call-7 (screenshot):");

	it("anthropic-messages and Claude on Bedrock count a placeholder per run of images and the caption", () => {
		for (const t of [
			target("anthropic-messages", "claude-sonnet-5-5"),
			target("bedrock-converse-stream", "anthropic.claude-sonnet-5-5"),
		]) {
			expect(serializedParts(result(true), t).tokens - serializedParts(result(false), t).tokens).toBe(extra);
		}
	});

	it("other targets, and a result that is not an error, count the result as before", () => {
		for (const t of [
			target("bedrock-converse-stream", "amazon.nova-pro-v1:0"),
			target("openai-completions", "glm-5.3"),
		]) {
			expect(serializedParts(result(true), t).tokens).toBe(serializedParts(result(false), t).tokens);
		}
		const anthropic = target("anthropic-messages", "claude-sonnet-5-5");
		expect(serializedParts(result(false), anthropic).tokens).toBe(serializedParts(result(false)).tokens);
	});
});

describe("HTTP 413 handling", () => {
	const MODEL = { id: "v060-413", contextWindow: 200_000, maxTokens: 16_384 };
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function run(errorText: string) {
		const stats = newStats();
		const lines: string[] = [];
		const harness = await createHarness({
			models: [MODEL],
			settings: { compaction: { enabled: false }, retry: { baseDelayMs: 1, maxRetries: 0 } },
			extensionFactories: [workExtension, createContextEngine({ stats, log: (l) => lines.push(l) })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const sim = installProviderSim(harness, { reject: ({ index }) => (index === 1 ? errorText : undefined) });
		const model = scriptedModel(harness);
		model.push(toolTurn(2_000, 1), finalTurn("done"), finalTurn("done"));
		await harness.session.prompt("Do the work.");
		return { stats, lines, sim };
	}

	it("Copilot's 413 (failed to parse request): no window learned, no overflow retry", async () => {
		const t = await run('github-copilot API error (413): {"message":"failed to parse request","code":""}');
		expect(t.sim.calls.filter((c) => c.rejected)).toHaveLength(1);
		expect(t.stats.overflowRetries).toBe(0);
		expect(t.stats.lastLimits?.window).toBe(MODEL.contextWindow);
		expect(t.lines.filter((l) => /learned window|window learned|shrunk|overflow retry/i.test(l))).toEqual([]);
	});

	it("Anthropic request_too_large (413) recovers as an overflow", async () => {
		const t = await run('413 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}');
		expect(t.sim.calls.filter((c) => c.rejected)).toHaveLength(1);
		expect(t.stats.overflowRetries).toBe(1);
	});

	it("a 413 that says the prompt is too long recovers as an overflow", async () => {
		const t = await run(
			'API Error: 413 {"error":{"message":"{\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"invalid_request_error\\",\\"message\\":\\"Prompt is too long\\"}}","type":"None","param":"None","code":"413"}',
		);
		expect(t.sim.calls.filter((c) => c.rejected)).toHaveLength(1);
		expect(t.stats.overflowRetries).toBe(1);
	});
});

describe("alignment-mismatch warning", () => {
	function appender(pi: ExtensionAPI): void {
		pi.on("context", (event) => ({
			messages: [
				...event.messages,
				{
					role: "user",
					content: [{ type: "text", text: "(a note another extension adds)" }],
					timestamp: Date.now(),
				} as AgentMessage,
			],
		}));
	}

	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function session(extra: boolean) {
		const stats = newStats();
		const notices: string[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [workExtension, ...(extra ? [appender] : []), createContextEngine({ stats })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({ uiContext: createTestUiContext({ notify: (m) => notices.push(m) }) });
		const model = scriptedModel(harness);
		for (let p = 0; p < 3; p++) {
			model.push(finalTurn(`done ${p}`));
			await harness.session.prompt(`task ${p}`);
		}
		const before = notices.length;
		await harness.session.prompt("/penpi doctor");
		return {
			stats,
			warnings: notices.slice(0, before).filter((n) => n.includes("do not match the engine's record")),
			doctor: notices.slice(before).join("\n"),
		};
	}

	it("a context-hook extension that appends a message: one warning per session, and doctor counts the requests", async () => {
		const { stats, warnings, doctor } = await session(true);
		expect(stats.alignMismatches).toBe(3);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("the engine is not managing the window");
		expect(warnings[0]).toContain(`another extension adding or removing messages in Pi's "context" event`);
		expect(doctor).toContain("requests not matching the engine's record: 3 this session, sent uncut");
	});

	it("without a UI (print and json mode): the warning goes to stderr, once", async () => {
		const written: string[] = [];
		const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			written.push(String(chunk));
			return true;
		});
		try {
			const stats = newStats();
			const harness = await createHarness({
				models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
				settings: { compaction: { enabled: false } },
				extensionFactories: [workExtension, appender, createContextEngine({ stats })],
			});
			harnesses.push(harness);
			await harness.session.bindExtensions({});
			const model = scriptedModel(harness);
			for (let p = 0; p < 3; p++) {
				model.push(finalTurn(`done ${p}`));
				await harness.session.prompt(`task ${p}`);
			}
			expect(stats.alignMismatches).toBe(3);
		} finally {
			spy.mockRestore();
		}
		const lines = written.filter((w) => w.includes("do not match the engine's record"));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/^context-engine: .*the engine is not managing the window.*\n$/);
	});

	it("without one: no warning, and doctor says none", async () => {
		const { stats, warnings, doctor } = await session(false);
		expect(stats.alignMismatches).toBe(0);
		expect(warnings).toHaveLength(0);
		expect(doctor).toContain("requests not matching the engine's record: none");
	});
});
