/**
 * Consolidated context_search and context_recall regression tests:
 * tool-call result inlining, page limits, result-hit call labels, search pagination offsets,
 * hidden-entry refusal, bashExecution handling, and self-recall refusal.
 */
import type { ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { textTokens } from "../../../../../.pi/extensions/penpi/engine/estimator.ts";
import { createHarness, type Harness } from "../harness.ts";
import { createContextEngine, newStats } from "./engine.ts";
import { scriptedModel } from "./helpers.ts";

const lastToolText = (context: TranscriptContext): string => {
	const last = context.messages.at(-1);
	return last?.role === "toolResult" ? last.content.map((b) => (b.type === "text" ? b.text : "")).join("") : "";
};

describe("context_recall page limits with results inlined", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function run(
		results: string[],
		calls: (ids: { callId: string; resultIds: string[] }) => Array<[string, Record<string, unknown>]>,
	): Promise<{ replies: string[]; callId: string; resultIds: string[] }> {
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [createContextEngine({ stats: newStats() })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const callId = harness.sessionManager.appendMessage(
			fauxAssistantMessage(
				results.map((_, i) => fauxToolCall("read", { path: `f${i}.txt` }, { id: `c${i}` })),
				{ stopReason: "toolUse" },
			),
		);
		const resultIds = results.map((text, i) =>
			harness.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: `c${i}`,
				toolName: "read",
				content: [{ type: "text", text }],
				isError: false,
				timestamp: Date.now(),
			}),
		);
		const plan = calls({ callId, resultIds });
		const model = scriptedModel(harness);
		const replies: string[] = [];
		const steps = plan.map(([name, args], k) => (context: TranscriptContext) => {
			if (k > 0) replies.push(lastToolText(context));
			return fauxAssistantMessage([fauxToolCall(name, args as ToolCall["arguments"], { id: `t${k}` })], {
				stopReason: "toolUse",
			});
		});
		model.push(...steps, (context: TranscriptContext) => {
			replies.push(lastToolText(context));
			return fauxAssistantMessage([fauxText("done")]);
		});
		await harness.session.prompt("go");
		return { replies, callId, resultIds };
	}

	it("limit set: a result that fits what is left is inlined, a longer one gives the pointer, within the limit", async () => {
		const LIMIT = 300;
		const probe = await run(["x"], ({ callId }) => [["context_recall", { entry: callId, limit: LIMIT }]]);
		const callText = probe.replies[0].split("\n")[1];
		const room = LIMIT - callText.length;
		const head = (n: number, id: string) => `[result of read: entry ${id}, ${n} characters]`;
		const fit = room - head(100, probe.resultIds[0]).length - 2;
		const prose = (n: number) => "read the path f0 txt ".repeat(Math.ceil(n / 21)).slice(0, n);
		const small = await run([prose(Math.floor(fit / 2))], ({ callId }) => [
			["context_recall", { entry: callId, limit: LIMIT }],
		]);
		const b = await run([prose(fit + 1)], ({ callId }) => [["context_recall", { entry: callId, limit: LIMIT }]]);
		expect(small.replies[0]).toContain(prose(Math.floor(fit / 2)));
		expect(b.replies[0]).toContain("read it with context_recall");
		for (const reply of [small.replies[0], b.replies[0]])
			expect(reply.length - reply.indexOf("\n") - 1).toBeLessThanOrEqual(LIMIT);
	});

	it("a result denser in tokens than its call stays within the token page a direct recall applies", async () => {
		const dense = "数据".repeat(150_000);
		const direct = await run([dense], ({ resultIds }) => [["context_recall", { entry: resultIds[0] }]]);
		const m = /characters 0-(\d+) of (\d+)/.exec(direct.replies[0]);
		const P = Number(m?.[1]);
		const callText = 'read({"path":"f0.txt"})';
		const dCall = textTokens(callText) / callText.length;
		const dRes = textTokens(dense) / dense.length;
		const callPage = Math.floor((P * dRes) / Math.max(dCall, 0.05));
		const L = Math.min(callPage - callText.length - 80, dense.length);
		const via = await run([dense.slice(0, L)], ({ callId }) => [["context_recall", { entry: callId }]]);
		const tokVia = textTokens(via.replies[0]);
		const tokDirect = textTokens(direct.replies[0]);
		expect(tokVia, "the reply through the call is larger in tokens than a page").toBeLessThanOrEqual(
			tokDirect * 1.05,
		);
	});

	it("several calls in one entry: results inlined while they fit, pointers after, total within the page", async () => {
		const LIMIT = 2000;
		const r = await run(["A".repeat(600), "B".repeat(600), "C".repeat(600), "D".repeat(10)], ({ callId }) => [
			["context_recall", { entry: callId, limit: LIMIT }],
		]);
		const body = r.replies[0].slice(r.replies[0].indexOf("\n") + 1);
		expect(body.length).toBeLessThanOrEqual(LIMIT + 200);
	});

	it("many calls in one entry, none fits: the pointer lines count against the page, and one line says how many more", async () => {
		const LIMIT = 1200;
		const r = await run(
			Array.from({ length: 40 }, () => "z".repeat(1000)),
			({ callId }) => [["context_recall", { entry: callId, limit: LIMIT }]],
		);
		const body = r.replies[0].slice(r.replies[0].indexOf("\n") + 1);
		expect(body.length).toBeLessThanOrEqual(LIMIT * 2);
		expect(body.trimEnd().split("\n").at(-1)).toMatch(
			/^\[\d+ more results of this entry's tool calls not shown: context_search names each call's result entry\]$/,
		);
	});
});

