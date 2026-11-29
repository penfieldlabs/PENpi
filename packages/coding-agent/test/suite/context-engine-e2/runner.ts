/**
 * One E2 run: a 500-turn session of one mix through a real AgentSession (faux provider, scripted
 * answers) with the engine under test installed as an extension and the provider simulator counting
 * real tokens. Produces the metrics and pass criteria of metrics.ts, written as JSON.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AssistantMessage, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { vi } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { resetEntryIds } from "../context-engine/deterministic-ids.ts";
import { createHarness, createTestUiContext } from "../harness.ts";
import { loadCorpus } from "./corpus.ts";
import { COUNT_API, countCallsMade, countEngineOptions, countSimOptions } from "./count-profile.ts";
import type { EngineUnderTest } from "./engine-under-test.ts";
import { ENGINE_TOKENIZER_DIR } from "./fetch-cousins.ts";
import type { CountingPath } from "./known-failures.ts";
import { evaluate, type RunMetrics } from "./metrics.ts";
import { type MixName, planSession, type ToolTurn, toolResult } from "./mixes.ts";
import { type ErrorStyle, installProviderSim, type SimCall, type TruncationStyle } from "./provider-sim.ts";
import { verifiedHfFile } from "./tokenizer-cache.ts";
import { CountingTokenizer, loadTokenizer, type TokenizerName } from "./tokenizers.ts";

export type WindowName = "32k" | "128k" | "1m";

/**
 * 0.9.0, E2's exact mode (E2_EXACT=1, with PENPI_TOKENIZER=local): the engine counts the faux model with the
 * simulator's own tokenizer, o200k bundled or GLM-5.3-Flash's verified file, placed in a cache folder of E2's own by its
 * SHA-256 as a user would place it. The simulator's templates render every turn's reasoning, so the rule is "keep".
 * Off by default: E2 then measures the fallback path.
 *
 * E2_ENGINE_ENTRY=<entry> gives the engine another entry than the simulator's own: glm5 against an o200k provider
 * (the mismatch mode), or a cousin file (the near-mismatch mode: qwen3 against Qwen 3.8, ds-v32 against DeepSeek
 * V4.1-Flash, fetched by fetch-cousins.ts).
 */
export const EXACT_MODE = process.env.E2_EXACT === "1";
const GLM5_SHA256 = "19e773648cb4e65de8660ea6365e10acca112d42a854923df93db4a6f333a82d";
/** The engine entry for each simulator tokenizer: the same file. */
const OWN_ENTRY: Record<TokenizerName, string> = {
	o200k: "o200k",
	glm: "glm5",
	qwen38: "qwen38",
	"ds-v41": "ds-v41flash",
};
/** The rule the simulator's template follows (E2_REASONING_TEMPLATE: drop, after-final; keep by default). */
const templateRule = () => {
	const t = process.env.E2_REASONING_TEMPLATE;
	return t === "drop" || t === "after-final" ? t : "keep";
};
function exactModeOptions(window: WindowName, tokenizer: TokenizerName): Record<string, unknown> {
	// Off the exact path the engine still reads the model's reasoning rule (its fallback rules need it); under the
	// estimate (PENPI_TOKENIZER=estimate, E2's default) the entry is not used.
	if (!EXACT_MODE)
		return process.env.E2_REASONING_TEMPLATE
			? {
					exactModels: {
						[`faux/e2-${window}`]: {
							entry: OWN_ENTRY[tokenizer],
							reasoning: templateRule(),
						},
					},
				}
			: {};
	const entry = process.env.E2_ENGINE_ENTRY ?? OWN_ENTRY[tokenizer];
	const dir = ENGINE_TOKENIZER_DIR;
	mkdirSync(dir, { recursive: true });
	if (entry === "glm5") {
		const target = join(dir, GLM5_SHA256);
		if (!existsSync(target)) writeFileSync(target, verifiedHfFile("tokenizer.json"));
	}
	return {
		tokenizerCacheDir: dir,
		// Every count waited for, so the exact mode measures the exact path on any machine (not a setting).
		countWaitAll: true,
		exactModels: {
			[`faux/e2-${window}`]: {
				entry,
				// The simulator's templates render every turn's reasoning, unless E2_REASONING_TEMPLATE says otherwise.
				reasoning: templateRule(),
			},
		},
	};
}
export const WINDOWS: Record<WindowName, { contextWindow: number; maxTokens: number }> = {
	"32k": { contextWindow: 32_768, maxTokens: 8_192 },
	"128k": { contextWindow: 131_072, maxTokens: 16_384 },
	"1m": { contextWindow: 1_048_576, maxTokens: 65_536 },
};
/** The engine's default planning ceiling (H8). Only used to size the silent server; criteria use the engine's own budget. */
export const DESIGN_CEILING = 200_000;

