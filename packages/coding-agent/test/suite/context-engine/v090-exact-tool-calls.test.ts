/**
 * 0.9.0: tool calls on a tokenizer's exact path (detector.ts EXACT_CALL_SHARE). The engine counts a tool call as it
 * sends it, JSON; a server renders it through its template, and GLM's writes string values raw. So a file write's
 * escapes (`\n`, `\"`) count more than the server sees, and an honest append that writes a file reads short. An append
 * whose calls weigh more than a tenth of it is a fallback sample; the other appends stay exact, so a truncating
 * provider is still detected.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { HF_DIR, verifiedHfFile, verifiedRequire } from "../context-engine-e2/tokenizer-cache.ts";
import { type ExactSession, endExactSessions, exactReady, exactSession } from "./exact-session.ts";
import { finalTurn, syntheticText, toolTurn } from "./helpers.ts";
import { o200kTokens } from "./tokenizers.ts";

const GLM_FILE = join(HF_DIR, "tokenizer.json");
const GLM_SHA = "19e773648cb4e65de8660ea6365e10acca112d42a854923df93db4a6f333a82d";

let glm: ((text: string) => number) | undefined;
function glmTokens(text: string): number {
	if (!glm) {
		const { Tokenizer } = verifiedRequire()("@huggingface/tokenizers") as {
			Tokenizer: new (
				json: unknown,
				config: unknown,
			) => { encode(text: string, options: { add_special_tokens: boolean }): { ids: number[] } };
		};
		const encoder = new Tokenizer(JSON.parse(verifiedHfFile("tokenizer.json").toString("utf8")), {});
		glm = (t) => encoder.encode(t, { add_special_tokens: false }).ids.length;
	}
	return glm(text);
}

/** A server that renders a call's string values raw, as GLM's template does: JSON's escapes undone. */
const raw = (text: string) =>
	text.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\");

/** Escape-heavy source, as a file write carries it: quotes, tabs and a line break every line. */
function code(lines: number, seed: number): string {
	const out: string[] = [];
	for (let i = 0; i < lines; i++)
		out.push(
			`\tif (opts["key${(seed * 31 + i) % 97}"] !== "v${i}") log(\`row \${i}: "\${name}" -> \\"${i}\\"\`, { at: "${seed}.${i}" });`,
		);
	return out.join("\n");
}

function writeExtension(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "write",
		label: "write",
		description: "Write a file.",
		parameters: Type.Object({ path: Type.String(), content: Type.String() }),
		execute: async (_id, { path, content }) => ({
			content: [{ type: "text", text: `Wrote ${content.length} characters to ${path}.` }],
			details: {},
		}),
	});
}

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function session(
	entry: "glm5" | "o200k",
	sim: Record<string, unknown> = {},
	options: { count?: (text: string) => number; tools?: Array<(pi: ExtensionAPI) => void> } = {},
): Promise<ExactSession> {
	const dir = mkdtempSync(join(tmpdir(), "exact-calls-"));
	dirs.push(dir);
	if (entry === "glm5") {
		mkdirSync(dir, { recursive: true });
		copyFileSync(GLM_FILE, join(dir, GLM_SHA));
	}
	const count = entry === "glm5" ? glmTokens : o200kTokens;
	const s = await exactSession("srv-writes", {
		window: 200_000,
		count: options.count ?? ((text) => count(raw(text))),
		tools: [writeExtension, ...(options.tools ?? [])],
		engine: {
			env: { PENPI_TOKENIZER: "local" },
			tokenizerCacheDir: dir,
			exactModels: { "faux/srv-writes": { entry, reasoning: "keep" } },
		},
		sim,
	});
	await exactReady(s);
	return s;
}

/** One prompt: a read-like turn, a file write of escape-heavy code, another read-like turn. */
async function writes(s: ExactSession, seed: number): Promise<void> {
	s.model.push(toolTurn(1_500, seed * 10));
	s.model.push(() =>
		fauxAssistantMessage(
			[
				fauxText(`Writing file ${seed}.`),
				fauxToolCall("write", { path: `src/f${seed}.ts`, content: code(60, seed) }, { id: `write-${seed}` }),
			],
			{ stopReason: "toolUse" },
		),
	);
	s.model.push(toolTurn(1_800, seed * 10 + 1));
	s.model.push(finalTurn(`done ${seed}`));
	await s.harness.session.prompt(`Task ${seed}: ${syntheticText(200, seed)}`);
}

const evidence = (s: ExactSession) => s.lines.filter((l) => l.includes("silent truncation"));

