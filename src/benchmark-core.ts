import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { getClineDataDir } from "./utils/profile.js";

export interface ClineToolCallPart {
  type?: string;
  id?: string;
  name?: string;
  toolName?: string;
  input?: Record<string, unknown> | string;
  args?: Record<string, unknown> | string;
}

export interface ClineToolResultPart {
  type?: string;
  name?: string;
  toolName?: string;
  content?: unknown;
}

export interface ClineMessageMetrics {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface ClineMessage {
  id?: string;
  role?: string;
  ts?: number | string;
  content?: unknown;
  modelInfo?: { id?: string; provider?: string };
  metrics?: ClineMessageMetrics;
}

export interface ClineSessionMeta {
  session_id?: string;
  source?: string;
  started_at?: string;
  ended_at?: string;
  status?: string;
  provider?: string;
  model?: string;
  cwd?: string;
}

export interface ClineSessionAnalyzeOptions {
  recent?: number;
  sinceMs?: number;
  untilMs?: number;
  modelFilter?: string;
  hooksLogPath?: string;
}

export interface ToolDurationSummary {
  count: number;
  medianMs: number;
  p95Ms: number;
}

export interface ClineBenchmarkMetrics {
  sessions: number;
  sessionsWithClineFast: number;
  compactedSessions: number;
  compactionCount: number;
  models: Record<string, number>;
  assistantTurns: number;
  toolTurns: number;
  textOnlyTurns: number;
  totalToolCalls: number;
  logicalActions: number;
  turnsPer10Actions: number;
  avgBatchSize: number;
  singleToolTurns: number;
  multiToolTurns: number;
  singleToolRatio: number;
  runCommandsCalls: number;
  readonlyShellCmds: number;
  editorCalls: number;
  sameFileConsecutiveEdits: number;
  readFilesCalls: number;
  searchCodebaseCalls: number;
  spawnAgentCalls: number;
  clineFastToolCalls: Record<string, number>;
  runChecksFullMode: number;
  runChecksSingleCmd: number;
  runScriptCalls: number;
  runScriptInternalOps: number;
  runScriptErrors: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  kvCacheHitRate: number;
  avgInputTokens: number;
  peakInputTokens: number;
  over48kContextRatio: number;
  toolResultBytesTotal: number;
  toolResultBytesByTool: Record<string, number>;
  outputCutoffs: number;
  compactionDrops: number;
  duplicateFileReads: number;
  topDuplicateFileRead?: { path: string; reads: number; excessReads: number };
  toolDurationsMs?: Record<string, ToolDurationSummary>;
}

export interface ClineUsageSplitMetrics {
  overall: ClineBenchmarkMetrics;
  withClineFast: ClineBenchmarkMetrics;
  withoutClineFast: ClineBenchmarkMetrics;
}

export interface ClineSessionRecord {
  sessionId: string;
  dirPath: string;
  startedAtMs: number;
  mtimeMs: number;
  meta: ClineSessionMeta;
  messages: ClineMessage[];
  compacted: boolean;
  compactionEvents: number;
}

const CLINE_FAST_CANONICAL_TOOLS = new Set([
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
  "run_script",
]);

const READONLY_SIMPLE_CMDS = new Set([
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
  "test-path",
]);

const NULL_REDIRECT_TARGET_RE = /^(?:\/dev\/null|nul|\$null)$/i;

const BENIGN_GLUE_CMDS = new Set([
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
  "more",
]);

const FIND_MUTATING_ARGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

const FD_MUTATING_ARGS = new Set(["-x", "--exec", "-X", "--exec-batch"]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

const GIT_GLOBAL_BOOL_FLAGS = new Set([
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
  "--no-optional-locks",
]);

const GIT_ALWAYS_READONLY_SUBCMDS = new Set([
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
  "check-ignore",
]);

const GIT_BRANCH_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format",
]);

const KNOWN_SYSTEM_BIN_PREFIXES = [
  "/bin/",
  "/usr/bin/",
  "/usr/local/bin/",
  "/opt/homebrew/bin/",
];

interface ShellToken {
  value: string;
  quoted: boolean;
  isEnvAssign: boolean;
}

