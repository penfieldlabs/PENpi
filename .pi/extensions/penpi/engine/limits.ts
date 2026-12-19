import type { ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import type { EngineCore } from "./core.ts";
import { parseOverflow } from "./estimator.ts";
import { STATE_TYPE } from "./options.ts";
import { classifyProviderError, type ProviderErrorInfo } from "./recovery.ts";
import type { LearnedWindow, Limits } from "./state.ts";

export function installLimits(core: EngineCore): void {
	const { pi, opts, stats, log, st } = core;

	// ---------------------------------------------------------------- limits (E7, H3, H4)
	const perModel = { ...opts.limitOverrides, ...(opts.modelLimits ?? {}) };
	core.perModel = perModel;
	const ceiling = opts.windowCeiling && opts.windowCeiling > 0 ? opts.windowCeiling : undefined;
	core.ceiling = ceiling;

	function resolveLimits(ctx: ExtensionContext): Limits {
		const model = ctx.model;
		const key = model ? `${model.provider}/${model.id}` : "?";
		const state = core.modelState(key);
		const override = perModel[key];
		const converter = model ? (opts.serializeAs?.[key] ?? opts.serializeAs?.[String(model.api)]) : undefined;
		const compat = (model as { compat?: { requiresThinkingAsText?: boolean; supportsReasoningReplay?: boolean } })
			?.compat;
		st.target = model
			? {
					api: String(model.api),
					provider: model.provider,
					modelId: model.id,
					thinkingAsText: compat?.requiresThinkingAsText === true,
					...(compat?.supportsReasoningReplay === false ? { supportsReasoningReplay: false } : {}),
					...(converter ? { converter } : {}),
				}
			: undefined;
		st.replayIgnored = opts.replayedReasoning?.[key] === "ignored";
		st.targetKey = st.target
			? `${st.target.api}|${st.target.provider}|${st.target.modelId}|${st.target.thinkingAsText}|${st.target.supportsReasoningReplay ?? ""}|${st.target.converter ?? ""}|${st.replayIgnored}`
			: "";
		const registered = model ? ctx.modelRegistry.find(model.provider, model.id) : undefined;
		const declaredWindow = model && model.contextWindow > 0 ? model.contextWindow : 0;
		const declaredMax = model && model.maxTokens > 0 ? model.maxTokens : 0;
		const plausibleMax =
			declaredMax > 0 && declaredWindow > 0 && declaredMax <= opts.implausibleOutputFraction * declaredWindow;
		const verified = !!registered && declaredWindow > 0 && plausibleMax;
		// 1. What the model (or the user) says.
		let base: number;
		let reason: string;
		if (override?.contextWindow) {
			base = override.contextWindow;
			reason = "override";
		} else if (declaredWindow > 0 && registered) {
			base = declaredWindow;
			reason = verified ? "metadata" : "metadata(unverified)";
		} else if (declaredWindow > 0) {
			base = Math.min(declaredWindow, opts.defaultWindow);
			reason = "default(unregistered)";
		} else {
			base = opts.defaultWindow;
			reason = "default(missing)";
		}
		// 2. H8: the decided ceiling caps planning, unless a per-model override set the window explicitly.
		let planned = base;
		if (ceiling && !override?.contextWindow && base > ceiling) {
			planned = ceiling;
			reason = "ceiling";
		}
		// 3. Evidence: a learned (smaller) limit wins over both.
		let window = planned;
		let hardWindow = base;
		if (state.learned && state.learned.window < window) {
			window = state.learned.window;
			reason = `learned(${state.learned.source})`;
		}
		if (state.learned && state.learned.window < hardWindow) hardWindow = state.learned.window;
		// G1: an output-caused combined error bounds the room for output, never the planning window.
		if (state.output.contextLimit && state.output.contextLimit < hardWindow) hardWindow = state.output.contextLimit;
		// Output: override, plausible metadata, or the default (capped at half the planning window).
		let maxOutput: number;
		let maxOutputReason: string;
		if (override?.maxTokens) {
			maxOutput = override.maxTokens;
			maxOutputReason = "override";
		} else if (plausibleMax) {
			maxOutput = declaredMax;
			maxOutputReason = "metadata";
		} else {
			maxOutput = Math.min(opts.defaultMaxOutput, Math.floor(window / 2));
			maxOutputReason = declaredMax > 0 ? "default (declared max is implausible)" : "default (no declared max)";
		}
		if (state.output.raised && state.output.raised > maxOutput) {
			maxOutput = Math.min(state.output.raised, Math.floor(hardWindow / 2));
			maxOutputReason += " +raised after a clamp-caused length stop";
		}
		if (state.output.ceiling && state.output.ceiling < maxOutput) {
			maxOutput = state.output.ceiling;
			maxOutputReason +=
				state.output.ceilingSource === "error"
					? " +provider ceiling learned from an output-limit error"
					: " +provider ceiling learned from length stops";
		}
		const reserve = Math.min(maxOutput, Math.floor(window * opts.outputReserveFraction));
		const budget = window - reserve;
		st.lastWindow = window;
		st.lastKey = key;
		return {
			window,
			metadataWindow: planned,
			hardWindow,
			declaredWindow,
			declaredMax,
			maxOutput,
			maxOutputReason,
			reserve,
			budget,
			high: opts.highWater * budget,
			low: opts.lowWater * budget,
			maxUnit: opts.maxUnitFraction * budget,
			verified,
			plausibleMax,
			reason,
			source: reason,
			ceiling,
			key,
			state,
		};
	}
	core.resolveLimits = resolveLimits;

	function maxUnitTokens(limits: Limits): number {
		return opts.maxUnitFraction * limits.budget;
	}
	core.maxUnitTokens = maxUnitTokens;

	// ---------------------------------------------------------------- provider errors (G1)
	/** G1: learn the output ceiling: the stated number, else half of what was asked (bounded below). */
	function learnOutputCeiling(limits: Limits, info: ProviderErrorInfo): string {
		const state = limits.state;
		const sent = st.lastOutputLimit?.sent ?? info.requestedOutput ?? limits.maxOutput;
		let ceiling = info.outputLimit;
		let how = "stated";
		if (!ceiling || ceiling >= sent) {
			ceiling = Math.max(opts.minOutputLimit, Math.floor(sent / 2));
			how = "stepped down";
		}
		st.lastOutputProgress = ceiling < sent;
		if (!st.lastOutputProgress) return `no lower output to try (asked ${sent}, floor ${opts.minOutputLimit})`;
		state.output.ceiling = Math.min(state.output.ceiling ?? Number.POSITIVE_INFINITY, ceiling);
		state.output.ceilingSource = "error";
		if (state.output.raised && state.output.raised > state.output.ceiling) state.output.raised = undefined;
		stats.outputCeilings.push({ key: limits.key, ceiling: state.output.ceiling });
		core.persistModel(limits.key);
		return `output ceiling ${state.output.ceiling} (${how}; asked ${sent}); window unchanged at ${limits.window}`;
	}
	core.learnOutputCeiling = learnOutputCeiling;

	/** G1: input + output > context with the input fitting: bound the output room, recalibrate, keep the window. */
	function learnOutputRoom(limits: Limits, info: ProviderErrorInfo): string {
		const state = limits.state;
		const input = info.input ?? 0;
		const contextLimit = info.contextLimit ?? limits.hardWindow;
		if (
			opts.calibrate &&
			input > 0 &&
			st.lastSent &&
			st.lastSent.estimate > 0 &&
			input / st.lastSent.estimate > state.ratio
		) {
			state.ratio = core.clampRatio(input / st.lastSent.estimate);
		}
		if (contextLimit < (state.output.contextLimit ?? Number.POSITIVE_INFINITY))
			state.output.contextLimit = contextLimit;
		const room = contextLimit - input - 256;
		const sent = st.lastOutputLimit?.sent ?? info.requestedOutput ?? limits.maxOutput;
		st.lastOutputProgress = room >= 256 && room < sent;
		st.outputCapOnce = Math.max(256, room);
		core.persistModel(limits.key);
		return `context ${contextLimit} bounds output room; the retry asks at most ${st.outputCapOnce} (input ${input}); window unchanged at ${limits.window}`;
	}
	core.learnOutputRoom = learnOutputRoom;

	/** E5 + H3: learn from an overflow. Returns the new believed window. */
	function learnFromOverflow(
		limits: Limits,
		errorMessage: string | undefined,
		drafts: SessionBoundaryDraft[],
		info: ProviderErrorInfo = classifyProviderError(errorMessage),
	): number {
		const state = limits.state;
		// G1: a combined error that the input alone does not fit states the input part separately.
		const parsed = parseOverflow(errorMessage);
		const limit = info.contextLimit ?? parsed.limit;
		const requested = info.input ?? parsed.requested;
		const rawNeeded =
			st.lastSent && st.lastSent.estimate > 0 && requested ? requested / st.lastSent.estimate : undefined;
		if (opts.calibrate && rawNeeded !== undefined && rawNeeded > state.ratio) {
			state.ratio = core.clampRatio(rawNeeded);
		}
		const sent = requested ?? (st.lastSent ? st.lastSent.estimate * core.ratioFor(limits.key) : limits.window);
		let shrunk = limits.window;
		if (limit && limit < limits.window) shrunk = limit;
		else if (
			limit &&
			(!(opts.calibrate && requested) || (rawNeeded !== undefined && rawNeeded > opts.ratioCeiling))
		) {
			// The limit is not below our window and calibration cannot absorb the gap (either disabled,
			// missing requested count, or saturated at ratioCeiling): shrink below what we sent.
			const basis =
				st.lastSent && st.lastSent.estimate > 0
					? Math.min(sent, st.lastSent.estimate * core.ratioFor(limits.key))
					: sent;
			shrunk = Math.min(limits.window, Math.floor(basis * 0.85));
		} else if (!limit && (sent >= 0.5 * limits.window || st.overflowRetries > 1)) {
			shrunk = Math.min(limits.window, Math.floor(sent * 0.85));
		}
		const learned = state.learned;
		if (shrunk < limits.window || (learned && learned.window > learned.base)) {
			const source: LearnedWindow["source"] = limit ? "parsed" : "unparsed";
			if (learned && Math.abs(Math.min(shrunk, limits.window) - learned.base) <= 0.05 * learned.base) {
				// A re-probe failed at the limit we already knew: one more confirmation, longer wait.
				learned.confirmations++;
				learned.probeAfter *= 2;
				learned.window = learned.base;
				learned.cleanNear = 0;
			} else {
				state.learned = {
					window: shrunk,
					base: shrunk,
					declared: limits.metadataWindow,
					source,
					confirmations: 0,
					cleanNear: 0,
					probeAfter: source === "parsed" ? opts.probeAfterParsed : opts.probeAfterUnparsed,
					evidenceAbove: limit && limit < limits.window ? limit : Math.round(sent),
				};
			}
			const now = state.learned!;
			stats.learnedWindows.push({
				key: limits.key,
				window: now.window,
				source: now.source,
				confirmations: now.confirmations,
			});
		}
		drafts.push({ type: "custom", customType: STATE_TYPE, data: core.snapshot(limits.key) });
		log(
			`overflow: "${errorMessage}" limit=${limit} requested=${requested} sent=${Math.round(sent)} window ${limits.window} -> ${state.learned?.window ?? limits.window} (confirmations ${state.learned?.confirmations ?? 0})`,
		);
		return state.learned?.window ?? limits.window;
	}
	core.learnFromOverflow = learnFromOverflow;

	// --------------------------------------------------------------- E7 / H4 output clamp
	pi.on("before_provider_request", (event, ctx) => {
		const original = event.payload;
		if (!original || typeof original !== "object") return undefined;
		const payload = original;
		const limits = resolveLimits(ctx);
		const input = st.lastSent ? st.lastSent.estimate * core.ratioFor(limits.key) : 0;
		// A request may ask for more than the reserve when the actual request leaves room (H8).
		let allowed = Math.max(256, Math.min(limits.maxOutput, Math.floor(limits.hardWindow - input - 512)));
		// G1: the retry after an output-caused combined error asks for what the provider said is left.
		const capOnce = st.outputCapOnce;
		if (capOnce !== undefined) allowed = Math.min(allowed, capOnce);
		const next = { ...(payload as Record<string, unknown>) };
		let changed = false;
		let sent: number | undefined;
		let asked = 0;
		const clamp = (holder: Record<string, unknown>, key: string): boolean => {
			const value = holder[key];
			if (typeof value !== "number") return false;
			asked = Math.max(asked, value);
			let lowered = false;
			// Only ever lower: cache-warming requests send 1 through this hook on purpose.
			if (value > allowed) {
				holder[key] = allowed;
				changed = true;
				lowered = true;
			}
			sent ??= holder[key] as number;
			return lowered;
		};
		for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens", "maxTokens", "maxOutputTokens"]) {
			clamp(next, key);
		}
		for (const nested of ["config", "generationConfig", "generation_config", "inferenceConfig"] as const) {
			const rawNested = next[nested];
			if (rawNested && typeof rawNested === "object" && !Array.isArray(rawNested)) {
				const orig = rawNested as Record<string, unknown>;
				const clone = { ...orig };
				const maxKey =
					nested === "inferenceConfig"
						? "maxTokens"
						: nested === "generation_config"
							? "max_output_tokens"
							: "maxOutputTokens";
				const lowered = clamp(clone, maxKey);
				// Google Gemini & Vertex AI: clamp thinkingConfig.thinkingBudget when maxOutputTokens is lowered.
				if (
					(nested === "config" || nested === "generationConfig") &&
					lowered &&
					typeof clone.maxOutputTokens === "number" &&
					clone.thinkingConfig &&
					typeof clone.thinkingConfig === "object" &&
					!Array.isArray(clone.thinkingConfig)
				) {
					const tc = clone.thinkingConfig as { thinkingBudget?: unknown };
					if (typeof tc.thinkingBudget === "number" && tc.thinkingBudget > 0) {
						if (clone.maxOutputTokens <= 1024) {
							// Drop thinkingConfig when output headroom is too small instead of forcing thinkingBudget: 0
							// (models such as Gemini 2.5 Pro reject thinkingBudget: 0 with HTTP 400).
							delete clone.thinkingConfig;
						} else {
							const maxBudget = clone.maxOutputTokens - 1024;
							if (tc.thinkingBudget > maxBudget) {
								clone.thinkingConfig = { ...tc, thinkingBudget: maxBudget };
							}
						}
					}
				}
				if (lowered || clone.thinkingConfig !== orig.thinkingConfig) {
					next[nested] = clone;
				}
			}
		}
		// G1: the one-shot cap is spent by the request it bounds. A cache-warming replay asks for 1 token,
		// less than the cap, and leaves it for the retry.
		if (capOnce !== undefined && asked > capOnce) st.outputCapOnce = undefined;
		// A cache-warming replay (max_tokens 1) is not the request whose output limit the engine tracks.
		if (asked > 1 || sent === undefined) st.lastOutputLimit = { sent, lowered: changed };

		// Clamp Anthropic-style thinking.budget_tokens reserving at least 1,024 tokens of visible output headroom
		// (matching Anthropic's 1,024 thinking minimum: drop thinking when maxTokens < 2,048).
		const clampAnthropicThinking = (
			holder: Record<string, unknown>,
			maxTokens: number,
		): Record<string, unknown> | undefined => {
			const thinking = holder.thinking as { budget_tokens?: unknown } | undefined;
			if (!thinking || typeof thinking !== "object" || typeof thinking.budget_tokens !== "number") return undefined;
			if (maxTokens < 2048) {
				const copy = { ...holder };
				delete copy.thinking;
				return copy;
			}
			const cap = Math.max(1024, maxTokens - 1024);
			if (thinking.budget_tokens <= cap) return undefined;
			return { ...holder, thinking: { ...thinking, budget_tokens: cap } };
		};

		if (changed) {
			if (typeof next.max_tokens === "number") {
				const updated = clampAnthropicThinking(next, next.max_tokens);
				if (updated) Object.assign(next, updated);
				if (updated && !("thinking" in updated)) delete next.thinking;
			}
			// Bedrock Converse: clamp additionalModelRequestFields.thinking.budget_tokens against inferenceConfig.maxTokens.
			const inference = next.inferenceConfig as { maxTokens?: unknown } | undefined;
			const extra = next.additionalModelRequestFields;
			if (
				inference &&
				typeof inference.maxTokens === "number" &&
				extra &&
				typeof extra === "object" &&
				!Array.isArray(extra)
			) {
				const updated = clampAnthropicThinking(extra as Record<string, unknown>, inference.maxTokens);
				if (updated) next.additionalModelRequestFields = updated;
			}
			// OpenAI-compatible endpoints: clamp thinking-budget fields when max_tokens / max_completion_tokens is lowered.
			const oaiMax =
				typeof next.max_tokens === "number"
					? next.max_tokens
					: typeof next.max_completion_tokens === "number"
						? next.max_completion_tokens
						: undefined;
			if (oaiMax !== undefined) {
				const budgetCap = Math.max(1, oaiMax < 2048 ? Math.floor(oaiMax / 2) : oaiMax - 1024);
				const budgetFields = ["thinking_token_budget", "thinking_budget", "thinking_budget_tokens"] as const;
				for (const field of budgetFields) {
					const val = next[field];
					if (typeof val === "number" && val > budgetCap) next[field] = budgetCap;
				}
				for (const container of ["chat_template_kwargs", "chat_template_args"] as const) {
					const obj = next[container];
					if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
					let cloned: Record<string, unknown> | undefined;
					for (const field of budgetFields) {
						const val = (obj as Record<string, unknown>)[field];
						if (typeof val === "number" && val > budgetCap) {
							cloned ??= { ...(obj as Record<string, unknown>) };
							cloned[field] = budgetCap;
						}
					}
					if (cloned) next[container] = cloned;
				}
			}
		}
		if (!changed) return undefined;
		stats.clampedOutput++;
		return next;
	});
}
