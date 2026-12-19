/**
 * Structural payload-contract tests: invoke Pi's real wire converters (via `onPayload`
 * with zero network calls) and feed the exact generated payloads into PENpi's
 * `before_provider_request` output/thinking-budget clamping hook.
 *
 * If an upstream Pi upgrade renames or restructures provider request payload fields
 * (`config.maxOutputTokens`, `additionalModelRequestFields.thinking.budget_tokens`, etc.),
 * these tests catch the drift immediately.
 */
import type { Model, TranscriptContext } from "@earendil-works/pi-ai";
import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as streamBedrock } from "@earendil-works/pi-ai/api/bedrock-converse-stream";
import { stream as streamGoogle } from "@earendil-works/pi-ai/api/google-generative-ai";
import { stream as streamGoogleInteractions } from "@earendil-works/pi-ai/api/google-interactions";
import { stream as streamVertex } from "@earendil-works/pi-ai/api/google-vertex";
import { stream as streamOpenAICompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { describe, expect, it } from "vitest";
import { classifyProviderError, createContextEngine, newStats } from "./engine.ts";

const STOP_AFTER_CAPTURE = "__STOP_AFTER_PAYLOAD_CAPTURE__";

const BASE_CONTEXT = {
	messages: [
		{ role: "system", content: "You are a helpful assistant.", timestamp: 1 },
		{ role: "user", content: "Hello.", timestamp: 2 },
	],
} as TranscriptContext;

function installBeforeRequestHook() {
	let beforeReq: ((event: { payload: unknown }, ctx: unknown) => unknown) | undefined;
	const stats = newStats();
	const fakePi = {
		on(event: string, fn: (...args: unknown[]) => unknown) {
			if (event === "before_provider_request") beforeReq = fn as typeof beforeReq;
		},
		registerTool() {},
		registerCommand() {},
		appendEntry() {},
		sendMessage() {},
	};
	createContextEngine({ stats })(fakePi as never);
	if (!beforeReq) throw new Error("before_provider_request hook was not registered");
	return { beforeReq, stats };
}

function makeCtx(model: { id: string; provider: string; api: string; contextWindow: number; maxTokens: number }) {
	return {
		model,
		modelRegistry: { find: () => model },
		sessionManager: { getBranch: () => [] },
	};
}

async function capturePayload(
	run: (onPayload: (payload: unknown) => never) => AsyncIterable<unknown>,
): Promise<unknown> {
	let captured: unknown;
	const stream = run((payload) => {
		captured = payload;
		throw new Error(STOP_AFTER_CAPTURE);
	});
	try {
		for await (const _event of stream) {
			// Wait for the stream to terminate after onPayload throws.
		}
	} catch {
		// Expected abort via STOP_AFTER_CAPTURE.
	}
	if (captured === undefined) throw new Error("Converter did not invoke onPayload");
	return captured;
}

describe("structural payload contracts: real Pi converters -> before_provider_request", () => {
	it("google-generative-ai: clamps config.maxOutputTokens and config.thinkingConfig.thinkingBudget without mutating original", async () => {
		const model: Model<"google-generative-ai"> = {
			id: "gemini-2.5-pro",
			name: "Gemini 2.5 Pro",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			// Implausible declared maxTokens (> 0.75 * contextWindow) -> effective maxOutput = floor(6000 / 2) = 3000.
			contextWindow: 6_000,
			maxTokens: 5_000,
		};
		const raw = (await capturePayload((onPayload) =>
			streamGoogle(model, BASE_CONTEXT, {
				apiKey: "test-key",
				maxTokens: 5_000,
				thinking: { enabled: true, budgetTokens: 3_500 },
				onPayload,
			}),
		)) as { config: { maxOutputTokens: number; thinkingConfig: { thinkingBudget: number } } };

		expect(raw.config.maxOutputTokens).toBe(5_000);
		expect(raw.config.thinkingConfig.thinkingBudget).toBe(3_500);

		const { beforeReq } = installBeforeRequestHook();
		const clamped = beforeReq({ payload: raw }, makeCtx(model)) as typeof raw | undefined;
		expect(clamped).toBeDefined();
		expect(clamped!.config.maxOutputTokens).toBe(3_000);
		expect(clamped!.config.thinkingConfig.thinkingBudget).toBe(1_976);
		// Original payload and nested objects must remain untouched.
		expect(raw.config.maxOutputTokens).toBe(5_000);
		expect(raw.config.thinkingConfig.thinkingBudget).toBe(3_500);

		// Tight window (floor(0.5 * 1800) = 900 <= 1024): drop thinkingConfig instead of forcing thinkingBudget: 0.
		const tightModel: Model<"google-generative-ai"> = { ...model, contextWindow: 1_800, maxTokens: 5_000 };
		const clampedTight = beforeReq({ payload: raw }, makeCtx(tightModel)) as {
			config: { maxOutputTokens: number; thinkingConfig?: { thinkingBudget?: number } };
		};
		expect(clampedTight).toBeDefined();
		expect(clampedTight.config.maxOutputTokens).toBe(900);
		expect(clampedTight.config.thinkingConfig).toBeUndefined();
		expect(raw.config.thinkingConfig.thinkingBudget).toBe(3_500);
	});

	it("google-vertex: clamps config.maxOutputTokens and config.thinkingConfig.thinkingBudget without mutating original", async () => {
		const model: Model<"google-vertex"> = {
			id: "gemini-2.5-pro",
			name: "Gemini 2.5 Pro Vertex",
			api: "google-vertex",
			provider: "google-vertex",
			baseUrl: "https://us-central1-aiplatform.googleapis.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 6_000,
			maxTokens: 5_000,
		};
		const raw = (await capturePayload((onPayload) =>
			streamVertex(model, BASE_CONTEXT, {
				apiKey: "test-vertex-key",
				maxTokens: 5_000,
				thinking: { enabled: true, budgetTokens: 3_500 },
				onPayload,
			}),
		)) as { config: { maxOutputTokens: number; thinkingConfig: { thinkingBudget: number } } };

		expect(raw.config.maxOutputTokens).toBe(5_000);
		expect(raw.config.thinkingConfig.thinkingBudget).toBe(3_500);

		const { beforeReq } = installBeforeRequestHook();
		const clamped = beforeReq({ payload: raw }, makeCtx(model)) as typeof raw | undefined;
		expect(clamped).toBeDefined();
		expect(clamped!.config.maxOutputTokens).toBe(3_000);
		expect(clamped!.config.thinkingConfig.thinkingBudget).toBe(1_976);
		expect(raw.config.maxOutputTokens).toBe(5_000);
		expect(raw.config.thinkingConfig.thinkingBudget).toBe(3_500);
	});

	it("google-interactions (google-ai-ultra): clamps generation_config.max_output_tokens without mutating original", async () => {
		const model: Model<"google-interactions"> = {
			id: "gemini-3-pro",
			name: "Gemini 3 Pro Ultra",
			api: "google-interactions",
			provider: "google-ai-ultra",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 6_000,
			maxTokens: 5_000,
		};
		const raw = (await capturePayload((onPayload) =>
			streamGoogleInteractions(model, BASE_CONTEXT, {
				headers: { authorization: "Bearer test-token" },
				maxTokens: 5_000,
				onPayload,
			}),
		)) as { generation_config: { max_output_tokens: number } };

		expect(raw.generation_config.max_output_tokens).toBe(5_000);

		const { beforeReq } = installBeforeRequestHook();
		const clamped = beforeReq({ payload: raw }, makeCtx(model)) as typeof raw | undefined;
		expect(clamped).toBeDefined();
		expect(clamped!.generation_config.max_output_tokens).toBe(3_000);
		expect(raw.generation_config.max_output_tokens).toBe(5_000);
	});

	it("bedrock-converse-stream: clamps additionalModelRequestFields.thinking.budget_tokens and drops thinking below 2048", async () => {
		const makeBedrockModel = (contextWindow: number, maxTokens: number): Model<"bedrock-converse-stream"> => ({
			id: "us.anthropic.claude-sonnet-4-20250514-v1:0",
			name: "Claude Sonnet 4 Bedrock",
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			maxTokens,
		});

		const roomyModel = makeBedrockModel(6_000, 5_000);
		const rawRoomy = (await capturePayload((onPayload) =>
			streamBedrock(roomyModel, BASE_CONTEXT, {
				region: "us-east-1",
				maxTokens: 5_000,
				reasoning: "high",
				thinkingBudgets: { high: 3_500 },
				env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_REGION: "us-east-1" },
				onPayload,
			}),
		)) as {
			inferenceConfig: { maxTokens: number };
			additionalModelRequestFields: { thinking?: { type: string; budget_tokens: number } };
		};

		expect(rawRoomy.inferenceConfig.maxTokens).toBe(5_000);
		expect(rawRoomy.additionalModelRequestFields?.thinking?.budget_tokens).toBe(3_500);

		const { beforeReq } = installBeforeRequestHook();
		const clampedRoomy = beforeReq({ payload: rawRoomy }, makeCtx(roomyModel)) as typeof rawRoomy | undefined;
		expect(clampedRoomy).toBeDefined();
		expect(clampedRoomy!.inferenceConfig.maxTokens).toBe(3_000);
		expect(clampedRoomy!.additionalModelRequestFields.thinking?.budget_tokens).toBe(1_976);
		expect(rawRoomy.inferenceConfig.maxTokens).toBe(5_000);
		expect(rawRoomy.additionalModelRequestFields.thinking?.budget_tokens).toBe(3_500);

		// Tight window (floor(0.5 * 2500) = 1250 < 2048): thinking must be dropped cleanly.
		const tightModel = makeBedrockModel(2_500, 4_000);
		const rawTight = (await capturePayload((onPayload) =>
			streamBedrock(tightModel, BASE_CONTEXT, {
				region: "us-east-1",
				maxTokens: 4_000,
				reasoning: "high",
				thinkingBudgets: { high: 3_000 },
				env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_REGION: "us-east-1" },
				onPayload,
			}),
		)) as typeof rawRoomy;
		const clampedTight = beforeReq({ payload: rawTight }, makeCtx(tightModel)) as typeof rawRoomy | undefined;
		expect(clampedTight).toBeDefined();
		expect(clampedTight!.inferenceConfig.maxTokens).toBe(1_250);
		expect(clampedTight!.additionalModelRequestFields.thinking).toBeUndefined();
		expect(rawTight.additionalModelRequestFields.thinking?.budget_tokens).toBe(3_000);
	});

	it("anthropic-messages: reserves 1024 output headroom when >= 2048 and drops thinking when < 2048", async () => {
		const makeAnthropicModel = (contextWindow: number, maxTokens: number): Model<"anthropic-messages"> => ({
			id: "claude-sonnet-4-20250514",
			name: "Claude Sonnet 4",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			maxTokens,
		});

		const roomyModel = makeAnthropicModel(6_000, 5_000);
		const rawRoomy = (await capturePayload((onPayload) =>
			streamAnthropic(roomyModel, BASE_CONTEXT, {
				apiKey: "test-key",
				maxTokens: 5_000,
				thinkingEnabled: true,
				thinkingBudgetTokens: 3_500,
				onPayload,
			}),
		)) as { max_tokens: number; thinking?: { type: string; budget_tokens: number } };

		expect(rawRoomy.max_tokens).toBe(5_000);
		expect(rawRoomy.thinking?.budget_tokens).toBe(3_500);

		const { beforeReq } = installBeforeRequestHook();
		const clampedRoomy = beforeReq({ payload: rawRoomy }, makeCtx(roomyModel)) as typeof rawRoomy | undefined;
		expect(clampedRoomy).toBeDefined();
		expect(clampedRoomy!.max_tokens).toBe(3_000);
		expect(clampedRoomy!.thinking?.budget_tokens).toBe(1_976);
		expect(clampedRoomy!.max_tokens - clampedRoomy!.thinking!.budget_tokens).toBeGreaterThanOrEqual(1_024);
		expect(rawRoomy.thinking?.budget_tokens).toBe(3_500);

		// Tight window (floor(0.5 * 2500) = 1250 < 2048): drop thinking rather than starving visible output to 1 token.
		const tightModel = makeAnthropicModel(2_500, 4_000);
		const rawTight = (await capturePayload((onPayload) =>
			streamAnthropic(tightModel, BASE_CONTEXT, {
				apiKey: "test-key",
				maxTokens: 4_000,
				thinkingEnabled: true,
				thinkingBudgetTokens: 3_000,
				onPayload,
			}),
		)) as typeof rawRoomy;
		const clampedTight = beforeReq({ payload: rawTight }, makeCtx(tightModel)) as typeof rawRoomy | undefined;
		expect(clampedTight).toBeDefined();
		expect(clampedTight!.max_tokens).toBe(1_250);
		expect(clampedTight!.thinking).toBeUndefined();
	});

	it("openai-completions: clamps max_tokens and converter-emitted thinking-budget fields smoothly across 1025 and 2048", async () => {
		const makeOpenAIModel = (contextWindow: number, maxTokens: number): Model<"openai-completions"> => ({
			id: "qwen3-32b",
			name: "Qwen3 32B",
			api: "openai-completions",
			provider: "openai-compat",
			baseUrl: "https://example.invalid/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			maxTokens,
			compat: {
				maxTokensField: "max_tokens",
				thinkingFormat: "chat-template",
				thinkingTokenBudgetField: "thinking_token_budget",
				chatTemplateKwargs: {
					enable_thinking: { $var: "thinking.enabled" },
					thinking_budget: { $var: "thinking.budget" },
				},
			},
		});
		const model = makeOpenAIModel(6_000, 5_000);
		const raw = (await capturePayload((onPayload) =>
			streamOpenAICompletions(model, BASE_CONTEXT, {
				apiKey: "test-key",
				maxTokens: 5_000,
				reasoningEffort: "high",
				thinkingBudgets: { high: 4_000 },
				onPayload,
			}),
		)) as {
			max_tokens: number;
			thinking_token_budget: number;
			chat_template_kwargs: { enable_thinking: boolean; thinking_budget: number };
		};

		// Verify Pi's real converter emitted both fields natively (Pi clamps to maxTokens - 1024 = 3976).
		expect(raw.max_tokens).toBe(5_000);
		expect(raw.thinking_token_budget).toBe(3_976);
		expect(raw.chat_template_kwargs.thinking_budget).toBe(3_976);
		expect(raw.chat_template_kwargs.enable_thinking).toBe(true);

		const { beforeReq } = installBeforeRequestHook();
		const clamped = beforeReq({ payload: raw }, makeCtx(model)) as typeof raw | undefined;
		expect(clamped).toBeDefined();
		expect(clamped!.max_tokens).toBe(3_000);
		expect(clamped!.thinking_token_budget).toBe(1_976);
		expect(clamped!.chat_template_kwargs.thinking_budget).toBe(1_976);
		expect(clamped!.chat_template_kwargs.enable_thinking).toBe(true);
		expect(raw.chat_template_kwargs.thinking_budget).toBe(3_976);

		// Smooth monotonic cap across the 1024 -> 1025 boundary and into >= 2048 (no cliff down to 1 at 1025).
		const at1025 = beforeReq({ payload: raw }, makeCtx(makeOpenAIModel(2_050, 5_000))) as typeof raw | undefined;
		expect(at1025).toBeDefined();
		expect(at1025!.max_tokens).toBe(1_025);
		expect(at1025!.thinking_token_budget).toBe(512);
		expect(at1025!.chat_template_kwargs.thinking_budget).toBe(512);

		const at2048 = beforeReq({ payload: raw }, makeCtx(makeOpenAIModel(4_096, 5_000))) as typeof raw | undefined;
		expect(at2048).toBeDefined();
		expect(at2048!.max_tokens).toBe(2_048);
		expect(at2048!.thinking_token_budget).toBe(1_024);
		expect(at2048!.chat_template_kwargs.thinking_budget).toBe(1_024);
	});

	it("classifyProviderError excludes thinking-budget parameter errors from GENERIC_OUTPUT_LIMIT", () => {
		expect(
			classifyProviderError(
				"ValidationException: max_tokens: must be greater than thinking.budget_tokens (2048 >= 1500)",
			).class,
		).toBe("unknown");
		expect(classifyProviderError("invalid thinking_budget parameter for max_tokens").class).toBe("unknown");
		// Genuine output-limit errors still classify as output-limit (both numeric OUTPUT_LIMIT_RULES and numberless GENERIC_OUTPUT_LIMIT).
		expect(classifyProviderError("max_tokens: 16384 is too large; maximum is 8192").class).toBe("output-limit");
		expect(classifyProviderError("max_tokens is too large").class).toBe("output-limit");
	});
});
