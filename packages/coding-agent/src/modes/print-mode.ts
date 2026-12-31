/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "../core/agent-session.ts";
import type { AgentSessionRuntime } from "../core/agent-session-runtime.ts";
import { flushRawStdout, waitForRawStdoutBackpressure, writeRawStdout } from "../core/output-guard.ts";
import type { SessionEntry } from "../core/session-manager.ts";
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
 * PENpi fork: tracks the final answer parts produced during the current prompt run.
 *
 * Tracking finalized assistant messages from session events (rather than comparing
 * `session.state.messages.length` against a pre-run count) survives compaction and
 * history replacement that shrink or rewrite `session.state.messages`, while still
 * refusing to emit stale assistant messages from earlier runs or resumed sessions
 * when the current prompt produces no assistant turn.
 *
 * Continuation parts are stitched together when an assistant message stopped at the
 * output limit ("length") and was immediately followed by a single continuation
 * follow-up (the context engine's hidden custom continuation message, or a queued
 * user message; ADR 0032). If a continuation attempt hits a retryable/recoverable
 * error that is then omitted for retry (`auto_retry_start` or a null `context_edit`
 * targeting that failed attempt), the earlier valid continuation segments are
 * preserved for the retry while keeping the error message as the terminal outcome
 * if retries fail, are cancelled, or never run. Any other step (such as tool
 * results, non-omission context edits, or compaction) breaks the continuation chain
 * so earlier tool narration or pre-compaction segments are never mixed into the
 * final answer.
 */
export class CurrentRunAnswerTracker {
	private parts: AssistantMessage[] = [];
	private continuationState: "none" | "after-length" | "ready" = "none";
	private pendingErrorRecovery: {
		errorMessage: AssistantMessage;
		priorParts: AssistantMessage[];
		omitted: boolean;
	} | null = null;

	private readonly getEntry?: (id: string) => SessionEntry | undefined;

	constructor(getEntry?: (id: string) => SessionEntry | undefined) {
		this.getEntry = getEntry;
	}

	reset(): void {
		this.parts = [];
		this.continuationState = "none";
		this.pendingErrorRecovery = null;
	}

	onEvent(event: AgentSessionEvent): void {
		if (event.type === "message_end") {
			const message = event.message;
			if (message.role === "assistant") {
				const assistantMsg = message as AssistantMessage;
				const recoveredPriorParts = this.pendingErrorRecovery?.omitted
					? this.pendingErrorRecovery.priorParts
					: undefined;
				const continuationPriorParts = this.continuationState === "ready" ? this.parts : recoveredPriorParts;

				if (assistantMsg.stopReason === "error") {
					this.pendingErrorRecovery =
						continuationPriorParts && continuationPriorParts.length > 0
							? {
									errorMessage: assistantMsg,
									priorParts: [...continuationPriorParts],
									omitted: false,
								}
							: null;
					this.parts = [assistantMsg];
					this.continuationState = "none";
					return;
				}

				this.pendingErrorRecovery = null;
				if (assistantMsg.stopReason === "aborted") {
					this.parts = [assistantMsg];
					this.continuationState = "none";
					return;
				}

				if (continuationPriorParts) {
					this.parts = [...continuationPriorParts, assistantMsg];
				} else {
					this.parts = [assistantMsg];
				}
				this.continuationState = assistantMsg.stopReason === "length" ? "after-length" : "none";
				return;
			}
			if (message.role === "system") {
				return;
			}
			this.pendingErrorRecovery = null;
			const isContinuationFollowUp =
				message.role === "user" ||
				(message.role === "custom" && (message as { display?: boolean }).display === false);
			this.continuationState =
				isContinuationFollowUp && this.continuationState === "after-length" ? "ready" : "none";
			return;
		}
		if (event.type === "auto_retry_start") {
			if (this.pendingErrorRecovery) {
				this.pendingErrorRecovery.omitted = true;
			}
			return;
		}
		if (event.type === "auto_retry_end") {
			if (!event.success) {
				this.pendingErrorRecovery = null;
			}
			return;
		}
		if (event.type === "entry_appended") {
			const entry = event.entry;
			if (entry.type === "custom_message") {
				this.pendingErrorRecovery = null;
				this.continuationState =
					entry.display === false && this.continuationState === "after-length" ? "ready" : "none";
				return;
			}
			if (entry.type === "context_edit") {
				if (entry.replacement === null && this.pendingErrorRecovery) {
					const matchesPendingError =
						this.getEntry === undefined
							? true
							: (() => {
									const target = this.getEntry(entry.targetId);
									return (
										target?.type === "message" && target.message === this.pendingErrorRecovery.errorMessage
									);
								})();
					if (matchesPendingError) {
						this.pendingErrorRecovery.omitted = true;
						return;
					}
				}
				this.pendingErrorRecovery = null;
				this.continuationState = "none";
				return;
			}
			if (entry.type === "compaction" || entry.type === "branch_summary") {
				this.pendingErrorRecovery = null;
				this.continuationState = "none";
			}
			return;
		}
		if (event.type === "compaction_start" || event.type === "compaction_end") {
			this.pendingErrorRecovery = null;
			this.continuationState = "none";
		}
	}

	getFinalParts(): readonly AssistantMessage[] {
		return this.parts;
	}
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
	let session = runtimeHost.session;
	const answerTracker = new CurrentRunAnswerTracker((id) =>
		typeof session.sessionManager?.getEntry === "function" ? session.sessionManager.getEntry(id) : undefined,
	);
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
		answerTracker.reset();
		// Subscribe before binding so events emitted by session_start handlers (e.g. appended entries) reach the JSON output.
		unsubscribe?.();
		unsubscribeBackpressure?.();
		unsubscribe = session.subscribe((event) => {
			answerTracker.onEvent(event);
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
			answerTracker.reset();
			await session.prompt(initialMessage, { images: initialImages });
		}

		for (const message of messages) {
			if (shutdownRequested) {
				if (shutdownError) {
					console.error(shutdownError);
				}
				return shutdownExitCode;
			}
			answerTracker.reset();
			await session.prompt(message);
		}

		if (mode === "text") {
			const parts = answerTracker.getFinalParts();
			const lastMessage = parts[parts.length - 1];

			if (lastMessage) {
				if (lastMessage.stopReason === "error" || lastMessage.stopReason === "aborted") {
					console.error(lastMessage.errorMessage || `Request ${lastMessage.stopReason}`);
					exitCode = 1;
				} else {
					// PENpi fork: print the whole final answer, continuation parts included.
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
					if (lastMessage.stopReason === "length") {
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
