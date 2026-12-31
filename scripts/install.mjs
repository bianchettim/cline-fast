#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fsSync, { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = path.resolve(__dirname, "..");

const PLUGIN_NAME = "cline-fast";
const BIN_SHIM_MARKER = "cline-fast-bin-shim";
const MAX_BIN_SHIM_WRAPPER_BYTES = 8 * 1024;
const BIN_SHIM_SPECS = [
  { name: "cline-fast", relTarget: path.join("scripts", "install.mjs") },
  { name: "cline-fast-mcp", relTarget: path.join("dist", "mcp-server.mjs") },
];
const CONTEXT_PROFILES = ["ollama-64k", "ollama-96k", "standard"];
const TOOL_PROFILES = {
  full: ["batch_search", "apply_edits", "read_slices", "quick_outline", "run_checks"],
  readonly: ["batch_search", "quick_outline", "read_slices"],
  minimal: ["batch_search", "apply_edits", "run_checks"],
};
const ALL_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
  "run_script",
];
const SPILL_FILENAME_RE = /^spill-\d+-[a-z0-9_-]+-[0-9a-f]+\.txt$/;
const SPILL_TTL_MS = 24 * 60 * 60 * 1000;
const SPILL_SCAN_MAX_ENTRIES = 200;
const SPILL_CONFIG_MAX_BYTES = 64 * 1024;
const SPILL_DISABLED_VALUES = new Set(["0", "off", "false", "no"]);
const SPILL_ENABLED_VALUES = new Set(["1", "on", "true", "yes"]);
const STAGING_DIR_RE = /^staging-\d+-\d+$/;
const DEFAULT_REPO_URL = "https://github.com/bianchettim/cline-fast.git";
const CONTROL_CHAR_RE = /[\0\r\n]/;
const REPO_RESET_TOKENS = new Set(["default", "none", "clear", "reset"]);
const PROFILE_CONFIG_PREFERENCE_KEYS = [
  "profile",
  "contextProfile",
  "toolProfile",
  "maxBytes",
  "schemaCompat",
  "codeMode",
  "tools",
];
const UPDATER_CONFIG_PREFERENCE_KEYS = [
  "autoUpdate",
  "channel",
  "repoUrl",
  "spill",
  "nodePath",
];
const MIN_SUPPORTED_NODE_MAJOR = 22;
const EPHEMERAL_NODE_PATH_RE = /(?:^|[\\/])fnm_multishells?(?:[_\\/]|$)/i;
const HOMEBREW_CELLAR_NODE_RE = /^(.*)\/Cellar\/(node(?:@[^/]+)?)\/[^/]+\/bin\/node$/;

const RUNTIME_FILES = [
  "package.json",
  "dist/cline-plugin.js",
  "dist/mcp-server.mjs",
  "dist/benchmark.mjs",
  "dist/updater.mjs",
  "rules/cline-fast.md",
  "scripts/install.mjs",
  "LICENSE",
];

const OPTIONAL_FILES = [
  "install.sh",
  "install.ps1",
  "README.md",
  "CHANGELOG.md",
];

function getHomeDir(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const up = getEnvValueCaseAware(env, "USERPROFILE", platform)?.trim();
    if (up) return up;
    const homeDrive = getEnvValueCaseAware(env, "HOMEDRIVE", platform);
    const homePath = getEnvValueCaseAware(env, "HOMEPATH", platform);
    const driveHome = homeDrive && homePath ? `${homeDrive}${homePath}`.trim() : "";
    if (driveHome) return driveHome;
    return getEnvValueCaseAware(env, "HOME", platform)?.trim() || os.homedir();
  }
  return (
    getEnvValueCaseAware(env, "HOME", platform)?.trim() ||
    getEnvValueCaseAware(env, "USERPROFILE", platform)?.trim() ||
    os.homedir()
  );
}

function getClineDir(env = process.env) {
  return path.join(getHomeDir(env), ".cline");
}

function getClineDataDir(env = process.env) {
  const custom = env.CLINE_DATA_DIR?.trim();
  if (custom) return path.resolve(custom);
  return path.join(getClineDir(env), "data");
}

function getGlobalPluginDir(projectDir, env = process.env) {
  if (projectDir) {
    return path.join(path.resolve(projectDir), ".cline", "plugins", PLUGIN_NAME);
  }
  return path.join(getClineDir(env), "plugins", PLUGIN_NAME);
}

function getGlobalSettingsDir(env = process.env) {
  return path.join(getClineDataDir(env), "settings");
}

function getClineFastConfigPath(env = process.env) {
  return path.join(getGlobalSettingsDir(env), "cline-fast.json");
}

function getMcpSettingsPath(env = process.env) {
  const custom = env.CLINE_MCP_SETTINGS_PATH?.trim();
  if (custom) return path.resolve(custom);
  return path.join(getGlobalSettingsDir(env), "cline_mcp_settings.json");
}

function getGlobalRulesPath(env = process.env) {
  return path.join(getClineDir(env), "rules", "cline-fast.md");
}

function getUpdaterCacheDir(env = process.env) {
  const custom = env.CLINE_FAST_CACHE_DIR?.trim();
  if (custom) return path.resolve(custom);
  return path.join(getClineDir(env), "cache", PLUGIN_NAME);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fsSync.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

let tmpSeq = 0;
function writeJsonAtomicallySync(filePath, data) {
  fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${++tmpSeq}`;
  fsSync.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  try {
    fsSync.renameSync(tmp, filePath);
  } catch {
    try {
      fsSync.copyFileSync(tmp, filePath);
    } finally {
      try {
        fsSync.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }
}

function findClineCliBinary(env = process.env) {
  if (env.CLINE_FAST_SKIP_CLI === "1") return null;
  for (const bin of ["cline-cli", "cline"]) {
    const res = spawnSync(bin, ["--version"], {
      env,
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true,
    });
    if (!res.error && res.status === 0) {
      return bin;
    }
  }
  return null;
}

function hasCommand(bin, env = process.env) {
  const res = spawnSync(bin, ["--version"], {
    env,
    encoding: "utf8",
    timeout: 3000,
    windowsHide: true,
  });
  return !res.error && res.status === 0;
}

function toComparePath(p) {
  const normalized = path.resolve(p);
  return process.platform === "win32" || process.platform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
}

function toCompareSegment(seg) {
  return process.platform === "win32" || process.platform === "darwin"
    ? seg.toLowerCase()
    : seg;
}

function isLockedTargetError(err) {
  const code = err?.code;
  return code === "EACCES" || code === "EBUSY" || code === "EPERM" || code === "ETXTBSY";
}

async function lstatSafe(p, fsOps = fs) {
  try {
    return await fsOps.lstat(p);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

async function statSafe(p) {
  try {
    return await fs.stat(p);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

function isDirSafe(p) {
  return statSafe(p).then((st) => Boolean(st?.isDirectory()));
}

function isValidRepoUrlFormat(trimmed) {
  if (!trimmed || trimmed.startsWith("-") || CONTROL_CHAR_RE.test(trimmed)) {
    return false;
  }
  if (/^(?:https?|ssh|git):\/\/\S+$/i.test(trimmed)) return true;
  if (/^file:\/\/.+$/i.test(trimmed)) return true;
  if (/^[^@\s/:]+@[^:\s/]+:\S+$/.test(trimmed)) return true;
  if (/^(?:\/|\.\.?[\\/]|~[\\/]|[A-Za-z]:[\\/]|\\\\)/.test(trimmed)) return true;
  return false;
}

function getEnvValueCaseAware(env, key, platform = process.platform) {
  if (env[key] !== undefined) return env[key];
  if (platform !== "win32") return undefined;
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

function toComparePathForPlatform(p, platform = process.platform) {
  const normalized = path.resolve(p);
  return platform === "win32" || platform === "darwin" ? normalized.toLowerCase() : normalized;
}

function safeRealpathSync(targetPath) {
  try {
    return typeof fsSync.realpathSync.native === "function"
      ? fsSync.realpathSync.native(targetPath)
      : fsSync.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function parseNodePathPreference(raw, env = process.env, platform = process.platform) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || CONTROL_CHAR_RE.test(trimmed)) {
    return "";
  }
  const lower = trimmed.toLowerCase();
  if (lower === "auto") return "auto";
  if (lower === "node" || lower === "bare") return "node";
  const expanded = expandHomePrefix(trimmed, env, platform);
  if (!expanded || CONTROL_CHAR_RE.test(expanded) || !path.isAbsolute(expanded)) {
    return "";
  }
  return path.normalize(expanded);
}

function isExecutableFileSync(filePath, platform = process.platform) {
  try {
    const st = fsSync.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      fsSync.accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function isEphemeralNodePath(candidatePath, env = process.env, platform = process.platform) {
  const normalized = path.resolve(candidatePath);
  if (EPHEMERAL_NODE_PATH_RE.test(normalized)) {
    return true;
  }
  const cmp = toComparePathForPlatform(normalized, platform);
  const tmpRoots = new Set();
  const envTmp =
    getEnvValueCaseAware(env, "TMPDIR", platform) ||
    getEnvValueCaseAware(env, "TEMP", platform);
  if (envTmp) {
    tmpRoots.add(toComparePathForPlatform(envTmp, platform));
    const realEnvTmp = safeRealpathSync(envTmp);
    if (realEnvTmp) tmpRoots.add(toComparePathForPlatform(realEnvTmp, platform));
  } else {
    const osTmp = os.tmpdir();
    if (osTmp) {
      tmpRoots.add(toComparePathForPlatform(osTmp, platform));
      const realTmp = safeRealpathSync(osTmp);
      if (realTmp) tmpRoots.add(toComparePathForPlatform(realTmp, platform));
    }
  }
  for (const root of tmpRoots) {
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (cmp.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function isElectronNodeProcess(env = process.env, platform = process.platform) {
  const raw = getEnvValueCaseAware(env, "ELECTRON_RUN_AS_NODE", platform)?.trim().toLowerCase();
  return Boolean(raw && raw !== "0" && raw !== "false");
}

function probeNodeMajorSync(binPath) {
  try {
    const args = ["-p", "process.versions.node"];
    const baseOpts = {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    };
    const res =
      process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binPath)
        ? spawnSync(
            "cmd.exe",
            [
              "/d",
              "/s",
              "/c",
              `"${[binPath, ...args].map((s) => `"${String(s).replace(/"/g, '""')}"`).join(" ")}"`,
            ],
            { ...baseOpts, windowsVerbatimArguments: true },
          )
        : spawnSync(binPath, args, baseOpts);
    if (res.error || res.status !== 0) return null;
    const match = /^v?(\d+)\.\d+\.\d+/.exec((res.stdout || "").trim());
    if (!match) return null;
    const major = Number.parseInt(match[1], 10);
    return Number.isInteger(major) ? major : null;
  } catch {
    return null;
  }
}

function getRawPathEntriesSync(env = process.env, platform = process.platform) {
  const rawPath = getEnvValueCaseAware(env, "PATH", platform) || "";
  const entries = [];
  for (const raw of rawPath.split(path.delimiter)) {
    let entry = raw.trim();
    if (!entry) continue;
    if (
      platform === "win32" &&
      entry.startsWith('"') &&
      entry.endsWith('"') &&
      entry.length >= 2
    ) {
      entry = entry.slice(1, -1).trim();
    }
    entry = expandHomePrefix(entry, env, platform);
    if (entry && path.isAbsolute(entry)) {
      entries.push(entry);
    }
  }
  return entries;
}

function listPosixNvmNodeCandidates(home) {
  const nvmDir = path.join(home, ".nvm", "versions", "node");
  try {
    const dirs = fsSync
      .readdirSync(nvmDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^v?\d+\.\d+\.\d+$/.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => {
        const pa = a.replace(/^v/, "").split(".").map(Number);
        const pb = b.replace(/^v/, "").split(".").map(Number);
        for (let i = 0; i < 3; i++) {
          if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
        }
        return 0;
      });
    return dirs.map((d) => path.join(nvmDir, d, "bin", "node"));
  } catch {
    return [];
  }
}

function getKnownPosixNodePaths(home) {
  return [
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    "/home/linuxbrew/.linuxbrew/bin/node",
    "/opt/local/bin/node",
    "/usr/bin/node",
    path.join(home, ".nvm", "current", "bin", "node"),
    path.join(home, ".local", "share", "fnm", "aliases", "default", "bin", "node"),
    path.join(home, ".local", "bin", "node"),
    path.join(home, ".volta", "bin", "node"),
  ];
}

function getKnownWindowsNodePaths(env, home, platform) {
  const out = [];
  const nvmSym = getEnvValueCaseAware(env, "NVM_SYMLINK", platform)?.trim();
  if (nvmSym) out.push(path.join(nvmSym, "node.exe"));
  const progFiles = getEnvValueCaseAware(env, "ProgramFiles", platform)?.trim();
  if (progFiles) out.push(path.join(progFiles, "nodejs", "node.exe"));
  const progFilesX86 = getEnvValueCaseAware(env, "ProgramFiles(x86)", platform)?.trim();
  if (progFilesX86) out.push(path.join(progFilesX86, "nodejs", "node.exe"));
  const localAppData = getEnvValueCaseAware(env, "LOCALAPPDATA", platform)?.trim();
  if (localAppData) out.push(path.join(localAppData, "Programs", "nodejs", "node.exe"));
  out.push(path.join(home, "scoop", "apps", "nodejs", "current", "node.exe"));
  out.push(path.join(home, "scoop", "apps", "nodejs-lts", "current", "node.exe"));
  return out;
}

