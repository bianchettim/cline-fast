# cline-fast Routing Rules

Always prefer `cline-fast` tools over built-in `search_codebase`, `editor`, or repeated `run_commands` to minimize round-trips and protect context budget:

| Task | Tool | Notes |
| :--- | :--- | :--- |
| Searches, globs, fuzzy paths, or read-only `git` (`status`/`diff`/`log`/`show`) | `batch_search` | Prefer over `search_codebase`; NEVER shell out `rg`/`grep`/`find`/`ls`/`git status` (text/regex/`symbol`/`related`, `enclosing: true`, <=20 queries) |
| Inspect unknown large files (>300 lines) | `quick_outline` (or `read_slices`) | NEVER shell out `grep "def "`/`"function"`; `mode: "skeleton"` or `read_slices.symbols` (`path::sym`), then `read_files(start_line, end_line)` |
| Edit >=2 hunks/files or edit + verify | `apply_edits` | Prefer over repeated `editor` calls; omit bounds on unique targets (`<=50`-line drifts auto-recover); `diff: true`, `bestEffort: true` |
| Run >=2 independent commands OR any command >25s (builds/tests/waits/SSH) | `run_checks` | Prefer over `run_commands` (built-in `run_commands` has a fixed 30s timeout and ignores `timeoutSec` — keep single `run_commands` <=20s); `run_checks` supports integer `timeoutSec`, `compact` folding, `CI=1`, `failFast` |

## Context & Latency Hygiene
1. **One batched call per phase**: combine related searches into 1 `batch_search`, related edits into 1 `apply_edits`, and independent checks (including diagnostics/SSH) into 1 `run_checks`.
2. **Outline before reading large files**: call `quick_outline` on files >300 lines, then read only targeted slices (`<=150` lines per call) with `read_files(start_line, end_line)`.
3. **Inspect spill footers instead of re-running**: when truncated output ends with `Full output saved: <path>`, inspect that file via `read_files(start_line, end_line)` or `batch_search`.
4. **Do not re-read unchanged files across turns**: reuse facts you already inspected; during long audits or refactors, write key findings and line numbers to a scratch note file so context compaction does not trigger repeated full-file reads.
5. **Use the workspace snapshot**: check the `[cline-fast workspace snapshot]` when present before running directory listings or `git status`.
6. **Respect read-only Plan Mode & `cwd` boundary**: use search/outline/read only in Plan Mode; `apply_edits` rejects writes outside `cwd` unless `CLINE_FAST_ALLOW_OUTSIDE_CWD=1`.
7. **Local Ollama / single-slot GPU hygiene**: avoid `spawn_agent` or teams for routine searches/edits (serializes GPU and evicts parent KV cache); batch locally instead to delay context compaction.
