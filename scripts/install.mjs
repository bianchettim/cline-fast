#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fsSync, { promises as fs } from "node:fs";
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
const ALL_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
  "run_script",
];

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

function getHomeDir(env = process.env) {
  if (process.platform === "win32") {
    const up = env.USERPROFILE?.trim();
    if (up) return up;
    const driveHome =
      env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}`.trim() : "";
    if (driveHome) return driveHome;
    return env.HOME?.trim() || os.homedir();
  }
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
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

async function isDirSafe(p) {
  const st = await statSafe(p);
  return Boolean(st?.isDirectory());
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

function expandHomePrefix(rawPath, env = process.env) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  const home = getHomeDir(env);
  if (trimmed === "~") return home;
  if (
    trimmed.startsWith("~/") ||
    (process.platform === "win32" && trimmed.startsWith("~\\"))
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

function getBinShimFileName(baseName) {
  return process.platform === "win32" ? `${baseName}.cmd` : baseName;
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

async function inspectBinShim(binDir, spec) {
  const fileName = getBinShimFileName(spec.name);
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

    if (process.platform === "win32") {
      await writeFileAtomicallyAsync(existing.shimPath, renderWindowsCmdShim(targetScriptPath));
      installed.push({ name: existing.fileName, path: existing.shimPath, mode: "cmd" });
    } else {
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
      for (const spec of BIN_SHIM_SPECS) {
        const info = await inspectBinShim(dir, spec);
        const pluginCompare = info.pluginDir
          ? await canonicalizeEntryComparePath(info.pluginDir)
          : null;
        entries.push({ ...info, pluginCompare });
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
    for (const spec of BIN_SHIM_SPECS) {
      const info = await inspectBinShim(dir, spec);
      if (!info.owned || !info.pluginDir) continue;
      if ((await canonicalizeEntryComparePath(info.pluginDir)) === targetCompare) {
        matches.push({ ...info, binDir: dir });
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
    profileExplicit: false,
    project: null,
    tools: null,
    schemaCompat: null,
    maxBytes: null,
    codeMode: null,
    autoUpdate: null,
    channel: null,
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

  const nextVal = (flag) => {
    const val = args[idx + 1];
    if (val === undefined || val.startsWith("-")) {
      throw new Error(`Missing value after ${flag}`);
    }
    idx += 1;
    return val;
  };

  for (; idx < args.length; idx++) {
    const a = args[idx];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--yes" || a === "-y") opts.yes = true;
    else if (a === "--check") opts.check = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--rules") opts.rules = true;
    else if (a === "--bin-shim") opts.binShim = true;
    else if (a === "--bin-shim-dir" || a.startsWith("--bin-shim-dir=")) {
      const val = a.startsWith("--bin-shim-dir=")
        ? a.slice("--bin-shim-dir=".length)
        : nextVal("--bin-shim-dir");
      if (!val || !val.trim()) {
        throw new Error("Missing directory path after --bin-shim-dir");
      }
      opts.binShimDir = path.resolve(expandHomePrefix(val));
      opts.binShim = true;
    } else if (a === "--clear-skip") opts.clearSkip = true;
    else if (a === "--mode" || a.startsWith("--mode=")) {
      const val = (a.startsWith("--mode=") ? a.slice(7) : nextVal("--mode")).toLowerCase();
      if (!["plugin", "mcp", "both", "all"].includes(val)) {
        throw new Error(`Invalid --mode '${val}' (expected: plugin | mcp | both).`);
      }
      opts.mode = val;
      opts.modeExplicit = true;
    } else if (a === "--profile" || a.startsWith("--profile=")) {
      const val = (a.startsWith("--profile=") ? a.slice(10) : nextVal("--profile")).toLowerCase();
      if (!["ollama-64k", "ollama-96k", "standard"].includes(val)) {
        throw new Error(`Invalid --profile '${val}' (expected: ollama-64k | ollama-96k | standard).`);
      }
      opts.profile = val;
      opts.profileExplicit = true;
    } else if (a === "--project" || a.startsWith("--project=")) {
      opts.project = a.startsWith("--project=") ? a.slice(10) : nextVal("--project");
    } else if (a === "--tools" || a.startsWith("--tools=")) {
      opts.tools = a.startsWith("--tools=") ? a.slice(8) : nextVal("--tools");
    } else if (a === "--schema-compat" || a.startsWith("--schema-compat=")) {
      const val = (a.startsWith("--schema-compat=")
        ? a.slice(16)
        : nextVal("--schema-compat")).toLowerCase();
      if (!["standard", "minimal"].includes(val)) {
        throw new Error(`Invalid --schema-compat '${val}' (expected: standard | minimal).`);
      }
      opts.schemaCompat = val;
    } else if (a === "--max-bytes" || a.startsWith("--max-bytes=")) {
      const raw = a.startsWith("--max-bytes=") ? a.slice(12) : nextVal("--max-bytes");
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 1000 || n > 32000) {
        throw new Error(`Invalid --max-bytes '${raw}' (expected 1000..32000).`);
      }
      opts.maxBytes = Math.trunc(n);
    } else if (a === "--auto-update" || a.startsWith("--auto-update=")) {
      const val = (a.startsWith("--auto-update=")
        ? a.slice(14)
        : nextVal("--auto-update")).toLowerCase();
      if (!["auto", "notify", "off"].includes(val)) {
        throw new Error(`Invalid --auto-update '${val}' (expected: auto | notify | off).`);
      }
      opts.autoUpdate = val;
    } else if (a === "--channel" || a.startsWith("--channel=")) {
      const val = (a.startsWith("--channel=") ? a.slice(10) : nextVal("--channel")).toLowerCase();
      if (!["release", "main"].includes(val)) {
        throw new Error(`Invalid --channel '${val}' (expected: release | main).`);
      }
      opts.channel = val;
    } else if (a === "--skip-version" || a.startsWith("--skip-version=")) {
      opts.skipVersion = a.startsWith("--skip-version=")
        ? a.slice(15)
        : nextVal("--skip-version");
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
      "  install      Install cline-fast (default: native ClineCore plugin + ollama-64k profile)",
      "  uninstall    Remove cline-fast plugin and/or MCP config entry",
      "  config       Inspect or update cline-fast profile/updater settings",
      "  mcp-config   Print MCP config JSON snippet (and optional rules) for manual setup",
      "  doctor       Run diagnostics & live smoke checks on plugin and MCP server",
      "  status       Alias for doctor",
      "  update       Check for or apply updates from GitHub",
      "",
      "Options:",
      "  --mode <plugin|mcp|both>        Integration mode (default: plugin)",
      "  --profile <ollama-64k|ollama-96k|standard> Preset profile (default: ollama-64k)",
      "  --project <dir>                 Install into <dir>/.cline/plugins/cline-fast",
      "  --tools <list|all>              Comma-separated tool subset or 'all'",
      "  --schema-compat <standard|min>  JSON Schema profile",
      "  --max-bytes <N>                 Max inline output bytes (1000..32000)",
      "  --code-mode | --no-code-mode    Enable or disable Local Code Mode (run_script tool)",
      "  --auto-update <auto|notify|off> Background updater mode",
      "  --channel <release|main>        Update channel",
      "  --rules                         Include routing rules with mcp-config",
      "  --bin-shim                      Install 'cline-fast' and 'cline-fast-mcp' shims on PATH",
      "  --bin-shim-dir <dir>            Directory for CLI shims (implies --bin-shim)",
      "  --json                          Output JSON where supported",
      "  -h, --help                      Show help",
      "",
    ].join("\n"),
  );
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

  await fs.mkdir(canonDst, { recursive: true });
  const copyList = [
    ...RUNTIME_FILES.filter((f) => f !== "package.json"),
    ...OPTIONAL_FILES.filter((f) => fsSync.existsSync(path.join(canonSrc, f))),
    "package.json",
  ];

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
        await fs.copyFile(tmp, dst);
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    }
  }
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

  if (!hasExisting || opts.profileExplicit) {
    next.profile = opts.profile;
    if (opts.profile === "ollama-64k") {
      if (opts.maxBytes === null) next.maxBytes = 8000;
      if (opts.schemaCompat === null) next.schemaCompat = "minimal";
    } else if (opts.profile === "ollama-96k") {
      if (opts.maxBytes === null) next.maxBytes = 12000;
      if (opts.schemaCompat === null) next.schemaCompat = "minimal";
    } else {
      if (opts.maxBytes === null) next.maxBytes = 16000;
      if (opts.schemaCompat === null) next.schemaCompat = "standard";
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

function buildMcpServerEntry(serverEntryPath, opts) {
  const args = [serverEntryPath, "--profile", opts.profile];
  if (opts.tools && opts.tools !== "all") {
    args.push("--tools", opts.tools);
  }
  if (opts.schemaCompat) {
    args.push("--schema-compat", opts.schemaCompat);
  }
  if (opts.maxBytes !== null) {
    args.push("--max-bytes", String(opts.maxBytes));
  }
  if (opts.codeMode === true) {
    args.push("--code-mode");
  } else if (opts.codeMode === false) {
    args.push("--no-code-mode");
  }
  return {
    transport: {
      type: "stdio",
      command: "node",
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
  servers[PLUGIN_NAME] = buildMcpServerEntry(serverEntryPath, opts);
  root.mcpServers = servers;
  writeJsonAtomicallySync(mcpPath, root);
  return mcpPath;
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
    const scriptTool = tools.find((t) => t.name === "run_script");
    if (!scriptTool) {
      throw new Error("Neither quick_outline nor run_script was registered during setup().");
    }
    const out = await scriptTool.execute({
      code: 'return await fast.listFiles("package.json");',
      cwd: SOURCE_ROOT,
    });
    if (typeof out !== "string" || !out.includes("package.json")) {
      throw new Error(`Unexpected run_script smoke output: ${JSON.stringify(out)}`);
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
  delete cleanEnv.CLINE_FAST_TOOLS;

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
          clientInfo: { name: "cline-fast-doctor", version: "0.3.0" },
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
  const effectiveProfile = config.profile || opts.profile;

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
      profile: effectiveProfile,
    });
    const srcRules = path.join(targetDir, "rules", "cline-fast.md");
    rulesPath = getGlobalRulesPath();
    await fs.mkdir(path.dirname(rulesPath), { recursive: true });
    await fs.copyFile(srcRules, rulesPath);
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

  console.log(`Installed cline-fast (${opts.mode} mode, profile: ${effectiveProfile})`);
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
  const hasProfileChange =
    opts.profileExplicit ||
    opts.maxBytes !== null ||
    opts.schemaCompat !== null ||
    opts.codeMode !== null ||
    opts.tools !== null;
  const hasUpdaterChange = opts.autoUpdate !== null || opts.channel !== null;

  let cfgResult = null;
  if (hasProfileChange) {
    cfgResult = updateUserProfileConfig(opts);
  }

  const updaterCfgPath = path.join(getUpdaterCacheDir(), "config.json");
  let updaterCfg = readJsonSafe(updaterCfgPath) || {};
  if (hasUpdaterChange) {
    if (opts.autoUpdate !== null) updaterCfg.autoUpdate = opts.autoUpdate;
    if (opts.channel !== null) updaterCfg.channel = opts.channel;
    writeJsonAtomicallySync(updaterCfgPath, updaterCfg);
  }

  const currentProfileCfg =
    cfgResult?.config ?? (readJsonSafe(getClineFastConfigPath()) || { profile: "ollama-64k" });

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          configPath: getClineFastConfigPath(),
          profileConfig: currentProfileCfg,
          updaterConfigPath: updaterCfgPath,
          updaterConfig: updaterCfg,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  console.log(`Profile config (${getClineFastConfigPath()}):`);
  console.log(JSON.stringify(currentProfileCfg, null, 2));
  console.log(`Updater config (${updaterCfgPath}):`);
  console.log(JSON.stringify(updaterCfg, null, 2));
}

function runMcpConfig(opts) {
  const installedServer = path.join(getGlobalPluginDir(null), "dist", "mcp-server.mjs");
  const serverPath = fsSync.existsSync(installedServer)
    ? installedServer
    : path.join(SOURCE_ROOT, "dist", "mcp-server.mjs");

  const entry = buildMcpServerEntry(serverPath, opts);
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

  const mcpSettings = readJsonSafe(getMcpSettingsPath());
  const hasMcpEntry = Boolean(mcpSettings?.mcpServers?.[PLUGIN_NAME]);
  const profileCfg = readJsonSafe(getClineFastConfigPath());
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
    ripgrep: { available: rgAvailable },
    clineCli: { binary: cliBin },
    activeRoot,
    installedAtTarget: fsSync.existsSync(path.join(targetDir, "package.json")),
    pluginCheck,
    mcpCheck,
    binShims,
    clineDiscovery: { plugin: clinePlugin, mcp: clineMcp },
    mcpSettingsHasEntry: hasMcpEntry,
    profileConfig: profileCfg ?? { profile: "ollama-64k (default)" },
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
  const updaterPath = fsSync.existsSync(path.join(targetDir, "dist", "updater.mjs"))
    ? path.join(targetDir, "dist", "updater.mjs")
    : path.join(SOURCE_ROOT, "dist", "updater.mjs");
  const args = [updaterPath, "--plugin-dir", targetDir];
  if (opts.check) args.push("--check");
  if (opts.force) args.push("--force");
  if (opts.json) args.push("--json");
  if (opts.channel) args.push("--channel", opts.channel);
  if (opts.skipVersion) args.push("--skip-version", opts.skipVersion);
  if (opts.clearSkip) args.push("--clear-skip");

  const res = spawnSync(process.execPath, args, {
    env: process.env,
    stdio: "inherit",
    windowsHide: true,
  });
  process.exitCode = res.status ?? 1;
  if (!opts.check && (res.status ?? 1) === 0 && !opts.skipVersion && !opts.clearSkip) {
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
  getDefaultBinShimDirs,
  inspectBinShim,
  isInsideNodeModules,
  parseShimWrapper,
  renderPosixShimWrapper,
  renderWindowsCmdShim,
  writeFileAtomicallyAsync as writeFileAtomically,
};

if (isDirectExecution()) {
  main().catch((err) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
