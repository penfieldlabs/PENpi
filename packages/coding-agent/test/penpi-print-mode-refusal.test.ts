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

	it("prints fresh assistant output when auto-compaction shrinks session.state.messages below initial length", async () => {
		const dir = makeTempDir();
		// Seed a multi-turn resumed session with enough content for prepareCompaction to find a cut point.
		const pad = "prior-context ".repeat(40);
		const seed = await createSessionFixture({
			tempDir: dir,
			responses: [`TURN 1 ${pad}`, `TURN 2 ${pad}`, `TURN 3 ${pad}`],
			settings: { compaction: { enabled: false } },
		});
		let sessionFile: string;
		let initialMessageCount: number;
		try {
			const seeded = await capturePrintMode(seed.runtimeHost, {
				mode: "text",
				initialMessage: `prompt 1 ${pad}`,
				messages: [`prompt 2 ${pad}`, `prompt 3 ${pad}`],
			});
			expect(seeded.exitCode).toBe(0);
			expect(seeded.stdout).toBe(`TURN 3 ${pad}\n`);
			sessionFile = seed.sessionFile!;
			initialMessageCount = seed.session.state.messages.length;
			expect(initialMessageCount).toBeGreaterThanOrEqual(6);
		} finally {
			seed.cleanup();
		}

		// Compact via custom session_before_compact keeping only the latest turn's user+assistant,
		// shrinking session.state.messages.length strictly below initialMessageCount.
		let compacted = false;
		const compactExtension: ExtensionFactory = (pi) => {
			pi.on("session_before_compact", (event) => {
				compacted = true;
				const entries = event.branchEntries;
				const lastUser = [...entries].reverse().find((e) => e.type === "message" && e.message.role === "user");
				return {
					compaction: {
						summary: "Compacted earlier turns",
						firstKeptEntryId: lastUser?.id ?? entries[entries.length - 1]!.id,
						tokensBefore: 195_000,
					},
				};
			});
		};

		const resumed = await createSessionFixture({
			tempDir: dir,
			sessionFile,
			responses: [
				{
					text: "POST-COMPACTION FRESH ANSWER",
					// Exceeds compaction threshold (200k window - 16k reserve = 184k) to trigger post-run threshold compaction.
					usage: { input: 190_000, output: 100 },
				},
			],
			settings: { compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 } },
			extensionFactories: [compactExtension],
		});
		try {
			const result = await capturePrintMode(resumed.runtimeHost, {
				mode: "text",
				initialMessage: "prompt 4",
			});

			expect(compacted, "auto-compaction must have run during the prompt").toBe(true);
			expect(resumed.session.state.messages.length).toBeLessThanOrEqual(initialMessageCount);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("POST-COMPACTION FRESH ANSWER\n");
			expect(result.stderr).toEqual([]);
		} finally {
			resumed.cleanup();
		}
	});

	it.each([
		["error", { error: "compacted-run provider failure", stopReason: "error" as const }],
		["length", { text: "partial after compaction", stopReason: "length" as const }],
	])(
		"reports fresh %s assistant stopReason and exits 1 even when compaction shrinks session.state.messages below initial length",
		async (kind, response) => {
			const dir = makeTempDir();
			const pad = "prior-context ".repeat(40);
			const seed = await createSessionFixture({
				tempDir: dir,
				responses: [
					`TURN 1 ${pad}`,
					`TURN 2 ${pad}`,
					{ text: `TURN 3 ${pad}`, usage: { input: 190_000, output: 100 } },
				],
				settings: { compaction: { enabled: false } },
			});
			let sessionFile: string;
			let initialMessageCount: number;
			try {
				await capturePrintMode(seed.runtimeHost, {
					mode: "text",
					initialMessage: `prompt 1 ${pad}`,
					messages: [`prompt 2 ${pad}`, `prompt 3 ${pad}`],
				});
				sessionFile = seed.sessionFile!;
				initialMessageCount = seed.session.state.messages.length;
				expect(initialMessageCount).toBeGreaterThanOrEqual(6);
			} finally {
				seed.cleanup();
			}

			// Pre-prompt compaction shrinks the resumed history down to 1 compaction summary before the turn runs.
			let compacted = false;
			const compactExtension: ExtensionFactory = (pi) => {
				pi.on("session_before_compact", (event) => {
					compacted = true;
					const lastEntry = event.branchEntries[event.branchEntries.length - 1]!;
					return {
						compaction: {
							summary: "Compacted before prompt",
							firstKeptEntryId: lastEntry.id,
							tokensBefore: 190_000,
						},
					};
				});
			};

			const resumed = await createSessionFixture({
				tempDir: dir,
				sessionFile,
				responses: [response],
				settings: { compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 } },
				extensionFactories: [compactExtension],
			});
			try {
				const result = await capturePrintMode(resumed.runtimeHost, {
					mode: "text",
					initialMessage: "prompt 4",
				});

				expect(compacted).toBe(true);
				expect(resumed.session.state.messages.length).toBeLessThanOrEqual(initialMessageCount);
				expect(result.exitCode).toBe(1);
				if (kind === "error") {
					expect(result.stdout).toBe("");
					expect(result.stderr.join("\n")).toContain("compacted-run provider failure");
				} else {
					expect(result.stdout).toBe("partial after compaction\n");
					expect(result.stderr.join("\n")).toContain("output token limit");
				}
			} finally {
				resumed.cleanup();
			}
		},
	);

	it("prints fresh answer when history replacement shrinks session.state.messages, and never prints cloned/replaced history without a turn", async () => {
		const dir = makeTempDir();
		const seed = await createSessionFixture({
			tempDir: dir,
			responses: ["OLD 1", "OLD 2", "OLD 3"],
			settings: { compaction: { enabled: false } },
		});
		let sessionFile: string;
		let initialMessageCount: number;
		try {
			await capturePrintMode(seed.runtimeHost, {
				mode: "text",
				initialMessage: "p1",
				messages: ["p2", "p3"],
			});
			sessionFile = seed.sessionFile!;
			initialMessageCount = seed.session.state.messages.length;
			expect(initialMessageCount).toBeGreaterThanOrEqual(6);
		} finally {
			seed.cleanup();
		}

		// Case 1: History replacement shrinks agent.state.messages during a prompt that DOES produce a fresh answer.
		let sessionRef: AgentSession | undefined;
		const shrinkDuringRun: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => {
				if (sessionRef) {
					sessionRef.agent.state.messages = sessionRef.agent.state.messages.slice(-1);
				}
			});
		};
		const shrunk = await createSessionFixture({
			tempDir: dir,
			sessionFile,
			responses: ["FRESH AFTER HISTORY SHRINK"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [shrinkDuringRun],
		});
		sessionRef = shrunk.session;
		try {
			const result = await capturePrintMode(shrunk.runtimeHost, {
				mode: "text",
				initialMessage: "p4",
			});
			expect(shrunk.session.state.messages.length).toBeLessThanOrEqual(initialMessageCount);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("FRESH AFTER HISTORY SHRINK\n");
			expect(result.stderr).toEqual([]);
		} finally {
			shrunk.cleanup();
		}

		// Case 2: Extension replaces agent.state.messages with cloned pre-run messages and handles input without a turn.
		let cloneSessionRef: AgentSession | undefined;
		const cloneAndHandle: ExtensionFactory = (pi) => {
			pi.on("input", () => {
				if (cloneSessionRef) {
					cloneSessionRef.agent.state.messages = cloneSessionRef.agent.state.messages.map((m) => ({ ...m }));
				}
				return { action: "handled" };
			});
		};
		const cloned = await createSessionFixture({
			tempDir: dir,
			sessionFile,
			responses: ["SHOULD NEVER RUN"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [cloneAndHandle],
		});
		cloneSessionRef = cloned.session;
		try {
			const result = await capturePrintMode(cloned.runtimeHost, {
				mode: "text",
				initialMessage: "clone-only",
			});
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("");
			expect(result.stderr).toEqual([]);
			expect(cloned.faux.callCount).toBe(0);
		} finally {
			cloned.cleanup();
		}
	});

	it("handles navigateTree without a turn (empty stdout) and navigateTree followed by a fresh turn (prints fresh answer)", async () => {
		const dir = makeTempDir();
		const seed = await createSessionFixture({
			tempDir: dir,
			responses: ["BRANCH ROOT ANSWER", "LATER ANSWER 1", "LATER ANSWER 2"],
			settings: { compaction: { enabled: false } },
		});
		let sessionFile: string;
		let initialMessageCount: number;
		let firstAssistantEntryId: string;
		try {
			await capturePrintMode(seed.runtimeHost, {
				mode: "text",
				initialMessage: "p1",
				messages: ["p2", "p3"],
			});
			sessionFile = seed.sessionFile!;
			initialMessageCount = seed.session.state.messages.length;
			const firstAssistantEntry = seed.sessionManager
				.getBranch()
				.find((e) => e.type === "message" && e.message.role === "assistant");
			firstAssistantEntryId = firstAssistantEntry!.id;
		} finally {
			seed.cleanup();
		}

		const navCommands: ExtensionFactory = (pi) => {
			let resolveTurn: (() => void) | undefined;
			pi.on("agent_end", () => {
				resolveTurn?.();
				resolveTurn = undefined;
			});
			pi.registerCommand("nav-only", {
				description: "navigate to earlier branch without prompting",
				handler: async (_args, ctx) => {
					await ctx.navigateTree(firstAssistantEntryId);
				},
			});
			pi.registerCommand("nav-and-ask", {
				description: "navigate to earlier branch and trigger a fresh turn",
				handler: async (_args, ctx) => {
					await ctx.navigateTree(firstAssistantEntryId);
					const done = new Promise<void>((resolve) => {
						resolveTurn = resolve;
					});
					pi.sendUserMessage("new branch question");
					await done;
					await ctx.waitForIdle();
				},
			});
		};

		const navOnly = await createSessionFixture({
			tempDir: dir,
			sessionFile,
			responses: ["SHOULD NOT RUN"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [navCommands],
		});
		try {
			const result = await capturePrintMode(navOnly.runtimeHost, {
				mode: "text",
				initialMessage: "/nav-only",
			});
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("");
			expect(result.stderr).toEqual([]);
			expect(navOnly.faux.callCount).toBe(0);
		} finally {
			navOnly.cleanup();
		}

		const navAndAsk = await createSessionFixture({
			tempDir: dir,
			sessionFile,
			responses: ["FRESH BRANCH ANSWER"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [navCommands],
		});
		try {
			const result = await capturePrintMode(navAndAsk.runtimeHost, {
				mode: "text",
				initialMessage: "/nav-and-ask",
			});
			expect(navAndAsk.session.state.messages.length).toBeLessThanOrEqual(initialMessageCount);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("FRESH BRANCH ANSWER\n");
			expect(result.stderr).toEqual([]);
		} finally {
			navAndAsk.cleanup();
		}
	});

	it("handles session replacement (switchSession/newSession via rebindSession) both without a turn and with a fresh turn", async () => {
		const dir = makeTempDir();
		const seededA = await seedResumedSession(dir, "SESSION A PRIOR");
		const seededB = await seedResumedSession(dir, "SESSION B PRIOR");

		const switchExt: ExtensionFactory = (pi) => {
			pi.registerCommand("switch-only", {
				description: "switch session without prompting",
				handler: async (_args, ctx) => {
					await ctx.switchSession(seededB.sessionFile);
				},
			});
			pi.registerCommand("switch-and-ask", {
				description: "switch session and prompt on the new session",
				handler: async (_args, ctx) => {
					await ctx.switchSession(seededB.sessionFile);
				},
			});
		};

		const fixtureA = await createSessionFixture({
			tempDir: dir,
			sessionFile: seededA.sessionFile,
			responses: ["SHOULD NOT RUN"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [switchExt],
		});
		const fixtureB = await createSessionFixture({
			tempDir: dir,
			sessionFile: seededB.sessionFile,
			responses: ["FRESH ON SESSION B"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [switchExt],
		});

		let activeSession = fixtureA.session;
		let rebindCb: (() => Promise<void>) | undefined;
		const switchingHost = {
			get session() {
				return activeSession;
			},
			setRebindSession: (cb: () => Promise<void>) => {
				rebindCb = cb;
			},
			takeUnreportedDiagnostics: () => [],
			newSession: async () => ({ cancelled: true }),
			fork: async () => ({ cancelled: true, selectedText: "" }),
			switchSession: async () => {
				activeSession = fixtureB.session;
				await rebindCb?.();
				return { cancelled: false };
			},
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;

		try {
			// Switching session without running a turn must NOT print SESSION B PRIOR.
			const switchedOnly = await capturePrintMode(switchingHost, {
				mode: "text",
				initialMessage: "/switch-only",
			});
			expect(switchedOnly.exitCode).toBe(0);
			expect(switchedOnly.stdout).toBe("");
			expect(switchedOnly.stderr).toEqual([]);
			expect(fixtureB.faux.callCount).toBe(0);

			// Reset to A, then switch to B and send a follow-up prompt on B.
			activeSession = fixtureA.session;
			const switchedAndPrompted = await capturePrintMode(switchingHost, {
				mode: "text",
				initialMessage: "/switch-and-ask",
				messages: ["hello on B"],
			});
			expect(switchedAndPrompted.exitCode).toBe(0);
			expect(switchedAndPrompted.stdout).toBe("FRESH ON SESSION B\n");
			expect(switchedAndPrompted.stderr).toEqual([]);
			expect(fixtureB.faux.callCount).toBe(1);
		} finally {
			fixtureA.cleanup();
			fixtureB.cleanup();
		}
	});

	it("stitches length continuation cleanly after history shrinks, excludes tool narration, and never stitches pre-run length messages", async () => {
		const dir = makeTempDir();
		// Seed a resumed session whose final pre-run message stopped with stopReason: "length" (plus earlier turns).
		const seed = await createSessionFixture({
			tempDir: dir,
			responses: ["OLD 1", "OLD 2", { text: "PRE-RUN TRUNCATED ", stopReason: "length" as const }],
			settings: { compaction: { enabled: false } },
		});
		let sessionFile: string;
		let initialMessageCount: number;
		try {
			await capturePrintMode(seed.runtimeHost, {
				mode: "text",
				initialMessage: "p1",
				messages: ["p2", "p3"],
			});
			sessionFile = seed.sessionFile!;
			initialMessageCount = seed.session.state.messages.length;
			expect(initialMessageCount).toBeGreaterThanOrEqual(6);
		} finally {
			seed.cleanup();
		}

		// Shrink agent.state.messages before the turn, then emit tool narration + 2-part length continuation.
		let resumedRef: AgentSession | undefined;
		const shrinkBeforeRun: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => {
				if (resumedRef) {
					resumedRef.agent.state.messages = resumedRef.agent.state.messages.slice(-1);
				}
			});
		};
		const resumed = await createSessionFixture({
			tempDir: dir,
			sessionFile,
			responses: [
				{
					text: "Tool narration that must be excluded.",
					toolCalls: [{ name: "read", args: { path: "missing.txt" } }],
				},
				{ text: "Continued part one, ", stopReason: "length" as const, usage: { output: 16_384 } },
				"continued part two.",
			],
			settings: { compaction: { enabled: false } },
			extensionFactories: [penpiEngine, shrinkBeforeRun],
		});
		resumedRef = resumed.session;
		try {
			const result = await capturePrintMode(resumed.runtimeHost, {
				mode: "text",
				initialMessage: "continue cleanly",
			});

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("Continued part one, continued part two.\n");
			expect(result.stdout).not.toContain("PRE-RUN TRUNCATED");
			expect(result.stdout).not.toContain("Tool narration");
			expect(result.stderr).toEqual([]);
		} finally {
			resumed.cleanup();
		}
	});

	it("prints fresh answer when a handled input triggers an agent turn via extension command", async () => {
		const triggerTurnCmd: ExtensionFactory = (pi) => {
			let resolveTurn: (() => void) | undefined;
			pi.on("agent_end", () => {
				resolveTurn?.();
				resolveTurn = undefined;
			});
			pi.registerCommand("ask-wrapper", {
				description: "wrap a prompt and trigger a turn",
				handler: async (args, ctx) => {
					const done = new Promise<void>((resolve) => {
						resolveTurn = resolve;
					});
					pi.sendUserMessage(`wrapped: ${args}`);
					await done;
					await ctx.waitForIdle();
				},
			});
		};
		const dir = makeTempDir();
		const seeded = await seedResumedSession(dir, "PRIOR ANSWER");
		const resumed = await createSessionFixture({
			tempDir: dir,
			sessionFile: seeded.sessionFile,
			responses: ["WRAPPED FRESH ANSWER"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [penpiEngine, triggerTurnCmd],
		});
		try {
			const result = await capturePrintMode(resumed.runtimeHost, {
				mode: "text",
				initialMessage: "/ask-wrapper hello",
			});

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("WRAPPED FRESH ANSWER\n");
			expect(result.stderr).toEqual([]);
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
