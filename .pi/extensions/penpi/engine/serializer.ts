import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { EngineCore } from "./core.ts";
import { type AgentMessage, type Block, textTokens as estimateText, imageTokens, messageTokens } from "./estimator.ts";

/**
 * The model a request is serialized for. Pi's converters decide per API (and, for assistant
 * messages, whether the message came from this same model) what of a message goes on the wire.
 */
export interface SerializeTarget {
	api: string;
	provider: string;
	modelId: string;
	/** openai-completions compat.requiresThinkingAsText: reasoning is replayed as assistant text. */
	thinkingAsText: boolean;
	/** bedrock-converse-stream compat.supportsReasoningReplay: false drops thinking blocks on replay. */
	supportsReasoningReplay?: boolean;
	/**
	 * The converter whose rules apply (serializeAs), when it differs from `api` (a provider registered under
	 * its own API name that sends through Pi's openai-completions converter, or a test's faux model).
	 * Same-model checks still use `api`.
	 */
	converter?: string;
}

/** Active Pi wire converters modeled by serializedParts. */
export const MODELLED_APIS = [
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
	"anthropic-messages",
	"bedrock-converse-stream",
	"google-generative-ai",
	"google-vertex",
	"google-interactions",
	"mistral-conversations",
] as const;

const RESPONSES_APIS = new Set(["openai-responses", "openai-codex-responses", "azure-openai-responses"]);
const GOOGLE_APIS = new Set(["google-generative-ai", "google-vertex"]);

/** Strict base64 check matching google-shared.ts (isValidThoughtSignature). */
function isValidBase64Signature(signature: string | undefined): boolean {
	if (!signature || signature.length % 4 !== 0) return false;
	return /^[A-Za-z0-9+/]+=*$/.test(signature);
}

/** Tool-result extra caption tokens for converters that wrap error/image tool results. */
function toolResultExtraTokens(
	message: AgentMessage,
	target: SerializeTarget | undefined,
	count: (text: string) => number,
): number {
	if (!target) return 0;
	const api = target.converter ?? target.api;
	const result = message as { isError?: boolean; content?: unknown; toolCallId?: string; toolName?: string };
	if (api === "mistral-conversations") {
		return result.isError ? count("[tool error] ") : 0;
	}
	if (GOOGLE_APIS.has(api)) {
		const isGemini3OrNonGemini = !target.modelId.toLowerCase().includes("gemini") || /gemini-3/i.test(target.modelId);
		const hasImages = Array.isArray(result.content) && (result.content as Block[]).some((b) => b.type === "image");
		return hasImages && !isGemini3OrNonGemini ? count("Tool result image:") + 4 : 0;
	}
	return errorImageCaptionTokens(message, target, count);
}

/** openai-completions: the reasoning fields a thinking signature may name (OPENAI_COMPLETIONS_REASONING_FIELDS). */
export const OPENAI_REASONING_FIELDS = ["reasoning", "reasoning_content", "reasoning_text"];

/** openai-completions: a signature holding reasoning_details (parseOpenAIReasoningDetails: a non-empty JSON array of text, summary or encrypted details). */
/** D4: a tool call's legacy thoughtSignature that openai-completions replays as an encrypted reasoning detail. */
export function isLegacyEncryptedDetail(signature: string | undefined): boolean {
	if (!signature || signature[0] !== "{") return false;
	try {
		const d = JSON.parse(signature) as Record<string, unknown>;
		return (
			d?.type === "reasoning.encrypted" &&
			typeof d.id === "string" &&
			d.id.length > 0 &&
			typeof d.data === "string" &&
			d.data.length > 0
		);
	} catch {
		return false;
	}
}

export function isReasoningDetails(signature: string | undefined): boolean {
	if (!signature || signature[0] !== "[") return false;
	try {
		const parsed = JSON.parse(signature) as unknown;
		return (
			Array.isArray(parsed) &&
			parsed.length > 0 &&
			parsed.every((d) => {
				if (!d || typeof d !== "object" || Array.isArray(d)) return false;
				const r = d as Record<string, unknown>;
				if (r.type === "reasoning.text") return typeof r.text === "string";
				if (r.type === "reasoning.summary") return typeof r.summary === "string";
				if (r.type === "reasoning.encrypted") return typeof r.data === "string";
				return false;
			})
		);
	} catch {
		return false;
	}
}

