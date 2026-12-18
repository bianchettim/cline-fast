import { spawn, type ChildProcess } from "node:child_process";
import fsSync, { promises as fs } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import util from "node:util";
import { runApplyEdits, type ApplyEditsInput } from "./apply-edits.js";
import {
  runBatchSearch,
  type BatchSearchInput,
  type SearchQuery,
} from "./batch-search.js";
import {
  runQuickOutline,
  runReadSlices,
  type QuickOutlineInput,
  type ReadSlicesInput,
} from "./read-slices.js";
import { runChecks, type RunChecksInput } from "./run-checks.js";
import { isPlainObject } from "../utils/arg-validation.js";
import {
  detectUtf16Bom,
  globToRegExp,
  hasUtf8Bom,
  isLikelyBinary,
  resolvePath,
  walkFiles,
} from "../utils/fs-utils.js";
import {
  DEFAULT_INLINE_MAX_BYTES,
  truncateWithByteNotice,
  truncateWithNotice,
} from "../utils/output-filter.js";
import {
  reserveSpill,
  resolveSpillDir,
  type SpillToolName,
} from "../utils/spill.js";

export const MAX_SCRIPT_CODE_BYTES = 64 * 1024;
export const MAX_SCRIPT_RPC_CALLS = 40;
export const DEFAULT_SCRIPT_TIMEOUT_SEC = 30;
export const MAX_SCRIPT_TIMEOUT_SEC = 120;
const MAX_CHILD_CONSOLE_BYTES = 512 * 1024;
const MAX_READ_LINES_BYTES = 128 * 1024;
const MAX_READ_SPILL_BYTES = 256 * 1024;
const MAX_TEXT_FILE_SIZE_BYTES = 10 * 1024 * 1024;

export const CODE_MODE_API_DTS = [
  "```ts",
  "// Async JS (ES2022+): top-level await & return supported; no TS type annotations; no network/env access.",
  "interface FastResult { text: string; isError: boolean; spillPath?: string; }",
  "interface LineSlice { path: string; totalLines: number; startLine: number; endLine: number; lines: string[]; text: string; }",
  "interface GrepHit { file: string; line: number; text: string; }",
  "declare const cwd: string;",
  "declare const fast: {",
  "  grep(pattern: string, opts?: { path?: string; glob?: string; fileType?: string; regex?: boolean; caseSensitive?: boolean; maxResults?: number }): Promise<GrepHit[]>;",
  "  listFiles(glob?: string, opts?: { path?: string; maxFiles?: number }): Promise<string[]>;",
  "  readLines(path: string, startLine?: number, endLine?: number): Promise<LineSlice>;",
  "  readSpill(spillPath: string, startLine?: number, endLine?: number): Promise<LineSlice>;",
  "  search(input: Record<string, unknown> | Array<Record<string, unknown>>): Promise<FastResult>;",
  "  outline(input: string | string[] | { paths: string[]; mode?: \"outline\" | \"skeleton\"; maxChars?: number }): Promise<FastResult>;",
  "  slices(input: string[] | Record<string, unknown>): Promise<FastResult>;",
  "  edit(input: { edits: Array<Record<string, unknown>>; dryRun?: boolean; bestEffort?: boolean; diff?: boolean; verify?: string }): Promise<FastResult>;",
  "  check(commands: string[] | Record<string, unknown>): Promise<FastResult>;",
  "};",
  "```",
].join("\n");

export interface GrepHit {
  file: string;
  line: number;
  text: string;
}

export interface LineSlice {
  path: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  lines: string[];
  text: string;
}

export interface FastToolCallResult {
  text: string;
  isError: boolean;
  spillPath?: string;
}

export interface RunScriptInput {
  code: string;
  cwd?: string;
  timeoutSec?: number;
  maxChars?: number;
}