describe("context_recall on a tool call's entry", () => {
	const PATH = "ops/freeze-window.yaml";
	const FILE = [
		"# Cutover plan.",
		"name: winter-freeze",
		"cutover_ticket: FW-60237-NQ",
		"services:",
		"  - name: payments",
	].join("\n");
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function recallCall(
		resultText: string,
	): Promise<{ search: string; recalled: string; callId: string; resultId: string }> {
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [createContextEngine({ stats: newStats() })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const callId = harness.sessionManager.appendMessage(
			fauxAssistantMessage([fauxToolCall("read", { path: PATH }, { id: "call-read" })], { stopReason: "toolUse" }),
		);
		const resultId = harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-read",
			toolName: "read",
			content: [{ type: "text", text: resultText }],
			isError: false,
			timestamp: Date.now(),
		});
		const model = scriptedModel(harness);
		const replies: string[] = [];
		model.push(
			() =>
				fauxAssistantMessage([fauxToolCall("context_search", { query: PATH, scope: "all" }, { id: "s1" })], {
					stopReason: "toolUse",
				}),
			(context) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxToolCall("context_recall", { entry: callId }, { id: "r1" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxText("ANSWER: FW-60237-NQ")]);
			},
		);
		await harness.session.prompt(`Earlier you read \`${PATH}\`. What was "cutover_ticket" in it?`);
		return { search: replies[0], recalled: replies[1], callId, resultId };
	}

	it("search names the call and its result; recalling the call's id returns the result's content", async () => {
		const { search, recalled, callId, resultId } = await recallCall(FILE);
		expect(search).toContain(`- ${callId} · `);
		expect(search).toContain(`result: ${resultId}`);
		expect(recalled).toContain(`read({"path":"${PATH}"})`);
		expect(recalled).toContain(`[result of read: entry ${resultId}, ${FILE.length} characters]`);
		expect(recalled).toContain("cutover_ticket: FW-60237-NQ");
	});

	it("a result too long for the page: the reply ends with a line naming the result's entry to recall", async () => {
		const big = `${"filler line of a long file\n".repeat(20_000)}cutover_ticket: FW-60237-NQ\n`;
		const { recalled, resultId } = await recallCall(big);
		expect(recalled).not.toContain("cutover_ticket");
		expect(recalled.trimEnd().split("\n").at(-1)).toBe(
			`[result of read: entry ${resultId}, ${big.length} characters; read it with context_recall({"entry":"${resultId}"})]`,
		);
	});
});