/** transform-messages.ts (Pi 1.4.0): what an error tool result with images is sent with besides its own blocks. */
export const ERROR_TOOL_IMAGE_PLACEHOLDER = "(image attached after the tool results)";

/**
 * anthropic-messages, and bedrock-converse-stream for a Claude model,
 * reject images in an error tool result. Pi sends the result with each run of images replaced by a placeholder line,
 * and the images after all tool results under a caption naming the call. The images are counted in messageTokens;
 * this is the placeholders and the caption. (Bedrock's check also reads the model's name; the engine sees its id,
 * which carries "claude" for Claude models.)
 */
function errorImageCaptionTokens(
	message: AgentMessage,
	target: SerializeTarget | undefined,
	count: (text: string) => number,
): number {
	if (!target) return 0;
	const api = target.converter ?? target.api;
	const claudeOnBedrock = api === "bedrock-converse-stream" && /claude/i.test(target.modelId);
	if (api !== "anthropic-messages" && !claudeOnBedrock) return 0;
	const result = message as { isError?: boolean; content?: unknown; toolCallId?: string; toolName?: string };
	if (!result.isError || !Array.isArray(result.content)) return 0;
	let runs = 0;
	let previousImage = false;
	for (const block of result.content as Block[]) {
		const image = block.type === "image";
		if (image && !previousImage) runs++;
		previousImage = image;
	}
	if (runs === 0) return 0;
	const caption = `Images from the error result of tool call ${result.toolCallId} (${result.toolName}):`;
	return runs * count(ERROR_TOOL_IMAGE_PLACEHOLDER) + count(caption);
}

/**
 * Estimated tokens of one message as Pi serializes it for `target`, and the part of them that is
 * replayed reasoning. Rules (packages/ai/src/api, Pi 1.4.0):
 *   every modelled API (transform-messages.ts): an assistant message that ended in error or was aborted
 *     is not sent; thinking from another model is dropped, redacted or not (Pi 1.1.0 sent non-empty
 *     thinking from another model as plain text); empty thinking without a same-model signature is
 *     dropped.
 *   openai-completions: blank text is dropped; thinking is sent only as reasoning_details (a signature
 *     holding them), as the reasoning field its signature names, or as text when
 *     compat.requiresThinkingAsText; an assistant message with no text and no tool call is not sent at
 *     all (reasoning-only), unless its thinking goes as text.
 *   anthropic-messages: blank text is dropped; thinking is sent (signed, or as text when unsigned);
 *     redacted thinking is sent as its opaque payload; a message with no blocks left is not sent.
 *   bedrock-converse-stream: as anthropic; a message with no blocks left is not sent.
 *   tool results: as messageTokens; an error result with images, for anthropic-messages and Claude on Bedrock, adds
 *     a placeholder line per run of images and a caption naming the call (errorImageCaptionTokens).
 *   user messages (all three): blank text is dropped; a message with nothing left is not sent
 *     (Bedrock sends a placeholder: counted as the message overhead).
 *   any other API: every block counts (messageTokens), its thinking as reasoning.
 * Images count as in messageTokens. The 4-token message overhead counts only for messages sent.
 */
