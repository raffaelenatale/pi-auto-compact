import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import autoCompactExtension, { configFromEnv, thinkingForCompaction, DEFAULT_FOCUS, MAX_AUTO_RESUMES, REQUEST_EVENT, RESULT_EVENT, TOOL_GUIDELINES } from "../src/index.ts";

// The extension reads its configuration from the environment: keep the tests independent of the caller's.
for (const key of Object.keys(process.env)) if (key.startsWith("PI_AUTO_COMPACT")) delete process.env[key];
// Sessions started by the tests sweep the stash directory: point it at a throwaway one, never the real agent dir.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "auto-compact-agent-"));

/**
 * Minimal fake of the pi extension API and of an extension context. Like pi's
 * real event bus, `events` handlers receive only the payload, never a context.
 */
function setup(
	usagePercent: number | null = 80,
	{ idle = true, started = true, thinking = "high" as string, usage = undefined as { tokens: number | null; contextWindow: number } | undefined } = {},
) {
	const levels: string[] = [thinking];
	const commands: Record<string, any> = {};
	const tools: Record<string, any> = {};
	const handlers: Record<string, (data: any) => any> = {};
	const piHandlers: Record<string, (event: any, ctx?: any) => any> = {};
	const sent: Array<[string, any]> = [];
	const messages: Array<[any, any]> = [];
	const emitted: Array<[string, any]> = [];
	const compactions: any[] = [];
	const notices: string[] = [];
	const pi = {
		registerCommand: (name: string, options: any) => (commands[name] = options),
		registerTool: (tool: any) => (tools[tool.name] = tool),
		sendUserMessage: (text: string, options: any) => sent.push([text, options]),
		sendMessage: (message: any, options: any) => messages.push([message, options]),
		on: (name: string, handler: any) => (piHandlers[name] = handler),
		getThinkingLevel: () => levels[levels.length - 1],
		setThinkingLevel: (level: string) => levels.push(level),
		events: {
			on: (name: string, handler: any) => (handlers[name] = handler),
				emit: (name: string, data: any) => emitted.push([name, data]),
		},
	};
	const ctx = {
		hasUI: true,
		ui: { notify: (text: string) => notices.push(text) },
		getContextUsage: () =>
			usage ? { ...usage, percent: usage.tokens === null ? null : (usage.tokens / usage.contextWindow) * 100 } : usagePercent === null ? undefined : { percent: usagePercent },
		compact: (options: any) => compactions.push(options),
		idle,
		isIdle: () => ctx.idle,
	};
	autoCompactExtension(pi as any);
	if (started) piHandlers.session_start?.({ type: "session_start" }, ctx);
	const settle = () => {
		ctx.idle = true;
		piHandlers.agent_settled?.({ type: "agent_settled", aborted: false }, ctx);
	};
	const request = (data: any) => handlers[REQUEST_EVENT](data);
	const userInput = (source = "interactive") => piHandlers.input?.({ type: "input", text: "hi", source }, ctx);
	return { levels, commands, tools, handlers, piHandlers, sent, messages, emitted, compactions, notices, ctx, settle, request, userInput };
}

test("/auto-compact <focus> asks the agent to write the prompt and call the tool", async () => {
	const s = setup();
	await s.commands["auto-compact"].handler("task 3: fix the chart bug", s.ctx);
	assert.equal(s.compactions.length, 0, "the command itself does not compact");
	assert.equal(s.sent.length, 1);
	const [text, options] = s.sent[0];
	assert.deepEqual(options, { deliverAs: "followUp" });
	assert.match(text, /task 3: fix the chart bug/);
	assert.match(text, /auto_compact/);
	assert.match(text, /force: true/);
});

test("/auto-compact with no focus targets the most recent work", async () => {
	const s = setup();
	await s.commands["auto-compact"].handler("", s.ctx);
	assert.equal(s.compactions.length, 0);
	assert.match(s.sent[0][0], new RegExp(DEFAULT_FOCUS));
});

