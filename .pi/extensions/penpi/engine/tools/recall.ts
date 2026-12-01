import type { ImageContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { EngineCore } from "../core.ts";
import { type Block, formatBashExecution, textOfContent, textTokens } from "../estimator.ts";
import { RECALL_TOOL, SEARCH_TOOL } from "../options.ts";
import { lookupReadable, pairToolResults } from "./search.ts";

export function installRecall(core: EngineCore): void {
	const { pi, opts } = core;

	pi.registerTool({
		name: RECALL_TOOL,
		label: "Context recall",
		description:
			"Read the verbatim content of a session entry by id (content shown truncated, images not shown, or messages that left the context window): text in pages, or one image by index.",
		parameters: Type.Object({
			entry: Type.String(),
			offset: Type.Optional(Type.Number()),
			limit: Type.Optional(Type.Number()),
			image: Type.Optional(Type.Number({ description: "Index of the content block holding the image." })),
		}),
		execute: async (_id, params, _signal, _onUpdate, ctx) => {
			const entry = ctx.sessionManager.getEntry(params.entry);
			// What search hides, recall refuses, with the error of a missing entry: the answer doesn't say it exists.
			if (!entry || !lookupReadable(entry, opts.hiddenCustomTypes))
				throw new Error(`No readable entry ${params.entry}`);
			const isBash = entry.type === "message" && (entry.message as { role?: string }).role === "bashExecution";
			const content =
				entry.type === "message"
					? isBash
						? formatBashExecution(entry.message as Parameters<typeof formatBashExecution>[0])
						: (entry.message as { content?: unknown }).content
					: entry.type === "custom_message"
						? entry.content
						: entry.type === "branch_summary"
							? entry.summary
							: "";
			if (params.image !== undefined) {
				const block = Array.isArray(content) ? (content as Block[])[params.image] : undefined;
				if (!block || block.type !== "image")
					throw new Error(`Entry ${params.entry} has no image at index ${params.image}`);
				return {
					content: [
						{ type: "text", text: `[entry ${params.entry} image at index ${params.image}]` },
						block as ImageContent,
					],
					details: { entry: params.entry, image: params.image },
				};
			}
			const text = textOfContent(content);
			const limits = core.resolveLimits(ctx);
			const density = textTokens(text) / Math.max(1, text.length);
			const requestedLimit =
				typeof params.limit === "number" && Number.isFinite(params.limit)
					? Math.max(1, Math.floor(params.limit))
					: Number.POSITIVE_INFINITY;
			const maxPage = Math.max(
				1,
				Math.floor((core.maxUnitTokens(limits) * 0.9) / Math.max(density, 0.05) / core.ratioFor(limits.key)),
			);
			const page = Math.min(requestedLimit, maxPage);
			const offset =
				typeof params.offset === "number" && Number.isFinite(params.offset)
					? Math.max(0, Math.floor(params.offset))
					: 0;
			const slice = text.slice(offset, offset + page);
			// a tool call's entry holds only the call, e.g.
			// `read({"path":...})`, and the model took that for the whole answer. On the entry's last page, each call's
			// result follows: in full when it fits what is left of the page, else a line naming its entry to recall.
			// what is left is counted in tokens, each result at its own density (a result can be far denser
			// than its call), and the pointer lines count too; when not even a pointer fits, one line says how many more.
			const results: string[] = [];
			const shown: string[] = [];
			if (entry.type === "message" && offset + slice.length >= text.length && Array.isArray(content)) {
				const { resultOfBlock } = pairToolResults(ctx.sessionManager.getBranch());
				// Both the page's characters (what `limit` asks for) and its tokens.
				let roomChars = page - slice.length;
				let room = page * Math.max(density, 0.05) - textTokens(slice);
				let more = 0;
				(content as Block[]).forEach((block, index) => {
					if (block.type !== "toolCall") return;
					const resultId = resultOfBlock.get(`${params.entry}#${index}`);
					if (!resultId) return;
					if (more > 0) {
						more++;
						return;
					}
					const result = ctx.sessionManager.getEntry(resultId);
					// A paired result is a tool result; the check keeps the last page from ever reaching a hidden entry.
					if (!result || !lookupReadable(result, opts.hiddenCustomTypes)) return;
					const resultText =
						result?.type === "message" ? textOfContent((result.message as { content?: unknown }).content) : "";
					const inline = `[result of ${block.name}: entry ${resultId}, ${resultText.length} characters]\n${resultText}`;
					const pointer = `[result of ${block.name}: entry ${resultId}, ${resultText.length} characters; read it with ${RECALL_TOOL}({"entry":"${resultId}"})]`;
					const inlineTokens = textTokens(inline);
					const pointerTokens = textTokens(pointer);
					if (inlineTokens <= room && inline.length + 1 <= roomChars) {
						results.push(inline);
						room -= inlineTokens;
						roomChars -= inline.length + 1;
						shown.push(resultId);
					} else if (pointerTokens <= room && pointer.length + 1 <= roomChars) {
						results.push(pointer);
						room -= pointerTokens;
						roomChars -= pointer.length + 1;
					} else more = 1;
				});
				if (more > 0)
					results.push(
						`[${more} more result${more === 1 ? "" : "s"} of this entry's tool calls not shown: ${SEARCH_TOOL} names each call's result entry]`,
					);
			}
			return {
				content: [
					{
						type: "text",
						text: `[entry ${params.entry} characters ${offset}-${offset + slice.length} of ${text.length}]\n${slice}${results.length ? `\n${results.join("\n")}` : ""}`,
					},
				],
				details: {
					entry: params.entry,
					offset,
					length: slice.length,
					total: text.length,
					...(results.length ? { results: results.length, resultsShown: shown } : {}),
				},
			};
		},
	});
}
