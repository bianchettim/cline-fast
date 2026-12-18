#!/usr/bin/env node
// cline-fast Offline Cline Session Benchmark CLI


// src/benchmark.ts
import { promises as fs2 } from "node:fs";
import path3 from "node:path";

// src/benchmark-core.ts
import { createReadStream, promises as fs } from "node:fs";
import path2 from "node:path";
import readline from "node:readline";

// src/utils/profile.ts
import os from "node:os";
import path from "node:path";
var CORE_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks"
];
var ALL_TOOLS = [
  ...CORE_TOOLS,
  "run_script"
];
var ALL_TOOL_SET = new Set(ALL_TOOLS);
var TOOL_PROFILES = {
  full: [...CORE_TOOLS],
  readonly: ["batch_search", "quick_outline", "read_slices"],
  minimal: ["batch_search", "apply_edits", "run_checks"]
};
function getClineHomeDir(env = process.env) {
  if (process.platform === "win32") {
    const userProfile = env.USERPROFILE?.trim();
    if (userProfile) return userProfile;
    const driveHome = env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}`.trim() : "";
    if (driveHome) return driveHome;
    return env.HOME?.trim() || os.homedir();
  }
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}
function getClineDataDir(env = process.env) {
  const custom = env.CLINE_DATA_DIR?.trim();
  if (custom) return path.resolve(custom);
  return path.join(getClineHomeDir(env), ".cline", "data");
}

// src/benchmark-core.ts
var CLINE_FAST_CANONICAL_TOOLS = /* @__PURE__ */ new Set([
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
  "run_script"
]);
var READONLY_SIMPLE_CMDS = /* @__PURE__ */ new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "ls",
  "tree",
  "wc",
  "head",
  "tail",
  "cat",
  "stat",
  "file",
  "get-childitem",
  "gci",
  "select-string",
  "sls",
  "get-content",
  "gc",
  "test-path"
]);
var NULL_REDIRECT_TARGET_RE = /^(?:\/dev\/null|nul|\$null)$/i;
var BENIGN_GLUE_CMDS = /* @__PURE__ */ new Set([
  "cd",
  "true",
  ":",
  "echo",
  "printf",
  "pwd",
  "sort",
  "uniq",
  "cut",
  "tr",
  "nl",
  "column",
  "rev",
  "paste",
  "fold",
  "basename",
  "dirname",
  "less",
  "more"
]);
var FIND_MUTATING_ARGS = /* @__PURE__ */ new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls"
]);
var FD_MUTATING_ARGS = /* @__PURE__ */ new Set(["-x", "--exec", "-X", "--exec-batch"]);
var GIT_GLOBAL_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env"
]);
var GIT_GLOBAL_BOOL_FLAGS = /* @__PURE__ */ new Set([
  "--no-pager",
  "-P",
  "--paginate",
  "-p",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks"
]);
var GIT_ALWAYS_READONLY_SUBCMDS = /* @__PURE__ */ new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "grep",
  "blame",
  "shortlog",
  "describe",
  "ls-tree",
  "cat-file",
  "rev-list",
  "show-ref",
  "for-each-ref",
  "name-rev",
  "merge-base",
  "check-ignore"
]);
var GIT_BRANCH_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format"
]);
var KNOWN_SYSTEM_BIN_PREFIXES = [
  "/bin/",
  "/usr/bin/",
  "/usr/local/bin/",
  "/opt/homebrew/bin/"
];
function normalizeToolName(raw) {
  if (!raw) return "unknown";
  const trimmed = raw.trim();
  const mcpMatch = /^(?:cline-fast|fast)__(.+)$/.exec(trimmed);
  if (mcpMatch?.[1] && CLINE_FAST_CANONICAL_TOOLS.has(mcpMatch[1])) {
    return mcpMatch[1];
  }
  return trimmed;
}
function parseInputObject(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  return null;
}
var OUTPUT_CUTOFF_RE = /cut off because it reached the model/i;
function extractMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const chunks = [];
  for (const part of content) {
    if (typeof part === "string") {
      chunks.push(part);
    } else if (part && typeof part === "object") {
      const text = part.text;
      if (typeof text === "string") chunks.push(text);
    }
  }
  return chunks.join("\n");
}
function extractReadFilePaths(input) {
  if (!input) return [];
  const seen = /* @__PURE__ */ new Set();
  const addPath = (raw) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (trimmed) seen.add(trimmed);
  };
  let filesVal = input.files;
  if (typeof filesVal === "string") {
    try {
      filesVal = JSON.parse(filesVal);
    } catch {
      filesVal = null;
    }
  }
  if (Array.isArray(filesVal)) {
    for (const item of filesVal) {
      if (typeof item === "string") {
        addPath(item);
      } else if (item && typeof item === "object") {
        const obj = item;
        addPath(obj.path ?? obj.file_path);
      }
    }
  }
  addPath(input.path ?? input.file_path);
  return [...seen];
}
function countLogicalActions(toolName, input) {
  if (toolName === "batch_search") {
    const q = input?.queries;
    return Array.isArray(q) && q.length > 0 ? q.length : 1;
  }
  if (toolName === "apply_edits") {
    const edits = input?.edits;
    let count = Array.isArray(edits) && edits.length > 0 ? edits.length : 1;
    if (input?.verify) count += 1;
    return count;
  }
  if (toolName === "quick_outline") {
    const paths = input?.paths;
    return Array.isArray(paths) && paths.length > 0 ? paths.length : 1;
  }
  if (toolName === "read_slices") {
    let total = 0;
    if (Array.isArray(input?.outlines)) total += input.outlines.length;
    if (Array.isArray(input?.symbols)) total += input.symbols.length;
    if (Array.isArray(input?.slices)) total += input.slices.length;
    if (Array.isArray(input?.lineRanges)) total += input.lineRanges.length;
    return Math.max(1, total);
  }
  if (toolName === "run_checks") {
    const cmds = input?.commands;
    return Array.isArray(cmds) && cmds.length > 0 ? cmds.length : 1;
  }
  return 1;
}
function parseSafeShellSegments(cmd) {
  const segments = [];
  let current = [];
  const len = cmd.length;
  let i = 0;
  const pushSegment = () => {
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };
  const readWord = () => {
    let value = "";
    let quoted = false;
    let hasChars = false;
    let isEnvAssign = false;
    while (i < len) {
      const ch = cmd[i];
      if (ch === "'") {
        quoted = true;
        hasChars = true;
        i += 1;
        while (i < len && cmd[i] !== "'") {
          value += cmd[i];
          i += 1;
        }
        if (i < len) i += 1;
        continue;
      }
      if (ch === '"') {
        quoted = true;
        hasChars = true;
        i += 1;
        while (i < len && cmd[i] !== '"') {
          const inner = cmd[i];
          if (inner === "\\" && i + 1 < len) {
            const nxt = cmd[i + 1];
            if (nxt === "\n") {
              i += 2;
              continue;
            }
            if (nxt === '"' || nxt === "\\" || nxt === "$" || nxt === "`") {
              value += nxt;
              i += 2;
              continue;
            }
          }
          if (inner === "`" || inner === "$" && cmd[i + 1] === "(") {
            return null;
          }
          value += inner;
          i += 1;
        }
        if (i < len) i += 1;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 < len) {
          const nxt = cmd[i + 1];
          if (nxt === "\n") {
            i += 2;
            continue;
          }
          if (nxt === "\r" && cmd[i + 2] === "\n") {
            i += 3;
            continue;
          }
          value += nxt;
          hasChars = true;
          i += 2;
          continue;
        }
        value += ch;
        hasChars = true;
        i += 1;
        continue;
      }
      if (ch === "`" || ch === "$" && cmd[i + 1] === "(") {
        return null;
      }
      if (ch === " " || ch === "	" || ch === "\r" || ch === "\n" || ch === "|" || ch === "&" || ch === ";" || ch === "<" || ch === ">" || ch === "(" || ch === ")") {
        break;
      }
      if (ch === "=" && !quoted && !isEnvAssign && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
        isEnvAssign = true;
      }
      value += ch;
      hasChars = true;
      i += 1;
    }
    return hasChars ? { value, quoted, isEnvAssign } : { value: "", quoted: false, isEnvAssign: false };
  };
  while (i < len) {
    const ch = cmd[i];
    if (ch === " " || ch === "	") {
      i += 1;
      continue;
    }
    if (ch === "\\" && (cmd[i + 1] === "\n" || cmd[i + 1] === "\r" && cmd[i + 2] === "\n")) {
      i += cmd[i + 1] === "\r" ? 3 : 2;
      continue;
    }
    if (ch === "#") {
      while (i < len && cmd[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";") {
      pushSegment();
      i += 1;
      continue;
    }
    if (ch === "|") {
      pushSegment();
      i += cmd[i + 1] === "|" ? 2 : 1;
      continue;
    }
    if (ch === "&") {
      if (cmd[i + 1] === "&") {
        pushSegment();
        i += 2;
        continue;
      }
      if (cmd[i + 1] === ">") {
        i += cmd[i + 2] === ">" ? 3 : 2;
        while (i < len && (cmd[i] === " " || cmd[i] === "	")) i += 1;
        const target = readWord();
        if (!target || !NULL_REDIRECT_TARGET_RE.test(target.value)) return null;
        continue;
      }
      return null;
    }
    if (ch === "(" || ch === ")") {
      return null;
    }
    const savedPos = i;
    let hasFdPrefix = false;
    while (i < len && cmd[i] >= "0" && cmd[i] <= "9") {
      i += 1;
      hasFdPrefix = true;
    }
    if (!(hasFdPrefix && (cmd[i] === ">" || cmd[i] === "<"))) {
      i = savedPos;
    }
    const op = cmd[i];
    if (op === ">") {
      i += 1;
      if (cmd[i] === "&") {
        i += 1;
        while (i < len && (cmd[i] === " " || cmd[i] === "	")) i += 1;
        const target2 = readWord();
        if (!target2 || !/^(?:\d+|-)$/.test(target2.value)) return null;
        continue;
      }
      if (cmd[i] === ">" || cmd[i] === "|") i += 1;
      while (i < len && (cmd[i] === " " || cmd[i] === "	")) i += 1;
      const target = readWord();
      if (!target || !NULL_REDIRECT_TARGET_RE.test(target.value)) return null;
      continue;
    }
    if (op === "<") {
      if (cmd[i + 1] === "<") {
        if (cmd[i + 2] === "<") {
          i += 3;
          while (i < len && (cmd[i] === " " || cmd[i] === "	")) i += 1;
          const word = readWord();
          if (!word) return null;
          continue;
        }
        return null;
      }
      if (cmd[i + 1] === ">") {
        return null;
      }
      i += 1;
      if (cmd[i] === "&") i += 1;
      while (i < len && (cmd[i] === " " || cmd[i] === "	")) i += 1;
      const target = readWord();
      if (!target) return null;
      continue;
    }
    const tok = readWord();
    if (!tok) return null;
    if (tok.value.length > 0 || tok.quoted) {
      current.push(tok);
    }
  }
  pushSegment();
  return segments;
}
function normalizeCommandName(raw) {
  for (const prefix of KNOWN_SYSTEM_BIN_PREFIXES) {
    if (raw.startsWith(prefix)) {
      const rest = raw.slice(prefix.length);
      if (rest && !rest.includes("/")) return rest;
    }
  }
  return raw;
}
function isSedMutating(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === "--in-place" || a.startsWith("--in-place=")) return true;
    if (a === "-e" || a === "-f" || a === "--expression" || a === "--file") {
      i += 1;
      continue;
    }
    if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const flag = a[j];
        if (flag === "e" || flag === "f") break;
        if (flag === "i") return true;
      }
    }
  }
  return false;
}
function isAwkMutating(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === "-i" && args[i + 1] === "inplace") return true;
    if (a === "-iinplace" || a === "--include=inplace") return true;
    if (a === "--include" && args[i + 1] === "inplace") return true;
  }
  return false;
}
function isReadonlyGitBranch(args) {
  let explicitList = false;
  let positionalCount = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positionalCount += args.length - i - 1;
      break;
    }
    if (a === "--list") {
      explicitList = true;
      continue;
    }
    if (a === "--delete" || a === "--move" || a === "--copy" || a === "--force" || a === "--unset-upstream" || a === "--edit-description" || a === "--create-reflog" || a === "--track" || a === "--no-track" || a === "--set-upstream-to" || a.startsWith("--set-upstream-to=")) {
      return false;
    }
    if (GIT_BRANCH_VALUE_FLAGS.has(a)) {
      if (a === "--contains" || a === "--no-contains" || a === "--merged" || a === "--no-merged" || a === "--points-at") {
        explicitList = true;
      }
      if (args[i + 1] && !args[i + 1].startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (a.startsWith("--")) {
      const flagName = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
      if (flagName === "--contains" || flagName === "--no-contains" || flagName === "--merged" || flagName === "--no-merged" || flagName === "--points-at") {
        explicitList = true;
      }
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      if (/[dDmMcCfu]/.test(a.slice(1))) return false;
      if (a.slice(1).includes("l")) explicitList = true;
      continue;
    }
    positionalCount += 1;
  }
  return explicitList || positionalCount === 0;
}
function isReadonlyGitRemote(args) {
  for (const a of args) {
    if (a === "-v" || a === "--verbose") continue;
    if (a === "show" || a === "get-url") return true;
    return false;
  }
  return true;
}
function isReadonlyGitTag(args) {
  let explicitList = false;
  let positionalCount = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positionalCount += args.length - i - 1;
      break;
    }
    if (a === "-l" || a === "--list" || a === "--verify") {
      explicitList = true;
      continue;
    }
    if (a === "--delete" || a === "--annotate" || a === "--sign" || a === "--force" || a === "--message" || a.startsWith("--message=") || a === "--file" || a.startsWith("--file=") || a === "--local-user" || a.startsWith("--local-user=")) {
      return false;
    }
    if (GIT_BRANCH_VALUE_FLAGS.has(a)) {
      if (a === "--contains" || a === "--no-contains" || a === "--merged" || a === "--no-merged" || a === "--points-at") {
        explicitList = true;
      }
      if (args[i + 1] && !args[i + 1].startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
      if (/^-n\d*$/.test(a)) {
        explicitList = true;
        continue;
      }
      if (/[dasufmF]/.test(a.slice(1))) return false;
      if (/[lv]/.test(a.slice(1))) explicitList = true;
      continue;
    }
    if (a.startsWith("--")) {
      const flagName = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
      if (flagName === "--contains" || flagName === "--no-contains" || flagName === "--merged" || flagName === "--no-merged" || flagName === "--points-at") {
        explicitList = true;
      }
      continue;
    }
    positionalCount += 1;
  }
  return explicitList || positionalCount === 0;
}
function isReadonlyGit(args) {
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx];
    if (!a.startsWith("-")) break;
    if (GIT_GLOBAL_BOOL_FLAGS.has(a)) {
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(a)) {
      idx += 2;
      continue;
    }
    if (a.startsWith("-C") && a.length > 2 || a.startsWith("-c") && a.length > 2 || a.startsWith("--git-dir=") || a.startsWith("--work-tree=") || a.startsWith("--namespace=") || a.startsWith("--super-prefix=") || a.startsWith("--config-env=")) {
      idx += 1;
      continue;
    }
    return false;
  }
  const subcmd = args[idx];
  if (!subcmd) return false;
  const subArgs = args.slice(idx + 1);
  if (GIT_ALWAYS_READONLY_SUBCMDS.has(subcmd)) {
    if (subArgs.some((a) => a === "--output" || a.startsWith("--output="))) {
      return false;
    }
    return true;
  }
  if (subcmd === "branch") return isReadonlyGitBranch(subArgs);
  if (subcmd === "remote") return isReadonlyGitRemote(subArgs);
  if (subcmd === "tag") return isReadonlyGitTag(subArgs);
  return false;
}
function classifyShellSegment(tokens) {
  let idx = 0;
  while (idx < tokens.length && tokens[idx].isEnvAssign) {
    idx += 1;
  }
  if (idx >= tokens.length) return "benign_glue";
  if (normalizeCommandName(tokens[idx].value) === "env") {
    idx += 1;
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t.value === "--") {
        idx += 1;
        break;
      }
      if (t.value === "-i") {
        idx += 1;
        continue;
      }
      if (t.value === "-u" && idx + 1 < tokens.length) {
        idx += 2;
        continue;
      }
      if (t.isEnvAssign) {
        idx += 1;
        continue;
      }
      if (t.value.startsWith("-")) return "other";
      break;
    }
    if (idx >= tokens.length) return "other";
  }
  const cmdName = normalizeCommandName(tokens[idx].value);
  const lowerCmd = cmdName.toLowerCase();
  const args = tokens.slice(idx + 1).map((t) => t.value);
  if (READONLY_SIMPLE_CMDS.has(cmdName) || READONLY_SIMPLE_CMDS.has(lowerCmd)) {
    return "readonly_search";
  }
  if (cmdName === "find") {
    return args.some((a) => FIND_MUTATING_ARGS.has(a)) ? "other" : "readonly_search";
  }
  if (cmdName === "fd") {
    return args.some(
      (a) => FD_MUTATING_ARGS.has(a) || a.startsWith("--exec=") || a.startsWith("--exec-batch=")
    ) ? "other" : "readonly_search";
  }
  if (cmdName === "sed") {
    return isSedMutating(args) ? "other" : "readonly_search";
  }
  if (cmdName === "awk" || cmdName === "gawk") {
    return isAwkMutating(args) ? "other" : "readonly_search";
  }
  if (cmdName === "git") {
    return isReadonlyGit(args) ? "readonly_search" : "other";
  }
  if (BENIGN_GLUE_CMDS.has(cmdName)) {
    return "benign_glue";
  }
  return "other";
}
function isReadonlyShellCommand(cmd) {
  if (!cmd.trim()) return false;
  const segments = parseSafeShellSegments(cmd);
  if (!segments || segments.length === 0) return false;
  let hasReadonlySearch = false;
  for (const seg of segments) {
    const kind = classifyShellSegment(seg);
    if (kind === "other") return false;
    if (kind === "readonly_search") hasReadonlySearch = true;
  }
  return hasReadonlySearch;
}
async function readJsonSafe(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
async function loadClineSession(sessionPath) {
  const resolved = path2.resolve(sessionPath);
  const st = await fs.stat(resolved).catch(() => null);
  if (!st) return null;
  let dirPath = resolved;
  let sessionId = path2.basename(resolved);
  let messagesPath = path2.join(dirPath, `${sessionId}.messages.json`);
  let metaPath = path2.join(dirPath, `${sessionId}.json`);
  let compPath = path2.join(dirPath, `${sessionId}.compaction.json`);
  if (st.isFile()) {
    dirPath = path2.dirname(resolved);
    const base = path2.basename(resolved);
    sessionId = base.replace(/\.(?:messages|compaction)?\.json$/, "");
    messagesPath = resolved.endsWith(".messages.json") ? resolved : path2.join(dirPath, `${sessionId}.messages.json`);
    metaPath = path2.join(dirPath, `${sessionId}.json`);
    compPath = path2.join(dirPath, `${sessionId}.compaction.json`);
  }
  const rawMessages = await readJsonSafe(messagesPath);
  if (!rawMessages) return null;
  const messages = Array.isArray(rawMessages) ? rawMessages : Array.isArray(rawMessages.messages) ? rawMessages.messages : [];
  const rawMeta = await readJsonSafe(metaPath);
  const meta = rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta) ? rawMeta : {};
  const rawComp = await readJsonSafe(compPath);
  let compacted = false;
  let compactionEvents = 0;
  if (rawComp !== null) {
    compacted = true;
    if (Array.isArray(rawComp)) {
      compactionEvents = Math.max(1, rawComp.length);
    } else if (typeof rawComp === "object") {
      compactionEvents = 1;
    }
  }
  const msgStat = await fs.stat(messagesPath).catch(() => st);
  const parsedStart = meta.started_at ? Date.parse(meta.started_at) : NaN;
  const startedAtMs = Number.isFinite(parsedStart) ? parsedStart : msgStat.mtimeMs;
  return {
    sessionId: meta.session_id || sessionId,
    dirPath,
    startedAtMs,
    mtimeMs: msgStat.mtimeMs,
    meta,
    messages,
    compacted,
    compactionEvents
  };
}
async function discoverClineSessions(sessionsRoot, env = process.env) {
  const root = sessionsRoot ? path2.resolve(sessionsRoot) : path2.join(getClineDataDir(env), "sessions");
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(
        `permission denied (${code}) accessing sessions directory: ${root} \u2014 check agent/OS sandbox read access to the Cline sessions directory or run outside sandbox`
      );
    }
    return [];
  }
  const dirs = entries.filter((e) => e.isDirectory() && e.name.startsWith("session_")).map((e) => path2.join(root, e.name));
  return dirs.sort();
}
async function readHookToolDurations(hooksLogPath, allowedSessionIds) {
  const buckets = /* @__PURE__ */ new Map();
  const exists = await fs.stat(hooksLogPath).catch(() => null);
  if (!exists || !exists.isFile()) return {};
  const rl = readline.createInterface({
    input: createReadStream(hooksLogPath, { encoding: "utf8" }),
    crlfDelay: Infinity
  });
  for await (const line of rl) {
    if (!line.includes('"tool_result"')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.hookName !== "tool_result") continue;
      if (allowedSessionIds && obj.sessionContext?.rootSessionId && !allowedSessionIds.has(obj.sessionContext.rootSessionId)) {
        continue;
      }
      const name = normalizeToolName(
        obj.tool_result?.name || obj.postToolUse?.toolName
      );
      const dur = obj.tool_result?.durationMs ?? obj.postToolUse?.executionTimeMs;
      if (typeof dur === "number" && Number.isFinite(dur) && dur >= 0) {
        let list = buckets.get(name);
        if (!list) {
          list = [];
          buckets.set(name, list);
        }
        list.push(dur);
      }
    } catch {
    }
  }
  const summary = {};
  for (const [name, list] of buckets.entries()) {
    list.sort((a, b) => a - b);
    const medianMs = list[Math.floor(list.length / 2)] ?? 0;
    const p95Ms = list[Math.min(list.length - 1, Math.floor(list.length * 0.95))] ?? 0;
    summary[name] = { count: list.length, medianMs, p95Ms };
  }
  return summary;
}
function computeMetricsFromSessions(records, toolDurationsMs) {
  const models = {};
  const clineFastToolCalls = {};
  const toolResultBytesByTool = {};
  let sessionsWithClineFast = 0;
  let compactedSessions = 0;
  let compactionCount = 0;
  let assistantTurns = 0;
  let toolTurns = 0;
  let textOnlyTurns = 0;
  let totalToolCalls = 0;
  let logicalActions = 0;
  let singleToolTurns = 0;
  let multiToolTurns = 0;
  let runCommandsCalls = 0;
  let readonlyShellCmds = 0;
  let editorCalls = 0;
  let sameFileConsecutiveEdits = 0;
  let readFilesCalls = 0;
  let searchCodebaseCalls = 0;
  let spawnAgentCalls = 0;
  let runChecksFullMode = 0;
  let runChecksSingleCmd = 0;
  let runScriptCalls = 0;
  let runScriptInternalOps = 0;
  let runScriptErrors = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let peakInputTokens = 0;
  let turnsWithInputTokens = 0;
  let over48kTurns = 0;
  let toolResultBytesTotal = 0;
  let outputCutoffs = 0;
  let compactionDrops = 0;
  let duplicateFileReads = 0;
  const dupStatsByPath = /* @__PURE__ */ new Map();
  for (const sess of records) {
    if (sess.compacted) {
      compactedSessions += 1;
      compactionCount += sess.compactionEvents;
    }
    const modelId = sess.meta.model?.trim() || "unknown";
    models[modelId] = (models[modelId] ?? 0) + 1;
    let sessionUsedClineFast = false;
    let lastEditedPath = null;
    let prevInputTokens = null;
    const sessionReadCounts = /* @__PURE__ */ new Map();
    for (const msg of sess.messages) {
      const parts = Array.isArray(msg.content) ? msg.content : [];
      if (msg.role === "assistant") {
        assistantTurns += 1;
        const inTok = msg.metrics?.inputTokens;
        const outTok = msg.metrics?.outputTokens;
        const cacheTok = msg.metrics?.cacheReadTokens;
        if (typeof inTok === "number" && Number.isFinite(inTok) && inTok > 0) {
          if (prevInputTokens !== null && prevInputTokens - inTok > 1e4) {
            compactionDrops += 1;
          }
          prevInputTokens = inTok;
          totalInputTokens += inTok;
          turnsWithInputTokens += 1;
          if (inTok > peakInputTokens) peakInputTokens = inTok;
          if (inTok >= 48e3) over48kTurns += 1;
        }
        if (typeof outTok === "number" && Number.isFinite(outTok) && outTok > 0) {
          totalOutputTokens += outTok;
        }
        if (typeof cacheTok === "number" && Number.isFinite(cacheTok) && cacheTok > 0) {
          totalCacheReadTokens += cacheTok;
        }
        const calls = parts.filter(
          (p) => Boolean(p) && typeof p === "object" && (p.type === "tool_use" || p.type === "tool-call")
        );
        if (calls.length === 0) {
          textOnlyTurns += 1;
          lastEditedPath = null;
        } else {
          toolTurns += 1;
          if (calls.length === 1) singleToolTurns += 1;
          else multiToolTurns += 1;
        }
        for (const call of calls) {
          totalToolCalls += 1;
          const name = normalizeToolName(call.name || call.toolName);
          const inputObj = parseInputObject(call.input ?? call.args);
          logicalActions += countLogicalActions(name, inputObj);
          if (CLINE_FAST_CANONICAL_TOOLS.has(name)) {
            sessionUsedClineFast = true;
            clineFastToolCalls[name] = (clineFastToolCalls[name] ?? 0) + 1;
            if (name === "run_checks") {
              if (inputObj?.outputMode === "full") runChecksFullMode += 1;
              if (Array.isArray(inputObj?.commands) && inputObj.commands.length === 1) {
                runChecksSingleCmd += 1;
              }
            } else if (name === "run_script") {
              runScriptCalls += 1;
            }
          }
          if (name === "run_commands") {
            runCommandsCalls += 1;
            const cmds = Array.isArray(inputObj?.commands) ? inputObj.commands : typeof inputObj?.command === "string" ? [inputObj.command] : [];
            for (const c of cmds) {
              if (typeof c === "string" && isReadonlyShellCommand(c)) {
                readonlyShellCmds += 1;
              }
            }
          } else if (name === "read_files") {
            readFilesCalls += 1;
            for (const fp of extractReadFilePaths(inputObj)) {
              sessionReadCounts.set(fp, (sessionReadCounts.get(fp) ?? 0) + 1);
            }
          } else if (name === "search_codebase") {
            searchCodebaseCalls += 1;
          } else if (name === "spawn_agent") {
            spawnAgentCalls += 1;
          }
          if (name === "editor" || name === "apply_patch") {
            editorCalls += 1;
            const targetPath = typeof inputObj?.path === "string" ? inputObj.path : typeof inputObj?.file_path === "string" ? inputObj.file_path : "";
            if (targetPath && targetPath === lastEditedPath) {
              sameFileConsecutiveEdits += 1;
            }
            lastEditedPath = targetPath || null;
          } else {
            lastEditedPath = null;
          }
        }
      } else if (msg.role === "user" || msg.role === "system") {
        if (OUTPUT_CUTOFF_RE.test(extractMessageText(msg.content))) {
          outputCutoffs += 1;
        }
        if (msg.role === "user") {
          for (const part of parts) {
            if (!part || typeof part !== "object") continue;
            const tr = part;
            if (tr.type !== "tool_result" && tr.type !== "tool-result") continue;
            const name = normalizeToolName(tr.name || tr.toolName);
            const rawStr = JSON.stringify(tr.content ?? "");
            const bytes = Buffer.byteLength(rawStr, "utf8");
            toolResultBytesTotal += bytes;
            toolResultBytesByTool[name] = (toolResultBytesByTool[name] ?? 0) + bytes;
            if (name === "run_script") {
              const txt = extractMessageText(tr.content);
              const opMatch = /\[run_script:\s*(\d+)\s+ops?\b/.exec(txt);
              if (opMatch) {
                const ops = Number.parseInt(opMatch[1], 10);
                if (Number.isFinite(ops) && ops > 0) {
                  runScriptInternalOps += ops;
                  logicalActions += Math.max(0, ops - 1);
                }
              }
              if (tr.isError === true || tr.is_error === true || /^\s*(?:Error:|ReferenceError:|SyntaxError:|TypeError:|RangeError:)/.test(txt) || rawStr.startsWith('{"error":')) {
                runScriptErrors += 1;
              }
            }
          }
        }
      }
    }
    for (const [fp, count] of sessionReadCounts.entries()) {
      if (count > 1) {
        const excess = count - 1;
        duplicateFileReads += excess;
        const prev = dupStatsByPath.get(fp) ?? { reads: 0, excessReads: 0 };
        prev.reads += count;
        prev.excessReads += excess;
        dupStatsByPath.set(fp, prev);
      }
    }
    if (sessionUsedClineFast) sessionsWithClineFast += 1;
  }
  let topDuplicateFileRead;
  for (const [fp, st] of dupStatsByPath.entries()) {
    if (!topDuplicateFileRead || st.excessReads > topDuplicateFileRead.excessReads || st.excessReads === topDuplicateFileRead.excessReads && st.reads > topDuplicateFileRead.reads || st.excessReads === topDuplicateFileRead.excessReads && st.reads === topDuplicateFileRead.reads && fp < topDuplicateFileRead.path) {
      topDuplicateFileRead = { path: fp, reads: st.reads, excessReads: st.excessReads };
    }
  }
  return {
    sessions: records.length,
    sessionsWithClineFast,
    compactedSessions,
    compactionCount,
    models,
    assistantTurns,
    toolTurns,
    textOnlyTurns,
    totalToolCalls,
    logicalActions,
    turnsPer10Actions: logicalActions > 0 ? +(assistantTurns / logicalActions * 10).toFixed(2) : 0,
    avgBatchSize: totalToolCalls > 0 ? +(logicalActions / totalToolCalls).toFixed(2) : 0,
    singleToolTurns,
    multiToolTurns,
    singleToolRatio: toolTurns > 0 ? +(singleToolTurns / toolTurns).toFixed(4) : 0,
    runCommandsCalls,
    readonlyShellCmds,
    editorCalls,
    sameFileConsecutiveEdits,
    readFilesCalls,
    searchCodebaseCalls,
    spawnAgentCalls,
    clineFastToolCalls,
    runChecksFullMode,
    runChecksSingleCmd,
    runScriptCalls,
    runScriptInternalOps,
    runScriptErrors,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    kvCacheHitRate: totalInputTokens > 0 ? +(totalCacheReadTokens / totalInputTokens).toFixed(4) : 0,
    avgInputTokens: turnsWithInputTokens > 0 ? Math.round(totalInputTokens / turnsWithInputTokens) : 0,
    peakInputTokens,
    over48kContextRatio: turnsWithInputTokens > 0 ? +(over48kTurns / turnsWithInputTokens).toFixed(4) : 0,
    toolResultBytesTotal,
    toolResultBytesByTool,
    outputCutoffs,
    compactionDrops,
    duplicateFileReads,
    ...topDuplicateFileRead ? { topDuplicateFileRead } : {},
    ...toolDurationsMs && Object.keys(toolDurationsMs).length > 0 ? { toolDurationsMs } : {}
  };
}
async function analyzeClineSessions(paths, options = {}) {
  const loaded = [];
  for (const p of paths) {
    const rec = await loadClineSession(p);
    if (rec) loaded.push(rec);
  }
  let filtered = loaded.filter((s) => {
    if (options.sinceMs !== void 0 && s.startedAtMs < options.sinceMs) return false;
    if (options.untilMs !== void 0 && s.startedAtMs > options.untilMs) return false;
    if (options.modelFilter) {
      const m = (s.meta.model || "").toLowerCase();
      if (!m.includes(options.modelFilter.toLowerCase())) return false;
    }
    return true;
  });
  filtered.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (options.recent !== void 0 && options.recent > 0) {
    filtered = filtered.slice(0, options.recent);
  }
  const sessionIds = new Set(filtered.map((s) => s.sessionId));
  const hooksDurations = options.hooksLogPath ? await readHookToolDurations(options.hooksLogPath, sessionIds) : void 0;
  const withFast = [];
  const withoutFast = [];
  for (const s of filtered) {
    const hasFast = s.messages.some(
      (m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p) => {
        if (!p || typeof p !== "object") return false;
        const part = p;
        return (part.type === "tool_use" || part.type === "tool-call") && CLINE_FAST_CANONICAL_TOOLS.has(normalizeToolName(part.name || part.toolName));
      })
    );
    if (hasFast) withFast.push(s);
    else withoutFast.push(s);
  }
  return {
    overall: computeMetricsFromSessions(filtered, hooksDurations),
    withClineFast: computeMetricsFromSessions(withFast),
    withoutClineFast: computeMetricsFromSessions(withoutFast)
  };
}
async function analyzeCodeModeComparison(paths, options = {}) {
  const loaded = [];
  for (const p of paths) {
    const rec = await loadClineSession(p);
    if (rec) loaded.push(rec);
  }
  let filtered = loaded.filter((s) => {
    if (options.sinceMs !== void 0 && s.startedAtMs < options.sinceMs) return false;
    if (options.untilMs !== void 0 && s.startedAtMs > options.untilMs) return false;
    if (options.modelFilter) {
      const m = (s.meta.model || "").toLowerCase();
      if (!m.includes(options.modelFilter.toLowerCase())) return false;
    }
    return true;
  });
  filtered.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (options.recent !== void 0 && options.recent > 0) {
    filtered = filtered.slice(0, options.recent);
  }
  const standardFast = [];
  const withCodeMode = [];
  for (const s of filtered) {
    let usesFast = false;
    let usesRunScript = false;
    for (const m of s.messages) {
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const p of m.content) {
        if (!p || typeof p !== "object") continue;
        const part = p;
        if (part.type !== "tool_use" && part.type !== "tool-call") continue;
        const n = normalizeToolName(part.name || part.toolName);
        if (CLINE_FAST_CANONICAL_TOOLS.has(n)) usesFast = true;
        if (n === "run_script") usesRunScript = true;
      }
    }
    if (!usesFast) continue;
    if (usesRunScript) withCodeMode.push(s);
    else standardFast.push(s);
  }
  return {
    standardFast: computeMetricsFromSessions(standardFast),
    withCodeMode: computeMetricsFromSessions(withCodeMode)
  };
}
function formatMetricsReport(label, m) {
  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  const kb = (b) => `${(b / 1024).toFixed(1)} KB`;
  const topDupSuffix = m.topDuplicateFileRead ? ` (top: ${path2.posix.basename(m.topDuplicateFileRead.path.replace(/\\/g, "/"))} x${m.topDuplicateFileRead.reads})` : "";
  const lines = [
    `=== ${label} ===`,
    `Sessions: ${m.sessions} (with cline-fast: ${m.sessionsWithClineFast}, compacted: ${m.compactedSessions})`,
    `Models: ${Object.entries(m.models).map(([k, v]) => `${k} (${v})`).join(", ") || "none"}`,
    `Turns: ${m.assistantTurns} assistant (${m.toolTurns} tool, ${m.textOnlyTurns} text-only) | Tool calls: ${m.totalToolCalls} | Logical actions: ${m.logicalActions}`,
    `Batching: ${m.avgBatchSize} actions/call | Turns / 10 actions: ${m.turnsPer10Actions} | Single-tool turn ratio: ${pct(m.singleToolRatio)}`,
    `Context & KV Cache: avg=${m.avgInputTokens.toLocaleString("en-US")} tok, peak=${m.peakInputTokens.toLocaleString("en-US")} tok, >=48K=${pct(m.over48kContextRatio)}, KV cache hit=${pct(m.kvCacheHitRate)}`,
    `Tokens: input=${m.totalInputTokens.toLocaleString("en-US")}, cache_read=${m.totalCacheReadTokens.toLocaleString("en-US")}, output=${m.totalOutputTokens.toLocaleString("en-US")}`,
    `Tool result payload: ${kb(m.toolResultBytesTotal)} total`,
    `Built-in patterns: read_files=${m.readFilesCalls}, editor=${m.editorCalls} (consecutive same-file=${m.sameFileConsecutiveEdits}), run_commands=${m.runCommandsCalls} (read-only=${m.readonlyShellCmds}), spawn_agent=${m.spawnAgentCalls}`,
    `Diagnostics: output cutoffs=${m.outputCutoffs}, compaction drops(>10K)=${m.compactionDrops}, duplicate read_files=${m.duplicateFileReads}${topDupSuffix}`
  ];
  const fastEntries = Object.entries(m.clineFastToolCalls);
  if (fastEntries.length > 0) {
    lines.push(
      `cline-fast calls: ${fastEntries.map(
        ([k, v]) => k === "run_checks" ? `${k}=${v} (full=${m.runChecksFullMode}, single-cmd=${m.runChecksSingleCmd})` : k === "run_script" ? `${k}=${v} (ops=${m.runScriptInternalOps}, err=${m.runScriptErrors})` : `${k}=${v}`
      ).join(", ")}`
    );
  }
  const topBytes = Object.entries(m.toolResultBytesByTool).sort((a, b) => b[1] - a[1]).slice(0, 6);
  if (topBytes.length > 0) {
    lines.push(
      `Top tool bytes: ${topBytes.map(([k, v]) => `${k}=${kb(v)}`).join(", ")}`
    );
  }
  return lines.join("\n");
}
function formatCompareReport(before, after) {
  const deltaPct = (a, b) => {
    if (a === 0) return "n/a";
    const d = (b - a) / a * 100;
    return `${d >= 0 ? "+" : ""}${d.toFixed(1)}%`;
  };
  return [
    "=== Before vs After Comparison ===",
    `Turns / 10 actions:    ${before.turnsPer10Actions} -> ${after.turnsPer10Actions} (${deltaPct(before.turnsPer10Actions, after.turnsPer10Actions)})`,
    `Avg batch size:        ${before.avgBatchSize} -> ${after.avgBatchSize} (${deltaPct(before.avgBatchSize, after.avgBatchSize)})`,
    `Single-tool ratio:     ${(before.singleToolRatio * 100).toFixed(1)}% -> ${(after.singleToolRatio * 100).toFixed(1)}%`,
    `KV cache hit rate:     ${(before.kvCacheHitRate * 100).toFixed(1)}% -> ${(after.kvCacheHitRate * 100).toFixed(1)}%`,
    `Avg input context:     ${before.avgInputTokens} -> ${after.avgInputTokens} (${deltaPct(before.avgInputTokens, after.avgInputTokens)})`,
    `Tool bytes / action:   ${before.logicalActions ? Math.round(before.toolResultBytesTotal / before.logicalActions) : 0} B -> ${after.logicalActions ? Math.round(after.toolResultBytesTotal / after.logicalActions) : 0} B`,
    `Compacted sessions:    ${before.compactedSessions}/${before.sessions} -> ${after.compactedSessions}/${after.sessions}`,
    `Output cutoffs:        ${before.outputCutoffs} -> ${after.outputCutoffs}`,
    `Compaction drops>10K:  ${before.compactionDrops} -> ${after.compactionDrops}`,
    `Duplicate read_files:  ${before.duplicateFileReads} -> ${after.duplicateFileReads}`
  ].join("\n");
}