test("/auto-compact status only reports", async () => {
	const s = setup(42);
	await s.commands["auto-compact"].handler("status", s.ctx);
	assert.equal(s.sent.length, 0);
	assert.equal(s.compactions.length, 0);
	assert.match(s.notices[0], /enabled/);
	assert.match(s.notices[0], /42%/);
});

test("tool: requires instructions and ships prompt guidelines", () => {
	const { tools } = setup();
	const tool = tools.auto_compact;
	assert.deepEqual(tool.parameters.required, ["instructions"]);
	assert.deepEqual(tool.promptGuidelines, TOOL_GUIDELINES);
	assert.ok(tool.promptSnippet);
});

test("tool: schedules the agent's prompt and compacts only when the agent settles", async () => {
	const s = setup(80);
	const result = await s.tools.auto_compact.execute("id", { instructions: "keep the task list" }, null, null, s.ctx);
	assert.equal(result.details.status, "scheduled");
	assert.equal(s.compactions.length, 0, "no compaction mid-run: it would abort the turn");
	s.settle();
	assert.equal(s.compactions.length, 1);
	assert.equal(s.compactions[0].customInstructions, "keep the task list");
	s.settle();
	assert.equal(s.compactions.length, 1, "a schedule runs once");
});

test("agent_settled without a scheduled compaction does nothing", () => {
	const s = setup(80);
	s.settle();
	assert.equal(s.compactions.length, 0);
});

test("tool: below threshold without force does not schedule", async () => {
	const s = setup(20);
	const result = await s.tools.auto_compact.execute("id", { instructions: "keep the task list" }, null, null, s.ctx);
	assert.equal(result.details.status, "skip");
	s.settle();
	assert.equal(s.compactions.length, 0);
});

test("tool: force schedules below threshold", async () => {
	const s = setup(20);
	const result = await s.tools.auto_compact.execute("id", { instructions: "keep it", force: true }, null, null, s.ctx);
	assert.equal(result.details.status, "scheduled");
});

test("tool: busy while scheduled or compacting; completion frees it", async () => {
	const s = setup(80);
	await s.tools.auto_compact.execute("id", { instructions: "a" }, null, null, s.ctx);
	const whileScheduled = await s.tools.auto_compact.execute("id", { instructions: "b" }, null, null, s.ctx);
	assert.equal(whileScheduled.details.status, "busy");
	s.settle();
	const whileCompacting = await s.tools.auto_compact.execute("id", { instructions: "c" }, null, null, s.ctx);
	assert.equal(whileCompacting.details.status, "busy");
	s.compactions[0].onComplete();
	assert.deepEqual(s.emitted.at(-1), [RESULT_EVENT, { status: "compacted", reason: undefined }]);
	const after = await s.tools.auto_compact.execute("id", { instructions: "d" }, null, null, s.ctx);
	assert.equal(after.details.status, "scheduled");
});

test("late compaction errors are announced and shown to the user", async () => {
	const s = setup(80);
	await s.tools.auto_compact.execute("id", { instructions: "a", reason: "phase done" }, null, null, s.ctx);
	s.settle();
	s.compactions[0].onError(new Error("Nothing to compact"));
	assert.deepEqual(s.emitted.at(-1), [RESULT_EVENT, { status: "error", reason: "phase done", detail: "Nothing to compact" }]);
	assert.match(s.notices.at(-1)!, /Nothing to compact/);
});

test("tool: without a pi context it reports an error", async () => {
	const s = setup();
	const result = await s.tools.auto_compact.execute("id", { instructions: "a", force: true }, null, null, {});
	assert.equal(result.details.status, "error");
});

