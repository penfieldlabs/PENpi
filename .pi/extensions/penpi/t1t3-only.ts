/**
 * PENpi Tier 1 (context engine) + Tier 3 (`search_transcript`) entrypoint without Penfield memory or MCP:
 * `pi -e <repo>/.pi/extensions/penpi/t1t3-only.ts`. Installs the same context engine as `engine-only.ts` and
 * `index.ts`, plus the verbatim cross-session transcript search tool with Penfield-neutral instructions.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installPenpiEngine } from "./engine/entry.ts";
import { registerSearchTranscript } from "./transcript-tool.ts";

export default function penpiT1T3Only(pi: ExtensionAPI): void {
	const engine = installPenpiEngine(pi, { registerCommand: true });
	registerSearchTranscript(pi, engine, { penfieldHint: false });
}
