#!/usr/bin/env sh
set -eu

# cline-fast one-command installer for macOS / Linux
# Local usage:
#   ./install.sh
#   ./install.sh --mode mcp --context-profile ollama-64k
#   ./install.sh --project /path/to/repo
#   ./install.sh doctor
#   ./install.sh uninstall
# Remote usage:
#   curl -fsSL https://raw.githubusercontent.com/bianchettim/cline-fast/main/install.sh | sh

PLUGIN_NAME="cline-fast"
DEFAULT_REPO="https://github.com/bianchettim/cline-fast.git"
if [ -n "${HOME:-}" ]; then
  DEFAULT_TARGET="${HOME}/.cline/plugins/${PLUGIN_NAME}"
else
  DEFAULT_TARGET=""
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22 is required. Install Node.js first: https://nodejs.org/" >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "${NODE_MAJOR}" -lt 22 ]; then
  echo "Error: Node.js >= 22 is required (found $(node -v))." >&2
  exit 1
fi

HAS_SUBCMD=0
case "${1:-}" in
  install|mcp|update|config|mcp-config|uninstall|status|doctor|-h|--help)
    HAS_SUBCMD=1
    ;;
esac

# In `curl ... | sh`, $0 is the shell name rather than the installer path.
# Never infer a local plugin from the current workspace in that case.
# Explicit paths and `sh install.sh` remain supported on macOS / Linux.
SCRIPT_DIR=""
case "$0" in
  */*|*.sh)
    if [ -f "$0" ]; then
      case "$0" in
        */*) script_parent=${0%/*} ;;
        *)   script_parent=. ;;
      esac
      SCRIPT_DIR="$(CDPATH= cd -P "${script_parent:-/}" 2>/dev/null && pwd -P)" || SCRIPT_DIR=""
    fi
    ;;
esac

# Verify plugin identity before running a local scripts/install.mjs. A different
# plugin in the current workspace must never be mistaken for cline-fast.
if [ -n "$SCRIPT_DIR" ] &&
   [ -f "${SCRIPT_DIR}/package.json" ] &&
   [ -f "${SCRIPT_DIR}/scripts/install.mjs" ] &&
   node -e 'const fs = require("node:fs"); try { if (JSON.parse(fs.readFileSync(process.argv[1], "utf8")).name !== "cline-fast") process.exit(1); } catch { process.exit(1); }' "${SCRIPT_DIR}/package.json"; then
  if [ "${HAS_SUBCMD}" -eq 1 ]; then
    exec node "${SCRIPT_DIR}/scripts/install.mjs" "$@"
  else
    exec node "${SCRIPT_DIR}/scripts/install.mjs" install "$@"
  fi
fi

# Allow running doctor/status/uninstall directly against an existing install
if [ "${HAS_SUBCMD}" -eq 1 ] && [ "${1:-}" != "install" ] && [ -n "${DEFAULT_TARGET}" ] && [ -f "${DEFAULT_TARGET}/scripts/install.mjs" ]; then
  exec node "${DEFAULT_TARGET}/scripts/install.mjs" "$@"
fi

# Remote clone mode when executed via pipe (e.g. curl -fsSL ... | sh)
REPO_URL="${CLINE_FAST_REPO:-${DEFAULT_REPO}}"
case "${REPO_URL}" in
  -*)
    echo "Error: Invalid CLINE_FAST_REPO value: repository URL must not start with '-'." >&2
    exit 1
    ;;
esac

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required for remote installation." >&2
  exit 1
fi

TMP_CLONE="$(mktemp -d "${TMPDIR:-/tmp}/cline-fast-install.XXXXXX")"
cleanup() {
  rm -rf "${TMP_CLONE}"
}
trap cleanup EXIT INT TERM

echo "Cloning cline-fast from ${REPO_URL}..."
git clone --depth 1 -- "${REPO_URL}" "${TMP_CLONE}"

if [ "${HAS_SUBCMD}" -eq 1 ]; then
  node "${TMP_CLONE}/scripts/install.mjs" "$@"
else
  node "${TMP_CLONE}/scripts/install.mjs" install "$@"
fi
