/**
 * 0.9.0: `/penpi doctor`'s counting line names the path: exact with the model's own tokenizer, exact with the provider's
 * count API, or the estimate and why; and whether detection judges exact counts yet (the exactness gate).
 */
import { afterEach, describe, expect, it } from "vitest";
import type { CountTarget } from "../../../../../.pi/extensions/penpi/engine/countapi.ts";
import { endExactSessions, exactReady, exactSession, prompt } from "./exact-session.ts";
import { anthropicPayload } from "./helpers.ts";
import { o200kTokens } from "./tokenizers.ts";

const CLAUDE: CountTarget = { kind: "claude", url: "https://count.invalid/v1/messages/count_tokens", headers: {} };
/** A count endpoint that answers every count (with a count the gate won't match). */
const answers = (async () => new Response(JSON.stringify({ input_tokens: 1 }), { status: 200 })) as typeof fetch;

async function doctor(model: string, options: Parameters<typeof exactSession>[1] = {}, ready = false): Promise<string> {
	const notices: string[] = [];
	const s = await exactSession(model, { ...options, notices });
	if (ready) await exactReady(s);
	for (let i = 1; i <= 3; i++) await prompt(s, [1_500, 2_200, 1_800], i);
	const before = notices.length;
	await s.harness.session.prompt("/penpi doctor");
	return (
		notices
			.slice(before)
			.join("\n")
			.split("\n")
			.find((l) => l.startsWith("counting: ")) ?? ""
	);
}

describe("0.9.0: the doctor's counting line", () => {
	afterEach(endExactSessions);

	it("the model's own tokenizer, and the gate once it sets", async () => {
		expect(await doctor("gpt-4o-test", { count: o200kTokens }, true)).toMatch(
			/^counting: exact, with the model's own tokenizer, o200k \(ratio [\d.]+ over \d+ samples\); detection on exact counts \(the exactness gate is set\)$/,
		);
	});

	it("the provider's count API, and the estimate when it is offline", async () => {
		const engine = { countApiTarget: () => CLAUDE, countApiFetch: answers };
		const sim = { responseDelayMs: 40, payload: anthropicPayload };
		expect(await doctor("claude-doctor", { engine, sim })).toBe(
			"counting: exact, with the provider's count API (Claude's count_tokens); detection on the estimate's rules until the exactness gate sets",
		);
		await endExactSessions();
		expect(await doctor("claude-doctor", { engine: { ...engine, env: { PI_OFFLINE: "1" } }, sim })).toBe(
			"counting: the estimate (Claude's count_tokens is off: offline)",
		);
	});

	it("the estimate, with its reason", async () => {
		expect(await doctor("claude-doctor", { engine: { countApi: "off" } })).toBe(
			"counting: the estimate (no public tokenizer)",
		);
	});
});
