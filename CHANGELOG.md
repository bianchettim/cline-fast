# Changelog

## v0.4.1

Includes fixed-30s `run_commands` timeout routing (`>25s` commands routed to `run_checks`) plus `agy-fast` v0.4.1 security, stability, diagnostic, and outliner upgrades:

- **Long-Running Command Routing (`cline-compat.ts`, `rules-template.ts`, `rules/cline-fast.md`)**:
  - Routed single commands expected to run `>25s` to `run_checks` and explicitly documented that Cline Desktop's built-in `run_commands` has a fixed `30s` timeout and ignores `timeoutSec`.
- **Security, Case-Insensitive FS, Snapshot Determinism & Diagnostics**:
  - Hardened `updater-core.ts` to refuse unmanaged copied plugin directories (missing `package.json` or non-`cline-fast` manifest, even on `--check` and foreign higher-version manifests), refuse symlink roots/targets under `syncRuntimeFilesAtomically`, and pass `-c core.symlinks=false` on updater `git clone`.
  - Added matching `assertNoSymlinkUnderRoot` guards to `scripts/install.mjs` `copyRuntimeFilesAtomically`, plus `-PathType Leaf` and non-zero missing-`node` exit hardening in Windows `.ps1` bin shims (`renderWindowsPs1Shim`).
  - Stripped `CLINE_FAST_TOOLS` / profile env vars case-insensitively on Windows in `verifyMcpServerLive` (matching `updater-core.ts`) and surfaced invalid `CLINE_FAST_TOOLS` warnings in `doctor` and `config` (text + `--json`).
  - Deduplicated `apply_edits` target keys case-insensitively on `win32`/`darwin` so case-only duplicate `create` paths are rejected cleanly; updated `path-suggest.ts` to fail closed on non-`ENOENT` ancestor errors and normalize/dedupe candidates on case-insensitive filesystems.
  - Replaced all 6 `.localeCompare()` sorts in `src/utils/snapshot.ts` with UTF-16 code-unit comparison (`compareCodeUnits`) so locale settings never perturb the static KV-cache snapshot prefix.
- **Outliners, Shorthand & `batch_search` Language Support**:
  - Added `src/tools/outliners/objc-lua-make.ts` for **Objective-C** (`.m`/`.mm` and ObjC `.h` header auto-detection, lightweight generic categories, `@implementation`/`@protocol` container slicing, `#-[::]` shorthand splitting in `symbol-shorthand.ts`), **Lua** (`.lua`), and **Makefiles** (`Makefile`, `GNUmakefile`, `Makefile.*`, `*.mk`, `*.mak`, double-colon rules, `::=`/`:::=`, `define` blocks, ignoring `include`/`vpath`).
  - Upgraded `src/tools/outliners/c-like.ts` with multi-line return-type headers (`static void\nfoo(...)`), C++ template specializations, C++20 `requires` clauses, multi-arg template return types, and `struct`/`union` variable declaration guards (`isCppTypeDefinitionLine`).
  - Added `batch_search` `fileType` filters for `objc`, `objcpp`, `lua`, `make`, and `makefile`.

## v0.4.0

Ported `agy-fast` v0.4.0 search, caching, snapshot, installer, security, and benchmark upgrades tailored for Cline Desktop, Cline CLI, ClineCore native plugins, and local Ollama workflows:

- **Gitignore-Aware File Discovery & Workspace Caching (`gitignore.ts`, `workspace-cache.ts`, `path-suggest.ts`)**:
  - Added a linear wildmatch `.gitignore` / `.ignore` / `.rgignore` / `.git/info/exclude` engine (including linked-worktree `gitdir`/`commondir` support) used across `batch_search`, `code-mode` `fast.listFiles`, and workspace snapshots.
  - Added a bounded 256-entry outline LRU + 5s workspace file-index cache with automatic write-side invalidation on `apply_edits` commits (`invalidateCachesAfterWrite`).
  - Added bounded Damerau-Levenshtein + fuzzy `ENOENT` `"Did you mean: ...?"` suggestions across `apply_edits`, `read_slices`, `batch_search`, and `smart-search` `related` lookups.
