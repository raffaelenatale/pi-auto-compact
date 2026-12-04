/**
 * pi-auto-compact — context compaction at logical checkpoints.
 *
 * Long sessions have natural checkpoints (a task closed, a phase finished, a
 * change of focus). Compacting there, with instructions about what the next
 * work needs, keeps a better summary than waiting for the context threshold.
 *
 * Entry points:
 * - `/auto-compact [focus]` — the agent writes a compaction prompt for the
 *   described focus (default: continue the most recent work) and runs it
 *   through the `auto_compact` tool. There is no fixed template: what to keep
 *   is always the agent's judgment.
 * - `/auto-compact status` — show configuration and current usage.
 * - Tool `auto_compact` — the model compacts on its own at a checkpoint.
 * - Event `auto-compact:request` — other extensions (e.g. Convoy) request a
 *   compaction: `{ reason?, instructions?, force?, resume? }`. With `resume`,
 *   the agent restarts on that message after compacting, without the user.
 *   Outcomes are emitted on `auto-compact:result`.
 * - `globalThis.__pi_auto_compact_request(payload, ctx)` — same request for
 *   code that cannot reach the event bus.
 *
 * Compaction runs through pi's native `ctx.compact({ customInstructions })`.
 * That call aborts any active agent run, so nothing compacts mid-run: the tool,
 * and any request arriving while the agent is busy, is scheduled and runs on
 * `agent_settled`, when the agent is idle — the same clean state as the native
 * /compact, with no abort error.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { pruneConfigFromEnv, planPrune, withStash } from "./prune.ts";
import { createStash, defaultStashRoot, sweepStash } from "./stash.ts";
import { formatStats, readStats, recordStat, statsFileFromEnv, summarizeStats, trimStats } from "./stats.ts";

export const REQUEST_EVENT = "auto-compact:request";
export const RESULT_EVENT = "auto-compact:result";
/** Automatic resumes allowed without user input in between (loop guard). */
export const MAX_AUTO_RESUMES = 3;
/** Context growth required before retrying an automatic compaction that failed. */
export const AUTO_RETRY_MARGIN_TOKENS = 25_000;

/** Thinking levels from lowest to highest. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingSetting = (typeof THINKING_LEVELS)[number];

export interface AutoCompactConfig {
	enabled: boolean;
	/** Ceiling, as % of the context window, for the checkpoint point (see `checkpointTokens`). */
	thresholdPercent: number;
	/**
	 * Unforced, model-led checkpoint compactions (the `auto_compact` tool, event requests) run
	 * from this many context tokens, or from `thresholdPercent` of the window if that is lower.
	 */
	checkpointTokens: number;
	/**
	 * Context tokens at which the extension compacts on its own when the agent is idle; 0 turns it off.
	 * Windows no larger than this are never compacted automatically: pi's own overflow compaction
	 * covers them, and pruning keeps their context small.
	 */
	autoTokens: number;
	/**
	 * Thinking level cap while compacting, or `null` to keep the session's level.
	 * pi gives the summary a small output budget and thinking counts against it:
	 * at high levels the summary is truncated ("generation hit the token cap").
	 */
	compactThinking: ThinkingSetting | null;
}

export const DEFAULT_CONFIG: AutoCompactConfig = {
	enabled: true,
	thresholdPercent: 60,
	checkpointTokens: 80_000,
	autoTokens: 200_000,
	compactThinking: "low",
};

/** The level to use while compacting: the cap if the current level is above it, else `null` (no change). */
export function thinkingForCompaction(current: string | undefined, cap: ThinkingSetting | null): ThinkingSetting | null {
	if (!cap || !current) return null;
	const have = THINKING_LEVELS.indexOf(current as ThinkingSetting);
	const want = THINKING_LEVELS.indexOf(cap);
	return have > want && want >= 0 ? cap : null;
}

export interface CompactRequest {
	reason?: string;
	/** Compaction prompt (what to preserve). Without it pi uses its native summary prompt. */
	instructions?: string;
	/** Bypass the threshold. When omitted, non-empty `instructions` imply `force`. */
	force?: boolean;
	/** Sent to the agent after a successful compaction, starting a new turn, so work continues without the user. */
	resume?: string;
	source?: string;
}

