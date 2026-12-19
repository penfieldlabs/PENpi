import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import penpiT1T3Only from "./t1t3-only.ts";

describe("t1t3-only entrypoint", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	function createFakePi() {
		const tools = new Map<string, any>();
		const commands = new Map<string, any>();
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const flags = new Map<string, any>();
		const pi = {
			registerTool: (t: any) => tools.set(t.name, t),
			registerCommand: (name: string, cmd: any) => commands.set(name, cmd),
			registerFlag: (name: string, spec: any) => flags.set(name, spec),
			getFlag: () => undefined,
			on: (event: string, fn: (...args: any[]) => any) => {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
			appendEntry: () => {},
		};
		return { pi, tools, commands, handlers, flags };
	}

	it("registers context engine + Penfield-neutral search_transcript with zero Penfield hooks or MCP tools", () => {
		const { pi, tools, commands, flags } = createFakePi();
		penpiT1T3Only(pi as never);

		const names = [...tools.keys()].sort();
		expect(names).toContain("search_transcript");
		expect(names).toContain("context_search");
		expect(names).toContain("context_recall");
		expect(names.some((n) => /penfield|mcp/i.test(n))).toBe(false);
		expect(commands.has("penpi")).toBe(true);
		expect(commands.has("mcp")).toBe(false);
		expect(flags.size).toBe(0);

		const searchTool = tools.get("search_transcript");
		expect(searchTool.description).not.toMatch(/penfield/i);
		expect((searchTool.promptGuidelines ?? []).join("\n")).not.toMatch(/penfield/i);
	});

	it("retrieves an S1 canary across sessions in a shared sessionsDir with identical cwd", async () => {
		const root = mkdtempSync(join(tmpdir(), "penpi-t1t3-test-"));
		tempDirs.push(root);
		const sessionsDir = join(root, "sessions");
		const projectCwd = join(root, "project");
		const otherCwd = join(root, "other-project");
		mkdirSync(sessionsDir, { recursive: true });
		mkdirSync(projectCwd, { recursive: true });
		mkdirSync(otherCwd, { recursive: true });

		const canary = "S1_CANARY_TOKEN_ALPHA_9482";
		// Session 1 in the same project cwd.
		writeFileSync(
			join(sessionsDir, "2026-12-19T10-00-00_s1.jsonl"),
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s1",
					timestamp: "2026-12-19T10:00:00Z",
					cwd: projectCwd,
				}),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-12-19T10:00:01Z",
					message: { role: "user", content: `Remember canary ${canary} for session 2.`, timestamp: 1700000000000 },
				}),
			].join("\n")}\n`,
		);
		// Unrelated project session in the same shared sessionsDir must be filtered out by onlyCwd.
		writeFileSync(
			join(sessionsDir, "2026-12-19T10-05-00_other.jsonl"),
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s-other",
					timestamp: "2026-12-19T10:05:00Z",
					cwd: otherCwd,
				}),
				JSON.stringify({
					type: "message",
					id: "m-other",
					parentId: null,
					timestamp: "2026-12-19T10:05:01Z",
					message: { role: "user", content: `Other project canary ${canary}`, timestamp: 1700000005000 },
				}),
			].join("\n")}\n`,
		);

		const { pi, tools } = createFakePi();
		penpiT1T3Only(pi as never);

		const searchTool = tools.get("search_transcript");
		const result = await searchTool.execute("call-1", { query: canary }, undefined, undefined, {
			cwd: projectCwd,
			sessionManager: { getSessionDir: () => sessionsDir },
		});
		const text = result.content[0].text;
		expect(text).toContain("1 match(es)");
		expect(text).toContain(canary);
		expect(text).toContain("2026-12-19T10-00-00_s1.jsonl");
		expect(text).not.toContain("2026-12-19T10-05-00_other.jsonl");
	});
});