function resolveAutoNodeCommand({
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  existingCommand = null,
  probeNodeMajor = probeNodeMajorSync,
} = {}) {
  const home = getHomeDir(env, platform);
  const existing =
    typeof existingCommand === "string" && existingCommand.trim()
      ? existingCommand.trim()
      : null;

  if (!isElectronNodeProcess(env, platform) && execPath && path.isAbsolute(execPath)) {
    const execReal = safeRealpathSync(execPath) ?? path.resolve(execPath);
    const execRealCmp = toComparePathForPlatform(execReal, platform);

    const names = platform === "win32" ? ["node.exe"] : ["node"];
    for (const dir of getRawPathEntriesSync(env, platform)) {
      for (const name of names) {
        const cand = path.join(dir, name);
        if (isEphemeralNodePath(cand, env, platform)) continue;
        if (!isExecutableFileSync(cand, platform)) continue;
        const real = safeRealpathSync(cand);
        if (real && toComparePathForPlatform(real, platform) === execRealCmp) {
          return { command: cand, source: "path-symlink" };
        }
      }
    }

    if (platform !== "win32") {
      const m = HOMEBREW_CELLAR_NODE_RE.exec(execReal.replace(/\\/g, "/"));
      if (m) {
        const prefix = m[1];
        const pkg = m[2];
        for (const cand of [
          path.join(prefix, "bin", "node"),
          path.join(prefix, "opt", pkg, "bin", "node"),
        ]) {
          if (!isExecutableFileSync(cand, platform)) continue;
          const real = safeRealpathSync(cand);
          if (real && toComparePathForPlatform(real, platform) === execRealCmp) {
            return { command: cand, source: "homebrew-prefix" };
          }
        }
      }
    }

    const knownPaths =
      platform === "win32"
        ? getKnownWindowsNodePaths(env, home, platform)
        : getKnownPosixNodePaths(home);
    for (const cand of knownPaths) {
      if (!isExecutableFileSync(cand, platform)) continue;
      const real = safeRealpathSync(cand);
      if (real && toComparePathForPlatform(real, platform) === execRealCmp) {
        return { command: cand, source: "known-symlink" };
      }
    }

    if (
      existing &&
      path.isAbsolute(existing) &&
      !isEphemeralNodePath(existing, env, platform) &&
      isExecutableFileSync(existing, platform)
    ) {
      const existingReal = safeRealpathSync(existing);
      if (
        existingReal &&
        toComparePathForPlatform(existingReal, platform) === execRealCmp
      ) {
        return { command: existing, source: "existing-command" };
      }
    }

    const safeExec = isEphemeralNodePath(execPath, env, platform) ? execReal : execPath;
    if (isExecutableFileSync(safeExec, platform)) {
      return { command: safeExec, source: "exec-path" };
    }
  }

  const standaloneCandidates = [];
  if (existing && path.isAbsolute(existing) && !isEphemeralNodePath(existing, env, platform)) {
    standaloneCandidates.push(existing);
  }
  const pathNames = platform === "win32" ? ["node.exe"] : ["node"];
  for (const dir of getRawPathEntriesSync(env, platform)) {
    for (const name of pathNames) {
      const cand = path.join(dir, name);
      if (!isEphemeralNodePath(cand, env, platform)) {
        standaloneCandidates.push(cand);
      }
    }
  }
  if (platform === "win32") {
    standaloneCandidates.push(...getKnownWindowsNodePaths(env, home, platform));
  } else {
    standaloneCandidates.push(...getKnownPosixNodePaths(home), ...listPosixNvmNodeCandidates(home));
  }

  const seen = new Set();
  for (const cand of standaloneCandidates) {
    const key = toComparePathForPlatform(cand, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isExecutableFileSync(cand, platform)) continue;
    const major = probeNodeMajor(cand);
    if (major !== null && major >= MIN_SUPPORTED_NODE_MAJOR) {
      return { command: cand, source: "electron-fallback-node" };
    }
  }

  return { command: "node", source: "bare-fallback" };
}

function resolveNodeCommandForPlugin({
  modeOrPath = "auto",
  explicit = "",
  envValue = "",
  saved = "",
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  existingCommand = null,
  probeNodeMajor = probeNodeMajorSync,
} = {}) {
  const chosenRaw = explicit || envValue || saved || modeOrPath || "auto";
  const mode = parseNodePathPreference(chosenRaw, env, platform) || "auto";
  if (mode === "node") {
    return { command: "node", source: "explicit-bare" };
  }
  if (mode !== "auto") {
    if (isExecutableFileSync(mode, platform)) {
      const execReal = !isElectronNodeProcess(env, platform) ? safeRealpathSync(execPath) : null;
      const modeReal = safeRealpathSync(mode);
      if (
        execReal &&
        modeReal &&
        toComparePathForPlatform(execReal, platform) === toComparePathForPlatform(modeReal, platform)
      ) {
        return { command: mode, source: "explicit-path" };
      }
      const major = probeNodeMajor(mode);
      if (major !== null && major >= MIN_SUPPORTED_NODE_MAJOR) {
        return { command: mode, source: "explicit-path" };
      }
    }
    const autoRes = resolveAutoNodeCommand({
      env,
      platform,
      execPath,
      existingCommand,
      probeNodeMajor,
    });
    return { command: autoRes.command, source: "explicit-fallback-auto" };
  }
  return resolveAutoNodeCommand({
    env,
    platform,
    execPath,
    existingCommand,
    probeNodeMajor,
  });
}

function assertValidExplicitNodePath(nodePath) {
  if (!isExecutableFileSync(nodePath)) {
    throw new Error(
      `Invalid value after --node-path '${nodePath}': executable file not found.`,
    );
  }
  const major = probeNodeMajorSync(nodePath);
  if (major === null || major < MIN_SUPPORTED_NODE_MAJOR) {
    throw new Error(
      `Invalid value after --node-path '${nodePath}': executable must be Node.js >= ${MIN_SUPPORTED_NODE_MAJOR} (found ${major === null ? "non-Node executable" : `v${major}`}).`,
    );
  }
}

function parseSpillFlagValue(raw) {
  const norm = String(raw ?? "").trim().toLowerCase();
  if (norm === "on" || norm === "true" || norm === "1") return true;
  if (norm === "off" || norm === "false" || norm === "0") return false;
  return null;
}

function parseSpillConfigValue(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    if (!norm) return null;
    if (SPILL_DISABLED_VALUES.has(norm)) return false;
    if (SPILL_ENABLED_VALUES.has(norm)) return true;
  }
  return null;
}

function isOwnedByCurrentUser(st) {
  return process.platform === "win32" || st.uid === process.getuid();
}

function isSafeOwnedEntry(st, kind) {
  if (!st || st.isSymbolicLink()) return false;
  const rightType = kind === "dir" ? st.isDirectory() : st.isFile();
  return rightType && isOwnedByCurrentUser(st);
}

function formatByteSize(bytes) {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

async function verifySafeCacheDir(cacheDir, ownedDirs) {
  if (!cacheDir || CONTROL_CHAR_RE.test(cacheDir)) {
    return { safeDir: null, unsafe: false };
  }
  for (const dir of ownedDirs) {
    const st = await lstatSafe(dir);
    if (!st) return { safeDir: null, unsafe: false };
    if (!isSafeOwnedEntry(st, "dir")) return { safeDir: null, unsafe: true };
  }
  try {
    const realCache = await fs.realpath(cacheDir);
    const realSt = await lstatSafe(realCache);
    if (!realSt) return { safeDir: null, unsafe: false };
    return isSafeOwnedEntry(realSt, "dir")
      ? { safeDir: realCache, unsafe: false }
      : { safeDir: null, unsafe: true };
  } catch {
    return { safeDir: null, unsafe: false };
  }
}

async function readSafeCacheConfigJson(safeCacheDir) {
  const configPath = path.join(safeCacheDir, "config.json");
  const st = await lstatSafe(configPath).catch(() => null);
  if (!st || !isSafeOwnedEntry(st, "file") || st.size > SPILL_CONFIG_MAX_BYTES) {
    return null;
  }
  const noFollow =
    process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_NOFOLLOW
      : 0;
  let fh;
  try {
    fh = await fs.open(configPath, fsConstants.O_RDONLY | noFollow);
  } catch {
    return null;
  }
  try {
    const fdStat = await fh.stat();
    if (!isSafeOwnedEntry(fdStat, "file") || fdStat.size > SPILL_CONFIG_MAX_BYTES) {
      return null;
    }
    const chunks = [];
    const scratch = Buffer.allocUnsafe(4096);
    let total = 0;
    while (true) {
      const { bytesRead } = await fh.read(scratch, 0, scratch.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > SPILL_CONFIG_MAX_BYTES) return null;
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    const parsed = JSON.parse(
      Buffer.concat(chunks, total).toString("utf8").replace(/^\uFEFF/, ""),
    );
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

async function inspectSpillCache(env = process.env) {
  const cacheDir = getUpdaterCacheDir(env);
  const customCache = env.CLINE_FAST_CACHE_DIR?.trim() || "";
  const rawEnv = env.CLINE_FAST_SPILL?.trim() || "";
  const spillDir = path.join(cacheDir, "spills");
  const ownedDirs = customCache
    ? [cacheDir]
    : [path.dirname(cacheDir), cacheDir];
  const result = {
    enabled: true,
    source: "default",
    envValue: null,
    ...(rawEnv ? { envOverride: "CLINE_FAST_SPILL" } : {}),
    cacheDir,
    spillDir,
    fileCount: 0,
    totalBytes: 0,
    expiredCount: 0,
    orphanedStagingCount: 0,
    truncatedScan: false,
    unsafePath: false,
  };

  const cacheCheck = await verifySafeCacheDir(cacheDir, ownedDirs);
  if (cacheCheck.unsafe) {
    result.unsafePath = true;
  }

  if (rawEnv) {
    result.enabled = !SPILL_DISABLED_VALUES.has(rawEnv.toLowerCase());
    result.source = "env";
    result.envValue = rawEnv;
  } else if (cacheCheck.safeDir) {
    const cfg = await readSafeCacheConfigJson(cacheCheck.safeDir);
    const val = cfg ? parseSpillConfigValue(cfg.spill) : null;
    if (val !== null) {
      result.enabled = val;
      result.source = "config";
    }
  }

  if (cacheCheck.safeDir) {
    try {
      const cacheEntries = await fs.readdir(cacheCheck.safeDir);
      for (const name of cacheEntries.slice(0, SPILL_SCAN_MAX_ENTRIES)) {
        if (!STAGING_DIR_RE.test(name)) continue;
        const st = await lstatSafe(path.join(cacheCheck.safeDir, name));
        if (isSafeOwnedEntry(st, "dir")) {
          result.orphanedStagingCount++;
        }
      }
    } catch {
      // Strictly read-only fail-open
    }

    const spillDirStat = await lstatSafe(spillDir).catch(() => null);
    if (spillDirStat) {
      if (!isSafeOwnedEntry(spillDirStat, "dir")) {
        result.unsafePath = true;
        return result;
      }
      try {
        const realSpill = await fs.realpath(spillDir);
        if (
          toComparePath(path.dirname(realSpill)) !== toComparePath(cacheCheck.safeDir) ||
          path.basename(realSpill) !== "spills"
        ) {
          result.unsafePath = true;
          return result;
        }
        const entries = await fs.readdir(realSpill);
        if (entries.length > SPILL_SCAN_MAX_ENTRIES) {
          result.truncatedScan = true;
        }
        const cutoffMs = Date.now() - SPILL_TTL_MS;
        for (const name of entries.slice(0, SPILL_SCAN_MAX_ENTRIES)) {
          if (!SPILL_FILENAME_RE.test(name)) continue;
          const st = await lstatSafe(path.join(realSpill, name));
          if (st && !st.isSymbolicLink() && st.isFile()) {
            result.fileCount++;
            result.totalBytes += st.size;
            if (st.mtimeMs < cutoffMs) {
              result.expiredCount++;
            }
          }
        }
      } catch {
        // Strictly read-only fail-open
      }
    }
  }

  return result;
}

async function canonicalizeExistingPath(p) {
  const resolved = path.resolve(p);
  const tail = [];
  let cur = resolved;
  while (true) {
    try {
      const real = await fs.realpath(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        return resolved;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return resolved;
      }
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

async function canonicalizeEntryComparePath(p) {
  const resolved = path.resolve(p);
  const stat = await lstatSafe(resolved);
  if (stat && !stat.isSymbolicLink()) {
    return toComparePath(await canonicalizeExistingPath(resolved));
  }
  const parent = path.dirname(resolved);
  if (parent === resolved) {
    return toComparePath(resolved);
  }
  const realParent = await canonicalizeExistingPath(parent);
  return toComparePath(path.join(realParent, path.basename(resolved)));
}

function expandHomePrefix(rawPath, env = process.env, platform = process.platform) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  const home = getHomeDir(env, platform);
  if (trimmed === "~") return home;
  if (
    trimmed.startsWith("~/") ||
    (platform === "win32" && trimmed.startsWith("~\\"))
  ) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

function getDefaultBinShimDirs(env = process.env) {
  const home = getHomeDir(env);
  return [path.join(home, ".local", "bin"), path.join(home, "bin")];
}

async function parsePathEntries(env = process.env) {
  const rawPath =
    env.PATH || (process.platform === "win32" ? env.Path || "" : "");
  const compareSet = new Set();
  for (const raw of rawPath.split(path.delimiter)) {
    let entry = raw.trim();
    if (!entry) continue;
    if (
      process.platform === "win32" &&
      entry.startsWith('"') &&
      entry.endsWith('"') &&
      entry.length >= 2
    ) {
      entry = entry.slice(1, -1).trim();
    }
    entry = expandHomePrefix(entry, env);
    if (!entry || !path.isAbsolute(entry)) continue;
    compareSet.add(toComparePath(await canonicalizeExistingPath(entry)));
  }
  return compareSet;
}

async function isDirOnPath(dirPath, pathCompareSet) {
  const compare = toComparePath(await canonicalizeExistingPath(dirPath));
  return pathCompareSet.has(compare);
}

function getBinShimFileName(baseName, variant = "default") {
  if (process.platform === "win32") {
    return variant === "ps1" ? `${baseName}.ps1` : `${baseName}.cmd`;
  }
  return baseName;
}

function getBinShimVariants() {
  return process.platform === "win32" ? ["cmd", "ps1"] : ["default"];
}

function escapePosixSingleQuoted(str) {
  return String(str).replace(/'/g, "'\\''");
}

function renderPosixShimWrapper(targetScriptPath) {
  const quotedTarget = `'${escapePosixSingleQuoted(targetScriptPath)}'`;
  return [
    "#!/usr/bin/env sh",
    `# ${BIN_SHIM_MARKER}`,
    `# cline-fast-target: ${JSON.stringify(targetScriptPath)}`,
    `exec node ${quotedTarget} "$@"`,
    "",
  ].join("\n");
}

function toAsciiJsonString(str) {
  return JSON.stringify(String(str)).replace(/[^\x20-\x7e]|[%!]/g, (ch) => {
    return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

function toWindowsCmdJsString(str) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (
      code < 0x20 ||
      code > 0x7e ||
      code === 0x21 ||
      code === 0x22 ||
      code === 0x25 ||
      code === 0x26 ||
      code === 0x27 ||
      code === 0x3c ||
      code === 0x3e ||
      code === 0x5c ||
      code === 0x5e ||
      code === 0x7c
    ) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += str[i];
    }
  }
  return out;
}

function renderWindowsCmdShim(targetScriptPath) {
  const raw = String(targetScriptPath);
  if (/[\r\n\0"]/.test(raw)) {
    throw new Error(`Unsafe character in Windows shim target path: ${raw}`);
  }
  if (/[^\x20-\x7e]/.test(raw)) {
    const jsEscaped = toWindowsCmdJsString(raw);
    const trampoline =
      `const p='${jsEscaped}';` +
      "process.argv=[process.argv[0],p,...process.argv.slice(1)];" +
      "import('node:url').then(function(u){return import(u.pathToFileURL(p).href);})" +
      ".catch(function(e){console.error(e);process.exit(1);});";
    return [
      `@rem ${BIN_SHIM_MARKER}`,
      `@rem cline-fast-target: ${toAsciiJsonString(raw)}`,
      "@setlocal DisableDelayedExpansion",
      `@node -e "${trampoline}" -- %*`,
      "",
    ].join("\r\n");
  }
  const escaped = raw.replace(/%/g, "%%");
  return [
    `@rem ${BIN_SHIM_MARKER}`,
    "@setlocal DisableDelayedExpansion",
    `@node "${escaped}" %*`,
    "",
  ].join("\r\n");
}

function toWindowsPs1StringExpr(str) {
  const raw = String(str);
  if (!/[^\x20-\x7e]/.test(raw)) {
    return `'${raw.replace(/'/g, "''")}'`;
  }
  const parts = [];
  let asciiBuf = "";
  const flushAscii = () => {
    if (asciiBuf) {
      parts.push(`'${asciiBuf.replace(/'/g, "''")}'`);
      asciiBuf = "";
    }
  };
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      asciiBuf += raw[i];
    } else {
      flushAscii();
      parts.push(`[char]0x${code.toString(16).padStart(4, "0")}`);
    }
  }
  flushAscii();
  if (parts.length === 0) {
    return "''";
  }
  if (!parts[0].startsWith("'")) {
    parts.unshift("''");
  }
  return `(${parts.join(" + ")})`;
}

function decodeWindowsPs1StringExpr(expr) {
  const trimmed = String(expr || "").trim();
  const singleMatch = /^'((?:[^']|'')*)'$/.exec(trimmed);
  if (singleMatch) {
    return singleMatch[1].replace(/''/g, "'");
  }
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) {
    return null;
  }
  const inner = trimmed.slice(1, -1).trim();
  const tokenRe = /'((?:[^']|'')*)'|\[char\]0x([0-9a-fA-F]{4})/g;
  let out = "";
  let pos = 0;
  let matchedAny = false;
  while (pos < inner.length) {
    while (pos < inner.length && (inner[pos] === " " || inner[pos] === "\t")) pos++;
    if (matchedAny) {
      if (inner[pos] !== "+") return null;
      pos++;
      while (pos < inner.length && (inner[pos] === " " || inner[pos] === "\t")) pos++;
    }
    tokenRe.lastIndex = pos;
    const m = tokenRe.exec(inner);
    if (!m || m.index !== pos) return null;
    matchedAny = true;
    if (m[1] !== undefined) {
      out += m[1].replace(/''/g, "'");
    } else {
      out += String.fromCharCode(Number.parseInt(m[2], 16));
    }
    pos = tokenRe.lastIndex;
    while (pos < inner.length && (inner[pos] === " " || inner[pos] === "\t")) pos++;
  }
  return matchedAny ? out : null;
}