export type Decision = { action: "compact" | "skip" | "busy"; detail: string; instructions?: string };

/** What pi reports about the context; any field may be unknown (e.g. right after a compaction). */
export interface ContextUsageInfo {
	tokens: number | null;
	window: number | null;
	percent: number | null;
}

const kilo = (n: number) => `${Math.round(n / 1000)}k`;

/** Context tokens from which a model-led checkpoint compaction is allowed for this window. */
export function checkpointPoint(window: number, config: AutoCompactConfig): number {
	return Math.min(config.checkpointTokens, Math.floor((window * config.thresholdPercent) / 100));
}

/** Context tokens at which the extension compacts on its own, or `null` when it never does for this window. */
export function autoPoint(window: number, config: AutoCompactConfig): number | null {
	return config.autoTokens > 0 && window > config.autoTokens ? config.autoTokens : null;
}

/** Pure decision: should this request compact given usage and in-flight state? */
export function decide(
	request: CompactRequest,
	config: AutoCompactConfig,
	usage: ContextUsageInfo,
	compacting: boolean,
): Decision {
	const instructions = request.instructions?.trim() || undefined;
	if (compacting) return { action: "busy", detail: "a compaction is already in flight", instructions };
	if (!config.enabled) return { action: "skip", detail: "auto-compact is disabled", instructions };
	if (request.force ?? Boolean(instructions)) return { action: "compact", detail: "", instructions };
	const automatic = request.source === "auto";
	if (usage.tokens !== null && usage.window !== null) {
		const point = automatic ? autoPoint(usage.window, config) : checkpointPoint(usage.window, config);
		if (point === null) return { action: "skip", detail: `${kilo(usage.window)} window: left to pi's own compaction`, instructions };
		if (usage.tokens < point) {
			return { action: "skip", detail: `context ${kilo(usage.tokens)} tokens below threshold ${kilo(point)}`, instructions };
		}
		return { action: "compact", detail: "", instructions };
	}
	// Window or token count unknown: only a checkpoint request may fall back to the percentage.
	if (automatic || usage.percent === null) return { action: "skip", detail: "context usage unknown", instructions };
	if (usage.percent < config.thresholdPercent) {
		return { action: "skip", detail: `context usage ${usage.percent}% below threshold ${config.thresholdPercent}%`, instructions };
	}
	return { action: "compact", detail: "", instructions };
}

/** Parses a token count: `200000`, `200k`, `1m`. Returns `undefined` for anything else. */
export function parseTokens(raw: string | undefined): number | undefined {
	const match = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(raw?.trim() ?? "");
	if (!match) return undefined;
	const scale = { k: 1_000, m: 1_000_000 }[match[2]?.toLowerCase() as "k" | "m"] ?? 1;
	return Math.round(Number(match[1]) * scale);
}

export function mergeConfig(base: AutoCompactConfig, overrides: Partial<AutoCompactConfig> | undefined): AutoCompactConfig {
	const merged: AutoCompactConfig = { ...base };
	if (!overrides) return merged;
	if (typeof overrides.enabled === "boolean") merged.enabled = overrides.enabled;
	if (typeof overrides.thresholdPercent === "number" && Number.isFinite(overrides.thresholdPercent)) {
		merged.thresholdPercent = Math.min(100, Math.max(0, overrides.thresholdPercent));
	}
	if (typeof overrides.checkpointTokens === "number" && Number.isFinite(overrides.checkpointTokens)) {
		merged.checkpointTokens = Math.max(0, Math.floor(overrides.checkpointTokens));
	}
	if (typeof overrides.autoTokens === "number" && Number.isFinite(overrides.autoTokens)) {
		merged.autoTokens = Math.max(0, Math.floor(overrides.autoTokens));
	}
	if (overrides.compactThinking === null || THINKING_LEVELS.includes(overrides.compactThinking as ThinkingSetting)) {
		merged.compactThinking = overrides.compactThinking ?? null;
	}
	return merged;
}

