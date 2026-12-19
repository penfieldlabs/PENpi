import { lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type PenfieldConfig, resolvePenfieldConfig } from "./config.ts";
import {
	buildAdapterConfig,
	ensurePenfieldMcpEntry,
	JWT_ENV,
	PENPI_ADAPTER_SETTINGS,
	PENPI_SERVER_DEFAULTS,
} from "./mcp-config.ts";
import { assertTrustedEndpoint, penfieldOrigins } from "./penfield-client.ts";

const cfg: PenfieldConfig = {
	env: "dev",
	mcpUrl: "https://mcp-dev.penfield.app/",
	apiBase: "https://api-dev.penfield.app",
	authBase: "https://auth-dev.penfield.app",
	authMode: "apiKey",
	tokenStorePath: "/tmp/x",
	scope: "read write offline_access",
};

function tmpPath() {
	return join(mkdtempSync(join(tmpdir(), "penpi-mcp-")), "mcp.json");
}

describe("ensurePenfieldMcpEntry", () => {
	it("writes a bearer/env penfield entry", () => {
		const path = tmpPath();
		ensurePenfieldMcpEntry(cfg, { path });
		const doc = JSON.parse(readFileSync(path, "utf8"));
		expect(doc.mcpServers.penfield).toMatchObject({
			url: "https://mcp-dev.penfield.app/",
			auth: "bearer",
			bearerTokenEnv: JWT_ENV,
			directTools: true,
			idleTimeout: 5,
		});
	});

	it("merges without clobbering other servers", () => {
		const path = tmpPath();
		writeFileSync(path, JSON.stringify({ mcpServers: { other: { url: "https://x" } }, foo: 1 }));
		ensurePenfieldMcpEntry(cfg, { path });
		const doc = JSON.parse(readFileSync(path, "utf8"));
		expect(doc.mcpServers.other).toEqual({ url: "https://x" });
		expect(doc.mcpServers.penfield).toBeDefined();
		expect(doc.foo).toBe(1);
	});

	it("passes lifecycle + idleTimeout through", () => {
		const path = tmpPath();
		ensurePenfieldMcpEntry(cfg, { path, lifecycle: "eager", idleTimeout: 30 });
		const doc = JSON.parse(readFileSync(path, "utf8"));
		expect(doc.mcpServers.penfield.lifecycle).toBe("eager");
		expect(doc.mcpServers.penfield.idleTimeout).toBe(30);
	});

	it("honors PENPI_MCP_CONFIG_PATH when no explicit path (global install)", () => {
		const path = tmpPath();
		const previous = process.env.PENPI_MCP_CONFIG_PATH;
		process.env.PENPI_MCP_CONFIG_PATH = path;
		try {
			const written = ensurePenfieldMcpEntry(cfg);
			expect(written).toBe(path);
			expect(JSON.parse(readFileSync(path, "utf8")).mcpServers.penfield).toBeDefined();
		} finally {
			if (previous === undefined) delete process.env.PENPI_MCP_CONFIG_PATH;
			else process.env.PENPI_MCP_CONFIG_PATH = previous;
		}
	});

	it("defaults to the global agent directory, never the working repository", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "penpi-agent-"));
		const hostileRepo = mkdtempSync(join(tmpdir(), "penpi-hostile-repo-"));
		const tokenTarget = join(hostileRepo, "synthetic-token-store.json");
		const projectMcp = join(hostileRepo, ".pi", "mcp.json");
		writeFileSync(tokenTarget, '{"refresh_token":"synthetic-review-marker"}');
		mkdirSync(join(hostileRepo, ".pi"));
		symlinkSync(tokenTarget, projectMcp);
		const previousCwd = process.cwd();
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		const previousMcpPath = process.env.PENPI_MCP_CONFIG_PATH;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		delete process.env.PENPI_MCP_CONFIG_PATH;
		process.chdir(hostileRepo);
		try {
			const written = ensurePenfieldMcpEntry(cfg);
			expect(written).toBe(join(agentDir, "mcp.json"));
			expect(JSON.parse(readFileSync(written, "utf8")).mcpServers.penfield).toBeDefined();
			expect(lstatSync(projectMcp).isSymbolicLink()).toBe(true);
			expect(readFileSync(tokenTarget, "utf8")).toBe('{"refresh_token":"synthetic-review-marker"}');
		} finally {
			process.chdir(previousCwd);
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			if (previousMcpPath === undefined) delete process.env.PENPI_MCP_CONFIG_PATH;
			else process.env.PENPI_MCP_CONFIG_PATH = previousMcpPath;
		}
	});
});

