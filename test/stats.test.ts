import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatStats, readStats, recordStat, statsFileFromEnv, summarizeStats, trimStats, type StatEvent } from "../src/stats.ts";

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 4);
const prune = (daysAgo: number, session: string, savedTokens: number, contextTokens = 60_000): StatEvent => ({ t: now - daysAgo * DAY, kind: "prune", session, edits: 3, savedTokens, contextTokens, stashed: true });
const compact = (daysAgo: number, session: string, source: "auto" | "requested", outcome: "ok" | "error", tokensBefore: number | null): StatEvent => ({
	t: now - daysAgo * DAY,
	kind: "compact",
	session,
	source,
	outcome,
	tokensBefore,
	window: 1_000_000,
});

function withFile(fn: (file: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "auto-compact-stats-"));
	try {
		fn(join(dir, "stats.jsonl"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("statsFileFromEnv: under the agent dir, off with PI_AUTO_COMPACT_STATS=0", () => {
	assert.equal(statsFileFromEnv({ PI_CODING_AGENT_DIR: "/x/agent" }), "/x/agent/auto-compact-stats.jsonl");
	assert.equal(statsFileFromEnv({ PI_AUTO_COMPACT_STATS: "0" }), undefined);
	assert.equal(statsFileFromEnv({ PI_AUTO_COMPACT_STATS: "False" }), undefined);
});

test("recordStat / readStats: one line per event, owner-only file, torn and old lines skipped", () =>
	withFile((file) => {
		recordStat(file, prune(0, "a", 5000));
		appendFileSync(file, '{"torn":\n');
		recordStat(file, compact(10, "b", "auto", "ok", 210_000));
		assert.equal(statSync(file).mode & 0o077, 0);
		assert.equal(readStats(file, 0).length, 2);
		assert.deepEqual(readStats(file, now - 5 * DAY).map((e) => e.kind), ["prune"]);
	}));

test("recordStat / readStats: a missing file or no file at all is not an error", () => {
	assert.deepEqual(readStats(join(tmpdir(), "auto-compact-no-such-stats"), 0), []);
	assert.deepEqual(readStats(undefined, 0), []);
	assert.doesNotThrow(() => recordStat(join(tmpdir(), "auto-compact-no-such-dir", "x.jsonl"), prune(0, "a", 1)));
	assert.doesNotThrow(() => recordStat(undefined, prune(0, "a", 1)));
});

test("summarizeStats: totals, means, sessions counted once, failures kept apart", () => {
	const summary = summarizeStats([
		prune(0, "a", 4000, 60_000),
		prune(0, "a", 6000, 80_000),
		prune(1, "b", 2000, 70_000),
		compact(0, "a", "auto", "ok", 200_000),
		compact(0, "b", "requested", "ok", 100_000),
		compact(0, "b", "auto", "error", 250_000),
		compact(0, "b", "requested", "ok", null),
	]);
	assert.equal(summary.sessions, 2);
	assert.equal(summary.pruneBatches, 3);
	assert.equal(summary.prunedResults, 9);
	assert.equal(summary.prunedTokens, 12_000);
	assert.equal(summary.meanContextAtPrune, 70_000);
	assert.deepEqual(summary.compactions, { auto: 1, requested: 2, failed: 1, meanTokensBefore: 150_000 });
});

test("summarizeStats: no events gives zeros, not NaN", () => {
	const summary = summarizeStats([]);
	assert.equal(summary.meanContextAtPrune, 0);
	assert.equal(summary.compactions.meanTokensBefore, 0);
	assert.match(formatStats(summary, 7), /0 batches/);
});

test("formatStats: says what is estimated", () => {
	const text = formatStats(summarizeStats([prune(0, "a", 4000), compact(0, "a", "auto", "ok", 200_000)]), 1);
	assert.match(text, /last 1 day \(1 session with activity\)/);
	assert.match(text, /1 batches, 3 tool results trimmed, ~4000 tokens/);
	assert.match(text, /1 automatic, 0 requested, 0 failed; context was ~200000 tokens/);
	assert.match(text, /estimates/);
});

test("trimStats: drops events past the retention only once the file is big enough", () =>
	withFile((file) => {
		recordStat(file, prune(100, "old", 1));
		recordStat(file, prune(1, "new", 1));
		trimStats(file, 90, now);
		assert.equal(readStats(file, 0).length, 2, "a small file is left alone");
		trimStats(file, 90, now, 1);
		assert.deepEqual(readStats(file, 0).map((e) => e.session), ["new"]);
		assert.equal(readFileSync(file, "utf8").endsWith("\n"), true);
	}));

test("trimStats: a missing file is not an error", () => {
	assert.doesNotThrow(() => trimStats(join(tmpdir(), "auto-compact-no-such-stats"), 90, now, 1));
	assert.doesNotThrow(() => trimStats(undefined, 90, now, 1));
});
