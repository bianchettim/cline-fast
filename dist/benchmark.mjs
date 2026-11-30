#!/usr/bin/env node
// cline-fast Offline Cline Session Benchmark CLI


// src/benchmark.ts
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
var READONLY_SHELL_RE = /^\s*(?:rg|grep|egrep|fgrep|find|fd|ls|tree|cat|head|tail|wc|stat|file|git\s+(?:status|diff|log|show|branch|ls-files|rev-parse|blame|tag))\b/i;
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
function splitShellChain(cmd) {
  return cmd.split(/(?:&&|\|\||;|\n)/).map((s) => s.trim()).filter(Boolean);
}
function isReadonlyShellCommand(cmd) {
  const segs = splitShellChain(cmd);
  if (segs.length === 0) return false;
  return segs.every((seg) => {
    const noCd = seg.replace(/^cd\s+\S+\s*$/, "").trim();
    if (!noCd) return true;
    return READONLY_SHELL_RE.test(noCd);
  });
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
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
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

// src/benchmark.ts
function printHelp() {
  process.stdout.write(
    [
      "cline-fast offline session benchmark CLI",
      "",
      "Usage:",
      "  node dist/benchmark.mjs analyze --local [--recent N] [--since ISO] [--until ISO] [--model substr] [--split-usage] [--split-code-mode] [--json]",
      "  node dist/benchmark.mjs analyze <sessionPath...> [--split-usage] [--split-code-mode] [--json]",
      "  node dist/benchmark.mjs compare --before <path> --after <path> [--json]",
      ""
    ].join("\n")
  );
}
function takeFlag(args, idx, flag) {
  const val = args[idx + 1];
  if (!val || val.startsWith("-")) {
    throw new Error(`Missing value after ${flag}`);
  }
  return val;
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
  let modelFilter;
  let splitUsage = false;
  let splitCodeMode = false;
  let json = false;
  let beforePath;
  let afterPath;
  let dataDir;
  const positionals = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--local") local = true;
    else if (a === "--split-usage") splitUsage = true;
    else if (a === "--split-code-mode") splitCodeMode = true;
    else if (a === "--json") json = true;
    else if (a === "--recent") {
      recent = Number.parseInt(takeFlag(args, i, a), 10);
      i++;
    } else if (a === "--since") {
      sinceMs = Date.parse(takeFlag(args, i, a));
      i++;
    } else if (a === "--until") {
      untilMs = Date.parse(takeFlag(args, i, a));
      i++;
    } else if (a === "--model") {
      modelFilter = takeFlag(args, i, a);
      i++;
    } else if (a === "--before") {
      beforePath = takeFlag(args, i, a);
      i++;
    } else if (a === "--after") {
      afterPath = takeFlag(args, i, a);
      i++;
    } else if (a === "--data-dir") {
      dataDir = takeFlag(args, i, a);
      i++;
    } else if (a === "-h" || a === "--help") {
      printHelp();
      return;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      positionals.push(a);
    }
  }
  const effectiveEnv = dataDir ? { ...process.env, CLINE_DATA_DIR: dataDir } : process.env;
  const hooksLogPath = path3.join(getClineDataDir(effectiveEnv), "logs", "hooks.jsonl");
  if (cmd === "analyze") {
    const targets = local ? await discoverClineSessions(void 0, effectiveEnv) : positionals;
    if (targets.length === 0) {
      throw new Error(
        local ? `No Cline sessions found under ${path3.join(getClineDataDir(effectiveEnv), "sessions")}` : "Pass --local or one or more session directories/message files."
      );
    }
    const res = await analyzeClineSessions(targets, {
      recent,
      sinceMs: Number.isFinite(sinceMs) ? sinceMs : void 0,
      untilMs: Number.isFinite(untilMs) ? untilMs : void 0,
      modelFilter,
      hooksLogPath
    });
    if (json) {
      if (splitCodeMode) {
        const cm = await analyzeCodeModeComparison(targets, {
          recent,
          sinceMs: Number.isFinite(sinceMs) ? sinceMs : void 0,
          untilMs: Number.isFinite(untilMs) ? untilMs : void 0,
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
        sinceMs: Number.isFinite(sinceMs) ? sinceMs : void 0,
        untilMs: Number.isFinite(untilMs) ? untilMs : void 0,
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
    if (!beforePath || !afterPath) {
      throw new Error("compare requires both --before <path> and --after <path>");
    }
    const [beforeRes, afterRes] = await Promise.all([
      analyzeClineSessions([beforePath], { hooksLogPath }),
      analyzeClineSessions([afterPath], { hooksLogPath })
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
