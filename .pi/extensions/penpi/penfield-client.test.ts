import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PenfieldConfig } from "./config.ts";
import {
	assertTrustedEndpoint,
	logoutStoredLogin,
	PENPI_VERSION,
	PenfieldClient,
	TokenManager,
	withTimeout,
} from "./penfield-client.ts";

// Mock the MCP SDK so connect()/callTool() can be tested without a live server.
const sdkState = vi.hoisted(() => ({
	connectError: undefined as Error | undefined,
	callError: undefined as Error | undefined,
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: class {
		async connect() {
			if (sdkState.connectError) throw sdkState.connectError;
		}
		async callTool() {
			if (sdkState.callError) throw sdkState.callError;
			return { content: [{ type: "text", text: '{"ok":true,"n":1}' }] };
		}
		async close() {}
	},
}));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
	StreamableHTTPClientTransport: class {},
}));

const cfg: PenfieldConfig = {
	env: "dev",
	mcpUrl: "https://mcp-dev.penfield.app/",
	apiBase: "https://api-dev.penfield.app",
	authBase: "https://auth-dev.penfield.app",
	authMode: "apiKey",
	apiKey: "tm_pf_test",
	tokenStorePath: "/tmp/penpi-test-tokens.json",
	scope: "read write offline_access",
};

function mockExchange(token = "jwt-1", expiresIn = 3600) {
	const fetchMock = vi.fn(async () => ({
		ok: true,
		json: async () => ({ data: { access_token: token, token_type: "Bearer", expires_in: expiresIn } }),
		text: async () => "",
	}));
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

beforeEach(() => {
	vi.unstubAllGlobals();
	sdkState.connectError = undefined;
	sdkState.callError = undefined;
});
afterEach(() => vi.unstubAllGlobals());

describe("withTimeout (fast-fail)", () => {
	it("resolves fast values", async () => {
		await expect(withTimeout(Promise.resolve(7), 1000, "x")).resolves.toBe(7);
	});
	it("rejects when the operation is too slow", async () => {
		await expect(withTimeout(new Promise(() => {}), 20, "slow op")).rejects.toThrow(/slow op timed out/);
	});
});

describe("Penfield request timeout", () => {
	afterEach(() => {
		delete process.env.PENPI_PENFIELD_TIMEOUT_MS;
	});
	it("aborts a hanging request via the timeout signal (never hangs)", async () => {
		process.env.PENPI_PENFIELD_TIMEOUT_MS = "30";
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_input: unknown, init: { signal?: AbortSignal }) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
					}),
			),
		);
		await expect(new TokenManager(cfg).getAccessToken()).rejects.toThrow();
	});
});

describe("TokenManager (apiKey mode)", () => {
	it("exchanges the API key for a JWT", async () => {
		mockExchange("jwt-abc");
		const tm = new TokenManager(cfg);
		expect(await tm.getAccessToken()).toBe("jwt-abc");
	});

	it("caches the token (no second exchange)", async () => {
		const fetchMock = mockExchange();
		const tm = new TokenManager(cfg);
		await tm.getAccessToken();
		await tm.getAccessToken();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("single-flights concurrent acquisitions", async () => {
		const fetchMock = mockExchange();
		const tm = new TokenManager(cfg);
		await Promise.all([tm.getAccessToken(), tm.getAccessToken(), tm.getAccessToken()]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("hasNonInteractiveAuth is true when an API key is present", () => {
		expect(new TokenManager(cfg).hasNonInteractiveAuth()).toBe(true);
	});

	it("throws a clear error on a failed exchange", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => "bad key" })),
		);
		await expect(new TokenManager(cfg).getAccessToken()).rejects.toThrow(/exchange failed: 401/);
	});
});

describe("TokenManager (deviceCode mode)", () => {
	const dc: PenfieldConfig = {
		...cfg,
		authMode: "deviceCode",
		apiKey: undefined,
		tokenStorePath: "/tmp/penpi-none.json",
	};

	it("hasNonInteractiveAuth is false with no stored token", () => {
		expect(new TokenManager(dc).hasNonInteractiveAuth()).toBe(false);
	});

	it("getAccessToken never starts a ceremony — throws to direct the user to /penpi login", async () => {
		await expect(new TokenManager(dc).getAccessToken()).rejects.toThrow(/device login required/i);
	});
});