- **Strict-Schema & Tool Ergonomics (`apply_edits`, `batch_search`, `read_slices`, `run_checks`, `cli-runner`)**:
  - Accepted nullable/empty optional parameters emitted by strict tool-calling schemas across `apply_edits`, `batch_search`, `read_slices`, `quick_outline`, `run_checks`, and `run_script`, plus `batch_search` query-level `cwd` alias and structured `QuerySchemaError` reporting (`isError: true`).
  - Improved `apply_edits` partial-commit summaries (`appliedPaths` compact fallback when truncated), `quick_outline`/`read_slices` `allSectionsFailed` pre-truncation exit-code handling and apostrophe symbol messages in `--cli`, and C/C++ preprocessor `#define` scoping in `smart-search`.
  - Added failure-first `run_checks` overflow formatting in `full` mode (collapsing passing checks when failures also exist and reserving 60% budget for failures), plus Windows direct single-quoted inline script execution and `cmd.exe` single-quote diagnostics.
- **Workspace Snapshot & Plugin Hardening (`snapshot.ts`, `cline-plugin.ts`, `mcp-server-core.ts`)**:
  - Added `.gitignore` filtering to snapshot tree/manifest scans, JSONC `tsconfig.json` `paths` + `package.json`/`pnpm-workspace.yaml` `workspaces` discovery (`Workspaces:` / `Paths:`), negative workspace glob exclusions, and `realpath` symlink loop/escape guards.
  - Isolated subagent `PluginContext` sessions from launching duplicate background updater checks (`isSubagentPluginContext`) and reset MCP `defaultCwd` when `roots/list` returns empty roots.
- **Installer Node Pinning, PowerShell Shims & Fail-Closed Updater (`scripts/install.mjs`, `install.sh`, `install.ps1`, `updater`)**:
  - Added `--node-path auto|node|<path>` (and `CLINE_FAST_NODE_PATH`, requiring Node.js `>= 22`) to pin absolute Node executables in MCP settings for GUI environments without shell `PATH`.
  - Added Windows PowerShell `.ps1` companion bin shims alongside `.cmd` when `ExecutionPolicy` permits (or via `CLINE_FAST_BIN_SHIM_PS1`), plus leading-flag subcommand parity and `CLINE_FAST_REPO` validation in `install.sh` / `install.ps1`.
  - Enforced fail-closed `SHA256SUMS.txt` verification whenever a GitHub release publishes checksums, hardened updater config/CLI parsing (`--help`, `--flag=value`, BOM stripping, strict type guards), and upgraded `benchmark.mjs` with a quote/fd-redirection-aware read-only shell classifier (`isReadonlyShellCommand`) and `compare` filter forwarding.

## v0.3.5

Ported `agy-fast` v0.3.5 core search, outline, check-runner, encoding, and CLI ergonomics features, aligned release version to `0.3.5`, and separated `--profile` (tool presets) from `--context-profile` (budget presets):

- **Smart Code Search (`batch_search`)**:
  - Added `type: "symbol"` (definition-first symbol lookup across codebases), `type: "related"` (imports, tests, and co-change discovery), and `enclosing: true` (expands enclosing function/class context on content matches).
  - Increased `contextLines` cap from `10` to `20`.
  - Excluded lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, etc.), `*.min.*`, and `*.map` by default unless explicitly targeted via `path` or `glob`, added in-memory directory walk caching (`dirCache`) and extended read-only `git` (`ls-tree`, `grep`, `rev-list`, `cat-file`).
- **Modular Outliner, Skeleton Mode & Symbol Slicing (`quick_outline`, `read_slices`)**:
  - Ported the 13-module outliner architecture (`src/tools/outliners/*`) with expanded language/config support including Kotlin, C++, C#, Ruby, PHP, Bash, SQL, Dockerfile, Terraform/HCL, GraphQL, Protobuf, Prisma, TOML, and GDScript.
  - Added `mode: "skeleton"` to `quick_outline` (signatures-only skeleton preview) and `symbols` shorthand (`"path::symbol"`, `"path::Class.method"`) to `read_slices`.
- **Execution Control & Diagnostics (`run_checks`, `apply_edits`, `fs-utils`)**:
  - Added `failFast` to `run_checks`, defaulted non-interactive check env to `CI=1` (overridable via empty `CI=`), added watch-mode hints, exit-0 signal hints (e.g. skipped/warning counters), and automatic error-context hydration on failures (`hydrateErrorContext` for `run_checks` and `apply_edits` inline `verify`).
  - Added read-only `gb18030` decoding fallback, `NonUtf8FileError` messaging on edits, `EACCES`/`EPERM` permission-denied diagnostics, and clean active child-process teardown on MCP stdio shutdown (`terminateActiveChildren`).
