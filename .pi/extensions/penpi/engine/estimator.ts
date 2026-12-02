import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { Tiktoken } from "js-tiktoken/lite";
import o200kRanks from "js-tiktoken/ranks/o200k_base";
import { DEFAULTS, NOTICE_TYPE } from "./options.ts";

export type AgentMessage = Extract<SessionEntry, { type: "message" }>["message"];

// ================================================================== token accounting (o200k_base BPE)

interface TiktokenInternal {
	rankMap: Map<string, number>;
	patStr: string;
}

interface BpeState {
	rankMap: Map<string, number>;
	pattern: RegExp;
}

/** Single lazy-loaded o200k_base BPE state shared across requests in this process. */
let bpe: BpeState | undefined;
const utf8 = new TextEncoder();

function getBpe(): BpeState {
	if (!bpe) {
		const raw = new Tiktoken(o200kRanks) as unknown as TiktokenInternal;
		bpe = { rankMap: raw.rankMap, pattern: new RegExp(raw.patStr, "gu") };
	}
	return bpe;
}

const PIECE_CACHE_MAX = 16_384;
const pieceCache = new Map<string, number>();
const TEXT_CACHE_MAX = 1_024;
const TEXT_CACHE_MAX_LEN = 16_384;
const textCache = new Map<string, number>();
/** Max characters of a single pre-tokenized regex match passed to BPE at once (bounds giant unspaced blobs / CJK). */
const MAX_PIECE_CHARS = 256;

/**
 * Heap-accelerated byte-pair merge count matching js-tiktoken's bytePairEncode (lowest-ranked pair first,
 * leftmost on a tie) in O(N log N) instead of js-tiktoken's quadratic O(N^2) rescan loop.
 */
function bpePieceTokens(piece: Uint8Array, rankMap: Map<string, number>): number {
	const n = piece.length;
	if (n <= 1) return n;
	if (n <= 32 && rankMap.has(piece.join(","))) return 1;
	const end = new Int32Array(n);
	const next = new Int32Array(n);
	const prev = new Int32Array(n);
	const ver = new Int32Array(n);
	for (let i = 0; i < n; i++) {
		end[i] = i + 1;
		next[i] = i + 1 < n ? i + 1 : -1;
		prev[i] = i - 1;
	}
	const pairRank = (i: number): number | undefined => {
		const j = next[i];
		return j < 0 ? undefined : rankMap.get(piece.subarray(i, end[j]).join(","));
	};
	// Flat binary min-heap of (rank, start, version) to avoid tuple allocations.
	const hr: number[] = [];
	const hi: number[] = [];
	const hv: number[] = [];
	const push = (r: number, idx: number, v: number): void => {
		let i = hr.length;
		hr.push(r);
		hi.push(idx);
		hv.push(v);
		while (i > 0) {
			const p = (i - 1) >> 1;
			if (hr[i] < hr[p] || (hr[i] === hr[p] && hi[i] < hi[p])) {
				[hr[i], hr[p]] = [hr[p], hr[i]];
				[hi[i], hi[p]] = [hi[p], hi[i]];
				[hv[i], hv[p]] = [hv[p], hv[i]];
				i = p;
			} else break;
		}
	};
	for (let i = 0; i < n - 1; i++) {
		const r = pairRank(i);
		if (r !== undefined) push(r, i, 0);
	}
	let parts = n;
	while (hr.length > 0) {
		const topR = hr[0];
		const i = hi[0];
		const v = hv[0];
		const lr = hr.pop()!;
		const li = hi.pop()!;
		const lv = hv.pop()!;
		if (hr.length > 0) {
			hr[0] = lr;
			hi[0] = li;
			hv[0] = lv;
			let cur = 0;
			const len = hr.length;
			for (;;) {
				const l = 2 * cur + 1;
				const r = l + 1;
				let m = cur;
				if (l < len && (hr[l] < hr[m] || (hr[l] === hr[m] && hi[l] < hi[m]))) m = l;
				if (r < len && (hr[r] < hr[m] || (hr[r] === hr[m] && hi[r] < hi[m]))) m = r;
				if (m === cur) break;
				[hr[cur], hr[m]] = [hr[m], hr[cur]];
				[hi[cur], hi[m]] = [hi[m], hi[cur]];
				[hv[cur], hv[m]] = [hv[m], hv[cur]];
				cur = m;
			}
		}
		if (v !== ver[i] || next[i] < 0 || end[i] < 0) continue;
		const r = pairRank(i);
		if (r === undefined || r !== topR) continue;
		const j = next[i];
		end[i] = end[j];
		next[i] = next[j];
		if (next[j] >= 0) prev[next[j]] = i;
		end[j] = -1;
		ver[j]++;
		parts--;
		ver[i]++;
		const ri = pairRank(i);
		if (ri !== undefined) push(ri, i, ver[i]);
		const p = prev[i];
		if (p >= 0) {
			ver[p]++;
			const rp = pairRank(p);
			if (rp !== undefined) push(rp, p, ver[p]);
		}
	}
	return parts;
}

