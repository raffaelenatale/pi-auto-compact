import test from "node:test";
import assert from "node:assert/strict";
import { buildStub, DEFAULT_PRUNE_CONFIG, planPrune, pruneConfigFromEnv, withStash, type ProjectedEntry, type PruneConfig } from "../src/prune.ts";

const text = (n: number) => [{ type: "text", text: "x".repeat(n) }];
const turn = (i: number, tool: string, chars: number, extra: { isError?: boolean } = {}): ProjectedEntry[] => [
	{ sourceEntry: { id: `a${i}`, type: "message", message: { role: "assistant" } }, messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] },
	{ sourceEntry: { id: `t${i}`, type: "message", message: { role: "toolResult", toolName: tool, ...extra } }, messages: [{ role: "toolResult", content: text(chars) }] },
];
const cfg: PruneConfig = { ...DEFAULT_PRUNE_CONFIG, triggerTokens: 1000, minSavingTokens: 100 };
const session = [...Array(20).keys()].flatMap((i) => turn(i, i === 3 ? "replace" : i === 4 ? "read" : "bash", i === 5 ? 500 : 8000, { isError: i === 6 }));
const ids = (plan: { edits: Array<{ targetId: string }> }) => plan.edits.map((e) => e.targetId);

test("planPrune: trims old large results, keeps recent turns, errors, small and stateful tools", () => {
	const plan = planPrune(session, cfg);
	const targets = ids(plan);
	assert.ok(targets.includes("t4"), "an old read result is trimmed");
	assert.ok(!targets.includes("t3"), "replace results are kept");
	assert.ok(!targets.includes("t5"), "small results are kept");
	assert.ok(!targets.includes("t6"), "errors are kept");
	assert.ok(targets.every((id) => Number(id.slice(1)) < 14), "the last 6 turns are untouched");
	assert.ok(plan.edits[0].text.length < 700 && plan.edits[0].text.includes("removed from context"));
	assert.ok(plan.savedTokens > 0 && plan.savedTokens < plan.contextTokens);
});

test("planPrune: respects trigger, minimum saving and the switch", () => {
	assert.equal(planPrune(session, { ...cfg, triggerTokens: 10 ** 9 }).edits.length, 0);
	assert.equal(planPrune(session, { ...cfg, minSavingTokens: 10 ** 9 }).edits.length, 0);
	assert.equal(planPrune(session, { ...cfg, enabled: false }).edits.length, 0);
});

test("planPrune: does nothing while every turn is recent", () => {
	assert.equal(planPrune(session.slice(0, 8), cfg).edits.length, 0);
});

test("planPrune: results already trimmed, omitted or with images are left alone", () => {
	const plan = planPrune(session, cfg);
	const trimmed = session.map((entry) => {
		const edit = plan.edits.find((e) => e.targetId === entry.sourceEntry.id);
		return edit ? { ...entry, messages: [{ role: "toolResult", content: [{ type: "text", text: edit.text.padEnd(9000, " ") }] }] } : entry;
	});
	assert.equal(planPrune(trimmed, cfg).edits.length, 0, "idempotent");
	const omitted = session.map((entry) => (entry.sourceEntry.id === "t4" ? { ...entry, messages: [] } : entry));
	assert.ok(!ids(planPrune(omitted, cfg)).includes("t4"));
	const withImage = session.map((entry) => (entry.sourceEntry.id === "t4" ? { ...entry, messages: [{ role: "toolResult", content: [...text(8000), { type: "image" }] }] } : entry));
	assert.ok(!ids(planPrune(withImage, cfg)).includes("t4"));
});

test("pruneConfigFromEnv: switch and numeric overrides, junk falls back", () => {
	assert.equal(pruneConfigFromEnv({}).enabled, true);
	assert.equal(pruneConfigFromEnv({ PI_AUTO_COMPACT_PRUNE: "0" }).enabled, false);
	assert.equal(pruneConfigFromEnv({ PI_AUTO_COMPACT_PRUNE_KEEP_TURNS: "3" }).keepTurns, 3);
	assert.equal(pruneConfigFromEnv({ PI_AUTO_COMPACT_PRUNE_KEEP_TURNS: "abc" }).keepTurns, 6);
	assert.equal(pruneConfigFromEnv({ PI_AUTO_COMPACT_PRUNE_TRIGGER: "" }).triggerTokens, 50_000);
});

test("pruneConfigFromEnv: the stash is on by default, can be switched off, keeps sessions for 14 days", () => {
	assert.equal(pruneConfigFromEnv({}).stash, true);
	assert.equal(pruneConfigFromEnv({}).stashDays, 14);
	assert.equal(pruneConfigFromEnv({ PI_AUTO_COMPACT_PRUNE_STASH: "0" }).stash, false);
	assert.equal(pruneConfigFromEnv({ PI_AUTO_COMPACT_PRUNE_STASH_DAYS: "3" }).stashDays, 3);
});

test("buildStub: names the stashed file when there is one, else tells to re-run the tool", () => {
	const full = "y".repeat(1000);
	assert.match(buildStub(full, "bash", 100), /Re-run the tool/);
	const stub = buildStub(full, "bash", 100, "/tmp/agent/prune-cache/s/e.txt");
	assert.match(stub, /Full output: \/tmp\/agent\/prune-cache\/s\/e\.txt/);
	assert.ok(stub.startsWith("y".repeat(100) + "\n[… 900 more chars"));
	assert.ok(stub.includes("removed from context"), "still recognised as pruned, so it is never trimmed twice");
});

test("withStash: saves the full output of each edit; a failed save keeps the plain stub", () => {
	const plan = planPrune(session, cfg);
	const saved: Record<string, string> = {};
	const out = withStash(plan, cfg.headChars, (id, full) => {
		if (id === plan.edits[0].targetId) return undefined;
		saved[id] = full;
		return `/stash/${id}.txt`;
	});
	assert.equal(out.edits.length, plan.edits.length);
	assert.equal(out.edits[0].text, plan.edits[0].text, "failed save: nothing promised");
	assert.match(out.edits[1].text, new RegExp(`Full output: /stash/${out.edits[1].targetId}\\.txt`));
	assert.equal(saved[out.edits[1].targetId].length, 8000, "the whole original result is saved");
});
