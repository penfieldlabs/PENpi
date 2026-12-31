/**
 * Print mode with the context engine's length continuation (ADR 0032), against the real AgentSession.
 *
 * `pi -p` used to print only the last assistant message, so an answer continued after an
 * output-limit stop came out as its final part only. stdout must carry the complete final
 * answer, every continuation part and nothing else; a budget that runs out exits non-zero
 * with one line on stderr.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installPenpiEngine } from "../../../.pi/extensions/penpi/engine/entry.ts";
import { resolveOptions } from "../../../.pi/extensions/penpi/engine/options.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { CurrentRunAnswerTracker, runPrintMode } from "../src/modes/print-mode.ts";
import { createHarnessWithExtensions, fauxModel, type Harness } from "./test-harness.ts";

// PENpi's context engine, as the extension installs it (default settings).
const penpi = (pi: any) => void installPenpiEngine(pi, { registerCommand: true }, { settings: {}, env: {} });
const MAX_LENGTH_CONTINUATIONS = resolveOptions({}).maxLengthContinuations;

const cutOff = (text: string) => ({ text, stopReason: "length" as const, usage: { output: 16_384 } });

function runtimeFor(h: Harness) {
	return {
		session: h.session,
		setRebindSession: () => {},
		newSession: async () => undefined,
		fork: async () => ({ cancelled: true }),
		switchSession: async () => undefined,
		dispose: async () => {},
	} as unknown as Parameters<typeof runPrintMode>[0];
}

async function printMode(h: Harness, prompt: string) {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
		chunk: string | Uint8Array,
		...rest: any[]
	) => {
		stdout.push(String(chunk));
		const callback = rest.find((arg) => typeof arg === "function");
		callback?.();
		return true;
	}) as typeof process.stdout.write);
	const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		stderr.push(args.map(String).join(" "));
	});
	try {
		const exitCode = await runPrintMode(runtimeFor(h), { mode: "text", initialMessage: prompt });
		return { exitCode, stdout: stdout.join(""), stderr };
	} finally {
		outSpy.mockRestore();
		errSpy.mockRestore();
	}
}

describe("print mode with the context engine's length continuation", () => {
	let h: Harness | undefined;
	let agentDir: string;
	let savedAgentDir: string | undefined;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "penpi-print-agent-"));
		savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});
	afterEach(() => {
		h?.cleanup();
		h = undefined;
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("prints every continuation part of the final answer", async () => {
		h = await createHarnessWithExtensions({
			model: { ...fauxModel, contextWindow: 200_000 },
			responses: [cutOff("The answer starts here, "), cutOff("goes on here, "), "and ends here."],
			extensionFactories: [penpi],
		});

		const result = await printMode(h, "write it all");

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("The answer starts here, goes on here, and ends here.\n");
		expect(result.stderr).toEqual([]);
	});

	it("leaves out narration from tool steps before the final answer", async () => {
		h = await createHarnessWithExtensions({
			model: { ...fauxModel, contextWindow: 200_000 },
			responses: [
				{ text: "Let me look at the file first.", toolCalls: [{ name: "read", args: { path: "missing.txt" } }] },
				cutOff("Final part one, "),
				"final part two.",
			],
			extensionFactories: [penpi],
		});

		const result = await printMode(h, "answer after a tool step");

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("Final part one, final part two.\n");
	});

	it(`exits non-zero with one stderr line when ${MAX_LENGTH_CONTINUATIONS} continuations are not enough`, async () => {
		h = await createHarnessWithExtensions({
			model: { ...fauxModel, contextWindow: 200_000 },
			responses: [cutOff("A"), cutOff("B"), cutOff("C"), cutOff("D"), "UNREACHED"],
			extensionFactories: [penpi],
		});

		const result = await printMode(h, "never finishes");

		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toHaveLength(1);
		expect(result.stderr[0]).toMatch(/output token limit/);
		expect(result.stdout).not.toContain("UNREACHED");
	});

	it("still prints a plain answer unchanged", async () => {
		h = await createHarnessWithExtensions({
			model: { ...fauxModel, contextWindow: 200_000 },
			responses: ["Just one part."],
			extensionFactories: [penpi],
		});

		const result = await printMode(h, "hi");

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("Just one part.\n");
	});

	it("preserves earlier continuation segments when a mid-continuation attempt hits a transient retryable error and succeeds on retry", async () => {
		h = await createHarnessWithExtensions({
			model: { ...fauxModel, contextWindow: 200_000 },
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 } },
			responses: [cutOff("Part 1"), { error: "529 Overloaded", stopReason: "error" }, " Part 2"],
			extensionFactories: [penpi],
		});

		const result = await printMode(h, "continue after retry");

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("Part 1 Part 2\n");
		expect(result.stderr).toEqual([]);
	});

	it("preserves all continuation segments across multiple consecutive retries and multi-part continuations", async () => {
		h = await createHarnessWithExtensions({
			model: { ...fauxModel, contextWindow: 200_000 },
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 } },
			responses: [
				cutOff("Part 1"),
				{ error: "529 Overloaded", stopReason: "error" },
				{ error: "429 rate limit exceeded", stopReason: "error" },
				cutOff(" Part 2"),
				{ error: "503 Service Unavailable", stopReason: "error" },
				" Part 3",
			],
			extensionFactories: [penpi],
		});

		const result = await printMode(h, "multi retry continuation");

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("Part 1 Part 2 Part 3\n");
		expect(result.stderr).toEqual([]);
	});

	it("still excludes earlier tool narration when a continuation recovers from a transient retryable error", async () => {
		h = await createHarnessWithExtensions({
			model: { ...fauxModel, contextWindow: 200_000 },
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 } },
			responses: [
				{ text: "Checking file first.", toolCalls: [{ name: "read", args: { path: "missing.txt" } }] },
				cutOff("Answer part 1"),
				{ error: "529 Overloaded", stopReason: "error" },
				" and part 2.",
			],
			extensionFactories: [penpi],
		});

		const result = await printMode(h, "tool then continuation retry");

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("Answer part 1 and part 2.\n");
		expect(result.stderr).toEqual([]);
	});

	it("reports terminal error to stderr with empty stdout and exit 1 when retries are exhausted mid-continuation", async () => {
		h = await createHarnessWithExtensions({
			model: { ...fauxModel, contextWindow: 200_000 },
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, maxAgentDelayMs: 5 } },
			responses: [
				cutOff("Part 1"),
				{ error: "529 Overloaded attempt 1", stopReason: "error" },
				{ error: "529 Overloaded attempt 2", stopReason: "error" },
				{ error: "529 Overloaded final", stopReason: "error" },
			],
			extensionFactories: [penpi],
		});

		const result = await printMode(h, "exhaust retries");

		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr.join("\n")).toContain("529 Overloaded final");
	});

	it("reports terminal non-retryable error to stderr with empty stdout and exit 1 mid-continuation", async () => {
		h = await createHarnessWithExtensions({
			model: { ...fauxModel, contextWindow: 200_000 },
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 } },
			responses: [cutOff("Part 1"), { error: "401 Unauthorized: invalid API key", stopReason: "error" }],
			extensionFactories: [penpi],
		});

		const result = await printMode(h, "non-retryable error");

		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr.join("\n")).toContain("401 Unauthorized");
	});

	it("reports aborted mid-continuation attempt to stderr with empty stdout and exit 1", async () => {
		h = await createHarnessWithExtensions({
			model: { ...fauxModel, contextWindow: 200_000 },
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 } },
			responses: [cutOff("Part 1"), { error: "Request aborted by user", stopReason: "aborted" }],
			extensionFactories: [penpi],
		});

		const result = await printMode(h, "aborted continuation");

		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr.join("\n")).toContain("Request aborted by user");
	});

	it("recovers cleanly when the initial turn itself hits a transient retryable error before succeeding", async () => {
		h = await createHarnessWithExtensions({
			model: { ...fauxModel, contextWindow: 200_000 },
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 } },
			responses: [{ error: "529 Overloaded", stopReason: "error" }, "Recovered initial answer."],
			extensionFactories: [penpi],
		});

		const result = await printMode(h, "initial retry");

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("Recovered initial answer.\n");
		expect(result.stderr).toEqual([]);
	});
});

function makeAssistant(
	text: string,
	stopReason: AssistantMessage["stopReason"],
	errorMessage?: string,
): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		timestamp: Date.now(),
	};
}

describe("CurrentRunAnswerTracker retry and omission edge cases", () => {
	it("preserves terminal error if a retry is cancelled before a replacement attempt runs", () => {
		const part1 = makeAssistant("Part 1", "length");
		const err = makeAssistant("", "error", "529 Overloaded");
		const entries = new Map<string, SessionEntry>([
			[
				"e-part1",
				{ type: "message", id: "e-part1", parentId: null, timestamp: new Date().toISOString(), message: part1 },
			],
			[
				"e-err",
				{ type: "message", id: "e-err", parentId: "e-part1", timestamp: new Date().toISOString(), message: err },
			],
		]);
		const tracker = new CurrentRunAnswerTracker((id) => entries.get(id));

		tracker.onEvent({ type: "message_end", message: part1 });
		tracker.onEvent({
			type: "entry_appended",
			entry: {
				type: "custom_message",
				id: "e-cont",
				parentId: "e-part1",
				timestamp: new Date().toISOString(),
				customType: "penpi-continue",
				content: "continue",
				display: false,
			},
		});
		tracker.onEvent({ type: "message_end", message: err });
		tracker.onEvent({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 1,
			errorMessage: "529 Overloaded",
		});
		tracker.onEvent({
			type: "entry_appended",
			entry: {
				type: "context_edit",
				id: "e-omit",
				parentId: "e-err",
				timestamp: new Date().toISOString(),
				targetId: "e-err",
				replacement: null,
			},
		});
		tracker.onEvent({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" });

		expect(tracker.getFinalParts()).toEqual([err]);
	});

	it("restores prior continuation segments when engine recovery omits the failed attempt via context_edit without auto_retry_start", () => {
		const part1 = makeAssistant("Part 1", "length");
		const err = makeAssistant("", "error", "max_tokens too high");
		const part2 = makeAssistant(" Part 2", "stop");
		const entries = new Map<string, SessionEntry>([
			[
				"e-part1",
				{ type: "message", id: "e-part1", parentId: null, timestamp: new Date().toISOString(), message: part1 },
			],
			[
				"e-err",
				{ type: "message", id: "e-err", parentId: "e-part1", timestamp: new Date().toISOString(), message: err },
			],
		]);
		const tracker = new CurrentRunAnswerTracker((id) => entries.get(id));

		tracker.onEvent({ type: "message_end", message: part1 });
		tracker.onEvent({
			type: "entry_appended",
			entry: {
				type: "custom_message",
				id: "e-cont",
				parentId: "e-part1",
				timestamp: new Date().toISOString(),
				customType: "penpi-continue",
				content: "continue",
				display: false,
			},
		});
		tracker.onEvent({ type: "message_end", message: err });
		tracker.onEvent({
			type: "entry_appended",
			entry: {
				type: "context_edit",
				id: "e-omit",
				parentId: "e-err",
				timestamp: new Date().toISOString(),
				targetId: "e-err",
				replacement: null,
			},
		});
		tracker.onEvent({ type: "message_end", message: part2 });

		expect(tracker.getFinalParts()).toEqual([part1, part2]);
	});

	it("breaks continuation if context_edit omits an earlier valid part instead of the failed attempt", () => {
		const part1 = makeAssistant("Part 1", "length");
		const err = makeAssistant("", "error", "529 Overloaded");
		const part2 = makeAssistant("Fresh Part 2", "stop");
		const entries = new Map<string, SessionEntry>([
			[
				"e-part1",
				{ type: "message", id: "e-part1", parentId: null, timestamp: new Date().toISOString(), message: part1 },
			],
			[
				"e-err",
				{ type: "message", id: "e-err", parentId: "e-part1", timestamp: new Date().toISOString(), message: err },
			],
		]);
		const tracker = new CurrentRunAnswerTracker((id) => entries.get(id));

		tracker.onEvent({ type: "message_end", message: part1 });
		tracker.onEvent({
			type: "entry_appended",
			entry: {
				type: "custom_message",
				id: "e-cont",
				parentId: "e-part1",
				timestamp: new Date().toISOString(),
				customType: "penpi-continue",
				content: "continue",
				display: false,
			},
		});
		tracker.onEvent({ type: "message_end", message: err });
		tracker.onEvent({
			type: "entry_appended",
			entry: {
				type: "context_edit",
				id: "e-omit-part1",
				parentId: "e-err",
				timestamp: new Date().toISOString(),
				targetId: "e-part1",
				replacement: null,
			},
		});
		tracker.onEvent({ type: "message_end", message: part2 });

		expect(tracker.getFinalParts()).toEqual([part2]);
	});

	it("breaks continuation if overflow compaction runs after omitting a failed attempt", () => {
		const part1 = makeAssistant("Part 1", "length");
		const err = makeAssistant("", "error", "prompt is too long");
		const part2 = makeAssistant("Post-compaction answer", "stop");
		const entries = new Map<string, SessionEntry>([
			[
				"e-part1",
				{ type: "message", id: "e-part1", parentId: null, timestamp: new Date().toISOString(), message: part1 },
			],
			[
				"e-err",
				{ type: "message", id: "e-err", parentId: "e-part1", timestamp: new Date().toISOString(), message: err },
			],
		]);
		const tracker = new CurrentRunAnswerTracker((id) => entries.get(id));

		tracker.onEvent({ type: "message_end", message: part1 });
		tracker.onEvent({
			type: "entry_appended",
			entry: {
				type: "custom_message",
				id: "e-cont",
				parentId: "e-part1",
				timestamp: new Date().toISOString(),
				customType: "penpi-continue",
				content: "continue",
				display: false,
			},
		});
		tracker.onEvent({ type: "message_end", message: err });
		tracker.onEvent({
			type: "entry_appended",
			entry: {
				type: "context_edit",
				id: "e-omit",
				parentId: "e-err",
				timestamp: new Date().toISOString(),
				targetId: "e-err",
				replacement: null,
			},
		});
		tracker.onEvent({ type: "compaction_start", reason: "overflow" });
		tracker.onEvent({
			type: "compaction_end",
			reason: "overflow",
			result: undefined,
			aborted: false,
			willRetry: true,
		});
		tracker.onEvent({ type: "message_end", message: part2 });

		expect(tracker.getFinalParts()).toEqual([part2]);
	});
});