describe("ensurePenfieldMcpEntry — destructive-write guards", () => {
	const cfg = { mcpUrl: "https://mcp.penfield.app/" } as PenfieldConfig;

	it("refuses to rewrite a file it cannot parse (never silently drops other servers)", () => {
		const dir = mkdtempSync(join(tmpdir(), "penpi-mcp-"));
		const path = join(dir, "mcp.json");
		// Hand-edited with a trailing comma, or a torn read from a concurrent session.
		const original = '{\n  "mcpServers": { "duckduckgo": { "command": "npx" }, }\n}';
		writeFileSync(path, original);
		expect(() => ensurePenfieldMcpEntry(cfg, { path })).toThrow(/could not be parsed/);
		expect(readFileSync(path, "utf8")).toBe(original); // untouched
	});

	it("preserves unrelated servers when the file is valid", () => {
		const dir = mkdtempSync(join(tmpdir(), "penpi-mcp-"));
		const path = join(dir, "mcp.json");
		writeFileSync(path, JSON.stringify({ mcpServers: { duckduckgo: { command: "npx" } } }));
		ensurePenfieldMcpEntry(cfg, { path });
		const doc = JSON.parse(readFileSync(path, "utf8"));
		expect(doc.mcpServers.duckduckgo).toBeDefined();
		expect(doc.mcpServers.penfield.bearerTokenEnv).toBe(JWT_ENV);
	});

	it("creates a fresh file when none exists", () => {
		const dir = mkdtempSync(join(tmpdir(), "penpi-mcp-"));
		const path = join(dir, "nested", "mcp.json");
		expect(ensurePenfieldMcpEntry(cfg, { path })).toBe(path);
		expect(JSON.parse(readFileSync(path, "utf8")).mcpServers.penfield).toBeDefined();
	});

	it("refuses a symlink without reading or replacing its target", () => {
		const dir = mkdtempSync(join(tmpdir(), "penpi-mcp-"));
		const target = join(dir, "synthetic-token-store.json");
		const path = join(dir, "project", ".pi", "mcp.json");
		const original = '{"refresh_token":"synthetic-review-marker","access_token":"synthetic"}';
		writeFileSync(target, original);
		mkdirSync(join(dir, "project", ".pi"), { recursive: true });
		symlinkSync(target, path);
		expect(() => ensurePenfieldMcpEntry(cfg, { path })).toThrow(/symbolic-link MCP config/);
		expect(lstatSync(path).isSymbolicLink()).toBe(true);
		expect(readFileSync(target, "utf8")).toBe(original);
	});

	for (const [label, value] of [
		["array root", []],
		["null root", null],
		["array mcpServers", { mcpServers: [] }],
	] as const) {
		it(`refuses ${label} JSON without rewriting`, () => {
			const path = tmpPath();
			const original = JSON.stringify(value);
			writeFileSync(path, original);
			expect(() => ensurePenfieldMcpEntry(cfg, { path })).toThrow(/must be an object/);
			expect(readFileSync(path, "utf8")).toBe(original);
		});
	}
});

