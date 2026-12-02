/**
 * Tier 3 — transcript search.
 *
 * Pi keeps a verbatim JSONL log per session under
 *   <agentDir>/sessions/<encoded-cwd>/*.jsonl
 * This is the safety net for everything that left the context window
 * (Tier 1) and was never deliberately stored to Penfield (Tier 2). This module
 * searches those logs so the agent can actually reach Tier 3.
 *
 * READ-ONLY. It never writes or deletes session files.
 *
 * `searchTranscripts` is pure (operates on a given directory) so it can be
 * unit-tested against fixtures without touching real sessions.
 */
import { createReadStream, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { BRIEFING_CUSTOM_TYPE } from "./config.ts";

export interface TranscriptMatch {
	/** Session file basename. */
	file: string;
	/** Entry timestamp (epoch ms or ISO), if present. */
	timestamp: number | string | null;
	/** Role / entry kind (user, assistant, toolResult, custom:..., etc.). */
	role: string;
	/** Snippet of text around the match. */
	snippet: string;
}

export interface TranscriptSearchResult {
	matches: TranscriptMatch[];
	filesSearched: number;
	dir: string;
	truncated: boolean;
}

/**
 * Resolve the session-log directory for a cwd, replicating pi's encoding
 * (see getDefaultSessionDirPath in core/session-manager.ts). Read-only — does
 * not create the directory.
 */
export function sessionDirForCwd(cwd: string, agentDir: string = getAgentDir()): string {
	const safe = `--${resolve(cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;
	return resolve(agentDir, "sessions", safe);
}

function blockText(b: unknown): string {
	if (typeof b === "string") return b;
	if (!b || typeof b !== "object") return "";
	const o = b as Record<string, unknown>;
	if (typeof o.text === "string") return o.text;
	if (typeof o.thinking === "string") return o.thinking;
	if (o.type === "toolCall") return `[tool ${String(o.name ?? "")} ${JSON.stringify(o.arguments ?? {})}]`;
	if (Array.isArray(o.content)) return o.content.map(blockText).join(" ");
	if (typeof o.content === "string") return o.content;
	return "";
}

/** Extract a human-readable role + text from a parsed session entry. */
function entryText(entry: Record<string, unknown>): { role: string; text: string; ts: number | string | null } {
	const m = (entry.message as Record<string, unknown>) ?? entry;
	const ts = (entry.timestamp ?? m.timestamp ?? null) as number | string | null;
	const role =
		entry.type === "custom_message" || entry.type === "custom"
			? `custom:${String(entry.customType ?? m.customType ?? "")}`
			: String(m.role ?? entry.role ?? entry.type ?? "?");

	const parts: string[] = [];
	const content = m.content ?? entry.content;
	if (typeof content === "string") parts.push(content);
	else if (Array.isArray(content)) parts.push(content.map(blockText).join("\n"));
	if (typeof m.summary === "string") parts.push(m.summary);
	if (typeof m.command === "string" || typeof m.output === "string") {
		parts.push(`$ ${String(m.command ?? "")}\n${String(m.output ?? "")}`);
	}
	const text = parts.filter(Boolean).join("\n").trim();
	return { role, text, ts };
}

function makeSnippet(text: string, idx: number, query: number): string {
	const start = Math.max(0, idx - 100);
	const end = Math.min(text.length, idx + query + 100);
	return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

/**
 * Search every *.jsonl in `dir` (newest file first) for `query` (case-insensitive
 * substring). Streams line-by-line so a large session log is never read fully into
 * memory, and stops as soon as `limit` matches are found.
 */
export async function searchTranscripts(
	dir: string,
	query: string,
	opts: {
		limit?: number;
		excludeFile?: string;
		hiddenCustomTypes?: string[];
		/**
		 * search only sessions whose header `cwd` is this one. For a folder that is not the cwd's own
		 * (a custom `sessionDir`, which Pi keeps flat for every project), as Pi's `SessionManager.list` filters it.
		 */
		onlyCwd?: string;
	} = {},
): Promise<TranscriptSearchResult> {
	// Custom messages never sent to the model (PENpi 0.4's briefing messages in resumed sessions): their text is
	// Penfield memory, which must not come back as tool output outside the fence.
	const hidden = new Set(opts.hiddenCustomTypes ?? [BRIEFING_CUSTOM_TYPE]);
	const limit = opts.limit ?? 10;
	const trimmedQuery = query.trim();
	const q = trimmedQuery.toLowerCase();
	const matches: TranscriptMatch[] = [];
	let filesSearched = 0;
	let truncated = false;
	if (!q) return { matches, filesSearched, dir, truncated };

	let files: string[];
	try {
		files = readdirSync(dir)
			.filter((f) => f.endsWith(".jsonl") && f !== opts.excludeFile)
			.map((f) => ({ f, m: safeMtime(resolve(dir, f)) }))
			.sort((a, b) => b.m - a.m)
			.map((x) => x.f);
	} catch {
		return { matches, filesSearched: 0, dir, truncated: false };
	}

	for (const file of files) {
		if (matches.length >= limit) {
			truncated = true;
			break;
		}
		filesSearched++;
		const stream = createReadStream(resolve(dir, file), "utf8");
		// With onlyCwd, the first line (the session header) decides whether this file is read at all.
		let checked = opts.onlyCwd === undefined;
		let skipped = false;
		try {
			const rl = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
			for await (const line of rl) {
				if (!checked) {
					if (!line.trim()) continue;
					checked = true;
					if (!headerMatches(line, opts.onlyCwd as string)) {
						skipped = true;
						break;
					}
				}
				if (matches.length >= limit) {
					truncated = true;
					break; // closes the readline iterator + stops reading this file
				}
				if (!line.trim()) continue;
				let entry: Record<string, unknown>;
				try {
					entry = JSON.parse(line) as Record<string, unknown>;
				} catch {
					continue;
				}
				// Only search conversation entries; skip session headers, state entries (custom),
				// compaction entries (which can carry systemMessage / <penpi-memory>), usage, and metadata.
				if (entry.type !== "message" && entry.type !== "custom_message" && entry.type !== "branch_summary")
					continue;
				if (entry.type === "custom_message" && hidden.has(String(entry.customType ?? ""))) continue;
				if (entry.type === "message") {
					const msg = entry.message as { role?: string; excludeFromContext?: boolean } | undefined;
					if (msg?.role === "bashExecution" && msg.excludeFromContext) continue;
				}
				const { role, text, ts } = entryText(entry);
				// System entries are operator and harness instructions, not conversation memory.
				if (role === "system" || !text) continue;
				const idx = text.toLowerCase().indexOf(q);
				if (idx >= 0)
					matches.push({ file, timestamp: ts, role, snippet: makeSnippet(text, idx, trimmedQuery.length) });
			}
		} catch {
			// unreadable file — skip
		} finally {
			stream.destroy();
		}
		// Another project's session (or one with no header) was not searched.
		if (!checked || skipped) filesSearched--;
	}
	return { matches, filesSearched, dir, truncated };
}

/** Whether a session file's first line is a header whose `cwd` resolves to `cwd` (Pi's sessionCwdMatches). */
function headerMatches(line: string, cwd: string): boolean {
	try {
		const header = JSON.parse(line) as { type?: unknown; cwd?: unknown };
		return (
			header.type === "session" &&
			typeof header.cwd === "string" &&
			header.cwd !== "" &&
			resolve(header.cwd) === resolve(cwd)
		);
	} catch {
		return false;
	}
}

function safeMtime(p: string): number {
	try {
		return statSync(p).mtimeMs;
	} catch {
		return 0;
	}
}
