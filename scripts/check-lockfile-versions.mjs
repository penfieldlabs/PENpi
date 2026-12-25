#!/usr/bin/env node

/**
 * Asserts package-lock.json records the same versions as the package.json files
 * it mirrors.
 *
 * Bumping a version by editing package.json alone leaves the lockfile behind:
 * npm only rewrites those fields during an install, so the tree stays clean, the
 * whole gate passes, and the release ships manifests that disagree with the
 * lockfile. That happened on the 0.3.0 bump and was caught by a human reviewer
 * rather than by CI.
 *
 * The supported bump path (`npm run version:minor` and friends) already does the
 * right thing — it runs `npm install --package-lock-only` as its final step.
 * This check exists so that skipping that path fails loudly instead of silently.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = process.cwd();
const readJson = (p) => JSON.parse(readFileSync(join(repoRoot, p), "utf8"));

const rootPkg = readJson("package.json");
const lock = readJson("package-lock.json");
const failures = [];

/** Compare one package.json against the lockfile entry that mirrors it. */
function expect(label, declaredPath, lockValue) {
	const declared = readJson(declaredPath).version;
	if (declared !== lockValue) {
		failures.push(`${label}: ${declaredPath} says ${declared}, package-lock.json says ${lockValue}`);
	}
}

// The lockfile carries the root version twice: once at the top level, once as
// the "" entry in packages. Both must track the root package.json.
expect("root (lock top level)", "package.json", lock.version);
expect("root (lock packages[''])", "package.json", lock.packages?.[""]?.version);

// Every workspace the lockfile records a version for must match its manifest.
const workspaceManifests = new Map();
for (const [lockPath, entry] of Object.entries(lock.packages ?? {})) {
	if (!lockPath || entry.link || !entry.version) continue;
	if (lockPath.includes("node_modules/")) continue; // external dependency (incl. nested), not a workspace
	workspaceManifests.set(lockPath, readJson(join(lockPath, "package.json")));
	expect(`workspace ${lockPath}`, join(lockPath, "package.json"), entry.version);
}

// Every exact version pinned in root package.json overrides (top-level or nested)
// must match the resolved entries in package-lock.json. Without this check, a PR
// that bumps overrides in package.json while leaving package-lock.json stale passes
// CI while `npm ls` reports invalid and old vulnerable versions remain installed.
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parseOverrideKey(key) {
	if (key.startsWith("@")) {
		const slash = key.indexOf("/");
		const at = slash >= 0 ? key.indexOf("@", slash + 1) : -1;
		return at >= 0 ? { name: key.slice(0, at), selector: key.slice(at + 1) } : { name: key, selector: null };
	}
	const at = key.indexOf("@");
	return at >= 0 ? { name: key.slice(0, at), selector: key.slice(at + 1) } : { name: key, selector: null };
}

function resolveOverrideTarget(spec) {
	if (typeof spec !== "string") return null;
	if (spec.startsWith("$")) {
		const ref = spec.slice(1);
		const target =
			rootPkg.dependencies?.[ref] ??
			rootPkg.devDependencies?.[ref] ??
			rootPkg.optionalDependencies?.[ref] ??
			rootPkg.peerDependencies?.[ref];
		return typeof target === "string" && EXACT_VERSION_RE.test(target) ? target : null;
	}
	return EXACT_VERSION_RE.test(spec) ? spec : null;
}

function packageNameAtLockPath(lockPath) {
	const idx = lockPath.lastIndexOf("node_modules/");
	return idx >= 0 ? lockPath.slice(idx + "node_modules/".length) : null;
}

function resolveDepFrom(lockPackages, parentPath, depName) {
	let dir = parentPath;
	while (true) {
		const candidate = dir ? `${dir}/node_modules/${depName}` : `node_modules/${depName}`;
		const entry = lockPackages[candidate];
		if (entry && !entry.link) return { lockPath: candidate, entry };
		if (!dir) return null;
		const nm = dir.lastIndexOf("/node_modules/");
		dir = nm >= 0 ? dir.slice(0, nm) : "";
	}
}

const lockPackages = lock.packages ?? {};
const nestedScopedPaths = new Set();

function checkNestedOverrides(node, parentPaths, trail) {
	for (const [rawKey, spec] of Object.entries(node)) {
		if (rawKey === ".") {
			const expected = resolveOverrideTarget(spec);
			if (!expected) continue;
			for (const pPath of parentPaths) {
				const entry = lockPackages[pPath];
				if (!entry || entry.link || !entry.version) continue;
				nestedScopedPaths.add(pPath);
				if (entry.version !== expected) {
					failures.push(
						`override ${trail.join(" > ")}: package.json overrides pins ${expected}, package-lock.json has ${pPath} at ${entry.version}`,
					);
				}
			}
			continue;
		}
		const { name, selector } = parseOverrideKey(rawKey);
		if (typeof spec === "string") {
			const expected = resolveOverrideTarget(spec);
			if (!expected) continue;
			for (const pPath of parentPaths) {
				const pEntry = lockPackages[pPath];
				const declaresDep = Boolean(
					pEntry?.dependencies?.[name] ||
						pEntry?.optionalDependencies?.[name] ||
						pEntry?.peerDependencies?.[name] ||
						pEntry?.devDependencies?.[name] ||
						lockPackages[`${pPath}/node_modules/${name}`],
				);
				if (!declaresDep) continue;
				const resolved = resolveDepFrom(lockPackages, pPath, name);
				if (!resolved) continue;
				nestedScopedPaths.add(resolved.lockPath);
				if (resolved.entry.version !== expected) {
					failures.push(
						`override ${[...trail, rawKey].join(" > ")}: package.json overrides pins ${expected}, package-lock.json resolves ${resolved.lockPath} at ${resolved.entry.version}`,
					);
				}
			}
		} else if (spec && typeof spec === "object") {
			const nextParents = [];
			for (const pPath of parentPaths) {
				const pEntry = lockPackages[pPath];
				const declaresDep = Boolean(
					pEntry?.dependencies?.[name] ||
						pEntry?.optionalDependencies?.[name] ||
						pEntry?.peerDependencies?.[name] ||
						pEntry?.devDependencies?.[name] ||
						lockPackages[`${pPath}/node_modules/${name}`],
				);
				if (!declaresDep) continue;
				const resolved = resolveDepFrom(lockPackages, pPath, name);
				if (!resolved) continue;
				if (selector && EXACT_VERSION_RE.test(selector) && resolved.entry.version !== selector) continue;
				nextParents.push(resolved.lockPath);
			}
			checkNestedOverrides(spec, nextParents, [...trail, rawKey]);
		}
	}
}