export interface RunScriptOptions {
  maxBytes?: number;
  budgetSec?: number;
  signal?: AbortSignal;
  allowEdits?: boolean;
  allowChecks?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface RunScriptResult {
  text: string;
  isError: boolean;
}

const VALIDATION_EXAMPLE =
  'Example: {"code":"const hits = await fast.grep(\'TODO\'); return hits.slice(0, 10);"}';

const SPILL_FOOTER_EXTRACT_RE =
  /\n\.\.\. \[Full output saved: (.+?) \([^)]+\); inspect with read_files\(start_line, end_line\) or batch_search\]$/;

const SAFE_CHILD_ENV_KEYS = [
  "PATH",
  "Path",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SystemRoot",
  "ComSpec",
] as const;

export function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match =
    /^```(?:js|javascript|ts|typescript|mjs|cjs)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(
      trimmed,
    );
  return match ? match[1]! : raw;
}

export function parseBatchSearchGrepHits(text: string): GrepHit[] {
  const hits: GrepHit[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let currentFile: string | null = null;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("## Query ") || line.startsWith("... [")) {
      currentFile = null;
      continue;
    }
    if (line === "(no matches)") {
      currentFile = null;
      continue;
    }
    if (line.startsWith("  ... (+")) {
      continue;
    }
    const matchLine = /^  (\d+): (.*)$/.exec(line);
    if (matchLine && currentFile) {
      hits.push({
        file: currentFile,
        line: Number.parseInt(matchLine[1]!, 10),
        text: matchLine[2] ?? "",
      });
      continue;
    }
    if (/^  \d+- /.test(line)) {
      continue;
    }
    if (!line.startsWith(" ")) {
      currentFile = line.trim();
    }
  }

  return hits;
}

function buildSanitizedChildEnv(parentEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
  };
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const val = parentEnv[key];
    if (typeof val === "string" && val.length > 0) {
      clean[key] = val;
    }
  }
  return clean;
}

function extractSpillPathFromToolText(text: string): string | undefined {
  const match = SPILL_FOOTER_EXTRACT_RE.exec(text);
  return match ? match[1] : undefined;
}

function clampBoundedInt(
  raw: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function isSameOrSubdir(candidate: string, root: string): boolean {
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  const cNorm = caseInsensitive ? candidate.toLowerCase() : candidate;
  const rNorm = caseInsensitive ? root.toLowerCase() : root;
  const rel = path.relative(rNorm, cNorm);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function canonicalRealpathSync(p: string): string {
  return typeof fsSync.realpathSync.native === "function"
    ? fsSync.realpathSync.native(p)
    : fsSync.realpathSync(p);
}

async function readFileLineSlice(
  absPath: string,
  displayPath: string,
  startLineArg: unknown,
  endLineArg: unknown,
  defaultSpan: number,
  maxSpan: number,
  maxSliceBytes: number,
): Promise<LineSlice> {
  const stat = await fs.stat(absPath);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${displayPath}`);
  }
  if (stat.size > MAX_TEXT_FILE_SIZE_BYTES) {
    throw new Error(
      `File exceeds ${MAX_TEXT_FILE_SIZE_BYTES} bytes limit: ${displayPath}`,
    );
  }
  const buf = await fs.readFile(absPath);
  const utf16 = detectUtf16Bom(buf);
  if (utf16) {
    throw new Error(`UTF-16 encoded file not supported (${utf16}): ${displayPath}`);
  }
  if (isLikelyBinary(buf)) {
    throw new Error(`Binary file cannot be read as text: ${displayPath}`);
  }

  const rawText = (hasUtf8Bom(buf) ? buf.subarray(3) : buf)
    .toString("utf8")
    .replace(/\r\n/g, "\n");
  const allLines = rawText.length === 0 ? [] : rawText.split("\n");
  if (allLines.length > 0 && allLines.at(-1) === "") {
    allLines.pop();
  }
  const totalLines = allLines.length;

  const startLine = clampBoundedInt(
    startLineArg,
    1,
    Math.max(1, totalLines),
    1,
  );
  const defaultEnd = Math.min(totalLines, startLine + defaultSpan - 1);
  let endLine =
    endLineArg === undefined || endLineArg === null
      ? defaultEnd
      : clampBoundedInt(endLineArg, startLine, Math.max(startLine, totalLines), defaultEnd);
  if (endLine - startLine + 1 > maxSpan) {
    endLine = startLine + maxSpan - 1;
  }
  endLine = Math.min(totalLines, endLine);

  const selected: string[] = [];
  let bytesUsed = 0;
  for (let ln = startLine; ln <= endLine; ln++) {
    const lineText = allLines[ln - 1] ?? "";
    const lineBytes = Buffer.byteLength(lineText, "utf8") + (selected.length > 0 ? 1 : 0);
    if (selected.length > 0 && bytesUsed + lineBytes > maxSliceBytes) {
      break;
    }
    selected.push(lineText);
    bytesUsed += lineBytes;
  }

  const actualEndLine = selected.length > 0 ? startLine + selected.length - 1 : startLine - 1;
  return {
    path: displayPath,
    totalLines,
    startLine: totalLines === 0 ? 0 : startLine,
    endLine: totalLines === 0 ? 0 : actualEndLine,
    lines: selected,
    text: selected.join("\n"),
  };
}