/**
 * Reads `PI_AUTO_COMPACT` (`0`/`false` disables), `PI_AUTO_COMPACT_THRESHOLD` (%),
 * `PI_AUTO_COMPACT_CHECKPOINT_TOKENS`, `PI_AUTO_COMPACT_AUTO_TOKENS` (0 = never on its own; `200k`, `1m` accepted)
 * and `PI_AUTO_COMPACT_THINKING` (a level, or `keep`).
 */
export function configFromEnv(env: Record<string, string | undefined>): AutoCompactConfig {
	const flag = env.PI_AUTO_COMPACT?.trim().toLowerCase();
	const thinking = env.PI_AUTO_COMPACT_THINKING?.trim().toLowerCase();
	return mergeConfig(DEFAULT_CONFIG, {
		compactThinking: thinking === "keep" ? null : (thinking as ThinkingSetting | undefined),
		enabled: flag === "0" || flag === "false" ? false : undefined,
		thresholdPercent: env.PI_AUTO_COMPACT_THRESHOLD ? Number(env.PI_AUTO_COMPACT_THRESHOLD) : undefined,
		checkpointTokens: parseTokens(env.PI_AUTO_COMPACT_CHECKPOINT_TOKENS),
		autoTokens: parseTokens(env.PI_AUTO_COMPACT_AUTO_TOKENS),
	});
}

export const DEFAULT_FOCUS = "continue working on the most recent work";

/** Message sent to the agent by `/auto-compact [focus]`. */
export function compactPromptRequest(focus?: string): string {
	const target = focus?.trim() || DEFAULT_FOCUS;
	return [
		`Compact your context now, for this focus: "${target}".`,
		"1. Write a compaction prompt in the language of this conversation, optimized for that focus: what the next work needs kept verbatim (e.g. decisions, current state, next steps, open questions, file paths, commits) and what can be dropped. Use your judgment: there is no fixed template.",
		"2. Call the `auto_compact` tool with `force: true` and `instructions` set to that prompt.",
		"Do not do any other work in this turn.",
	].join("\n");
}

export const TOOL_GUIDELINES = [
	"Use `auto_compact` when the user asks to compact, or at a real checkpoint (a task or phase is finished and the next work has a different focus) while context usage is high.",
	"Make `auto_compact` the last action of the turn: the context is compacted right after this turn ends, so close the turn with a short final message and no further work.",
	"In `instructions`, write the compaction prompt yourself: what the next work needs kept verbatim and what can be dropped. Set `force: true` only when the user asked for the compaction.",
	"When you compact on your own in the middle of a longer task, set `resume` to the message that restarts the work (the next step): the agent then continues after the compaction without waiting for the user.",
];

