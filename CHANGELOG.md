# Changelog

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