const CHILD_HARNESS_SOURCE = `
import util from "node:util";

const ipcSend = typeof process.send === "function" ? process.send.bind(process) : null;
if (!ipcSend) {
  throw new Error("run_script harness requires an active Node IPC channel.");
}

let rpcSeq = 0;
const pendingRpc = new Map();

function sanitizeReturnValue(value, depth = 0, seen = new WeakSet()) {
  if (
    value === undefined ||
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "bigint") {
    return value.toString() + "n";
  }
  if (typeof value === "function" || typeof value === "symbol") {
    return String(value);
  }
  if (depth >= 8) {
    return "[MaxDepth]";
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    if (value instanceof Error) {
      return { name: value.name, message: value.message };
    }
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeReturnValue(item, depth + 1, seen));
    }
    if (value instanceof Set) {
      return Array.from(value, (item) => sanitizeReturnValue(item, depth + 1, seen));
    }
    if (value instanceof Map) {
      const obj = {};
      for (const [k, v] of value.entries()) {
        obj[String(k)] = sanitizeReturnValue(v, depth + 1, seen);
      }
      return obj;
    }
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = sanitizeReturnValue(value[key], depth + 1, seen);
    }
    return out;
  }
  return String(value);
}

function sendDone(payload) {
  ipcSend({ type: "done", ...payload }, undefined, undefined, () => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 250).unref();
}

function callRpc(method, args) {
  const id = ++rpcSeq;
  return new Promise((resolve, reject) => {
    pendingRpc.set(id, { resolve, reject });
    ipcSend({ type: "rpc", id, method, args });
  });
}

const disabledNetwork = (name) => () => {
  throw new Error("Network access (" + name + ") is disabled in run_script; use fast.* workspace tools instead.");
};

try {
  globalThis.fetch = disabledNetwork("fetch");
} catch {}
try {
  globalThis.WebSocket = class DisabledWebSocket {
    constructor() {
      throw new Error("Network access (WebSocket) is disabled in run_script; use fast.* workspace tools instead.");
    }
  };
} catch {}

const fast = Object.freeze({
  grep: (pattern, opts) => callRpc("grep", [pattern, opts]),
  listFiles: (glob, opts) => callRpc("listFiles", [glob, opts]),
  readLines: (filePath, startLine, endLine) => callRpc("readLines", [filePath, startLine, endLine]),
  readSpill: (spillPath, startLine, endLine) => callRpc("readSpill", [spillPath, startLine, endLine]),
  search: (input) => callRpc("search", [input]),
  outline: (input) => callRpc("outline", [input]),
  slices: (input) => callRpc("slices", [input]),
  edit: (input) => callRpc("edit", [input]),
  check: (commands) => callRpc("check", [commands]),
});

const MAX_LOG_BYTES = ${MAX_CHILD_CONSOLE_BYTES};
const logs = [];
let logBytes = 0;
let logsTruncated = false;

function appendLog(prefix, args) {
  if (logsTruncated) return;
  const formatted = prefix + util.format(...args);
  const bytes = Buffer.byteLength(formatted, "utf8") + 1;
  if (logBytes + bytes > MAX_LOG_BYTES) {
    logsTruncated = true;
    return;
  }
  logs.push(formatted);
  logBytes += bytes;
}

const capturedConsole = Object.freeze({
  log: (...args) => appendLog("", args),
  info: (...args) => appendLog("", args),
  warn: (...args) => appendLog("[warn] ", args),
  error: (...args) => appendLog("[error] ", args),
  dir: (obj) => appendLog("", [util.inspect(obj, { depth: 4, maxArrayLength: 100 })]),
});

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
let started = false;

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "rpc_result") {
    const entry = pendingRpc.get(msg.id);
    if (!entry) return;
    pendingRpc.delete(msg.id);
    if (msg.ok) entry.resolve(msg.value);
    else entry.reject(new Error(String(msg.error || "RPC error")));
    return;
  }
  if (msg.type === "run" && !started) {
    started = true;
    try {
      const fn = new AsyncFunction(
        "fast",
        "console",
        "cwd",
        "process",
        "fetch",
        "WebSocket",
        "require",
        "__filename",
        "__dirname",
        String(msg.code || ""),
      );
      const result = await fn(
        fast,
        capturedConsole,
        String(msg.cwd || ""),
        undefined,
        disabledNetwork("fetch"),
        globalThis.WebSocket,
        undefined,
        undefined,
        undefined,
      );
      sendDone({
        ok: true,
        hasReturnValue: result !== undefined,
        returnValue: sanitizeReturnValue(result),
        logs,
        logsTruncated,
      });
    } catch (err) {
      const e = err && typeof err === "object" ? err : { message: String(err) };
      sendDone({
        ok: false,
        logs,
        logsTruncated,
        errorName: typeof e.name === "string" ? e.name : "Error",
        errorMessage: typeof e.message === "string" ? e.message : String(err),
      });
    }
  }
});
`;

