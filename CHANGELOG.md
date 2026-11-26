# Changelog

## v0.1.0

Initial release of `cline-fast` (port of `INK-Q/agy-fast` v0.3.2 for Cline Desktop and Cline CLI):

- **Native ClineCore Plugin (`dist/cline-plugin.js`)**: in-process registration of `batch_search`, `apply_edits`, `quick_outline`, `read_slices`, and `run_checks`, static KV-cache-safe routing rules + workspace snapshot (`api.registerRule`), and `/fast-status` + `/fast-snapshot` slash commands.
- **Standalone MCP & CLI Runner (`dist/mcp-server.mjs`)**: stdio JSON-RPC 2.0 server (`50 s` safe timeout budget) and `--cli` direct mode.
- **Configurable Profiles**: `ollama-64k` (default) and `standard` with 3-tier resolution (defaults -> `~/.cline/data/settings/cline-fast.json` -> `<workspace>/.cline/cline-fast.json` -> env vars).
- **Cline Session Benchmark CLI (`dist/benchmark.mjs`)**: offline analyzer for `~/.cline/data/sessions/` and `~/.cline/data/logs/hooks.jsonl`.
- **Installer, Doctor & Auto-Updater**: cross-platform `scripts/install.mjs`, `install.sh`, `install.ps1`, and background updater targeting `bianchettim/cline-fast`.