test("event API: unforced request without instructions follows the threshold", () => {
	const low = setup(10);
	low.request({ reason: "phase" });
	assert.equal(low.compactions.length, 0);
	assert.equal(low.emitted.at(-1)![1].status, "skipped");

	const high = setup(90);
	high.request({ reason: "phase" });
	assert.equal(high.compactions.length, 1, "the bus carries no context: the last lifecycle context is used");
	assert.equal(high.compactions[0].customInstructions, undefined, "pi's native summary prompt is used");
});

test("event API: before any lifecycle context it reports an error instead of throwing", () => {
	const s = setup(90, { started: false });
	assert.equal(s.request({ reason: "phase", instructions: "keep it" }).status, "error");
	assert.equal(s.emitted.at(-1)![1].status, "error");
});

test("event API: while the agent is busy the request waits for agent_settled", () => {
	const s = setup(90, { idle: false });
	assert.equal(s.request({ reason: "phase", instructions: "keep the plan" }).status, "scheduled");
	assert.deepEqual(s.emitted.at(-1), [RESULT_EVENT, { status: "scheduled", reason: "phase" }]);
	assert.equal(s.compactions.length, 0, "compacting now would abort the active run");
	s.settle();
	assert.equal(s.compactions.length, 1);
	assert.equal(s.compactions[0].customInstructions, "keep the plan");
});

test("resume: after compacting, the agent restarts on the resume message", () => {
	const s = setup(90);
	s.request({ reason: "phase", instructions: "keep the plan", resume: "Continue with task 4." });
	assert.equal(s.messages.length, 0, "nothing is sent before the compaction completes");
	s.compactions[0].onComplete();
	assert.equal(s.messages.length, 1);
	const [message, options] = s.messages[0];
	assert.equal(message.content, "Continue with task 4.");
	assert.deepEqual(options, { triggerTurn: true });
	assert.deepEqual(s.emitted.at(-1), [RESULT_EVENT, { status: "compacted", reason: "phase", resumed: true }]);
});

test("resume: not sent when the compaction fails", () => {
	const s = setup(90);
	s.request({ instructions: "a", resume: "go on" });
	s.compactions[0].onError(new Error("boom"));
	assert.equal(s.messages.length, 0);
});

test("resume: the tool passes it through the deferred compaction", async () => {
	const s = setup(80);
	await s.tools.auto_compact.execute("id", { instructions: "a", resume: "next step" }, null, null, s.ctx);
	s.settle();
	s.compactions[0].onComplete();
	assert.equal(s.messages[0][0].content, "next step");
});

test("resume: bounded without user input, re-armed by a user message", () => {
	const s = setup(90);
	const cycle = () => {
		s.request({ instructions: "a", resume: "go on" });
		s.compactions.at(-1).onComplete();
	};
	for (let i = 0; i < MAX_AUTO_RESUMES; i++) cycle();
	assert.equal(s.messages.length, MAX_AUTO_RESUMES);
	cycle();
	assert.equal(s.messages.length, MAX_AUTO_RESUMES, "loop guard");
	assert.equal(s.emitted.at(-1)![1].resumed, false);
	assert.match(s.notices.at(-1)!, /resume skipped/);
	s.userInput("extension");
	cycle();
	assert.equal(s.messages.length, MAX_AUTO_RESUMES, "extension input does not re-arm");
	s.userInput();
	cycle();
	assert.equal(s.messages.length, MAX_AUTO_RESUMES + 1);
});

test("thinkingForCompaction caps only levels above the cap", () => {
	assert.equal(thinkingForCompaction("high", "low"), "low");
	assert.equal(thinkingForCompaction("max", "low"), "low");
	assert.equal(thinkingForCompaction("low", "low"), null);
	assert.equal(thinkingForCompaction("off", "low"), null);
	assert.equal(thinkingForCompaction("high", null), null);
	assert.equal(thinkingForCompaction(undefined, "low"), null);
});