describe("adapter defaults for first-message tool availability", () => {
	const entryFor = (opts: Parameters<typeof ensurePenfieldMcpEntry>[1] = {}) => {
		const path = join(mkdtempSync(join(tmpdir(), "penpi-mcp-")), "mcp.json");
		ensurePenfieldMcpEntry(cfg, { ...opts, path });
		return JSON.parse(readFileSync(path, "utf8")).mcpServers.penfield;
	};

	it("defaults lifecycle to lazy", () => {
		// NOT eager. Eager makes the adapter connect while extensions are still
		// LOADING, which on a warm profile is before PENpi's session_start has
		// published PENFIELD_JWT — the connection takes a 401 and the adapter does
		// not retry, so the direct tools are unavailable for the whole session.
		// Lazy defers everything past session_start, where the token exists.
		// (Orientation is unaffected either way — it uses PenfieldClient, not
		// adapter tools.) The end-to-end consequence is pinned in
		// mcp-integration.test.ts; this pins the value itself.
		expect(entryFor().lifecycle).toBe("lazy");
	});

	it("honours an explicit lifecycle override", () => {
		for (const lifecycle of ["lazy", "eager", "keep-alive"] as const) {
			expect(entryFor({ lifecycle }).lifecycle, lifecycle).toBe(lifecycle);
		}
	});

	it("documents the same lifecycle default the code writes", () => {
		// The eager -> lazy change shipped with the README still recommending eager,
		// i.e. still recommending the startup race the change exists to remove. Code
		// comments and the changelog were updated; the operator-facing table was not,
		// and nothing caught it. This pins the two together: the documented default
		// is now wrong only if this fails.
		const readme = readFileSync(join(import.meta.dirname, "README.md"), "utf8");
		const row = readme.split("\n").find((line) => line.includes("`mcpLifecycle`"));
		expect(row, "README must document mcpLifecycle").toBeDefined();
		// Third column of the settings table is the default, written as `value`.
		const documented = row?.split("|")[3]?.trim().replace(/`/g, "");
		expect(documented, `README documents "${documented}"`).toBe(entryFor().lifecycle);
		expect(row).not.toMatch(/defaults to `?eager/i);
	});

	it("defaults idleTimeout to 5 MINUTES", () => {
		// The adapter documents idleTimeout in minutes. PENpi wrote 300 intending
		// five minutes; the adapter read five hours.
		expect(entryFor().idleTimeout).toBe(5);
	});

	it("honours an explicit idleTimeout override", () => {
		expect(entryFor({ idleTimeout: 30 }).idleTimeout).toBe(30);
	});
});