function isAbsoluteAnyPlatform(p) {
  const s = String(p || "");
  return path.isAbsolute(s) || /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith("\\\\");
}

function renderWindowsPs1Shim(targetScriptPath, nodeExecutable = null) {
  const raw = String(targetScriptPath);
  if (/[\r\n\0]/.test(raw)) {
    throw new Error(`Unsafe character in Windows PowerShell shim target path: ${raw}`);
  }
  const rawNode =
    typeof nodeExecutable === "string" && nodeExecutable.trim() ? nodeExecutable.trim() : null;
  if (rawNode && /[\r\n\0]/.test(rawNode)) {
    throw new Error(`Unsafe character in Windows PowerShell shim node path: ${rawNode}`);
  }
  const pinNode = Boolean(rawNode && isAbsoluteAnyPlatform(rawNode));
  const lines = [
    `# ${BIN_SHIM_MARKER}`,
    `# cline-fast-target: ${toAsciiJsonString(raw)}`,
  ];
  if (pinNode) {
    lines.push(`$nodeBin = ${toWindowsPs1StringExpr(rawNode)}`);
    lines.push("if (-not (Test-Path -LiteralPath $nodeBin -PathType Leaf)) { $nodeBin = 'node' }");
  } else {
    lines.push("$nodeBin = 'node'");
  }
  lines.push(`$target = ${toWindowsPs1StringExpr(raw)}`);
  lines.push("$global:LASTEXITCODE = $null");
  lines.push("if ($MyInvocation.ExpectingInput) {");
  lines.push("  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)");
  lines.push("  $input | & $nodeBin $target @args");
  lines.push("} else {");
  lines.push("  & $nodeBin $target @args");
  lines.push("}");
  lines.push("if ($null -eq $global:LASTEXITCODE) { exit 1 }");
  lines.push("exit $global:LASTEXITCODE");
  lines.push("");
  return lines.join("\r\n");
}

function isPowerShellExecutionPolicyPermissive(policy) {
  const norm = String(policy || "").trim().toLowerCase();
  return norm === "remotesigned" || norm === "unrestricted" || norm === "bypass";
}

function probeWindowsPowerShellExecutionPolicy({
  env = process.env,
  platform = process.platform,
} = {}) {
  const override = String(getEnvValueCaseAware(env, "CLINE_FAST_BIN_SHIM_PS1", platform) || "")
    .trim()
    .toLowerCase();
  if (override === "1" || override === "true" || override === "on" || override === "yes") {
    return { allowed: true, policy: "env-override", source: "env" };
  }
  if (override === "0" || override === "false" || override === "off" || override === "no") {
    return { allowed: false, policy: "env-disabled", source: "env" };
  }
  if (platform !== "win32") {
    return { allowed: false, policy: "non-windows", source: "platform" };
  }
  const systemRoot =
    getEnvValueCaseAware(env, "SystemRoot", platform) ||
    getEnvValueCaseAware(env, "WINDIR", platform) ||
    "C:\\Windows";
  const winPs = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const psExe = fsSync.existsSync(winPs) ? winPs : "powershell.exe";
  try {
    const res = spawnSync(psExe, ["-NoProfile", "-Command", "Get-ExecutionPolicy"], {
      env,
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    });
    if (res.status === 0 && typeof res.stdout === "string") {
      const policy =
        res.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean) || "";
      return {
        allowed: isPowerShellExecutionPolicyPermissive(policy),
        policy: policy || "unknown",
        source: "probe",
      };
    }
  } catch {
    // Fail safe: skip .ps1 shim if policy cannot be determined
  }
  return { allowed: false, policy: "unknown", source: "probe-error" };
}

function shouldWriteWindowsPs1Shim(env = process.env, platform = process.platform) {
  return probeWindowsPowerShellExecutionPolicy({ env, platform }).allowed;
}

function parseShimWrapper(content) {
  const lines = content.split(/\r?\n/).map((l) => l.trim());
  const hasMarker = lines.some(
    (l) =>
      /^#[ \t]*cline-fast-bin-shim$/i.test(l) ||
      /^@?rem[ \t]+cline-fast-bin-shim$/i.test(l),
  );
  if (!hasMarker) {
    return { hasMarker: false, targetPath: null };
  }
  for (const line of lines) {
    const targetMetaMatch = /^(?:#|@?rem)[ \t]+cline-fast-target:/i.exec(line);
    if (targetMetaMatch) {
      const rawJson = line.slice(targetMetaMatch[0].length).trim();
      try {
        const parsed = JSON.parse(rawJson);
        if (typeof parsed === "string" && parsed) {
          return { hasMarker: true, targetPath: parsed };
        }
      } catch {
        // Ignore malformed metadata line and continue checking command line
      }
    }
    const cmdMatch = /^@?node[ \t]+"([^"]+)"[ \t]+%\*$/.exec(line);
    if (cmdMatch) {
      return { hasMarker: true, targetPath: cmdMatch[1].replace(/%%/g, "%") };
    }
    const evalMatch = /^@?node[ \t]+-e[ \t]+"const p='([^']+)';/.exec(line);
    if (evalMatch) {
      try {
        const parsed = JSON.parse(`"${evalMatch[1]}"`);
        if (typeof parsed === "string" && parsed) {
          return { hasMarker: true, targetPath: parsed };
        }
      } catch {
        // Ignore malformed trampoline path literal
      }
    }
    if (line.startsWith("exec node '") && line.endsWith("' \"$@\"")) {
      const inner = line.slice("exec node '".length, -"' \"$@\"".length);
      return { hasMarker: true, targetPath: inner.replace(/'\\''/g, "'") };
    }
    const psTargetMatch = /^\$target[ \t]*=[ \t]*(.+)$/.exec(line);
    if (psTargetMatch) {
      const decoded = decodeWindowsPs1StringExpr(psTargetMatch[1]);
      if (decoded) {
        return { hasMarker: true, targetPath: decoded };
      }
    }
    const psInvokeMatch = /^&[ \t]+(?:\$nodeBin|node)[ \t]+'((?:[^']|'')+)'[ \t]+@args$/.exec(line);
    if (psInvokeMatch) {
      return { hasMarker: true, targetPath: psInvokeMatch[1].replace(/''/g, "'") };
    }
  }
  return { hasMarker: true, targetPath: null };
}

function isInsideNodeModules(targetPath) {
  if (!targetPath) return false;
  const normalized = path.normalize(String(targetPath));
  const segments = normalized.split(/[\\/]+/).filter(Boolean);
  return segments.some((seg) => toCompareSegment(seg) === "node_modules");
}

function pathMatchesRelTarget(candidatePath, relTarget) {
  const parts = relTarget.split(/[\\/]/);
  if (parts.length !== 2) return false;
  const fileName = path.basename(candidatePath);
  const parentDir = path.dirname(candidatePath);
  if (parentDir === candidatePath) return false;
  const parentName = path.basename(parentDir);
  return (
    toCompareSegment(parentName) === toCompareSegment(parts[0]) &&
    toCompareSegment(fileName) === toCompareSegment(parts[1])
  );
}

async function inspectPluginDirOwnership(pluginRoot) {
  const pkg = readJsonSafe(path.join(pluginRoot, "package.json"));
  if (pkg && typeof pkg.name === "string") {
    return pkg.name === PLUGIN_NAME ? "cline-fast" : "other";
  }
  return (await isDirSafe(pluginRoot)) ? "unknown-dir" : "missing";
}

