# cline-fast Routing Rules

Prefer batching with `cline-fast` tools to minimize LLM round-trips and protect context budget:

| Task | Tool | Notes |
| :--- | :--- | :--- |
| >=2 searches, globs, fuzzy paths, or read-only `git` (`status`/`diff`/`log`/`show`) | `batch_search` | Up to 20 queries in 1 call; never shell out `rg`/`grep`/`find`/`ls`/`git status` |
| Inspect unknown large files (>300 lines) | `quick_outline` (or `read_slices`) | Map symbol line ranges first, then call `read_files(start_line, end_line)` |
| Edit >=2 hunks/files or edit + verify | `apply_edits` | Omit bounds on unique targets (`<=50`-line drifts auto-recover); `diff: true` (`+-2` lines), `bestEffort: true` (>=3 files) |
| Run >=2 independent build/lint/test commands | `run_checks` | Concurrent execution; `outputMode: "compact"` (default) keeps failure diagnostics |

## Context & Latency Hygiene
1. **One batched call per phase**: combine related searches into 1 `batch_search`, related edits into 1 `apply_edits`, and independent checks into 1 `run_checks`.
2. **Outline before reading large files**: call `quick_outline` on files >300 lines, then read only targeted slices (`<=150` lines per call) with `read_files(start_line, end_line)`.
3. **Inspect spill footers instead of re-running**: when truncated output ends with `Full output saved: <path>`, inspect that file via `read_files(start_line, end_line)` or `batch_search`.
4. **Do not re-read unchanged files across turns**: reuse facts you already inspected; during long audits or refactors, write key findings and line numbers to a scratch note file so context compaction does not trigger repeated full-file reads.
5. **Use the workspace snapshot**: check the `[cline-fast workspace snapshot]` when present before running directory listings or `git status`.
6. **Local Ollama / single-slot GPU hygiene**: avoid `spawn_agent` or teams for routine searches/edits (serializes GPU and evicts parent KV cache); batch locally instead to delay context compaction.
