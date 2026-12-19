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

	it("openai-completions: clamps max_tokens / max_completion_tokens and thinking-budget fields", async () => {
		const model: Model<"openai-completions"> = {
			id: "qwen3-32b",
			name: "Qwen3 32B",
			api: "openai-completions",
			provider: "openai-compat",
			baseUrl: "https://example.invalid/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 6_000,
			maxTokens: 5_000,
			compat: { maxTokensField: "max_tokens" },
		};
		const raw = (await capturePayload((onPayload) =>
			streamOpenAICompletions(model, BASE_CONTEXT, {
				apiKey: "test-key",
				maxTokens: 5_000,
				onPayload,
			}),
		)) as Record<string, unknown>;

		expect(raw.max_tokens).toBe(5_000);
		// Attach OpenAI-compat thinking-budget extensions (top-level & chat_template_kwargs).
		const withBudgets: Record<string, unknown> & {
			max_tokens?: number;
			thinking_token_budget: number;
			chat_template_kwargs: { thinking_budget: number; enable_thinking: boolean };
		} = {
			...raw,
			thinking_token_budget: 4_000,
			chat_template_kwargs: { thinking_budget: 4_000, enable_thinking: true },
		};

		const { beforeReq } = installBeforeRequestHook();
		const clamped = beforeReq({ payload: withBudgets }, makeCtx(model)) as typeof withBudgets | undefined;
		expect(clamped).toBeDefined();
		expect(clamped!.max_tokens).toBe(3_000);
		expect(clamped!.thinking_token_budget).toBe(1_976);
		expect(clamped!.chat_template_kwargs.thinking_budget).toBe(1_976);
		expect(clamped!.chat_template_kwargs.enable_thinking).toBe(true);
		expect(withBudgets.chat_template_kwargs.thinking_budget).toBe(4_000);
	});

	it("classifyProviderError excludes thinking-budget parameter errors from GENERIC_OUTPUT_LIMIT", () => {
		expect(
			classifyProviderError(
				"ValidationException: max_tokens: must be greater than thinking.budget_tokens (2048 >= 1500)",
			).class,
		).toBe("unknown");
		expect(classifyProviderError("invalid thinking_budget parameter for max_tokens").class).toBe("unknown");
		// Genuine output-limit errors still classify as output-limit.
		expect(classifyProviderError("max_tokens: 16384 is too large; maximum is 8192").class).toBe("output-limit");
	});
});
