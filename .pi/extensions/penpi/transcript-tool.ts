/**
 * Shared Tier-3 `search_transcript` tool registration.
 * Used by both the full PENpi extension (`index.ts`, with Penfield hints)
 * and the Tier 1+3 entrypoint (`t1t3-only.ts`, Penfield-neutral).
 */
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BRIEFING_CUSTOM_TYPE } from "./config.ts";
import type { EngineHandle } from "./engine/index.ts";
import { searchTranscripts, sessionDirForCwd } from "./transcript-search.ts";

export interface RegisterSearchTranscriptOptions {
	/** Mention Penfield recall/search in the tool description and prompt guidelines (default true). */
	penfieldHint?: boolean;
}

export function registerSearchTranscript(
	pi: ExtensionAPI,
	engine?: Pick<EngineHandle, "options">,
	opts: RegisterSearchTranscriptOptions = {},
): void {
	const penfieldHint = opts.penfieldHint ?? true;
	const description = penfieldHint
		? "Search the verbatim transcripts of this project's Pi sessions (every session log, earlier sessions included) for text. " +
			"Use it for something said in an EARLIER session, or when Penfield recall/search comes up empty. " +
			"For what left your view in THIS session, use context_search (and context_recall to read it). Read-only."
		: "Search the verbatim transcripts of this project's Pi sessions (every session log, earlier sessions included) for text. " +
			"Use it for something said in an EARLIER session. " +
			"For what left your view in THIS session, use context_search (and context_recall to read it). Read-only.";
	const promptGuidelines = penfieldHint
		? [
				"For something from an earlier session that Penfield recall/search does not have, call search_transcript; for something earlier in this session, use context_search.",
			]
		: [
				"For something from an earlier session, call search_transcript; for something earlier in this session, use context_search.",
			];

	pi.registerTool({
		name: "search_transcript",
		label: "Search Transcript",
		description,
		promptSnippet: "search the transcripts of this project's earlier sessions (Tier-3 verbatim history)",
		promptGuidelines,
		parameters: Type.Object({
			query: Type.String({ description: "Case-insensitive text to find in past session transcripts." }),
			limit: Type.Optional(
				Type.Integer({ description: "Max matches to return (default 10).", default: 10, minimum: 1, maximum: 50 }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!params.query.trim()) {
				return {
					content: [{ type: "text", text: "Provide a non-empty search query for search_transcript." }],
					details: {},
				};
			}
			// the folder Pi itself writes this project's sessions to (sessionDir, --session-dir,
			// PI_CODING_AGENT_SESSION_DIR), not one rebuilt from the cwd; an in-memory session has none.
			const own = sessionDirForCwd(ctx.cwd);
			const dir = ctx.sessionManager.getSessionDir() || own;
			// Deliberately searches ALL session logs including the live one: after a cut the
			// messages that rolled out of the context window are in the CURRENT session's
			// transcript, which is precisely what Tier 3 exists to reach. (Cost: a query can
			// match its own tool call — an echo the model can recognise, not a reason to
			// hide the most relevant file.)
			const res = await searchTranscripts(dir, params.query, {
				limit: params.limit ?? 10,
				hiddenCustomTypes: [BRIEFING_CUSTOM_TYPE, ...(engine?.options.hiddenCustomTypes ?? [])],
				// a folder that is not this project's own holds other projects' sessions too.
				...(resolve(dir) === resolve(own) ? {} : { onlyCwd: ctx.cwd }),
			});
			if (res.matches.length === 0) {
				return {
					content: [
						{
							type: "text",
							text: `No transcript matches for "${params.query}" (searched ${res.filesSearched} session file(s) in ${res.dir}).`,
						},
					],
					details: {},
				};
			}
			const fmtTs = (t: number | string | null) => {
				if (t == null) return "";
				const ms = typeof t === "number" ? t : Date.parse(String(t));
				return Number.isFinite(ms) ? ` · ${new Date(ms).toISOString()}` : "";
			};
			const lines = res.matches.map((m) => `• [${m.file} · ${m.role}${fmtTs(m.timestamp)}]\n  ${m.snippet}`);
			const header = `${res.matches.length} match(es) for "${params.query}" across ${res.filesSearched} session file(s)${res.truncated ? " (truncated)" : ""}:`;
			return { content: [{ type: "text", text: [header, ...lines].join("\n") }], details: {} };
		},
	});
}