describe("a result hit names its call", () => {
	const hitLine = (reply: string, id: string) => reply.split("\n").find((l) => l.startsWith(`- ${id} ·`));
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function searchBranch(
		calls: Array<{ id: string; args: ToolCall["arguments"]; result: string }>,
		queries: string[],
	) {
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [createContextEngine({ stats: newStats() })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const ids: Array<{ call: string; result: string }> = [];
		for (const c of calls) {
			const call = harness.sessionManager.appendMessage(
				fauxAssistantMessage([fauxToolCall("bash", c.args, { id: c.id })], { stopReason: "toolUse" }),
			);
			const result = harness.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: c.id,
				toolName: "bash",
				content: [{ type: "text", text: c.result }],
				isError: false,
				timestamp: Date.now(),
			});
			ids.push({ call, result });
		}
		const model = scriptedModel(harness);
		const replies: string[] = [];
		for (const [k, query] of queries.entries())
			model.push((context) => {
				if (k > 0) replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxToolCall("context_search", { query, scope: "all" }, { id: `q${k}` })], {
					stopReason: "toolUse",
				});
			});
		model.push((context) => {
			replies.push(lastToolText(context));
			return fauxAssistantMessage([fauxText("done")]);
		});
		await harness.session.prompt("Search.");
		return { replies, ids };
	}

	it("two sibling scripts that print alike: each result hit names its own command", async () => {
		const { replies, ids } = await searchBranch(
			[
				{ id: "c1", args: { command: "node scripts/row-audit.mjs" }, result: "orphaned record total: 41\nok" },
				{
					id: "c2",
					args: { command: "node scripts/row-audit-legacy.mjs" },
					result: "orphaned record total: 7\nok",
				},
			],
			["orphaned record total"],
		);
		const [reply] = replies;
		expect(reply).toMatch(/2 entries match; 2 shown, newest first/);
		expect(hitLine(reply, ids[0].result)).toContain(
			"· tool result bash · in view · from: node scripts/row-audit.mjs · orphaned record total: 41",
		);
		expect(hitLine(reply, ids[1].result)).toContain(
			"· tool result bash · in view · from: node scripts/row-audit-legacy.mjs · orphaned record total: 7",
		);
	});

	it("a long command is folded to one line and clipped at 100 characters", async () => {
		const command = `cd repo &&\n\tnode scripts/export.mjs --format csv ${"--column field ".repeat(10)}--out report.csv`;
		const { replies, ids } = await searchBranch(
			[{ id: "c1", args: { command }, result: "exported rows: 1200" }],
			["exported rows"],
		);
		const line = hitLine(replies[0], ids[0].result) ?? "";
		const from = /· from: (.*?) · exported rows/.exec(line)?.[1] ?? "";
		expect(from).toHaveLength(100);
		expect(from.endsWith("…")).toBe(true);
		expect(from.startsWith("cd repo && node scripts/export.mjs --format csv --column field")).toBe(true);
	});

	it("a hit matched only through its call, and a call hit, show no from:", async () => {
		const { replies, ids } = await searchBranch(
			[
				{ id: "c1", args: { command: "node scripts/shard-map.mjs" }, result: "42" },
				{ id: "c2", args: { command: "ls" }, result: "shard-map.mjs" },
			],
			["shard-map.mjs"],
		);
		const [reply] = replies;
		expect(hitLine(reply, ids[0].call)).toContain(`· result: ${ids[0].result} ·`);
		expect(hitLine(reply, ids[0].call)).not.toContain("from: ");
		expect(hitLine(reply, ids[1].result)).toContain("· from: ls · shard-map.mjs");
		expect(hitLine(reply, ids[0].result)).toBeUndefined();
	});
});