export default function autoCompactExtension(pi: ExtensionAPI): void {
	const events = (pi as any).events as
		| { on(name: string, handler: (data: any) => void): any; emit(name: string, data: unknown): void }
		| undefined;
	const config = configFromEnv(process.env);
	const prune = pruneConfigFromEnv(process.env);
	const stashRoot = defaultStashRoot(process.env);
	const statsFile = statsFileFromEnv(process.env);
	const sessionOf = (ctx: any): string | undefined => {
		const id = ctx?.sessionManager?.getSessionId?.();
		return typeof id === "string" ? id : undefined;
	};
	let compacting = false;
	/** Scheduled request; started on agent_settled, when no run is active. */
	let pending: { request: CompactRequest; instructions?: string } | null = null;
	/** Automatic resumes since the last user input (loop guard). */
	let resumes = 0;
	/** Estimated tokens just trimmed by pruning: pi's usage figure only catches up on the next response. */
	let pruned = 0;
	/** After a failed automatic compaction: no new attempt until the context reaches this many tokens. */
	let autoHold = 0;
	/**
	 * pi's event bus passes only the payload, never a context: keep the latest
	 * context seen by lifecycle handlers for requests coming from other extensions.
	 */
	let lastCtx: any = null;
	const remember = (ctx: any) => {
		if (ctx && typeof ctx === "object") lastCtx = ctx;
	};

	/** Context usage as pi reports it, minus what pruning has just trimmed. */
	const usageOf = (ctx?: ExtensionContext | null): ContextUsageInfo => {
		const usage = ctx?.getContextUsage?.();
		const tokens = typeof usage?.tokens === "number" ? Math.max(0, usage.tokens - pruned) : null;
		const window = typeof usage?.contextWindow === "number" && usage.contextWindow > 0 ? usage.contextWindow : null;
		const percent = tokens !== null && window !== null ? Math.round((tokens * 1000) / window) / 10 : typeof usage?.percent === "number" ? usage.percent : null;
		return { tokens, window, percent };
	};

	const announce = (payload: { status: string; reason?: string; detail?: string; resumed?: boolean }) => {
		try {
			events?.emit(RESULT_EVENT, payload);
		} catch {}
	};

	type Outcome = { status: "started" | "scheduled" | "skip" | "busy" | "error"; detail?: string };

	/**
	 * Runs the guards, then compacts now or schedules it for agent_settled.
	 * It defers when asked to (the tool, always mid-run) or when the agent is
	 * busy: ctx.compact() would abort the active run.
	 */
	const handle = (request: CompactRequest, ctx: any, deferred = false): Outcome => {
		const decision = decide(request, config, usageOf(ctx), compacting || pending !== null);
		if (decision.action !== "compact") {
			announce({ status: decision.action === "busy" ? "busy" : "skipped", reason: request.reason, detail: decision.detail });
			return { status: decision.action, detail: decision.detail };
		}
		if (typeof ctx?.compact !== "function") {
			const detail = "no pi context with compact() available";
			announce({ status: "error", reason: request.reason, detail });
			return { status: "error", detail };
		}
		const busy = typeof ctx.isIdle === "function" && !ctx.isIdle();
		if (deferred || busy) {
			pending = { request, instructions: decision.instructions };
			announce({ status: "scheduled", reason: request.reason });
			return { status: "scheduled" };
		}
		return start(request, decision.instructions, ctx);
	};

	/** After a successful compaction, restart the agent with `resume` (bounded). */
	const resume = (request: CompactRequest, ctx: any): { resumed?: boolean; detail?: string } => {
		const text = request.resume?.trim();
		if (!text) return {};
		if (resumes >= MAX_AUTO_RESUMES) {
			const detail = `resume skipped: ${MAX_AUTO_RESUMES} automatic resumes without user input`;
			if (ctx?.hasUI) ctx.ui?.notify?.(`auto-compact: ${detail}`, "warning");
			return { resumed: false, detail };
		}
		resumes++;
		pi.sendMessage({ customType: "auto-compact", content: text, display: true }, { triggerTurn: true });
		return { resumed: true };
	};

	/** Caps the session's thinking level for the summary. Returns a function that restores it. */
	const lowerThinking = (): (() => void) => {
		try {
			const previous = (pi as any).getThinkingLevel?.() as string | undefined;
			const target = thinkingForCompaction(previous, config.compactThinking);
			if (!target || typeof (pi as any).setThinkingLevel !== "function") return () => {};
			(pi as any).setThinkingLevel(target);
			// The model may clamp the level: restore only if it is still what we set.
			const applied = (pi as any).getThinkingLevel?.() as string | undefined;
			return () => {
				try {
					if ((pi as any).getThinkingLevel?.() === applied) (pi as any).setThinkingLevel(previous);
				} catch {}
			};
		} catch {
			return () => {};
		}
	};

	const start = (request: CompactRequest, instructions: string | undefined, ctx: any): Outcome => {
		if (typeof ctx?.compact !== "function") {
			const detail = "no pi context with compact() available";
			announce({ status: "error", reason: request.reason, detail });
			return { status: "error", detail };
		}
		const before = usageOf(ctx);
		const recordCompaction = (outcome: "ok" | "error") =>
			recordStat(statsFile, {
				t: Date.now(),
				kind: "compact",
				session: sessionOf(ctx),
				source: request.source === "auto" ? "auto" : "requested",
				outcome,
				tokensBefore: before.tokens,
				window: before.window,
			});
		const fail = (error: unknown) => {
			compacting = false;
			recordCompaction("error");
			const detail = String((error as Error)?.message ?? error);
			announce({ status: "error", reason: request.reason, detail });
			// The caller has already returned: surface late failures to the user.
			if (ctx?.hasUI) ctx.ui?.notify?.(`auto-compact: compaction failed (${detail})`, "warning");
			if (request.source === "auto") autoHold = (usageOf(ctx).tokens ?? 0) + AUTO_RETRY_MARGIN_TOKENS;
			return detail;
		};
		compacting = true;
		// Lower the thinking level for the summary, restore it when done.
		const restoreThinking = lowerThinking();
		const failAndRestore = (error: unknown) => {
			restoreThinking();
			return fail(error);
		};
		try {
			ctx.compact({
				customInstructions: instructions,
				onComplete: () => {
					restoreThinking();
					compacting = false;
					autoHold = 0;
					recordCompaction("ok");
					announce({ status: "compacted", reason: request.reason, ...resume(request, ctx) });
				},
				onError: failAndRestore,
			});
		} catch (error) {
			return { status: "error", detail: failAndRestore(error) };
		}
		return { status: "started" };
	};

	const on = (pi as any).on?.bind(pi) as ((name: string, handler: (event: any, ctx: any) => unknown) => unknown) | undefined;
	// Old stashed outputs go when a session starts, so the directory does not grow without bound.
	on?.("session_start", (_event, ctx) => {
		remember(ctx);
		if (prune.enabled && prune.stash) sweepStash(stashRoot, prune.stashDays);
		trimStats(statsFile, 90);
	});
	for (const name of ["turn_start", "turn_end"]) on?.(name, (_event, ctx) => remember(ctx));
	// A new run brings fresh usage figures: the pruning estimate no longer applies.
	on?.("agent_start", (_event, ctx) => {
		remember(ctx);
		pruned = 0;
	});
	// A real user message re-arms the automatic resumes.
	on?.("input", (event, ctx) => {
		remember(ctx);
		if (event?.source !== "extension") resumes = 0;
	});
	// End of a run: trim old, large tool results with persistent context edits (see prune.ts).
	on?.("agent_before_settle", (event, ctx) => {
		remember(ctx);
		if (!prune.enabled || event?.outcome !== "completed") return;
		let plan = planPrune(event.context.contextEntries, prune);
		if (plan.edits.length === 0) return;
		const stash = prune.stash ? createStash(stashRoot, ctx?.sessionManager?.getSessionId?.()) : undefined;
		if (stash) plan = withStash(plan, prune.headChars, stash);
		pruned = plan.savedTokens;
		recordStat(statsFile, { t: Date.now(), kind: "prune", session: sessionOf(ctx), edits: plan.edits.length, savedTokens: plan.savedTokens, contextTokens: plan.contextTokens, stashed: Boolean(stash) });
		if (ctx?.hasUI) ctx.ui?.notify?.(`auto-compact: ${plan.edits.length} old tool results trimmed, ~${plan.savedTokens} of ~${plan.contextTokens} tokens`, "info");
		const drafts = plan.edits.map((edit) => ({ type: "context_edit", targetId: edit.targetId, replacement: { content: [{ type: "text", text: edit.text }] } }));
		return { entries: [...event.entries, ...drafts] };
	});
	// The agent is idle here: compacting cannot abort a run.
	on?.("agent_settled", (event, ctx) => {
		remember(ctx);
		if (pending) {
			const { request, instructions } = pending;
			pending = null;
			start(request, instructions, ctx);
			return;
		}
		// Past the automatic compaction point: compact on our own (the agent is idle here).
		if (event?.aborted || compacting) return;
		const usage = usageOf(ctx);
		if (usage.tokens !== null && usage.tokens < autoHold) return;
		const auto: CompactRequest = { reason: "automatic compaction point reached", source: "auto" };
		if (decide(auto, config, usage, false).action === "compact") handle(auto, ctx);
	});

	events?.on(REQUEST_EVENT, (data: any) => handle(data ?? {}, lastCtx));
	(globalThis as any).__pi_auto_compact_request = (payload: CompactRequest, ctx?: any) => handle(payload ?? {}, ctx ?? lastCtx);

	pi.registerCommand("auto-compact", {
		description: "Have the agent write a compaction prompt and compact (`/auto-compact [focus]`), `/auto-compact status`, or `/auto-compact stats [days]`",
		handler: async (rawArgs: unknown, ctx: any) => {
			remember(ctx);
			const arg = String(rawArgs ?? "").trim();
			if (arg === "status") {
				const usage = usageOf(ctx);
				const auto = usage.window !== null ? autoPoint(usage.window, config) : null;
				const checkpoint = usage.window !== null ? checkpointPoint(usage.window, config) : null;
				const lines = [
					`auto-compact: ${config.enabled ? "enabled" : "disabled"}`,
					`context: ${usage.tokens ?? "?"} tokens of ${usage.window ?? "?"} (${usage.percent ?? "?"}%)`,
					`compacts on its own at: ${auto === null ? "never for this window (pi's own overflow compaction applies)" : `${auto} tokens`}`,
					`model-led checkpoints from: ${checkpoint === null ? "?" : `${checkpoint} tokens`}`,
					`pruning old tool results: ${prune.enabled ? `from ~${prune.triggerTokens} tokens, keeping the last ${prune.keepTurns} turns; full output ${prune.stash ? `kept in ${stashRoot} for ${prune.stashDays} days` : "not kept"}` : "off"}`,
					`thinking while compacting: ${config.compactThinking ?? "unchanged"}`,
				];
				ctx?.ui?.notify?.(lines.join("\n"), "info");
				return;
			}
			const stats = /^stats(?:\s+(\d+))?$/.exec(arg);
			if (stats) {
				const days = Math.max(1, Number(stats[1] ?? 7));
				const text = statsFile
					? formatStats(summarizeStats(readStats(statsFile, Date.now() - days * 86_400_000)), days)
					: "auto-compact: stats are off (PI_AUTO_COMPACT_STATS=0)";
				ctx?.ui?.notify?.(text, "info");
				return;
			}
			// The agent writes the compaction prompt for the focus (default: the most
			// recent work) and runs it through the auto_compact tool.
			pi.sendUserMessage(compactPromptRequest(arg), { deliverAs: "followUp" });
			ctx?.ui?.notify?.("auto-compact: the agent is writing the compaction prompt", "info");
		},
	});

	pi.registerTool({
		name: "auto_compact",
		label: "Auto compact",
		description:
			"Compact the conversation context at a logical checkpoint, keeping what `instructions` says the next work needs. " +
			"The compaction runs right after the current turn ends; with `resume`, work restarts automatically afterwards. " +
			"Skipped below the checkpoint threshold (tokens or % of the model's window) unless `force` is true.",
		promptSnippet: "auto_compact: compact the context at a logical checkpoint with focused instructions",
		promptGuidelines: TOOL_GUIDELINES,
		parameters: {
			type: "object",
			properties: {
				reason: { type: "string", description: "Why this is a good checkpoint to compact" },
				instructions: { type: "string", description: "The compaction prompt you wrote: what the next work needs kept verbatim and what can be dropped" },
				force: { type: "boolean", description: "Compact even below the threshold; use only when the user asked" },
				resume: {
					type: "string",
					description: "Message that restarts your work right after the compaction (e.g. the next step). Omit it when the user asked for the compaction",
				},
			},
			required: ["instructions"],
		} as any,
		async execute(_toolCallId: string, params: CompactRequest, _signal: unknown, _onUpdate: unknown, ctx: any) {
			remember(ctx);
			// Unlike the event API, instructions do not imply force here: the model almost
			// always passes instructions, and that must not bypass the threshold.
			// Deferred: ctx.compact() would abort this very run.
			const outcome = handle(
				{
					reason: params?.reason,
					instructions: params?.instructions,
					force: params?.force === true,
					resume: params?.resume,
					source: "tool",
				},
				ctx,
				true,
			);
			const text =
				outcome.status === "scheduled"
					? params?.resume?.trim()
						? "Compaction scheduled: it runs right after this turn ends, then your `resume` message restarts the work. Reply with a short closing message and do no further work now."
						: "Compaction scheduled: it runs right after this turn ends. Reply with a short closing message and do no further work."
					: `Compaction not scheduled: ${outcome.status}${outcome.detail ? ` (${outcome.detail})` : ""}.`;
			return { content: [{ type: "text", text }], details: { status: outcome.status, detail: outcome.detail } };
		},
	});
}

export { autoCompactExtension };