// src/utils/benchmark-cli-helpers.ts
var MAX_RELATIVE_TIME_VALUE = 36500;
var MAX_DAYS_VALUE = 3650;
var MAX_TIME_FILTER_LENGTH = 64;
var POSITIVE_INT_RE = /^\d{1,16}$/;
var RELATIVE_TIME_RE = /^(\d{1,5})([mhdw])$/i;
var ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](.+))?$/i;
var ISO_TIME_PART_RE = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?: ?(?:(z)|([+-])(\d{2}):?(\d{2})))?$/i;
function hasUnsafeControlChars(value) {
  return value.includes("\0") || value.includes("\r") || value.includes("\n");
}
function parsePositiveInt(raw, max = Number.MAX_SAFE_INTEGER) {
  if (!POSITIVE_INT_RE.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) return null;
  return n;
}
function isLeapYear(year) {
  return year % 4 === 0 && year % 100 !== 0 || year % 400 === 0;
}
function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}
function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}
function parseTimeFilter(raw, opts = {}) {
  if (typeof raw !== "string" || hasUnsafeControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TIME_FILTER_LENGTH) return null;
  const nowMs = opts.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) return null;
  const endOfDayIfDateOnly = opts.endOfDayIfDateOnly ?? false;
  const lower = trimmed.toLowerCase();
  if (lower === "now") {
    return nowMs;
  }
  if (lower === "today" || lower === "yesterday") {
    const d = new Date(nowMs);
    const year2 = d.getFullYear();
    const month2 = d.getMonth();
    const day2 = d.getDate() - (lower === "yesterday" ? 1 : 0);
    const boundary = endOfDayIfDateOnly ? new Date(year2, month2, day2, 23, 59, 59, 999) : new Date(year2, month2, day2, 0, 0, 0, 0);
    const ms2 = boundary.getTime();
    return Number.isFinite(ms2) ? ms2 : null;
  }
  const relMatch = RELATIVE_TIME_RE.exec(trimmed);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_RELATIVE_TIME_VALUE) {
      return null;
    }
    const unit = relMatch[2].toLowerCase();
    const unitMs = unit === "m" ? 6e4 : unit === "h" ? 36e5 : unit === "d" ? 864e5 : 7 * 864e5;
    const ms2 = nowMs - amount * unitMs;
    return Number.isFinite(ms2) ? ms2 : null;
  }
  const isoMatch = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (!isoMatch) return null;
  const yearStr = isoMatch[1];
  const monthStr = isoMatch[2];
  const dayStr = isoMatch[3];
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (!isValidCalendarDate(year, month, day)) return null;
  const timePart = isoMatch[4];
  if (timePart === void 0) {
    const normalized2 = endOfDayIfDateOnly ? `${yearStr}-${monthStr}-${dayStr}T23:59:59.999Z` : `${yearStr}-${monthStr}-${dayStr}T00:00:00.000Z`;
    const ms2 = Date.parse(normalized2);
    return Number.isFinite(ms2) ? ms2 : null;
  }
  const timeMatch = ISO_TIME_PART_RE.exec(timePart);
  if (!timeMatch) return null;
  const hourStr = timeMatch[1];
  const minStr = timeMatch[2];
  const secStr = timeMatch[3] ?? "00";
  const fracStr = timeMatch[4];
  const zFlag = timeMatch[5];
  const tzSign = timeMatch[6];
  const tzHourStr = timeMatch[7];
  const tzMinStr = timeMatch[8];
  const hour = Number(hourStr);
  const min = Number(minStr);
  const sec = Number(secStr);
  if (hour > 23 || min > 59 || sec > 59) return null;
  let tzPart = "";
  if (zFlag) {
    tzPart = "Z";
  } else if (tzSign && tzHourStr && tzMinStr) {
    const tzHour = Number(tzHourStr);
    const tzMin = Number(tzMinStr);
    if (tzHour > 23 || tzMin > 59) return null;
    tzPart = `${tzSign}${tzHourStr}:${tzMinStr}`;
  }
  const msPart = fracStr ? `.${fracStr.padEnd(3, "0").slice(0, 3)}` : "";
  const normalized = `${yearStr}-${monthStr}-${dayStr}T${hourStr}:${minStr}:${secStr}${msPart}${tzPart}`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