describe("token refresh + OAuth discovery", () => {
	const STORE = "/tmp/penpi-refresh-test.json";
	const json = (obj: unknown) => ({
		ok: true,
		status: 200,
		json: async () => obj,
		text: async () => JSON.stringify(obj),
	});
	afterEach(() => {
		try {
			rmSync(STORE);
		} catch {}
	});

	it("discovers endpoints (RFC 9728→8414), refreshes, and preserves the stored refresh token when omitted", async () => {
		writeFileSync(
			STORE,
			JSON.stringify({
				accessToken: "old",
				expiresAt: Date.now() - 1000,
				refreshToken: "stored-refresh",
				clientId: "cid",
			}),
		);
		const seen: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: unknown) => {
				const u = String(url);
				seen.push(u);
				if (u.includes("oauth-protected-resource"))
					return json({ authorization_servers: ["https://auth-dev.penfield.app"] });
				if (u.includes("oauth-authorization-server"))
					return json({
						device_authorization_endpoint: "https://auth-dev.penfield.app/device",
						token_endpoint: "https://auth-dev.penfield.app/token",
						registration_endpoint: "https://auth-dev.penfield.app/register",
					});
				if (u.includes("/token")) return json({ access_token: "new-access", expires_in: 3600 }); // NO refresh_token
				return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
			}),
		);

		const tm = new TokenManager({ ...cfg, authMode: "deviceCode", apiKey: undefined, tokenStorePath: STORE });
		const tok = await tm.getAccessToken();

		expect(tok).toBe("new-access");
		expect(seen.some((u) => u.includes("oauth-protected-resource"))).toBe(true);
		expect(seen.some((u) => u.includes("oauth-authorization-server"))).toBe(true);
		// Review finding #1: a refresh response without refresh_token must NOT null the stored one.
		const persisted = JSON.parse(readFileSync(STORE, "utf8"));
		expect(persisted.refreshToken).toBe("stored-refresh");
		expect(persisted.accessToken).toBe("new-access");
	});
});

describe("device login (0.6.1)", () => {
	const STORE = "/tmp/penpi-device-login-test.json";
	afterEach(() => rmSync(STORE, { force: true }));

	for (const error of ["invalid_grant", "expired_token"])
		it(`a code that expired before approval (${error}) says so and to run /penpi login again`, async () => {
			const json = (status: number, obj: unknown) => ({
				ok: status < 400,
				status,
				json: async () => obj,
				text: async () => JSON.stringify(obj),
			});
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: unknown) => {
					const u = String(url);
					if (u.includes("oauth-protected-resource"))
						return json(200, { authorization_servers: ["https://auth-dev.penfield.app"] });
					if (u.includes("oauth-authorization-server"))
						return json(200, {
							device_authorization_endpoint: "https://auth-dev.penfield.app/device",
							token_endpoint: "https://auth-dev.penfield.app/token",
						});
					if (u.endsWith("/device"))
						return json(200, {
							device_code: "d",
							user_code: "U",
							verification_uri: "https://x",
							expires_in: 600,
							interval: 0.01,
						});
					return json(400, { error }); // Penfield answers an expired device code with invalid_grant
				}),
			);
			const tm = new TokenManager({
				...cfg,
				authMode: "deviceCode",
				apiKey: undefined,
				clientId: "cid",
				tokenStorePath: STORE,
			});
			await expect(tm.login()).rejects.toThrow(
				"the Penfield login code expired before it was approved — run /penpi login again",
			);
		});
});

describe("PenfieldClient connect + callTool (SDK mocked)", () => {
	it("connects, parses a JSON tool result, and disconnects", async () => {
		const c = new PenfieldClient({ ...cfg });
		await c.connect();
		expect(c.connected).toBe(true);
		const r = await c.callTool("recall", { query: "x" });
		expect(r.isError).toBe(false);
		expect(r.data).toEqual({ ok: true, n: 1 });
		await c.disconnect();
		expect(c.connected).toBe(false);
	});

	it("does not report connected after connect fails", async () => {
		sdkState.connectError = new Error("401 unauthorized");
		const c = new PenfieldClient({ ...cfg });
		await expect(c.connect()).rejects.toThrow(/401/);
		expect(c.connected).toBe(false);
	});

	it("clears connected state after an established connection fails", async () => {
		const c = new PenfieldClient({ ...cfg });
		await c.connect();
		sdkState.callError = new Error("transport failed");
		await expect(c.callTool("recall")).rejects.toThrow(/transport failed/);
		expect(c.connected).toBe(false);
	});
});

