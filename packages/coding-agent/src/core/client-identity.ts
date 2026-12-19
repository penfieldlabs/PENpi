import { type ClientIdentity, PI_ATTRIBUTION } from "@earendil-works/pi-ai";
import type { GoogleAiUltraClient } from "@earendil-works/pi-ai/providers/google-ai-ultra";
import { VERSION } from "../config.ts";

/**
 * PENpi does not reuse upstream pi's Google-approved OAuth client (see README.pi.md).
 * Users with their own Google Desktop OAuth client for the Google AI Ultra plan can opt in
 * via `PENPI_GOOGLE_AI_ULTRA_CLIENT_ID` and `PENPI_GOOGLE_AI_ULTRA_CLIENT_SECRET`.
 */
export function getGoogleAiUltraClient(env: NodeJS.ProcessEnv = process.env): GoogleAiUltraClient | undefined {
	const clientId = env.PENPI_GOOGLE_AI_ULTRA_CLIENT_ID?.trim();
	const clientSecret = env.PENPI_GOOGLE_AI_ULTRA_CLIENT_SECRET?.trim();
	if (!clientId || !clientSecret) return undefined;
	return { clientId, clientSecret };
}

/**
 * How pi's requests identify it to providers: a detailed `User-Agent` with pi's version, and attribution to pi as a
 * CLI agent.
 */
export function getClientIdentity(): ClientIdentity {
	return {
		userAgent: "detailed",
		version: VERSION,
		attribution: PI_ATTRIBUTION,
	};
}