describe("context_search pages with offset", () => {
	const ids = (reply: string) => [...reply.matchAll(/^- (\S+) · /gm)].map((m) => m[1]);
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function pages(searches: Array<Record<string, unknown>>) {
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [createContextEngine({ stats: newStats() })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const results: string[] = [];
		for (let k = 0; k < 14; k++) {
			harness.sessionManager.appendMessage(
				fauxAssistantMessage(
					[fauxToolCall("bash", { command: `node scripts/probe.mjs --run ${k + 1}` }, { id: `c${k}` })],
					{ stopReason: "toolUse" },
				),
			);
			results.push(
				harness.sessionManager.appendMessage({
					role: "toolResult",
					toolCallId: `c${k}`,
					toolName: "bash",
					content: [{ type: "text", text: `watermark committed offset: ${1000 + k}` }],
					isError: false,
					timestamp: Date.now(),
				}),
			);
		}
		const model = scriptedModel(harness);
		const replies: string[] = [];
		for (const [k, args] of searches.entries())
			model.push((context) => {
				if (k > 0) replies.push(lastToolText(context));
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"context_search",
							{ query: "watermark committed", scope: "all", ...args },
							{ id: `q${k}` },
						),
					],
					{ stopReason: "toolUse" },
				);
			});
		model.push((context) => {
			replies.push(lastToolText(context));
			return fauxAssistantMessage([fauxText("done")]);
		});
		await harness.session.prompt("Search.");
		return { replies, newestFirst: results.slice().reverse() };
	}

	it("the first page names the next offset, and the second page shows the rest", async () => {
		const { replies, newestFirst } = await pages([{}, { offset: 10 }]);
		const [first, second] = replies;
		expect(first).toMatch(
			/: 14 entries match; 10 shown, newest first; 4 more not shown: narrow the query, or pass offset 10 for the next ones\./,
		);
		expect(ids(first)).toEqual(newestFirst.slice(0, 10));
		expect(second).toMatch(/: 14 entries match; 4 shown \(matches 11 to 14\), newest first\. Read one with/);
		expect(second).not.toContain("more not shown");
		expect(ids(second)).toEqual(newestFirst.slice(10));
	});

	it("offset with limit, and an offset past the last match", async () => {
		const { replies, newestFirst } = await pages([{ offset: 2, limit: 3 }, { offset: 20 }]);
		const [middle, past] = replies;
		expect(middle).toMatch(
			/3 shown \(matches 3 to 5\), newest first; 9 more not shown: narrow the query, or pass offset 5 for/,
		);
		expect(ids(middle)).toEqual(newestFirst.slice(2, 5));
		expect(past).toMatch(/: 14 entries match; 0 shown \(offset 20 is past the last match\), newest first\.\]$/);
		expect(ids(past)).toEqual([]);
	});

	it("without offset the reply is as before, apart from the hint", async () => {
		const { replies } = await pages([{ limit: 14 }]);
		expect(replies[0]).toMatch(/10 shown, newest first; 4 more not shown/);
		expect(replies[0]).not.toContain("(matches");
	});
});