async function inspectBinShim(binDir, spec, variant = "default") {
  const fileName = getBinShimFileName(spec.name, variant);
  const shimPath = path.join(binDir, fileName);
  const stat = await lstatSafe(shimPath);
  if (!stat) {
    return {
      spec,
      fileName,
      shimPath,
      status: "absent",
      owned: false,
      kind: null,
      targetPath: null,
      pluginDir: null,
    };
  }

  if (stat.isSymbolicLink()) {
    let linkTarget;
    try {
      linkTarget = await fs.readlink(shimPath);
    } catch {
      return {
        spec,
        fileName,
        shimPath,
        status: "foreign",
        owned: false,
        kind: "symlink",
        targetPath: null,
        pluginDir: null,
      };
    }
    const resolvedTarget = path.resolve(path.dirname(shimPath), linkTarget);
    if (!pathMatchesRelTarget(resolvedTarget, spec.relTarget)) {
      return {
        spec,
        fileName,
        shimPath,
        status: "foreign",
        owned: false,
        kind: "symlink",
        targetPath: resolvedTarget,
        pluginDir: null,
      };
    }
    const pluginDir = path.dirname(path.dirname(resolvedTarget));
    const realPluginDir = await canonicalizeExistingPath(pluginDir);
    const realTargetPath = await canonicalizeExistingPath(resolvedTarget);
    if (
      isInsideNodeModules(pluginDir) ||
      isInsideNodeModules(realPluginDir) ||
      isInsideNodeModules(realTargetPath)
    ) {
      return {
        spec,
        fileName,
        shimPath,
        status: "foreign",
        owned: false,
        kind: "symlink",
        targetPath: resolvedTarget,
        pluginDir: null,
      };
    }
    const ownership = await inspectPluginDirOwnership(pluginDir);
    if (ownership === "other" || ownership === "unknown-dir") {
      return {
        spec,
        fileName,
        shimPath,
        status: "foreign",
        owned: false,
        kind: "symlink",
        targetPath: resolvedTarget,
        pluginDir: null,
      };
    }
    const targetStat = await statSafe(resolvedTarget);
    const isExecutable =
      process.platform === "win32" ||
      Boolean(targetStat && (targetStat.mode & 0o111) !== 0);
    const ok = ownership === "cline-fast" && Boolean(targetStat?.isFile()) && isExecutable;
    return {
      spec,
      fileName,
      shimPath,
      status: ok ? "ok" : "broken",
      owned: true,
      kind: "symlink",
      targetPath: resolvedTarget,
      pluginDir,
    };
  }

  if (stat.isFile() && stat.size <= MAX_BIN_SHIM_WRAPPER_BYTES) {
    let content = "";
    try {
      content = await fs.readFile(shimPath, "utf8");
    } catch {
      content = "";
    }
    const parsed = parseShimWrapper(content);
    if (parsed.hasMarker) {
      const targetPath = parsed.targetPath ? path.resolve(parsed.targetPath) : null;
      const pluginDir =
        targetPath && pathMatchesRelTarget(targetPath, spec.relTarget)
          ? path.dirname(path.dirname(targetPath))
          : null;
      const targetStat = targetPath ? await statSafe(targetPath) : null;
      const isWrapperExec =
        process.platform === "win32" || (stat.mode & 0o111) !== 0;
      const ok = Boolean(pluginDir && targetStat?.isFile() && isWrapperExec);
      return {
        spec,
        fileName,
        shimPath,
        status: ok ? "ok" : "broken",
        owned: true,
        kind: "wrapper",
        targetPath,
        pluginDir,
      };
    }
  }

  return {
    spec,
    fileName,
    shimPath,
    status: "foreign",
    owned: false,
    kind: stat.isFile() ? "file" : "other",
    targetPath: null,
    pluginDir: null,
  };
}

async function writeFileAtomicallyAsync(filePath, content, mode = null, fsOps = fs) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.cline-fast-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    await fsOps.writeFile(tmpPath, content, "utf8");
    if (mode !== null && process.platform !== "win32") {
      await fsOps.chmod(tmpPath, mode);
    }
    try {
      await fsOps.rename(tmpPath, filePath);
    } catch (renameErr) {
      const existingStat = await lstatSafe(filePath, fsOps);
      if (existingStat?.isSymbolicLink()) {
        try {
          await fsOps.unlink(filePath);
        } catch (unlinkErr) {
          if (unlinkErr?.code !== "ENOENT") {
            throw unlinkErr;
          }
        }
        try {
          await fsOps.rename(tmpPath, filePath);
          return;
        } catch {
          const openFlags =
            fsSync.constants.O_WRONLY |
            fsSync.constants.O_CREAT |
            fsSync.constants.O_EXCL;
          const fh = await fsOps.open(filePath, openFlags, mode ?? 0o666);
          try {
            await fh.writeFile(content, "utf8");
            if (mode !== null && process.platform !== "win32") {
              await fh.chmod(mode);
            }
          } finally {
            await fh.close();
          }
          return;
        }
      }
      const isWinLockedRegularFile =
        process.platform === "win32" &&
        existingStat?.isFile() &&
        (isLockedTargetError(renameErr) || renameErr?.code === "EACCES");
      if (!isWinLockedRegularFile) {
        throw renameErr;
      }
      await fsOps.copyFile(tmpPath, filePath);
    }
  } finally {
    await fsOps.rm(tmpPath, { force: true }).catch(() => {});
  }
}