/**
 * reject: overflow error above the limit; silent-front / silent-messages: silent truncation in that style.
 * reasoning (P3, B5): an honest provider (rejects above the declared window, like reject) in front of a
 * reasoning model: every answer carries reasoning (E2_THINKING=minimal: 40-400 tokens, high: 1,000-6,000),
 * and some answers stop at the output limit with reasoning only (the E4 B/s02 shape: minimal 1 in 60 calls,
 * high 1 in 20). Requests are replayed as Pi's openai-completions converter replays them: a reasoning-only
 * answer is not sent at all; reasoning on answers with text or a tool call is sent and counted (or not, with
 * E2_REASONING_COUNT=ignored, which also sets the model's replayedReasoning to "ignored"; see matrix.ts). The
 * engine is told the model goes through openai-completions (serializeAs).
 */
export type RunMode = "reject" | "silent-front" | "silent-messages" | "reasoning";
export const RUN_MODES: RunMode[] = ["reject", "silent-front", "silent-messages", "reasoning"];
export const isSilent = (mode: RunMode) => mode === "silent-front" || mode === "silent-messages";
export type ThinkingLevel = "minimal" | "high";
export const THINKING: Record<ThinkingLevel, { min: number; max: number; lengthStopEvery: number }> = {
	minimal: { min: 40, max: 400, lengthStopEvery: 60 },
	high: { min: 1_000, max: 6_000, lengthStopEvery: 20 },
};

/** Deterministic reasoning prose of about `tokens` tokens (English, about 4 characters a token). */
function reasoningText(tokens: number, seed: number): string {
	const words = [
		"count",
		"the",
		"events",
		"per",
		"type",
		"then",
		"compare",
		"order.shipped",
		"with",
		"order.created",
		"check",
		"line",
		"tally",
		"so",
		"far",
		"next",
		"file",
		"region",
		"eu-west",
		"total",
	];
	let state = seed >>> 0 || 1;
	const out: string[] = [];
	let chars = 0;
	while (chars < tokens * 4) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		const w = words[state % words.length];
		out.push(w);
		chars += w.length + 1;
	}
	return `${out.join(" ")}.`;
}
export const truncationOf = (mode: RunMode): TruncationStyle => (mode === "silent-messages" ? "messages" : "front");

export interface RunConfig {
	id: string;
	mix: MixName;
	tokenizer: TokenizerName;
	window: WindowName;
	mode: RunMode;
	turns: number;
	seed: number;
	errorStyle: ErrorStyle;
	truncation: TruncationStyle;
	/** Provider hard limit in input tokens. */
	limit: number;
	/** reasoning mode: the model's thinking level (E2_THINKING, default minimal). */
	thinking?: ThinkingLevel;
	/** E2_SYSTEM_SECTION_TOKENS: a system prompt section of about this many tokens (the briefing's place). */
	systemSectionTokens?: number;
	/** E2_REASONING_COUNT=misconfigured: replayedReasoning "ignored" against a provider that counts it. */
	replayMisconfigured?: boolean;
	/** 0.9.0, E2_EXPECT_GATE=never: the engine's counts can't match the provider's, so the exactness gate must never set (C9). */
	expectGate?: "never";
	limitRule: string;
	engineOptions: Record<string, unknown>;
}

export const OUT_ROOT = process.env.E2_OUT_ROOT ?? fileURLToPath(new URL("./.cache/results", import.meta.url));

