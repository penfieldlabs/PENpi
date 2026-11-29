import assert from "node:assert/strict";
import { test } from "node:test";
import { applyOfflineGuard, LIVE_PROVIDER_ENV_VARS } from "./vitest-offline-guard.ts";

test("applyOfflineGuard strips ambient provider keys unless PI_LIVE_E2E=1", () => {
	const env: NodeJS.ProcessEnv = {
		PATH: "/usr/bin",
		ANTHROPIC_API_KEY: "sk-ant-dummy",
		OPENAI_API_KEY: "sk-dummy",
		OPENROUTER_API_KEY: "sk-or-dummy",
		PENFIELD_JWT: "jwt-dummy",
		CUSTOM_KEEP: "yes",
	};
	applyOfflineGuard(env);
	for (const key of LIVE_PROVIDER_ENV_VARS) {
		assert.equal(env[key], undefined, `${key} should be stripped`);
	}
	assert.equal(env.PATH, "/usr/bin");
	assert.equal(env.CUSTOM_KEEP, "yes");
	assert.equal(env.PI_NO_LOCAL_LLM, "1");
	assert.equal(env.AWS_EC2_METADATA_DISABLED, "true");
	assert.equal(env.NPM_CONFIG_UPDATE_NOTIFIER, "false");
});

test("applyOfflineGuard preserves keys when PI_LIVE_E2E=1", () => {
	const env: NodeJS.ProcessEnv = {
		PI_LIVE_E2E: "1",
		ANTHROPIC_API_KEY: "sk-ant-live",
		OPENAI_API_KEY: "sk-live",
	};
	applyOfflineGuard(env);
	assert.equal(env.ANTHROPIC_API_KEY, "sk-ant-live");
	assert.equal(env.OPENAI_API_KEY, "sk-live");
});
