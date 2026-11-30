import type { ResolvedClineFastConfig } from "./profile.js";

export function renderRoutingRules(
  config: Pick<
    ResolvedClineFastConfig,
    "profile" | "compactRules" | "includeOllamaGuidance" | "maxBytes"
  >,
): string {
  if (config.compactRules) {
    const lines = [
      "# cline-fast Routing Rules",
      "",
      "Prefer batching with `cline-fast` tools to minimize LLM round-trips and protect context budget:",
      "",
      "| Task | Tool | Notes |",
      "| :--- | :--- | :--- |",
      "| >=2 searches, globs, fuzzy paths, or read-only `git` (`status`/`diff`/`log`/`show`) | `batch_search` | Up to 20 queries in 1 call; never shell out `rg`/`grep`/`find`/`ls`/`git status` |",
      "| Inspect unknown large files (>300 lines) | `quick_outline` (or `read_slices`) | Map symbol line ranges first, then call `read_files(start_line, end_line)` |",
      "| Edit >=2 hunks/files or edit + verify | `apply_edits` | Omit bounds on unique targets (`<=50`-line drifts auto-recover); `diff: true` (`+-2` lines), `bestEffort: true` (>=3 files) |",
      "| Run >=2 independent build/lint/test commands | `run_checks` | Concurrent execution; `outputMode: \"compact\"` (default) keeps failure diagnostics |",
      "",
      "## Context & Latency Hygiene",
      "1. **One batched call per phase**: combine related searches into 1 `batch_search`, related edits into 1 `apply_edits`, and independent checks into 1 `run_checks`.",
      "2. **Outline before reading large files**: call `quick_outline` on files >300 lines, then read only targeted slices (`<=150` lines per call) with `read_files(start_line, end_line)`.",
      "3. **Inspect spill footers instead of re-running**: when truncated output ends with `Full output saved: <path>`, inspect that file via `read_files(start_line, end_line)` or `batch_search`.",
      "4. **Do not re-read unchanged files across turns**: reuse facts you already inspected; during long audits or refactors, write key findings and line numbers to a scratch note file so context compaction does not trigger repeated full-file reads.",
      "5. **Use the workspace snapshot**: check the `[cline-fast workspace snapshot]` below before running directory listings or `git status`.",
    ];
    if (config.includeOllamaGuidance) {
      const ctxLabel = config.profile === "ollama-96k" ? "Local 96K" : "Local 64K";
      lines.push(
        `6. **${ctxLabel} / single-slot GPU hygiene**: avoid \`spawn_agent\` or teams for routine searches/edits (serializes GPU and evicts parent KV cache); batch locally instead to delay context compaction.`,
      );
    }
    return lines.join("\n");
  }

  const lines = [
    "# cline-fast Tool Routing & Latency Rules",
    "",
    `Active profile: \`${config.profile}\` (inline tool output cap: ${config.maxBytes} UTF-8 bytes).`,
    "",
    "| Task | Preferred Tool | Why |",
    "| :--- | :--- | :--- |",
    "| Run >=2 text/regex/glob/fuzzy/read-only `git` queries | `batch_search` | Up to 20 concurrent queries in 1 call instead of serial `run_commands` / `search_codebase` turns |",
    "| Map unknown files (>300 lines) before reading | `quick_outline` (or `read_slices`) | Returns exact symbol/section line ranges across up to 40 files without full-file context bloat |",
    "| Read small files (<300 lines) or known line ranges | Built-in `read_files(start_line, end_line)` | Exact targeted reads with no wasted tokens |",
    "| Edit >=2 hunks, create/update >=2 files, or edit + verify | `apply_edits` | Atomic multi-file writes (`bestEffort: true` for >=3 files) + optional inline `verify` |",
    "| Run >=2 independent build, lint, test, or diagnostic commands | `run_checks` | Bounded concurrent execution with head-tail folded failure diagnostics (`outputMode: \"compact\"`) |",
    "",
    "## Guidelines",
    "1. Pack independent searches into one `batch_search` call (use `outputMode: \"files_with_matches\"` or `\"count\"` for broad scans).",
    "2. Outline large files (>300 lines) with `quick_outline` first, then read specific slices (`<=150` lines per call) with `read_files(start_line, end_line)`.",
    "3. Do not re-read unchanged files across turns: reuse facts you already inspected, and write intermediate findings/line numbers to a scratch note file during long audits so compaction does not cause repeated reads.",
    "4. Check the `[cline-fast workspace snapshot]` before running `ls` or `git status`.",
    "5. Keep `run_checks` in `compact` mode for pass/fail loops; switch to `full` only when passing stdout is required.",
  ];
  if (config.includeOllamaGuidance) {
    lines.push(
      "6. On single-slot local Ollama servers (`OLLAMA_NUM_PARALLEL=1`), avoid `spawn_agent` for routine lookups or small edits since it serializes inference and evicts the parent KV cache.",
    );
  }
  return lines.join("\n");
}