function countPiece(piece: string, rankMap: Map<string, number>): number {
	const cached = pieceCache.get(piece);
	if (cached !== undefined) return cached;
	const tokens = bpePieceTokens(utf8.encode(piece), rankMap);
	if (pieceCache.size >= PIECE_CACHE_MAX) pieceCache.clear();
	pieceCache.set(piece, tokens);
	return tokens;
}

/**
 * Count tokens using local `o200k_base` BPE (exact for OpenAI o200k models, single cached stand-in BPE
 * reconciled via learned per-provider ratio for proprietary models). Uses heap-based O(N log N) BPE
 * merging with per-piece caching so pathological blobs and long CJK spans never stall the event loop.
 */
export function textTokens(text: string): number {
	if (!text) return 0;
	if (text.length <= TEXT_CACHE_MAX_LEN) {
		const cached = textCache.get(text);
		if (cached !== undefined) return cached;
	}
	const { rankMap, pattern } = getBpe();
	let tokens = 0;
	for (const match of text.matchAll(pattern)) {
		const piece = match[0];
		if (piece.length <= MAX_PIECE_CHARS) {
			tokens += countPiece(piece, rankMap);
		} else {
			let pos = 0;
			while (pos < piece.length) {
				let end = Math.min(piece.length, pos + MAX_PIECE_CHARS);
				// Avoid splitting a UTF-16 surrogate pair across chunk boundaries.
				if (end < piece.length && (piece.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
				tokens += countPiece(piece.slice(pos, end), rankMap);
				pos = end;
			}
		}
	}
	if (text.length <= TEXT_CACHE_MAX_LEN) {
		if (textCache.size >= TEXT_CACHE_MAX) {
			const oldest = textCache.keys().next().value;
			if (oldest !== undefined) textCache.delete(oldest);
		}
		textCache.set(text, tokens);
	}
	return tokens;
}

/** Width and height from a base64 PNG, GIF or JPEG header. */
export function imageSize(data: string): { width: number; height: number } | undefined {
	try {
		const head = Buffer.from(data.slice(0, 44), "base64");
		if (head.length >= 24 && head.readUInt32BE(0) === 0x89504e47) {
			return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
		}
		if (head.length >= 10 && head.toString("ascii", 0, 4) === "GIF8") {
			return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
		}
		if (head[0] === 0xff && head[1] === 0xd8) {
			const bytes = Buffer.from(data.slice(0, 87_384), "base64");
			let i = 2;
			while (i + 9 < bytes.length && bytes[i] === 0xff) {
				const marker = bytes[i + 1];
				if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
					return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
				}
				i += 2 + bytes.readUInt16BE(i + 2);
			}
		}
	} catch {}
	return undefined;
}

/** Format a bashExecution message identically to Pi's bashExecutionToText (convertToLlm). */
export function formatBashExecution(m: {
	command?: string;
	output?: string;
	cancelled?: boolean;
	exitCode?: number | null;
	truncated?: boolean;
	fullOutputPath?: string;
}): string {
	let text = `Ran \`${m.command ?? ""}\`\n`;
	text += m.output ? `\`\`\`\n${m.output}\n\`\`\`` : "(no output)";
	if (m.cancelled) text += "\n\n(command cancelled)";
	else if (m.exitCode !== null && m.exitCode !== undefined && m.exitCode !== 0)
		text += `\n\nCommand exited with code ${m.exitCode}`;
	if (m.truncated && m.fullOutputPath) text += `\n\n[Output truncated. Full output: ${m.fullOutputPath}]`;
	return text;
}

/** Estimated image tokens: Anthropic's width x height / 750, at most 1,600 after its resize. */
export function imageTokens(image: { data: string }, fallbackImageTokens = DEFAULTS.defaultImageTokens): number {
	const size = imageSize(image.data);
	return size ? Math.max(85, Math.min(1_600, Math.ceil((size.width * size.height) / 750))) : fallbackImageTokens;
}

export type Block = {
	type: string;
	text?: string;
	thinking?: string;
	name?: string;
	arguments?: unknown;
	data?: string;
};

/** Tokens of a message's content blocks. */
export function blocksTokens(
	content: unknown,
	count: (text: string) => number = textTokens,
	fallbackImageTokens = DEFAULTS.defaultImageTokens,
): number {
	if (typeof content === "string") return count(content);
	if (!Array.isArray(content)) return 0;
	let tokens = 0;
	for (const block of content as Block[]) {
		if (block.type === "text") tokens += count(block.text ?? "");
		else if (block.type === "image") tokens += imageTokens(block as { data: string }, fallbackImageTokens);
		else if (block.type === "thinking") tokens += count(block.thinking ?? "");
		else if (block.type === "toolCall") tokens += count(`${block.name} ${JSON.stringify(block.arguments ?? {})}`) + 8;
	}
	return tokens;
}

export const tokenCache = new WeakMap<object, number>();

/**
 * Tokens of one message (cached per immutable message object via WeakMap).
 */
export function messageTokens(
	message: AgentMessage,
	count?: (text: string) => number,
	fallbackImageTokens?: number,
): number {
	const imgFallback = fallbackImageTokens ?? DEFAULTS.defaultImageTokens;
	if (count || (fallbackImageTokens !== undefined && fallbackImageTokens !== DEFAULTS.defaultImageTokens))
		return messageTokensWith(message, count ?? textTokens, imgFallback);
	const cached = tokenCache.get(message);
	if (cached !== undefined) return cached;
	const tokens = messageTokensWith(message, textTokens, imgFallback);
	tokenCache.set(message, tokens);
	return tokens;
}

function messageTokensWith(
	message: AgentMessage,
	count: (text: string) => number,
	fallbackImageTokens: number,
): number {
	const m = message as Record<string, unknown> & { role: string };
	if (m.role === "bashExecution" && m.excludeFromContext) return 0;
	let tokens = 4;
	switch (m.role) {
		case "system": {
			tokens += blocksTokens(m.content, count, fallbackImageTokens);
			for (const section of Object.values((m.sections as Record<string, string | null>) ?? {})) {
				if (section) tokens += count(section);
			}
			if (m.toolsAdded) tokens += count(JSON.stringify(m.toolsAdded));
			if (m.toolsRemoved) tokens += count(JSON.stringify(m.toolsRemoved));
			break;
		}
		case "toolResult":
			tokens += count(String(m.toolName ?? "")) + blocksTokens(m.content, count, fallbackImageTokens);
			break;
		case "bashExecution":
			tokens += count(formatBashExecution(m as Parameters<typeof formatBashExecution>[0]));
			break;
		case "compactionSummary":
		case "branchSummary":
			tokens += count(String(m.summary ?? "")) + 30;
			break;
		default:
			tokens += blocksTokens(m.content, count, fallbackImageTokens);
	}
	return tokens;
}

/** Estimated image tokens in one message (images are left out of silent-truncation evidence). */
export function messageImageTokens(message: AgentMessage, fallbackImageTokens = DEFAULTS.defaultImageTokens): number {
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return 0;
	let tokens = 0;
	for (const block of content as Block[])
		if (block.type === "image") tokens += imageTokens(block as { data: string }, fallbackImageTokens);
	return tokens;
}

/**
 * Identities of a request's messages (role, timestamp, custom type), without a trailing
 * request-only notice, and that notice's estimate. Two requests where the first's keys are a prefix
 * of the second's differ only by appended messages.
 */
export function requestShape(messages: AgentMessage[]): { keys: string[]; noticeTokens: number } {
	const keys = messages.map((m) => {
		const r = m as { role: string; timestamp?: number; customType?: string };
		return `${r.role}:${r.timestamp ?? 0}:${r.customType ?? ""}`;
	});
	const last = messages.at(-1) as { role?: string; customType?: string } | undefined;
	if (last?.role === "custom" && last.customType === NOTICE_TYPE) {
		keys.pop();
		return { keys, noticeTokens: messageTokens(messages.at(-1)!) };
	}
	return { keys, noticeTokens: 0 };
}

export function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content as Block[]) {
		if (block.type === "text") parts.push(block.text ?? "");
		else if (block.type === "thinking") parts.push(block.thinking ?? "");
		else if (block.type === "toolCall") parts.push(`${block.name}(${JSON.stringify(block.arguments)})`);
	}
	return parts.join("\n");
}

