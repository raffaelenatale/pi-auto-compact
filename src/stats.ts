/**
 * Stats: one JSON line per pruning batch and per compaction in `<agent dir>/auto-compact-stats.jsonl`,
 * so a week of real use can be summed up with `/auto-compact stats [days]`. Token figures are
 * estimates (characters / 4) for pruning and pi's own usage figure for compactions. Nothing here
 * ever throws: losing a line must not affect the session.
 */
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type StatEvent =
	| { t: number; kind: "prune"; session?: string; edits: number; savedTokens: number; contextTokens: number; stashed: boolean }
	| { t: number; kind: "compact"; session?: string; source: "auto" | "requested"; outcome: "ok" | "error"; tokensBefore: number | null; window: number | null };

/** The stats file, or `undefined` when `PI_AUTO_COMPACT_STATS` is `0`/`false`. */
export function statsFileFromEnv(env: Record<string, string | undefined> = process.env): string | undefined {
	if (["0", "false"].includes(env.PI_AUTO_COMPACT_STATS?.trim().toLowerCase() ?? "")) return undefined;
	return join(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "auto-compact-stats.jsonl");
}

export function recordStat(file: string | undefined, event: StatEvent): void {
	if (!file) return;
	try {
		appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
	} catch {
		// no stats directory or no space: the session goes on
	}
}

/** Valid events not older than `sinceMs` (epoch ms); unreadable lines are skipped. */
export function readStats(file: string | undefined, sinceMs: number): StatEvent[] {
	if (!file) return [];
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const events: StatEvent[] = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const event = JSON.parse(line) as StatEvent;
			if ((event.kind === "prune" || event.kind === "compact") && typeof event.t === "number" && event.t >= sinceMs) events.push(event);
		} catch {
			// a torn or foreign line
		}
	}
	return events;
}

/** Rewrites the file without events older than `maxAgeDays`, when it has grown past `minBytes`. */
export function trimStats(file: string | undefined, maxAgeDays: number, now: number = Date.now(), minBytes = 256 * 1024): void {
	if (!file) return;
	try {
		if (statSync(file).size < minBytes) return;
		const kept = readStats(file, now - maxAgeDays * 86_400_000);
		writeFileSync(file, kept.map((e) => `${JSON.stringify(e)}\n`).join(""), { mode: 0o600 });
	} catch {
		// nothing to trim
	}
}

export interface StatsSummary {
	sessions: number;
	pruneBatches: number;
	prunedResults: number;
	prunedTokens: number;
	/** Mean estimated context size when a batch was trimmed, 0 without batches. */
	meanContextAtPrune: number;
	compactions: { auto: number; requested: number; failed: number; meanTokensBefore: number };
}

export function summarizeStats(events: StatEvent[]): StatsSummary {
	const sessions = new Set<string>();
	let pruneBatches = 0;
	let prunedResults = 0;
	let prunedTokens = 0;
	let contextAtPrune = 0;
	let auto = 0;
	let requested = 0;
	let failed = 0;
	let before = 0;
	let beforeCount = 0;
	for (const event of events) {
		if (event.session) sessions.add(event.session);
		if (event.kind === "prune") {
			pruneBatches++;
			prunedResults += event.edits;
			prunedTokens += event.savedTokens;
			contextAtPrune += event.contextTokens;
		} else if (event.outcome === "error") {
			failed++;
		} else {
			if (event.source === "auto") auto++;
			else requested++;
			if (event.tokensBefore !== null) {
				before += event.tokensBefore;
				beforeCount++;
			}
		}
	}
	return {
		sessions: sessions.size,
		pruneBatches,
		prunedResults,
		prunedTokens,
		meanContextAtPrune: pruneBatches ? Math.round(contextAtPrune / pruneBatches) : 0,
		compactions: { auto, requested, failed, meanTokensBefore: beforeCount ? Math.round(before / beforeCount) : 0 },
	};
}

export function formatStats(summary: StatsSummary, days: number): string {
	const { compactions: c } = summary;
	return [
		`auto-compact, last ${days} day${days === 1 ? "" : "s"} (${summary.sessions} session${summary.sessions === 1 ? "" : "s"} with activity)`,
		`pruning: ${summary.pruneBatches} batches, ${summary.prunedResults} tool results trimmed, ~${summary.prunedTokens} tokens` +
			(summary.pruneBatches ? ` (context was ~${summary.meanContextAtPrune} tokens on average)` : ""),
		`compactions: ${c.auto} automatic, ${c.requested} requested, ${c.failed} failed` + (c.auto + c.requested ? `; context was ~${c.meanTokensBefore} tokens on average` : ""),
		"pruned tokens are estimates (characters / 4) of what each batch removed from the context, not billed tokens",
	].join("\n");
}