describe("assertTrustedEndpoint", () => {
	const ALLOWED = new Set(["https://auth.penfield.app"]);

	it("rejects an endpoint on another host", () => {
		// A compromised discovery document must not be able to redirect refresh tokens.
		expect(() => assertTrustedEndpoint("https://evil.com/token", "token_endpoint", ALLOWED)).toThrow(
			/untrusted origin/,
		);
	});

	it("rejects non-https and lookalike hosts, accepts the configured origin", () => {
		expect(() => assertTrustedEndpoint("http://auth.penfield.app/token", "token_endpoint", ALLOWED)).toThrow(
			/non-https/,
		);
		expect(() => assertTrustedEndpoint("https://penfield.app.evil.com/token", "token_endpoint", ALLOWED)).toThrow(
			/untrusted origin/,
		);
		expect(() => assertTrustedEndpoint("https://auth.penfield.app/token", "token_endpoint", ALLOWED)).not.toThrow();
	});
});

describe("PENPI_VERSION", () => {
	it("matches the extension's declared package version", async () => {
		const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
		expect(PENPI_VERSION).toBe(pkg.version);
	});
});

describe("TokenManager cross-account switch detection", () => {
	const makeJwt = (sub: string) =>
		`${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.sig`;

	it("fails closed when another session overwrites the token store with a different account", async () => {
		const dir = mkdtempSync(join(tmpdir(), "penpi-acct-switch-"));
		const store = join(dir, "tokens.json");
		const future = Date.now() + 3_600_000;
		const tokenA = makeJwt("user-account-a");
		const tokenB = makeJwt("user-account-b");
		try {
			writeFileSync(store, JSON.stringify({ clientId: "c1", accessToken: tokenA, expiresAt: future }), {
				mode: 0o600,
			});
			const tm = new TokenManager({
				env: "prod",
				apiBase: "https://api.penfield.app",
				mcpUrl: "https://mcp.penfield.app/mcp",
				authBase: "https://auth.penfield.app",
				authMode: "deviceCode",
				scope: "openid",
				tokenStorePath: store,
			});
			expect(await tm.getAccessToken()).toBe(tokenA);
			expect(tm.hasNonInteractiveAuth()).toBe(true);
			// Another session logs in as account B and overwrites the token store.
			writeFileSync(store, JSON.stringify({ clientId: "c2", accessToken: tokenB, expiresAt: future }), {
				mode: 0o600,
			});
			await expect(tm.getAccessToken()).rejects.toThrow(/account changed/i);
			expect(tm.hasNonInteractiveAuth()).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("non-login refresh persist refuses to overwrite a fresh Account B token store on disk", async () => {
		const dir = mkdtempSync(join(tmpdir(), "penpi-persist-race-"));
		const store = join(dir, "tokens.json");
		const tokenA = makeJwt("user-account-a");
		const tokenARefreshed = makeJwt("user-account-a");
		const tokenB = makeJwt("user-account-b");
		const future = Date.now() + 3_600_000;
		try {
			// Seed expired access token + refresh token for Account A.
			writeFileSync(
				store,
				JSON.stringify({
					clientId: "c1",
					accessToken: tokenA,
					refreshToken: "rt-a",
					expiresAt: Date.now() - 10_000,
				}),
				{ mode: 0o600 },
			);
			const tm = new TokenManager({
				env: "prod",
				apiBase: "https://api.penfield.app",
				mcpUrl: "https://mcp.penfield.app/mcp",
				authBase: "https://auth.penfield.app",
				authMode: "deviceCode",
				scope: "openid",
				tokenStorePath: store,
			});
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: unknown) => {
					const u = String(url);
					if (u.includes("oauth-protected-resource")) {
						return { ok: true, json: async () => ({ authorization_servers: ["https://auth.penfield.app"] }) };
					}
					if (u.includes("oauth-authorization-server")) {
						return {
							ok: true,
							json: async () => ({
								token_endpoint: "https://auth.penfield.app/oauth/token",
								device_authorization_endpoint: "https://auth.penfield.app/oauth/device",
							}),
						};
					}
					// While Account A's refresh is in flight, another session logs in as Account B on disk.
					writeFileSync(
						store,
						JSON.stringify({
							clientId: "c2",
							accessToken: tokenB,
							refreshToken: "rt-b",
							expiresAt: future,
						}),
						{ mode: 0o600 },
					);
					return {
						ok: true,
						json: async () => ({
							access_token: tokenARefreshed,
							refresh_token: "rt-a-2",
							expires_in: 3600,
						}),
					};
				}),
			);
			await expect(tm.getAccessToken()).rejects.toThrow(/account changed/i);
			// Disk store must still hold Account B's tokens untouched.
			const onDisk = JSON.parse(readFileSync(store, "utf8"));
			expect(onDisk.clientId).toBe("c2");
			expect(onDisk.accessToken).toBe(tokenB);
			expect(onDisk.refreshToken).toBe("rt-b");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("pollForToken acquires the refresh lock before persisting a new login", async () => {
		const dir = mkdtempSync(join(tmpdir(), "penpi-login-lock-"));
		const store = join(dir, "tokens.json");
		const lockPath = `${store}.lock`;
		const tokenNew = makeJwt("user-new");
		try {
			// Hold a live lock for this process so pollForToken() must wait until it is released.
			writeFileSync(lockPath, String(process.pid), { mode: 0o600, flag: "wx" });
			const tm = new TokenManager({
				env: "prod",
				apiBase: "https://api.penfield.app",
				mcpUrl: "https://mcp.penfield.app/mcp",
				authBase: "https://auth.penfield.app",
				authMode: "deviceCode",
				scope: "openid",
				clientId: "cid-login",
				tokenStorePath: store,
			});
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: unknown) => {
					const u = String(url);
					if (u.includes("oauth-protected-resource")) {
						return { ok: true, json: async () => ({ authorization_servers: ["https://auth.penfield.app"] }) };
					}
					if (u.includes("oauth-authorization-server")) {
						return {
							ok: true,
							json: async () => ({
								token_endpoint: "https://auth.penfield.app/oauth/token",
								device_authorization_endpoint: "https://auth.penfield.app/oauth/device",
							}),
						};
					}
					if (u.includes("/device")) {
						return {
							ok: true,
							json: async () => ({
								device_code: "dev-1",
								user_code: "ABCD-1234",
								verification_uri: "https://auth.penfield.app/verify",
								expires_in: 60,
								interval: 0.01,
							}),
						};
					}
					return {
						ok: true,
						json: async () => ({
							access_token: tokenNew,
							refresh_token: "rt-new",
							expires_in: 3600,
						}),
					};
				}),
			);
			const loginPromise = tm.login();
			// Wait past the poll interval while still holding the lock: store must NOT exist yet.
			await new Promise((r) => setTimeout(r, 120));
			expect(existsSync(store)).toBe(false);
			// Release the lock: login must now finish and persist the store.
			rmSync(lockPath, { force: true });
			expect(await loginPromise).toBe(tokenNew);
			expect(JSON.parse(readFileSync(store, "utf8")).accessToken).toBe(tokenNew);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("treats sub or clientId disappearance as ACCOUNT_CHANGED", async () => {
		const dir = mkdtempSync(join(tmpdir(), "penpi-sub-drop-"));
		const store = join(dir, "tokens.json");
		const future = Date.now() + 3_600_000;
		const tokenA = makeJwt("user-account-a");
		try {
			writeFileSync(store, JSON.stringify({ clientId: "c1", accessToken: tokenA, expiresAt: future }), {
				mode: 0o600,
			});
			const tm = new TokenManager({
				env: "prod",
				apiBase: "https://api.penfield.app",
				mcpUrl: "https://mcp.penfield.app/mcp",
				authBase: "https://auth.penfield.app",
				authMode: "deviceCode",
				scope: "openid",
				tokenStorePath: store,
			});
			expect(await tm.getAccessToken()).toBe(tokenA);
			// Replace with an opaque (non-JWT) access token lacking `sub` and `clientId`.
			writeFileSync(store, JSON.stringify({ accessToken: "opaque-token", expiresAt: future }), { mode: 0o600 });
			await expect(tm.getAccessToken()).rejects.toThrow(/account changed/i);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("logoutStoredLogin removes a symbolic-link token file without reading or revoking its target", async () => {
		const dir = mkdtempSync(join(tmpdir(), "penpi-logout-symlink-"));
		const target = join(dir, "secret.json");
		const link = join(dir, "tokens.json");
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		try {
			writeFileSync(
				target,
				JSON.stringify({ clientId: "c1", accessToken: "secret-tok", refreshToken: "secret-rt" }),
				{ mode: 0o600 },
			);
			symlinkSync(target, link);
			const res = await logoutStoredLogin({
				env: "prod",
				apiBase: "https://api.penfield.app",
				mcpUrl: "https://mcp.penfield.app/mcp",
				authBase: "https://auth.penfield.app",
				authMode: "deviceCode",
				scope: "openid",
				tokenStorePath: link,
			});
			expect(res).toEqual({ existed: true, revocation: { kind: "nothing" } });
			expect(fetchMock).not.toHaveBeenCalled();
			expect(existsSync(link)).toBe(false);
			expect(existsSync(target)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
