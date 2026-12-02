import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { searchTranscripts, sessionDirForCwd } from "./transcript-search.ts";

function fixtureDir(files: Record<string, string[]>): string {
	const dir = mkdtempSync(join(tmpdir(), "penpi-tx-"));
	for (const [name, lines] of Object.entries(files)) writeFileSync(join(dir, name), lines.join("\n"));
	return dir;
}

const msg = (role: string, text: string, ts?: number) =>
	JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }], timestamp: ts } });

describe("sessionDirForCwd", () => {
	it("replicates pi's cwd encoding", () => {
		expect(sessionDirForCwd("/home/user/projects/demo-app", "/tmp/agent")).toBe(
			"/tmp/agent/sessions/--home-user-projects-demo-app--",
		);
	});
});

describe("searchTranscripts", () => {
	it("finds a case-insensitive match with role + snippet", async () => {
		const dir = fixtureDir({
			"a.jsonl": [msg("user", "the secret NEEDLE is in the haystack", 1000), msg("assistant", "unrelated reply")],
		});
		const r = await searchTranscripts(dir, "needle");
		expect(r.matches).toHaveLength(1);
		expect(r.matches[0].role).toBe("user");
		expect(r.matches[0].snippet.toLowerCase()).toContain("needle");
		expect(r.filesSearched).toBe(1);
	});

	it("searches custom_message entries, but not 0.4 briefing messages (memory, outside the fence)", async () => {
		const dir = fixtureDir({
			"a.jsonl": [
				JSON.stringify({
					type: "custom_message",
					customType: "penpi-briefing",
					content: "orientation payload from Penfield",
					timestamp: 5,
				}),
				JSON.stringify({ type: "custom_message", customType: "note", content: "orientation note", timestamp: 6 }),
			],
		});
		const r = await searchTranscripts(dir, "orientation");
		expect(r.matches.map((m) => m.role)).toEqual(["custom:note"]);
	});

	it("skips system entries", async () => {
		const dir = fixtureDir({
			"a.jsonl": [msg("system", "operator note mentioning NEEDLE"), msg("user", "a user line with needle")],
		});
		const r = await searchTranscripts(dir, "needle");
		expect(r.matches.map((m) => m.role)).toEqual(["user"]);
	});

	it("skips session headers and !!command bashExecution entries marked excludeFromContext", async () => {
		const dir = fixtureDir({
			"a.jsonl": [
				JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/tmp/SECRET_TOKEN_1", timestamp: 1 }),
				JSON.stringify({
					type: "message",
					message: {
						role: "bashExecution",
						command: "echo SECRET_TOKEN_1",
						output: "SECRET_TOKEN_1",
						excludeFromContext: true,
						timestamp: 2,
					},
				}),
				JSON.stringify({
					type: "message",
					message: {
						role: "bashExecution",
						command: "echo visible SECRET_TOKEN_1",
						output: "visible SECRET_TOKEN_1",
						excludeFromContext: false,
						timestamp: 3,
					},
				}),
			],
		});
		const r = await searchTranscripts(dir, "SECRET_TOKEN_1");
		expect(r.matches).toHaveLength(1);
		expect(r.matches[0].role).toBe("bashExecution");
		expect(r.matches[0].snippet).toContain("visible SECRET_TOKEN_1");
	});

	it("respects limit and flags truncation", async () => {
		const dir = fixtureDir({ "a.jsonl": Array.from({ length: 5 }, (_, i) => msg("user", `hit ${i} match`)) });
		const r = await searchTranscripts(dir, "match", { limit: 2 });
		expect(r.matches).toHaveLength(2);
		expect(r.truncated).toBe(true);
	});

	it("returns nothing for no match", async () => {
		const dir = fixtureDir({ "a.jsonl": [msg("user", "nothing here")] });
		expect((await searchTranscripts(dir, "zzz")).matches).toHaveLength(0);
	});

	it("skips malformed lines and missing dirs gracefully", async () => {
		const dir = fixtureDir({ "a.jsonl": ["not json", "", msg("user", "valid needle")] });
		expect((await searchTranscripts(dir, "needle")).matches).toHaveLength(1);
		expect((await searchTranscripts("/no/such/dir", "x")).matches).toHaveLength(0);
	});

	it("never leaks compaction systemMessage, private details, or base64 image payloads, and rejects blank queries", async () => {
		const dir = fixtureDir({
			"a.jsonl": [
				JSON.stringify({
					type: "compaction",
					summary: "",
					systemMessage: "<penpi-memory>SECRET_PENFIELD_MEMORY</penpi-memory>",
					timestamp: 1,
				}),
				JSON.stringify({
					type: "message",
					message: {
						role: "user",
						content: [{ type: "image", data: "BASE64_SECRET_PAYLOAD", mimeType: "image/png" }],
						details: { privateToken: "PRIVATE_DETAILS_TOKEN" },
						timestamp: 2,
					},
				}),
				JSON.stringify({ type: "usage", data: "USAGE_SECRET_TOKEN", timestamp: 3 }),
				msg("user", "normal visible message"),
			],
		});
		expect((await searchTranscripts(dir, "SECRET_PENFIELD_MEMORY")).matches).toHaveLength(0);
		expect((await searchTranscripts(dir, "BASE64_SECRET_PAYLOAD")).matches).toHaveLength(0);
		expect((await searchTranscripts(dir, "PRIVATE_DETAILS_TOKEN")).matches).toHaveLength(0);
		expect((await searchTranscripts(dir, "USAGE_SECRET_TOKEN")).matches).toHaveLength(0);
		expect((await searchTranscripts(dir, "   ")).matches).toHaveLength(0);
	});
});
