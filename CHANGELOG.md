# Changelog

## v0.2.0

Ported core `agy-fast` v0.3.3 reliability, output-preservation, and ergonomics upgrades adapted for Cline Desktop & local Ollama workflows:

- **Spill-on-Overflow to Private Cache (`src/utils/spill.ts`)**: when `run_checks`, `apply_edits` inline `verify`, or `batch_search` exceeds the profile inline byte ceiling (`maxBytes`), full untruncated output is automatically written to private `0o700`/`0o600` files under `~/.cline/cache/cline-fast/spills/` (2 MiB/file cap, 20-file FIFO rotation, symlink/ownership/TOCTOU guards, trailing `Full output saved:` footer; disable via `CLINE_FAST_SPILL=0`).
- **Compact `+-2`-Line Diff & `<=50`-Line Drift Auto-Recovery in `apply_edits`**: added `diff: true` (`--cli edit --diff`), automatic safe shift recovery for unique exact matches within 50 lines (`auto-shifted L...->L...`), 0-byte file line-count fix, reversed line-range & EOF diagnostics, and clearer `bestEffort` retry wording.
- **Broad-Scan & `full`-Mode Truncation Hints**: `batch_search` suggests `outputMode: "files_with_matches"` / `"count"` on truncated broad scans; `run_checks` reminds callers to omit `outputMode` (`compact` default) when `full` mode truncates passing output.
- **Explicit Absolute-Path `cwd` Inference**: omitted `cwd` from plugin/home directories now succeeds automatically in MCP and ClineCore plugin modes when every target path in the call is already an explicit full absolute path.
- **Upgraded `--cli` Runner & Per-Install Updater Isolation**: added `--file` / `--from-file <path>` bounded UTF-8 JSON input (with UTF-16 BOM guidance), `--diff`, `--query`/`-q`/`--paths` aliases, `--context <0..10>` help, `Valid flags:` error hints, and per-install updater state/lock isolation (`realpathSync.native` on Windows).
- **Resilient `walkFiles`, Windows PowerShell Direct Spawn & Benchmark Hygiene**: retained already-scanned sibling prefixes on `maxDirs`/timeout truncation, added direct PowerShell `-NoLogo -NoProfile -NonInteractive` spawning on Windows, hardened `install.sh` / `install.ps1`, and added `run_checks` `full`/`single-cmd` tracking to `dist/benchmark.mjs`.

## v0.1.1

- **`ollama-96k` Profile**: added preset (`maxBytes=12000`, `maxSnapshotBytes=1400`, `schemaCompat="minimal"`, `compactRules=true`, `includeOllamaGuidance=true`) for 96K local Ollama models alongside `ollama-64k` and `standard`. Fixed `scripts/install.mjs config --profile` switching so preset `maxBytes`/`schemaCompat` update reliably when changing profiles.
- **Anti-Re-Read & Outline-First Routing Rules**: added explicit guidance to outline `>300`-line files before targeted `<=150`-line reads and persist key findings to a scratch note file during long audits to avoid repeated full-file reads after context compaction.
- **Benchmark Diagnostics**: added `outputCutoffs`, `compactionDrops` (`>10K` input-token drops across consecutive assistant turns), and `duplicateFileReads` (with top repeated file path) to `dist/benchmark.mjs`.

## v0.1.0

Initial release of `cline-fast` (port of `INK-Q/agy-fast` v0.3.2 for Cline Desktop and Cline CLI):

- **Native ClineCore Plugin (`dist/cline-plugin.js`)**: in-process registration of `batch_search`, `apply_edits`, `quick_outline`, `read_slices`, and `run_checks`, static KV-cache-safe routing rules + workspace snapshot (`api.registerRule`), and `/fast-status` + `/fast-snapshot` slash commands.
- **Standalone MCP & CLI Runner (`dist/mcp-server.mjs`)**: stdio JSON-RPC 2.0 server (`50 s` safe timeout budget) and `--cli` direct mode.
- **Configurable Profiles**: `ollama-64k` (default) and `standard` with 3-tier resolution (defaults -> `~/.cline/data/settings/cline-fast.json` -> `<workspace>/.cline/cline-fast.json` -> env vars).
- **Cline Session Benchmark CLI (`dist/benchmark.mjs`)**: offline analyzer for `~/.cline/data/sessions/` and `~/.cline/data/logs/hooks.jsonl`.
- **Installer, Doctor & Auto-Updater**: cross-platform `scripts/install.mjs`, `install.sh`, `install.ps1`, and background updater targeting `bianchettim/cline-fast`.
