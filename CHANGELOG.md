# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.9.0] - 2026-12-04

### Added

- **`/auto-compact stats [days]`**: totals for the last `days` days (default 7) of pruning batches, tool results and estimated tokens trimmed, and compactions by kind (automatic, requested, failed) with the mean context size at which they ran. Each pruning batch and each compaction appends one JSON line to `<agent dir>/auto-compact-stats.jsonl` (`0600`; session id, counts and token figures only, no command or file content); events older than 90 days are dropped when a session starts and the file has grown past 256 KB. `PI_AUTO_COMPACT_STATS=0` records nothing.

### Changed

- A compaction that follows a pruning batch in the same run is recorded with the context size minus the tokens that batch removed, because pi's own usage figure is stale until the next response.

## [0.8.0] - 2026-12-04

### Added

- **Pruned tool output is kept on disk.** The full output of every result trimmed by pruning is written to `<agent dir>/prune-cache/<session id>/<entry id>.txt` (directories `0700`, files `0600`), and the note left in the context names the file: the model can `read` it instead of re-running a slow or side-effecting command. If the file cannot be written, the note says to re-run the tool as before. Sessions not modified for 14 days are deleted when a session starts. `PI_AUTO_COMPACT_PRUNE_STASH=0` keeps nothing on disk; `PI_AUTO_COMPACT_PRUNE_STASH_DAYS` changes the retention.
- `/auto-compact status` reports where pruned output is kept and for how long.

### Changed

- The note left by pruning ends with `Full output: <path> (read it, or re-run the tool).` instead of `Re-run the tool if you need them.` when the output was kept.

## [0.7.1] - 2026-12-04

### Fixed

- A failed automatic compaction (for example pi's "Nothing to compact") was retried, and notified, on every `agent_settled`. It now waits until the context has grown by 25k tokens (`AUTO_RETRY_MARGIN_TOKENS`), and a successful compaction clears the wait.

## [0.7.0] - 2026-12-04

### Added

- **Automatic compaction by token count.** When the agent settles with the context at or above `PI_AUTO_COMPACT_AUTO_TOKENS` (default `200k`; `0` turns it off; `200k`/`1m` suffixes accepted), the extension compacts on its own with pi's native summary prompt. Only windows larger than that are compacted automatically: a 1M window is compacted at 200k tokens, a 128k window is left to pi's own overflow compaction and to pruning.
- **Pruning of old tool results.** At the end of each run, results older than the last 6 assistant turns, longer than 2000 characters and not from stateful tools (`replace`, `insert`, `edit`, `write`, `manage_todo_list`, …) are replaced by a 400-character head and a note, through pi's append-only `context_edit` entries. Edits are persisted, so the cache prefix stays stable afterwards. Active from ~50k context tokens, and only when a batch saves at least ~6k tokens. Tunable with `PI_AUTO_COMPACT_PRUNE{,_TRIGGER,_KEEP_TURNS,_MIN_CHARS,_MIN_SAVING,_HEAD}`; `PI_AUTO_COMPACT_PRUNE=0` disables it.
- `PI_AUTO_COMPACT_CHECKPOINT_TOKENS` (default `80k`): model-led checkpoint compactions (the `auto_compact` tool, event requests without `force`) are allowed from this many tokens, or from `PI_AUTO_COMPACT_THRESHOLD`% of the window if that is lower.
- `/auto-compact status` reports the automatic and checkpoint points for the current window, and the pruning settings.

### Changed

- `decide()` takes a `ContextUsageInfo` (`{ tokens, window, percent }`) instead of a bare percentage; without a window or token count only checkpoint requests fall back to the percentage.

### Fixed

- `mergeConfig` typing: `compactThinking` could be assigned `undefined`.

## [0.6.0] - 2026-10-16

### Added

- `resume` on requests (event API and `auto_compact` tool): a message sent to the agent after a successful compaction, starting a new turn so the work continues without the user. Bounded to 3 automatic resumes without user input (`MAX_AUTO_RESUMES`).
- Requests arriving while the agent is busy are scheduled and run on `agent_settled` instead of aborting the run; a `scheduled` result is emitted.
- Requests from other extensions use the latest context seen by lifecycle handlers (pi's event bus passes no context).
- `examples/third-party.ts`: demo extension requesting compactions through the event API.

### Fixed

- "Turn prefix summarization failed: generation hit the token cap" when compacting at a high thinking level: thinking consumed the summary's output budget. The thinking level is now capped (default `low`, `PI_AUTO_COMPACT_THINKING`, `keep` to disable) for the duration of the compaction and restored afterwards.

## [0.5.0] - 2026-10-12

### Fixed

- No more "Error: This operation was aborted" after `auto_compact`. The tool no longer compacts mid-run (`ctx.compact()` aborts the active run): it schedules the compaction, which starts on `agent_settled`, once the agent's turn has ended cleanly.

### Changed

- The `auto_compact` tool returns `scheduled` instead of `started`; a second request while one is scheduled returns `busy`.
- Tool description and prompt guidelines: close the turn with a short message instead of "call it last because it aborts the turn".

## [0.4.0] - 2026-10-12

### Changed

- `/auto-compact` with no arguments no longer compacts with a fixed template: the agent writes the prompt to continue the most recent work.
- Removed the built-in default instructions. The compaction prompt is always the agent's (or the requesting extension's); without one, pi's native summary prompt is used.
- The `auto_compact` tool requires `instructions`, and instructions no longer imply `force` for the tool, so the model cannot bypass the threshold just by describing what to keep.
- Late compaction failures (e.g. "Nothing to compact") are shown to the user, not only emitted on `auto-compact:result`.

### Added

- Tool `promptSnippet` and `promptGuidelines`, so the model knows when to compact on its own without a separate skill.
- Tests for the command, the tool and the event API.
- `LICENSE`, `CHANGELOG.md`, `pi-package` keyword and package metadata.

## [0.3.0] - 2026-10-12

### Added

- `/auto-compact <focus>`: the agent writes a compaction prompt for the described focus and runs it through the `auto_compact` tool.

## [0.2.0] - 2026-10-12

### Added

- Model-callable `auto_compact` tool.

## [0.1.0] - 2026-10-12

### Added

- First release on GitHub Packages: `/auto-compact` command, `auto-compact:request` / `auto-compact:result` events, threshold and in-flight guards.

[0.9.0]: https://github.com/raffaelenatale/pi-auto-compact/releases/tag/v0.9.0
[0.8.0]: https://github.com/raffaelenatale/pi-auto-compact/releases/tag/v0.8.0
[0.7.1]: https://github.com/raffaelenatale/pi-auto-compact/releases/tag/v0.7.1
[0.7.0]: https://github.com/raffaelenatale/pi-auto-compact/releases/tag/v0.7.0
[0.6.0]: https://github.com/raffaelenatale/pi-auto-compact/releases/tag/v0.6.0
[0.5.0]: https://github.com/raffaelenatale/pi-auto-compact/releases/tag/v0.5.0
[0.4.0]: https://github.com/raffaelenatale/pi-auto-compact/releases/tag/v0.4.0
[0.3.0]: https://github.com/raffaelenatale/pi-auto-compact/releases/tag/v0.3.0
[0.2.0]: https://github.com/raffaelenatale/pi-auto-compact/releases/tag/v0.2.0
[0.1.0]: https://github.com/raffaelenatale/pi-auto-compact/releases/tag/v0.1.0
