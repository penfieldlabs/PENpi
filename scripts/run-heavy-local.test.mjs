// run-heavy-local.sh's bundle: the failure lines it keeps from a part's log (its --failures mode).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./run-heavy-local.sh", import.meta.url));
const red = (text) => `\u001b[41m\u001b[1m${text}\u001b[22m\u001b[49m`;

function failures(log) {
	const dir = mkdtempSync(join(tmpdir(), "heavy-failures-"));
	try {
		const file = join(dir, "part.log");
		writeFileSync(file, log);
		const out = spawnSync("bash", [SCRIPT, "--failures", file], { encoding: "utf8" });
		assert.equal(out.status, 0, out.stderr);
		return out.stdout;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("a coloured vitest log: each FAIL line, and the first error line under it", () => {
	const log = [
		" \u001b[32m✓\u001b[39m test/a.test.ts (3 tests) 20ms",
		` \u001b[31m×\u001b[39m test/b.test.ts > b > fails`,
		"",
		`${red(" FAIL ")} test/b.test.ts > b > fails`,
		"\u001b[31mAssertionError: expected 17133 to be 17132\u001b[39m",
		"\u001b[31mAssertionError: a second line, not kept\u001b[39m",
		`${red(" FAIL ")} test/c.test.ts > c > throws`,
		"\u001b[31mTypeError: cannot read properties of undefined\u001b[39m",
		"      Tests  2 failed | 3 passed (5)",
	].join("\n");
	assert.equal(
		failures(log),
		[
			"    × test/b.test.ts > b > fails",
			"    FAIL  test/b.test.ts > b > fails",
			"      AssertionError: expected 17133 to be 17132",
			"    FAIL  test/c.test.ts > c > throws",
			"      TypeError: cannot read properties of undefined",
			"",
		].join("\n"),
	);
});

test("a node:test log: not ok lines; a passing log: nothing", () => {
	assert.equal(failures("ok 1 - a\nnot ok 2 - b\n# fail 1\n"), "    not ok 2 - b\n");
	assert.equal(failures(" ✓ test/a.test.ts (3 tests)\n      Tests  3 passed (3)\n"), "");
});