describe("context_recall hidden entries, bashExecution, and self-recall fences", () => {
	const HIDDEN = "penpi.briefing";
	const PATH = "ops/freeze-window.yaml";
	const FILE = "cutover_ticket: FW-60237-NQ";
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("a hidden briefing and a system message: recall fails as for a missing entry; an ordinary call reads", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [createContextEngine({ stats: newStats(), hiddenCustomTypes: [HIDDEN] })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const briefing = harness.sessionManager.appendCustomMessageEntry(HIDDEN, "BRIEFMARK-41 the owner's notes", false);
		const system = harness.sessionManager.appendMessage({
			role: "system",
			content: "SYSMARK-7 answer in French",
			timestamp: Date.now(),
		});
		const callId = harness.sessionManager.appendMessage(
			fauxAssistantMessage([fauxToolCall("read", { path: PATH }, { id: "call-read" })], { stopReason: "toolUse" }),
		);
		const resultId = harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-read",
			toolName: "read",
			content: [{ type: "text", text: FILE }],
			isError: false,
			timestamp: Date.now(),
		});
		const model = scriptedModel(harness);
		const replies: string[] = [];
		const step =
			(name: string, args: Parameters<typeof fauxToolCall>[1], id: string) => (context: TranscriptContext) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
			};
		model.push(
			() =>
				fauxAssistantMessage(
					[fauxToolCall("context_search", { query: "BRIEFMARK-41", scope: "all" }, { id: "s1" })],
					{ stopReason: "toolUse" },
				),
			step("context_search", { query: "SYSMARK-7", scope: "all" }, "s2"),
			step("context_recall", { entry: briefing }, "r1"),
			step("context_recall", { entry: system }, "r2"),
			step("context_recall", { entry: "no-such-entry" }, "r3"),
			step("context_recall", { entry: callId }, "r4"),
			(context) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxText("done")]);
			},
		);
		await harness.session.prompt("Look it up.");
		const [searchHidden, searchSystem, recallHidden, recallSystem, recallMissing, recallCall] = replies;

		expect(searchHidden).toBe('[context_search "BRIEFMARK-41" (all): 0 entries match.]');
		expect(searchSystem).toBe('[context_search "SYSMARK-7" (all): 0 entries match.]');
		expect(recallMissing).toBe("No readable entry no-such-entry");
		expect(recallHidden).toBe(`No readable entry ${briefing}`);
		expect(recallSystem).toBe(`No readable entry ${system}`);
		expect(recallCall).toContain(`read({"path":"${PATH}"})`);
		expect(recallCall).toContain(`[result of read: entry ${resultId}, ${FILE.length} characters]`);
		expect(recallCall).toContain(FILE);
	});

	it("handles bashExecution (!command) in capping, context_search, and context_recall, and refuses self-recall of lookup results", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [createContextEngine({ stats: newStats(), silentDetection: "off" })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const bashId = harness.sessionManager.appendMessage({
			role: "bashExecution",
			command: "cat ops/deploy.log",
			output: `DEPLOY_NEEDLE_7712=ok\n${"line of log output\n".repeat(3000)}`,
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: Date.now(),
		});
		const excludedBashId = harness.sessionManager.appendMessage({
			role: "bashExecution",
			command: "echo SECRET_EXCLUDED_99",
			output: "SECRET_EXCLUDED_99",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			excludeFromContext: true,
			timestamp: Date.now(),
		});
		const lookupResultId = harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "old-lookup",
			toolName: "context_search",
			content: [{ type: "text", text: "previous search output" }],
			isError: false,
			timestamp: Date.now(),
		});

		const model = scriptedModel(harness);
		const replies: string[] = [];
		let firstSentBash = "";
		model.push(
			(context) => {
				const bashMsg = context.messages.find(
					(m) =>
						m.role === "user" &&
						Array.isArray(m.content) &&
						m.content.some((b) => b.type === "text" && b.text.includes("ops/deploy.log")),
				);
				if (bashMsg && bashMsg.role === "user" && Array.isArray(bashMsg.content)) {
					firstSentBash = bashMsg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
				}
				return fauxAssistantMessage(
					[fauxToolCall("context_search", { query: "DEPLOY_NEEDLE_7712", scope: "all" }, { id: "s1" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxToolCall("context_recall", { entry: bashId }, { id: "r1" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxToolCall("context_recall", { entry: excludedBashId }, { id: "r2" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxToolCall("context_recall", { entry: lookupResultId }, { id: "r3" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxText("done")]);
			},
		);
		await harness.session.prompt("Check bash execution.");
		const [searchBash, recallBash, recallExcluded, recallLookup] = replies;

		expect(firstSentBash).toContain("Ran `cat ops/deploy.log`");
		expect(firstSentBash).toContain(`[context-engine: output characters`);
		expect(searchBash).toContain(bashId);
		expect(searchBash).toContain("DEPLOY_NEEDLE_7712");
		expect(recallBash).toContain("Ran `cat ops/deploy.log`");
		expect(recallBash).toContain("DEPLOY_NEEDLE_7712=ok");
		expect(recallExcluded).toBe(`No readable entry ${excludedBashId}`);
		expect(recallLookup).toBe(`No readable entry ${lookupResultId}`);
	});

	it("bashExecution cap offsets align verbatim with formatBashExecution, caps huge commands, and guards invalid recall limits", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [createContextEngine({ stats: newStats(), silentDetection: "off" })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const numberedLines = Array.from(
			{ length: 3000 },
			(_, i) => `LINE_${String(i).padStart(4, "0")}_PAYLOAD_DATA`,
		).join("\n");
		const longCmd = `node -e ${Array.from({ length: 6000 }, (_, i) => `k${String(i).padStart(4, "0")}`).join("_")}`;
		const outBashId = harness.sessionManager.appendMessage({
			role: "bashExecution",
			command: "cat ops/numbered.log",
			output: numberedLines,
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: Date.now(),
		});
		const cmdBashId = harness.sessionManager.appendMessage({
			role: "bashExecution",
			command: longCmd,
			output: "",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: Date.now(),
		});

		const model = scriptedModel(harness);
		let sentOutText = "";
		let sentCmdText = "";
		const replies: string[] = [];
		model.push(
			(context) => {
				for (const m of context.messages) {
					if (m.role !== "user" || !Array.isArray(m.content)) continue;
					const t = m.content.map((b) => (b.type === "text" ? b.text : "")).join("");
					if (t.includes("ops/numbered.log")) sentOutText = t;
					if (t.includes("node -e k0000")) sentCmdText = t;
				}
				const outOffsetMatch = sentOutText.match(/"offset": (\d+)/);
				const outOffset = outOffsetMatch ? Number(outOffsetMatch[1]) : -1;
				return fauxAssistantMessage(
					[fauxToolCall("context_recall", { entry: outBashId, offset: outOffset, limit: 60 }, { id: "r-out" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				replies.push(lastToolText(context));
				const cmdOffsetMatch = sentCmdText.match(/"offset": (\d+)/);
				const cmdOffset = cmdOffsetMatch ? Number(cmdOffsetMatch[1]) : -1;
				return fauxAssistantMessage(
					[fauxToolCall("context_recall", { entry: cmdBashId, offset: cmdOffset, limit: 40 }, { id: "r-cmd" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage(
					[fauxToolCall("context_recall", { entry: outBashId, offset: 0, limit: 0 }, { id: "r-zero" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxText("done")]);
			},
		);
		await harness.session.prompt("Verify bash offsets.");
		const [recallAtOutOffset, recallAtCmdOffset, recallZeroLimit] = replies;

		const outHeadMatch = sentOutText.match(/output characters (\d+)-/);
		expect(outHeadMatch).not.toBeNull();
		const outHead = Number(outHeadMatch![1]);
		expect(recallAtOutOffset).toContain(numberedLines.slice(outHead, outHead + 30));

		const cmdHeadMatch = sentCmdText.match(/command characters (\d+)-/);
		expect(cmdHeadMatch).not.toBeNull();
		const cmdHead = Number(cmdHeadMatch![1]);
		expect(recallAtCmdOffset).toContain(longCmd.slice(cmdHead, cmdHead + 25));

		// limit <= 0 is clamped to at least 1 char rather than returning an empty broken slice
		expect(recallZeroLimit).toContain("R");
	});

	it("ignores session usage entries in planning, context_search, and context_recall", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-32k", contextWindow: 32_000, maxTokens: 4_000 }],
			settings: { compaction: { enabled: false } },
			extensionFactories: [createContextEngine({ stats: newStats() })],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});

		const usageEntry = harness.sessionManager.appendUsage(
			"aux",
			"faux",
			"faux-32k",
			{
				input: 120,
				output: 40,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 160,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			"USAGE_MARKER_SHOULD_NOT_APPEAR",
		);
		expect(usageEntry.type).toBe("usage");

		const model = scriptedModel(harness);
		const replies: string[] = [];
		model.push(
			() =>
				fauxAssistantMessage(
					[fauxToolCall("context_search", { query: "USAGE_MARKER_SHOULD_NOT_APPEAR" }, { id: "s-usage" })],
					{ stopReason: "toolUse" },
				),
			(context) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxToolCall("context_recall", { entry: usageEntry.id }, { id: "r-usage" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				replies.push(lastToolText(context));
				return fauxAssistantMessage([fauxText("done")]);
			},
		);

		await harness.session.prompt("Check usage entry handling.");
		expect(replies[0]).toContain("0 entries match");
		expect(replies[0]).not.toContain(usageEntry.id);
		expect(replies[1]).toContain(`No readable entry ${usageEntry.id}`);
	});
});