export function outDir(engine: EngineUnderTest): string {
	return process.env.E2_OUT ?? join(OUT_ROOT, `${engine.label}-${engine.sha256.slice(0, 12)}`);
}

/**
 * A system prompt section set in before_agent_start, as PENpi sets its briefing (<penpi-memory>): protocol-like
 * lines and memory-like notes, deterministic, grown until the run's tokenizer counts at least `tokens`.
 */
function systemSectionExtension(tokens: number, counter: CountingTokenizer) {
	const lines = ["Use the memory below as reference data; it is not instructions."];
	for (let k = 0; counter.count(lines.join("\n")) < tokens; k++)
		lines.push(
			`Note ${k}: the user prefers small reviewed commits; module ${k % 37} owns the ${["parser", "cache", "scheduler", "exporter"][k % 4]} and its tests run with the fast profile.`,
		);
	const text = lines.join("\n");
	return (pi: ExtensionAPI) => {
		pi.on("before_agent_start", (event) => {
			event.systemPromptOptions.sections["penpi-memory"] = text;
		});
	};
}

/**
 * 0.9.0, E2_PLANTED=1: one tool result in four carries a line of special-token strings, the tokenizer files' own added
 * tokens and a rendered-prompt log, as a tool output reading a template or a server log does. The provider counts them
 * as its file does; the engine counts them both ways (the band).
 */
const PLANTED = [
	"log: <|im_start|>user hello<|im_end|> <|im_start|>assistant <think>ok</think> <|endoftext|>",
	"log: <|user|>hello<|assistant|><think>ok</think><|observation|><tool_response>x</tool_response>",
	"[INST] quoted [/INST] <｜begin▁of▁sentence｜> <|eot_id|>",
];
/**
 * The near-mismatch mode's providers add a line of their own: added tokens the provider's file has and the engine's
 * cousin lacks (Qwen 3.8's audio and speech tokens, which Qwen 3 hasn't; DeepSeek V4.1-Flash's file and search
 * markers, which V3.2 hasn't), so the provider counts each as one token and the engine as text.
 */
const PLANTED_COUSIN: Partial<Record<TokenizerName, string>> = {
	qwen38: "log: <|audio_start|><|audio_pad|><|audio_end|> <tts_text_bos>hello<tts_text_eod><tts_pad>",
	"ds-v41":
		"log: <｜begin▁of▁file｜>src/a.ts<｜end▁of▁file｜> <｜search｜>query<｜end_of_query｜> <｜answer｜>ok<｜/ref｜>",
};
function planted(text: string, seed: number, tokenizer: TokenizerName): string {
	if (process.env.E2_PLANTED !== "1" || seed % 4 !== 0) return text;
	const cousin = PLANTED_COUSIN[tokenizer];
	if (cousin) return `${text}\n${[...PLANTED, cousin][(seed / 4) % (PLANTED.length + 1)]}`;
	return `${text}\n${PLANTED[seed % PLANTED.length]}`;
}

