/**
 * Engine entry point for the context-engine test suite: loads the engine PENpi ships
 * (.pi/extensions/penpi/engine).
 */
import { fileURLToPath } from "node:url";
import * as engine from "../../../../../.pi/extensions/penpi/engine/index.ts";

export const ENGINE_LABEL = "revised";
export const ENGINE_PATH = fileURLToPath(
	new URL("../../../../../.pi/extensions/penpi/engine/index.ts", import.meta.url),
);

export const createContextEngine = engine.createContextEngine;
export const newStats = engine.newStats;
export const textTokens = engine.textTokens;
export const messageTokens = engine.messageTokens;
export const NOTICE_MARKER = engine.NOTICE_MARKER;
export const parseOverflow = engine.parseOverflow;
export const STATE_TYPE = engine.STATE_TYPE;
export const HEADER_TYPE = engine.HEADER_TYPE;
export const CONTINUE_TYPE = engine.CONTINUE_TYPE;
// Port (undefined on the baseline).
export const LENGTH_CONTINUATION = engine.LENGTH_CONTINUATION;
export const REASONING_ONLY_CONTINUATION = engine.REASONING_ONLY_CONTINUATION;
export const resolveOptions = engine.resolveOptions;
export const PIN_DEFAULTS = engine.PIN_DEFAULTS;
export const NOTES_TOOL = engine.NOTES_TOOL;
export const RECALL_TOOL = engine.RECALL_TOOL;
// Round 4 (undefined on the baseline).
export const classifyProviderError = engine.classifyProviderError;
export const parseFaultSpec = engine.parseFaultSpec;
export const FAULTS_ENV = engine.FAULTS_ENV ?? "PENPI_FAULTS";
export const PRODUCTION_ENV = engine.PRODUCTION_ENV ?? "PENPI_PRODUCTION";
export const MIN_OUTPUT_ROOM = engine.MIN_OUTPUT_ROOM;
// Round 5 (undefined on the baseline).
export const SEARCH_TOOL = engine.SEARCH_TOOL ?? "context_search";
export const NOTICE_TYPE = engine.NOTICE_TYPE ?? "context-engine.notice";
// RC6 (undefined on the baseline): what the engine counts of a message for a target.
export const serializedParts = engine.serializedParts;
export type {
	EngineMode,
	EngineOptions,
	EngineStats,
	FaultConfig,
	ProviderErrorClass,
	ProviderErrorInfo,
	TruncatedTurn,
} from "../../../../../.pi/extensions/penpi/engine/index.ts";
