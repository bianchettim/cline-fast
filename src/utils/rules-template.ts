import { CODE_MODE_API_DTS } from "../tools/code-mode.js";
import type { ClineFastToolName, ResolvedClineFastConfig } from "./profile.js";

export function renderRoutingRules(
  config: Pick<
    ResolvedClineFastConfig,
    "profile" | "compactRules" | "includeOllamaGuidance" | "maxBytes" | "codeMode"
  >,
  enabledTools?: readonly ClineFastToolName[],
): string {
  const hasCodeMode = enabledTools
    ? enabledTools.includes("run_script")
    : Boolean(config.codeMode);
  const codeModeOnly = Boolean(
    enabledTools && enabledTools.length === 1 && enabledTools[0] === "run_script",
  );

  if (codeModeOnly) {
    const lines = [
      "# cline-fast Code Mode Routing Rules",
      "",
      `Active profile: \`${config.profile}\` (Code-Mode-only, inline output cap: ${config.maxBytes} UTF-8 bytes).`,
      "",
      "Route multi-step searches, file reads/outlines, batch edits, and checks through `run_script` using the typed `fast.*` API:",
      "1. **Chain dependent steps in 1 script**: combine `fast.listFiles`, `fast.grep`, `fast.readLines` / `fast.outline`, `fast.edit`, and `fast.check` instead of serial tool round-trips.",
      "2. **Filter in memory**: return only the exact lines/summaries needed; inspect any `spillPath` directly inside the script via `fast.readSpill(spillPath, start, end)`.",
      "3. **Use the workspace snapshot**: check `[cline-fast workspace snapshot]` below before scanning directories.",
    ];
    if (config.includeOllamaGuidance) {
      const ctxLabel = config.profile === "ollama-96k" ? "Local 96K" : "Local 64K";
      lines.push(
        `4. **${ctxLabel} / single-slot GPU hygiene**: avoid \`spawn_agent\` for routine tasks; keep intermediate data out of context to delay compaction.`,
      );
    }
    lines.push(
      "",
      "## Code Mode API (`run_script`)",
      "Example: `const h = await fast.grep(\"foo\", { glob: \"!*.test.ts\" }); return Promise.all(h.slice(0, 5).map(x => fast.readLines(x.file, Math.max(1, x.line - 3), x.line + 8)));`",
      CODE_MODE_API_DTS,
    );
    return lines.join("\n");
  }

  if (config.compactRules) {
    const lines = [
      "# cline-fast Routing Rules",
      "",
      "Always prefer `cline-fast` tools over built-in `search_codebase`, `editor`, or repeated `run_commands` to minimize round-trips and protect context budget:",
      "",
      "| Task | Tool | Notes |",
      "| :--- | :--- | :--- |",
      "| Searches, globs, fuzzy paths, or read-only `git` (`status`/`diff`/`log`/`show`) | `batch_search` | Prefer over `search_codebase`; NEVER shell out `rg`/`grep`/`find`/`ls`/`git status` (text/regex/`symbol`/`related`, `enclosing: true`, <=20 queries) |",
      "| Inspect unknown large files (>300 lines) | `quick_outline` (or `read_slices`) | NEVER shell out `grep \"def \"`/`\"function\"`; `mode: \"skeleton\"` or `read_slices.symbols` (`path::sym`), then `read_files(start_line, end_line)` |",
      "| Edit >=2 hunks/files or edit + verify | `apply_edits` | Prefer over repeated `editor` calls; omit bounds on unique targets (`<=50`-line drifts auto-recover); `diff: true`, `bestEffort: true` |",
      "| Run >=2 independent commands OR any command >25s (builds/tests/waits/SSH) | `run_checks` | Prefer over `run_commands` (built-in `run_commands` has a fixed 30s timeout and ignores `timeoutSec` — keep single `run_commands` <=20s); `run_checks` supports integer `timeoutSec`, `compact` folding, `CI=1`, `failFast` |",
    ];
    if (hasCodeMode) {
      lines.push(
        "| Multi-step search -> read/filter -> edit/check, or >2 slices/spills | `run_script` | PREFER 1 async JS snippet via `fast.*` over 3+ serial turns; intermediate data stays out of context |",
      );
    }
    lines.push(
      "",
      "## Context & Latency Hygiene",
      "1. **One batched call per phase**: combine related searches into 1 `batch_search`, related edits into 1 `apply_edits`, and independent checks (including diagnostics/SSH) into 1 `run_checks`.",
      "2. **Outline before reading large files**: call `quick_outline` on files >300 lines, then read only targeted slices (`<=150` lines per call) with `read_files(start_line, end_line)`.",
      "3. **Inspect spill footers instead of re-running**: when truncated output ends with `Full output saved: <path>`, inspect that file via `read_files(start_line, end_line)` or `batch_search`.",
      "4. **Do not re-read unchanged files across turns**: reuse facts you already inspected; during long audits or refactors, write key findings and line numbers to a scratch note file so context compaction does not trigger repeated full-file reads.",
      "5. **Use the workspace snapshot**: check the `[cline-fast workspace snapshot]` below before running directory listings or `git status`.",
      "6. **Respect read-only Plan Mode & `cwd` boundary**: use search/outline/read only in Plan Mode; `apply_edits` rejects writes outside `cwd` unless `CLINE_FAST_ALLOW_OUTSIDE_CWD=1`.",
    );
    let nextNum = 7;
    if (hasCodeMode) {
      lines.push(
        `${nextNum}. **Hybrid Code Mode**: use direct \`cline-fast\` tools for simple 1-phase calls; use \`run_script\` whenever chaining >=2 dependent phases or filtering large results/spills in memory.`,
      );
      nextNum++;
    }
    if (config.includeOllamaGuidance) {
      const ctxLabel = config.profile === "ollama-96k" ? "Local 96K" : "Local 64K";
      lines.push(
        `${nextNum}. **${ctxLabel} / single-slot GPU hygiene**: avoid \`spawn_agent\` or teams for routine searches/edits (serializes GPU and evicts parent KV cache); batch locally instead to delay context compaction.`,
      );
    }
    if (hasCodeMode) {
      lines.push(
        "",
        "## Code Mode API (`run_script`)",
        "Example: `const h = await fast.grep(\"foo\", { glob: \"!*.test.ts\" }); return Promise.all(h.slice(0, 5).map(x => fast.readLines(x.file, Math.max(1, x.line - 3), x.line + 8)));`",
        CODE_MODE_API_DTS,
      );
    }
    return lines.join("\n");
  }

  const lines = [
    "# cline-fast Tool Routing & Latency Rules",
    "",
    `Active profile: \`${config.profile}\` (inline tool output cap: ${config.maxBytes} UTF-8 bytes).`,
    "Always prefer `cline-fast` tools over built-in `search_codebase`, `editor`, or repeated `run_commands`:",
    "",
    "| Task | Preferred Tool | Why |",
    "| :--- | :--- | :--- |",
    "| Run text/regex/`symbol`/`related`/glob/fuzzy/read-only `git` queries | `batch_search` | Prefer over `search_codebase` & shell `grep`/`rg`/`find`/`ls`: `enclosing: true`, skips lockfiles/`*.min.*`/`*.map`, <=20 queries |",
    "| Map unknown files (>300 lines) before reading | `quick_outline` (or `read_slices`) | Never shell out `grep \"def \"`; supports `mode: \"skeleton\"` & `read_slices.symbols` (`path::sym`) across 5–8 files (max 40) |",
    "| Read small files (<300 lines) or known line ranges | Built-in `read_files(start_line, end_line)` | Exact targeted reads with no wasted tokens |",
    "| Edit >=2 hunks, create/update >=2 files, or edit + verify | `apply_edits` | Prefer over repeated `editor` calls: atomic multi-file writes (`bestEffort: true` for >=3 files) + inline `verify` (`CI=1`) |",
    "| Run >=2 independent commands OR any command >25s (build, lint, test, wait, SSH) | `run_checks` | Prefer over `run_commands` (built-in `run_commands` has a fixed 30s timeout and ignores `timeoutSec` — keep single `run_commands` <=20s): concurrent execution + integer `timeoutSec` + `failFast` + `compact` failure folding |",
  ];
  if (hasCodeMode) {
    lines.push(
      "| Chain multi-step search/filter/read/edit loops | `run_script` | PREFER 1 async JS snippet via `fast.*` over 3+ serial turns, keeping intermediate matches and spills out of context |",
    );
  }
  lines.push(
    "",
    "## Guidelines",
    "1. Pack independent searches into one `batch_search` call (use `outputMode: \"files_with_matches\"` or `\"count\"` for broad scans).",
    "2. Outline large files (>300 lines) with `quick_outline` first, then read specific slices (`<=150` lines per call) with `read_files(start_line, end_line)`.",
    "3. Do not re-read unchanged files across turns: reuse facts you already inspected, and write intermediate findings/line numbers to a scratch note file during long audits so compaction does not cause repeated reads.",
    "4. Check the `[cline-fast workspace snapshot]` before running `ls` or `git status`.",
    "5. Keep `run_checks` in `compact` mode for pass/fail loops; switch to `full` only when passing stdout is required.",
    "6. Respect read-only Plan Mode (search/outline/read only) and the `cwd` write boundary (`apply_edits` rejects writes outside `cwd` unless `CLINE_FAST_ALLOW_OUTSIDE_CWD=1`).",
  );
  let nextNum = 7;
  if (hasCodeMode) {
    lines.push(
      `${nextNum}. Use direct \`cline-fast\` tools for simple 1-phase calls; use \`run_script\` when chaining >=2 dependent phases, filtering large results/spills in memory, or inspecting multiple slices in 1 turn.`,
    );
    nextNum++;
  }
  if (config.includeOllamaGuidance) {
    lines.push(
      `${nextNum}. On single-slot local Ollama servers (\`OLLAMA_NUM_PARALLEL=1\`), avoid \`spawn_agent\` for routine lookups or small edits since it serializes inference and evicts the parent KV cache.`,
    );
  }
  if (hasCodeMode) {
    lines.push(
      "",
      "## Code Mode API (`run_script`)",
      "Example: `const h = await fast.grep(\"foo\", { glob: \"!*.test.ts\" }); return Promise.all(h.slice(0, 5).map(x => fast.readLines(x.file, Math.max(1, x.line - 3), x.line + 8)));`",
      CODE_MODE_API_DTS,
    );
  }
  return lines.join("\n");
}