// ================================================================== overflow parsing (E5)

export const NUMBER = "([\\d,]+)";

export const LIMIT_PATTERNS = [
	`>\\s*${NUMBER}\\s*maximum`,
	`maximum context length is ${NUMBER}`,
	`maximum context length of ${NUMBER}`,
	`maximum context length \\(${NUMBER}\\)`,
	`maximum context length: ${NUMBER}`,
	`context length \\(${NUMBER} tokens\\)`,
	`tokens allowed \\(${NUMBER}\\)`,
	`limit of ${NUMBER}`,
	`context size is ${NUMBER}`,
	`maximum prompt length is ${NUMBER}`,
].map((p) => new RegExp(p, "i"));

export const REQUEST_PATTERNS = [
	`${NUMBER} tokens? >`,
	`requested (?:about )?${NUMBER} tokens`,
	`request contains ${NUMBER} tokens`,
	`input token count \\(${NUMBER}\\)`,
	`input length \\(?${NUMBER}\\)? exceeds`,
	`prompt has ${NUMBER} tokens`,
	`prompt token count of ${NUMBER}`,
	`the input \\(${NUMBER} tokens\\)`,
	`prompt contains ${NUMBER} tokens`,
	`messages resulted in ${NUMBER} tokens`,
	`your request has ${NUMBER} input tokens`,
	`too long: ${NUMBER}`,
].map((p) => new RegExp(p, "i"));

export function firstNumber(patterns: RegExp[], text: string | undefined): number | undefined {
	if (!text) return undefined;
	for (const pattern of patterns) {
		const match = text.match(pattern);
		if (match) return Number(match[1].replace(/,/g, ""));
	}
	return undefined;
}

/** The provider's stated limit, and the size it counted for the rejected request, when the error says. */
export function parseOverflow(errorMessage: string | undefined): { limit?: number; requested?: number } {
	return { limit: firstNumber(LIMIT_PATTERNS, errorMessage), requested: firstNumber(REQUEST_PATTERNS, errorMessage) };
}
