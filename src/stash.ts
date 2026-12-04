/**
 * Stash: the full output of tool results trimmed by pruning, one file per result under
 * `<agent dir>/prune-cache/<session id>/<entry id>.txt`. Tool output can hold secrets, so
 * directories are 0700 and files 0600.
 */
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SAFE_NAME = /^[\w.-]+$/;

/** `<agent dir>/prune-cache`, following `PI_CODING_AGENT_DIR` like pi does. */
export function defaultStashRoot(env: Record<string, string | undefined> = process.env): string {
	return join(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "prune-cache");
}

/** A writer for one session: `(entryId, text) => path`, or `undefined` when the session or entry id is unusable or the write fails. */
export function createStash(root: string, sessionId: unknown): ((entryId: string, text: string) => string | undefined) | undefined {
	if (typeof sessionId !== "string" || !SAFE_NAME.test(sessionId)) return undefined;
	const dir = join(root, sessionId);
	return (entryId, text) => {
		if (!SAFE_NAME.test(entryId)) return undefined;
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const file = join(dir, `${entryId}.txt`);
			writeFileSync(file, text, { mode: 0o600 });
			return file;
		} catch {
			return undefined;
		}
	};
}

/** Deletes session directories under `root` not modified for more than `maxAgeDays`; returns how many. Never throws. */
export function sweepStash(root: string, maxAgeDays: number, now: number = Date.now()): number {
	let removed = 0;
	try {
		for (const name of readdirSync(root)) {
			const dir = join(root, name);
			try {
				if (now - statSync(dir).mtimeMs > maxAgeDays * 86_400_000) {
					rmSync(dir, { recursive: true, force: true });
					removed++;
				}
			} catch {
				// an entry that vanished or cannot be removed is left for the next sweep
			}
		}
	} catch {
		// no stash directory yet
	}
	return removed;
}