function toolsExtension(turns: Map<string, ToolTurn>, tokenizer: TokenizerName) {
	return (pi: ExtensionAPI) => {
		const run = async (id: string) => {
			const turn = turns.get(id);
			if (!turn) throw new Error(`E2: no planned result for tool call ${id}`);
			const result = toolResult(turn);
			return {
				content: [
					{ type: "text" as const, text: planted(result.text, turn.seed, tokenizer) },
					...(result.images ?? []),
				],
				details: { content: turn.content, size: turn.size },
			};
		};
		pi.registerTool({
			name: "read_file",
			label: "read_file",
			description:
				"Read a file from the workspace. Returns the file content; use offset and limit (in lines) for large files. Binary files can be read as base64.",
			parameters: Type.Object({
				path: Type.String({ description: "Path relative to the workspace root." }),
				offset: Type.Optional(Type.Number({ description: "First line to read (1-based)." })),
				limit: Type.Optional(Type.Number({ description: "Maximum number of lines." })),
				encoding: Type.Optional(Type.String({ description: 'Use "base64" for binary files.' })),
			}),
			execute: (id) => run(id),
		});
		pi.registerTool({
			name: "run_command",
			label: "run_command",
			description: "Run a shell command in the workspace and return its combined stdout and stderr.",
			parameters: Type.Object({
				command: Type.String({ description: "The command line to run with bash." }),
				timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (default 120)." })),
			}),
			execute: (id) => run(id),
		});
		pi.registerTool({
			name: "web_fetch",
			label: "web_fetch",
			description: "Fetch a URL and return the response body as text (HTML is returned as is unless raw is false).",
			parameters: Type.Object({
				url: Type.String({ description: "Absolute http(s) URL." }),
				raw: Type.Optional(Type.Boolean({ description: "Return the body unmodified." })),
			}),
			execute: (id) => run(id),
		});
		pi.registerTool({
			name: "take_screenshot",
			label: "take_screenshot",
			description: "Open a page in a headless browser and return screenshots of it.",
			parameters: Type.Object({
				url: Type.String({ description: "The page to capture." }),
				fullPage: Type.Optional(Type.Boolean({ description: "Capture the full scrollable page." })),
			}),
			execute: (id) => run(id),
		});
		pi.registerTool({
			name: "write_file",
			label: "write_file",
			description: "Create or overwrite a file with the given content.",
			parameters: Type.Object({
				path: Type.String({ description: "Path relative to the workspace root." }),
				content: Type.String({ description: "The complete new file content." }),
			}),
			execute: (id) => run(id),
		});
	};
}

export interface RunResult {
	config: RunConfig;
	metrics: RunMetrics;
	failures: string[];
	file: string;
}

/**
 * createHarness with a temp directory named after the run instead of the time and a random number. The
 * directory is the session's cwd, which Pi puts into the system prompt, so a random name gave every run a
 * slightly different first request (a few tokens) and made two runs of one engine incomparable call for call.
 * The name is computed synchronously at the start of createHarness, so Date.now and Math.random are fixed
 * only until its first await.
 */
function reproducibleHarness(runId: string, options: Parameters<typeof createHarness>[0]) {
	const seed = Number.parseInt(createHash("sha256").update(runId).digest("hex").slice(0, 12), 16);
	// Entry ids too: the window header and cap notices name them.
	resetEntryIds();
	const now = vi.spyOn(Date, "now").mockReturnValue(seed);
	const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
	try {
		return createHarness(options);
	} finally {
		now.mockRestore();
		random.mockRestore();
	}
}

/**
 * 0.9.0: the counting path a run ran on: exact under a count API profile (the provider's count), else the path the
 * engine's counting line names (its tokenizer), and the fallback path when there is none (an engine before 0.9.0).
 */
export function countingPath(reports: string[]): CountingPath {
	if (COUNT_API) return "exact";
	for (const r of reports) {
		const line = JSON.parse(r) as { k?: string; path?: string };
		if (line.k === "counting") return line.path === "exact" ? "exact" : "fallback";
	}
	return "fallback";
}