function normalizeToolName(raw: string | undefined): string {
  if (!raw) return "unknown";
  const trimmed = raw.trim();
  const mcpMatch = /^(?:cline-fast|fast)__(.+)$/.exec(trimmed);
  if (mcpMatch?.[1] && CLINE_FAST_CANONICAL_TOOLS.has(mcpMatch[1])) {
    return mcpMatch[1];
  }
  return trimmed;
}

function parseInputObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

const OUTPUT_CUTOFF_RE = /cut off because it reached the model/i;

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      chunks.push(part);
    } else if (part && typeof part === "object") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") chunks.push(text);
    }
  }
  return chunks.join("\n");
}

function extractReadFilePaths(input: Record<string, unknown> | null): string[] {
  if (!input) return [];
  const seen = new Set<string>();
  const addPath = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (trimmed) seen.add(trimmed);
  };

  let filesVal: unknown = input.files;
  if (typeof filesVal === "string") {
    try {
      filesVal = JSON.parse(filesVal) as unknown;
    } catch {
      filesVal = null;
    }
  }
  if (Array.isArray(filesVal)) {
    for (const item of filesVal) {
      if (typeof item === "string") {
        addPath(item);
      } else if (item && typeof item === "object") {
        const obj = item as { path?: unknown; file_path?: unknown };
        addPath(obj.path ?? obj.file_path);
      }
    }
  }
  addPath(input.path ?? input.file_path);
  return [...seen];
}