export function serializedParts(
	message: AgentMessage,
	target?: SerializeTarget,
	count?: (text: string) => number,
	fallbackImageTokens?: number,
): { tokens: number; reasoning: number; asText?: number } {
	const all = messageTokens(message, count, fallbackImageTokens);
	const textTokens = count ?? estimateText;
	const role = message.role;
	if (role === "bashExecution") {
		return (message as { excludeFromContext?: boolean }).excludeFromContext
			? { tokens: 0, reasoning: 0 }
			: { tokens: all, reasoning: 0 };
	}
	if (role === "toolResult") return { tokens: all + toolResultExtraTokens(message, target, textTokens), reasoning: 0 };
	if (role !== "assistant" && role !== "user") return { tokens: all, reasoning: 0 };
	const content = (message as { content?: unknown }).content;
	// Universal transform-messages.ts rule: errored or aborted assistant turns are dropped on every API.
	if (role === "assistant") {
		const assistant = message as AssistantMessage;
		if (assistant.stopReason === "error" || assistant.stopReason === "aborted") return { tokens: 0, reasoning: 0 };
	}
	const modelled = !!target && (MODELLED_APIS as readonly string[]).includes(target.converter ?? target.api);
	if (!modelled) {
		if (role === "assistant" && Array.isArray(content)) {
			const assistant = message as AssistantMessage;
			const sameModel =
				!target ||
				(assistant.provider === target.provider &&
					assistant.api === target.api &&
					assistant.model === target.modelId);
			let droppedThinking = 0;
			let reasoning = 0;
			for (const b of content as Block[]) {
				if (b.type !== "thinking") continue;
				const t = textTokens(b.thinking ?? "");
				if (!sameModel) droppedThinking += t;
				else reasoning += t;
			}
			return { tokens: Math.max(0, all - droppedThinking), reasoning };
		}
		return { tokens: all, reasoning: 0 };
	}
	const api = target!.converter ?? target!.api;
	const isResponses = RESPONSES_APIS.has(api);
	const isGoogle = GOOGLE_APIS.has(api);
	const isInteractions = api === "google-interactions";
	const isMistral = api === "mistral-conversations";
	if (role === "user") {
		// anthropic-messages drops blank user string content; the other converters send it as-is.
		if (typeof content === "string")
			return content.trim().length > 0 || api !== "anthropic-messages"
				? { tokens: all, reasoning: 0 }
				: { tokens: 0, reasoning: 0 };
		const blocks = Array.isArray(content) ? (content as Block[]) : [];
		const keepBlankText = isResponses || isGoogle || isInteractions || isMistral;
		let tokens = 0;
		let kept = 0;
		for (const b of blocks) {
			const text = b.text ?? "";
			if (
				b.type === "text" &&
				(keepBlankText || (api === "openai-completions" ? text.length > 0 : text.trim().length > 0))
			) {
				tokens += textTokens(text);
				kept++;
			} else if (b.type === "image") {
				tokens += imageTokens(b as { data: string }, fallbackImageTokens);
				kept++;
			}
		}
		if (kept === 0)
			return api === "bedrock-converse-stream" ? { tokens: 4, reasoning: 0 } : { tokens: 0, reasoning: 0 };
		return { tokens: 4 + tokens, reasoning: 0 };
	}
	const assistant = message as AssistantMessage;
	const sameModel =
		assistant.provider === target!.provider && assistant.api === target!.api && assistant.model === target!.modelId;
	const blocks = (Array.isArray(content) ? content : []) as Array<
		Block & { thinkingSignature?: string; textSignature?: string; thoughtSignature?: string; redacted?: boolean }
	>;
	let text = 0;
	let tools = 0;
	let reasoning = 0;
	let thinkingAsText = 0;
	let kept = 0;
	let details = 0;
	let openaiThinking = 0;
	let openaiField = false;
	if (api === "openai-completions" && sameModel) {
		const signed = blocks.find((b) => b.type === "thinking" && isReasoningDetails(b.thinkingSignature));
		if (signed) details = textTokens(signed.thinkingSignature!);
		else
			for (const b of blocks)
				if (b.type === "toolCall" && isLegacyEncryptedDetail(b.thoughtSignature))
					details += textTokens(b.thoughtSignature!);
		const first = blocks.find((b) => b.type === "thinking" && (b.thinking ?? "").trim().length > 0);
		openaiField = !!first?.thinkingSignature && OPENAI_REASONING_FIELDS.includes(first.thinkingSignature);
	}
	for (const b of blocks) {
		if (b.type === "text") {
			const body = b.text ?? "";
			if (isResponses) {
				// Responses API serializes all output_text blocks, including blank/empty ones.
				text += textTokens(body);
				kept++;
			} else if (isGoogle) {
				const validSig = sameModel && isValidBase64Signature(b.textSignature);
				if (body.trim().length === 0 && !validSig) continue;
				text += textTokens(body);
				if (validSig) reasoning += textTokens(b.textSignature!);
				kept++;
			} else if (isInteractions) {
				// Google Interactions API skips empty text strings and replays non-empty text (no textSignature).
				if (!body) continue;
				text += textTokens(body);
				kept++;
			} else {
				if (body.trim().length === 0) continue;
				text += textTokens(body);
				kept++;
			}
		} else if (b.type === "toolCall") {
			tools += textTokens(`${b.name} ${JSON.stringify(b.arguments ?? {})}`) + 8;
			if (isGoogle && sameModel && isValidBase64Signature(b.thoughtSignature)) {
				reasoning += textTokens(b.thoughtSignature!);
			}
			kept++;
		} else if (b.type === "thinking") {
			// transformMessages drops cross-model thinking on every API.
			if (!sameModel) continue;
			const thinking = b.thinking ?? "";
			const signature = b.thinkingSignature;
			const signed = !!signature && signature.trim().length > 0;
			if (isResponses) {
				// Responses API only replays same-model thinking blocks that carry a serialized ResponseReasoningItem signature.
				if (signed) {
					reasoning += textTokens(signature!);
					kept++;
				}
				continue;
			}
			if (isGoogle) {
				const validSig = isValidBase64Signature(signature);
				if (thinking.trim().length === 0 && !validSig) continue;
				reasoning += textTokens(thinking) + (validSig ? textTokens(signature!) : 0);
				kept++;
				continue;
			}
			if (isInteractions) {
				// Google Interactions API replays same-model thinking blocks as thought steps (summary and/or signature).
				if (thinking.trim().length === 0 && !signed) continue;
				if (thinking.trim().length > 0) reasoning += textTokens(thinking);
				if (signed) reasoning += textTokens(signature!);
				kept++;
				continue;
			}
			if (isMistral) {
				if (thinking.trim().length === 0) continue;
				reasoning += textTokens(thinking);
				kept++;
				continue;
			}
			if (api === "bedrock-converse-stream" && target!.supportsReasoningReplay === false) {
				continue;
			}
			if (b.redacted) {
				if (api === "openai-completions") continue;
				if (signed || api === "anthropic-messages") {
					reasoning += textTokens(signature ?? "");
					kept++;
				}
				continue;
			}
			if (thinking.trim().length === 0) {
				if (api === "anthropic-messages" && signed) {
					reasoning += textTokens(signature!);
					kept++;
				}
				continue;
			}
			if (api === "openai-completions") {
				if (target!.thinkingAsText) thinkingAsText += textTokens(thinking);
				else openaiThinking += textTokens(thinking);
				continue;
			}
			// anthropic-messages and bedrock: sent as thinking when signed, else as plain text (tracked in asText
			// so replayedReasoning="ignored" still counts it and replay checks never treat it as provider-stripped).
			if (signed) reasoning += textTokens(thinking);
			else thinkingAsText += textTokens(thinking);
			kept++;
		}
	}
	if (api === "openai-completions") {
		if (details > 0) reasoning += thinkingAsText > 0 ? details : Math.max(details, openaiThinking);
		else if (openaiField) reasoning += openaiThinking;
		if (text === 0 && tools === 0 && thinkingAsText === 0) return { tokens: 0, reasoning: 0 };
		return {
			tokens: 4 + text + tools + reasoning + thinkingAsText,
			reasoning: reasoning + thinkingAsText,
			asText: thinkingAsText,
		};
	}
	if (kept === 0) return { tokens: 0, reasoning: 0 };
	return {
		tokens: 4 + text + tools + reasoning + thinkingAsText,
		reasoning: reasoning + thinkingAsText,
		...(thinkingAsText > 0 ? { asText: thinkingAsText } : {}),
	};
}

export function installSerializer(core: EngineCore): void {
	const { st, opts } = core;
	/** serializedParts for the current target, cached per message object. */
	function parts(message: AgentMessage): { tokens: number; reasoning: number; asText?: number } {
		let cache = st.serialCache.get(st.targetKey);
		if (!cache) {
			cache = new WeakMap();
			st.serialCache.set(st.targetKey, cache);
		}
		let value = cache.get(message);
		if (!value) {
			value = serializedParts(message, st.target, undefined, opts.defaultImageTokens);
			cache.set(message, value);
		}
		return value;
	}
	core.parts = parts;
	/**
	 * Budget tokens of a message: what Pi sends for the current model, the reasoning it replays included
	 * unless the model's replayedReasoning is "ignored" (thinking sent as text always counts).
	 */
	const sendTokens = (message: AgentMessage): number => {
		const p = parts(message);
		return st.replayIgnored ? p.tokens - (p.reasoning - (p.asText ?? 0)) : p.tokens;
	};
	core.sendTokens = sendTokens;
}