async function createPosixSymlinkAtomically(targetPath, linkPath) {
  const dir = path.dirname(linkPath);
  const base = path.basename(linkPath);
  const tmpLink = path.join(
    dir,
    `.${base}.cline-fast-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    await fs.symlink(targetPath, tmpLink);
    await fs.rename(tmpLink, linkPath);
  } finally {
    await fs.rm(tmpLink, { force: true }).catch(() => {});
  }
}

async function installBinShims(resolvedPluginDir, opts, env = process.env) {
  const quiet = Boolean(opts.json);
  if (opts.project && !opts.binShimDir) {
    if (!quiet) {
      console.log(
        "Note: skipped --bin-shim for --project install (pass --bin-shim-dir <dir> to install shims for a project-local plugin).",
      );
    }
    return { attempted: false, binDir: null, installed: [], skipped: [] };
  }

  const pathCompareSet = await parsePathEntries(env);
  let binDir = opts.binShimDir;
  let onPath = false;
  if (binDir) {
    await fs.mkdir(binDir, { recursive: true });
    onPath = await isDirOnPath(binDir, pathCompareSet);
  } else {
    const candidates = getDefaultBinShimDirs(env);
    for (const candidate of candidates) {
      if ((await isDirSafe(candidate)) && (await isDirOnPath(candidate, pathCompareSet))) {
        binDir = candidate;
        onPath = true;
        break;
      }
    }
    if (!binDir) {
      if (!quiet) {
        const existingCandidates = [];
        for (const candidate of candidates) {
          if (await isDirSafe(candidate)) {
            existingCandidates.push(candidate);
          }
        }
        const primaryDefault = candidates[0];
        if (existingCandidates.length > 0) {
          console.log(
            `Note: skipped --bin-shim because ${existingCandidates.join(" / ")} is not on PATH.`,
          );
          console.log(
            `      Add ${existingCandidates[0]} to PATH and re-run with --bin-shim, or pass --bin-shim-dir <dir>.`,
          );
        } else {
          console.log(
            `Note: skipped --bin-shim because no existing user bin directory on PATH was found (checked: ${candidates.join(", ")}).`,
          );
          console.log(
            `      Create ${primaryDefault} and add it to PATH, or pass --bin-shim-dir <dir>.`,
          );
        }
      }
      return { attempted: false, binDir: null, installed: [], skipped: [] };
    }
  }

  const installed = [];
  const skipped = [];
  const targetPluginCompare = await canonicalizeEntryComparePath(resolvedPluginDir);
  if (process.platform === "win32") {
    const ps1NodeExecutable = await resolveWindowsPs1NodeExecutable(opts.nodePath || "", env);
    const ps1Policy = probeWindowsPowerShellExecutionPolicy({ env });
    const eligibleForPs1 = [];
    for (const spec of BIN_SHIM_SPECS) {
      const targetScriptPath = path.join(resolvedPluginDir, spec.relTarget);
      const targetStat = await statSafe(targetScriptPath);
      if (!targetStat?.isFile()) {
        throw new Error(`Cannot create bin shim '${spec.name}': missing ${targetScriptPath}`);
      }
      const existingCmd = await inspectBinShim(binDir, spec, "cmd");
      if (existingCmd.status !== "absent" && !existingCmd.owned) {
        skipped.push(existingCmd);
        if (!quiet) {
          console.warn(
            `Warning: skipped bin shim ${existingCmd.shimPath}: existing file or symlink is not managed by ${PLUGIN_NAME}.`,
          );
        }
        continue;
      }
      await writeFileAtomicallyAsync(existingCmd.shimPath, renderWindowsCmdShim(targetScriptPath));
      installed.push({ name: existingCmd.fileName, path: existingCmd.shimPath, mode: "cmd" });
      eligibleForPs1.push({ spec, targetScriptPath });
    }
    if (ps1Policy.allowed) {
      for (const { spec, targetScriptPath } of eligibleForPs1) {
        const existingPs1 = await inspectBinShim(binDir, spec, "ps1");
        if (existingPs1.status !== "absent" && !existingPs1.owned) {
          skipped.push(existingPs1);
          if (!quiet) {
            console.warn(
              `Warning: skipped bin shim ${existingPs1.shimPath}: existing file or symlink is not managed by ${PLUGIN_NAME}.`,
            );
          }
          continue;
        }
        await writeFileAtomicallyAsync(
          existingPs1.shimPath,
          renderWindowsPs1Shim(targetScriptPath, ps1NodeExecutable),
        );
        installed.push({ name: existingPs1.fileName, path: existingPs1.shimPath, mode: "ps1" });
      }
    } else if (eligibleForPs1.length > 0) {
      for (const { spec } of eligibleForPs1) {
        const existingPs1 = await inspectBinShim(binDir, spec, "ps1");
        if (existingPs1.status !== "absent" && existingPs1.owned) {
          try {
            await fs.unlink(existingPs1.shimPath);
          } catch (err) {
            if (err?.code !== "ENOENT") {
              throw err;
            }
          }
        }
      }
      if (!quiet && ps1Policy.source !== "env") {
        console.log(
          `Note: skipped PowerShell .ps1 shim(s) because ExecutionPolicy is ${ps1Policy.policy} (run 'Set-ExecutionPolicy RemoteSigned -Scope CurrentUser' and re-run --bin-shim for safe '|'/'&' regex args in PowerShell).`,
        );
      }
    }
  } else {
    for (const spec of BIN_SHIM_SPECS) {
      const targetScriptPath = path.join(resolvedPluginDir, spec.relTarget);
      const targetStat = await statSafe(targetScriptPath);
      if (!targetStat?.isFile()) {
        throw new Error(`Cannot create bin shim '${spec.name}': missing ${targetScriptPath}`);
      }
      const existing = await inspectBinShim(binDir, spec);
      if (existing.status !== "absent" && !existing.owned) {
        skipped.push(existing);
        if (!quiet) {
          console.warn(
            `Warning: skipped bin shim ${existing.shimPath}: existing file or symlink is not managed by ${PLUGIN_NAME}.`,
          );
        }
        continue;
      }

      if ((targetStat.mode & 0o111) === 0) {
        await fs.chmod(targetScriptPath, 0o755);
      }
      const alreadyMatchingSymlink =
        existing.kind === "symlink" &&
        existing.status === "ok" &&
        existing.pluginDir &&
        (await canonicalizeEntryComparePath(existing.pluginDir)) === targetPluginCompare;
      if (alreadyMatchingSymlink) {
        installed.push({ name: existing.fileName, path: existing.shimPath, mode: "symlink" });
        continue;
      }
      let shimMode = "symlink";
      try {
        await createPosixSymlinkAtomically(targetScriptPath, existing.shimPath);
      } catch (err) {
        const code = err?.code;
        if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV") {
          await writeFileAtomicallyAsync(
            existing.shimPath,
            renderPosixShimWrapper(targetScriptPath),
            0o755,
          );
          shimMode = "wrapper";
        } else {
          throw err;
        }
      }
      installed.push({ name: existing.fileName, path: existing.shimPath, mode: shimMode });
    }
  }

  if (!quiet) {
    if (installed.length > 0) {
      console.log(
        `Installed bin shim(s) in ${binDir}: ${installed.map((i) => i.name).join(", ")}`,
      );
    }
    if (opts.binShimDir && !onPath) {
      console.log(
        `Note: ${binDir} is not currently on PATH; add it to PATH or invoke ${path.join(binDir, getBinShimFileName("cline-fast"))} directly.`,
      );
    }
  }
  return { attempted: true, binDir, onPath, installed, skipped };
}

async function collectBinShimStatuses(targetDir, binShimDir = "", env = process.env) {
  const dirs = binShimDir ? [binShimDir] : getDefaultBinShimDirs(env);
  const targetCompare = await canonicalizeEntryComparePath(targetDir);
  const dirReports = [];

  for (const dir of dirs) {
    const dirExists = await isDirSafe(dir);
    if (!dirExists && !binShimDir) continue;
    const entries = [];
    if (dirExists) {
      for (const variant of getBinShimVariants()) {
        for (const spec of BIN_SHIM_SPECS) {
          const info = await inspectBinShim(dir, spec, variant);
          const pluginCompare = info.pluginDir
            ? await canonicalizeEntryComparePath(info.pluginDir)
            : null;
          entries.push({ ...info, pluginCompare });
        }
      }
    }
    const owned = entries.filter((e) => e.owned);
    const foreign = entries.filter((e) => e.status === "foreign");
    if (owned.length === 0 && !binShimDir) {
      continue;
    }
    const broken = owned.filter((e) => e.status === "broken");
    const okEntries = owned.filter((e) => e.status === "ok");
    const otherTargets = [
      ...new Set(
        okEntries
          .filter((e) => e.pluginCompare && e.pluginCompare !== targetCompare)
          .map((e) => e.pluginDir),
      ),
    ];
    let status = "none";
    if (broken.length > 0) {
      status = "broken";
    } else if (okEntries.length > 0) {
      status = "ok";
    }
    dirReports.push({
      binDir: dir,
      dirExists,
      status,
      owned,
      okEntries,
      broken,
      foreign,
      otherTargets,
    });
  }
  return dirReports;
}

async function findMatchingBinShims(targetPluginDir, binShimDir = "", env = process.env) {
  const dirs = binShimDir ? [binShimDir] : getDefaultBinShimDirs(env);
  const targetCompare = await canonicalizeEntryComparePath(targetPluginDir);
  const matches = [];
  for (const dir of dirs) {
    if (!(await isDirSafe(dir))) continue;
    for (const variant of getBinShimVariants()) {
      for (const spec of BIN_SHIM_SPECS) {
        const info = await inspectBinShim(dir, spec, variant);
        if (!info.owned || !info.pluginDir) continue;
        if ((await canonicalizeEntryComparePath(info.pluginDir)) === targetCompare) {
          matches.push({ ...info, binDir: dir });
        }
      }
    }
  }
  return matches;
}

function checkNodeVersion() {
  const major = Number.parseInt(process.versions.node.split(".")[0] || "0", 10);
  if (major < 22) {
    throw new Error(
      `Node.js >= 22 is required for ClineCore plugins (found ${process.version}).`,
    );
  }
}

function matchFlag(arg, flagName) {
  return arg === flagName || arg.startsWith(`${flagName}=`);
}

function consumeFlagValue(args, idxRef, flagName, missingMessage = "") {
  const arg = args[idxRef.i];
  const isEqualsForm = arg.startsWith(`${flagName}=`);
  const value = isEqualsForm ? arg.slice(flagName.length + 1) : args[idxRef.i + 1];
  const errMsg = missingMessage || `Missing value after ${flagName}`;
  if (value === undefined || (!isEqualsForm && value.startsWith("-")) || !value.trim()) {
    throw new Error(errMsg);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid control character in value for ${flagName}`);
  }
  if (!isEqualsForm) {
    idxRef.i += 1;
  }
  return value;
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let subcommand = "install";
  let idx = 0;
  if (args[0] && !args[0].startsWith("-")) {
    subcommand = args[0].toLowerCase();
    idx = 1;
  }

  const opts = {
    subcommand,
    mode: "plugin",
    modeExplicit: false,
    profile: "ollama-64k",
    contextProfile: "ollama-64k",
    contextProfileExplicit: false,
    profileExplicit: false,
    toolProfile: "full",
    toolProfileExplicit: false,
    project: null,
    tools: null,
    schemaCompat: null,
    maxBytes: null,
    codeMode: null,
    autoUpdate: null,
    channel: null,
    repoUrl: "",
    clearRepoUrl: false,
    spill: null,
    nodePath: "",
    reset: false,
    rules: false,
    binShim: false,
    binShimDir: "",
    json: false,
    yes: false,
    check: false,
    force: false,
    help: false,
    skipVersion: null,
    clearSkip: false,
  };

  const idxRef = { i: idx };
  for (; idxRef.i < args.length; idxRef.i++) {
    const a = args[idxRef.i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--yes" || a === "-y") opts.yes = true;
    else if (a === "--check") opts.check = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--rules") opts.rules = true;
    else if (a === "--reset") opts.reset = true;
    else if (a === "--bin-shim") opts.binShim = true;
    else if (matchFlag(a, "--bin-shim-dir")) {
      const val = consumeFlagValue(
        args,
        idxRef,
        "--bin-shim-dir",
        "Missing directory path after --bin-shim-dir",
      );
      opts.binShimDir = path.resolve(expandHomePrefix(val));
      opts.binShim = true;
    } else if (a === "--clear-skip") opts.clearSkip = true;
    else if (matchFlag(a, "--mode")) {
      const val = consumeFlagValue(args, idxRef, "--mode").trim().toLowerCase();
      if (!["plugin", "mcp", "both", "all"].includes(val)) {
        throw new Error(`Invalid --mode '${val}' (expected: plugin | mcp | both).`);
      }
      opts.mode = val;
      opts.modeExplicit = true;
    } else if (matchFlag(a, "--context-profile")) {
      const val = consumeFlagValue(
        args,
        idxRef,
        "--context-profile",
        `Invalid --context-profile (expected: ${CONTEXT_PROFILES.join(" | ")})`,
      ).trim().toLowerCase();
      if (!CONTEXT_PROFILES.includes(val)) {
        throw new Error(
          `Invalid --context-profile '${val}' (expected: ${CONTEXT_PROFILES.join(" | ")}).`,
        );
      }
      opts.contextProfile = val;
      opts.profile = val;
      opts.contextProfileExplicit = true;
      opts.profileExplicit = true;
    } else if (matchFlag(a, "--profile")) {
      const val = consumeFlagValue(
        args,
        idxRef,
        "--profile",
        "Invalid --profile (expected: full | readonly | minimal)",
      ).trim().toLowerCase();
      if (Object.prototype.hasOwnProperty.call(TOOL_PROFILES, val)) {
        opts.toolProfile = val;
        opts.toolProfileExplicit = true;
      } else if (CONTEXT_PROFILES.includes(val)) {
        // Legacy backward compatibility for prior --profile ollama-64k|ollama-96k|standard
        opts.contextProfile = val;
        opts.profile = val;
        opts.contextProfileExplicit = true;
        opts.profileExplicit = true;
      } else {
        throw new Error(
          `Invalid --profile '${val}' (expected: full | readonly | minimal; use --context-profile for ollama-64k | ollama-96k | standard).`,
        );
      }
    } else if (matchFlag(a, "--project")) {
      opts.project = consumeFlagValue(args, idxRef, "--project");
    } else if (matchFlag(a, "--tools")) {
      opts.tools = consumeFlagValue(args, idxRef, "--tools");
    } else if (matchFlag(a, "--schema-compat")) {
      const val = consumeFlagValue(args, idxRef, "--schema-compat").trim().toLowerCase();
      if (!["standard", "minimal"].includes(val)) {
        throw new Error(`Invalid --schema-compat '${val}' (expected: standard | minimal).`);
      }
      opts.schemaCompat = val;
    } else if (matchFlag(a, "--max-bytes")) {
      const raw = consumeFlagValue(args, idxRef, "--max-bytes");
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 1000 || n > 32000) {
        throw new Error(`Invalid --max-bytes '${raw}' (expected 1000..32000).`);
      }
      opts.maxBytes = Math.trunc(n);
    } else if (matchFlag(a, "--auto-update")) {
      const val = consumeFlagValue(args, idxRef, "--auto-update").trim().toLowerCase();
      if (!["auto", "notify", "off"].includes(val)) {
        throw new Error(`Invalid --auto-update '${val}' (expected: auto | notify | off).`);
      }
      opts.autoUpdate = val;
    } else if (matchFlag(a, "--channel")) {
      const val = consumeFlagValue(args, idxRef, "--channel").trim().toLowerCase();
      if (!["release", "main"].includes(val)) {
        throw new Error(`Invalid --channel '${val}' (expected: release | main).`);
      }
      opts.channel = val;
    } else if (matchFlag(a, "--repo")) {
      const val = consumeFlagValue(args, idxRef, "--repo", "Missing repository URL after --repo").trim();
      if (REPO_RESET_TOKENS.has(val.toLowerCase())) {
        opts.repoUrl = "";
        opts.clearRepoUrl = true;
      } else {
        if (!isValidRepoUrlFormat(val)) {
          throw new Error(
            `Invalid repository URL after --repo: ${val} (expected https://..., ssh://..., git@host:..., file://..., or local path)`,
          );
        }
        opts.repoUrl = val;
        opts.clearRepoUrl = false;
      }
    } else if (matchFlag(a, "--spill")) {
      const val = consumeFlagValue(
        args,
        idxRef,
        "--spill",
        "Missing value after --spill (expected: on | off | true | false | 1 | 0)",
      );
      const parsedSpill = parseSpillFlagValue(val);
      if (parsedSpill === null) {
        throw new Error(
          `Invalid value after --spill '${val}' (expected: on | off | true | false | 1 | 0)`,
        );
      }
      opts.spill = parsedSpill;
    } else if (matchFlag(a, "--node-path")) {
      const value = consumeFlagValue(
        args,
        idxRef,
        "--node-path",
        "Missing value after --node-path (expected: auto | node | /path/to/node)",
      );
      const trimmed = value.trim();
      const lower = trimmed.toLowerCase();
      if (lower === "auto") {
        opts.nodePath = "auto";
      } else if (lower === "node" || lower === "bare") {
        opts.nodePath = "node";
      } else {
        const expanded = expandHomePrefix(trimmed);
        if (!expanded || !path.isAbsolute(expanded)) {
          throw new Error(
            `Invalid value after --node-path '${value}' (expected: auto | node | /path/to/node)`,
          );
        }
        opts.nodePath = path.resolve(expanded);
      }
    } else if (matchFlag(a, "--skip-version")) {
      opts.skipVersion = consumeFlagValue(args, idxRef, "--skip-version");
    } else if (a === "--code-mode") {
      opts.codeMode = true;
    } else if (a === "--no-code-mode") {
      opts.codeMode = false;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  if (opts.subcommand === "mcp") {
    opts.subcommand = "install";
    opts.mode = "mcp";
    opts.modeExplicit = true;
  }
  if (opts.toolProfileExplicit && opts.tools !== null) {
    throw new Error("Cannot combine --profile and --tools.");
  }
  if (opts.reset && opts.subcommand !== "config") {
    throw new Error("--reset is only supported with the 'config' command.");
  }
  if (
    opts.reset &&
    (opts.contextProfileExplicit ||
      opts.toolProfileExplicit ||
      opts.maxBytes !== null ||
      opts.schemaCompat !== null ||
      opts.codeMode !== null ||
      opts.tools !== null ||
      opts.autoUpdate !== null ||
      opts.channel !== null ||
      Boolean(opts.repoUrl) ||
      opts.clearRepoUrl ||
      opts.spill !== null ||
      opts.nodePath)
  ) {
    throw new Error("--reset cannot be combined with config modification flags.");
  }
  if (
    opts.nodePath &&
    !["install", "update", "config", "mcp-config"].includes(opts.subcommand)
  ) {
    throw new Error(
      "--node-path is only supported with 'install', 'update', 'config', or 'mcp-config'.",
    );
  }
  if (opts.nodePath && opts.nodePath !== "auto" && opts.nodePath !== "node") {
    assertValidExplicitNodePath(opts.nodePath);
  }
  if (
    (opts.binShim || opts.binShimDir) &&
    !["install", "update", "status", "doctor", "uninstall"].includes(opts.subcommand)
  ) {
    throw new Error(
      "--bin-shim / --bin-shim-dir is only supported with install, update, status, doctor, and uninstall.",
    );
  }
  return opts;
}

function printHelp() {
  process.stdout.write(
    [
      "cline-fast installer & manager",
      "",
      "Usage:",
      "  node scripts/install.mjs <command> [options]",
      "",
      "Commands:",
      "  install      Install cline-fast (default: native ClineCore plugin + ollama-64k context profile)",
      "  uninstall    Remove cline-fast plugin and/or MCP config entry",
      "  config       Inspect or update cline-fast profile/updater/spill settings",
      "  mcp-config   Print MCP config JSON snippet (and optional rules) for manual setup",
      "  doctor       Run diagnostics & live smoke checks on plugin and MCP server",
      "  status       Alias for doctor",
      "  update       Check for or apply updates from GitHub",
      "",
      "Options:",
      "  --mode <plugin|mcp|both>             Integration mode (default: plugin)",
      "  --context-profile <64k|96k|std>      Budget/context preset (ollama-64k | ollama-96k | standard)",
      "  --profile <full|readonly|minimal>    Tool preset profile (default: full)",
      "  --project <dir>                      Install into <dir>/.cline/plugins/cline-fast",
      "  --tools <list|all>                   Comma-separated tool subset or 'all'",
      "  --schema-compat <standard|min>       JSON Schema profile",
      "  --max-bytes <N>                      Max inline output bytes (1000..32000)",
      "  --code-mode | --no-code-mode         Enable or disable Local Code Mode (run_script tool)",
      "  --auto-update <auto|notify|off>      Background updater mode",
      "  --channel <release|main>             Update channel",
      "  --repo <url|default>                 Override git repo URL ('default'/'none'/'clear'/'reset' resets)",
      "  --spill <on|off>                     Save >inline-limit tool outputs to private spill cache (default on)",
      "  --node-path <auto|node|path>         Pin Node.js >=22 executable in MCP settings (default: auto)",
      "  --reset                              (config) Clear persisted preferences in cline-fast.json & config.json",
      "  --rules                              Include routing rules with mcp-config",
      "  --bin-shim                           Install 'cline-fast' and 'cline-fast-mcp' shims on PATH",
      "  --bin-shim-dir <dir>                 Directory for CLI shims (implies --bin-shim)",
      "  --json                               Output JSON where supported",
      "  -h, --help                           Show help",
      "",
    ].join("\n"),
  );
}

async function assertNoSymlinkUnderRoot(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  try {
    const rootStat = await fs.lstat(resolvedRoot);
    if (rootStat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symbolic link: ${resolvedRoot}`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Refusing to write outside target directory '${resolvedRoot}': ${resolvedTarget}`);
  }
  let cur = resolvedRoot;
  for (const seg of rel.split(path.sep)) {
    if (!seg || seg === ".") continue;
    cur = path.join(cur, seg);
    try {
      const st = await fs.lstat(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to write through symbolic link: ${cur}`);
      }
    } catch (err) {
      if (err?.code === "ENOENT") break;
      throw err;
    }
  }
}

async function copyRuntimeFilesAtomically(srcRoot, dstRoot) {
  const canonSrc = path.resolve(srcRoot);
  const canonDst = path.resolve(dstRoot);
  if (canonSrc === canonDst) return;

  for (const rel of RUNTIME_FILES) {
    const src = path.join(canonSrc, rel);
    if (!fsSync.existsSync(src)) {
      throw new Error(`Missing required source file: ${src}. Run 'npm run build' first.`);
    }
  }

  const copyList = [
    ...RUNTIME_FILES.filter((f) => f !== "package.json"),
    ...OPTIONAL_FILES.filter((f) => fsSync.existsSync(path.join(canonSrc, f))),
    "package.json",
  ];

  for (const rel of copyList) {
    await assertNoSymlinkUnderRoot(canonSrc, path.join(canonSrc, rel));
    await assertNoSymlinkUnderRoot(canonDst, path.join(canonDst, rel));
  }
  await fs.mkdir(canonDst, { recursive: true });

  for (const rel of copyList) {
    const src = path.join(canonSrc, rel);
    const dst = path.join(canonDst, rel);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.tmp.${process.pid}.${++tmpSeq}`;
    await fs.copyFile(src, tmp);
    try {
      await fs.rename(tmp, dst);
    } catch {
      try {
        await assertNoSymlinkUnderRoot(canonDst, dst);
        await fs.copyFile(tmp, dst);
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    }
  }
}

function inspectToolsEnvOverride(env = process.env, platform = process.platform) {
  let foundKey = null;
  let foundVal = undefined;
  if (platform === "win32") {
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === "CLINE_FAST_TOOLS") {
        foundKey = k;
        foundVal = v;
      }
    }
  } else if (Object.hasOwn(env, "CLINE_FAST_TOOLS")) {
    foundKey = "CLINE_FAST_TOOLS";
    foundVal = env.CLINE_FAST_TOOLS;
  }
  if (foundKey === null || typeof foundVal !== "string") return null;
  const trimmed = foundVal.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(",").map((s) => s.trim());
  const validSet = new Set(ALL_TOOLS);
  if (parts.length === 0 || parts.some((p) => p.length === 0 || !validSet.has(p))) {
    return { key: foundKey, value: trimmed };
  }
  return null;
}

function buildEffectiveToolsArray(rawTools) {
  if (!rawTools || rawTools === "all") return undefined;
  const list = rawTools.split(",").map((s) => s.trim()).filter(Boolean);
  const invalid = list.filter((t) => !ALL_TOOLS.includes(t));
  if (invalid.length > 0) {
    throw new Error(`Unknown tool(s): ${invalid.join(", ")}. Valid: ${ALL_TOOLS.join(", ")}`);
  }
  return list;
}

function updateUserProfileConfig(opts, env = process.env) {
  const cfgPath = getClineFastConfigPath(env);
  const existing = readJsonSafe(cfgPath);
  const hasExisting = Boolean(existing && typeof existing === "object" && !Array.isArray(existing));
  const next = hasExisting ? { ...existing } : {};

  const targetContextProfile = opts.contextProfile || opts.profile || "ollama-64k";
  if (!hasExisting || opts.contextProfileExplicit || opts.profileExplicit) {
    next.contextProfile = targetContextProfile;
    next.profile = targetContextProfile;
    if (targetContextProfile === "ollama-64k") {
      if (opts.maxBytes === null) next.maxBytes = 8000;
      if (opts.schemaCompat === null) next.schemaCompat = "minimal";
    } else if (targetContextProfile === "ollama-96k") {
      if (opts.maxBytes === null) next.maxBytes = 12000;
      if (opts.schemaCompat === null) next.schemaCompat = "minimal";
    } else {
      if (opts.maxBytes === null) next.maxBytes = 16000;
      if (opts.schemaCompat === null) next.schemaCompat = "standard";
    }
  }
  if (!hasExisting || opts.toolProfileExplicit) {
    next.toolProfile = opts.toolProfile || "full";
    if (opts.toolProfileExplicit && opts.tools === null) {
      delete next.tools;
    }
  }
  if (opts.maxBytes !== null) next.maxBytes = opts.maxBytes;
  if (opts.schemaCompat !== null) next.schemaCompat = opts.schemaCompat;
  if (opts.codeMode !== null) next.codeMode = opts.codeMode;
  if (opts.tools !== null) {
    if (opts.tools === "all") {
      delete next.tools;
    } else {
      next.tools = buildEffectiveToolsArray(opts.tools);
    }
  }

  writeJsonAtomicallySync(cfgPath, next);
  return { cfgPath, config: next };
}

function resolveEffectiveNodePathSettings(
  explicitOverride = "",
  env = process.env,
  existingCommand = null,
) {
  const explicit = parseNodePathPreference(explicitOverride, env);
  const rawEnv = getEnvValueCaseAware(env, "CLINE_FAST_NODE_PATH", process.platform);
  const envTrimmed = typeof rawEnv === "string" ? rawEnv.trim() : "";
  const envParsed = envTrimmed ? parseNodePathPreference(envTrimmed, env) : "";
  const invalidEnvOverride =
    envTrimmed && !envParsed
      ? { key: "CLINE_FAST_NODE_PATH", value: envTrimmed }
      : null;

  const cfgPath = path.join(getUpdaterCacheDir(env), "config.json");
  const cfg = readJsonSafe(cfgPath) || {};
  const saved = parseNodePathPreference(cfg.nodePath, env);
  const preference = explicit || envParsed || saved || "auto";
  const resolved = resolveNodeCommandForPlugin({
    modeOrPath: preference,
    explicit,
    envValue: envParsed,
    saved,
    env,
    existingCommand,
  });

  return {
    preference,
    command: resolved.command,
    source: resolved.source,
    saved: saved || null,
    envOverride: envParsed ? "CLINE_FAST_NODE_PATH" : null,
    invalidEnvOverride,
  };
}

async function resolveWindowsPs1NodeExecutable(explicitNodePath = "", env = process.env) {
  const info = resolveEffectiveNodePathSettings(explicitNodePath, env);
  return info.command && info.command !== "node" ? info.command : null;
}

function extractMcpEntryCommand(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (entry.transport && typeof entry.transport === "object" && typeof entry.transport.command === "string") {
    return entry.transport.command;
  }
  return typeof entry.command === "string" ? entry.command : null;
}

function buildMcpServerEntry(serverEntryPath, opts = {}, env = process.env, existingCommand = null) {
  const ctxProfile = opts.contextProfile || opts.profile || "ollama-64k";
  const args = [serverEntryPath, "--context-profile", ctxProfile];
  if (opts.tools && opts.tools !== "all") {
    args.push("--tools", opts.tools);
  } else if (opts.toolProfile && opts.toolProfile !== "full") {
    args.push("--profile", opts.toolProfile);
  }
  if (opts.schemaCompat) {
    args.push("--schema-compat", opts.schemaCompat);
  }
  if (opts.maxBytes !== null && opts.maxBytes !== undefined) {
    args.push("--max-bytes", String(opts.maxBytes));
  }
  if (opts.codeMode === true) {
    args.push("--code-mode");
  } else if (opts.codeMode === false) {
    args.push("--no-code-mode");
  }
  const nodeResolved = resolveEffectiveNodePathSettings(
    opts.nodePath || "",
    env,
    existingCommand,
  );
  return {
    transport: {
      type: "stdio",
      command: nodeResolved.command,
      args,
    },
  };
}

function upsertMcpSettings(serverEntryPath, opts, env = process.env) {
  const mcpPath = getMcpSettingsPath(env);
  const existing = readJsonSafe(mcpPath);
  const root =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? { ...existing }
      : {};
  const servers =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? { ...root.mcpServers }
      : {};
  const prevCommand = extractMcpEntryCommand(servers[PLUGIN_NAME]);
  servers[PLUGIN_NAME] = buildMcpServerEntry(serverEntryPath, opts, env, prevCommand);
  root.mcpServers = servers;
  writeJsonAtomicallySync(mcpPath, root);
  return mcpPath;
}

function refreshMcpSettingsNodeCommand(opts = {}, env = process.env) {
  const mcpPath = getMcpSettingsPath(env);
  const existing = readJsonSafe(mcpPath);
  if (
    !existing ||
    typeof existing !== "object" ||
    Array.isArray(existing) ||
    !existing.mcpServers ||
    typeof existing.mcpServers !== "object" ||
    Array.isArray(existing.mcpServers) ||
    !existing.mcpServers[PLUGIN_NAME] ||
    typeof existing.mcpServers[PLUGIN_NAME] !== "object"
  ) {
    return null;
  }
  const entry = existing.mcpServers[PLUGIN_NAME];
  const prevCommand = extractMcpEntryCommand(entry);
  const resolved = resolveEffectiveNodePathSettings(opts.nodePath || "", env, prevCommand);
  if (prevCommand === resolved.command) {
    return { mcpPath, command: resolved.command, updated: false };
  }
  const nextEntry = { ...entry };
  if (nextEntry.transport && typeof nextEntry.transport === "object") {
    nextEntry.transport = { ...nextEntry.transport, command: resolved.command };
  } else {
    nextEntry.command = resolved.command;
  }
  const nextRoot = {
    ...existing,
    mcpServers: {
      ...existing.mcpServers,
      [PLUGIN_NAME]: nextEntry,
    },
  };
  writeJsonAtomicallySync(mcpPath, nextRoot);
  return { mcpPath, command: resolved.command, updated: true };
}

function removeMcpSettingsEntry(env = process.env) {
  const mcpPath = getMcpSettingsPath(env);
  const existing = readJsonSafe(mcpPath);
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) return false;
  if (
    !existing.mcpServers ||
    typeof existing.mcpServers !== "object" ||
    Array.isArray(existing.mcpServers)
  ) {
    return false;
  }
  if (!Object.prototype.hasOwnProperty.call(existing.mcpServers, PLUGIN_NAME)) {
    return false;
  }
  const next = { ...existing, mcpServers: { ...existing.mcpServers } };
  delete next.mcpServers[PLUGIN_NAME];
  writeJsonAtomicallySync(mcpPath, next);
  return true;
}

async function verifyPluginInProcess(pluginRoot) {
  const pluginEntry = path.join(pluginRoot, "dist", "cline-plugin.js");
  const mod = await import(pathToFileURL(pluginEntry).href);
  const plugin = mod?.default;
  if (!plugin || plugin.name !== PLUGIN_NAME || typeof plugin.setup !== "function") {
    throw new Error("Invalid plugin export (missing default plugin or setup()).");
  }
  const tools = [];
  const rules = [];
  const commands = [];
  const api = {
    registerTool: (t) => tools.push(t),
    registerRule: (r) => rules.push(r),
    registerCommand: (c) => commands.push(c),
  };
  await plugin.setup(api, {
    session: { sessionId: "doctor-smoke" },
    workspaceInfo: { rootPath: SOURCE_ROOT },
  });
  const outlineTool = tools.find((t) => t.name === "quick_outline");
  if (outlineTool) {
    const out = await outlineTool.execute({ paths: ["package.json"] });
    if (typeof out !== "string" || !out.includes("Outline: package.json")) {
      throw new Error(`Unexpected quick_outline smoke output: ${JSON.stringify(out)}`);
    }
  } else {
    const searchTool = tools.find((t) => t.name === "batch_search");
    const scriptTool = tools.find((t) => t.name === "run_script");
    if (searchTool) {
      const out = await searchTool.execute({
        queries: [{ type: "glob", pattern: "package.json" }],
      });
      if (typeof out !== "string" || !out.includes("package.json")) {
        throw new Error(`Unexpected batch_search smoke output: ${JSON.stringify(out)}`);
      }
    } else if (scriptTool) {
      const out = await scriptTool.execute({
        code: 'return await fast.listFiles("package.json");',
        cwd: SOURCE_ROOT,
      });
      if (typeof out !== "string" || !out.includes("package.json")) {
        throw new Error(`Unexpected run_script smoke output: ${JSON.stringify(out)}`);
      }
    } else {
      throw new Error("No testable tool was registered during setup().");
    }
  }
  return {
    toolNames: tools.map((t) => t.name),
    ruleCount: rules.length,
    commandNames: commands.map((c) => c.name),
  };
}

async function verifyMcpServerLive(pluginRoot, env = process.env) {
  const serverPath = path.join(pluginRoot, "dist", "mcp-server.mjs");
  const cleanEnv = { ...env };
  const stripKeys = new Set([
    "CLINE_FAST_TOOLS",
    "CLINE_FAST_PROFILE",
    "CLINE_FAST_TOOL_PROFILE",
    "CLINE_FAST_CONTEXT_PROFILE",
  ]);
  for (const key of Object.keys(cleanEnv)) {
    if (process.platform === "win32" ? stripKeys.has(key.toUpperCase()) : stripKeys.has(key)) {
      delete cleanEnv[key];
    }
  }

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverPath], {
      cwd: SOURCE_ROOT,
      env: cleanEnv,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    let buffer = "";
    let listedTools = null;
    let callSent = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("MCP server smoke test timed out."));
    }, 6000);
    timer.unref();

    child.stdout.on("data", (d) => {
      buffer += d.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 2 && !callSent) {
            listedTools = msg?.result?.tools?.map((t) => t.name) ?? [];
            callSent = true;
            const callParams = listedTools.includes("quick_outline")
              ? { name: "quick_outline", arguments: { cwd: SOURCE_ROOT, paths: ["package.json"] } }
              : listedTools.includes("batch_search")
                ? {
                    name: "batch_search",
                    arguments: {
                      cwd: SOURCE_ROOT,
                      queries: [{ type: "glob", pattern: "package.json" }],
                    },
                  }
                : {
                    name: "run_script",
                    arguments: {
                      cwd: SOURCE_ROOT,
                      code: 'return await fast.listFiles("package.json");',
                    },
                  };
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: callParams })}\n`);
            child.stdin.end();
          } else if (msg.id === 3) {
            clearTimeout(timer);
            const text = msg?.result?.content?.[0]?.text ?? "";
            if (!listedTools || listedTools.length < 1 || !text.includes("package.json")) {
              reject(new Error(`Unexpected MCP smoke response (tools=${listedTools?.length ?? 0})`));
              return;
            }
            resolve({ tools: listedTools });
          }
        } catch {
          // Wait for complete JSON line
        }
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!callSent || !listedTools) {
        reject(new Error(`MCP server exited unexpectedly with code ${code}`));
      }
    });

    const reqs = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "cline-fast-doctor", version: "0.4.1" },
        },
      },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ];
    child.stdin.write(reqs.map((r) => JSON.stringify(r)).join("\n") + "\n");
  });
}

function queryClineConfig(cliBin, env = process.env) {
  if (!cliBin) return null;
  const res = spawnSync(cliBin, ["config", "--json"], {
    env,
    encoding: "utf8",
    timeout: 8000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

async function runInstall(opts) {
  checkNodeVersion();
  const targetDir = getGlobalPluginDir(opts.project);
  const { cfgPath, config } = updateUserProfileConfig(opts);
  const effectiveProfile = config.contextProfile || config.profile || opts.contextProfile;
  const effectiveToolProfile = config.toolProfile || opts.toolProfile || "full";

  const installPlugin = opts.mode === "plugin" || opts.mode === "both";
  const installMcp = opts.mode === "mcp" || opts.mode === "both";
  const cliBin = findClineCliBinary();

  let pluginInstallMethod = "not-installed";
  let installedPluginPath = targetDir;

  await copyRuntimeFilesAtomically(SOURCE_ROOT, targetDir);
  await fs.rm(path.join(targetDir, "dist", "cline-plugin.mjs"), { force: true }).catch(() => {});

  if (installPlugin) {
    pluginInstallMethod = "cline-plugins-dir";
  }

  let mcpSettingsPath = null;
  let rulesPath = null;
  if (installMcp) {
    const serverPath = path.join(targetDir, "dist", "mcp-server.mjs");
    mcpSettingsPath = upsertMcpSettings(serverPath, {
      ...opts,
      contextProfile: effectiveProfile,
      profile: effectiveProfile,
      toolProfile: effectiveToolProfile,
    });
    const srcRules = path.join(targetDir, "rules", "cline-fast.md");
    rulesPath = getGlobalRulesPath();
    await fs.mkdir(path.dirname(rulesPath), { recursive: true });
    await fs.copyFile(srcRules, rulesPath);
  }

  if (opts.spill !== null || opts.repoUrl || opts.clearRepoUrl || opts.nodePath) {
    const updaterCfgPath = path.join(getUpdaterCacheDir(), "config.json");
    const updaterCfg = readJsonSafe(updaterCfgPath) || {};
    if (opts.spill !== null) updaterCfg.spill = opts.spill;
    if (opts.repoUrl) updaterCfg.repoUrl = opts.repoUrl;
    if (opts.clearRepoUrl) delete updaterCfg.repoUrl;
    if (opts.nodePath) updaterCfg.nodePath = opts.nodePath;
    writeJsonAtomicallySync(updaterCfgPath, updaterCfg);
  }
  const pluginSmoke = await verifyPluginInProcess(targetDir);
  const mcpSmoke = await verifyMcpServerLive(targetDir);

  let binShimResult = null;
  if (opts.binShim || opts.binShimDir) {
    binShimResult = await installBinShims(targetDir, opts);
  }
  const binShimStatuses =
    opts.project && !opts.binShimDir
      ? []
      : await collectBinShimStatuses(targetDir, opts.binShimDir || "");
  if (
    binShimResult?.attempted &&
    binShimStatuses.some((b) => b.status === "broken")
  ) {
    throw new Error("Post-install bin shim health check failed.");
  }

  let clineConfigStatus = null;
  if (cliBin) {
    const cfg = queryClineConfig(cliBin);
    if (cfg) {
      const pluginEntry = Array.isArray(cfg.plugins)
        ? cfg.plugins.find(
            (p) =>
              p.name === PLUGIN_NAME ||
              p.id === PLUGIN_NAME ||
              (typeof p.path === "string" && p.path.includes("cline-fast")),
          )
        : null;
      const mcpEntry = Array.isArray(cfg.mcp)
        ? cfg.mcp.find((m) => m.name === PLUGIN_NAME || m.id === PLUGIN_NAME)
        : null;
      clineConfigStatus = { pluginEntry, mcpEntry };
    }
  }

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          mode: opts.mode,
          profile: effectiveProfile,
          contextProfile: effectiveProfile,
          toolProfile: effectiveToolProfile,
          configPath: cfgPath,
          installedPluginPath,
          pluginInstallMethod,
          mcpSettingsPath,
          rulesPath,
          pluginSmoke,
          mcpSmoke,
          binShimResult,
          binShims: binShimStatuses,
          clineConfigStatus,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  console.log(
    `Installed cline-fast (${opts.mode} mode, contextProfile: ${effectiveProfile}, toolProfile: ${effectiveToolProfile})`,
  );
  console.log(`- Config: ${cfgPath}`);
  console.log(`- Runtime files: ${installedPluginPath}`);
  if (installPlugin) {
    console.log(`- Plugin registration: ${pluginInstallMethod}`);
  }
  if (mcpSettingsPath) {
    console.log(`- MCP settings updated: ${mcpSettingsPath}`);
  }
  if (rulesPath) {
    console.log(`- Routing rules copied: ${rulesPath}`);
  }
  console.log(
    `- Live smoke checks: plugin OK (${pluginSmoke.toolNames.length} tools, ${pluginSmoke.commandNames.length} commands), MCP OK (${mcpSmoke.tools.length} tools)`,
  );
  if (opts.mode === "both") {
    console.log(
      "Note: Both plugin and MCP server are configured. To avoid duplicate tools in Cline, disable one if your Cline Desktop version loads both.",
    );
  }
  for (const shimDirReport of binShimStatuses) {
    if (shimDirReport.status === "ok") {
      console.log(
        `- Bin shims: OK (${shimDirReport.okEntries.map((e) => e.fileName).join(", ")} in ${shimDirReport.binDir})`,
      );
    }
  }
  if (clineConfigStatus?.pluginEntry) {
    const pe = clineConfigStatus.pluginEntry;
    console.log(
      `- Cline CLI discovery: plugin visible (enabled=${pe.enabled}${pe.loadError ? `, loadError=${pe.loadError}` : ""})`,
    );
  }
}

async function runUninstall(opts) {
  const mode = opts.modeExplicit ? opts.mode : "all";
  const removePlugin = mode === "plugin" || mode === "both" || mode === "all";
  const removeMcp = mode === "mcp" || mode === "both" || mode === "all";
  const cliBin = findClineCliBinary();

  const targetDir = getGlobalPluginDir(opts.project);
  const matchingShims = await findMatchingBinShims(targetDir, opts.binShimDir);

  const actions = [];
  if (removePlugin) {
    if (cliBin) {
      const cliArgs = ["plugin", "uninstall", PLUGIN_NAME];
      const res = spawnSync(cliBin, cliArgs, {
        env: process.env,
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true,
      });
      if (!res.error && res.status === 0) {
        actions.push(`Ran '${cliBin} plugin uninstall ${PLUGIN_NAME}'`);
      }
    }
    if (fsSync.existsSync(targetDir)) {
      await fs.rm(targetDir, { recursive: true, force: true });
      actions.push(`Removed ${targetDir}`);
    }
    if (matchingShims.length > 0) {
      const removedByDir = new Map();
      for (const shim of matchingShims) {
        try {
          await fs.unlink(shim.shimPath);
          const list = removedByDir.get(shim.binDir) || [];
          list.push(shim.fileName);
          removedByDir.set(shim.binDir, list);
        } catch (err) {
          if (err?.code !== "ENOENT") {
            throw err;
          }
        }
      }
      for (const [dir, names] of removedByDir) {
        actions.push(`Removed bin shim(s) from ${dir}: ${names.join(", ")}`);
      }
    }
  }

  if (removeMcp) {
    if (removeMcpSettingsEntry()) {
      actions.push(`Removed '${PLUGIN_NAME}' from ${getMcpSettingsPath()}`);
    }
    const rulesPath = getGlobalRulesPath();
    if (fsSync.existsSync(rulesPath)) {
      await fs.rm(rulesPath, { force: true });
      actions.push(`Removed ${rulesPath}`);
    }
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, actions }, null, 2)}\n`);
    return;
  }
  if (actions.length === 0) {
    console.log("Nothing to uninstall (cline-fast was not installed).");
  } else {
    for (const a of actions) console.log(`- ${a}`);
  }
}