interface ChildDoneMessage {
  type: "done";
  ok: boolean;
  hasReturnValue?: boolean;
  returnValue?: unknown;
  logs?: string[];
  logsTruncated?: boolean;
  errorName?: string;
  errorMessage?: string;
}

interface ChildRpcMessage {
  type: "rpc";
  id: number;
  method: string;
  args: unknown[];
}

function formatOpSummary(
  totalOps: number,
  opCounts: Record<string, number>,
  durationMs: number,
): string {
  const breakdown = Object.entries(opCounts)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  const opWord = totalOps === 1 ? "op" : "ops";
  return breakdown
    ? `[run_script: ${totalOps} ${opWord} (${breakdown}) in ${durationMs}ms]`
    : `[run_script: 0 ops in ${durationMs}ms]`;
}

function formatScriptReturnValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    const compact = JSON.stringify(value);
    if (compact !== undefined && compact.length <= 160) return compact;
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return util.inspect(value, { depth: 4 });
  }
}

export async function runScript(
  input: RunScriptInput,
  options: RunScriptOptions = {},
): Promise<RunScriptResult> {
  const maxBytes = clampBoundedInt(
    options.maxBytes,
    1_000,
    32_000,
    DEFAULT_INLINE_MAX_BYTES,
  );
  const maxChars = clampBoundedInt(input?.maxChars, 500, maxBytes, maxBytes);
  const budgetSec = clampBoundedInt(
    options.budgetSec,
    1,
    MAX_SCRIPT_TIMEOUT_SEC,
    DEFAULT_SCRIPT_TIMEOUT_SEC,
  );
  const timeoutSec = clampBoundedInt(
    input?.timeoutSec,
    1,
    budgetSec,
    Math.min(DEFAULT_SCRIPT_TIMEOUT_SEC, budgetSec),
  );
  const timeoutMs = timeoutSec * 1000;
  const env = options.env ?? process.env;

  if (!isPlainObject(input) || typeof input.code !== "string" || !input.code.trim()) {
    return {
      text: `Error: 'code' must be a non-empty JavaScript string.\n${VALIDATION_EXAMPLE}`,
      isError: true,
    };
  }
  if (Buffer.byteLength(input.code, "utf8") > MAX_SCRIPT_CODE_BYTES) {
    return {
      text: `Error: 'code' exceeds maximum ${MAX_SCRIPT_CODE_BYTES} UTF-8 bytes limit.`,
      isError: true,
    };
  }

  let resolvedCwd: string;
  try {
    const rawCwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
    resolvedCwd = resolvePath(rawCwd || ".", process.cwd());
    const st = await fs.stat(resolvedCwd);
    if (!st.isDirectory()) {
      return {
        text: `Error: 'cwd' is not a directory: ${input.cwd ?? resolvedCwd}`,
        isError: true,
      };
    }
  } catch (err) {
    return {
      text: `Error: invalid 'cwd' directory: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
  }

  const strippedCode = stripCodeFences(input.code);
  const childEnv = buildSanitizedChildEnv(env);
  const startTime = performance.now();
  const scriptAc = new AbortController();

  const onParentAbort = () => {
    scriptAc.abort();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      return {
        text: "Error: run_script aborted before execution.",
        isError: true,
      };
    }
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  let totalOps = 0;
  const opCounts: Record<string, number> = {};

  const dispatchRpc = async (method: string, args: unknown[]): Promise<unknown> => {
    if (scriptAc.signal.aborted) {
      throw new Error("Script aborted or timed out");
    }
    totalOps += 1;
    if (totalOps > MAX_SCRIPT_RPC_CALLS) {
      throw new Error(
        `Exceeded maximum ${MAX_SCRIPT_RPC_CALLS} fast.* operations per run_script call.`,
      );
    }
    opCounts[method] = (opCounts[method] ?? 0) + 1;

    const elapsedMs = performance.now() - startTime;
    const remainingMs = Math.max(250, timeoutMs - elapsedMs);
    const remainingSec = Math.max(1, Math.ceil(remainingMs / 1000));

    if (method === "search") {
      const arg = args[0];
      const payload: BatchSearchInput = Array.isArray(arg)
        ? { cwd: resolvedCwd, queries: arg as SearchQuery[] }
        : isPlainObject(arg)
          ? { ...(arg as unknown as BatchSearchInput), cwd: typeof arg.cwd === "string" ? resolvePath(arg.cwd, resolvedCwd) : resolvedCwd }
          : { cwd: resolvedCwd, queries: [] };
      const res = await runBatchSearch(payload, { maxBytes: Math.max(maxBytes, 12_000) });
      const spillPath = extractSpillPathFromToolText(res.text);
      return {
        text: res.text,
        isError: res.isError,
        ...(spillPath ? { spillPath } : {}),
      } satisfies FastToolCallResult;
    }

    if (method === "outline") {
      const arg = args[0];
      const payload: QuickOutlineInput =
        typeof arg === "string"
          ? { cwd: resolvedCwd, paths: [arg] }
          : Array.isArray(arg)
            ? { cwd: resolvedCwd, paths: arg as string[] }
            : isPlainObject(arg)
              ? { ...(arg as unknown as QuickOutlineInput), cwd: typeof arg.cwd === "string" ? resolvePath(arg.cwd, resolvedCwd) : resolvedCwd }
              : { cwd: resolvedCwd, paths: [] };
      const res = await runQuickOutline(payload, { maxBytes });
      return { text: res.text, isError: res.isError } satisfies FastToolCallResult;
    }

    if (method === "slices") {
      const arg = args[0];
      const payload: ReadSlicesInput = Array.isArray(arg)
        ? { cwd: resolvedCwd, lineRanges: arg as string[] }
        : isPlainObject(arg)
          ? { ...(arg as unknown as ReadSlicesInput), cwd: typeof arg.cwd === "string" ? resolvePath(arg.cwd, resolvedCwd) : resolvedCwd }
          : { cwd: resolvedCwd };
      const res = await runReadSlices(payload, { maxBytes });
      return { text: res.text, isError: res.isError } satisfies FastToolCallResult;
    }

    if (method === "edit") {
      if (options.allowEdits === false) {
        throw new Error("fast.edit is disabled by policy (allowEdits=false).");
      }
      const arg = args[0];
      const payload: ApplyEditsInput = isPlainObject(arg)
        ? { ...(arg as unknown as ApplyEditsInput), cwd: typeof arg.cwd === "string" ? resolvePath(arg.cwd, resolvedCwd) : resolvedCwd }
        : { cwd: resolvedCwd, edits: [] };
      const res = await runApplyEdits(payload, {
        maxBytes,
        budgetSec: remainingSec,
        signal: scriptAc.signal,
      });
      const spillPath = extractSpillPathFromToolText(res.text);
      return {
        text: res.text,
        isError: res.isError,
        ...(spillPath ? { spillPath } : {}),
      } satisfies FastToolCallResult;
    }

    if (method === "check") {
      if (options.allowChecks === false) {
        throw new Error("fast.check is disabled by policy (allowChecks=false).");
      }
      const arg = args[0];
      const payload: RunChecksInput = Array.isArray(arg)
        ? { cwd: resolvedCwd, commands: arg as string[] }
        : isPlainObject(arg)
          ? { ...(arg as unknown as RunChecksInput), cwd: typeof arg.cwd === "string" ? resolvePath(arg.cwd, resolvedCwd) : resolvedCwd }
          : { cwd: resolvedCwd, commands: [] };
      const res = await runChecks(payload, remainingMs, {
        maxBytes,
        signal: scriptAc.signal,
      });
      const spillPath = extractSpillPathFromToolText(res.text);
      return {
        text: res.text,
        isError: res.isError,
        ...(spillPath ? { spillPath } : {}),
      } satisfies FastToolCallResult;
    }

    if (method === "grep") {
      const pattern = args[0];
      if (typeof pattern !== "string" || !pattern) {
        throw new Error("fast.grep requires a non-empty string pattern.");
      }
      const opts = isPlainObject(args[1]) ? args[1] : {};
      const maxResults = clampBoundedInt(opts.maxResults, 1, 200, 100);
      const q: SearchQuery = {
        type: opts.regex ? "regex" : "text",
        pattern,
        ...(typeof opts.path === "string" && opts.path.trim()
          ? { path: opts.path.trim() }
          : {}),
        ...(typeof opts.glob === "string" && opts.glob.trim()
          ? { glob: opts.glob.trim() }
          : {}),
        ...(typeof opts.fileType === "string" && opts.fileType.trim()
          ? { fileType: opts.fileType.trim() }
          : {}),
        ...(typeof opts.caseSensitive === "boolean"
          ? { caseSensitive: opts.caseSensitive }
          : {}),
        outputMode: "content",
        contextLines: 0,
        maxResults,
      };
      const res = await runBatchSearch(
        { cwd: resolvedCwd, queries: [q], maxChars: 31_000 },
        { maxBytes: 32_000 },
      );
      if (res.isError) {
        throw new Error(res.text);
      }
      return parseBatchSearchGrepHits(res.text);
    }

    if (method === "listFiles") {
      const globPattern =
        typeof args[0] === "string" && args[0].trim() ? args[0].trim() : "*";
      const opts = isPlainObject(args[1]) ? args[1] : {};
      const baseDir =
        typeof opts.path === "string" && opts.path.trim()
          ? resolvePath(opts.path.trim(), resolvedCwd)
          : resolvedCwd;
      const maxFiles = clampBoundedInt(opts.maxFiles, 1, 500, 200);
      const matcher = globPattern === "*" ? undefined : globToRegExp(globPattern);
      const walked = await walkFiles(baseDir, {
        maxFiles,
        maxDirs: 10_000,
        respectGitignore: true,
        ignoreBoundaryRoot: resolvedCwd,
        timeoutMs: Math.min(3_000, remainingMs),
        fileFilter: matcher ? (rel) => matcher.test(rel) : undefined,
      });
      return walked.files;
    }

    if (method === "readLines") {
      const targetPath = args[0];
      if (typeof targetPath !== "string" || !targetPath.trim()) {
        throw new Error("fast.readLines requires a file path string.");
      }
      const absPath = resolvePath(targetPath.trim(), resolvedCwd);
      return readFileLineSlice(
        absPath,
        targetPath.trim(),
        args[1],
        args[2],
        200,
        500,
        MAX_READ_LINES_BYTES,
      );
    }

    if (method === "readSpill") {
      const rawSpillPath = args[0];
      if (typeof rawSpillPath !== "string" || !rawSpillPath.trim()) {
        throw new Error("fast.readSpill requires a spill file path string.");
      }
      const spillDir = resolveSpillDir(env);
      if (!spillDir) {
        throw new Error("Spill directory is disabled or unavailable.");
      }
      let realSpillDir: string;
      try {
        realSpillDir = canonicalRealpathSync(spillDir);
      } catch {
        throw new Error("Spill directory does not exist.");
      }
      const resolvedTarget = path.resolve(resolvedCwd, rawSpillPath.trim());
      let st: fsSync.Stats;
      try {
        st = await fs.lstat(resolvedTarget);
      } catch {
        throw new Error(`Spill file not found: ${rawSpillPath.trim()}`);
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Spill target must be a regular non-symlink file: ${rawSpillPath.trim()}`);
      }
      const realTarget = canonicalRealpathSync(resolvedTarget);
      if (!isSameOrSubdir(realTarget, realSpillDir)) {
        throw new Error(
          `Refusing to read outside spill directory via fast.readSpill: ${rawSpillPath.trim()}`,
        );
      }
      if (!path.basename(realTarget).startsWith("spill-")) {
        throw new Error(`Not a valid spill filename: ${path.basename(realTarget)}`);
      }
      return readFileLineSlice(
        realTarget,
        rawSpillPath.trim(),
        args[1],
        args[2],
        300,
        1_000,
        MAX_READ_SPILL_BYTES,
      );
    }

    throw new Error(`Unknown fast method: ${method}`);
  };

  let doneMsg: ChildDoneMessage | null = null;
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | null =
    null;
  let timedOut = false;
  let aborted = false;
  let stderrTail = "";

  await new Promise<void>((resolve) => {
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const child: ChildProcess = spawn(
      process.execPath,
      ["--input-type=module", "-e", CHILD_HARNESS_SOURCE],
      {
        cwd: resolvedCwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        windowsHide: true,
      },
    );

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      scriptAc.signal.removeEventListener("abort", onScriptAbort);
      resolve();
    };

    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      forceKillTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 250);
      forceKillTimer.unref();
    };

    const onScriptAbort = () => {
      if (!timedOut) aborted = true;
      killChild();
    };
    scriptAc.signal.addEventListener("abort", onScriptAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      scriptAc.abort();
    }, timeoutMs);
    timeoutTimer.unref();

    child.stderr?.on("data", (chunk: Buffer) => {
      const str = chunk.toString("utf8");
      stderrTail = `${stderrTail}${str}`.slice(-2_000);
    });
    // Drain stdout in case native code writes directly
    child.stdout?.resume();

    child.on("message", (msg: unknown) => {
      if (!msg || typeof msg !== "object") return;
      const typed = msg as { type?: unknown };
      if (typed.type === "done") {
        doneMsg = msg as ChildDoneMessage;
        return;
      }
      if (typed.type === "rpc") {
        const rpc = msg as ChildRpcMessage;
        void dispatchRpc(rpc.method, Array.isArray(rpc.args) ? rpc.args : [])
          .then((value) => {
            if (child.connected) {
              child.send({ type: "rpc_result", id: rpc.id, ok: true, value });
            }
          })
          .catch((err) => {
            if (child.connected) {
              child.send({
                type: "rpc_result",
                id: rpc.id,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          });
      }
    });

    child.on("error", (err) => {
      exitInfo = { code: null, signal: null, error: err };
      finish();
    });

    child.on("close", (code, signal) => {
      exitInfo = { code, signal };
      finish();
    });

    try {
      child.send({ type: "run", code: strippedCode, cwd: resolvedCwd });
    } catch (err) {
      exitInfo = {
        code: null,
        signal: null,
        error: err instanceof Error ? err : new Error(String(err)),
      };
      killChild();
      finish();
    }
  }).finally(() => {
    options.signal?.removeEventListener("abort", onParentAbort);
  });

  const durationMs = Math.max(1, Math.round(performance.now() - startTime));
  const summaryLine = formatOpSummary(totalOps, opCounts, durationMs);

  const buildBoundedOutput = (body: string, isError: boolean): RunScriptResult => {
    const cleanBody = body || "(no output)";
    const fullText = `${cleanBody}\n${summaryLine}`;
    if (
      fullText.length <= maxChars &&
      Buffer.byteLength(fullText, "utf8") <= maxBytes
    ) {
      return { text: fullText, isError };
    }

    const summaryBytes = Buffer.byteLength(`\n${summaryLine}`, "utf8");
    const availBodyChars = Math.max(0, maxChars - summaryLine.length - 1);
    const availBodyBytes = Math.max(0, maxBytes - summaryBytes);

    const spill = reserveSpill({
      tool: "run_script" as unknown as SpillToolName,
      rawContent: fullText,
      totalMaxChars: maxChars,
      totalMaxBytes: maxBytes,
      availableBodyChars: availBodyChars,
      availableBodyBytes: availBodyBytes,
      env,
    });

    const footerCharAllowance = spill ? spill.footerChars : 0;
    const footerByteAllowance = spill ? spill.footerBytes : 0;
    const cappedBodyChars = Math.max(0, availBodyChars - footerCharAllowance);
    const cappedBodyBytes = Math.max(0, availBodyBytes - footerByteAllowance);

    let truncatedBody = cleanBody;
    if (Buffer.byteLength(truncatedBody, "utf8") > cappedBodyBytes) {
      truncatedBody = truncateWithByteNotice(truncatedBody, cappedBodyBytes);
    }
    if (truncatedBody.length > cappedBodyChars) {
      truncatedBody = truncateWithNotice(truncatedBody, cappedBodyChars);
    }

    const footer = spill ? spill.commit() ?? "" : "";
    return {
      text: `${truncatedBody}\n${summaryLine}${footer}`,
      isError,
    };
  };

  if (timedOut) {
    return buildBoundedOutput(
      `Error: run_script timed out after ${timeoutSec}s.`,
      true,
    );
  }
  if (aborted) {
    return buildBoundedOutput("Error: run_script was aborted.", true);
  }

  if (!doneMsg) {
    const exit = exitInfo as { code: number | null; signal: NodeJS.Signals | null; error?: Error } | null;
    const reason = exit?.error
      ? exit.error.message
      : `exited unexpectedly (code=${exit?.code ?? "null"}, signal=${exit?.signal ?? "null"})${stderrTail ? `: ${stderrTail.trim()}` : ""}`;
    return buildBoundedOutput(`Error: run_script ${reason}`, true);
  }

  const typedDone: ChildDoneMessage = doneMsg;
  const parts: string[] = [];
  if (Array.isArray(typedDone.logs) && typedDone.logs.length > 0) {
    parts.push(typedDone.logs.join("\n"));
    if (typedDone.logsTruncated) {
      parts.push("... [console output truncated at 512 KiB]");
    }
  }

  if (!typedDone.ok) {
    const errHeader = `${typedDone.errorName || "Error"}: ${typedDone.errorMessage || "Script failed"}`;
    parts.push(parts.length > 0 ? `\n${errHeader}` : errHeader);
    return buildBoundedOutput(parts.join("\n"), true);
  }

  if (typedDone.hasReturnValue) {
    parts.push(formatScriptReturnValue(typedDone.returnValue));
  }

  return buildBoundedOutput(parts.join("\n"), false);
}
