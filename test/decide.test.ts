import test from "node:test";
import assert from "node:assert/strict";
import {
	autoPoint,
	checkpointPoint,
	configFromEnv,
	decide,
	mergeConfig,
	parseTokens,
	DEFAULT_CONFIG,
	type AutoCompactConfig,
	type ContextUsageInfo,
} from "../src/index.ts";

const cfg: AutoCompactConfig = { ...DEFAULT_CONFIG, thresholdPercent: 60 };
const percentOnly = (percent: number | null): ContextUsageInfo => ({ tokens: null, window: null, percent });
const usage = (tokens: number, window: number): ContextUsageInfo => ({ tokens, window, percent: (tokens / window) * 100 });

test("decide: percentage fallback when the window is unknown", () => {
	const d = decide({}, cfg, percentOnly(30), false);
	assert.equal(d.action, "skip");
	assert.match(d.detail, /below threshold/);
	assert.equal(decide({}, cfg, percentOnly(60), false).action, "compact");
	assert.equal(decide({}, cfg, percentOnly(95), false).action, "compact");
});

test("decide: instructions are passed through as-is, with no fixed template", () => {
	assert.equal(decide({ instructions: "  keep the contract  " }, cfg, percentOnly(90), false).instructions, "keep the contract");
	assert.equal(decide({}, cfg, percentOnly(90), false).instructions, undefined);
	assert.equal(decide({ instructions: "   " }, cfg, percentOnly(90), false).instructions, undefined);
});

test("decide: instructions imply force when force is omitted", () => {
	assert.equal(decide({ instructions: "keep the contract" }, cfg, percentOnly(10), false).action, "compact");
});

test("decide: explicit force=false keeps the threshold even with instructions", () => {
	assert.equal(decide({ instructions: "keep the contract", force: false }, cfg, percentOnly(10), false).action, "skip");
	assert.equal(decide({ instructions: "keep the contract", force: false }, cfg, percentOnly(70), false).action, "compact");
});

test("decide: force bypasses threshold and unknown usage", () => {
	assert.equal(decide({ force: true }, cfg, percentOnly(null), false).action, "compact");
	assert.equal(decide({}, cfg, percentOnly(null), false).action, "skip");
});

test("decide: busy while a compaction is in flight", () => {
	assert.equal(decide({ force: true }, cfg, percentOnly(90), true).action, "busy");
});

test("decide: disabled config always skips", () => {
	assert.equal(decide({ force: true }, { ...cfg, enabled: false }, percentOnly(90), false).action, "skip");
});

test("checkpoints: the token point wins on big windows, the percentage on small ones", () => {
	assert.equal(checkpointPoint(1_000_000, cfg), 80_000);
	assert.equal(checkpointPoint(128_000, cfg), 76_800);
	assert.equal(decide({}, cfg, usage(79_000, 1_000_000), false).action, "skip");
	assert.equal(decide({}, cfg, usage(80_000, 1_000_000), false).action, "compact");
	assert.equal(decide({}, cfg, usage(70_000, 128_000), false).action, "skip");
	assert.equal(decide({}, cfg, usage(77_000, 128_000), false).action, "compact");
});

test("automatic compaction: only on windows larger than autoTokens, at autoTokens", () => {
	const auto = { source: "auto" };
	assert.equal(autoPoint(1_000_000, cfg), 200_000);
	assert.equal(autoPoint(200_000, cfg), null);
	assert.equal(autoPoint(128_000, cfg), null);
	assert.equal(decide(auto, cfg, usage(199_000, 1_000_000), false).action, "skip");
	assert.equal(decide(auto, cfg, usage(200_000, 1_000_000), false).action, "compact");
	const small = decide(auto, cfg, usage(127_000, 128_000), false);
	assert.equal(small.action, "skip", "a 128k window is left to pi's own overflow compaction");
	assert.match(small.detail, /left to pi/);
	assert.equal(decide(auto, { ...cfg, autoTokens: 0 }, usage(900_000, 1_000_000), false).action, "skip");
});

test("automatic compaction never decides from a percentage alone", () => {
	assert.equal(decide({ source: "auto" }, cfg, percentOnly(99), false).action, "skip");
	assert.equal(decide({ source: "auto" }, cfg, { tokens: null, window: 1_000_000, percent: null }, false).action, "skip");
});

test("parseTokens: plain numbers, k and m suffixes, junk", () => {
	assert.equal(parseTokens("200000"), 200_000);
	assert.equal(parseTokens("200k"), 200_000);
	assert.equal(parseTokens(" 1.5M "), 1_500_000);
	assert.equal(parseTokens("0"), 0);
	assert.equal(parseTokens("abc"), undefined);
	assert.equal(parseTokens(undefined), undefined);
});

test("mergeConfig: clamps and ignores junk", () => {
	assert.equal(mergeConfig(DEFAULT_CONFIG, { thresholdPercent: 500 }).thresholdPercent, 100);
	assert.equal(mergeConfig(DEFAULT_CONFIG, { thresholdPercent: Number.NaN }).thresholdPercent, 60);
	assert.equal(mergeConfig(DEFAULT_CONFIG, { enabled: false }).enabled, false);
	assert.equal(mergeConfig(DEFAULT_CONFIG, { autoTokens: -5 }).autoTokens, 0);
	assert.equal(mergeConfig(DEFAULT_CONFIG, { checkpointTokens: Number.NaN }).checkpointTokens, 80_000);
});

test("configFromEnv: reads the switch and the thresholds", () => {
	assert.equal(configFromEnv({}).enabled, true);
	assert.equal(configFromEnv({}).autoTokens, 200_000);
	assert.equal(configFromEnv({ PI_AUTO_COMPACT: "0" }).enabled, false);
	assert.equal(configFromEnv({ PI_AUTO_COMPACT: "FALSE" }).enabled, false);
	assert.equal(configFromEnv({ PI_AUTO_COMPACT_THRESHOLD: "75" }).thresholdPercent, 75);
	assert.equal(configFromEnv({ PI_AUTO_COMPACT_THRESHOLD: "abc" }).thresholdPercent, 60);
	assert.equal(configFromEnv({ PI_AUTO_COMPACT_AUTO_TOKENS: "300k" }).autoTokens, 300_000);
	assert.equal(configFromEnv({ PI_AUTO_COMPACT_AUTO_TOKENS: "0" }).autoTokens, 0);
	assert.equal(configFromEnv({ PI_AUTO_COMPACT_CHECKPOINT_TOKENS: "50k" }).checkpointTokens, 50_000);
});
