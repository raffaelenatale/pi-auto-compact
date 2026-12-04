/**
 * Prune: replace old, large tool results with a short stub through pi's append-only
 * `context_edit` entries. Edits are persisted, so the prompt prefix is stable afterwards
 * (one cache rewrite per batch, not per turn). Nothing is touched below the trigger, inside
 * the last `keepTurns` assistant turns, or when a batch would save less than `minSavingTokens`.
 * With `stash` on, the full output of every trimmed result is kept on disk (see stash.ts) and
 * the stub names the file, so the model can `read` it instead of re-running the tool.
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
	/** Keep the full output of trimmed results on disk and name the file in the stub. */
	stash: boolean;
	/** Stashed sessions older than this many days are deleted when a session starts. */
	stashDays: number;
}

export const DEFAULT_PRUNE_CONFIG: PruneConfig = {
	enabled: true,
	triggerTokens: 50_000,
	keepTurns: 6,
	minChars: 2000,
	minSavingTokens: 6000,
	headChars: 400,
	stash: true,
	stashDays: 14,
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

/**
 * Reads `PI_AUTO_COMPACT_PRUNE` (`0`/`false` disables), `PI_AUTO_COMPACT_PRUNE_{TRIGGER,KEEP_TURNS,MIN_CHARS,MIN_SAVING,HEAD}`,
 * `PI_AUTO_COMPACT_PRUNE_STASH` (`0`/`false` keeps nothing on disk) and `PI_AUTO_COMPACT_PRUNE_STASH_DAYS`.
 */
export function pruneConfigFromEnv(env: Record<string, string | undefined>): PruneConfig {
	const num = (key: string, fallback: number) => {
		const n = Number(env[key]);
		return env[key] !== undefined && env[key] !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
	};
	const off = (key: string) => ["0", "false"].includes(env[key]?.trim().toLowerCase() ?? "");
	return {
		enabled: !off("PI_AUTO_COMPACT_PRUNE"),
		triggerTokens: num("PI_AUTO_COMPACT_PRUNE_TRIGGER", DEFAULT_PRUNE_CONFIG.triggerTokens),
		keepTurns: num("PI_AUTO_COMPACT_PRUNE_KEEP_TURNS", DEFAULT_PRUNE_CONFIG.keepTurns),
		minChars: num("PI_AUTO_COMPACT_PRUNE_MIN_CHARS", DEFAULT_PRUNE_CONFIG.minChars),
		minSavingTokens: num("PI_AUTO_COMPACT_PRUNE_MIN_SAVING", DEFAULT_PRUNE_CONFIG.minSavingTokens),
		headChars: num("PI_AUTO_COMPACT_PRUNE_HEAD", DEFAULT_PRUNE_CONFIG.headChars),
		stash: !off("PI_AUTO_COMPACT_PRUNE_STASH"),
		stashDays: num("PI_AUTO_COMPACT_PRUNE_STASH_DAYS", DEFAULT_PRUNE_CONFIG.stashDays),
	};
}

type Block = { type?: string; text?: string };

/** The part of pi's `ProjectedSessionEntry` the planner reads. */
export interface ProjectedEntry {
	sourceEntry: { id: string; type: string; message?: { role?: string; toolName?: string; isError?: boolean } };
	messages: Array<{ role?: string; content?: unknown }>;
}

export interface PruneEdit {
	targetId: string;
	/** Replacement text for the tool result. */
	text: string;
	/** The original, full text of the result. */
	full: string;
	toolName?: string;
}

export interface PrunePlan {
	edits: PruneEdit[];
	savedTokens: number;
	contextTokens: number;
}

/** The replacement text: a head of the output and a note, naming the stashed file when there is one. */
export function buildStub(full: string, toolName: string | undefined, headChars: number, path?: string): string {
	const dropped = full.length - headChars;
	const where = path ? `Full output: ${path} (read it, or re-run the tool).` : "Re-run the tool if you need them.";
	return `${full.slice(0, headChars)}\n[… ${dropped} more chars (~${Math.round(dropped / 4)} tokens) of this ${toolName ?? "tool"} result ${MARKER}. ${where}]`;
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

	const edits: PruneEdit[] = [];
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
		const text = buildStub(full, message.toolName, config.headChars);
		edits.push({ targetId: source.id, text, full, toolName: message.toolName });
		savedChars += full.length - text.length;
	}
	const savedTokens = Math.round(savedChars / 4);
	return savedTokens >= config.minSavingTokens ? { edits, savedTokens, contextTokens } : none;
}

/** Saves each edit's full output through `stash` (which returns the file path, or `undefined` on failure) and names the file in its stub. */
export function withStash(plan: PrunePlan, headChars: number, stash: (id: string, full: string) => string | undefined): PrunePlan {
	return {
		...plan,
		edits: plan.edits.map((edit) => {
			const path = stash(edit.targetId, edit.full);
			return path ? { ...edit, text: buildStub(edit.full, edit.toolName, headChars, path) } : edit;
		}),
	};
}