test("config: PI_AUTO_COMPACT_THINKING sets the cap, 'keep' disables it, junk is ignored", () => {
	assert.equal(configFromEnv({}).compactThinking, "low");
	assert.equal(configFromEnv({ PI_AUTO_COMPACT_THINKING: "Medium" }).compactThinking, "medium");
	assert.equal(configFromEnv({ PI_AUTO_COMPACT_THINKING: "keep" }).compactThinking, null);
	assert.equal(configFromEnv({ PI_AUTO_COMPACT_THINKING: "bogus" }).compactThinking, "low");
});

test("compaction lowers the thinking level and restores it on completion", () => {
	const s = setup(80, { thinking: "high" });
	s.request({ reason: "r", force: true });
	assert.equal(s.compactions.length, 1);
	assert.deepEqual(s.levels, ["high", "low"], "capped while the summary is generated");
	s.compactions[0].onComplete({});
	assert.deepEqual(s.levels, ["high", "low", "high"], "restored afterwards");
});

test("compaction restores the thinking level on error", () => {
	const s = setup(80, { thinking: "high" });
	s.request({ reason: "r", force: true });
	s.compactions[0].onError(new Error("boom"));
	assert.deepEqual(s.levels, ["high", "low", "high"]);
});

test("compaction leaves a level that is already low untouched", () => {
	const s = setup(80, { thinking: "low" });
	s.request({ reason: "r", force: true });
	s.compactions[0].onComplete({});
	assert.deepEqual(s.levels, ["low"]);
});

test("compaction does not restore over a level the user changed meanwhile", () => {
	const s = setup(80, { thinking: "high" });
	s.request({ reason: "r", force: true });
	s.levels.push("medium");
	s.compactions[0].onComplete({});
	assert.deepEqual(s.levels, ["high", "low", "medium"]);
});

test("auto: compacts on its own when the agent settles past the automatic point of a large window", () => {
	const s = setup(0, { usage: { tokens: 250_000, contextWindow: 1_000_000 } });
	s.settle();
	assert.equal(s.compactions.length, 1);
	assert.equal(s.compactions[0].customInstructions, undefined, "uses pi's native summary prompt");
});

test("auto: below the point, on a small window, aborted, or switched off, nothing is compacted", () => {
	const below = setup(0, { usage: { tokens: 150_000, contextWindow: 1_000_000 } });
	below.settle();
	assert.equal(below.compactions.length, 0);
	const small = setup(0, { usage: { tokens: 120_000, contextWindow: 128_000 } });
	small.settle();
	assert.equal(small.compactions.length, 0, "a 128k window is left to pi's own compaction");
	const unknown = setup(0, { usage: { tokens: null, contextWindow: 1_000_000 } });
	unknown.settle();
	assert.equal(unknown.compactions.length, 0, "no token figure right after a compaction");
	const aborted = setup(0, { usage: { tokens: 250_000, contextWindow: 1_000_000 } });
	aborted.ctx.idle = true;
	aborted.piHandlers.agent_settled({ type: "agent_settled", aborted: true }, aborted.ctx);
	assert.equal(aborted.compactions.length, 0);
	process.env.PI_AUTO_COMPACT_AUTO_TOKENS = "0";
	try {
		const off = setup(0, { usage: { tokens: 250_000, contextWindow: 1_000_000 } });
		off.settle();
		assert.equal(off.compactions.length, 0);
	} finally {
		delete process.env.PI_AUTO_COMPACT_AUTO_TOKENS;
	}
});

test("auto: status reports the points for the current window", async () => {
	const s = setup(0, { usage: { tokens: 90_000, contextWindow: 1_000_000 } });
	await s.commands["auto-compact"].handler("status", s.ctx);
	assert.match(s.notices[0], /compacts on its own at: 200000 tokens/);
	assert.match(s.notices[0], /checkpoints from: 80000 tokens/);
	const small = setup(0, { usage: { tokens: 50_000, contextWindow: 128_000 } });
	await small.commands["auto-compact"].handler("status", small.ctx);
	assert.match(small.notices[0], /never for this window/);
});

