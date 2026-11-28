/**
 * 0.9.0: the tokenizer files of E2's near-mismatch mode, fetched into the engine's cache folder for E2
 * (E2_ENGINE_TOKENIZER_DIR, default this directory's git-ignored .cache/engine-tokenizers), each named by its SHA-256
 * as a user would place it, and checked against the size and hash the engine's table pins. The provider counts with one
 * file of a family and the engine with its cousin:
 *   Qwen 3.8 (provider, `qwen38`) against Qwen 3 (engine, `qwen3`);
 *   DeepSeek V4.1-Flash (provider, `ds-v41flash`) against V3.2 (engine, `ds-v32`).
 * run-e2.sh fetches them for E2_SET=near-qwen and near-deepseek only, so the default setup downloads none of them.
 *
 *   node fetch-cousins.ts        fetch what is missing, check every file, print the count
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DOWNLOADED, type TokenizerEntry } from "../../../../../.pi/extensions/penpi/engine/tokenizers/table.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The engine's cache folder for E2's exact modes (runner.ts places GLM's file there too). */
export const ENGINE_TOKENIZER_DIR = resolve(
	process.env.E2_ENGINE_TOKENIZER_DIR ?? join(HERE, ".cache", "engine-tokenizers"),
);

/** A downloaded entry, whose pins are all there. */
type Pinned = TokenizerEntry & { repo: string; revision: string; file: string; size: number; sha256: string };

function entry(id: string): Pinned {
	const found = DOWNLOADED.find((e) => e.id === id);
	if (!found?.repo || !found.revision || !found.file || !found.size || !found.sha256)
		throw new Error(`E2: no pinned table entry ${id}`);
	return found as Pinned;
}

/** The near-mismatch providers, by E2 tokenizer name, and the engine entry each is run against. */
export const COUSINS = { qwen38: entry("qwen38"), "ds-v41": entry("ds-v41flash") } as const;
export const ENGINE_COUSINS = { qwen38: "qwen3", "ds-v41": "ds-v32" } as const;

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** A cousin's file from the folder, checked against its pinned size and hash. */
export function cousinFile(e: Pinned): Buffer {
	const file = join(ENGINE_TOKENIZER_DIR, e.sha256);
	if (!existsSync(file)) throw new Error(`E2: ${file} is missing; run node ${join(HERE, "fetch-cousins.ts")}`);
	const bytes = readFileSync(file);
	if (bytes.length !== e.size || sha256(bytes) !== e.sha256)
		throw new Error(`E2: ${file} does not match the ${e.id} entry's size and SHA-256`);
	return bytes;
}

async function fetchAll(): Promise<void> {
	mkdirSync(ENGINE_TOKENIZER_DIR, { recursive: true });
	const entries = [...Object.values(COUSINS), ...Object.values(ENGINE_COUSINS).map(entry)];
	let fetched = 0;
	for (const e of entries) {
		const file = join(ENGINE_TOKENIZER_DIR, e.sha256);
		if (existsSync(file)) {
			cousinFile(e);
			continue;
		}
		const url = `https://huggingface.co/${e.repo}/resolve/${e.revision}/${e.file}`;
		const response = await fetch(url, { headers: { "accept-encoding": "identity" } });
		if (!response.ok) throw new Error(`${url}: ${response.status}`);
		const bytes = Buffer.from(await response.arrayBuffer());
		if (bytes.length !== e.size || sha256(bytes) !== e.sha256)
			throw new Error(`${e.repo}@${e.revision}: ${e.file} does not match the ${e.id} entry's size and SHA-256`);
		writeFileSync(`${file}.part`, bytes);
		renameSync(`${file}.part`, file);
		fetched++;
	}
	console.log(`near-mismatch tokenizers ready: ${entries.length} in ${ENGINE_TOKENIZER_DIR} (${fetched} fetched)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await fetchAll();
