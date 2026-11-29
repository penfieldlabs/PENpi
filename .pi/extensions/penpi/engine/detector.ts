import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import type { EngineCore } from "./core.ts";
import { COUNT_API_TOLERANCE, GEMINI_SIGNED_CALL_ALLOWANCE, GEMINI_SIGNED_CALL_EXCESS } from "./countapi.ts";
import { pushBounded, STATE_TYPE, type TruncatedTurn } from "./options.ts";
import type { ModelState } from "./state.ts";
import type { TemplateTokens } from "./tokenizers/reasoning.ts";

/**
 * ADR 0033: whether a judged sample completes a marginal pair. An evidence sample does with a marginal sample in the
 * evidence span, and a marginal sample does with an evidence sample in it. Two marginal samples never do: honest
 * content can read marginal (the `+` bars of `git diff --stat` read about 0.5 of the estimate), and twice in a row.
 */
export function completesMarginalPair(kind: "evidence" | "marginal", evidence: number, marginals: number): boolean {
	return kind === "evidence" ? marginals > 0 : evidence > 0;
}

/**
 * The size guard of evidence and of the pair's marginal side: the request is expected at 0.8 or more of the largest
 * usage reported so far.
 */
export function meetsSizeGuard(expected: number, max: number): boolean {
	return expected >= 0.8 * max;
}

/**
 * ADR 0033: whether a clean sample forgets the marginal samples. As for evidence: a clean sample above everything
 * reported so far, marginal samples included, by more than `flatness` (the provider processed more than they did).
 */
export function clearsMarginals(
	reported: number,
	maxReported: number,
	marginals: Array<{ reported: number }>,
	flatness: number,
): boolean {
	return (
		marginals.length > 0 && reported > Math.max(maxReported, ...marginals.map((e) => e.reported)) * (1 + flatness)
	);
}

/**
 * The exact-repeat rule's test: a sample reports exactly the largest usage reported so far again, and its request was
 * expected above that, or below it by no more than `error` of it (silentEstimateError), since a request expected that
 * close may still have reached the limit, and servers that fill their context report exactly the limit. An honest count
 * lands on one given number only by chance. Not when expected more than 1.6 times above it: the estimate is off, not
 * the provider.
 */
export function repeatsMaximum(expected: number, reported: number, max: number, error: number): boolean {
	return reported === max && expected >= (1 - error) * reported && expected <= 1.6 * reported;
}

/**
 * ADR 0034: the samples named at a detection. `affected` (D14 as before) are always named. A doubtful sample
 * (quarantined, or marginal by its growth) that fed the ratio lowered the expected size of the samples after it, and a
 * truncated one can then fall under D14's line. So each sample from its append chain's first doubtful sample on (that
 * one included) is judged again at the ratio from before that sample, raising only: max(expected, expected / ratio x
 * r0) above the window by more than `flatness`. Within a chain the content only grows; after a cut it changes, and a
 * real fall of the ratio there must not name honest answers. Names only: nothing here feeds the ratio or a request.
 */
export function namedSamples<S extends ModelState["recent"][number]>(
	served: S[],
	affected: S[],
	window: number,
	flatness: number,
	clamp: (ratio: number) => number,
	rescale: boolean,
): S[] {
	if (!rescale) return affected;
	const chainStart = new Map<number, number>();
	return served.filter((s) => {
		if (s.chain !== undefined && (s.suspect !== undefined || s.marginal) && !chainStart.has(s.chain))
			chainStart.set(s.chain, clamp(s.ratio));
		if (affected.includes(s)) return true;
		const r0 = s.chain === undefined ? undefined : chainStart.get(s.chain);
		return r0 !== undefined && Math.max(s.expected, (s.expected / clamp(s.ratio)) * r0) > window * (1 + flatness);
	});
}

/** The replay check decides from this many request pairs on (spec: 20 or more). */
export const REPLAY_CHECK_PAIRS = 20;
/** A pair counts only when its replayed reasoning is at least this many tokens and this share of the text. */
const REPLAY_MIN_TOKENS = 64;
const REPLAY_MIN_SHARE = 0.5;