function projected(turns: number, chars: number) {
	return [...Array(turns).keys()].flatMap((i) => [
		{ sourceEntry: { id: `a${i}`, type: "message", message: { role: "assistant" } }, messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] },
		{ sourceEntry: { id: `t${i}`, type: "message", message: { role: "toolResult", toolName: "bash" } }, messages: [{ role: "toolResult", content: [{ type: "text", text: "x".repeat(chars) }] }] },
	]);
}

test("prune: at the end of a run old large results are replaced through context_edit entries", () => {
	const s = setup(0);
	const event = { type: "agent_before_settle", outcome: "completed", entries: [], context: { contextEntries: projected(30, 8000) } };
	const result = s.piHandlers.agent_before_settle(event, s.ctx);
	assert.ok(result.entries.length > 0);
	type Edit = { type: string; targetId: string; replacement: { content: Array<{ text: string }> } };
	const edits: Edit[] = result.entries;
	assert.ok(edits.every((e) => e.type === "context_edit" && e.replacement.content[0].text.includes("removed from context")));
	assert.ok(!edits.some((e) => Number(e.targetId.slice(1)) >= 24), "the last 6 turns are untouched");
	assert.match(s.notices.at(-1) ?? "", /old tool results trimmed/);
});

test("prune: skipped for aborted or failed runs and small contexts", () => {
	const s = setup(0);
	const big = { entries: [], context: { contextEntries: projected(30, 8000) } };
	assert.equal(s.piHandlers.agent_before_settle({ ...big, outcome: "aborted" }, s.ctx), undefined);
	assert.equal(s.piHandlers.agent_before_settle({ type: "agent_before_settle", outcome: "completed", entries: [], context: { contextEntries: projected(30, 100) } }, s.ctx), undefined);
});

test("prune: tokens just trimmed are not counted when deciding to compact automatically", () => {
	const s = setup(0, { usage: { tokens: 205_000, contextWindow: 1_000_000 } });
	s.piHandlers.agent_before_settle({ type: "agent_before_settle", outcome: "completed", entries: [], context: { contextEntries: projected(30, 8000) } }, s.ctx);
	s.settle();
	assert.equal(s.compactions.length, 0, "pi's figure is stale until the next response");
	s.piHandlers.agent_start({ type: "agent_start" }, s.ctx);
	s.settle();
	assert.equal(s.compactions.length, 1, "a fresh figure above the point compacts");
});

test("auto: after a failed automatic compaction it waits for the context to grow before retrying", () => {
	const usage = { tokens: 250_000, contextWindow: 1_000_000 };
	const s = setup(0, { usage });
	s.settle();
	assert.equal(s.compactions.length, 1);
	s.compactions[0].onError(new Error("Nothing to compact"));
	s.settle();
	assert.equal(s.compactions.length, 1, "no immediate retry");
	usage.tokens = 270_000;
	s.settle();
	assert.equal(s.compactions.length, 1, "growth below the margin");
	usage.tokens = 276_000;
	s.settle();
	assert.equal(s.compactions.length, 2, "grew past the margin");
	s.compactions[1].onComplete({});
	usage.tokens = 201_000;
	s.settle();
	assert.equal(s.compactions.length, 3, "a successful compaction clears the hold");
});