async function runConfig(opts) {
  const cfgPath = getClineFastConfigPath();
  const updaterCfgPath = path.join(getUpdaterCacheDir(), "config.json");
  let updaterCfg = readJsonSafe(updaterCfgPath) || {};
  let currentProfileCfg;

  if (opts.reset) {
    const existingProfile = readJsonSafe(cfgPath);
    const nextProfile =
      existingProfile && typeof existingProfile === "object" && !Array.isArray(existingProfile)
        ? { ...existingProfile }
        : {};
    for (const k of PROFILE_CONFIG_PREFERENCE_KEYS) {
      delete nextProfile[k];
    }
    writeJsonAtomicallySync(cfgPath, nextProfile);
    currentProfileCfg = nextProfile;

    const nextUpdater =
      updaterCfg && typeof updaterCfg === "object" && !Array.isArray(updaterCfg)
        ? { ...updaterCfg }
        : {};
    for (const k of UPDATER_CONFIG_PREFERENCE_KEYS) {
      delete nextUpdater[k];
    }
    writeJsonAtomicallySync(updaterCfgPath, nextUpdater);
    updaterCfg = nextUpdater;
  } else {
    const hasProfileChange =
      opts.contextProfileExplicit ||
      opts.profileExplicit ||
      opts.toolProfileExplicit ||
      opts.maxBytes !== null ||
      opts.schemaCompat !== null ||
      opts.codeMode !== null ||
      opts.tools !== null;
    const hasUpdaterChange =
      opts.autoUpdate !== null ||
      opts.channel !== null ||
      Boolean(opts.repoUrl) ||
      opts.clearRepoUrl ||
      opts.spill !== null ||
      Boolean(opts.nodePath);

    let cfgResult = null;
    if (hasProfileChange) {
      cfgResult = updateUserProfileConfig(opts);
    }

    if (hasUpdaterChange) {
      if (opts.autoUpdate !== null) updaterCfg.autoUpdate = opts.autoUpdate;
      if (opts.channel !== null) updaterCfg.channel = opts.channel;
      if (opts.repoUrl) updaterCfg.repoUrl = opts.repoUrl;
      if (opts.clearRepoUrl) delete updaterCfg.repoUrl;
      if (opts.spill !== null) updaterCfg.spill = opts.spill;
      if (opts.nodePath) updaterCfg.nodePath = opts.nodePath;
      writeJsonAtomicallySync(updaterCfgPath, updaterCfg);
    }

    currentProfileCfg =
      cfgResult?.config ?? (readJsonSafe(cfgPath) || { contextProfile: "ollama-64k", toolProfile: "full" });
  }

  let refreshedMcp = null;
  if (opts.nodePath || opts.reset) {
    refreshedMcp = refreshMcpSettingsNodeCommand(opts);
  }

  const effectiveRepoUrl =
    process.env.CLINE_FAST_REPO?.trim() || updaterCfg.repoUrl || DEFAULT_REPO_URL;
  const rawEnvSpill = process.env.CLINE_FAST_SPILL?.trim() || "";
  const effectiveSpill = rawEnvSpill
    ? !SPILL_DISABLED_VALUES.has(rawEnvSpill.toLowerCase())
    : (parseSpillConfigValue(updaterCfg.spill) ?? true);
  const effectiveNodePath = resolveEffectiveNodePathSettings(opts.nodePath || "");
  const invalidToolsEnv = inspectToolsEnvOverride(process.env);
  const invalidEnvOverrides = {};
  if (effectiveNodePath.invalidEnvOverride) {
    invalidEnvOverrides.nodePath = effectiveNodePath.invalidEnvOverride;
  }
  if (invalidToolsEnv) {
    invalidEnvOverrides.tools = invalidToolsEnv;
  }

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          configPath: cfgPath,
          profileConfig: currentProfileCfg,
          updaterConfigPath: updaterCfgPath,
          updaterConfig: updaterCfg,
          effective: {
            contextProfile:
              currentProfileCfg.contextProfile || currentProfileCfg.profile || "ollama-64k",
            toolProfile: currentProfileCfg.toolProfile || "full",
            repoUrl: effectiveRepoUrl,
            spill: effectiveSpill,
            nodePath: effectiveNodePath,
            ...(refreshedMcp ? { mcpSettingsRefreshed: refreshedMcp } : {}),
          },
          ...(Object.keys(invalidEnvOverrides).length > 0 ? { invalidEnvOverrides } : {}),
          ...(opts.reset ? { reset: true } : {}),
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  console.log(`Profile config (${cfgPath}):`);
  console.log(JSON.stringify(currentProfileCfg, null, 2));
  console.log(`Updater config (${updaterCfgPath}):`);
  console.log(JSON.stringify(updaterCfg, null, 2));
  console.log(
    `Effective settings: repoUrl=${effectiveRepoUrl}, spill=${effectiveSpill ? "on" : "off"}, nodePath=${effectiveNodePath.preference} -> ${effectiveNodePath.command}`,
  );
  if (effectiveNodePath.invalidEnvOverride) {
    console.warn(
      `Warning: ignoring invalid ${effectiveNodePath.invalidEnvOverride.key}='${effectiveNodePath.invalidEnvOverride.value}'.`,
    );
  }
  if (invalidToolsEnv) {
    const compactBadTools = invalidToolsEnv.value.replace(/\s+/g, " ").slice(0, 80);
    console.warn(
      `Warning: CLINE_FAST_TOOLS="${compactBadTools}" is invalid (expected comma-separated names from: ${ALL_TOOLS.join(", ")}); unset or fix it before launching the host MCP server.`,
    );
  }
  if (refreshedMcp?.updated) {
    console.log(`Updated MCP settings command in ${refreshedMcp.mcpPath} -> ${refreshedMcp.command}`);
  }
  if (opts.reset) {
    console.log("Reset persisted preferences in cline-fast.json and config.json.");
  }
}

