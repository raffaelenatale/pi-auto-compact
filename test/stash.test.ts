import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStash, defaultStashRoot, sweepStash } from "../src/stash.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "auto-compact-stash-"));

test("createStash: writes the full text under <root>/<session>/<entry>.txt, readable only by the owner", () => {
	const root = tmp();
	try {
		const path = createStash(root, "sess-1")?.("entry-9", "full output\nline 2");
		assert.equal(path, join(root, "sess-1", "entry-9.txt"));
		assert.equal(readFileSync(path!, "utf8"), "full output\nline 2");
		assert.equal(statSync(path!).mode & 0o077, 0, "file is not group/world accessible");
		assert.equal(statSync(join(root, "sess-1")).mode & 0o077, 0, "directory is not group/world accessible");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("createStash: refuses ids that could leave the stash directory", () => {
	const root = tmp();
	try {
		assert.equal(createStash(root, "../evil"), undefined);
		assert.equal(createStash(root, ""), undefined);
		assert.equal(createStash(root, undefined), undefined);
		const stash = createStash(root, "sess-1")!;
		assert.equal(stash("../x", "t"), undefined);
		assert.equal(stash("a/b", "t"), undefined);
		assert.equal(existsSync(join(root, "x.txt")), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("createStash: a failing write yields undefined instead of throwing", () => {
	const root = tmp();
	try {
		mkdirSync(join(root, "sess"), { recursive: true });
		// a directory where the entry file should go
		mkdirSync(join(root, "sess", "e1.txt"));
		assert.equal(createStash(root, "sess")!("e1", "t"), undefined);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("sweepStash: removes only sessions older than the limit", () => {
	const root = tmp();
	try {
		createStash(root, "old")!("e", "t");
		createStash(root, "fresh")!("e", "t");
		const now = Date.now();
		const twentyDaysAgo = new Date(now - 20 * 86_400_000);
		utimesSync(join(root, "old"), twentyDaysAgo, twentyDaysAgo);
		assert.equal(sweepStash(root, 14, now), 1);
		assert.equal(existsSync(join(root, "old")), false);
		assert.equal(existsSync(join(root, "fresh", "e.txt")), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("sweepStash: a missing directory is not an error", () => {
	assert.equal(sweepStash(join(tmpdir(), "auto-compact-no-such-dir"), 14), 0);
});

test("defaultStashRoot: follows PI_CODING_AGENT_DIR, else ~/.pi/agent", () => {
	assert.equal(defaultStashRoot({ PI_CODING_AGENT_DIR: "/x/agent" }), "/x/agent/prune-cache");
	assert.match(defaultStashRoot({}), /\.pi\/agent\/prune-cache$/);
});
