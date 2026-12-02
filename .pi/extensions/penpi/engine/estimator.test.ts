import { Tiktoken } from "js-tiktoken/lite";
import o200kRanks from "js-tiktoken/ranks/o200k_base";
import { describe, expect, it } from "vitest";
import { formatBashExecution, messageTokens, textTokens } from "./estimator.ts";

const ref = new Tiktoken(o200kRanks);

describe("estimator (o200k_base BPE)", () => {
	it("matches exact o200k_base across English, code, JSON, CJK, Cyrillic, and special-token text", () => {
		const samples = [
			"The quick brown fox jumps over the lazy dog.",
			`export function add(a: number, b: number): number {\n\treturn a + b;\n}\n`,
			JSON.stringify({ id: "entry_1", count: 42, items: ["alpha", "beta", "gamma"] }),
			"В чащах юга жил бы цитрус? Да, но фальшивый экземпляр!",
			"東京タワーは日本の象徴的な電波塔です。",
			"Text containing <|endoftext|> and <|endofprompt|> must not throw.",
		];
		for (const sample of samples) {
			expect(textTokens(sample)).toBe(ref.encode(sample, [], []).length);
		}
	});

	it("returns 0 for empty string and handles pathological 1 MB runs without stalling", () => {
		expect(textTokens("")).toBe(0);
		const start = performance.now();
		const aMillion = textTokens("a".repeat(1_000_000));
		const elapsed = performance.now() - start;
		expect(aMillion).toBeGreaterThan(10_000);
		expect(aMillion).toBeLessThan(200_000);
		expect(elapsed).toBeLessThan(250);

		const startDots = performance.now();
		const dots = textTokens(".".repeat(200_000));
		expect(dots).toBeGreaterThan(1_000);
		expect(dots).toBeLessThan(100_000);
		expect(performance.now() - startDots).toBeLessThan(250);
	});

	it("handles huge unspaced base64 blobs quickly and accurately", () => {
		const blob = Buffer.from(Array.from({ length: 60_000 }, (_, i) => (i * 37 + 13) & 0xff)).toString("base64");
		const start = performance.now();
		const counted = textTokens(blob);
		const elapsed = performance.now() - start;
		expect(counted).toBeGreaterThan(20_000);
		expect(counted).toBeLessThan(120_000);
		expect(elapsed).toBeLessThan(500);
	});

	it("prices bashExecution via formatBashExecution and returns 0 when excludeFromContext is true", () => {
		const msg = {
			role: "bashExecution" as const,
			command: "ls -la",
			output: "README.md\npackage.json",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 1,
		};
		expect(messageTokens(msg)).toBe(4 + textTokens(formatBashExecution(msg)));
		expect(messageTokens({ ...msg, excludeFromContext: true })).toBe(0);
	});
});
