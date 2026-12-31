# Security Policy

## Supported Versions

Security fixes are applied to the latest release and the `main` branch:

| Version | Supported |
| :--- | :---: |
| `main` / latest `0.4.x` | :white_check_mark: |
| `< 0.4.0` | :x: |

## Security Model

`cline-fast` is designed to be auditable, reproducible, and minimally privileged:

- **Zero runtime dependencies** — pre-built single-file ESM bundles in `dist/` (`package.json` has zero `dependencies`, eliminating transitive `node_modules` supply-chain risk).
- **100% local execution** — runs either in-process as a ClineCore plugin (`dist/cline-plugin.js`) or over local Stdio MCP (`node dist/mcp-server.mjs`), and never sends source code, transcripts, or prompts to any third-party endpoint.
- **Workspace write boundary & `.git` guard** — `apply_edits` defaults to refusing file writes and `verify.cwd` targets outside workspace `cwd` (including `../`, out-of-workspace paths, symlink escapes, and `.git` internal metadata; opt out explicitly via `CLINE_FAST_ALLOW_OUTSIDE_CWD=1`), and `rules/cline-fast.md` prohibits write tools in read-only Plan Mode.
- **Read-only Git allowlist & least-privilege mode** — `batch_search` strictly restricts `git` queries to read-only subcommands and blocks flag injection (`-c`, `--git-dir`, `--ext-diff`, etc.). Users who want a strictly read-only setup can run with `--profile readonly`.
- **Isolated Local Code Mode (`run_script`)** — optional and disabled by default; executes async JS snippets in an isolated Node 22 child process with scrubbed environment variables (API keys/tokens removed) and disabled network globals (`fetch`/`WebSocket`).
- **Notify-by-default updater with anti-tag-hijacking, unmanaged-dir/symlink refusal & SHA-256 verification** — background update checks default to **`notify`-only** (never silently overwriting local files unless you run `update` or opt in via `config --auto-update auto`; disable network checks completely via `config --auto-update off` or `CLINE_FAST_AUTO_UPDATE=off`; subagent contexts skip background updates automatically). Checks contact only GitHub over HTTPS, refuse unmanaged directories and symlink roots/targets (even on `--check`), clone with `-c core.symlinks=false`, pin observed release tag → commit SHAs (`knownTagCommits`) to refuse force re-tagged / hijacked tags, verify cloned `HEAD` matches the peeled commit SHA, enforce fail-closed `SHA256SUMS.txt` verification whenever a release publishes checksums (use `CLINE_FAST_REQUIRE_CHECKSUMS=1` to require them unconditionally), and run a live smoke test before swapping files.
- **Private spill-on-overflow cache** — oversized tool outputs written under `~/.cline/cache/cline-fast/spills/` use `0o700`/`0o600` permissions with symlink/ownership checks (`config --spill off` or `CLINE_FAST_SPILL=0` disables spilling).
- **Immutable release pipeline & build provenance** — GitHub Actions workflows pin third-party actions to full 40-char commit SHAs, verify `dist/` bundle reproducibility, and publish `SHA256SUMS.txt` plus SLSA build provenance attestations (`actions/attest-build-provenance`).

## 2-Minute Independent Supply-Chain Audit

Any developer can verify `cline-fast` locally without trusting pre-built bundles:

1. **Confirm zero runtime dependencies**: Inspect `package.json` — only build-time `devDependencies` (`esbuild`, `typescript`, `@types/node`), zero `dependencies`.
2. **Verify reproducible bundles (`dist/` == `src/`)**:
   ```bash
   git clone --branch v0.4.1 --depth 1 https://github.com/bianchettim/cline-fast.git
   cd cline-fast && npm ci && npm run build && git diff --exit-code -- dist/
   ```
   Exit code `0` confirms every byte of `dist/` matches the TypeScript source.
3. **Audit outbound network sinks**:
   Search `src/` for `https?://` or `fetch(` — confirm the only outbound GitHub Release check lives in `src/utils/updater-core.ts`.
4. **Verify Release checksums & SLSA provenance attestation** *(releases `>= v0.3.5`)*:
   ```bash
   # Linux
   grep -v '^#' SHA256SUMS.txt | sha256sum -c -
   # macOS
   grep -v '^#' SHA256SUMS.txt | shasum -a 256 -c -
   gh attestation verify dist/cline-plugin.js --repo bianchettim/cline-fast
   gh attestation verify dist/mcp-server.mjs --repo bianchettim/cline-fast
   ```
5. **Lock down runtime surface (optional)**:
   - **Air-gapped / 0 network**: `node ~/.cline/plugins/cline-fast/scripts/install.mjs config --auto-update off`
   - **Strict checksum enforcement on updates**: `CLINE_FAST_REQUIRE_CHECKSUMS=1`
   - **Read-only preset**: `--profile readonly` (or `--tools batch_search,quick_outline,read_slices`)

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for suspected security vulnerabilities.

Instead, report vulnerabilities privately via **GitHub Security Advisories**:

- https://github.com/bianchettim/cline-fast/security/advisories/new

Include reproduction steps, affected file paths or commit SHA, and potential impact.