const rootOverrides = rootPkg.overrides ?? {};
// Pass 1: nested overrides (so more-specific scoped paths are excluded from top-level checks).
for (const [rawKey, spec] of Object.entries(rootOverrides)) {
	if (!spec || typeof spec !== "object") continue;
	const { name, selector } = parseOverrideKey(rawKey);
	const parentPaths = [];
	for (const [lockPath, entry] of Object.entries(lockPackages)) {
		if (entry.link || !entry.version) continue;
		if (packageNameAtLockPath(lockPath) !== name) continue;
		if (selector && EXACT_VERSION_RE.test(selector) && entry.version !== selector) continue;
		parentPaths.push(lockPath);
	}
	checkNestedOverrides(spec, parentPaths, [rawKey]);
}

// Pass 2: top-level string overrides.
for (const [rawKey, spec] of Object.entries(rootOverrides)) {
	if (typeof spec !== "string") continue;
	const expected = resolveOverrideTarget(spec);
	if (!expected) continue;
	const { name } = parseOverrideKey(rawKey);
	for (const [lockPath, entry] of Object.entries(lockPackages)) {
		if (entry.link || !entry.version) continue;
		if (packageNameAtLockPath(lockPath) !== name) continue;
		if (nestedScopedPaths.has(lockPath)) continue;
		// npm does not override a workspace's direct dependency; honor an exact workspace pin.
		const suffix = `/node_modules/${name}`;
		if (lockPath.endsWith(suffix)) {
			const wsPath = lockPath.slice(0, -suffix.length);
			const wsPkg = workspaceManifests.get(wsPath);
			if (wsPkg) {
				const direct =
					wsPkg.dependencies?.[name] ??
					wsPkg.devDependencies?.[name] ??
					wsPkg.optionalDependencies?.[name] ??
					wsPkg.peerDependencies?.[name];
				if (typeof direct === "string" && EXACT_VERSION_RE.test(direct) && direct === entry.version) {
					continue;
				}
			}
		}
		if (entry.version !== expected) {
			failures.push(
				`override ${rawKey}: package.json overrides pins ${expected}, package-lock.json has ${lockPath} at ${entry.version}`,
			);
		}
	}
}

// The workspace packages must stay links. pi-mcp-adapter 7.x declares a peer range for pi-ai that makes a plain
// `npm install` replace the workspace link with registry copies (see CONTRIBUTING.md, Dependencies), and a build
// that still passed would ship two pi-ai copies.
for (const [lockPath, entry] of Object.entries(lock.packages ?? {})) {
	if (/(^|\/)node_modules\/@earendil-works\/pi-ai$/.test(lockPath) && !entry.link) {
		failures.push(`${lockPath}: a registry @earendil-works/pi-ai ${entry.version}; the workspace link must be the only one`);
	}
}

// The MCP handshake version is a hand-maintained literal in source, not a
// manifest field, so no install step can ever reconcile it. It is pinned by a
// unit test too; asserted here as well so one command covers every surface a
// release can disagree with itself on.
const handshake = readFileSync(join(repoRoot, ".pi/extensions/penpi/penfield-client.ts"), "utf8");
const handshakeMatch = handshake.match(/export const PENPI_VERSION = "([^"]+)"/);
const extensionVersion = readJson(".pi/extensions/penpi/package.json").version;
if (!handshakeMatch) {
	failures.push("penfield-client.ts: could not find PENPI_VERSION");
} else if (handshakeMatch[1] !== extensionVersion) {
	failures.push(
		`MCP handshake: penfield-client.ts says ${handshakeMatch[1]}, .pi/extensions/penpi/package.json says ${extensionVersion}`,
	);
}

// The changelog must have a section for the version being released.
const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
const rootVersion = rootPkg.version;
if (!new RegExp(`^## \\[${rootVersion.replace(/\./g, "\\.")}\\]`, "m").test(changelog)) {
	failures.push(`CHANGELOG.md has no "## [${rootVersion}]" section`);
}

if (failures.length > 0) {
	console.error("Version surfaces disagree:\n");
	for (const f of failures) console.error(`  ${f}`);
	console.error("");
	console.error("Lockfile drift:   npm install --package-lock-only --ignore-scripts");
	console.error("Override drift:   npm update <package> --package-lock-only --ignore-scripts");
	console.error("Manifest drift:   npm run version:minor  (never edit versions by hand)");
	console.error("Handshake/CHANGELOG: edit the literal/section to match package.json");
	process.exit(1);
}

console.log(`All version surfaces agree at ${rootVersion}.`);