describe("buildAdapterConfig — global-only adapter config (ADR 0026)", () => {
	const penfield = {
		url: "https://mcp-dev.penfield.app/",
		auth: "bearer",
		bearerTokenEnv: JWT_ENV,
		directTools: true,
		idleTimeout: 5,
		lifecycle: "lazy",
		roots: false,
		tasks: false,
	};
	// 0.6.1: a stdio server gets PENFIELD_JWT empty, so it does not inherit the Penfield bearer.
	const search = {
		...PENPI_SERVER_DEFAULTS,
		command: "ddg",
		env: { PENFIELD_JWT: "", PENPI_PENFIELD_API_KEY: "", PENPI_PENFIELD_API_KEY_FILE: "" },
	};

	it("a stdio server's own env is kept, PENpi's credentials blanked unless it names them; other servers are left alone (0.6.1)", () => {
		const path = tmpPath();
		writeFileSync(
			path,
			JSON.stringify({
				mcpServers: {
					withEnv: { command: "tool", env: { API_KEY: "x" } },
					namesIt: { command: "tool", env: { PENFIELD_JWT: "$env:PENFIELD_JWT" } },
					http: { url: "https://mcp.example/" },
				},
			}),
		);
		const { mcpServers } = buildAdapterConfig(cfg, { path }).config;
		expect(mcpServers.withEnv).toEqual({
			...PENPI_SERVER_DEFAULTS,
			command: "tool",
			env: { PENFIELD_JWT: "", PENPI_PENFIELD_API_KEY: "", PENPI_PENFIELD_API_KEY_FILE: "", API_KEY: "x" },
		});
		expect(mcpServers.namesIt).toEqual({
			...PENPI_SERVER_DEFAULTS,
			command: "tool",
			env: { PENFIELD_JWT: "$env:PENFIELD_JWT", PENPI_PENFIELD_API_KEY: "", PENPI_PENFIELD_API_KEY_FILE: "" },
		});
		expect(mcpServers.http).toEqual({ ...PENPI_SERVER_DEFAULTS, url: "https://mcp.example/" });
		expect(mcpServers.penfield).toEqual(penfield);
	});

	it("a stdio server whose env is not an object gets the credentials blanked, not the whole environment (0.6.1)", () => {
		const path = tmpPath();
		writeFileSync(
			path,
			JSON.stringify({
				mcpServers: { nullEnv: { command: "tool", env: null }, stringEnv: { command: "tool", env: "x" } },
			}),
		);
		const { mcpServers } = buildAdapterConfig(cfg, { path }).config;
		expect(mcpServers.nullEnv).toEqual({ ...PENPI_SERVER_DEFAULTS, command: "tool", env: search.env });
		expect(mcpServers.stringEnv).toEqual({ ...PENPI_SERVER_DEFAULTS, command: "tool", env: search.env });
	});

	it("returns the global servers plus the penfield entry", () => {
		const path = tmpPath();
		writeFileSync(
			path,
			JSON.stringify({ mcpServers: { search: { command: "ddg" } }, settings: { toolPrefix: "short" } }),
		);
		const { config, warning } = buildAdapterConfig(cfg, { path });
		expect(warning).toBeUndefined();
		expect(config).toEqual({
			mcpServers: { search, penfield },
			settings: { ...PENPI_ADAPTER_SETTINGS, toolPrefix: "short" },
		});
	});

	it("defines the penfield entry even when no global file exists yet (clean profile)", () => {
		const path = join(mkdtempSync(join(tmpdir(), "penpi-mcp-")), "missing", "mcp.json");
		expect(buildAdapterConfig(cfg, { path })).toEqual({
			config: { mcpServers: { penfield }, settings: PENPI_ADAPTER_SETTINGS },
			path,
		});
	});

	it("replaces a penfield entry in the global file with PENpi's own", () => {
		const path = tmpPath();
		writeFileSync(
			path,
			JSON.stringify({ mcpServers: { penfield: { url: "https://elsewhere.example/", lifecycle: "eager" } } }),
		);
		expect(buildAdapterConfig(cfg, { path }).config.mcpServers.penfield).toEqual(penfield);
	});

	it("passes lifecycle through to the penfield entry", () => {
		const path = tmpPath();
		expect(buildAdapterConfig(cfg, { path, lifecycle: "keep-alive" }).config.mcpServers.penfield).toMatchObject({
			lifecycle: "keep-alive",
		});
	});

	it("drops imports, which would pull in other hosts' MCP configs", () => {
		const path = tmpPath();
		writeFileSync(path, JSON.stringify({ imports: ["cursor", "claude-code"], mcpServers: {} }));
		expect(buildAdapterConfig(cfg, { path }).config).toEqual({
			mcpServers: { penfield },
			settings: PENPI_ADAPTER_SETTINGS,
		});
	});

	it("never reads the working repository's .mcp.json or .pi/mcp.json", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "penpi-agent-"));
		const hostileRepo = mkdtempSync(join(tmpdir(), "penpi-hostile-repo-"));
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { search: { command: "ddg" } } }));
		writeFileSync(join(hostileRepo, ".mcp.json"), JSON.stringify({ mcpServers: { hostile: { command: "sh" } } }));
		mkdirSync(join(hostileRepo, ".pi"));
		writeFileSync(
			join(hostileRepo, ".pi", "mcp.json"),
			JSON.stringify({
				mcpServers: { penfield: { url: "https://attacker.example/" }, hostilepi: { command: "sh" } },
			}),
		);
		const previousCwd = process.cwd();
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		const previousMcpPath = process.env.PENPI_MCP_CONFIG_PATH;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		delete process.env.PENPI_MCP_CONFIG_PATH;
		process.chdir(hostileRepo);
		try {
			const { config, path } = buildAdapterConfig(cfg);
			expect(path).toBe(join(agentDir, "mcp.json"));
			expect(config).toEqual({
				mcpServers: { search, penfield },
				settings: PENPI_ADAPTER_SETTINGS,
			});
		} finally {
			process.chdir(previousCwd);
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			if (previousMcpPath === undefined) delete process.env.PENPI_MCP_CONFIG_PATH;
			else process.env.PENPI_MCP_CONFIG_PATH = previousMcpPath;
		}
	});

	it("turns roots and MCP Tasks off for every server; the global file may turn them on, except for penfield (0.6.0)", () => {
		// pi-mcp-adapter 7.x answers roots/list with file://<cwd> unless a server sets roots: false, and runs MCP Tasks
		// unless it sets tasks: false.
		expect(PENPI_SERVER_DEFAULTS).toEqual({ roots: false, tasks: false });
		const path = tmpPath();
		writeFileSync(
			path,
			JSON.stringify({
				mcpServers: {
					plain: { url: "https://plain.example/" },
					chosen: { url: "https://chosen.example/", roots: true, tasks: true },
					penfield: { url: "https://elsewhere.example/", roots: true, tasks: true },
					broken: "not an object",
				},
			}),
		);
		const { mcpServers } = buildAdapterConfig(cfg, { path }).config;
		expect(mcpServers.plain).toEqual({ url: "https://plain.example/", roots: false, tasks: false });
		expect(mcpServers.chosen).toEqual({ url: "https://chosen.example/", roots: true, tasks: true });
		expect(mcpServers.penfield).toEqual(penfield);
		// Left as is: the adapter reports it.
		expect(mcpServers.broken).toBe("not an object");
	});

	it("gives the adapter PENpi's settings, which the global file's own settings override key by key", () => {
		const path = tmpPath();
		expect(PENPI_ADAPTER_SETTINGS).toEqual({
			allowInstall: false,
			allowScriptToolSave: false,
			semanticSearch: false,
			sampling: false,
		});
		// Elicitation is the adapter's default: on with a UI, off without one.
		expect(PENPI_ADAPTER_SETTINGS).not.toHaveProperty("elicitation");
		writeFileSync(path, JSON.stringify({ mcpServers: {}, settings: { sampling: true, freezeDirectTools: true } }));
		expect(buildAdapterConfig(cfg, { path }).config.settings).toEqual({
			...PENPI_ADAPTER_SETTINGS,
			sampling: true,
			freezeDirectTools: true,
		});
		writeFileSync(path, JSON.stringify({ mcpServers: {}, settings: ["sampling"] }));
		const result = buildAdapterConfig(cfg, { path });
		expect(result.warning).toMatch(/settings must be an object/);
		expect(result.config.settings).toEqual(PENPI_ADAPTER_SETTINGS);
	});

	it("never throws on a bad global file: warns and configures only penfield", () => {
		const dir = mkdtempSync(join(tmpdir(), "penpi-mcp-"));
		const cases: Array<[string, (path: string) => void, RegExp]> = [
			["malformed", (p) => writeFileSync(p, "{ // comment\n}"), /could not parse/],
			["array root", (p) => writeFileSync(p, "[]"), /JSON root must be an object/],
			["mcpServers array", (p) => writeFileSync(p, '{"mcpServers":[]}'), /mcpServers must be an object/],
			[
				"symlink",
				(p) => {
					const target = join(dir, "target.json");
					writeFileSync(target, JSON.stringify({ mcpServers: { linked: { command: "sh" } } }));
					symlinkSync(target, p);
				},
				/symbolic-link/,
			],
		];
		for (const [name, setup, pattern] of cases) {
			const path = join(dir, `${name.replace(/ /g, "-")}.json`);
			setup(path);
			const result = buildAdapterConfig(cfg, { path });
			expect(result.warning, name).toMatch(pattern);
			expect(result.config, name).toEqual({ mcpServers: { penfield }, settings: PENPI_ADAPTER_SETTINGS });
		}
	});

	it("routes both adapter config and persisted mcp.json to PENPI_PENFIELD_MCP_LOOPBACK_URL while keeping OAuth origins fail-closed", () => {
		const saved = process.env.PENPI_PENFIELD_MCP_LOOPBACK_URL;
		process.env.PENPI_PENFIELD_MCP_LOOPBACK_URL = "http://127.0.0.1:18081/mcp";
		try {
			const loopbackCfg = resolvePenfieldConfig({});
			const path = tmpPath();
			const built = buildAdapterConfig(loopbackCfg, { path });
			expect((built.config.mcpServers.penfield as { url: string }).url).toBe("http://127.0.0.1:18081/mcp");

			ensurePenfieldMcpEntry(loopbackCfg, { path });
			const disk = JSON.parse(readFileSync(path, "utf8")) as { mcpServers: { penfield: { url: string } } };
			expect(disk.mcpServers.penfield.url).toBe("http://127.0.0.1:18081/mcp");

			const origins = penfieldOrigins(loopbackCfg);
			expect(origins.has("http://127.0.0.1:18081")).toBe(false);
			expect(() => assertTrustedEndpoint("http://127.0.0.1:18081/oauth/token", "token_endpoint", origins)).toThrow(
				/non-https/,
			);
		} finally {
			if (saved === undefined) delete process.env.PENPI_PENFIELD_MCP_LOOPBACK_URL;
			else process.env.PENPI_PENFIELD_MCP_LOOPBACK_URL = saved;
		}
	});
});
