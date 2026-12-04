# pi-auto-compact

[![CI](https://github.com/raffaelenatale/pi-auto-compact/actions/workflows/ci.yml/badge.svg)](https://github.com/raffaelenatale/pi-auto-compact/actions/workflows/ci.yml)
[![Publish](https://github.com/raffaelenatale/pi-auto-compact/actions/workflows/publish.yml/badge.svg)](https://github.com/raffaelenatale/pi-auto-compact/actions/workflows/publish.yml)

Context compaction for [pi](https://github.com/earendil-works/pi): automatic by **token count** (so a 1M window compacts at 200k and a 128k window never does), at **logical checkpoints** with a compaction prompt written by the agent, plus **pruning** of stale tool results that costs no model call.

## Why

pi compacts automatically when the context is close to full, and `/compact` summarizes on demand. Long sessions have better moments to compact: a task is closed, a phase is finished, the work is about to change focus. Compacting there works better — but only if the summary keeps what the *next* work needs. What that is, the agent knows better than any fixed template, so this extension always delegates the prompt to the agent's judgment and never merges in canned instructions.

## What you get

| Entry point | What it does |
| --- | --- |
| `/auto-compact [focus]` | Sends a request to the agent: write a compaction prompt for this focus (default: *continue working on the most recent work*) and run it through the `auto_compact` tool. |
| `/auto-compact status` | Shows whether the extension is enabled, the automatic and checkpoint points for the current window, the context usage and the pruning settings. |
| `/auto-compact stats [days]` | Sums up the last `days` days (default 7) of real use: pruning batches and estimated tokens trimmed, compactions by kind (automatic, requested, failed) and the context size at which they ran. One JSON line per event in `<agent dir>/auto-compact-stats.jsonl` (owner-only, 90 days kept, no command or file content); `PI_AUTO_COMPACT_STATS=0` records nothing. |
| `auto_compact` tool | The model compacts on its own at a checkpoint — no user command needed. `instructions` (the prompt it wrote) is required; the compaction runs right after the turn ends. |
| `auto-compact:request` event | Other extensions request a compaction: `{ reason?, instructions?, force?, resume? }`. Without `instructions`, pi's native summary prompt is used. With `resume`, that message is sent after a successful compaction and the agent continues without the user (max 3 in a row without user input). |
| `auto-compact:result` event | Outcomes: `compacted \| scheduled \| skipped \| busy \| error`, with `reason` and `detail`. |
| `globalThis.__pi_auto_compact_request(payload, ctx)` | Same request, for code that cannot reach the event bus. |

Compaction runs through pi's native `ctx.compact({ customInstructions })`. That call aborts any active agent run, so the `auto_compact` tool never compacts mid-run: it **schedules** the compaction, the agent closes its turn with a short message, and the compaction starts on `agent_settled`, when the agent is idle — like the native `/compact`, with no "operation was aborted" error. The tool's prompt guidelines tell the model this, without any skill.

## Guards

- **Automatic point**: when the agent settles with the context at or above `PI_AUTO_COMPACT_AUTO_TOKENS` (default `200k`, `0` = never on its own), the extension compacts with pi's native summary prompt. It only applies to windows larger than that: a 1M window compacts at 200k, while a window of 200k or less is left to pi's own overflow compaction and to pruning. Absolute tokens, not a percentage, because the per-turn cost follows the tokens in context, not the share of the window.
- **Checkpoint threshold**: unforced model-led requests are skipped below `PI_AUTO_COMPACT_CHECKPOINT_TOKENS` (default `80k`) or `PI_AUTO_COMPACT_THRESHOLD`% of the window (default `60`), whichever is lower. A forced request or one with explicit `instructions` coming from the event API bypasses it; the `auto_compact` tool bypasses it only with `force: true`, so the model cannot over-compact on its own.
- **Pruning**: at the end of a run, tool results older than the last 6 assistant turns and longer than 2000 characters are replaced by a short head and a note through pi's persistent `context_edit` entries (never `replace`/`insert`/`edit`/`write`/todo results, errors or images). It starts at ~50k context tokens and skips batches saving less than ~6k tokens, to avoid rewriting the cache for nothing. The full output of every trimmed result is kept in `<agent dir>/prune-cache/<session id>/<entry id>.txt` (owner-only permissions; tool output can contain secrets) and the note names the file, so the model reads it instead of re-running the tool; sessions not touched for 14 days are deleted when a session starts. Settings: `PI_AUTO_COMPACT_PRUNE=0` to disable, `…_PRUNE_TRIGGER`, `…_PRUNE_KEEP_TURNS`, `…_PRUNE_MIN_CHARS`, `…_PRUNE_MIN_SAVING`, `…_PRUNE_HEAD`, `…_PRUNE_STASH=0` to keep nothing on disk, `…_PRUNE_STASH_DAYS`.
- **In flight**: while a compaction is scheduled or running, further requests return `busy` without retry.
- **Disable**: `PI_AUTO_COMPACT=0` (or `false`) skips every request.
- **Thinking while compacting**: pi gives the summary a small output budget (for the turn prefix, half of `reserveTokens`, 8192 by default) and thinking counts against it, so at high levels the summary is cut off with "generation hit the token cap". While it compacts, the extension caps the thinking level (`PI_AUTO_COMPACT_THINKING`, default `low`; `keep` leaves it alone) and restores the previous level afterwards. A lower level is never raised, and a level you changed in the meantime is not overwritten. This covers compactions started by this extension, not pi's native `/compact` or threshold compaction.
- **No context**: outside a real pi session the request returns `error` instead of pretending success.

## Install

Published on GitHub Packages. You need a `~/.npmrc` that maps the scope to the GitHub registry with a token that has `read:packages` (any token works for packages of public repos; for private ones, the token's account must have access):

```ini
@raffaelenatale:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=<token>
```

Then:

```sh
pi install npm:@raffaelenatale/pi-auto-compact
```

After a release you can update with the same command (or `pi update`, if you installed without pinning a version). Reload pi (or restart the session) to load a newly installed version.

## Integration example

Another extension can compact at its own logical boundaries:

```ts
pi.events.emit("auto-compact:request", {
  reason: "phase 2 closed",
  instructions: "Keep the run contract and the phase findings table", // optional
  force: false,
});

pi.events.on("auto-compact:result", (r) => console.log(r.status, r.reason, r.detail));
```

## Development

```sh
git clone https://github.com/raffaelenatale/pi-auto-compact.git
cd pi-auto-compact
npm test          # node:test, no dependencies
```

- `src/index.ts` — the extension (single file, no runtime dependencies; `@earendil-works/pi-coding-agent` is host-provided and declared as a peer).
- `test/` — unit tests for the decision logic and the command/tool/event surfaces with a fake pi.
- CI runs the tests on Node 22 and 24; publishing to GitHub Packages happens on each [release](CHANGELOG.md), with a tag/version check.

Releasing: update `CHANGELOG.md`, bump `version` in `package.json`, push, then create a release tagged `v<version>` — the Publish workflow tests and publishes.

## License

[MIT](LICENSE)