test("prune: trimmed results are saved on disk and the stub names the file", () => {
	const dir = mkdtempSync(join(tmpdir(), "auto-compact-ext-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const s = setup(0);
		s.ctx.sessionManager = { getSessionId: () => "sess-42" };
		const event = { type: "agent_before_settle", outcome: "completed", entries: [], context: { contextEntries: projected(30, 8000) } };
		type Edit = { targetId: string; replacement: { content: Array<{ text: string }> } };
		const edits: Edit[] = s.piHandlers.agent_before_settle(event, s.ctx).entries;
		assert.ok(edits.length > 0);
		for (const edit of edits) {
			const file = join(dir, "prune-cache", "sess-42", `${edit.targetId}.txt`);
			assert.ok(edit.replacement.content[0].text.includes(`Full output: ${file}`));
			assert.equal(readFileSync(file, "utf8"), "x".repeat(8000));
		}
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("prune: with the stash switched off nothing is written and the stub says to re-run the tool", () => {
	const dir = mkdtempSync(join(tmpdir(), "auto-compact-ext-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_AUTO_COMPACT_PRUNE_STASH = "0";
	try {
		const s = setup(0);
		s.ctx.sessionManager = { getSessionId: () => "sess-43" };
		const event = { type: "agent_before_settle", outcome: "completed", entries: [], context: { contextEntries: projected(30, 8000) } };
		const edits = s.piHandlers.agent_before_settle(event, s.ctx).entries;
		assert.ok(edits[0].replacement.content[0].text.includes("Re-run the tool"));
		assert.equal(existsSync(join(dir, "prune-cache")), false);
	} finally {
		delete process.env.PI_AUTO_COMPACT_PRUNE_STASH;
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

/** Runs `fn` with PI_CODING_AGENT_DIR (and so the stats file) pointing at a fresh directory. */
async function inFreshAgentDir(fn: (dir: string) => void | Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "auto-compact-ext-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		await fn(dir);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("stats: pruning batches and compactions are recorded and summed up by /auto-compact stats", () =>
	inFreshAgentDir(async (dir) => {
		const s = setup(0, { usage: { tokens: 250_000, contextWindow: 1_000_000 } });
		s.ctx.sessionManager = { getSessionId: () => "sess-7" };
		s.piHandlers.agent_before_settle({ type: "agent_before_settle", outcome: "completed", entries: [], context: { contextEntries: projected(30, 8000) } }, s.ctx);
		s.settle();
		s.compactions[0].onComplete({});
		s.settle();
		s.compactions[1].onError(new Error("Nothing to compact"));
		await s.commands["auto-compact"].handler("stats 3", s.ctx);
		const text = s.notices.at(-1) ?? "";
		assert.match(text, /last 3 days \(1 session with activity\)/);
		const pruned = Number(/pruning: 1 batches, \d+ tool results trimmed, ~(\d+) tokens/.exec(text)?.[1]);
		assert.ok(pruned > 0);
		// pi's usage figure is stale after pruning, so the compaction is recorded with what pruning removed subtracted
		assert.match(text, new RegExp(`compactions: 1 automatic, 0 requested, 1 failed; context was ~${250_000 - pruned} tokens on average`));
		assert.equal(readFileSync(join(dir, "auto-compact-stats.jsonl"), "utf8").trim().split("\n").length, 3);
	}));

test("stats: a request from the model counts as requested, not automatic", () =>
	inFreshAgentDir(async () => {
		const s = setup(80);
		s.request({ reason: "checkpoint", instructions: "keep the contract" });
		s.settle();
		s.compactions[0].onComplete({});
		await s.commands["auto-compact"].handler("stats", s.ctx);
		assert.match(s.notices.at(-1) ?? "", /compactions: 0 automatic, 1 requested, 0 failed/);
	}));

test("stats: PI_AUTO_COMPACT_STATS=0 records nothing and says so", () =>
	inFreshAgentDir(async (dir) => {
		process.env.PI_AUTO_COMPACT_STATS = "0";
		try {
			const s = setup(0);
			s.ctx.sessionManager = { getSessionId: () => "sess-8" };
			s.piHandlers.agent_before_settle({ type: "agent_before_settle", outcome: "completed", entries: [], context: { contextEntries: projected(30, 8000) } }, s.ctx);
			await s.commands["auto-compact"].handler("stats", s.ctx);
			assert.match(s.notices.at(-1) ?? "", /stats are off/);
			assert.equal(existsSync(join(dir, "auto-compact-stats.jsonl")), false);
		} finally {
			delete process.env.PI_AUTO_COMPACT_STATS;
		}
	}));