- **CLI & Profile Ergonomics (`--context-profile`, `--profile`, `--cli`, `install.mjs`, `benchmark.mjs`)**:
  - Aligned `--profile <full|readonly|minimal>` to select tool presets (rejecting `--profile` + `--tools`) and renamed context/budget presets to `--context-profile <ollama-64k|ollama-96k|standard>` while preserving seamless backward compatibility for legacy `--profile ollama-64k|ollama-96k|standard`.
  - Added `--json-b64`, inline `edit --path <file> --old <target> --new <replacement>` (`--replace-all`, `--start-line`, `--end-line`), `outline --skeleton`/`--mode`, `slice --symbol`, `search --symbol`/`--related`/`--enclosing`, `check --fail-fast`, and improved exit codes in `--cli`.
  - Added persistent spill toggle (`config --spill on|off`), `--repo <url|default>`, `config --reset`, `doctor` `spillCache` reporting, `#178` untagged-ref checksum enforcement (`updater`), and relative `--since`/`--until` windows (`7d`, `24h`, `today`, `yesterday`) + `--days <N>` + `EACCES` hints in `benchmark.mjs`.

## v0.3.0

Includes **Local Code Mode (`run_script`)** plus ported core upgrades from `agy-fast` v0.3.4 adapted for Cline Desktop, Cline CLI, and local Ollama workflows:

- **Opt-In Local Code Mode (`run_script`) & Routing Precedence**: added `src/tools/code-mode.ts` exposing a compact `fast.*` TypeScript API in rules and running async JS snippets in an isolated Node 22 child process (`--code-mode` hybrid 6-tool or `--tools run_script` code-mode-only A/B setup, `benchmark.mjs --split-code-mode`), plus clearer tool-precedence routing rules.
- **Edit Reliability, Whitespace Diagnostics & Workspace Boundary (`apply_edits`)**:
  - Added tab-vs-space, indentation width, trailing whitespace, and literal `→` tab-marker diagnostics with bounded scan windows for huge files (`detectWhitespaceMismatchHint`).
  - Rejected self-overlapping targets unless `replaceAll: true`.
  - Defaulted writes and `verify.cwd` to the workspace `cwd` boundary (opt out via `CLINE_FAST_ALLOW_OUTSIDE_CWD=1`).
  - Added in-process serialized commits, pre-write staleness/symlink swap detection, and explicit rollback-failure reporting.
  - Surfaced inline verify failures immediately on line 1 (`[VERIFY FAIL/TIMEOUT/ERROR — fix before proceeding]`).
- **Python Decorator Outlines & Read-Only UTF-16 Decoding (`quick_outline`, `read_slices`)**: added decorator metadata extraction (`@dataclass`, `@pytest.fixture`, Flask/FastAPI route decorators, PEP 614/701 f-string handling) and read-only UTF-16 LE/BE decoding with lone-surrogate replacement (`readTextFile(..., { decodeUtf16: true })`).
- **Cleaner Test Output Folding (`run_checks`, `output-filter`)**: folded noisy pytest dot/verbose pass progress and `node --test` summary blocks, preserved `Error`/`Exception`/`ExceptionGroup` root-cause headers, fixed the ReDoS-prone `.py::` test path regex, and introduced adaptive 1-line passing summaries (`shrinkPassBlocks`).
- **Supply-Chain & Update Security (`updater`)**: defaulted background `autoUpdate` to `"notify"`, peeled annotated tags (`^{}`), pinned observed release tags in `knownTagCommits` to detect tag hijacking, verified cloned `HEAD` fail-closed, forced LF checkouts (`core.autocrlf=false core.eol=lf`), added optional `SHA256SUMS.txt` verification (`CLINE_FAST_REQUIRE_CHECKSUMS=1`), and surfaced `compareUrl` in update output.
- **Installer CLI Shims & Hardening (`install.mjs`, `install.sh`, `install.ps1`)**: added `--bin-shim` and `--bin-shim-dir <dir>` to expose `cline-fast` and `cline-fast-mcp` on `PATH` (status checked in `doctor`, refreshed in `update`, cleanly removed on `uninstall`), added MCP-vs-CLI flag hints in `--cli`, and hardened Windows PowerShell `irm | iex` isolation.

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
