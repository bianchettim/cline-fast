# Contributing to `cline-fast`

Thanks for contributing! `cline-fast` keeps `main` releasable and reproducible so one-command installers (`install.sh` / `install.ps1`) and direct `git clone` installs work cleanly without an extra build step.

## Submitting a Pull Request

1. Fork the repository and create a topic branch off `main`:
   ```bash
   git checkout main
   git pull origin main
   git checkout -b feat/your-topic
   ```
2. Make your edits and rebuild the `dist/` runtime bundles whenever you modify `src/`:
   ```bash
   npm run typecheck
   npm run build
   npm test
   ```
   > **Note:** **Node.js >= 22** is required. Keep `package.json` free of runtime `dependencies` — `cline-fast` ships zero-dependency bundles in `dist/`.
3. Open a Pull Request targeting **`main`**. CI automatically checks Linux/macOS (Node 22, 24) and Windows (Node 22), `dist/` bundle sync, installer script syntax (`install.sh` / `install.ps1` / `scripts/install.mjs`), and the full test suite.

## Release Flow (Maintainers)

1. Bump `version` in `package.json`, `package-lock.json` (root and `packages[""]`), and `SERVER_VERSION` in `src/mcp-server-core.ts`.
2. Prepend the `## vX.Y.Z` section to `CHANGELOG.md`.
3. Run `npm run typecheck && npm run build && npm test`, verify `git status --short` is clean of temp files, and commit on `main`.
4. Tag and push on `main`:
   ```bash
   git tag -a vX.Y.Z -m "Release vX.Y.Z"
   git push origin main --tags
   ```
   Pushing `vX.Y.Z` triggers `.github/workflows/release.yml`, which verifies `main` ancestry and version parity, rebuilds & checks `dist/` sync, runs the full test suite, generates `SHA256SUMS.txt` + SLSA build provenance attestations (`actions/attest-build-provenance`), extracts release notes from `CHANGELOG.md`, and creates the GitHub Release.
