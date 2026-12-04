/**
 * Prune: replace old, large tool results with a short stub through pi's append-only
 * `context_edit` entries. Edits are persisted, so the prompt prefix is stable afterwards
 * (one cache rewrite per batch, not per turn). Nothing is touched below the trigger, inside
 * the last `keepTurns` assistant turns, or when a batch would save less than `minSavingTokens`.
 */

export interface PruneConfig {
	enabled: boolean;
	/** Estimated context tokens below which nothing is pruned. */
	triggerTokens: number;
	/** Most recent assistant turns that are never touched. */
	keepTurns: number;
	/** Tool results shorter than this are kept. */
	minChars: number;
	/** A batch that would save fewer tokens than this is skipped (it would only churn the cache). */
	minSavingTokens: number;
	/** Characters of the original result kept in the stub. */
	headChars: number;
}

export const DEFAULT_PRUNE_CONFIG: PruneConfig = {
	enabled: true,
	triggerTokens: 50_000,
	keepTurns: 6,
	minChars: 2000,
	minSavingTokens: 6000,
	headChars: 400,
};

/** Results of these tools are small, stateful or needed verbatim: never pruned. */
const KEEP_TOOLS: Record<string, true> = {
	replace: true,
	insert: true,
	edit: true,
	write: true,
	undo_last_change: true,
	manage_todo_list: true,
	ask_user_question: true,
	auto_compact: true,
};
const MARKER = "removed from context by auto-compact";

/** Reads `PI_AUTO_COMPACT_PRUNE` (`0`/`false` disables) and `PI_AUTO_COMPACT_PRUNE_{TRIGGER,KEEP_TURNS,MIN_CHARS,MIN_SAVING,HEAD}`. */
export function pruneConfigFromEnv(env: Record<string, string | undefined>): PruneConfig {
	const num = (key: string, fallback: number) => {
		const n = Number(env[key]);
		return env[key] !== undefined && env[key] !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
	};
	const flag = env.PI_AUTO_COMPACT_PRUNE?.trim().toLowerCase();
	return {
		enabled: flag !== "0" && flag !== "false",
		triggerTokens: num("PI_AUTO_COMPACT_PRUNE_TRIGGER", DEFAULT_PRUNE_CONFIG.triggerTokens),
		keepTurns: num("PI_AUTO_COMPACT_PRUNE_KEEP_TURNS", DEFAULT_PRUNE_CONFIG.keepTurns),
		minChars: num("PI_AUTO_COMPACT_PRUNE_MIN_CHARS", DEFAULT_PRUNE_CONFIG.minChars),
		minSavingTokens: num("PI_AUTO_COMPACT_PRUNE_MIN_SAVING", DEFAULT_PRUNE_CONFIG.minSavingTokens),
		headChars: num("PI_AUTO_COMPACT_PRUNE_HEAD", DEFAULT_PRUNE_CONFIG.headChars),
	};
}

type Block = { type?: string; text?: string };

/** The part of pi's `ProjectedSessionEntry` the planner reads. */
export interface ProjectedEntry {
	sourceEntry: { id: string; type: string; message?: { role?: string; toolName?: string; isError?: boolean } };
	messages: Array<{ role?: string; content?: unknown }>;
}

export interface PrunePlan {
	edits: Array<{ targetId: string; text: string }>;
	savedTokens: number;
	contextTokens: number;
}

/** Pure planner: which entries to replace, given the projected context. */
export function planPrune(entries: ProjectedEntry[], config: PruneConfig): PrunePlan {
	let chars = 0;
	for (const entry of entries) {
		for (const message of entry.messages) {
			if (typeof message.content === "string") chars += message.content.length;
			else if (Array.isArray(message.content)) for (const block of message.content as Block[]) chars += block?.type === "text" ? (block.text?.length ?? 0) : 200;
		}
	}
	const contextTokens = Math.round(chars / 4);
	const none: PrunePlan = { edits: [], savedTokens: 0, contextTokens };
	if (!config.enabled || contextTokens < config.triggerTokens) return none;

	// Everything before the keepTurns-th most recent assistant message is prunable.
	let seen = 0;
	let cut = -1;
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].messages.some((m) => m.role === "assistant") && ++seen === config.keepTurns) {
			cut = i;
			break;
		}
	}
	if (cut <= 0) return none;

	const edits: PrunePlan["edits"] = [];
	let savedChars = 0;
	for (let i = 0; i < cut; i++) {
		const { sourceEntry: source, messages } = entries[i];
		const message = source.message;
		if (source.type !== "message" || message?.role !== "toolResult" || message.isError) continue;
		if (messages.length !== 1 || (message.toolName && Object.hasOwn(KEEP_TOOLS, message.toolName))) continue; // already omitted, or kept
		const content = messages[0].content;
		if (!Array.isArray(content) || content.some((b: Block) => b?.type !== "text")) continue; // images etc.
		const full = content.map((b: Block) => b.text ?? "").join("\n");
		if (full.length < config.minChars || full.includes(MARKER)) continue;
		const dropped = full.length - config.headChars;
		const text = `${full.slice(0, config.headChars)}\n[… ${dropped} more chars (~${Math.round(dropped / 4)} tokens) of this ${message.toolName ?? "tool"} result ${MARKER}. Re-run the tool if you need them.]`;
		edits.push({ targetId: source.id, text });
		savedChars += full.length - text.length;
	}
	const savedTokens = Math.round(savedChars / 4);
	return savedTokens >= config.minSavingTokens ? { edits, savedTokens, contextTokens } : none;
}
