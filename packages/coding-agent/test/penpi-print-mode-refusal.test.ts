/**
 * Regression tests for print-mode stale assistant output and compaction-enabled refusal
 * exit codes, diagnostics, protocol integrity, and RPC semantics.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installPenpiEngine } from "../../../.pi/extensions/penpi/engine/entry.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { InputEventResult } from "../src/core/extensions/index.ts";
import { restoreStdout } from "../src/core/output-guard.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import type { Settings } from "../src/core/settings-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { ExtensionFactory } from "../src/index.ts";
import { type PrintModeOptions, runPrintMode } from "../src/modes/print-mode.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createFauxStreamFn, type FauxResponseInput, type FauxStreamFnState, fauxModel } from "./test-harness.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

const penpiEngine: ExtensionFactory = (pi) => {
	installPenpiEngine(pi, { registerCommand: true }, { settings: {}, env: {} });
};

interface SessionFixture {
	session: AgentSession;
	sessionManager: SessionManager;
	runtimeHost: AgentSessionRuntime;
	faux: FauxStreamFnState;
	sessionFile: string | undefined;
	tempDir: string;
	readSessionFile: () => string | undefined;
	cleanup: () => void;
}

async function createSessionFixture(options: {
	tempDir?: string;
	sessionFile?: string;
	responses?: FauxResponseInput[];
	settings?: Partial<Settings>;
	extensionFactories?: ExtensionFactory[];
}): Promise<SessionFixture> {
	const ownTempDir = options.tempDir === undefined;
	const tempDir = options.tempDir ?? mkdtempSync(join(tmpdir(), "penpi-refusal-"));
	const sessionDir = join(tempDir, "sessions");
	mkdirSync(sessionDir, { recursive: true });

	const model = { ...fauxModel, contextWindow: 200_000 };
	const { streamFn, state: faux } = createFauxStreamFn(options.responses ?? ["NEW ANSWER"]);
	const sessionManager = options.sessionFile
		? SessionManager.open(options.sessionFile, sessionDir)
		: SessionManager.create(tempDir, sessionDir);
	const existing = sessionManager.buildSessionContext();

	const agent = new Agent({
		getApiKey: () => "faux-key",
		initialState: {
			model,
			systemPrompt: "You are a test assistant.",
			tools: [],
			messages: existing.messages,
		},
		streamFn,
	});

	const settingsManager = SettingsManager.create(tempDir, tempDir);
	if (options.settings) {
		settingsManager.applyOverrides(options.settings);
	}

	const authStorage = AuthStorage.inMemory({
		[model.provider]: { type: "api_key", key: "faux-key" },
	});
	const modelRegistry = await createInMemoryModelRegistry(authStorage);
	modelRegistry.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		api: model.api,
		models: [
			{
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				baseUrl: model.baseUrl,
			},
		],
	});

	const extensionsResult = await createTestExtensionsResult(options.extensionFactories ?? [], tempDir);
	const resourceLoader = createTestResourceLoader({ extensionsResult });

	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: tempDir,
		modelRuntime: getModelRuntime(modelRegistry),
		resourceLoader,
		sessionStartEvent: {
			type: "session_start",
			reason: options.sessionFile ? "resume" : "startup",
		},
	});

	const runtimeHost = {
		session,
		setRebindSession: () => {},
		takeUnreportedDiagnostics: () => [],
		newSession: async () => ({ cancelled: true }),
		fork: async () => ({ cancelled: true, selectedText: "" }),
		switchSession: async () => ({ cancelled: true }),
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;

	const sessionFile = sessionManager.getSessionFile();

	return {
		session,
		sessionManager,
		runtimeHost,
		faux,
		sessionFile,
		tempDir,
		readSessionFile: () => (sessionFile && existsSync(sessionFile) ? readFileSync(sessionFile, "utf8") : undefined),
		cleanup: () => {
			session.dispose();
			if (ownTempDir && existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		},
	};
}

async function capturePrintMode(
	runtimeHost: AgentSessionRuntime,
	options: PrintModeOptions,
): Promise<{ exitCode: number; stdout: string; stderr: string[] }> {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
		chunk: string | Uint8Array,
		...rest: unknown[]
	) => {
		stdout.push(String(chunk));
		const callback = rest.find((arg) => typeof arg === "function") as (() => void) | undefined;
		callback?.();
		return true;
	}) as typeof process.stdout.write);
	const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		stderr.push(args.map(String).join(" "));
	});
	try {
		const exitCode = await runPrintMode(runtimeHost, options);
		return { exitCode, stdout: stdout.join(""), stderr };
	} finally {
		outSpy.mockRestore();
		errSpy.mockRestore();
	}
}

async function seedResumedSession(
	tempDir: string,
	priorResponse: FauxResponseInput = "PRIOR ANSWER",
): Promise<{ sessionFile: string; snapshot: string; messageCount: number }> {
	const seed = await createSessionFixture({
		tempDir,
		responses: [priorResponse],
		settings: { compaction: { enabled: false } },
		extensionFactories: [penpiEngine],
	});
	try {
		const result = await capturePrintMode(seed.runtimeHost, {
			mode: "text",
			initialMessage: "first turn",
		});
		if (typeof priorResponse === "string") {
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe(`${priorResponse}\n`);
		}
		const sessionFile = seed.sessionFile;
		expect(sessionFile).toBeDefined();
		const snapshot = seed.readSessionFile();
		expect(snapshot).toBeDefined();
		return {
			sessionFile: sessionFile!,
			snapshot: snapshot!,
			messageCount: seed.session.state.messages.length,
		};
	} finally {
		seed.cleanup();
	}
}

function parseJsonl(raw: string): Record<string, unknown>[] {
	const lines = raw.split("\n").filter((line) => line.length > 0);
	return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("print mode refusal and stale assistant output protection", () => {
	let agentDir: string;
	let savedAgentDir: string | undefined;
	const tempDirs: string[] = [];

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "penpi-refusal-agent-"));
		savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop()!;
			rmSync(dir, { recursive: true, force: true });
		}
		vi.restoreAllMocks();
	});

	function makeTempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "penpi-refusal-work-"));
		tempDirs.push(dir);
		return dir;
	}

	it("resumed text print mode returns exit 1, empty stdout, stderr diagnostic, and zero mutations when P5 refuses", async () => {
		const dir = makeTempDir();
		const seeded = await seedResumedSession(dir, "PRIOR ANSWER");

		const resumed = await createSessionFixture({
			tempDir: dir,
			sessionFile: seeded.sessionFile,
			responses: ["SHOULD NEVER RUN"],
			settings: { compaction: { enabled: true } },
			extensionFactories: [penpiEngine],
		});
		try {
			const result = await capturePrintMode(resumed.runtimeHost, {
				mode: "text",
				initialMessage: "second turn",
			});

			expect(result.exitCode).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr.join("\n")).toContain("compaction.enabled");
			expect(resumed.faux.callCount).toBe(0);
			expect(resumed.session.state.messages).toHaveLength(seeded.messageCount);
			expect(resumed.readSessionFile()).toBe(seeded.snapshot);
		} finally {
			resumed.cleanup();
		}
	});

	it("fresh text print mode returns exit 1, empty stdout, stderr diagnostic, and zero mutations when P5 refuses", async () => {
		const fresh = await createSessionFixture({
			responses: ["SHOULD NEVER RUN"],
			settings: { compaction: { enabled: true } },
			extensionFactories: [penpiEngine],
		});
		try {
			const messagesBefore = fresh.session.state.messages.length;
			const result = await capturePrintMode(fresh.runtimeHost, {
				mode: "text",
				initialMessage: "hello",
			});

			expect(result.exitCode).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr.join("\n")).toContain("compaction.enabled");
			expect(fresh.faux.callCount).toBe(0);
			expect(fresh.session.state.messages).toHaveLength(messagesBefore);
			expect(fresh.session.state.messages.filter((m) => m.role !== "system")).toHaveLength(0);
			expect(fresh.sessionManager.getEntries()).toHaveLength(0);
		} finally {
			fresh.cleanup();
		}
	});

	it("fresh json print mode emits only valid JSONL session header on stdout, diagnostic on stderr, and exits 1 when P5 refuses", async () => {
		const fresh = await createSessionFixture({
			responses: ["SHOULD NEVER RUN"],
			settings: { compaction: { enabled: true } },
			extensionFactories: [penpiEngine],
		});
		try {
			const messagesBefore = fresh.session.state.messages.length;
			const result = await capturePrintMode(fresh.runtimeHost, {
				mode: "json",
				initialMessage: "hello",
			});

			expect(result.exitCode).toBe(1);
			expect(result.stderr.join("\n")).toContain("compaction.enabled");
			const records = parseJsonl(result.stdout);
			expect(records).toHaveLength(1);
			expect(records[0]?.type).toBe("session");
			expect(fresh.faux.callCount).toBe(0);
			expect(fresh.session.state.messages).toHaveLength(messagesBefore);
			expect(fresh.session.state.messages.filter((m) => m.role !== "system")).toHaveLength(0);
			expect(fresh.sessionManager.getEntries()).toHaveLength(0);
		} finally {
			fresh.cleanup();
		}
	});

	it("resumed json print mode emits only valid JSONL session header on stdout, diagnostic on stderr, and exits 1 when P5 refuses", async () => {
		const dir = makeTempDir();
		const seeded = await seedResumedSession(dir, "PRIOR ANSWER");

		const resumed = await createSessionFixture({
			tempDir: dir,
			sessionFile: seeded.sessionFile,
			responses: ["SHOULD NEVER RUN"],
			settings: { compaction: { enabled: true } },
			extensionFactories: [penpiEngine],
		});
		try {
			const result = await capturePrintMode(resumed.runtimeHost, {
				mode: "json",
				initialMessage: "second turn",
			});

			expect(result.exitCode).toBe(1);
			expect(result.stderr.join("\n")).toContain("compaction.enabled");
			const records = parseJsonl(result.stdout);
			expect(records).toHaveLength(1);
			expect(records[0]?.type).toBe("session");
			expect(resumed.faux.callCount).toBe(0);
			expect(resumed.session.state.messages).toHaveLength(seeded.messageCount);
			expect(resumed.readSessionFile()).toBe(seeded.snapshot);
		} finally {
			resumed.cleanup();
		}
	});

	it("direct session.prompt() rejects with the refusal error and makes zero model calls or session mutations", async () => {
		const customRefusal: ExtensionFactory = (pi) => {
			pi.on("input", () => ({ action: "handled", error: "refused by policy" }) as InputEventResult);
		};
		const fixture = await createSessionFixture({
			responses: ["SHOULD NEVER RUN"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [customRefusal],
		});
		try {
			await fixture.session.bindExtensions({});
			const messagesBefore = fixture.session.state.messages.length;
			await expect(fixture.session.prompt("hello")).rejects.toThrow("refused by policy");
			expect(fixture.faux.callCount).toBe(0);
			expect(fixture.session.state.messages).toHaveLength(messagesBefore);
			expect(fixture.session.state.messages.filter((m) => m.role !== "system")).toHaveLength(0);
			expect(fixture.sessionManager.getEntries()).toHaveLength(0);
		} finally {
			fixture.cleanup();
		}
	});

	it("resumed text print mode with a legitimately handled input exits 0 with empty stdout and zero mutations", async () => {
		const dir = makeTempDir();
		const seeded = await seedResumedSession(dir, "PRIOR ANSWER");

		const handleInput: ExtensionFactory = (pi) => {
			pi.on("input", (event) => {
				if (event.text === "HANDLE_ME") return { action: "handled" };
			});
		};
		const resumed = await createSessionFixture({
			tempDir: dir,
			sessionFile: seeded.sessionFile,
			responses: ["SHOULD NEVER RUN"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [penpiEngine, handleInput],
		});
		try {
			const result = await capturePrintMode(resumed.runtimeHost, {
				mode: "text",
				initialMessage: "HANDLE_ME",
			});

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("");
			expect(result.stderr).toEqual([]);
			expect(resumed.faux.callCount).toBe(0);
			expect(resumed.session.state.messages).toHaveLength(seeded.messageCount);
			expect(resumed.readSessionFile()).toBe(seeded.snapshot);
		} finally {
			resumed.cleanup();
		}
	});

	it.each([
		["error", { error: "prior provider error", stopReason: "error" as const }],
		["length", { text: "prior partial", stopReason: "length" as const }],
	])(
		"resumed text print mode after prior %s turn does not re-trigger prior error/truncation when current input is handled",
		async (_label, priorResponse) => {
			const dir = makeTempDir();
			const seeded = await seedResumedSession(dir, priorResponse);

			const handleInput: ExtensionFactory = (pi) => {
				pi.on("input", (event) => {
					if (event.text === "HANDLE_ME") return { action: "handled" };
				});
			};
			const resumed = await createSessionFixture({
				tempDir: dir,
				sessionFile: seeded.sessionFile,
				responses: ["SHOULD NEVER RUN"],
				settings: { compaction: { enabled: false } },
				extensionFactories: [handleInput],
			});
			try {
				const result = await capturePrintMode(resumed.runtimeHost, {
					mode: "text",
					initialMessage: "HANDLE_ME",
				});

				expect(result.exitCode).toBe(0);
				expect(result.stdout).toBe("");
				expect(result.stderr).toEqual([]);
				expect(resumed.faux.callCount).toBe(0);
			} finally {
				resumed.cleanup();
			}
		},
	);

	it("multi-prompt text print mode emits empty stdout when the final prompt is legitimately handled", async () => {
		const handleSecond: ExtensionFactory = (pi) => {
			pi.on("input", (event) => {
				if (event.text === "HANDLE_ME") return { action: "handled" };
			});
		};
		const fixture = await createSessionFixture({
			responses: ["TURN ONE ANSWER"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [penpiEngine, handleSecond],
		});
		try {
			const result = await capturePrintMode(fixture.runtimeHost, {
				mode: "text",
				initialMessage: "turn 1",
				messages: ["HANDLE_ME"],
			});

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("");
			expect(result.stderr).toEqual([]);
			expect(fixture.faux.callCount).toBe(1);
		} finally {
			fixture.cleanup();
		}
	});

	it("normal fresh and resumed text print mode with compaction.enabled=false returns the new answer with exit 0", async () => {
		const dir = makeTempDir();
		const seeded = await seedResumedSession(dir, "FIRST TURN ANSWER");

		const resumed = await createSessionFixture({
			tempDir: dir,
			sessionFile: seeded.sessionFile,
			responses: ["SECOND TURN ANSWER"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [penpiEngine],
		});
		try {
			const result = await capturePrintMode(resumed.runtimeHost, {
				mode: "text",
				initialMessage: "second turn",
			});

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("SECOND TURN ANSWER\n");
			expect(result.stderr).toEqual([]);
			expect(resumed.faux.callCount).toBe(1);
		} finally {
			resumed.cleanup();
		}
	});
});

describe("RPC mode refusal exit status and protocol semantics", () => {
	const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];
	let savedSignalListeners: Array<[NodeJS.Signals, NodeJS.SignalsListener[]]> = [];
	let savedStdinDataListeners: Array<(...args: unknown[]) => void> = [];
	let savedStdinEndListeners: Array<(...args: unknown[]) => void> = [];
	let agentDir: string;
	let savedAgentDir: string | undefined;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "penpi-rpc-refusal-agent-"));
		savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		savedSignalListeners = signals.map((signal) => [signal, process.listeners(signal)]);
		savedStdinDataListeners = process.stdin.listeners("data") as Array<(...args: unknown[]) => void>;
		savedStdinEndListeners = process.stdin.listeners("end") as Array<(...args: unknown[]) => void>;
		for (const signal of signals) process.removeAllListeners(signal);
		process.stdin.removeAllListeners("data");
		process.stdin.removeAllListeners("end");
	});

	afterEach(() => {
		restoreStdout();
		for (const signal of signals) process.removeAllListeners(signal);
		process.stdin.removeAllListeners("data");
		process.stdin.removeAllListeners("end");
		for (const [signal, listeners] of savedSignalListeners) {
			for (const listener of listeners) process.on(signal, listener);
		}
		for (const listener of savedStdinDataListeners) process.stdin.on("data", listener);
		for (const listener of savedStdinEndListeners) process.stdin.on("end", listener);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	function spyRpcIo() {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
			stdout.push(String(chunk));
			const callback = rest.find((arg) => typeof arg === "function") as (() => void) | undefined;
			callback?.();
			return true;
		}) as typeof process.stdout.write);
		vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			stderr.push(args.map(String).join(" "));
		});
		return { stdout, stderr, exitSpy };
	}

	it("emits notify error, writes diagnostic to stderr, and exits 1 when P5 refuses in RPC mode", async () => {
		const io = spyRpcIo();
		const fixture = await createSessionFixture({
			responses: ["SHOULD NEVER RUN"],
			settings: { compaction: { enabled: true } },
			extensionFactories: [penpiEngine],
		});
		try {
			void runRpcMode(fixture.runtimeHost);
			await vi.waitFor(() => expect(io.exitSpy).toHaveBeenCalledTimes(1));

			expect(io.exitSpy).toHaveBeenCalledWith(1);
			expect(io.stderr.join("\n")).toContain("compaction.enabled");
			const records = parseJsonl(io.stdout.join(""));
			expect(
				records.some(
					(r) =>
						r.type === "extension_ui_request" &&
						r.method === "notify" &&
						r.notifyType === "error" &&
						typeof r.message === "string" &&
						r.message.includes("compaction.enabled"),
				),
			).toBe(true);
			expect(fixture.faux.callCount).toBe(0);
		} finally {
			fixture.cleanup();
		}
	});

	it("rejects an arriving prompt command with success: false on a refused session and exits 1", async () => {
		const io = spyRpcIo();
		const refuseOnInput: ExtensionFactory = (pi) => {
			pi.on("input", (_event, ctx) => {
				ctx.ui.notify("refused: compaction.enabled is true", "error");
				(ctx.shutdown as (options?: { exitCode?: number; error?: string }) => void)({
					exitCode: 1,
					error: "refused: compaction.enabled is true",
				});
				return { action: "handled", error: "refused: compaction.enabled is true" } as InputEventResult;
			});
		};
		const fixture = await createSessionFixture({
			responses: ["SHOULD NEVER RUN"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [refuseOnInput],
		});
		try {
			void runRpcMode(fixture.runtimeHost);
			await vi.waitFor(() => expect(process.stdin.listenerCount("data")).toBe(1));

			process.stdin.emit("data", `${JSON.stringify({ id: "p1", type: "prompt", message: "hello" })}\n`);
			await vi.waitFor(() => expect(io.exitSpy).toHaveBeenCalledTimes(1));

			const records = parseJsonl(io.stdout.join(""));
			const promptResponses = records.filter(
				(r) => r.type === "response" && r.command === "prompt" && r.id === "p1",
			);
			expect(promptResponses).toHaveLength(1);
			expect(promptResponses[0]).toMatchObject({
				id: "p1",
				type: "response",
				command: "prompt",
				success: false,
				error: expect.stringContaining("compaction.enabled"),
			});
			expect(io.stderr.join("\n")).toContain("compaction.enabled");
			expect(io.exitSpy).toHaveBeenCalledWith(1);
			expect(fixture.faux.callCount).toBe(0);
		} finally {
			fixture.cleanup();
		}
	});

	it("benign ctx.shutdown() without options still exits 0 with empty stderr", async () => {
		const io = spyRpcIo();
		const benignShutdown: ExtensionFactory = (pi) => {
			pi.on("session_start", (_event, ctx) => {
				ctx.shutdown();
			});
		};
		const fixture = await createSessionFixture({
			settings: { compaction: { enabled: false } },
			extensionFactories: [benignShutdown],
		});
		try {
			void runRpcMode(fixture.runtimeHost);
			await vi.waitFor(() => expect(io.exitSpy).toHaveBeenCalledTimes(1));

			expect(io.exitSpy).toHaveBeenCalledWith(0);
			expect(io.stderr).toEqual([]);
		} finally {
			fixture.cleanup();
		}
	});
});
