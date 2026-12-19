import { describe, expect, it } from "vitest";
import { getClientIdentity, getGoogleAiUltraClient } from "../src/core/client-identity.ts";

describe("getGoogleAiUltraClient (fork policy opt-in)", () => {
	it("returns undefined when unset, partial, or whitespace-only", () => {
		expect(getGoogleAiUltraClient({})).toBeUndefined();
		expect(getGoogleAiUltraClient({ PENPI_GOOGLE_AI_ULTRA_CLIENT_ID: "id-only" })).toBeUndefined();
		expect(getGoogleAiUltraClient({ PENPI_GOOGLE_AI_ULTRA_CLIENT_SECRET: "secret-only" })).toBeUndefined();
		expect(
			getGoogleAiUltraClient({
				PENPI_GOOGLE_AI_ULTRA_CLIENT_ID: "   ",
				PENPI_GOOGLE_AI_ULTRA_CLIENT_SECRET: "valid-secret",
			}),
		).toBeUndefined();
		expect(
			getGoogleAiUltraClient({
				PENPI_GOOGLE_AI_ULTRA_CLIENT_ID: "valid-id",
				PENPI_GOOGLE_AI_ULTRA_CLIENT_SECRET: "\t\n ",
			}),
		).toBeUndefined();
	});

	it("returns trimmed clientId and clientSecret when both env vars are set", () => {
		expect(
			getGoogleAiUltraClient({
				PENPI_GOOGLE_AI_ULTRA_CLIENT_ID: "  my-client-id  ",
				PENPI_GOOGLE_AI_ULTRA_CLIENT_SECRET: "  my-client-secret\n",
			}),
		).toEqual({
			clientId: "my-client-id",
			clientSecret: "my-client-secret",
		});
	});

	it("preserves getClientIdentity()", () => {
		const id = getClientIdentity();
		expect(id.userAgent).toBe("detailed");
		expect(typeof id.version).toBe("string");
		expect(id.version?.length ?? 0).toBeGreaterThan(0);
	});
});