function replayMedian(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The replay check's verdict from its shares, or none. "counted" from a median of 0.5; "ignored" only below
 * 0.3, since the estimator's error is systematic per model and an over-counting estimator pulls a counting
 * provider toward "ignored", the direction that under-counts. The rule is asymmetric. "ignored" is withheld
 * while a tenth of the pairs, or 3 of them, are at 0.3 or more: those may count the replay (a provider that
 * keeps reasoning only inside a tool loop, read as low as 0.4 by an over-counting estimator, D22), and
 * "ignored" would under-count them. "counted",
 * the safe direction, is withheld only when a quarter of the pairs are below 0.3. In between, no verdict.
 */
export function replayVerdict(shares: number[]): "counted" | "ignored" | undefined {
	const low = shares.filter((share) => share < REPLAY_IGNORED_BELOW).length;
	const median = replayMedian(shares);
	if (median >= REPLAY_COUNTED_FROM) return low >= REPLAY_COUNTED_BLOCK * shares.length ? undefined : "counted";
	if (median < REPLAY_IGNORED_BELOW) return enough(shares, REPLAY_IGNORED_BELOW) ? undefined : "ignored";
	return undefined;
}

/** A tenth of the pairs, or 3 (whichever is fewer), at `from` or more. */
function enough(shares: number[], from: number): boolean {
	const high = shares.filter((share) => share >= from).length;
	return high >= Math.min(REPLAY_IGNORED_BLOCK_PAIRS, REPLAY_IGNORED_BLOCK * shares.length);
}

/**
 * The value the replay check recommends for a setting, or none: the verdict when it disagrees with the
 * setting. Without a verdict, "counted" when the setting is "ignored" and a tenth of the pairs, or 3, clearly
 * count the replay (0.5 or more; a steady 0.4 stays silent): those requests are under-counted, the risky
 * direction. A setting of "counted" without a verdict gets no recommendation.
 */
export function replayRecommendation(
	shares: number[],
	setting: "counted" | "ignored",
): "counted" | "ignored" | undefined {
	const verdict = replayVerdict(shares);
	if (verdict !== undefined) return verdict === setting ? undefined : verdict;
	return setting === "ignored" && enough(shares, REPLAY_COUNTED_FROM) ? "counted" : undefined;
}
const REPLAY_COUNTED_FROM = 0.5;
const REPLAY_IGNORED_BELOW = 0.3;
/** "counted" is withheld when this share of the pairs is below 0.3. */
const REPLAY_COUNTED_BLOCK = 0.25;
/** "ignored" is withheld when this share of the pairs, or this many, are at 0.3 or more (whichever is fewer). */
const REPLAY_IGNORED_BLOCK = 0.1;
const REPLAY_IGNORED_BLOCK_PAIRS = 3;

/** The silent-truncation warning's count of answers, in the singular for one. */
export function answersProduced(count: number): string {
	return count === 1 ? "1 answer was produced" : `${count} answers were produced`;
}

/** 0.9.0: judged exact samples in a row that set the exactness gate. */
export const EXACT_GATE_SAMPLES = 3;
/** 0.9.0: the smallest exact-growth shortfall that is evidence, in tokens. */
export const EXACT_MIN_SHORTFALL = 64;
/** 0.9.0: an exact-growth shortfall above this share of the append, and above silentStrongGrowth, is strong. */
export const EXACT_STRONG_SHARE = 0.85;
/**
 * 0.9.0: the share of an exact count a provider's own count may differ by, either way, beyond the tolerance, and still be
 * honest (design section 5). An honest server counting with the same tokenizer file differs by a share of the text, by
 * kind of content (a tokenizer version, text it normalizes), not by a fixed amount, and by a few percent. Truncation
 * loses what it drops: whole messages or the front of the prompt, tens of percent of an append and up to all of it
 * once the window is full. So exact growth, a surplus and the absolute bound each allow this share of their exact count.
 */
export const EXACT_DRIFT_SHARE = 0.1;
/**
 * 0.9.0: the share of an append its tool calls may take, in exact tokens, for exact growth to judge it. A tokenizer
 * counts a call as the engine sends it, JSON; a server renders it through its template, and GLM's writes string values
 * raw, so a file write's escapes (`\n`, `\"`) count 4% to 12% more than the server sees.
 */
export const EXACT_CALL_SHARE = 0.1;
/**
 * 0.9.0: the chat template's tokens per message, by entry, as an upper bound (design section 5): what a template adds
 * around each message, which the exact count leaves out. o200k's and cl100k's chat format is 3 tokens a message plus the
 * role; Qwen's `<|im_start|>role\n … <|im_end|>\n` is 5. An entry not listed takes 8.
 */
export const TEMPLATE_TOKENS: Record<string, number> = {
	o200k: 4,
	cl100k: 4,
	qwen35: 5,
	qwen38: 5,
	qwen3: 5,
	"qwen3-coder": 5,
	"qwen3-vl": 5,
	qwen25: 5,
};
const TEMPLATE_DEFAULT = 8;
/** And a constant, for the few tokens where a server renders a tool call or trims text its own way. */
export const EXACT_TOLERANCE_CONSTANT = 16;

/**
 * The exact rules' tolerance for an append of `messages` messages, with `calls` tool calls of `args` arguments: the
 * entry's tokens a message, and the model's template tokens per call and argument when its rule pins them.
 */
export function exactTolerance(
	entry: string | undefined,
	messages: number,
	template?: TemplateTokens,
	calls = 0,
	args = 0,
): number {
	return (
		(TEMPLATE_TOKENS[entry ?? ""] ?? TEMPLATE_DEFAULT) * Math.max(1, messages) +
		(template ? template.call * calls + template.argument * args : 0) +
		EXACT_TOLERANCE_CONSTANT
	);
}

export function installDetector(core: EngineCore): void {
	const { opts, stats, log, st } = core;

	/**
	 * The replay check (warn-only). Between two consecutive requests with no cut, reported usage grows by the
	 * appended text, plus the replayed reasoning if the provider counts it. Each pair whose replayed reasoning
	 * is large enough to tell gives the share of it that the growth accounted for (about 1: counted, about
	 * 0: ignored). From REPLAY_CHECK_PAIRS pairs on, a median that disagrees with replayedReasoning is warned
	 * about once per session per model, naming the setting and the value to try.
	 */
	function checkReplay(
		key: string,
		sent: NonNullable<typeof st.lastSent>,
		delta: number,
		ctx: ExtensionContext,
	): void {
		// Uncalibrated estimates: with the setting wrong, the calibration ratio absorbs the very share measured
		// (it climbs when the provider counts what the budget leaves out). The estimator stays within about
		// 0.85-1.12 of real tokenizers; a pair counts only when the replay is at least half the text, so that
		// error moves a share by at most about 0.3 (replayVerdict says how the shares decide).
		const replay = sent.appendedReplay;
		// D22: the provider counts this request's notice (the appended messages leave it out) and the images
		// appended; those image estimates are too rough to subtract, so a pair that appends one is skipped.
		const text = sent.appendedText + sent.appendedAsText - sent.noticeDrop + sent.noticeAdd;
		if (sent.appendedImages > 0) return;
		if (replay < REPLAY_MIN_TOKENS || replay < REPLAY_MIN_SHARE * text || delta <= 0) return;
		const shares = [...(st.replayShares.get(key) ?? []).slice(-63), (delta - text) / replay];
		st.replayShares.set(key, shares);
		stats.replayChecks[key] = { pairs: shares.length, median: replayMedian(shares), shares };
		if (shares.length < REPLAY_CHECK_PAIRS || st.replayWarned.has(key)) return;
		const median = replayMedian(shares);
		const setting = opts.replayedReasoning?.[key] === "ignored" ? "ignored" : "counted";
		const observed = replayRecommendation(shares, setting);
		if (observed === undefined) return;
		st.replayWarned.add(key);
		stats.replayWarnings.push({ key, setting, observed, median, pairs: shares.length });
		const counting = shares.filter((share) => share >= REPLAY_COUNTED_FROM).length;
		const what =
			replayVerdict(shares) === undefined
				? `counts the reasoning Pi replays in ${counting} of ${shares.length} request pairs with no cut (a share of 0.5 or more of the replayed reasoning reported; median share ${median.toFixed(2)})`
				: `${observed === "counted" ? "counts" : "ignores"} the reasoning Pi replays ` +
					`(reported growth against the appended text plus the replayed reasoning: median share ${median.toFixed(2)} over ${shares.length} request pairs with no cut)`;
		const warning =
			`context-engine: ${key} ${what}, ` +
			`but replayedReasoning is "${setting}", so the budget ${setting === "ignored" ? (replayVerdict(shares) === undefined ? "under-counts those requests" : "under-counts every request") : "over-counts and the window is under-used"}. ` +
			`Try replayedReasoning { "${key}": "${observed}" }${observed === "counted" ? " (the default: remove the entry)" : ""}.`;
		log(`replay check: ${warning.replace(/^context-engine: /, "")}`);
		ctx.ui.notify(warning, "warning");
	}
	core.replayCheck = (key) => {
		const shares = st.replayShares.get(key) ?? [];
		return {
			pairs: shares.length,
			median: shares.length ? replayMedian(shares) : undefined,
			verdict: shares.length ? replayVerdict(shares) : undefined,
			recommendation:
				shares.length >= REPLAY_CHECK_PAIRS
					? replayRecommendation(shares, opts.replayedReasoning?.[key] === "ignored" ? "ignored" : "counted")
					: undefined,
		};
	};

	/**
	 * 0.9.0: detection on exact counts (design section 5), for one sample. Returns whether the exact path judged it
	 * (`path`; otherwise the fallback rules do), and its evidence.
	 * - **The gate** sets after EXACT_GATE_SAMPLES judged samples in a row that match on deltas (the reported growth is
	 *   the exact delta of the append, within the tolerance and the band) and on totals (reported is at least the
	 *   request's text count, less its band). Assumed names never set it. A mismatch after it sets never drops it; a
	 *   provider switch or another exact key does.
	 * - **Judged samples** are counted whole, not assumed, not marked for the fallback rules (exact.ts exactRequest), with
	 *   an append whose band is at most a quarter of it, and follow the previous sample append-only.
	 * - **Once set:** exact growth (a shortfall beyond the tolerance and the drift share of the append, and at least 64
	 *   tokens, is evidence; strong above silentStrongGrowth and 85% of the append; a surplus beyond the same is a
	 *   fallback sample), the absolute bound (reported under the text count, less the band, the tolerance and the drift
	 *   share of the text, is evidence whatever its delta), and the exact repeat reversed (exactly the maximum again,
	 *   with a rendered size above the maximum's by more than the tolerance).
	 */
	function judgeExact(
		state: ModelState,
		sent: NonNullable<typeof st.lastSent>,
		reported: number,
		prev: ModelState["lastSample"],
		switched: boolean,
	): { path: boolean; suspect?: string; strong: boolean; off?: boolean } {
		const none = { path: false, strong: false };
		const ex = sent.exactRequest;
		const key = sent.exactKey;
		if (switched) {
			if (state.exactGate?.set) log("exactness gate dropped: the serving provider changed");
			state.exactGate = undefined;
			state.maxRendered = undefined;
		}
		if (!ex || !key || sent.exactAssumed) return none;
		if (state.exactGate && state.exactGate.key !== key) {
			if (state.exactGate.set) log(`exactness gate dropped: ${state.exactGate.key} -> ${key}`);
			state.exactGate = undefined;
		}
		if (!state.exactGate) state.exactGate = { key, matches: 0, set: false };
		const gate = state.exactGate;
		// A count API's count is the request's whole size: COUNT_API_TOLERANCE a request (countapi.ts).
		const counted = sent.countApi;
		const tol = (messages: number, calls = 0, args = 0) =>
			counted ? COUNT_API_TOLERANCE : exactTolerance(sent.exactEntry, messages, sent.exactTemplate, calls, args);
		const appended = () => tol(ex.appendedMessages, ex.appendedCalls, ex.appendedArguments);
		// Gemini 4 bills a tool call with its thoughtSignature above the count: allowed on the surplus side only, so it
		// never widens the window a truncation could hide in.
		const surplusAllowance = counted?.kind === "gemini" ? GEMINI_SIGNED_CALL_ALLOWANCE * ex.appendedCalls : 0;
		const consecutive = !!prev && prev.seq === sent.seq - 1 && sent.appendOnly && !sent.afterLengthStop && !switched;
		const delta = consecutive ? reported - prev!.reported : 0;
		const exactDelta =
			consecutive && prev!.exactRendered !== undefined ? ex.rendered - prev!.exactRendered : undefined;
		// Appends whose delta the provider renders its own way skip exact growth (and the gate's match), and keep the
		// absolute bound and the reversed repeat, which count neither:
		// - on a tokenizer, tool calls over EXACT_CALL_SHARE of the append: it counts them as the engine sends them
		//   (JSON), a server through its template (GLM writes string values raw). A count API counts its own rendering;
		// - a system message in the append: a change to the tool list or the system prompt, which the provider applies
		//   to the request's tools and prompt, not as an appended message.
		const skipGrowth =
			exactDelta === undefined
				? undefined
				: !counted && ex.appendedCallTokens > 0 && ex.appendedCallTokens > EXACT_CALL_SHARE * ex.appendedRaw
					? `tool calls of ${ex.appendedCallTokens} exact tokens in an append of ${ex.appendedRaw}, over ${Math.round(EXACT_CALL_SHARE * 100)}%: a server renders them its own way`
					: ex.appendedSystem
						? "a change to the tool list or the system prompt in the append"
						: undefined;
		const fallback = ex.fallback;
		// The band and the calls' share are judged against the append's own size, not its delta: at a template's boundary
		// the delta can be negative (reasoning it stops rendering), and exact growth judges that correctly.
		const judged = exactDelta !== undefined && !fallback && !skipGrowth && ex.appendedBand <= 0.25 * ex.appendedRaw;
		// A count API's totals check is two-sided, so a generation with a constant excess never sets the gate. Gemini's
		// signed calls in the history bill above the count. (A Gemini request with an image is a fallback sample.)
		const totals = counted
			? reported >= ex.text - COUNT_API_TOLERANCE &&
				reported <=
					ex.text +
						COUNT_API_TOLERANCE +
						(counted.kind === "gemini" ? GEMINI_SIGNED_CALL_EXCESS * counted.signedCalls : 0)
			: reported >= ex.text - ex.band;
		if (!gate.set) {
			// An append with an image can't show a match: the provider prices images by its own rule.
			if (!judged || ex.appendedImages) return none;
			const off = delta - exactDelta!;
			const matches =
				off >= -(appended() + ex.appendedBand) && off <= appended() + ex.appendedBand + surplusAllowance && totals;
			gate.matches = matches ? gate.matches + 1 : 0;
			if (gate.matches >= EXACT_GATE_SAMPLES) {
				gate.set = true;
				log(`exactness gate set for ${key}: ${EXACT_GATE_SAMPLES} samples matched on deltas and totals`);
			}
			return none;
		}
		if (fallback) {
			log(`exact sample on the fallback rules: ${fallback}`);
			return none;
		}
		if (skipGrowth) log(`exact growth not judged: ${skipGrowth}`);
		// The absolute bound: a sample under its own text count is truncated, whatever its delta.
		const bound = ex.text - ex.band - appended() - EXACT_DRIFT_SHARE * ex.text;
		if (reported < bound)
			return {
				path: true,
				suspect: `reported ${reported}, under the request's exact text count ${ex.text} (band ${ex.band}, so at least ${Math.round(bound)})`,
				strong: false,
			};
		if (judged) {
			const shortfall = exactDelta! - delta - ex.appendedBand;
			const t = appended() + Math.round(EXACT_DRIFT_SHARE * Math.max(exactDelta!, 0));
			// A surplus is a count error, unless the append's images made it: those only add to what the provider reports.
			if (!ex.appendedImages && delta - exactDelta! > t + ex.appendedBand + surplusAllowance) {
				log(
					`exact count off: reported usage grew ${delta} for an exact append of ${exactDelta} (tolerance ${t}); a fallback sample`,
				);
				// The next sample's delta would start from this count: it is judged on the fallback rules too.
				return { path: false, strong: false, off: true };
			}
			if (shortfall > t && shortfall >= EXACT_MIN_SHORTFALL)
				return {
					path: true,
					suspect: `exact append ${exactDelta}, reported usage ${delta >= 0 ? "+" : ""}${delta}: ${shortfall} short (tolerance ${t})`,
					strong: shortfall > opts.silentStrongGrowth && shortfall > EXACT_STRONG_SHARE * exactDelta!,
				};
		}
		// The exact repeat, reversed: an honest request whose exact size is the maximum's reports exactly the maximum; a
		// truncated one is over it.
		if (reported === state.maxReported && state.maxRendered !== undefined && !sent.afterLengthStop) {
			const over = ex.rendered - state.maxRendered;
			if (over > tol(1))
				return {
					path: true,
					suspect: `reported exactly the previous maximum ${reported} again, ${over} exact tokens above the request that set it (tolerance ${tol(1)})`,
					strong: false,
				};
			log(
				`exact repeat not judged: reported exactly the previous maximum ${reported} again, ${over} exact tokens from the request that set it`,
			);
		}
		// An append-only sample the exact rules couldn't judge (its band, or a previous request not counted whole) falls to
		// the fallback rules; any other sample was judged here, by the bound and the repeat.
		return judged || !consecutive ? { path: true, strong: false } : none;
	}

	function calibrate(assistant: AssistantMessage, ctx: ExtensionContext): void {
		st.overflowRetries = 0;
		st.outputRetries = 0;
		st.lastOutputProgress = true;
		const usage = assistant.usage;
		const reported = usage.input + usage.cacheRead + usage.cacheWrite;
		const sent = st.lastSent;
		st.lastSent = undefined;
		if (sent && reported <= 0) {
			const state = core.modelState(sent.key);
			state.noUsage = (state.noUsage ?? 0) + 1;
		}
		// D24: the upstream provider that served this response, if its stream named one.
		const servedBy = st.streamProvider;
		st.streamProvider = undefined;
		if (!sent || sent.estimate <= 0 || reported <= 0) return;
		// 0.9.0: a provider count that settled in time makes this an exact sample (countapi.ts).
		core.countApi?.apply(sent);
		const key = sent.key;
		const state = core.modelState(key);
		const switched = servedBy !== undefined && state.servedBy !== undefined && servedBy !== state.servedBy;
		const servedBefore = state.servedBy;
		if (servedBy !== undefined) state.servedBy = servedBy;
		// D24: at a switch, the previous provider's running maximum and evidence are set aside and the new one's
		// restored (N1, N2: evidence and a learned window come from one provider). The new provider's last sample
		// in the same append chain, if any, is the reference this sample is judged against (S1).
		let reference: { seq: number; reported: number; chain: number; cum: number; slack: number } | undefined;
		if (switched && servedBefore !== undefined && servedBy !== undefined) {
			if (!state.providerParked) state.providerParked = new Map();
			const parked = state.providerParked;
			parked.set(servedBefore, {
				maxReported: state.maxReported,
				maxExpected: state.maxExpected,
				maxEstimate: state.maxEstimate,
				maxShape: state.maxShape,
				suspects: state.suspects,
				marginals: state.marginals,
			});
			const back = parked.get(servedBy);
			parked.delete(servedBy);
			state.maxReported = back?.maxReported ?? 0;
			state.maxExpected = back?.maxExpected;
			state.maxEstimate = back?.maxEstimate;
			state.maxShape = back?.maxShape;
			state.suspects = back?.suspects ?? [];
			state.marginals = back?.marginals ?? [];
			const last = state.providerLast?.get(servedBy);
			reference = last && last.chain === sent.chain ? last : undefined;
			log(
				reference
					? `serving provider changed (${servedBefore} -> ${servedBy}): judged against ${servedBy}'s sample ${sent.seq - reference.seq} request(s) back`
					: `serving provider changed (${servedBefore} -> ${servedBy}): no sample from ${servedBy} since the last cut; the usage sample is not judged for truncation`,
			);
		}
		const sample = reported / sent.estimate;
		pushBounded(stats.calibrationSamples, sample);
		// Silent truncation. A provider that drops part of an oversized request reports less than it
		// was sent. Between two consecutive requests whose message list only grew, reported usage must
		// grow by about what was appended (text only: image costs differ too much between providers).
		// A sample that does not is quarantined: it is evidence, and it never moves the ratio or the
		// running maximum. A sample reporting exactly the running maximum again while it was expected
		// above it, or below it within the allowance silentEstimateError, is evidence too (servers that
		// fill their context report exactly the limit).
		const ratioBefore = core.clampRatio(state.ratio);
		const expected = sent.estimate * ratioBefore;
		const prev = state.lastSample;
		let suspect: string | undefined;
		let strong = false;
		const max = state.maxReported;
		// The exact-repeat rule below compares with the largest usage ever reported: only with settled
		// calibration (not during warm-up or after a model switch) and only for a different request than
		// the one that set it (identical windows report identical counts). Two requests are the same when their
		// shapes match (the same messages, by identity) and their own estimates are within 0.5%. The estimates, not
		// the expected sizes: an identical resend's expected size moves with the ratio step after the first answer,
		// and with the allowance below the maximum that step alone would pass. The shape too: a different request,
		// such as the first after a cut, can land within 0.5% of the maximum's estimate.
		const settledAtMax = max > 0 && state.samples >= opts.silentSettledSamples;
		// 0.9.0: detection on exact counts (design section 5). The gate, then exact growth on raw deltas, the absolute
		// bound and the reversed exact repeat; a sample they don't judge falls to the fallback rules below.
		const exact =
			opts.silentDetection === "off"
				? { path: false, strong: false }
				: judgeExact(state, sent, reported, prev, switched);
		const exactPath = exact.path;
		// Both requests, for the log: shape (12 hex) and estimate, this one's and the maximum-setter's.
		const requests = () =>
			`shape ${sent.shapeHash.slice(0, 12)}, the maximum's ${(state.maxShape ?? "none").slice(0, 12)}; estimate ${sent.estimate}, the maximum's ${state.maxEstimate}`;
		const sameRequest =
			sent.shapeHash === state.maxShape &&
			Math.abs(sent.estimate - (state.maxEstimate ?? 0)) < 0.005 * sent.estimate;
		const levelRepeat = settledAtMax && !sameRequest;
		// A sample whose growth falls short but not far enough to be evidence never clears evidence.
		let marginal = false;
		// ADR 0033: marginal by its growth (not a length stop or an unjudged switch), with its log text.
		let short: string | undefined;
		// Only judged samples (the growth rule or the exact-repeat rule compared them) can be suspects;
		// unjudged ones (small appends, the sample after a length stop, warm-up after a model switch, no
		// append-only predecessor) are skipped and do not reset the count.
		// A request right after an answer cut at the output limit is never evidence on its own: what the
		// provider counts of a cut answer is provider-specific. It cannot clear evidence either.
		if (opts.silentDetection === "off") {
			// Silent-truncation detection disabled for this session; ratio calibration still proceeds.
		} else if (sent.afterLengthStop) {
			marginal = true;
			log("length stop: the next usage sample is not judged for truncation");
		} else if (switched && !reference) {
			// D24: a router (OpenRouter) moved the model to another upstream provider, which counts the same request
			// differently, and that provider served nothing since the last cut: nothing to judge this sample against.
			marginal = true;
		} else if (sent.reasoningDropped && !exactPath) {
			// 0.9.0: the template stopped rendering earlier turns' reasoning here, so the provider's count fell by it:
			// this append's growth says nothing. Not judged, and, as after a length stop, it can't clear evidence.
			marginal = true;
			log("reasoning the template no longer renders left the request: its growth is not judged");
		} else if (exactPath) {
			if (exact.suspect) {
				suspect = exact.suspect;
				strong = exact.strong;
			}
		} else if (reference || (prev && prev.seq === sent.seq - 1 && sent.appendOnly)) {
			// The previous sample, or at a switch the new provider's own last sample in this append chain (D24):
			// usage must have grown by about the text appended since.
			const base = reference ?? (prev as { seq: number; reported: number });
			// D24 notice gap (0.6.0): the request's own pre-cut notice is appended too, and the provider counts it.
			const grow =
				(reference ? sent.cum - reference.cum : sent.appendedText - sent.noticeDrop + sent.noticeAdd) * ratioBefore;
			const delta = reported - base.reported;
			// The shortfall is judged against the append's floor (textTokensFloor), which prices runs of one character
			// and other repetition near what tokenizers count: honest test reporters, rules, bars, base64 of sparse
			// data, blank lines and comment-marker lines otherwise read as most of the append missing.
			// D24: at a provider switch the span is a chain sum, and so is what its floor takes off it.
			// The floor prices text near what tokenizers count, so a session ratio above 1 (repository listings and search
			// output reach 1.2 to 1.35, source maps about 3) would inflate it: the floor's judged growth takes the ratio at
			// most 1. A ratio below 1 still applies.
			const slack = reference ? sent.slack - reference.slack : sent.appendedSlack;
			const judged = Math.max(0, (grow / ratioBefore - slack) * Math.min(ratioBefore, 1));
			pushBounded(stats.growthChecks, { seq: sent.seq, grow, delta, reference: reference !== undefined });
			const shown = `${Math.round(grow)} tokens appended, reported usage ${delta >= 0 ? "+" : ""}${delta}`;
			// An honest provider cannot report the same or less after text was appended, however little.
			if (delta <= 0 && grow >= opts.silentZeroGrowthFloor) {
				suspect = shown;
				strong = true;
			}
			// Otherwise an absolute floor: an honest provider counts the appended part exactly; only its
			// estimate varies, so small appends say little.
			else if (judged >= opts.silentMinGrowth) {
				if (delta < opts.silentShortfall * judged && meetsSizeGuard(expected, max)) {
					suspect = shown;
					// Most of a large append unaccounted for. On ordinary text the estimator's classes stay within
					// 0.85-1.12 of o200k and GLM (a chars/4 count within 3x), but textTokens overcounts repetition
					// many times over, so the check is made against the floor. Measured, not proved: in the floor
					// sweep (floor-sweep.test.ts, seeded honest text counted with o200k and GLM) no case is below
					// 0.25 of it in real tokens, and the known honest shapes between 0.25 and 0.5 are marginal
					// (ADR 0033); other text can fall lower.
					strong = judged >= opts.silentStrongGrowth && delta < opts.silentStrongShortfall * judged;
				} else if (delta < opts.silentMarginal * judged) {
					marginal = true;
					// ADR 0033: the pair's marginal side has the evidence side's size guard. A request far below the
					// largest usage the provider already reported cannot have been truncated by it.
					if (meetsSizeGuard(expected, max)) short = `${shown} (marginal)`;
				}
			}
		}
		if (
			opts.silentDetection !== "off" &&
			!suspect &&
			!exactPath &&
			!sent.afterLengthStop &&
			(!switched || reference !== undefined) &&
			levelRepeat &&
			repeatsMaximum(expected, reported, max, opts.silentEstimateError)
		) {
			// The log shows what the rule compared: the expected size against the range it accepts.
			const lowest = Math.round((1 - opts.silentEstimateError) * reported);
			suspect = `reported exactly the previous maximum ${reported} again, expected about ${Math.round(expected)} (accepted from ${lowest} to ${Math.round(1.6 * reported)}); ${requests()}`;
		} else if (
			opts.silentDetection !== "off" &&
			!suspect &&
			!exactPath &&
			!sent.afterLengthStop &&
			(!switched || reference !== undefined) &&
			settledAtMax &&
			sameRequest &&
			repeatsMaximum(expected, reported, max, opts.silentEstimateError)
		) {
			// The same request again (a resend reports the same count): no evidence. Logged, so tests can count it.
			log(
				`exact repeat not judged: reported exactly the previous maximum ${reported} again for the same request (${requests()}); expected about ${Math.round(expected)}, the maximum's ${Math.round(state.maxExpected ?? 0)}`,
			);
		}
		// ADR 0033: marginal samples older than the evidence span are forgotten, as weak evidence is.
		const inSpan = (e: { sample: number }) => state.samples - e.sample < opts.silentEvidenceSpan;
		const marginals = opts.silentMarginalPair ? (state.marginals ?? []).filter(inSpan) : [];
		state.marginals = marginals;
		// A marginal sample with an evidence sample in the span is the pair's second suspect: quarantined like evidence.
		const pairs =
			!suspect &&
			short !== undefined &&
			opts.silentMarginalPair &&
			completesMarginalPair("marginal", state.suspects.filter(inSpan).length, marginals.length);
		if (pairs) suspect = short;
		if (
			!suspect &&
			!sent.afterLengthStop &&
			!sent.reasoningDropped &&
			!switched &&
			prev &&
			prev.seq === sent.seq - 1 &&
			sent.appendOnly
		)
			checkReplay(key, sent, reported - prev.reported, ctx);
		// A sample whose count was off leaves no exact reference: the next delta would start from it.
		state.lastSample = {
			seq: sent.seq,
			reported,
			...(sent.exactRequest && !exact.off ? { exactRendered: sent.exactRequest.rendered } : {}),
		};
		if (servedBy !== undefined) {
			if (!state.providerLast) state.providerLast = new Map();
			state.providerLast.set(servedBy, {
				seq: sent.seq,
				reported,
				chain: sent.chain,
				cum: sent.cum,
				slack: sent.slack,
			});
		}
		// D14: as long as the evidence span, so an answer truncated long before detection can still be named.
		state.recent = [
			...state.recent.slice(-(opts.silentEvidenceSpan - 1)),
			{
				at: assistant.timestamp,
				expected,
				reported,
				ratio: state.ratio,
				suspect,
				...(short !== undefined ? { marginal: true } : {}),
				chain: sent.chain,
				provider: state.servedBy,
			},
		];
		if (suspect) {
			// ADR 0033: a lone evidence sample (not strong: that one acts alone; not a second: that one detects anyway) with
			// marginal samples earlier in the span. They were not quarantined when judged, since nothing marked them then;
			// they join the evidence now, and detection restores the ratio from before the first of them.
			const alone = state.suspects.filter(inSpan).length === 0;
			const joining =
				!pairs && !strong && alone && completesMarginalPair("evidence", 0, marginals.length) ? marginals : [];
			for (const m of joining) {
				const r = state.recent.find((s) => s.at === m.at && s.reported === m.reported);
				if (r) r.suspect = m.why;
			}
			if (pairs) log("silent truncation: a marginal sample with evidence earlier in the span");
			if (joining.length > 0)
				log(`silent truncation: ${joining.length} marginal sample(s) earlier in the span join this evidence`);
			state.marginals = [];
			state.suspects = [
				...joining,
				...state.suspects.filter((e) => state.samples - e.sample < opts.silentEvidenceSpan),
				{ reported, at: assistant.timestamp, sample: state.samples, why: suspect },
			];
			log(
				`silent truncation evidence ${state.suspects.length}/${opts.silentSuspects}${strong ? " (strong)" : ""}: ${suspect}; sample quarantined`,
			);
			// One strong sample acts at once; otherwise act on the second suspect among judged samples. Making
			// strong samples wait for a second would let truncating servers that drop whole messages answer
			// several times from truncated input before detection. Only a clean sample above the running
			// maximum clears the evidence (below); a clean sample below it does not.
			if (strong || state.suspects.length >= opts.silentSuspects) detectSilentTruncation(key, state, ctx);
			return;
		}
		// A clean sample above everything reported so far clears the evidence (the provider processed more
		// than the suspected limit). A truncated request may report only what the server kept, so a value
		// above that remainder proves nothing.
		if (
			state.suspects.length > 0 &&
			!marginal &&
			reported > Math.max(state.maxReported, ...state.suspects.map((e) => e.reported)) * (1 + opts.plateauFlatness)
		) {
			log(`silent truncation evidence cleared: ${reported} reported`);
			state.suspects = [];
		}
		// ADR 0033: the same rule forgets marginal samples; a marginal sample is kept for a pair.
		if (!marginal && clearsMarginals(reported, state.maxReported, marginals, opts.plateauFlatness)) {
			log(`silent truncation marginal samples cleared: ${reported} reported`);
			// ADR 0034: a cleared marginal sample was judged honest, so it no longer starts a rescale of its chain.
			for (const m of marginals) {
				const r = state.recent.find((s) => s.at === m.at && s.reported === m.reported);
				if (r) delete r.marginal;
			}
			state.marginals = [];
		}
		if (short !== undefined && opts.silentMarginalPair) {
			state.marginals = [
				...state.marginals,
				{ reported, at: assistant.timestamp, sample: state.samples, why: short },
			];
			log(`silent truncation marginal sample: ${short}; kept for a pair with evidence`);
		}
		if (reported > state.maxReported) {
			state.maxReported = reported;
			state.maxExpected = expected;
			state.maxEstimate = sent.estimate;
			state.maxShape = sent.shapeHash;
			state.maxRendered = sent.exactRequest?.rendered;
		}
		const alpha = state.samples < 3 ? 0.5 : 0.2;
		const previous = state.ratio;
		state.ratio = core.clampRatio(state.samples === 0 ? sample : state.ratio * (1 - alpha) + sample * alpha);
		state.samples++;
		let dirty = Math.abs(state.ratio - previous) / previous > 0.03 || state.samples % 50 === 0;
		// 0.9.0: a request counted whole teaches its exact key's ratio as well, on the same clean samples. Detection
		// still reads the estimate and the fallback ratio.
		if (sent.exact !== undefined && sent.exact > 0 && sent.exactKey) {
			const exact = core.modelState(sent.exactKey);
			const exactSample = reported / sent.exact;
			const a = exact.samples < 3 ? 0.5 : 0.2;
			const before = exact.ratio;
			exact.ratio = core.clampRatio(exact.samples === 0 ? exactSample : exact.ratio * (1 - a) + exactSample * a);
			exact.samples++;
			if (Math.abs(exact.ratio - before) / before > 0.03 || exact.samples % 50 === 0)
				core.persistModel(sent.exactKey);
		}
		// H3: count clean requests near a learned limit, then re-probe toward the declared window.
		// H8: only evidence retires a learned limit: a successful request above it. Stepping up to the
		// declared window does not, so a re-probe that fails near the old limit still counts as a
		// confirmation (with the 200k ceiling a 100k limit re-probes at 150k, whose band barely passes 100k).
		const learned = state.learned;
		// A plateau window is re-probed only when detection scheduled it (probeAfter finite).
		const probeable = learned && (learned.source !== "plateau" || Number.isFinite(learned.probeAfter));
		if (learned && probeable && learned.confirmations < opts.probeConfirmations) {
			const evidence = learned.evidenceAbove ?? learned.base;
			if (learned.window > learned.base && reported > evidence) {
				state.learned = undefined;
				stats.probes.push({ key, from: learned.window, to: learned.declared });
				log(`probe: ${reported} > ${evidence} succeeded at ${learned.window} (learned window retired)`);
				dirty = true;
			} else if (learned.window < learned.declared) {
				// D12: for a silent-learned window, "near" is half the engine's lowest possible high-water mark.
				// The engine does not send more than its high-water mark (0.75 x (window - reserve), as little as
				// 0.6 x window), so half the window was unreachable whenever appends exceeded about a tenth of it and
				// the re-probe that retires a false detection never started. Overflow-learned windows keep H3's rule.
				const near = learned.source === "plateau" ? 0.5 * opts.highWater * (1 - opts.outputReserveFraction) : 0.5;
				if (reported >= near * learned.window) learned.cleanNear++;
				if (learned.cleanNear >= learned.probeAfter) {
					const from = learned.window;
					const next = from + Math.max(0.5 * (learned.declared - from), 0.25 * from);
					learned.window = next >= 0.9 * learned.declared ? learned.declared : Math.floor(next);
					learned.cleanNear = 0;
					stats.probes.push({ key, from, to: learned.window });
					if (learned.source === "plateau") {
						state.silentProbes++;
						log(
							`probe: silent-learned window ${from} -> ${learned.window} (re-probe ${state.silentProbes}/${opts.silentReprobes} this session; a truncated probe answer is named)`,
						);
					} else log(`probe: ${from} -> ${learned.window}`);
					dirty = true;
				}
			}
		}
		if (dirty) core.persistModel(key);
	}
	core.calibrate = calibrate;

	// D24: OpenRouter's stream chunks name the upstream provider serving the request (top-level `provider`).
	core.pi.on("provider_stream_event", (event) => {
		const served = (event.data as { provider?: unknown } | null | undefined)?.provider;
		if (typeof served === "string" && served.length > 0) st.streamProvider = served;
	});

	/**
	 * Silent truncation found. The largest usage the provider ever reported is the window it
	 * really processes: learn it for this session (never re-probed: probing would truncate again),
	 * restore the ratio from before the affected samples, and name them (G2).
	 */
	function detectSilentTruncation(key: string, state: ModelState, ctx: ExtensionContext): void {
		const limits = core.resolveLimits(ctx);
		const max = Math.max(state.maxReported, ...state.suspects.map((e) => e.reported));
		const window = Math.min(limits.window, Math.floor(max));
		// Affected: the quarantined samples; samples that reported exactly what a quarantined one did (a
		// server that fills its context reports the limit every time); samples at the maximum that fell
		// clearly short of their expectation; and (D14) every sample expected above the learned window by
		// more than plateauFlatness. Once the window is known, a request that size cannot have been processed
		// whole, even when its usage grew by about its append (a server that dropped an old message smaller
		// than the append).
		const suspectCounts = new Set(state.suspects.map((e) => e.reported));
		// D24: only the samples of the provider being judged (all of them when responses name none).
		const affected = state.recent.filter(
			(s) =>
				s.provider === state.servedBy &&
				(s.suspect !== undefined ||
					suspectCounts.has(s.reported) ||
					(s.reported >= max * (1 - opts.plateauFlatness) &&
						s.expected > s.reported * (1 + opts.plateauFlatness)) ||
					s.expected > window * (1 + opts.plateauFlatness)),
		);
		if (affected.length > 0) state.ratio = affected[0].ratio;
		// ADR 0034: names only (namedSamples); the restored ratio above comes from today's affected set.
		const named = namedSamples(
			state.recent.filter((s) => s.provider === state.servedBy),
			affected,
			window,
			opts.plateauFlatness,
			core.clampRatio,
			opts.silentNameRescale,
		);
		if (named.length > affected.length)
			log(
				`silent truncation: ${named.length - affected.length} more answer(s) named at the ratio from before their chain's first doubtful sample`,
			);
		const probing = state.learned?.source === "plateau" && state.learned.window > state.learned.base;
		// Re-probe only an implausibly small window (below silentReprobeBelow of the planning window), and
		// at most silentReprobes times per session: against a real silent truncator a probe costs a truncated
		// answer, while a false detection can land at about a tenth of a 200k window.
		const reprobe =
			window < opts.silentReprobeBelow * limits.metadataWindow && state.silentProbes < opts.silentReprobes;
		state.learned = {
			window,
			base: window,
			declared: limits.metadataWindow,
			source: "plateau",
			confirmations: reprobe ? 0 : opts.probeConfirmations,
			cleanNear: 0,
			probeAfter: reprobe ? opts.probeAfterUnparsed : Number.POSITIVE_INFINITY,
			evidenceAbove: window,
			scope: "session",
		};
		stats.plateaus.push({ key, window });
		stats.learnedWindows.push({ key, window, source: "plateau", confirmations: 0 });
		core.persistModel(key);
		log(
			`silent truncation: ${state.suspects.map((e) => e.why).join("; ")}; largest usage ever reported ${max}; window -> ${window} (this session only)${probing ? "; the re-probe was truncated" : ""}; ${reprobe ? `re-probe after ${opts.probeAfterUnparsed} clean requests (${state.silentProbes}/${opts.silentReprobes} used)` : "not re-probed"}`,
		);
		st.pendingPlateau = { key, window, max, samples: named, probing };
		state.recent = [];
		state.suspects = [];
		state.marginals = [];
		state.history = [];
	}

	/** G2: name the answers produced from truncated input, in the log, a warning and a session entry. */
	function reportPlateau(ctx: ExtensionContext, drafts: SessionBoundaryDraft[]): void {
		const pending = st.pendingPlateau;
		st.pendingPlateau = undefined;
		if (!pending) return;
		const assistants = ctx.sessionManager
			.getBranch()
			.filter((e) => e.type === "message" && e.message.role === "assistant");
		const turns: TruncatedTurn[] = pending.samples.map((s) => {
			const assistantIndex = assistants.findIndex(
				(e) => e.type === "message" && (e.message as AssistantMessage).timestamp === s.at,
			);
			return {
				entryId: assistantIndex >= 0 ? assistants[assistantIndex].id : undefined,
				turn: assistantIndex >= 0 ? assistantIndex + 1 : undefined,
				at: new Date(s.at).toISOString(),
				expected: Math.round(s.expected),
				reported: s.reported,
				// During a re-probe, the answers to requests above the learned window are the probe's.
				...(pending.probing && s.expected > pending.window ? { probe: true } : {}),
			};
		});
		const state = core.modelState(pending.key);
		if (state.learned?.source === "plateau") state.learned.truncatedTurns = turns;
		stats.plateauReports.push({ key: pending.key, window: pending.window, turns });
		for (const t of turns) {
			log(
				`plateau: truncated ${t.probe ? "probe answer" : "answer"} entry=${t.entryId ?? "?"} turn=${t.turn ?? "?"} at=${t.at} expected~${t.expected} processed=${t.reported}`,
			);
		}
		drafts.push({
			type: "custom",
			customType: STATE_TYPE,
			data: { kind: "plateau", key: pending.key, window: pending.window, turns },
		});
		drafts.push({ type: "custom", customType: STATE_TYPE, data: core.snapshot(pending.key) });
		state.warnedPlateau = true;
		const named = turns
			.map(
				(t) => `turn ${t.turn ?? "?"} (entry ${t.entryId ?? "?"}, ${t.at}${t.probe ? ", a re-probe answer" : ""})`,
			)
			.join("; ");
		ctx.ui.notify(
			`context-engine: ${pending.key} silently truncated its input at about ${Math.floor(pending.max)} tokens (reported usage fell short of what the requests carried). ` +
				`${answersProduced(turns.length)} without part of their input (the provider may have dropped the start of the request: system prompt, window header, pinned task) and may be unreliable: ${named}. ` +
				`The window is now ${pending.window} tokens for this session only; /${opts.commandName} reset-limits clears it.`,
			"warning",
		);
	}
	core.reportPlateau = reportPlateau;
}
