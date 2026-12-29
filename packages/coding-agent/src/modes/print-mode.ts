/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import type { AgentSessionRuntime } from "../core/agent-session-runtime.ts";
import { flushRawStdout, waitForRawStdoutBackpressure, writeRawStdout } from "../core/output-guard.ts";
import { killTrackedDetachedChildren } from "../utils/shell.ts";
import { writeDiagnosticsToStderr } from "./diagnostics-stderr.ts";
import { toJsonEvent } from "./json-event.ts";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
}

/**
 * PENpi fork: the parts of the final answer of the run that started at `runStart`.
 *
 * The last assistant message, preceded by every earlier part it continues: an assistant
 * message that stopped at the output limit ("length") followed by the follow-up that asked
 * it to continue in the same run (the context engine's hidden continuation message, or a
 * queued user message; ADR 0032). The walk stops at anything else, so narration from
 * earlier tool steps is not part of the answer.
 */
function finalAnswerParts(messages: readonly AgentMessage[], runStart: number): AssistantMessage[] {
	let last = messages.length - 1;
	if (last < runStart || messages[last]?.role !== "assistant") return [];
	let promptIndex = runStart;
	while (promptIndex < messages.length && messages[promptIndex]?.role !== "user") promptIndex++;
	const parts = [messages[last] as AssistantMessage];
	while (last - 2 > promptIndex) {
		const followUp = messages[last - 1];
		const previous = messages[last - 2];
		const continues =
			followUp?.role === "user" ||
			(followUp?.role === "custom" && (followUp as { display?: boolean }).display === false);
		if (!continues || previous?.role !== "assistant" || previous.stopReason !== "length") break;
		parts.unshift(previous);
		last -= 2;
	}
	return parts;
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(runtimeHost: AgentSessionRuntime, options: PrintModeOptions): Promise<number> {
	const { mode, messages = [], initialMessage, initialImages } = options;
	let exitCode = 0;
	let shutdownRequested = false;
	let shutdownExitCode = 0;
	let shutdownError: string | undefined;
	let runStart = 0;
	let session = runtimeHost.session;
	let unsubscribe: (() => void) | undefined;
	let unsubscribeBackpressure: (() => void) | undefined;
	let disposing: Promise<void> | undefined;
	// SIGTERM/SIGHUP received so far. Only a repeated signal forces exit during disposal.
	let signalCount = 0;
	const signalCleanupHandlers: Array<() => void> = [];

	// Callers share one disposal, so a signal during the final disposal waits for it to finish.
	const disposeRuntime = (): Promise<void> => {
		disposing ??= (async () => {
			unsubscribe?.();
			unsubscribeBackpressure?.();
			await runtimeHost.dispose();
		})();
		return disposing;
	};

	const registerSignalHandlers = (): void => {
		const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];

		for (const signal of signals) {
			const exitCode = signal === "SIGHUP" ? 129 : 143;
			const handler = () => {
				signalCount++;
				killTrackedDetachedChildren();
				if (signalCount > 1) process.exit(exitCode);
				void disposeRuntime().finally(() => {
					process.exit(exitCode);
				});
			};
			process.on(signal, handler);
			signalCleanupHandlers.push(() => process.off(signal, handler));
		}
	};

	registerSignalHandlers();

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
		writeDiagnosticsToStderr(runtimeHost.takeUnreportedDiagnostics());
	});

	const rebindSession = async (): Promise<void> => {
		session = runtimeHost.session;
		// Subscribe before binding so events emitted by session_start handlers (e.g. appended entries) reach the JSON output.
		unsubscribe?.();
		unsubscribeBackpressure?.();
		unsubscribe = session.subscribe((event) => {
			if (mode === "json") {
				writeRawStdout(`${JSON.stringify(toJsonEvent(event))}\n`);
			}
		});
		unsubscribeBackpressure =
			mode === "json"
				? session.agent.subscribe(async () => {
						await waitForRawStdoutBackpressure();
					})
				: undefined;
		await session.bindExtensions({
			mode: mode === "json" ? "json" : "print",
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (newSessionOptions) => runtimeHost.newSession(newSessionOptions),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, navigateOptions) => {
					const result = await session.navigateTree(targetId, {
						summarize: navigateOptions?.summarize,
						customInstructions: navigateOptions?.customInstructions,
						replaceInstructions: navigateOptions?.replaceInstructions,
						label: navigateOptions?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, switchOptions) => {
					return runtimeHost.switchSession(sessionPath, switchOptions);
				},
				reload: async () => {
					await session.reload();
				},
			},
			shutdownHandler: (shutdownOptions) => {
				shutdownRequested = true;
				if (typeof shutdownOptions?.exitCode === "number" && shutdownOptions.exitCode !== 0) {
					shutdownExitCode = shutdownOptions.exitCode;
				}
				if (shutdownOptions?.error && shutdownError === undefined) {
					shutdownError = shutdownOptions.error;
				}
			},
			onError: (err) => {
				console.error(`Extension error (${err.extensionPath}): ${err.error}`);
			},
		});
		runStart = session.state.messages.length;
	};

	try {
		if (mode === "json") {
			const header = session.sessionManager.getHeader();
			if (header) {
				writeRawStdout(`${JSON.stringify(header)}\n`);
			}
		}

		await rebindSession();
		if (shutdownRequested) {
			if (shutdownError) {
				console.error(shutdownError);
			}
			return shutdownExitCode;
		}

		if (initialMessage) {
			runStart = session.state.messages.length;
			await session.prompt(initialMessage, { images: initialImages });
		}

		for (const message of messages) {
			if (shutdownRequested) {
				if (shutdownError) {
					console.error(shutdownError);
				}
				return shutdownExitCode;
			}
			runStart = session.state.messages.length;
			await session.prompt(message);
		}

		if (mode === "text") {
			const state = session.state;
			const lastMessage = state.messages[state.messages.length - 1];

			if (state.messages.length > runStart && lastMessage?.role === "assistant") {
				const assistantMsg = lastMessage as AssistantMessage;
				if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
					console.error(assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`);
					exitCode = 1;
				} else {
					// PENpi fork: print the whole final answer, continuation parts included.
					const parts = finalAnswerParts(state.messages, runStart);
					const text = parts
						.map((part) =>
							part.content
								.filter((content) => content.type === "text")
								.map((content) => content.text)
								.join("\n"),
						)
						.join("");
					if (text.length > 0) {
						writeRawStdout(`${text}\n`);
					}
					if (assistantMsg.stopReason === "length") {
						console.error("Response was truncated: the model reached its output token limit.");
						exitCode = 1;
					}
				}
			}
		}

		if (shutdownRequested) {
			if (shutdownError) {
				console.error(shutdownError);
			}
			if (shutdownExitCode !== 0 && exitCode === 0) {
				exitCode = shutdownExitCode;
			}
		}

		return exitCode;
	} catch (error: unknown) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		// Keep the signal handlers until disposal is done: without one, a signal would kill the
		// process mid-dispose (for example during a pending MCP token refresh).
		await disposeRuntime();
		for (const cleanup of signalCleanupHandlers) {
			cleanup();
		}
		await flushRawStdout();
	}
}