export function countLogicalActions(toolName: string, input: Record<string, unknown> | null): number {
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

/**
 * Splits a shell command string into top-level command segments across
 * `&&`, `||`, `|`, `;`, and newlines while respecting quoting and redirections.
 * Returns null if the command contains unsafe/mutating shell constructs
 * (non-/dev/null output redirections, heredocs, command substitutions,
 * subshells, or backgrounding).
 */
function parseSafeShellSegments(cmd: string): ShellToken[][] | null {
  const segments: ShellToken[][] = [];
  let current: ShellToken[] = [];
  const len = cmd.length;
  let i = 0;

  const pushSegment = (): void => {
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };

  const readWord = (): ShellToken | null => {
    let value = "";
    let quoted = false;
    let hasChars = false;
    let isEnvAssign = false;
    while (i < len) {
      const ch = cmd[i]!;
      if (ch === "'") {
        quoted = true;
        hasChars = true;
        i += 1;
        while (i < len && cmd[i] !== "'") {
          value += cmd[i]!;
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
          const inner = cmd[i]!;
          if (inner === "\\" && i + 1 < len) {
            const nxt = cmd[i + 1]!;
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
          if (inner === "`" || (inner === "$" && cmd[i + 1] === "(")) {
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
          const nxt = cmd[i + 1]!;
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
      if (ch === "`" || (ch === "$" && cmd[i + 1] === "(")) {
        return null;
      }
      if (
        ch === " " ||
        ch === "\t" ||
        ch === "\r" ||
        ch === "\n" ||
        ch === "|" ||
        ch === "&" ||
        ch === ";" ||
        ch === "<" ||
        ch === ">" ||
        ch === "(" ||
        ch === ")"
      ) {
        break;
      }
      if (
        ch === "=" &&
        !quoted &&
        !isEnvAssign &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(value)
      ) {
        isEnvAssign = true;
      }
      value += ch;
      hasChars = true;
      i += 1;
    }
    return hasChars
      ? { value, quoted, isEnvAssign }
      : { value: "", quoted: false, isEnvAssign: false };
  };

  while (i < len) {
    const ch = cmd[i]!;

    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }

    if (ch === "\\" && (cmd[i + 1] === "\n" || (cmd[i + 1] === "\r" && cmd[i + 2] === "\n"))) {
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
        while (i < len && (cmd[i] === " " || cmd[i] === "\t")) i += 1;
        const target = readWord();
        if (!target || !NULL_REDIRECT_TARGET_RE.test(target.value)) return null;
        continue;
      }
      return null;
    }

    if (ch === "(" || ch === ")") {
      return null;
    }

    // Check for fd-prefixed redirection like `2>/dev/null`, `2>&1`, `1>file`
    const savedPos = i;
    let hasFdPrefix = false;
    while (i < len && cmd[i]! >= "0" && cmd[i]! <= "9") {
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
        // Fd duplication / close: `2>&1`, `>&2`, `2>&-`
        i += 1;
        while (i < len && (cmd[i] === " " || cmd[i] === "\t")) i += 1;
        const target = readWord();
        if (!target || !/^(?:\d+|-)$/.test(target.value)) return null;
        continue;
      }
      if (cmd[i] === ">" || cmd[i] === "|") i += 1;
      while (i < len && (cmd[i] === " " || cmd[i] === "\t")) i += 1;
      const target = readWord();
      if (!target || !NULL_REDIRECT_TARGET_RE.test(target.value)) return null;
      continue;
    }

    if (op === "<") {
      if (cmd[i + 1] === "<") {
        if (cmd[i + 2] === "<") {
          i += 3;
          while (i < len && (cmd[i] === " " || cmd[i] === "\t")) i += 1;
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
      while (i < len && (cmd[i] === " " || cmd[i] === "\t")) i += 1;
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

function normalizeCommandName(raw: string): string {
  for (const prefix of KNOWN_SYSTEM_BIN_PREFIXES) {
    if (raw.startsWith(prefix)) {
      const rest = raw.slice(prefix.length);
      if (rest && !rest.includes("/")) return rest;
    }
  }
  return raw;
}

function isSedMutating(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a === "--in-place" || a.startsWith("--in-place=")) return true;
    if (a === "-e" || a === "-f" || a === "--expression" || a === "--file") {
      i += 1;
      continue;
    }
    if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const flag = a[j]!;
        if (flag === "e" || flag === "f") break;
        if (flag === "i") return true;
      }
    }
  }
  return false;
}

function isAwkMutating(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a === "-i" && args[i + 1] === "inplace") return true;
    if (a === "-iinplace" || a === "--include=inplace") return true;
    if (a === "--include" && args[i + 1] === "inplace") return true;
  }
  return false;
}

function isReadonlyGitBranch(args: string[]): boolean {
  let explicitList = false;
  let positionalCount = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      positionalCount += args.length - i - 1;
      break;
    }
    if (a === "--list") {
      explicitList = true;
      continue;
    }
    if (
      a === "--delete" ||
      a === "--move" ||
      a === "--copy" ||
      a === "--force" ||
      a === "--unset-upstream" ||
      a === "--edit-description" ||
      a === "--create-reflog" ||
      a === "--track" ||
      a === "--no-track" ||
      a === "--set-upstream-to" ||
      a.startsWith("--set-upstream-to=")
    ) {
      return false;
    }
    if (GIT_BRANCH_VALUE_FLAGS.has(a)) {
      if (
        a === "--contains" ||
        a === "--no-contains" ||
        a === "--merged" ||
        a === "--no-merged" ||
        a === "--points-at"
      ) {
        explicitList = true;
      }
      if (args[i + 1] && !args[i + 1]!.startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (a.startsWith("--")) {
      const flagName = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
      if (
        flagName === "--contains" ||
        flagName === "--no-contains" ||
        flagName === "--merged" ||
        flagName === "--no-merged" ||
        flagName === "--points-at"
      ) {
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

function isReadonlyGitRemote(args: string[]): boolean {
  for (const a of args) {
    if (a === "-v" || a === "--verbose") continue;
    if (a === "show" || a === "get-url") return true;
    return false;
  }
  return true;
}

function isReadonlyGitTag(args: string[]): boolean {
  let explicitList = false;
  let positionalCount = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      positionalCount += args.length - i - 1;
      break;
    }
    if (a === "-l" || a === "--list" || a === "--verify") {
      explicitList = true;
      continue;
    }
    if (
      a === "--delete" ||
      a === "--annotate" ||
      a === "--sign" ||
      a === "--force" ||
      a === "--message" ||
      a.startsWith("--message=") ||
      a === "--file" ||
      a.startsWith("--file=") ||
      a === "--local-user" ||
      a.startsWith("--local-user=")
    ) {
      return false;
    }
    if (GIT_BRANCH_VALUE_FLAGS.has(a)) {
      if (
        a === "--contains" ||
        a === "--no-contains" ||
        a === "--merged" ||
        a === "--no-merged" ||
        a === "--points-at"
      ) {
        explicitList = true;
      }
      if (args[i + 1] && !args[i + 1]!.startsWith("-")) {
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
      if (
        flagName === "--contains" ||
        flagName === "--no-contains" ||
        flagName === "--merged" ||
        flagName === "--no-merged" ||
        flagName === "--points-at"
      ) {
        explicitList = true;
      }
      continue;
    }
    positionalCount += 1;
  }
  return explicitList || positionalCount === 0;
}

function isReadonlyGit(args: string[]): boolean {
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx]!;
    if (!a.startsWith("-")) break;
    if (GIT_GLOBAL_BOOL_FLAGS.has(a)) {
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(a)) {
      idx += 2;
      continue;
    }
    if (
      (a.startsWith("-C") && a.length > 2) ||
      (a.startsWith("-c") && a.length > 2) ||
      a.startsWith("--git-dir=") ||
      a.startsWith("--work-tree=") ||
      a.startsWith("--namespace=") ||
      a.startsWith("--super-prefix=") ||
      a.startsWith("--config-env=")
    ) {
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

function classifyShellSegment(
  tokens: ShellToken[],
): "readonly_search" | "benign_glue" | "other" {
  let idx = 0;
  while (idx < tokens.length && tokens[idx]!.isEnvAssign) {
    idx += 1;
  }
  if (idx >= tokens.length) return "benign_glue";

  if (normalizeCommandName(tokens[idx]!.value) === "env") {
    idx += 1;
    while (idx < tokens.length) {
      const t = tokens[idx]!;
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

  const cmdName = normalizeCommandName(tokens[idx]!.value);
  const lowerCmd = cmdName.toLowerCase();
  const args = tokens.slice(idx + 1).map((t) => t.value);

  if (READONLY_SIMPLE_CMDS.has(cmdName) || READONLY_SIMPLE_CMDS.has(lowerCmd)) {
    return "readonly_search";
  }
  if (cmdName === "find") {
    return args.some((a) => FIND_MUTATING_ARGS.has(a))
      ? "other"
      : "readonly_search";
  }
  if (cmdName === "fd") {
    return args.some(
      (a) =>
        FD_MUTATING_ARGS.has(a) ||
        a.startsWith("--exec=") ||
        a.startsWith("--exec-batch="),
    )
      ? "other"
      : "readonly_search";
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

export function isReadonlyShellCommand(cmd: string): boolean {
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

async function readJsonSafe(filePath: string): Promise<unknown | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export async function loadClineSession(sessionPath: string): Promise<ClineSessionRecord | null> {
  const resolved = path.resolve(sessionPath);
  const st = await fs.stat(resolved).catch(() => null);
  if (!st) return null;

  let dirPath = resolved;
  let sessionId = path.basename(resolved);
  let messagesPath = path.join(dirPath, `${sessionId}.messages.json`);
  let metaPath = path.join(dirPath, `${sessionId}.json`);
  let compPath = path.join(dirPath, `${sessionId}.compaction.json`);

  if (st.isFile()) {
    dirPath = path.dirname(resolved);
    const base = path.basename(resolved);
    sessionId = base.replace(/\.(?:messages|compaction)?\.json$/, "");
    messagesPath = resolved.endsWith(".messages.json")
      ? resolved
      : path.join(dirPath, `${sessionId}.messages.json`);
    metaPath = path.join(dirPath, `${sessionId}.json`);
    compPath = path.join(dirPath, `${sessionId}.compaction.json`);
  }

  const rawMessages = await readJsonSafe(messagesPath);
  if (!rawMessages) return null;

  const messages: ClineMessage[] = Array.isArray(rawMessages)
    ? (rawMessages as ClineMessage[])
    : Array.isArray((rawMessages as { messages?: unknown }).messages)
      ? ((rawMessages as { messages: ClineMessage[] }).messages)
      : [];

  const rawMeta = await readJsonSafe(metaPath);
  const meta: ClineSessionMeta =
    rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
      ? (rawMeta as ClineSessionMeta)
      : {};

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
    compactionEvents,
  };
}

export async function discoverClineSessions(
  sessionsRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const root = sessionsRoot
    ? path.resolve(sessionsRoot)
    : path.join(getClineDataDir(env), "sessions");
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err && typeof err.code === "string"
        ? err.code
        : "";
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(
        `permission denied (${code}) accessing sessions directory: ${root} — check agent/OS sandbox read access to the Cline sessions directory or run outside sandbox`,
      );
    }
    return [];
  }
  const dirs = entries
    .filter((e) => e.isDirectory() && e.name.startsWith("session_"))
    .map((e) => path.join(root, e.name));
  return dirs.sort();
}

export async function readHookToolDurations(
  hooksLogPath: string,
  allowedSessionIds?: Set<string>,
): Promise<Record<string, ToolDurationSummary>> {
  const buckets = new Map<string, number[]>();
  const exists = await fs.stat(hooksLogPath).catch(() => null);
  if (!exists || !exists.isFile()) return {};

  const rl = readline.createInterface({
    input: createReadStream(hooksLogPath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line.includes('"tool_result"')) continue;
    try {
      const obj = JSON.parse(line) as {
        hookName?: string;
        sessionContext?: { rootSessionId?: string };
        tool_result?: { name?: string; durationMs?: number };
        postToolUse?: { toolName?: string; executionTimeMs?: number };
      };
      if (obj.hookName !== "tool_result") continue;
      if (
        allowedSessionIds &&
        obj.sessionContext?.rootSessionId &&
        !allowedSessionIds.has(obj.sessionContext.rootSessionId)
      ) {
        continue;
      }
      const name = normalizeToolName(
        obj.tool_result?.name || obj.postToolUse?.toolName,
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
      // Skip malformed line
    }
  }

  const summary: Record<string, ToolDurationSummary> = {};
  for (const [name, list] of buckets.entries()) {
    list.sort((a, b) => a - b);
    const medianMs = list[Math.floor(list.length / 2)] ?? 0;
    const p95Ms = list[Math.min(list.length - 1, Math.floor(list.length * 0.95))] ?? 0;
    summary[name] = { count: list.length, medianMs, p95Ms };
  }
  return summary;
}

export function computeMetricsFromSessions(
  records: ClineSessionRecord[],
  toolDurationsMs?: Record<string, ToolDurationSummary>,
): ClineBenchmarkMetrics {
  const models: Record<string, number> = {};
  const clineFastToolCalls: Record<string, number> = {};
  const toolResultBytesByTool: Record<string, number> = {};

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
  const dupStatsByPath = new Map<string, { reads: number; excessReads: number }>();

  for (const sess of records) {
    if (sess.compacted) {
      compactedSessions += 1;
      compactionCount += sess.compactionEvents;
    }
    const modelId = sess.meta.model?.trim() || "unknown";
    models[modelId] = (models[modelId] ?? 0) + 1;

    let sessionUsedClineFast = false;
    let lastEditedPath: string | null = null;
    let prevInputTokens: number | null = null;
    const sessionReadCounts = new Map<string, number>();

    for (const msg of sess.messages) {
      const parts = Array.isArray(msg.content) ? msg.content : [];
      if (msg.role === "assistant") {
        assistantTurns += 1;
        const inTok = msg.metrics?.inputTokens;
        const outTok = msg.metrics?.outputTokens;
        const cacheTok = msg.metrics?.cacheReadTokens;
        if (typeof inTok === "number" && Number.isFinite(inTok) && inTok > 0) {
          if (prevInputTokens !== null && prevInputTokens - inTok > 10_000) {
            compactionDrops += 1;
          }
          prevInputTokens = inTok;
          totalInputTokens += inTok;
          turnsWithInputTokens += 1;
          if (inTok > peakInputTokens) peakInputTokens = inTok;
          if (inTok >= 48_000) over48kTurns += 1;
        }
        if (typeof outTok === "number" && Number.isFinite(outTok) && outTok > 0) {
          totalOutputTokens += outTok;
        }
        if (typeof cacheTok === "number" && Number.isFinite(cacheTok) && cacheTok > 0) {
          totalCacheReadTokens += cacheTok;
        }

        const calls = parts.filter(
          (p): p is ClineToolCallPart =>
            Boolean(p) &&
            typeof p === "object" &&
            ((p as ClineToolCallPart).type === "tool_use" ||
              (p as ClineToolCallPart).type === "tool-call"),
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
            const cmds = Array.isArray(inputObj?.commands)
              ? inputObj.commands
              : typeof inputObj?.command === "string"
                ? [inputObj.command]
                : [];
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
            const targetPath =
              typeof inputObj?.path === "string"
                ? inputObj.path
                : typeof inputObj?.file_path === "string"
                  ? inputObj.file_path
                  : "";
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
            const tr = part as ClineToolResultPart & { isError?: boolean; is_error?: boolean };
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
                const ops = Number.parseInt(opMatch[1]!, 10);
                if (Number.isFinite(ops) && ops > 0) {
                  runScriptInternalOps += ops;
                  logicalActions += Math.max(0, ops - 1);
                }
              }
              if (
                tr.isError === true ||
                tr.is_error === true ||
                /^\s*(?:Error:|ReferenceError:|SyntaxError:|TypeError:|RangeError:)/.test(txt) ||
                rawStr.startsWith('{"error":')
              ) {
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

  let topDuplicateFileRead: { path: string; reads: number; excessReads: number } | undefined;
  for (const [fp, st] of dupStatsByPath.entries()) {
    if (
      !topDuplicateFileRead ||
      st.excessReads > topDuplicateFileRead.excessReads ||
      (st.excessReads === topDuplicateFileRead.excessReads && st.reads > topDuplicateFileRead.reads) ||
      (st.excessReads === topDuplicateFileRead.excessReads &&
        st.reads === topDuplicateFileRead.reads &&
        fp < topDuplicateFileRead.path)
    ) {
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
    turnsPer10Actions:
      logicalActions > 0 ? +((assistantTurns / logicalActions) * 10).toFixed(2) : 0,
    avgBatchSize:
      totalToolCalls > 0 ? +(logicalActions / totalToolCalls).toFixed(2) : 0,
    singleToolTurns,
    multiToolTurns,
    singleToolRatio:
      toolTurns > 0 ? +(singleToolTurns / toolTurns).toFixed(4) : 0,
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
    kvCacheHitRate:
      totalInputTokens > 0
        ? +(totalCacheReadTokens / totalInputTokens).toFixed(4)
        : 0,
    avgInputTokens:
      turnsWithInputTokens > 0
        ? Math.round(totalInputTokens / turnsWithInputTokens)
        : 0,
    peakInputTokens,
    over48kContextRatio:
      turnsWithInputTokens > 0
        ? +(over48kTurns / turnsWithInputTokens).toFixed(4)
        : 0,
    toolResultBytesTotal,
    toolResultBytesByTool,
    outputCutoffs,
    compactionDrops,
    duplicateFileReads,
    ...(topDuplicateFileRead ? { topDuplicateFileRead } : {}),
    ...(toolDurationsMs && Object.keys(toolDurationsMs).length > 0
      ? { toolDurationsMs }
      : {}),
  };
}

export async function analyzeClineSessions(
  paths: string[],
  options: ClineSessionAnalyzeOptions = {},
): Promise<ClineUsageSplitMetrics> {
  const loaded: ClineSessionRecord[] = [];
  for (const p of paths) {
    const rec = await loadClineSession(p);
    if (rec) loaded.push(rec);
  }

  let filtered = loaded.filter((s) => {
    if (options.sinceMs !== undefined && s.startedAtMs < options.sinceMs) return false;
    if (options.untilMs !== undefined && s.startedAtMs > options.untilMs) return false;
    if (options.modelFilter) {
      const m = (s.meta.model || "").toLowerCase();
      if (!m.includes(options.modelFilter.toLowerCase())) return false;
    }
    return true;
  });

  filtered.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (options.recent !== undefined && options.recent > 0) {
    filtered = filtered.slice(0, options.recent);
  }

  const sessionIds = new Set(filtered.map((s) => s.sessionId));
  const hooksDurations = options.hooksLogPath
    ? await readHookToolDurations(options.hooksLogPath, sessionIds)
    : undefined;

  const withFast: ClineSessionRecord[] = [];
  const withoutFast: ClineSessionRecord[] = [];
  for (const s of filtered) {
    const hasFast = s.messages.some(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.content) &&
        m.content.some((p) => {
          if (!p || typeof p !== "object") return false;
          const part = p as ClineToolCallPart;
          return (
            (part.type === "tool_use" || part.type === "tool-call") &&
            CLINE_FAST_CANONICAL_TOOLS.has(normalizeToolName(part.name || part.toolName))
          );
        }),
    );
    if (hasFast) withFast.push(s);
    else withoutFast.push(s);
  }

  return {
    overall: computeMetricsFromSessions(filtered, hooksDurations),
    withClineFast: computeMetricsFromSessions(withFast),
    withoutClineFast: computeMetricsFromSessions(withoutFast),
  };
}

export interface CodeModeSplitMetrics {
  standardFast: ClineBenchmarkMetrics;
  withCodeMode: ClineBenchmarkMetrics;
}

export async function analyzeCodeModeComparison(
  paths: string[],
  options: ClineSessionAnalyzeOptions = {},
): Promise<CodeModeSplitMetrics> {
  const loaded: ClineSessionRecord[] = [];
  for (const p of paths) {
    const rec = await loadClineSession(p);
    if (rec) loaded.push(rec);
  }

  let filtered = loaded.filter((s) => {
    if (options.sinceMs !== undefined && s.startedAtMs < options.sinceMs) return false;
    if (options.untilMs !== undefined && s.startedAtMs > options.untilMs) return false;
    if (options.modelFilter) {
      const m = (s.meta.model || "").toLowerCase();
      if (!m.includes(options.modelFilter.toLowerCase())) return false;
    }
    return true;
  });

  filtered.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (options.recent !== undefined && options.recent > 0) {
    filtered = filtered.slice(0, options.recent);
  }

  const standardFast: ClineSessionRecord[] = [];
  const withCodeMode: ClineSessionRecord[] = [];
  for (const s of filtered) {
    let usesFast = false;
    let usesRunScript = false;
    for (const m of s.messages) {
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const p of m.content) {
        if (!p || typeof p !== "object") continue;
        const part = p as ClineToolCallPart;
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
    withCodeMode: computeMetricsFromSessions(withCodeMode),
  };
}

export function formatMetricsReport(
  label: string,
  m: ClineBenchmarkMetrics,
): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const kb = (b: number) => `${(b / 1024).toFixed(1)} KB`;
  const topDupSuffix = m.topDuplicateFileRead
    ? ` (top: ${path.posix.basename(m.topDuplicateFileRead.path.replace(/\\/g, "/"))} x${m.topDuplicateFileRead.reads})`
    : "";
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
    `Diagnostics: output cutoffs=${m.outputCutoffs}, compaction drops(>10K)=${m.compactionDrops}, duplicate read_files=${m.duplicateFileReads}${topDupSuffix}`,
  ];
  const fastEntries = Object.entries(m.clineFastToolCalls);
  if (fastEntries.length > 0) {
    lines.push(
      `cline-fast calls: ${fastEntries
        .map(([k, v]) =>
          k === "run_checks"
            ? `${k}=${v} (full=${m.runChecksFullMode}, single-cmd=${m.runChecksSingleCmd})`
            : k === "run_script"
              ? `${k}=${v} (ops=${m.runScriptInternalOps}, err=${m.runScriptErrors})`
              : `${k}=${v}`,
        )
        .join(", ")}`,
    );
  }
  const topBytes = Object.entries(m.toolResultBytesByTool)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);
  if (topBytes.length > 0) {
    lines.push(
      `Top tool bytes: ${topBytes.map(([k, v]) => `${k}=${kb(v)}`).join(", ")}`,
    );
  }
  return lines.join("\n");
}

export function formatCompareReport(
  before: ClineBenchmarkMetrics,
  after: ClineBenchmarkMetrics,
): string {
  const deltaPct = (a: number, b: number) => {
    if (a === 0) return "n/a";
    const d = ((b - a) / a) * 100;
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
    `Duplicate read_files:  ${before.duplicateFileReads} -> ${after.duplicateFileReads}`,
  ].join("\n");
}