function runMcpConfig(opts) {
  const installedServer = path.join(getGlobalPluginDir(null), "dist", "mcp-server.mjs");
  const serverPath = fsSync.existsSync(installedServer)
    ? installedServer
    : path.join(SOURCE_ROOT, "dist", "mcp-server.mjs");

  const entry = buildMcpServerEntry(serverPath, opts, process.env);
  const clineDesktopSnippet = {
    mcpServers: {
      [PLUGIN_NAME]: entry,
    },
  };
  const standardSnippet = {
    mcpServers: {
      [PLUGIN_NAME]: {
        command: entry.transport.command,
        args: entry.transport.args,
      },
    },
  };

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify({ clineDesktop: clineDesktopSnippet, standardMcp: standardSnippet }, null, 2)}\n`,
    );
    return;
  }

  console.log("## Cline Desktop (`~/.cline/data/settings/cline_mcp_settings.json`):");
  console.log(JSON.stringify(clineDesktopSnippet, null, 2));
  console.log("\n## Standard MCP Host (VS Code Cline / generic stdio):");
  console.log(JSON.stringify(standardSnippet, null, 2));
  if (opts.rules) {
    const rulesPath = path.join(SOURCE_ROOT, "rules", "cline-fast.md");
    if (fsSync.existsSync(rulesPath)) {
      console.log("\n## Routing Rules:\n");
      console.log(fsSync.readFileSync(rulesPath, "utf8"));
    }
  }
}

async function runDoctor(opts) {
  const major = Number.parseInt(process.versions.node.split(".")[0] || "0", 10);
  const nodeOk = major >= 22;
  const rgAvailable = hasCommand("rg");
  const cliBin = findClineCliBinary();
  const targetDir = getGlobalPluginDir(opts.project);
  const activeRoot = fsSync.existsSync(path.join(targetDir, "dist", "cline-plugin.js"))
    ? targetDir
    : SOURCE_ROOT;

  let pluginCheck = { ok: false, error: "" };
  try {
    pluginCheck = { ok: true, ...(await verifyPluginInProcess(activeRoot)) };
  } catch (err) {
    pluginCheck = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  let mcpCheck = { ok: false, error: "" };
  try {
    mcpCheck = { ok: true, ...(await verifyMcpServerLive(activeRoot)) };
  } catch (err) {
    mcpCheck = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const clineConfig = cliBin ? queryClineConfig(cliBin) : null;
  const clinePlugin = Array.isArray(clineConfig?.plugins)
    ? clineConfig.plugins.find(
        (p) =>
          p.name === PLUGIN_NAME ||
          p.id === PLUGIN_NAME ||
          (typeof p.path === "string" && p.path.includes("cline-fast")),
      ) ?? null
    : null;
  const clineMcp = Array.isArray(clineConfig?.mcp)
    ? clineConfig.mcp.find((m) => m.name === PLUGIN_NAME || m.id === PLUGIN_NAME) ?? null
    : null;

  const mcpSettingsPath = getMcpSettingsPath();
  const mcpSettings = readJsonSafe(mcpSettingsPath);
  const configuredMcpEntry = mcpSettings?.mcpServers?.[PLUGIN_NAME];
  const hasMcpEntry = Boolean(configuredMcpEntry);
  const configuredMcpCommand = extractMcpEntryCommand(configuredMcpEntry);
  const nodePathInfo = resolveEffectiveNodePathSettings("", process.env, configuredMcpCommand);
  const invalidToolsEnv = inspectToolsEnvOverride(process.env);
  const invalidEnvOverrides = {};
  if (nodePathInfo.invalidEnvOverride) {
    invalidEnvOverrides.nodePath = nodePathInfo.invalidEnvOverride;
  }
  if (invalidToolsEnv) {
    invalidEnvOverrides.tools = invalidToolsEnv;
  }
  const bareNodeMcpHint =
    configuredMcpCommand === "node" && (nodePathInfo.preference || "auto") === "auto";
  const profileCfg = readJsonSafe(getClineFastConfigPath());
  const spillCache = await inspectSpillCache();
  const binShims =
    opts.project && !opts.binShimDir
      ? []
      : await collectBinShimStatuses(targetDir, opts.binShimDir || "");
  const hasBrokenBinShims = binShims.some((b) => b.status === "broken");

  const report = {
    ok:
      nodeOk &&
      pluginCheck.ok &&
      mcpCheck.ok &&
      !hasBrokenBinShims &&
      !(clinePlugin?.loadError),
    node: { version: process.version, ok: nodeOk },
    nodePath: {
      ...nodePathInfo,
      configuredMcpCommand,
      bareNodeMcpHint,
    },
    ...(Object.keys(invalidEnvOverrides).length > 0 ? { invalidEnvOverrides } : {}),
    ripgrep: { available: rgAvailable },
    clineCli: { binary: cliBin },
    activeRoot,
    installedAtTarget: fsSync.existsSync(path.join(targetDir, "package.json")),
    pluginCheck,
    mcpCheck,
    spillCache,
    binShims,
    clineDiscovery: { plugin: clinePlugin, mcp: clineMcp },
    mcpSettingsHasEntry: hasMcpEntry,
    profileConfig: profileCfg ?? { contextProfile: "ollama-64k (default)", toolProfile: "full (default)" },
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(`cline-fast doctor (${activeRoot})`);
    console.log(`- Node.js: ${process.version} (${nodeOk ? "PASS" : "FAIL - need >=22"})`);
    console.log(`- ripgrep (rg): ${rgAvailable ? "available" : "missing (Node.js fallback active)"}`);
    console.log(`- Cline CLI: ${cliBin ?? "not found"}`);
    console.log(
      `- Native plugin smoke: ${pluginCheck.ok ? `PASS (${pluginCheck.toolNames.length} tools)` : `FAIL: ${pluginCheck.error}`}`,
    );
    console.log(
      `- MCP stdio smoke: ${mcpCheck.ok ? `PASS (${mcpCheck.tools.length} tools)` : `FAIL: ${mcpCheck.error}`}`,
    );
    if (clinePlugin) {
      console.log(
        `- Cline plugin discovery: ${clinePlugin.loadError ? `FAIL (${clinePlugin.loadError})` : `PASS (enabled=${clinePlugin.enabled})`}`,
      );
    } else if (cliBin) {
      console.log("- Cline plugin discovery: not registered in cline config");
    }
    console.log(`- cline_mcp_settings.json entry: ${hasMcpEntry ? "present" : "absent"}`);
    console.log(
      `- Node.js launcher pin (--node-path): ${nodePathInfo.preference} -> ${nodePathInfo.command} (${nodePathInfo.source})`,
    );
    if (nodePathInfo.invalidEnvOverride) {
      const compactBadNode = nodePathInfo.invalidEnvOverride.value.replace(/\s+/g, " ").slice(0, 80);
      console.warn(
        `      Warning: ignoring invalid ${nodePathInfo.invalidEnvOverride.key}='${compactBadNode}'.`,
      );
    }
    if (invalidToolsEnv) {
      const compactBadTools = invalidToolsEnv.value.replace(/\s+/g, " ").slice(0, 80);
      console.warn(
        `      Warning: CLINE_FAST_TOOLS="${compactBadTools}" is invalid (expected comma-separated names from: ${ALL_TOOLS.join(", ")}); unset or fix it before launching the host MCP server.`,
      );
    }
    if (bareNodeMcpHint) {
      console.log(
        `      Hint: cline_mcp_settings.json uses bare "node"; run 'node "${path.join(activeRoot, "scripts", "install.mjs")}" config --node-path auto' so GUI hosts without shell PATH can launch cline-fast.`,
      );
    }
    const sc = report.spillCache;
    if (sc) {
      const spillParts = [];
      if (sc.source === "config" && !sc.enabled) {
        spillParts.push("config.json");
      }
      const countLabel = sc.truncatedScan ? `${sc.fileCount}+` : `${sc.fileCount}`;
      const fileWord = sc.fileCount === 1 ? "file" : "files";
      if (sc.fileCount > 0) {
        spillParts.push(`${countLabel} ${fileWord}, ${formatByteSize(sc.totalBytes)}`);
      } else {
        spillParts.push("0 files");
      }
      if (sc.expiredCount > 0) {
        spillParts.push(`${sc.expiredCount} expired >24h`);
      }
      if (sc.orphanedStagingCount > 0) {
        spillParts.push(`${sc.orphanedStagingCount} orphaned staging dir(s)`);
      }
      if (sc.unsafePath) {
        spillParts.push("unsafe/symlink cache path skipped");
      }
      const spillEnvTag = sc.source === "env" ? " [env: CLINE_FAST_SPILL]" : "";
      console.log(
        `- Spill cache: ${sc.enabled ? "on" : "off"} (${spillParts.join("; ")})${spillEnvTag}`,
      );
    }
    for (const shimDirReport of binShims) {
      if (shimDirReport.status === "none") {
        const foreignNote =
          shimDirReport.foreign.length > 0
            ? ` (non-cline-fast present: ${shimDirReport.foreign.map((f) => f.fileName).join(", ")})`
            : "";
        console.log(`- Bin shims: none in ${shimDirReport.binDir}${foreignNote}`);
        continue;
      }
      if (shimDirReport.status === "broken") {
        const brokenNames = shimDirReport.broken.map((e) => e.fileName).join(", ");
        const okPart =
          shimDirReport.okEntries.length > 0
            ? `; OK: ${shimDirReport.okEntries.map((e) => e.fileName).join(", ")}`
            : "";
        console.log(
          `- Bin shims: BROKEN (${brokenNames} in ${shimDirReport.binDir}${okPart})`,
        );
        continue;
      }
      const okNames = shimDirReport.okEntries.map((e) => e.fileName).join(", ");
      const targetSuffix =
        shimDirReport.otherTargets.length > 0
          ? ` -> ${shimDirReport.otherTargets.join(", ")}`
          : "";
      const foreignSuffix =
        shimDirReport.foreign.length > 0
          ? `; non-cline-fast skipped: ${shimDirReport.foreign.map((f) => f.fileName).join(", ")}`
          : "";
      console.log(
        `- Bin shims: OK (${okNames} in ${shimDirReport.binDir}${targetSuffix}${foreignSuffix})`,
      );
    }
    console.log(`- Profile config: ${JSON.stringify(report.profileConfig)}`);
  }

  if (!report.ok) {
    process.exitCode = 1;
  }
}

async function runUpdate(opts) {
  const targetDir = getGlobalPluginDir(opts.project);
  if (opts.nodePath) {
    const updaterCfgPath = path.join(getUpdaterCacheDir(), "config.json");
    const updaterCfg = readJsonSafe(updaterCfgPath) || {};
    updaterCfg.nodePath = opts.nodePath;
    writeJsonAtomicallySync(updaterCfgPath, updaterCfg);
  }
  const updaterPath = fsSync.existsSync(path.join(targetDir, "dist", "updater.mjs"))
    ? path.join(targetDir, "dist", "updater.mjs")
    : path.join(SOURCE_ROOT, "dist", "updater.mjs");
  const args = [updaterPath, "--plugin-dir", targetDir];
  if (opts.check) args.push("--check");
  if (opts.force) args.push("--force");
  if (opts.json) args.push("--json");
  if (opts.channel) args.push("--channel", opts.channel);
  if (opts.repoUrl) args.push("--repo", opts.repoUrl);
  else if (opts.clearRepoUrl) args.push("--repo", DEFAULT_REPO_URL);
  if (opts.skipVersion) args.push("--skip-version", opts.skipVersion);
  if (opts.clearSkip) args.push("--clear-skip");

  const res = spawnSync(process.execPath, args, {
    env: process.env,
    stdio: "inherit",
    windowsHide: true,
  });
  process.exitCode = res.status ?? 1;
  if (!opts.check && (res.status ?? 1) === 0 && !opts.skipVersion && !opts.clearSkip) {
    if (opts.nodePath) {
      refreshMcpSettingsNodeCommand(opts);
    }
    if (opts.binShim || opts.binShimDir) {
      await installBinShims(targetDir, opts);
    } else if (!(opts.project && !opts.binShimDir) && process.platform !== "win32") {
      const matchingShims = await findMatchingBinShims(targetDir);
      for (const shim of matchingShims) {
        if (shim.kind === "symlink" && shim.status === "broken" && shim.targetPath) {
          const targetStat = await statSafe(shim.targetPath);
          if (targetStat?.isFile() && (targetStat.mode & 0o111) === 0) {
            await fs.chmod(shim.targetPath, 0o755);
          }
        }
      }
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help || opts.subcommand === "help") {
    printHelp();
    return;
  }
  if (opts.subcommand === "install") await runInstall(opts);
  else if (opts.subcommand === "uninstall") await runUninstall(opts);
  else if (opts.subcommand === "config") await runConfig(opts);
  else if (opts.subcommand === "mcp-config") runMcpConfig(opts);
  else if (opts.subcommand === "doctor" || opts.subcommand === "status") await runDoctor(opts);
  else if (opts.subcommand === "update") await runUpdate(opts);
  else {
    throw new Error(`Unknown command '${opts.subcommand}'. Run with --help for usage.`);
  }
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return (
      toComparePath(fsSync.realpathSync(entry)) ===
      toComparePath(fsSync.realpathSync(selfPath))
    );
  } catch {
    return toComparePath(path.resolve(entry)) === toComparePath(selfPath);
  }
}

export {
  assertNoSymlinkUnderRoot,
  assertValidExplicitNodePath,
  buildMcpServerEntry,
  getDefaultBinShimDirs,
  inspectBinShim,
  inspectToolsEnvOverride,
  isInsideNodeModules,
  isPowerShellExecutionPolicyPermissive,
  parseNodePathPreference,
  parseShimWrapper,
  renderPosixShimWrapper,
  renderWindowsCmdShim,
  renderWindowsPs1Shim,
  resolveNodeCommandForPlugin,
  shouldWriteWindowsPs1Shim,
  writeFileAtomicallyAsync as writeFileAtomically,
};

if (isDirectExecution()) {
  main().catch((err) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
