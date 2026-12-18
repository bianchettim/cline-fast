import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  analyzeClineSessions,
  countLogicalActions,
  discoverClineSessions,
  formatCompareReport,
  formatMetricsReport,
  isReadonlyShellCommand,
} from "../src/benchmark-core.js";

describe("Cline session benchmark analyzer", () => {
  let tmpRoot: string;
  let dataDir: string;
  let beforeSessDir: string;
  let afterSessDir: string;
  let hooksPath: string;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-bench-test-"));
    dataDir = path.join(tmpRoot, "cline-data");
    const sessionsDir = path.join(dataDir, "sessions");
    beforeSessDir = path.join(sessionsDir, "session_1000_before");
    afterSessDir = path.join(sessionsDir, "session_2000_after");
    await fs.mkdir(beforeSessDir, { recursive: true });
    await fs.mkdir(afterSessDir, { recursive: true });
    await fs.mkdir(path.join(dataDir, "logs"), { recursive: true });

    // Baseline session (without cline-fast): high context, compaction, fragmented tools
    await fs.writeFile(
      path.join(beforeSessDir, "session_1000_before.json"),
      JSON.stringify({
        session_id: "session_1000_before",
        source: "desktop",
        started_at: "2026-11-20T10:00:00.000Z",
        provider: "ollama",
        model: "qwen3.8_27b_q8-cline:latest",
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(beforeSessDir, "session_1000_before.compaction.json"),
      JSON.stringify({ version: 1, source_message_count: 80, messages: [] }),
      "utf8",
    );
    await fs.writeFile(
      path.join(beforeSessDir, "session_1000_before.messages.json"),
      JSON.stringify({
        messages: [
          {
            role: "assistant",
            metrics: { inputTokens: 15000, outputTokens: 120, cacheReadTokens: 0 },
            content: [
              { type: "tool_use", name: "run_commands", input: { command: "rg foo src/" } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", name: "run_commands", content: "x".repeat(4000) },
            ],
          },
          {
            role: "assistant",
            metrics: { inputTokens: 52000, outputTokens: 200, cacheReadTokens: 26000 },
            content: [
              { type: "tool_use", name: "editor", input: { path: "src/a.ts" } },
            ],
          },
          {
            role: "assistant",
            metrics: { inputTokens: 54000, outputTokens: 180, cacheReadTokens: 27000 },
            content: [
              { type: "tool_use", name: "editor", input: { path: "src/a.ts" } },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Your previous response was cut off because it reached the model's output-token limit before finishing.",
              },
            ],
          },
          {
            role: "assistant",
            metrics: { inputTokens: 20000, outputTokens: 150, cacheReadTokens: 1000 },
            content: [
              {
                type: "tool_use",
                name: "read_files",
                input: { files: [{ path: "src/big.py", start_line: 1, end_line: 200 }] },
              },
            ],
          },
          {
            role: "assistant",
            metrics: { inputTokens: 22000, outputTokens: 140, cacheReadTokens: 2000 },
            content: [
              {
                type: "tool_use",
                name: "read_files",
                input: { files: [{ path: "src/big.py", start_line: 1, end_line: 200 }] },
              },
            ],
          },
          {
            role: "assistant",
            metrics: { inputTokens: 24000, outputTokens: 130, cacheReadTokens: 3000 },
            content: [
              {
                type: "tool_use",
                name: "read_files",
                input: { files: [{ path: "src/big.py", start_line: 1, end_line: 200 }] },
              },
            ],
          },
        ],
      }),
      "utf8",
    );

    // Optimized session (with cline-fast): batched calls, high KV cache hit, no compaction
    await fs.writeFile(
      path.join(afterSessDir, "session_2000_after.json"),
      JSON.stringify({
        session_id: "session_2000_after",
        source: "desktop",
        started_at: "2026-11-25T10:00:00.000Z",
        provider: "ollama",
        model: "qwen3.8_27b_q8-cline:latest",
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(afterSessDir, "session_2000_after.messages.json"),
      JSON.stringify({
        messages: [
          {
            role: "assistant",
            metrics: { inputTokens: 14000, outputTokens: 160, cacheReadTokens: 12600 },
            content: [
              {
                type: "tool_use",
                name: "batch_search",
                input: {
                  queries: [
                    { type: "text", pattern: "foo" },
                    { type: "glob", pattern: "*.ts" },
                    { type: "git", pattern: "status --short" },
                  ],
                },
              },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", name: "batch_search", content: "ok" },
            ],
          },
          {
            role: "assistant",
            metrics: { inputTokens: 18000, outputTokens: 210, cacheReadTokens: 17100 },
            content: [
              {
                type: "tool_use",
                name: "cline-fast__apply_edits",
                input: {
                  edits: [{ path: "src/a.ts" }, { path: "src/b.ts" }],
                  verify: "npm test",
                },
              },
              {
                type: "tool_use",
                name: "cline-fast__run_checks",
                input: {
                  outputMode: "full",
                  commands: [{ command: "npm test" }],
                },
              },
            ],
          },
        ],
      }),
      "utf8",
    );

    hooksPath = path.join(dataDir, "logs", "hooks.jsonl");
    await fs.writeFile(
      hooksPath,
      [
        JSON.stringify({
          hookName: "tool_result",
          sessionContext: { rootSessionId: "session_2000_after" },
          tool_result: { name: "batch_search", durationMs: 14 },
        }),
        JSON.stringify({
          hookName: "tool_result",
          sessionContext: { rootSessionId: "session_1000_before" },
          tool_result: { name: "run_commands", durationMs: 42 },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("discovers sessions, splits usage, tracks KV cache & compaction, and compares before/after", async () => {
    const discovered = await discoverClineSessions(undefined, { CLINE_DATA_DIR: dataDir });
    assert.equal(discovered.length, 2);

    const split = await analyzeClineSessions(discovered, { hooksLogPath: hooksPath });
    assert.equal(split.overall.sessions, 2);
    assert.equal(split.overall.sessionsWithClineFast, 1);
    assert.equal(split.overall.compactedSessions, 1);
    assert.equal(split.withoutClineFast.sessions, 1);
    assert.equal(split.withoutClineFast.readonlyShellCmds, 1);
    assert.equal(split.withoutClineFast.sameFileConsecutiveEdits, 1);
    assert.equal(split.withoutClineFast.outputCutoffs, 1);
    assert.equal(split.withoutClineFast.compactionDrops, 1);
    assert.equal(split.withoutClineFast.duplicateFileReads, 2);
    assert.deepEqual(split.withoutClineFast.topDuplicateFileRead, {
      path: "src/big.py",
      reads: 3,
      excessReads: 2,
    });
    assert.equal(split.withClineFast.sessions, 1);
    assert.equal(split.withClineFast.logicalActions, 7); // 3 search + (2 edits + 1 verify) + 1 run_checks
    assert.equal(split.withClineFast.clineFastToolCalls.batch_search, 1);
    assert.equal(split.withClineFast.clineFastToolCalls.apply_edits, 1);
    assert.equal(split.withClineFast.clineFastToolCalls.run_checks, 1);
    assert.equal(split.withClineFast.runChecksFullMode, 1);
    assert.equal(split.withClineFast.runChecksSingleCmd, 1);
    assert.equal(split.withClineFast.outputCutoffs, 0);
    assert.equal(split.withClineFast.compactionDrops, 0);
    assert.equal(split.withClineFast.duplicateFileReads, 0);
    assert.equal(split.withClineFast.topDuplicateFileRead, undefined);
    assert.ok(split.withClineFast.kvCacheHitRate > split.withoutClineFast.kvCacheHitRate);
    assert.equal(split.overall.toolDurationsMs?.batch_search?.medianMs, 14);

    const report = formatMetricsReport("Overall", split.overall);
    assert.match(report, /KV cache hit=/);
    assert.match(report, /run_checks=1 \(full=1, single-cmd=1\)/);
    assert.match(report, /Diagnostics: output cutoffs=1, compaction drops\(>10K\)=1, duplicate read_files=2 \(top: big\.py x3\)/);
    const cmp = formatCompareReport(split.withoutClineFast, split.withClineFast);
    assert.match(cmp, /Turns \/ 10 actions/);
    assert.match(cmp, /Output cutoffs:\s+1 -> 0/);
    assert.match(cmp, /Compaction drops>10K:\s+1 -> 0/);
    assert.match(cmp, /Duplicate read_files:\s+2 -> 0/);

    // read_slices.symbols logical action counting
    assert.equal(countLogicalActions("read_slices", { symbols: ["a.ts::fn1", "b.ts::fn2"] }), 2);

    // Benchmark CLI --days, relative --since, --since=..., and --days + --since conflict
    const benchBin = path.resolve(process.cwd(), "dist", "benchmark.mjs");
    const sinceDaysRes = spawnSync(
      process.execPath,
      [benchBin, "analyze", "--local", "--data-dir", dataDir, "--since=2026-11-19", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(sinceDaysRes.status, 0, sinceDaysRes.stderr);
    assert.equal(JSON.parse(sinceDaysRes.stdout).sessions, 2);

    const daysRes = spawnSync(
      process.execPath,
      [benchBin, "analyze", "--local", "--data-dir", dataDir, "--days", "3650", "--since", "2020-01-01"],
      { encoding: "utf8" },
    );
    assert.equal(daysRes.status, 1);
    assert.match(daysRes.stderr, /--days cannot be combined with --since/);

    const relRes = spawnSync(
      process.execPath,
      [benchBin, "analyze", "--local", "--data-dir", dataDir, "--since", "7d", "--until", "today"],
      { encoding: "utf8" },
    );
    assert.ok(relRes.status === 0 || /No Cline sessions/i.test(relRes.stderr) || /sessions/i.test(relRes.stdout));
    const helpRes = spawnSync(process.execPath, [benchBin, "--help"], { encoding: "utf8" });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--days <N>/);

    // Quote/fd-aware readonly shell classifier (#191)
    assert.equal(isReadonlyShellCommand("git status 2>&1"), true);
    assert.equal(isReadonlyShellCommand("cat src/a.ts 2>/dev/null | head -n 5"), true);
    assert.equal(isReadonlyShellCommand("grep -n '>' src/a.ts | wc -l"), true);
    assert.equal(isReadonlyShellCommand("echo hi > out.txt"), false);
    assert.equal(isReadonlyShellCommand("cat $(whoami)"), false);
    assert.equal(isReadonlyShellCommand("git checkout main"), false);
    assert.equal(isReadonlyShellCommand("ls && rm -rf /tmp/x"), false);

    // CLI compare filter forwarding (--days), analyze -- separator, and mismatched flag rejection
    const cmpRes = spawnSync(
      process.execPath,
      [benchBin, "compare", "--before", beforeSessDir, "--after", afterSessDir, "--days", "3650", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(cmpRes.status, 0, cmpRes.stderr);

    const dashDashRes = spawnSync(
      process.execPath,
      [benchBin, "analyze", "--json", "--", beforeSessDir],
      { encoding: "utf8" },
    );
    assert.equal(dashDashRes.status, 0, dashDashRes.stderr);
    assert.equal(JSON.parse(dashDashRes.stdout).sessions, 1);

    const mismatchRes = spawnSync(
      process.execPath,
      [benchBin, "analyze", "--before", beforeSessDir],
      { encoding: "utf8" },
    );
    assert.notEqual(mismatchRes.status, 0);
  });
});