// src/benchmark.ts
function printHelp() {
  process.stdout.write(
    [
      "cline-fast offline session benchmark CLI",
      "",
      "Usage:",
      "  node dist/benchmark.mjs analyze --local [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--model <substr>] [--data-dir <dir>] [--split-usage] [--split-code-mode] [--json]",
      "  node dist/benchmark.mjs analyze <sessionPath...> [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--model <substr>] [--split-usage] [--split-code-mode] [--json]",
      "  node dist/benchmark.mjs compare --before <path> --after <path> [--json]",
      "",
      "Time filters:",
      "  --since / --until  ISO-8601 date/timestamp (e.g. 2026-11-19) or relative window (7d, 24h, 30m, 2w, today, yesterday, now)",
      `  --days <N>         Analyze sessions from the last N days (1..${MAX_DAYS_VALUE}; cannot combine with --since)`,
      ""
    ].join("\n")
  );
}
async function assertPathsExist(paths) {
  for (const p of paths) {
    try {
      await fs2.stat(path3.resolve(p));
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
      if (code === "EACCES" || code === "EPERM") {
        throw new Error(
          `permission denied (${code}) accessing path: ${p} \u2014 check agent/OS sandbox read access to the Cline sessions directory or run outside sandbox`
        );
      }
      throw new Error(`path does not exist: ${p}`);
    }
  }
}
function parseTimeOption(flagName, raw, fromEquals, endOfDayIfDateOnly, nowMs) {
  if (raw === void 0 || !fromEquals && raw.startsWith("-")) {
    throw new Error(
      `${flagName} requires a value (ISO-8601 date/timestamp or relative window like 7d, 24h, today, yesterday)`
    );
  }
  const parsed = parseTimeFilter(raw, { endOfDayIfDateOnly, nowMs });
  if (parsed === null) {
    throw new Error(
      `${flagName} must be a valid ISO-8601 date/timestamp or relative window (e.g. 2026-11-19, 7d, 24h, 30m, 2w, today, yesterday, now)`
    );
  }
  return parsed;
}
function takeValueFlag(args, index, flagName) {
  const token = args[index];
  const prefix = `${flagName}=`;
  if (token.startsWith(prefix)) {
    return {
      value: token.slice(prefix.length),
      nextIndex: index,
      fromEquals: true
    };
  }
  const next = args[index + 1];
  if (next === void 0 || next.startsWith("-")) {
    throw new Error(`Missing value after ${flagName}`);
  }
  return { value: next, nextIndex: index + 1, fromEquals: false };
}
async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }
  let local = false;
  let recent;
  let sinceMs;
  let untilMs;
  let days;
  let hasSince = false;
  let hasDays = false;
  let modelFilter;
  let splitUsage = false;
  let splitCodeMode = false;
  let json = false;
  let beforePath;
  let afterPath;
  let dataDir;
  const positionals = [];
  const nowMs = Date.now();
  let afterDoubleDash = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a === "--local") {
      local = true;
    } else if (!afterDoubleDash && a === "--split-usage") {
      splitUsage = true;
    } else if (!afterDoubleDash && a === "--split-code-mode") {
      splitCodeMode = true;
    } else if (!afterDoubleDash && a === "--json") {
      json = true;
    } else if (!afterDoubleDash && (a === "--recent" || a.startsWith("--recent="))) {
      const taken = takeValueFlag(args, i, "--recent");
      const parsed = parsePositiveInt(taken.value);
      if (parsed === null) {
        throw new Error("--recent must be a positive integer");
      }
      recent = parsed;
      i = taken.nextIndex;
    } else if (!afterDoubleDash && (a === "--since" || a.startsWith("--since="))) {
      const fromEquals = a.startsWith("--since=");
      const nextIdx = fromEquals ? i : i + 1;
      const raw = fromEquals ? a.slice("--since=".length) : args[nextIdx];
      sinceMs = parseTimeOption("--since", raw, fromEquals, false, nowMs);
      hasSince = true;
      i = nextIdx;
    } else if (!afterDoubleDash && (a === "--until" || a.startsWith("--until="))) {
      const fromEquals = a.startsWith("--until=");
      const nextIdx = fromEquals ? i : i + 1;
      const raw = fromEquals ? a.slice("--until=".length) : args[nextIdx];
      untilMs = parseTimeOption("--until", raw, fromEquals, true, nowMs);
      i = nextIdx;
    } else if (!afterDoubleDash && (a === "--days" || a.startsWith("--days="))) {
      const fromEquals = a.startsWith("--days=");
      const nextIdx = fromEquals ? i : i + 1;
      const raw = fromEquals ? a.slice("--days=".length) : args[nextIdx];
      const parsed = raw !== void 0 ? parsePositiveInt(raw, MAX_DAYS_VALUE) : null;
      if (parsed === null) {
        throw new Error(`--days must be a positive integer between 1 and ${MAX_DAYS_VALUE}`);
      }
      days = parsed;
      hasDays = true;
      i = nextIdx;
    } else if (!afterDoubleDash && (a === "--model" || a.startsWith("--model="))) {
      const taken = takeValueFlag(args, i, "--model");
      modelFilter = taken.value;
      i = taken.nextIndex;
    } else if (!afterDoubleDash && (a === "--before" || a.startsWith("--before="))) {
      const taken = takeValueFlag(args, i, "--before");
      beforePath = taken.value;
      i = taken.nextIndex;
    } else if (!afterDoubleDash && (a === "--after" || a.startsWith("--after="))) {
      const taken = takeValueFlag(args, i, "--after");
      afterPath = taken.value;
      i = taken.nextIndex;
    } else if (!afterDoubleDash && (a === "--data-dir" || a.startsWith("--data-dir="))) {
      const taken = takeValueFlag(args, i, "--data-dir");
      if (hasUnsafeControlChars(taken.value)) {
        throw new Error("--data-dir contains invalid control characters");
      }
      dataDir = taken.value;
      i = taken.nextIndex;
    } else if (!afterDoubleDash && (a === "-h" || a === "--help")) {
      printHelp();
      return;
    } else if (!afterDoubleDash && a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      positionals.push(a);
    }
  }
  if (hasDays && hasSince) {
    throw new Error("--days cannot be combined with --since");
  }
  const effectiveSinceMs = days !== void 0 ? nowMs - days * 864e5 : sinceMs;
  if (effectiveSinceMs !== void 0 && untilMs !== void 0 && effectiveSinceMs > untilMs) {
    throw new Error(
      hasDays ? "--days window starts after --until" : "--since must be earlier than or equal to --until"
    );
  }
  const effectiveEnv = dataDir ? { ...process.env, CLINE_DATA_DIR: dataDir } : process.env;
  const hooksLogPath = path3.join(getClineDataDir(effectiveEnv), "logs", "hooks.jsonl");
  if (cmd === "analyze") {
    if (beforePath || afterPath) {
      throw new Error("--before and --after are only supported with 'compare'.");
    }
    if (!local && positionals.length === 0) {
      throw new Error("Pass --local or one or more session directories/message files.");
    }
    if (!local) {
      await assertPathsExist(positionals);
    }
    const targets = local ? await discoverClineSessions(void 0, effectiveEnv) : positionals;
    if (targets.length === 0) {
      throw new Error(
        `No Cline sessions found under ${path3.join(getClineDataDir(effectiveEnv), "sessions")}`
      );
    }
    const res = await analyzeClineSessions(targets, {
      recent,
      sinceMs: effectiveSinceMs,
      untilMs,
      modelFilter,
      hooksLogPath
    });
    if (json) {
      if (splitCodeMode) {
        const cm = await analyzeCodeModeComparison(targets, {
          recent,
          sinceMs: effectiveSinceMs,
          untilMs,
          modelFilter,
          hooksLogPath
        });
        process.stdout.write(`${JSON.stringify({ overall: res.overall, ...cm }, null, 2)}
`);
        return;
      }
      process.stdout.write(`${JSON.stringify(splitUsage ? res : res.overall, null, 2)}
`);
      return;
    }
    process.stdout.write(`${formatMetricsReport("Cline Sessions (Overall)", res.overall)}
`);
    if (splitUsage) {
      process.stdout.write(
        `
${formatMetricsReport("Without cline-fast", res.withoutClineFast)}

${formatMetricsReport("With cline-fast", res.withClineFast)}
`
      );
      if (res.withoutClineFast.sessions > 0 && res.withClineFast.sessions > 0) {
        process.stdout.write(
          `
${formatCompareReport(res.withoutClineFast, res.withClineFast)}
`
        );
      }
    }
    if (splitCodeMode) {
      const cm = await analyzeCodeModeComparison(targets, {
        recent,
        sinceMs: effectiveSinceMs,
        untilMs,
        modelFilter,
        hooksLogPath
      });
      process.stdout.write(
        `
${formatMetricsReport("cline-fast Standard (without run_script)", cm.standardFast)}

${formatMetricsReport("cline-fast With Code Mode (run_script)", cm.withCodeMode)}
`
      );
      if (cm.standardFast.sessions > 0 && cm.withCodeMode.sessions > 0) {
        process.stdout.write(
          `
${formatCompareReport(cm.standardFast, cm.withCodeMode)}
`
        );
      }
    }
    return;
  }
  if (cmd === "compare") {
    if (local || splitUsage || splitCodeMode || positionals.length > 0) {
      throw new Error("compare only accepts --before <path> and --after <path> (plus time/model filters and --json).");
    }
    if (!beforePath || !afterPath) {
      throw new Error("compare requires both --before <path> and --after <path>");
    }
    await assertPathsExist([beforePath, afterPath]);
    const compareOpts = {
      recent,
      sinceMs: effectiveSinceMs,
      untilMs,
      modelFilter,
      hooksLogPath
    };
    const [beforeRes, afterRes] = await Promise.all([
      analyzeClineSessions([beforePath], compareOpts),
      analyzeClineSessions([afterPath], compareOpts)
    ]);
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ before: beforeRes.overall, after: afterRes.overall }, null, 2)}
`
      );
      return;
    }
    process.stdout.write(
      `${formatMetricsReport("Before", beforeRes.overall)}

${formatMetricsReport("After", afterRes.overall)}

${formatCompareReport(beforeRes.overall, afterRes.overall)}
`
    );
    return;
  }
  throw new Error(`Unknown command: ${cmd}. Run with --help for usage.`);
}
main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}
`);
  process.exitCode = 1;
});