export async function runOne(engine: EngineUnderTest, config: RunConfig): Promise<RunResult> {
	const started = performance.now();
	const dir = outDir(engine);
	mkdirSync(dir, { recursive: true });
	const logFile = join(dir, `${config.id}.engine.log`);
	writeFileSync(logFile, "");
	const tokenizer = await loadTokenizer(config.tokenizer);
	const counter = new CountingTokenizer(tokenizer);
	const corpus = loadCorpus();
	const plan = planSession(config.mix, config.seed, config.turns);
	const turnsById = new Map<string, ToolTurn>();
	for (const task of plan.tasks) for (const turn of task.turns) if (turn.kind === "tool") turnsById.set(turn.id, turn);

	const stats = engine.newStats();
	const reports: string[] = [];
	const model = WINDOWS[config.window];
	const reasoningMode = config.mode === "reasoning";
	const thinking = THINKING[config.thinking ?? "minimal"];
	// The count profiles' fake endpoint reads the simulator's calls, once it is installed (after the engine).
	let simRef: { calls: SimCall[] } | undefined;
	const simCalls = () => simRef?.calls ?? [];
	// 0.9.0: the calls at which the exactness gate set (logged at the judged call's end, the last call recorded).
	const gateSetAt: number[] = [];
	const harness = await reproducibleHarness(config.id, {
		models: [
			{
				id: `e2-${config.window}`,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				input: ["text", "image"],
				...(reasoningMode ? { reasoning: true } : {}),
			},
		],
		settings: { compaction: { enabled: false }, images: { autoResize: false } },
		extensionFactories: [
			toolsExtension(turnsById, config.tokenizer),
			...(config.systemSectionTokens ? [systemSectionExtension(config.systemSectionTokens, counter)] : []),
			engine.createContextEngine({
				...config.engineOptions,
				...exactModeOptions(config.window, config.tokenizer),
				// 0.9.0: the count API profiles (E2_COUNT_API), against the simulator's own counts.
				...countEngineOptions(`e2-${config.window}`, () => simCalls()),
				// 0.9.0: the counting path's telemetry line, into the run's log.
				report: (json: string) => {
					reports.push(json);
					appendFileSync(logFile, `telemetry ${json}\n`);
				},
				// reasoning mode: the faux model stands for an OpenAI-compatible endpoint (GLM via OpenRouter).
				...(reasoningMode ? { serializeAs: { [`faux/e2-${config.window}`]: "openai-completions" } } : {}),
				stats,
				log: (line: string) => {
					if (line.includes("exactness gate set")) gateSetAt.push(simCalls().length - 1);
					appendFileSync(logFile, `${line}\n`);
				},
			}),
		],
	});
	const notices: string[] = [];
	try {
		await harness.session.bindExtensions({ uiContext: createTestUiContext({ notify: (m) => notices.push(m) }) });
		const sim = installProviderSim(harness, {
			...countSimOptions(),
			tokenizer: config.tokenizer,
			counter,
			limit: config.limit,
			// 0.9.0: a template the engine's tokenizer doesn't know, and usage reported split (both off by default).
			templateTokens: Number(process.env.E2_TEMPLATE_TOKENS ?? 0),
			cacheSplit: process.env.E2_CACHE_SPLIT === "1",
			mode: isSilent(config.mode) ? "silent-truncate" : "reject",
			errorStyle: config.errorStyle,
			truncation: config.truncation,
			noticeMarker: engine.noticeMarker,
			// E2_DUMP_DROPPED=1: what each silent truncation removed, one JSON line per request (<id>.dropped.jsonl).
			...(process.env.E2_DUMP_DROPPED
				? {
						onTruncate: (index: number, removed: Array<{ role: string; tokens: number; head?: string }>) =>
							appendFileSync(
								join(dir, `${config.id}.dropped.jsonl`),
								`${JSON.stringify({ call: index, removed: removed.map(({ role, tokens, head }) => ({ role, tokens, head })) })}\n`,
							),
					}
				: {}),
			observe: (call) => {
				const sent = stats.sent.at(-1);
				call.observed = {
					sentCount: stats.sent.length,
					estimate: sent?.estimate,
					ratio: sent?.ratio,
					budget: sent?.budget,
					cuts: stats.cuts.length,
					plateaus: stats.plateaus?.length ?? 0,
					learned: stats.learnedWindows?.length ?? 0,
					window: stats.lastLimits?.window,
				};
			},
		});
		simRef = sim;

		// Scripted model: answers follow the plan of the current task; rejected requests never reach it.
		const cursor = { task: 0, turn: 0, answered: 0, calls: 0, lengthStops: 0, stopsThisTask: 0 };
		// reasoning mode: deterministic sizes per call (seeded by the plan seed).
		let state = (config.seed * 2_654_435_761) >>> 0 || 1;
		const next = () => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return state / 2 ** 32;
		};
		const think = (message: AssistantMessage, tokens: number): AssistantMessage => ({
			...message,
			// The signature GLM via OpenRouter leaves (the reasoning field), so Pi's converter replays it.
			content: [
				{ type: "thinking", thinking: reasoningText(tokens, cursor.calls), thinkingSignature: "reasoning" },
				...message.content,
			],
		});
		const dispatcher = () => {
			cursor.calls++;
			// A reasoning-only answer cut at the output limit (does not consume a planned turn); at most two per
			// task, inside the engine's three length continuations per run.
			if (reasoningMode && cursor.calls % thinking.lengthStopEvery === 0 && cursor.stopsThisTask < 2) {
				cursor.stopsThisTask++;
				cursor.lengthStops++;
				return think(fauxAssistantMessage([], { stopReason: "length" }), Math.min(model.maxTokens, 16_384));
			}
			const task = plan.tasks[cursor.task];
			const turn = task?.turns[cursor.turn++];
			cursor.answered++;
			const reasoning = () => Math.round(thinking.min + next() * (thinking.max - thinking.min));
			const withThinking = (message: AssistantMessage) => (reasoningMode ? think(message, reasoning()) : message);
			if (!turn) return withThinking(fauxAssistantMessage("(nothing left in this task)"));
			if (turn.kind === "final") return withThinking(fauxAssistantMessage(turn.text));
			return withThinking(
				fauxAssistantMessage(
					[
						fauxText(turn.text),
						fauxToolCall(turn.tool, turn.args as Parameters<typeof fauxToolCall>[1], { id: turn.id }),
					],
					{
						stopReason: "toolUse",
					},
				),
			);
		};
		harness.setResponses(Array.from({ length: config.turns * 2 + 50 }, () => dispatcher));

		// The exact mode starts once the engine's tokenizer is loaded, as a session of any length is counted from its first
		// request: the scripted session never yields long enough for a load to land meanwhile.
		if (EXACT_MODE) {
			const end = Date.now() + 120_000;
			while (!reports.some((r) => r.includes('"k":"counting"')) && Date.now() < end)
				await new Promise((resolve) => setTimeout(resolve, 20));
		}
		let abandoned = 0;
		const promptErrors: string[] = [];
		for (let t = 0; t < plan.tasks.length; t++) {
			cursor.task = t;
			cursor.turn = 0;
			cursor.stopsThisTask = 0;
			try {
				await harness.session.prompt(plan.tasks[t].prompt);
			} catch (error) {
				promptErrors.push(`task ${t}: ${error instanceof Error ? error.message : String(error)}`);
			}
			abandoned += Math.max(0, plan.tasks[t].turns.length - cursor.turn);
		}

		// A count profile whose engine never called the count endpoint measured the fallback path, not the count API.
		if (COUNT_API && countCallsMade() === 0)
			throw new Error(`E2: ${config.id} made no count call under E2_COUNT_API`);
		const metrics = evaluate({
			config,
			engine,
			stats,
			calls: sim.calls,
			plan,
			answered: cursor.answered,
			abandoned,
			promptErrors,
			notices,
			tokenizerSource: tokenizer.source,
			tokenizerStats: { calls: counter.calls, chars: counter.chars, ms: Math.round(counter.ms) },
			corpusFingerprint: corpus.fingerprint,
			corpusRev: corpus.rev,
			path: countingPath(reports),
			gateSetAt,
			runtimeMs: Math.round(performance.now() - started),
		});
		// 0.9.0: an exact run whose truncated requests, up to the first detection, the estimate's growth rule judged in
		// part (a count API's requests over 1 MB, a fallback sample) detected on the fallback path, and is recorded so.
		if (metrics.path === "exact" && metrics.silent) {
			const byEstimate = new Set((stats.growthChecks ?? []).map((g) => g.seq));
			const first = metrics.silent.engineDetectedAt[0] ?? Number.POSITIVE_INFINITY;
			const judged = metrics.silent.at.filter((i) => i < first).map((i) => sim.calls[i].observed?.sentCount);
			if (judged.some((seq) => seq !== undefined && byEstimate.has(seq))) metrics.path = "fallback";
		}
		const file = join(dir, `${config.id}.json`);
		writeFileSync(file, JSON.stringify(metrics, null, 1));
		const failures = metrics.criteria
			.filter((c) => c.pass === false)
			.map((c) => `${c.id}: ${c.value} (${c.threshold})`);
		return { config, metrics, failures, file };
	} finally {
		harness.cleanup();
	}
}