for (const entry of ["glm5", "o200k"] as const)
	describe.skipIf(entry === "glm5" && !existsSync(GLM_FILE))(`0.9.0: file writes on the exact path (${entry})`, () => {
		afterEach(endExactSessions);

		it("an honest session that writes escape-heavy files: the writes skip exact growth, and nothing is evidence", async () => {
			const s = await session(entry);
			for (let i = 1; i <= 6; i++) await writes(s, i);
			expect(s.lines.some((l) => l.includes("exactness gate set"))).toBe(true);
			expect(evidence(s)).toEqual([]);
			expect(s.lines.some((l) => l.includes("exact growth not judged: tool calls of"))).toBe(true);
		});

		it("a provider that drops messages, in the same session: still detected", async () => {
			const s = await session(entry, { silentLimit: 14_000, silentReport: "remainder" });
			for (let i = 1; i <= 8; i++) await writes(s, i);
			expect(s.sim.calls.some((c) => c.truncatedInput)).toBe(true);
			expect(s.lines.some((l) => l.includes("silent truncation:"))).toBe(true);
		});

		it("a server that keeps only its limit, from a request that ends on a write: the absolute bound takes that sample", async () => {
			// From the third write on, a server that keeps the end of the request and reports what it kept (a front cut),
			// below the request's text count: the bound's case. A shallower cut there is caught at the same sample by the
			// fallback rules' growth, since the sample skips exact growth.
			let writesSeen = 0;
			let cutAt = -1;
			const s = await session(entry, {
				payload: (context: { messages: Array<{ role: string; toolName?: string }> }) => ({
					endsOnWrite:
						context.messages.at(-1)?.role === "toolResult" && context.messages.at(-1)?.toolName === "write",
				}),
				servedBy: (index: number) => {
					const call = s.sim.calls[index];
					if (call.payload.endsOnWrite && ++writesSeen === 3) cutAt = index;
					return cutAt >= 0 && index >= cutAt ? { holds: Math.floor(call.promptTokens * 0.15) } : {};
				},
			});
			for (let i = 1; i <= 4; i++) await writes(s, i);
			expect(cutAt).toBeGreaterThan(0);
			const first = s.lines.findIndex((l) => l.includes("silent truncation evidence"));
			expect(s.lines[first]).toContain("under the request's exact text count");
			// The same sample skipped exact growth: its line comes just before the evidence.
			expect(s.lines.slice(0, first).at(-1)).toContain("exact growth not judged: tool calls of");
		});
	});

/**
 * A provider that applies a tool-list change to the request's tools, as a real one does: a removed tool's whole
 * declaration leaves its count (the engine sees only the removal message, its name), and an added one joins it.
 */
function toolListCount(count: (text: string) => number) {
	const declared = new Map<string, number>();
	return (text: string) => {
		const lines = text.replace(/^system:/, "").split("\n");
		let n = 0;
		const rest: string[] = [];
		for (const line of lines) {
			const sign = line.startsWith("tool+:") ? 1 : line.startsWith("tool-:") ? -1 : 0;
			if (sign === 0) {
				rest.push(line);
				continue;
			}
			const name = (JSON.parse(line.slice(6)) as { name: string }).name;
			if (sign > 0) declared.set(name, count(line.slice(6)));
			n += sign * (declared.get(name) ?? 0);
		}
		return n + count(rest.join("\n"));
	};
}

describe("0.9.0: a change to the tool list on the exact path", () => {
	afterEach(endExactSessions);

	it("an honest session that removes a tool twice: those appends skip exact growth, and nothing is evidence", async () => {
		let api: ExtensionAPI | undefined;
		const lookup = (pi: ExtensionAPI) => {
			api = pi;
			pi.registerTool({
				name: "lookup",
				label: "lookup",
				description: `Look up a record. ${syntheticText(1_600, 7)}`,
				parameters: Type.Object({ id: Type.String(), fields: Type.Optional(Type.Array(Type.String())) }),
				execute: async () => ({ content: [{ type: "text", text: "found" }], details: {} }),
			});
		};
		const s = await session("o200k", {}, { count: toolListCount(o200kTokens), tools: [lookup] });
		const all = api!.getActiveTools();
		const without = all.filter((t) => t !== "lookup");
		for (let i = 1; i <= 3; i++) await writes(s, i);
		api!.setActiveTools(without);
		await writes(s, 4);
		api!.setActiveTools(all);
		await writes(s, 5);
		api!.setActiveTools(without);
		await writes(s, 6);
		expect(s.lines.some((l) => l.includes("exactness gate set"))).toBe(true);
		expect(evidence(s)).toEqual([]);
		expect(s.lines.some((l) => l.includes("exact growth not judged: a change to the tool list"))).toBe(true);
	});
});
