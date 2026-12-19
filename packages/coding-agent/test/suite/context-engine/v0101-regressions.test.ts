/**
 * Context-engine state, capping, silent-truncation, branch-navigation, and recovery regressions.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	collapseSystemMessages,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { EngineHandle } from "../../../../../.pi/extensions/penpi/engine/index.ts";
import { applyCap, decideCap } from "../../../../../.pi/extensions/penpi/engine/planner.ts";
import { engineOptionsFromSettings } from "../../../../../.pi/extensions/penpi/engine/settings.ts";
import { createHarness, type Harness } from "../harness.ts";
import { resetEntryIds } from "./deterministic-ids.ts";
import { createContextEngine, newStats, serializedParts, textTokens } from "./engine.ts";
import { finalTurn, scriptedModel, toolTurn, workExtension } from "./helpers.ts";

describe("v0.10.1 context-engine regressions", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("decideCap / applyCap never duplicate text or emit inverted recall offsets on short dense messages", () => {
		// 600 CJK chars: ~600+ tokens (> maxUnit=400), yet shorter than the 1,000-char minimum cap floor.
		const shortDense = "漢".repeat(600);
		const msg: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: shortDense }],
			timestamp: 1,
		};

		// decideCap must NOT return a bogus decision.chars >= text.length.
		expect(decideCap(msg, 400, 1)).toBeUndefined();

		// Even when applyCap receives a persisted decision whose chars >= text.length, it must leave text verbatim.
		const applied = applyCap(msg, "e-short", { chars: 1_000 }) as { content: Array<{ type: string; text: string }> };
		expect(applied.content[0].text).toBe(shortDense);
		expect(applied.content[0].text).not.toContain("are not shown here");
	});

	it("shrinking limits.window on overflow invalidates st.index and caps previously uncapped >25% units", async () => {
		resetEntryIds();
		const stats = newStats();
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [workExtension, createContextEngine({ stats })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const model = scriptedModel(harness);

		let calls = 0;
		const seenPayloads: string[][] = [];
		const original = harness.session.agent.streamFunction;
		harness.session.agent.streamFunction = async (m, context, options) => {
			calls++;
			const texts = context.messages.map((msg) => JSON.stringify(msg));
			seenPayloads.push(texts);
			// Call 1 returns a tool call; call 2 receives the ~5,000-token tool result (fits 25% of 32k = 8k)
			// and rejects with an overflow revealing a real 12,000-token window (25% = 3,000 tokens).
			if (calls === 2) {
				const stream = createAssistantMessageEventStream();
				const error = fauxAssistantMessage([], {
					stopReason: "error",
					errorMessage:
						"This model's maximum context length is 12000 tokens. However, your messages resulted in 13500 tokens.",
				});
				Object.assign(error, { provider: m.provider, model: m.id, api: m.api });
				queueMicrotask(() => {
					stream.push({ type: "error", reason: "error", error });
					stream.end(error);
				});
				return stream;
			}
			return original(m, context, options);
		};

		// ~20,000 chars (~5,000 tokens): under 25% of 32k (8,000), over 25% of learned 12k (3,000).
		model.push(() =>
			fauxAssistantMessage(
				[fauxText("Reading."), fauxToolCall("work", { size: 20_000, seed: 7 }, { id: "c-big" })],
				{
					stopReason: "toolUse",
				},
			),
		);
		model.push(finalTurn("Recovered after capping."));
		await harness.session.prompt("Inspect the big output.");

		expect(stats.overflowRetries).toBeGreaterThanOrEqual(1);
		// Call 2 sent the result uncapped (within 32k's 25% cap); call 3 (after learning 12k) MUST cap it.
		expect(seenPayloads.length).toBeGreaterThanOrEqual(3);
		expect(seenPayloads[1].join("\n")).not.toContain("are not shown here");
		expect(seenPayloads[2].join("\n")).toContain("are not shown here");
	});

	it("upward calibration ratio shift invalidates st.index and caps previously uncapped units without window shrink", async () => {
		resetEntryIds();
		const stats = newStats();
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [workExtension, createContextEngine({ stats })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const model = scriptedModel(harness);

		const seenPayloads: string[][] = [];
		const original = harness.session.agent.streamFunction;
		harness.session.agent.streamFunction = async (m, context, options) => {
			const callNum = seenPayloads.length + 1;
			seenPayloads.push(context.messages.map((msg) => JSON.stringify(msg)));
			const inner = await original(m, context, options);
			const out = createAssistantMessageEventStream();
			const rawTokens = textTokens(JSON.stringify(context.messages));
			// Call 1 reports 1.0x so the tool output on Call 2 is cached uncapped at ratio=1.0;
			// Call 2 then reports 2.5x so calibrated ratio rises sharply while window stays 32k.
			const reportedInput = Math.round(rawTokens * (callNum === 1 ? 1.0 : 2.5));
			(async () => {
				for await (const ev of inner) {
					if (ev.type === "done") {
						const msg = {
							...ev.message,
							usage: {
								...ev.message.usage,
								input: reportedInput,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: reportedInput + ev.message.usage.output,
							},
						};
						out.push({ ...ev, message: msg });
						out.end(msg);
						return;
					}
					out.push(ev);
				}
			})();
			return out;
		};

		// Turn 1: ~20,000 chars (~5,000 raw tokens) fits 25% of 32k (~7,000) at ratio 1.0, so it is sent uncapped,
		// and its response reports 2.5x input tokens, raising the calibrated ratio above 2.0 (now ~10,000+ > maxUnit).
		model.push(() =>
			fauxAssistantMessage(
				[fauxText("Reading."), fauxToolCall("work", { size: 20_000, seed: 9 }, { id: "c-ratio" })],
				{
					stopReason: "toolUse",
				},
			),
		);
		model.push(finalTurn("Turn 1 done."));
		await harness.session.prompt("First prompt.");

		// Turn 2: window is still 32k, but calibrated ratio rose -> st.index MUST rebuild and cap the 20,000-char result.
		model.push(finalTurn("Turn 2 done."));
		await harness.session.prompt("Follow up.");

		expect(seenPayloads.length).toBeGreaterThanOrEqual(3);
		expect(seenPayloads[1].join("\n")).not.toContain("are not shown here");
		expect(seenPayloads[2].join("\n")).toContain("are not shown here");
	});

	it("mid-session system message with toolsRemoved or deleted/shrunk sections breaks appendOnly without false silent truncation", async () => {
		resetEntryIds();
		const stats = newStats();
		let includeExtraDocs = true;
		const largeSection = "Documentation block detailing architecture invariants and tool contracts. ".repeat(200);
		const harness = await createHarness({
			models: [{ id: "faux-64k", contextWindow: 64_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				workExtension,
				(pi) => {
					pi.on("before_agent_start", (event) => {
						event.systemPromptOptions.sections["extra-docs"] = includeExtraDocs ? largeSection : "";
					});
				},
				createContextEngine({ stats }),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const model = scriptedModel(harness);

		// Honest collapsed-system provider (matches Anthropic / OpenAI / Bedrock / Gemini converters,
		// which replay all system messages via collapseSystemMessages before tokenizing).
		const reportedInputs: number[] = [];
		const original = harness.session.agent.streamFunction;
		harness.session.agent.streamFunction = async (m, context, options) => {
			const collapsed = collapseSystemMessages(context);
			const exactInput = textTokens(JSON.stringify(collapsed.messages));
			reportedInputs.push(exactInput);
			const inner = await original(m, context, options);
			const out = createAssistantMessageEventStream();
			(async () => {
				for await (const ev of inner) {
					if (ev.type === "done") {
						const msg = {
							...ev.message,
							usage: {
								...ev.message.usage,
								input: exactInput,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: exactInput + ev.message.usage.output,
							},
						};
						out.push({ ...ev, message: msg });
						out.end(msg);
						return;
					}
					out.push(ev);
				}
			})();
			return out;
		};

		// Establish an append chain with several turns so the detector has a baseline reference.
		for (let i = 0; i < 4; i++) model.push(toolTurn(1_200, i + 1));
		model.push(finalTurn("Turn 1 done."));
		await harness.session.prompt("First prompt.");
		const tokensBefore = reportedInputs.at(-1)!;

		// Remove the large system section AND remove the `work` tool mid-session:
		// Pi appends a system message carrying sections: { "extra-docs": null } and toolsRemoved.
		includeExtraDocs = false;
		harness.session.setActiveToolsByName([]);
		model.push(finalTurn("Turn 2 done."));
		await harness.session.prompt("Second prompt.");
		const tokensAfter = reportedInputs.at(-1)!;

		// Prompt tokens genuinely dropped when the section/tool was removed, yet no silent-truncation plateau may fire.
		expect(tokensAfter).toBeLessThan(tokensBefore - 500);
		expect(stats.plateaus).toHaveLength(0);
		expect(stats.plateauReports).toHaveLength(0);
	});

	it("/tree branch navigation (session_tree) resets appliedSections, pendingSections, and prior-branch state", async () => {
		resetEntryIds();
		const stats = newStats();
		let handle: EngineHandle | undefined;
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false, keepRecentTokens: 1_000 } },
			extensionFactories: [
				workExtension,
				createContextEngine(
					{ stats },
					{
						onInstall: (installed: EngineHandle) => {
							handle = installed;
						},
					},
				),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const model = scriptedModel(harness);

		// Turn 1 on root branch.
		model.push(finalTurn("Root reply."));
		await harness.session.prompt("Root prompt.");
		const rootLeafId = harness.sessionManager.getLeafId()!;

		// Continue on Branch A: queue a section and force a cut so Branch A applies it.
		handle!.setSectionAtNextCut("penpi-memory", "BRANCH-A-ONLY-MEMORY");
		for (let i = 0; i < 4; i++) model.push(toolTurn(1_500, i + 10));
		model.push(finalTurn("Branch A reply."));
		await harness.session.prompt("Branch A prompt.");
		await harness.session.compact().catch(() => {});
		expect(handle!.appliedSection("penpi-memory")).toBe("BRANCH-A-ONLY-MEMORY");

		// Also queue another pending section on Branch A that hasn't cut yet.
		handle!.setSectionAtNextCut("penpi-memory", "BRANCH-A-PENDING-MEMORY");

		// Navigate back to the root leaf (Branch B) via navigateTree.
		const nav = await harness.session.navigateTree(rootLeafId, { summarize: false });
		expect(nav.cancelled).toBe(false);

		// Branch B has no cut carrying Branch A's section: appliedSection must be reset.
		expect(handle!.appliedSection("penpi-memory")).toBeUndefined();

		// Force a cut on Branch B: Branch A's pending section must NOT leak into Branch B.
		for (let i = 0; i < 4; i++) model.push(toolTurn(1_500, i + 40));
		model.push(finalTurn("Branch B reply."));
		await harness.session.prompt("Branch B prompt.");
		await harness.session.compact().catch(() => {});
		expect(handle!.appliedSection("penpi-memory")).toBeUndefined();
	});

	it("st.overflowRetries resets on agent_settled so a later prompt gets a fresh overflow retry budget", async () => {
		resetEntryIds();
		const stats = newStats();
		const lines: string[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-128k", contextWindow: 128_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				workExtension,
				createContextEngine({ stats, maxOverflowRetries: 1, log: (l) => lines.push(l) }),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const model = scriptedModel(harness);

		let failNext = 0;
		const original = harness.session.agent.streamFunction;
		harness.session.agent.streamFunction = async (m, context, options) => {
			if (failNext > 0) {
				failNext--;
				const stream = createAssistantMessageEventStream();
				const error = fauxAssistantMessage([], {
					stopReason: "error",
					errorMessage: "Your input exceeds the context window of this model",
				});
				Object.assign(error, { provider: m.provider, model: m.id, api: m.api });
				queueMicrotask(() => {
					stream.push({ type: "error", reason: "error", error });
					stream.end(error);
				});
				return stream;
			}
			return original(m, context, options);
		};

		// Prompt 1 exhausts its overflow retry budget (1/1 retry -> 2nd error settles in error without calibrate()).
		failNext = 2;
		await harness.session.prompt("Prompt 1.");
		expect(stats.overflowRetries, lines.join("\n")).toBe(1);
		expect(
			lines.some((l) => l.includes("overflow retry budget exhausted")),
			lines.join("\n"),
		).toBe(true);

		// Prompt 2 faces one overflow: retry budget must have reset on agent_settled.
		failNext = 1;
		model.push(finalTurn("Prompt 2 recovered."));
		await harness.session.prompt("Prompt 2.");
		expect(stats.overflowRetries, lines.join("\n")).toBe(2);
		const lastAssistant = harness.session.messages.filter((m) => m.role === "assistant").at(-1);
		expect(JSON.stringify(lastAssistant), lines.join("\n")).toContain("Prompt 2 recovered.");
	});

	it("settings rejects zero for pinUserMessages.capFraction and capMaxTokens (no uncapped verbatim bypass)", () => {
		const warnings: string[] = [];
		const opts = engineOptionsFromSettings(
			{
				pinUserMessages: { capFraction: 0, capMaxTokens: 0 },
			},
			(w) => warnings.push(w),
		);
		expect(opts.pinUserMessages).toBeTruthy();
		expect(opts.pinUserMessages?.capFraction).toBeUndefined();
		expect(opts.pinUserMessages?.capMaxTokens).toBeUndefined();
		expect(warnings.some((w) => /capFraction/.test(w))).toBe(true);
		expect(warnings.some((w) => /capMaxTokens/.test(w))).toBe(true);
	});

	it("serializer classifies unsigned Anthropic/Bedrock thinking blocks into asText rather than provider-stripped reasoning", () => {
		for (const target of [
			{
				api: "anthropic-messages",
				provider: "anthropic",
				modelId: "claude-sonnet-4-20250514",
				thinkingAsText: false,
			},
			{
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				modelId: "us.anthropic.claude-sonnet-4-20250514-v1:0",
				thinkingAsText: false,
			},
		]) {
			const msg: AgentMessage = {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "unsigned chain of thought" },
					{ type: "text", text: "visible answer" },
				],
				api: target.api,
				provider: target.provider,
				model: target.modelId,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1,
			};
			const parts = serializedParts(msg, target);
			expect(parts.asText).toBe(textTokens("unsigned chain of thought"));
			expect(parts.reasoning - (parts.asText ?? 0)).toBe(0);
			expect(parts.tokens).toBeGreaterThan(4 + textTokens("visible answer"));
		}
	});
});
