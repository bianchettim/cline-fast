# cline-fast

> 🌐 **Language:** **English** | [Italiano](README.it.md)

**Latency, Context-Budget & Tool-Call Accelerator for Cline Desktop and Cline CLI**

`cline-fast` is a zero-runtime-dependency port of [INK-Q/agy-fast](https://github.com/INK-Q/agy-fast) tailored for **Cline Desktop**, **Cline CLI**, and local/remote LLM setups (including **64K / 96K Ollama** servers with `OLLAMA_NUM_PARALLEL=1`).

It consolidates fragmented searches, large-file symbol discovery, multi-file edits, and build/test commands into 5 batched tools — while keeping tool responses compact and injecting a static, KV-cache-friendly workspace snapshot once at session startup.

---

## Dual-Mode Architecture

| Mode | Entrypoint | Best For | Key Features |
| :--- | :--- | :--- | :--- |
| **Native ClineCore Plugin** *(default)* | [`dist/cline-plugin.js`](dist/cline-plugin.js) | **Cline Desktop 3.0+** & **Cline CLI** | In-process tools (zero IPC overhead), static `api.registerRule()` snapshot (100% KV-cache prefix reuse), 150 s execution budget, `/fast-status` & `/fast-snapshot` slash commands |
| **Standalone MCP + `--cli`** *(fallback)* | [`dist/mcp-server.mjs`](dist/mcp-server.mjs) | **VS Code Cline**, MCP-only hosts, scripts | Standard JSON-RPC 2.0 stdio MCP server (`50 s` safe timeout budget) + direct `--cli` runner |

---

## Quick Start

**Requirements:** **Node.js >= 22** (required by ClineCore). Optional: [`ripgrep` (`rg`)](https://github.com/BurntSushi/ripgrep) for faster code search (falls back to pure Node.js automatically).

### Native Plugin Install (Recommended)

```bash
# Via Cline CLI directly from GitHub
cline plugin install --git https://github.com/bianchettim/cline-fast.git
# (or `cline-cli plugin install --git https://github.com/bianchettim/cline-fast.git`)

# Or via the one-command installer (macOS / Linux)
curl -fsSL https://raw.githubusercontent.com/bianchettim/cline-fast/main/install.sh | sh

# Windows PowerShell
irm https://raw.githubusercontent.com/bianchettim/cline-fast/main/install.ps1 | iex
```

### Local Clone Install

```bash
git clone https://github.com/bianchettim/cline-fast.git
cd cline-fast
node scripts/install.mjs install --mode plugin --context-profile ollama-64k
```

### Standalone MCP Fallback (Cline Desktop / VS Code Cline)

```bash
node scripts/install.mjs install --mode mcp --context-profile ollama-64k
```

Or add to `~/.cline/data/settings/cline_mcp_settings.json`:

```json
{
  "mcpServers": {
    "cline-fast": {
      "transport": {
        "type": "stdio",
        "command": "node",
        "args": ["/path/to/cline-fast/dist/mcp-server.mjs", "--context-profile", "ollama-64k"]
      }
    }
  }
}
```

---

## Context & Tool Profiles (`--context-profile` and `--profile`)

`cline-fast` separates context-budget presets from tool-subset presets, configurable globally at `~/.cline/data/settings/cline-fast.json` or per-project at `<workspace>/.cline/cline-fast.json`:

| Context Profile (`--context-profile`) | `ollama-64k` *(default)* | `ollama-96k` | `standard` |
| :--- | :--- | :--- | :--- |
| **Inline Output Cap (`maxBytes`)** | `8,000` UTF-8 bytes | `12,000` UTF-8 bytes | `16,000` UTF-8 bytes |
| **Snapshot Cap (`maxSnapshotBytes`)** | `1,200` bytes | `1,400` bytes | `1,600` bytes |
| **JSON Schema (`schemaCompat`)** | `minimal` (strips range/length keywords for cleaner local-model tool calling) | `minimal` | `standard` |
| **Routing Rules (`compactRules`)** | Ultra-compact | Ultra-compact | Detailed |
| **Single-Slot GPU Guidance** | Warns against `spawn_agent` for routine lookups (`OLLAMA_NUM_PARALLEL=1`) | Warns against `spawn_agent` for routine lookups | Disabled |

Tool preset profiles via `--profile <full|readonly|minimal>`:
- `full` *(default)*: all 5 core tools (`+ run_script` when `--code-mode` is enabled).
- `readonly`: `batch_search`, `quick_outline`, `read_slices`.
- `minimal`: `batch_search`, `apply_edits`, `run_checks`.

Switch profiles, spill-cache, or repository settings anytime *(legacy `--profile ollama-64k|ollama-96k|standard` remains accepted as an alias for `--context-profile`)*:

```bash
node scripts/install.mjs config --context-profile ollama-96k
node scripts/install.mjs config --profile readonly
node scripts/install.mjs config --spill off        # toggle overflow spill cache
node scripts/install.mjs config --reset            # reset saved preferences
```

---

## The 5 Tools

1. **`batch_search`** — Run up to **20 mixed queries** (`text`, `regex`, `symbol`, `related`, `glob`, `fuzzy`, read-only `git`) concurrently in one call (`.gitignore`/`.ignore`/`.rgignore`-aware discovery, `enclosing: true`, `contextLines <= 20`, lockfile/minified exclusion, `ENOENT` did-you-mean hints, and automatic spill-on-overflow when results exceed inline `maxBytes`).
2. **`quick_outline`** — Map `[startLine, endLine]` symbols or `mode: "skeleton"` signatures across up to **40 files** (bounded 256-entry LRU cache invalidated on writes; TS/JS, Vue/Svelte/Astro/HTML, CSS/SCSS, Python, GDScript, Go, Rust, Java/Kotlin/C#/Swift/C/C++/Objective-C, Lua, Bash, Makefile, Dockerfile, Terraform/HCL, SQL, Protobuf, GraphQL, Markdown, JSON/YAML) before targeted `read_files(start_line, end_line)`.
3. **`read_slices`** — Combine symbol outlines with `symbols` shorthands (`"src/app.ts::fn"`), `ENOENT` suggestions, and targeted line ranges (`lineRanges: ["src/app.ts:1-60"]`).
4. **`apply_edits`** — Atomic multi-hunk & multi-file edits (up to **50 files**), safe `<=50`-line unique drift auto-recovery, compact `+-2`-line `diff: true` output, optional `bestEffort: true` per-file commits, `ENOENT` did-you-mean hints, cache invalidation on commit, and inline `verify` with error-context hydration & spill-on-overflow.
5. **`run_checks`** — Run up to **12 build/lint/test commands** concurrently (`CI=1` default, optional `failFast: true`) with `compact` (default, head-tail folded failures) or failure-first `full` output, watch-mode & exit-0 signal hints, and automatic spill-on-overflow (`Full output saved:` footer under `~/.cline/cache/cline-fast/spills/`, disable via `config --spill off` or `CLINE_FAST_SPILL=0`).

For scripts and subagents, invoke any tool directly via `--cli` (supporting inline `--json`, `--json-b64`, `--file`/`--from-file <path>`, `--stdin`, inline `edit --path/--old/--new`, `--skeleton`, `--symbol`, `--fail-fast`, `--diff` on `edit`, and `--bin-shim` to expose `cline-fast` & `cline-fast-mcp` on `PATH` — `.cmd` + `.ps1` on Windows when allowed by `ExecutionPolicy` or `CLINE_FAST_BIN_SHIM_PS1=1`):

```bash
node /path/to/cline-fast/dist/mcp-server.mjs --cli --help
# Or install PATH shims (~/.local/bin or ~/bin) and run directly:
node scripts/install.mjs install --bin-shim
cline-fast doctor
cline-fast-mcp --cli search --text foo
```

---

## Opt-In Local Code Mode (`run_script`)

Inspired by [Cloudflare's Code Mode](https://blog.cloudflare.com/code-mode), you can opt into a 6th tool, **`run_script`**, which exposes a compact typed TypeScript declaration (`fast.*`) in the routing rules and runs an async JS snippet in an isolated Node 22 child process with sanitized env and disabled network (`fetch`/`WebSocket`):

- **Hybrid mode (recommended, 6 tools):** keeps direct single-phase tools (`batch_search`, `quick_outline`, `read_slices`, `apply_edits`, `run_checks`) plus `run_script` for multi-step cross-tool chains (`fast.grep` -> filter -> `fast.readLines`/`fast.readSpill` -> `fast.edit`/`fast.check`) while keeping intermediate matches out of context:
  ```bash
  node scripts/install.mjs config --code-mode
  ```
- **Code-Mode-only A/B mode:** expose only `run_script` + `.d.ts` rules:
  ```bash
  node scripts/install.mjs config --code-mode --tools run_script
  ```
- **Disable anytime (`5` core tools):**
  ```bash
  node scripts/install.mjs config --no-code-mode --tools all
  ```

---

## Offline Cline Session Benchmark

Measure your real Cline Desktop / CLI sessions locally under `~/.cline/data/sessions/` (nothing leaves your machine):

```bash
# Baseline & aggregate metrics across recent local sessions (supports --days, --since 7d/yesterday/ISO)
node dist/benchmark.mjs analyze --local --days 7

# Compare sessions with vs. without cline-fast
node dist/benchmark.mjs analyze --local --split-usage

# Compare 5-tool cline-fast sessions vs. sessions using run_script (Code Mode)
node dist/benchmark.mjs analyze --local --split-code-mode

# Compare two specific sessions
node dist/benchmark.mjs compare --before ~/.cline/data/sessions/session_A --after ~/.cline/data/sessions/session_B
```

Tracks `turns / 10 actions`, `singleToolRatio`, batching factor, **Ollama KV-cache hit rate** (`cacheReadTokens / inputTokens`), context saturation (`>=48K` turns), compaction counts & drops (`>10K`), output-token cutoffs, duplicate `read_files` tracking, and per-tool byte footprint.

---

## Diagnostics, Updates & Uninstall

```bash
node scripts/install.mjs doctor
node scripts/install.mjs install --bin-shim        # optional: expose `cline-fast` & `cline-fast-mcp` on PATH
node scripts/install.mjs config --node-path auto   # pin Node.js >=22 in MCP config for GUI hosts (`CLINE_FAST_NODE_PATH`)
node scripts/install.mjs update --check            # fail-closed SHA256SUMS.txt check when published (`CLINE_FAST_REQUIRE_CHECKSUMS=1` to require always)
node scripts/install.mjs uninstall
```

---

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Attribution, Security & License

- MIT License — see [LICENSE](LICENSE).
- Security model & supply-chain audit — see [SECURITY.md](SECURITY.md).
- Contributing & release flow — see [CONTRIBUTING.md](CONTRIBUTING.md).

Ported from [INK-Q/agy-fast](https://github.com/INK-Q/agy-fast) (MIT) and adapted for Cline Desktop, ClineCore plugins, and local Ollama workflows.
