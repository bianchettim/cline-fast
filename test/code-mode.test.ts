import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  analyzeCodeModeComparison,
  formatCompareReport,
  formatMetricsReport,
} from "../src/benchmark-core.js";
import { runClineFastCli } from "../src/cli-runner.js";
import { createClineFastPlugin, type AgentTool } from "../src/cline-plugin.js";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import { runBatchSearch } from "../src/tools/batch-search.js";
import {
  CODE_MODE_API_DTS,
  MAX_SCRIPT_RPC_CALLS,
  parseBatchSearchGrepHits,
  runScript,
  stripCodeFences,
} from "../src/tools/code-mode.js";
import { runReadSlices } from "../src/tools/read-slices.js";
import { buildToolDefinitions } from "../src/utils/cline-compat.js";
import {
  PROFILE_DEFAULTS,
  resolveEnabledTools,
  type ResolvedClineFastConfig,
} from "../src/utils/profile.js";
import { renderRoutingRules } from "../src/utils/rules-template.js";

const MCP_SERVER_SCRIPT = path.resolve(process.cwd(), "dist", "mcp-server.mjs");

function sendMcpMessages(
  messages: unknown[],
  extraArgs: string[] = [],
  extraEnv: Record<string, string | undefined> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };
    delete env.CLINE_FAST_TOOLS;
    delete env.CLINE_FAST_PROFILE;
    delete env.CLINE_FAST_SCHEMA_COMPAT;
    delete env.CLINE_FAST_CODE_MODE;
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }

    const child = spawn(process.execPath, [MCP_SERVER_SCRIPT, ...extraArgs], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("MCP server test timed out"));
    }, 10_000);

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });

    child.stdin.write(messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
    child.stdin.end();
  });
}

describe("Local Code Mode (run_script + .d.ts rules)", () => {
  let tmpRoot: string;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-code-mode-"));
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("strips code fences and parses batch_search grep output cleanly", () => {
    assert.equal(
      stripCodeFences("```js\nconst x = 1;\nreturn x;\n```"),
      "const x = 1;\nreturn x;",
    );
    assert.equal(stripCodeFences("return 42;"), "return 42;");

    const parsed = parseBatchSearchGrepHits(
      [
        "## Query 1 [text] legacyApi",
        "src/a.ts",
        "  10: const x = legacyApi();",
        "  11-   // context line",
        "  ... (+2 more matches)",
        "src/b.ts",
        "  4: export { legacyApi };",
        "... [truncated: showed 2 of 4 matches across 2 files]",
      ].join("\n"),
    );
    assert.deepEqual(parsed, [
      { file: "src/a.ts", line: 10, text: "const x = legacyApi();" },
      { file: "src/b.ts", line: 4, text: "export { legacyApi };" },
    ]);
  });

  it("chains fast.* tools across search/list/readLines/outline/slices/edit/check in 1 turn", async () => {
    const ws = path.join(tmpRoot, "chain-ws");
    await fs.mkdir(path.join(ws, "src"), { recursive: true });
    await fs.writeFile(
      path.join(ws, "src", "alpha.ts"),
      [
        "export function alpha(v: number): number {",
        "  const tag = 'OLD_TOKEN';",
        "  return v + tag.length;",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(ws, "src", "alpha.test.ts"),
      "export const testRef = 'OLD_TOKEN';\n",
      "utf8",
    );

    const code = [
      "```javascript",
      "const files = await fast.listFiles('**/*.ts');",
      "const hits = await fast.grep('OLD_TOKEN', { glob: '!*.test.ts' });",
      "console.log('listed', files.length, 'hits', hits.length);",
      "const slice = await fast.readLines(hits[0].file, 1, 4);",
      "const out = await fast.outline('src/alpha.ts');",
      "const sl = await fast.slices(['src/alpha.ts:1-2']);",
      "const editRes = await fast.edit({",
      "  edits: [{ path: hits[0].file, hunks: [{ target: \"'OLD_TOKEN'\", replacement: \"'NEW_TOKEN'\" }] }],",
      "  diff: true,",
      "});",
      `const chk = await fast.check([${JSON.stringify(`${JSON.stringify(process.execPath)} -e "console.log('ok')"`)}]);`,
      "return { filesCount: files.length, edited: hits[0].file, lines: slice.totalLines, outlineOk: out.text.includes('alpha'), sliceOk: sl.text.includes('OLD_TOKEN'), diffOk: editRes.text.includes(\"+  const tag = 'NEW_TOKEN'\"), checkOk: !chk.isError };",
      "```",
    ].join("\n");

    const res = await runScript({ cwd: ws, code });
    assert.equal(res.isError, false, res.text);
    assert.match(res.text, /listed 2 hits 1/);
    assert.match(res.text, /"edited":\s*"src\/alpha\.ts"/);
    assert.match(res.text, /"outlineOk":\s*true/);
    assert.match(res.text, /"diffOk":\s*true/);
    assert.match(res.text, /"checkOk":\s*true/);
    assert.match(res.text, /\[run_script: 7 ops \(/);
    assert.match(await fs.readFile(path.join(ws, "src", "alpha.ts"), "utf8"), /NEW_TOKEN/);
    assert.match(await fs.readFile(path.join(ws, "src", "alpha.test.ts"), "utf8"), /OLD_TOKEN/);
  });

  it("spills oversized script output and inspects fast.search spill files via fast.readSpill", async () => {
    const ws = path.join(tmpRoot, "spill-ws");
    const cacheDir = path.join(tmpRoot, "spill-cache");
    await fs.mkdir(ws, { recursive: true });
    const noisy = Array.from(
      { length: 80 },
      (_, i) => `export const row_${i} = "SPILL_MARKER_${i}_${"x".repeat(60)}";`,
    ).join("\n");
    await fs.writeFile(path.join(ws, "big.ts"), noisy + "\n", "utf8");

    const prevCacheDir = process.env.CLINE_FAST_CACHE_DIR;
    process.env.CLINE_FAST_CACHE_DIR = cacheDir;
    try {
      const scriptRes = await runScript(
        {
          cwd: ws,
          code: `
            const res = await fast.search({ maxChars: 1200, queries: [{ type: 'text', pattern: 'SPILL_MARKER_' }] });
            if (!res.spillPath) throw new Error('Expected spillPath');
            const tail = await fast.readSpill(res.spillPath, 1, 10);
            return { spillName: tail.path.split('/').pop(), firstLine: tail.lines[0], lineCount: tail.lines.length };
          `,
        },
        { maxBytes: 1_200 },
      );
      assert.equal(scriptRes.isError, false, scriptRes.text);
      assert.match(scriptRes.text, /SPILL_MARKER_/);
      assert.match(scriptRes.text, /"lineCount":\s*10/);

      const overflowRes = await runScript(
        {
          cwd: ws,
          code: `return Array.from({ length: 120 }, (_, i) => 'OVERFLOW_' + i + '_' + 'y'.repeat(40)).join('\\n');`,
        },
        { maxBytes: 1_400 },
      );
      assert.equal(overflowRes.isError, false, overflowRes.text);
      assert.ok(Buffer.byteLength(overflowRes.text, "utf8") <= 1_400);
      assert.match(overflowRes.text, /\[run_script: 0 ops in \d+ms\]/);
      assert.match(overflowRes.text, /Full output saved:/);
    } finally {
      if (prevCacheDir === undefined) delete process.env.CLINE_FAST_CACHE_DIR;
      else process.env.CLINE_FAST_CACHE_DIR = prevCacheDir;
    }
  });

  it("isolates child env, blocks network and path traversal, and enforces timeouts/AbortSignal/RPC caps", async () => {
    const ws = path.join(tmpRoot, "sec-ws");
    const cacheDir = path.join(tmpRoot, "sec-cache");
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(path.join(cacheDir, "spills"), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, "outside.txt"), "secret\n", "utf8");
    await fs.writeFile(path.join(ws, "a.ts"), "export const a = 1;\n", "utf8");

    const envWithSecrets = {
      ...process.env,
      OPENAI_API_KEY: "sk-secret-value-123",
      GITHUB_TOKEN: "ghp_secret_value_456",
      CLINE_SECRET_TOKEN: "cline_secret_789",
      CLINE_FAST_CACHE_DIR: cacheDir,
    };

    const envCheck = await runScript(
      {
        cwd: ws,
        code: `
          const procType = typeof process;
          const procMod = await import('node:process');
          const leakedKeys = ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'CLINE_SECRET_TOKEN'].filter((k) => k in procMod.default.env);
          let fetchErr = '';
          try { await fetch('http://127.0.0.1:1'); } catch (e) { fetchErr = e.message; }
          let wsErr = '';
          try { new WebSocket('ws://127.0.0.1:1'); } catch (e) { wsErr = e.message; }
          let trav1 = '';
          try { await fast.readSpill('/etc/passwd'); } catch (e) { trav1 = e.message; }
          let trav2 = '';
          try { await fast.readSpill('../outside.txt'); } catch (e) { trav2 = e.message; }
          return { procType, leakedKeys, fetchErr, wsErr, trav1, trav2 };
        `,
      },
      { env: envWithSecrets },
    );
    assert.equal(envCheck.isError, false, envCheck.text);
    assert.match(envCheck.text, /"procType":\s*"undefined"/);
    assert.match(envCheck.text, /"leakedKeys":\s*\[\]/);
    assert.match(envCheck.text, /Network access \(fetch\) is disabled/);
    assert.match(envCheck.text, /Network access \(WebSocket\) is disabled/);
    assert.match(envCheck.text, /outside spill directory|Spill file not found/);

    const policyEdit = await runScript(
      {
        cwd: ws,
        code: `return await fast.edit({ edits: [{ path: 'a.ts', hunks: [{ target: '1', replacement: '2' }] }] });`,
      },
      { allowEdits: false },
    );
    assert.equal(policyEdit.isError, true);
    assert.match(policyEdit.text, /allowEdits=false/);

    const policyCheck = await runScript(
      { cwd: ws, code: `return await fast.check(['echo hi']);` },
      { allowChecks: false },
    );
    assert.equal(policyCheck.isError, true);
    assert.match(policyCheck.text, /allowChecks=false/);

    const rpcCapRes = await runScript({
      cwd: ws,
      code: `for (let i = 0; i < ${MAX_SCRIPT_RPC_CALLS + 5}; i++) { await fast.listFiles('a.ts'); } return 'ok';`,
    });
    assert.equal(rpcCapRes.isError, true);
    assert.match(rpcCapRes.text, /Exceeded maximum 40/);

    const syntaxErrRes = await runScript({
      cwd: ws,
      code: `const broken = (;`,
    });
    assert.equal(syntaxErrRes.isError, true);
    assert.match(syntaxErrRes.text, /SyntaxError/);

    const t0 = Date.now();
    const timeoutRes = await runScript(
      { cwd: ws, timeoutSec: 1, code: `while (true) {}` },
      { budgetSec: 5 },
    );
    assert.equal(timeoutRes.isError, true);
    assert.match(timeoutRes.text, /timed out after 1s/i);
    assert.ok(Date.now() - t0 < 4_000);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    const tAbort = Date.now();
    const abortRes = await runScript(
      { cwd: ws, timeoutSec: 10, code: `while (true) {}` },
      { signal: ac.signal },
    );
    assert.equal(abortRes.isError, true);
    assert.match(abortRes.text, /aborted/i);
    assert.ok(Date.now() - tAbort < 3_000);
  });

  it("wires opt-in codeMode cleanly across Cline plugin, MCP stdio, and CLI runner", async () => {
    const home = path.join(tmpRoot, "plugin-home");
    const ws = path.join(tmpRoot, "plugin-ws");
    await fs.mkdir(path.join(home, ".cline", "data", "settings"), { recursive: true });
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, "sample.ts"), "export const ok = 1;\n", "utf8");

    const collectSetup = async (cfg: Record<string, unknown>) => {
      await fs.writeFile(
        path.join(home, ".cline", "data", "settings", "cline-fast.json"),
        JSON.stringify(cfg),
        "utf8",
      );
      const tools: AgentTool[] = [];
      const rules: Array<{ id: string; content: string }> = [];
      const commands: Array<{ name: string; handler: (i: string) => unknown }> = [];
      const plugin = createClineFastPlugin({
        env: { HOME: home, USERPROFILE: home },
        pluginDir: process.cwd(),
        enableUpdater: false,
      });
      await plugin.setup(
        {
          registerTool: (t) => tools.push(t),
          registerRule: (r) => rules.push(r),
          registerCommand: (c) => commands.push(c),
        },
        { session: { sessionId: "cm-test" }, workspaceInfo: { rootPath: ws } },
      );
      const status = (await commands.find((c) => c.name === "fast-status")!.handler("")) as {
        reply: string;
      };
      return { tools, rules, status: status.reply };
    };

    const off = await collectSetup({ profile: "ollama-96k", codeMode: false });
    assert.equal(off.tools.length, 5);
    assert.doesNotMatch(off.rules[0]!.content, /Code Mode API/);
    assert.match(off.status, /codeMode=off/);

    const hybrid = await collectSetup({ profile: "ollama-96k", codeMode: true });
    assert.equal(hybrid.tools.length, 6);
    assert.ok(hybrid.tools.some((t) => t.name === "run_script"));
    assert.match(hybrid.rules[0]!.content, /## Code Mode API/);
    assert.match(hybrid.rules[0]!.content, /declare const fast:/);
    assert.match(hybrid.status, /codeMode=on/);

    const onlyCm = await collectSetup({
      profile: "ollama-96k",
      codeMode: true,
      tools: ["run_script"],
    });
    assert.deepEqual(onlyCm.tools.map((t) => t.name), ["run_script"]);
    assert.match(onlyCm.rules[0]!.content, /Code-Mode-only/);
    assert.match(onlyCm.rules[0]!.content, /declare const fast:/);

    const mcpRes = await sendMcpMessages(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } },
        },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "run_script",
            arguments: { cwd: ws, code: "return await fast.listFiles('*.ts');" },
          },
        },
      ],
      ["--profile", "ollama-96k", "--code-mode"],
    );
    assert.equal(mcpRes.code, 0, mcpRes.stderr);
    const msgs = mcpRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const toolNames = (msgs.find((m) => m.id === 2).result.tools as Array<{ name: string }>).map(
      (t) => t.name,
    );
    assert.equal(toolNames.length, 6);
    assert.ok(toolNames.includes("run_script"));
    const callOut = msgs.find((m) => m.id === 3).result;
    assert.equal(callOut.isError, false);
    assert.match(callOut.content[0].text, /sample\.ts/);

    let cliOut = "";
    let cliErr = "";
    const okCode = await runClineFastCli(
      ["script", "--cwd", ws, "--code", "return await fast.listFiles('*.ts');"],
      {
        cwd: ws,
        stdout: { write: (s: string) => ((cliOut += s), true) } as unknown as NodeJS.WritableStream,
        stderr: { write: (s: string) => ((cliErr += s), true) } as unknown as NodeJS.WritableStream,
      },
    );
    assert.equal(okCode, 0, cliErr);
    assert.match(cliOut, /sample\.ts/);

    const errCode = await runClineFastCli(
      ["script", "--cwd", ws, "--code", "throw new Error('boom');"],
      {
        cwd: ws,
        stdout: { write: () => true } as unknown as NodeJS.WritableStream,
        stderr: { write: () => true } as unknown as NodeJS.WritableStream,
      },
    );
    assert.equal(errCode, 1);
  });

  it("A/B 1: compares static schema + rules footprint and verifies KV-cache determinism", () => {
    const baseCfg: ResolvedClineFastConfig = {
      ...PROFILE_DEFAULTS["ollama-96k"],
      configSource: "global",
    };

    const measure = (cfg: ResolvedClineFastConfig) => {
      const enabled = [...resolveEnabledTools(cfg)];
      const defs = buildToolDefinitions({ mode: "plugin", profile: cfg });
      const rules = renderRoutingRules(cfg, enabled);
      const schemaBytes = Buffer.byteLength(JSON.stringify(defs), "utf8");
      const ruleBytes = Buffer.byteLength(rules, "utf8");
      return { defs, rules, schemaBytes, ruleBytes, totalBytes: schemaBytes + ruleBytes };
    };

    const fiveTool = measure({ ...baseCfg, codeMode: false });
    const hybrid = measure({ ...baseCfg, codeMode: true });
    const cmOnly = measure({
      ...baseCfg,
      codeMode: true,
      tools: new Set(["run_script"]),
    });

    assert.ok(
      cmOnly.totalBytes < fiveTool.totalBytes,
      `Expected Code-Mode-only (${cmOnly.totalBytes}B) < 5-tool (${fiveTool.totalBytes}B)`,
    );
    assert.ok(
      hybrid.totalBytes - fiveTool.totalBytes < 2_600,
      `Expected hybrid overhead < 2600B, got ${hybrid.totalBytes - fiveTool.totalBytes}B`,
    );
    assert.ok(CODE_MODE_API_DTS.length < 1_500);

    // KV-cache prefix determinism
    const hybridAgain = measure({ ...baseCfg, codeMode: true });
    assert.equal(JSON.stringify(hybrid.defs), JSON.stringify(hybridAgain.defs));
    assert.equal(hybrid.rules, hybridAgain.rules);
  });

  it("A/B 2 & 3: proves multi-turn & context savings of run_script vs 5-tool, and direct tool simplicity for 1-phase lookups", async () => {
    const wsA = path.join(tmpRoot, "ab-ws-5tool");
    const wsB = path.join(tmpRoot, "ab-ws-codemode");

    const seedProject = async (dir: string) => {
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      const filler = Array.from({ length: 340 }, (_, i) => `const filler_${i} = ${i};`).join("\n");
      for (let i = 1; i <= 15; i++) {
        await fs.writeFile(
          path.join(dir, "src", `mod_${String(i).padStart(2, "0")}.ts`),
          `${i <= 4 ? "import { legacyCall } from './core.js';\nexport const val = legacyCall();\n" : "export const clean = true;\n"}${i === 1 ? filler + "\n" : ""}`,
          "utf8",
        );
      }
      for (let i = 1; i <= 5; i++) {
        await fs.writeFile(
          path.join(dir, "src", `mod_${String(i).padStart(2, "0")}.test.ts`),
          `// legacyCall noise in test\nexport const t = ${i};\n`,
          "utf8",
        );
      }
    };

    await Promise.all([seedProject(wsA), seedProject(wsB)]);

    // Path A: 3-turn 5-tool workflow (batch_search -> read_slices -> apply_edits + verify)
    const t1 = await runBatchSearch({
      cwd: wsA,
      queries: [{ type: "text", pattern: "legacyCall", glob: "!*.test.ts" }],
    });
    const t2 = await runReadSlices({
      cwd: wsA,
      outlines: ["src/mod_01.ts"],
      lineRanges: ["src/mod_01.ts:1-3", "src/mod_02.ts:1-3", "src/mod_03.ts:1-3", "src/mod_04.ts:1-3"],
    });
    const t3 = await runApplyEdits({
      cwd: wsA,
      edits: [1, 2, 3, 4].map((n) => ({
        path: `src/mod_0${n}.ts`,
        hunks: [{ target: "legacyCall", replacement: "modernCall", replaceAll: true }],
      })),
      verify: `${JSON.stringify(process.execPath)} -e "console.log('verify ok')"`,
    });
    assert.equal(t3.isError, false);
    const bytes5Tool = Buffer.byteLength(`${t1.text}${t2.text}${t3.text}`, "utf8");

    // Path B: 1-turn Hybrid run_script chaining everything in memory
    const scriptTurn = await runScript({
      cwd: wsB,
      code: `
        const hits = await fast.grep('legacyCall', { glob: '!*.test.ts' });
        const uniqueFiles = [...new Set(hits.map((h) => h.file))].sort();
        const slices = await Promise.all(uniqueFiles.map((f) => fast.readLines(f, 1, 3)));
        const edits = slices
          .filter((s) => s.text.includes('legacyCall'))
          .map((s) => ({
            path: s.path,
            hunks: [{ target: 'legacyCall', replacement: 'modernCall', replaceAll: true }],
          }));
        const editRes = await fast.edit({
          edits,
          verify: ${JSON.stringify(`${JSON.stringify(process.execPath)} -e "console.log('verify ok')"`)},
        });
        if (editRes.isError) throw new Error(editRes.text);
        return { updated: uniqueFiles.length, verified: editRes.text.includes('Verify [PASS') };
      `,
    });
    assert.equal(scriptTurn.isError, false, scriptTurn.text);
    const bytesCodeMode = Buffer.byteLength(scriptTurn.text, "utf8");

    for (let n = 1; n <= 4; n++) {
      const aText = await fs.readFile(path.join(wsA, "src", `mod_0${n}.ts`), "utf8");
      const bText = await fs.readFile(path.join(wsB, "src", `mod_0${n}.ts`), "utf8");
      assert.equal(aText, bText);
      assert.match(bText, /modernCall/);
    }
    assert.ok(
      bytesCodeMode < bytes5Tool * 0.5,
      `Expected run_script context (${bytesCodeMode}B) < 50% of 5-tool context (${bytes5Tool}B)`,
    );

    // A/B 3: Single-phase direct batch_search matches fast.grep without child process spawn overhead
    const directSingle = await runBatchSearch({
      cwd: wsB,
      queries: [{ type: "text", pattern: "modernCall" }],
    });
    const scriptSingle = await runScript({
      cwd: wsB,
      code: "return (await fast.grep('modernCall')).length;",
    });
    assert.equal(directSingle.isError, false);
    assert.equal(scriptSingle.isError, false);
    assert.match(scriptSingle.text, /^8\n\[run_script: 1 op \(grep=1\)/m);
  });

  it("A/B 4: analyzeCodeModeComparison splits 5-tool vs run_script sessions and credits internal ops", async () => {
    const benchDir = path.join(tmpRoot, "ab-bench");
    const s1Dir = path.join(benchDir, "session_1_std");
    const s2Dir = path.join(benchDir, "session_2_cm");
    await fs.mkdir(s1Dir, { recursive: true });
    await fs.mkdir(s2Dir, { recursive: true });

    await fs.writeFile(
      path.join(s1Dir, "session_1_std.json"),
      JSON.stringify({ session_id: "session_1_std", model: "qwen3.8_27b_q8-cline:latest" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(s1Dir, "session_1_std.messages.json"),
      JSON.stringify({
        messages: [
          {
            role: "assistant",
            metrics: { inputTokens: 10_000, outputTokens: 80, cacheReadTokens: 6_000 },
            content: [{ type: "tool_use", name: "batch_search", input: { queries: [{ type: "text", pattern: "foo" }] } }],
          },
          { role: "user", content: [{ type: "tool_result", name: "batch_search", content: "ok" }] },
        ],
      }),
      "utf8",
    );

    await fs.writeFile(
      path.join(s2Dir, "session_2_cm.json"),
      JSON.stringify({ session_id: "session_2_cm", model: "qwen3.8_27b_q8-cline:latest" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(s2Dir, "session_2_cm.messages.json"),
      JSON.stringify({
        messages: [
          {
            role: "assistant",
            metrics: { inputTokens: 11_000, outputTokens: 90, cacheReadTokens: 8_000 },
            content: [{ type: "tool_use", name: "run_script", input: { code: "return 1;" } }],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                name: "run_script",
                content: '{"ok":true}\n[run_script: 5 ops (grep=1, readLines=3, edit=1) in 48ms]',
              },
            ],
          },
          {
            role: "assistant",
            metrics: { inputTokens: 11_500, outputTokens: 50, cacheReadTokens: 9_000 },
            content: [{ type: "tool_use", name: "run_script", input: { code: "bad(" } }],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                name: "run_script",
                isError: true,
                content: "SyntaxError: Unexpected token\n[run_script: 0 ops in 12ms]",
              },
            ],
          },
        ],
      }),
      "utf8",
    );

    const cmp = await analyzeCodeModeComparison([s1Dir, s2Dir]);
    assert.equal(cmp.standardFast.sessions, 1);
    assert.equal(cmp.withCodeMode.sessions, 1);
    assert.equal(cmp.withCodeMode.runScriptCalls, 2);
    assert.equal(cmp.withCodeMode.runScriptInternalOps, 5);
    assert.equal(cmp.withCodeMode.runScriptErrors, 1);
    assert.equal(cmp.withCodeMode.logicalActions, 6); // 5 ops on call 1 + 1 baseline on call 2

    const rep = formatMetricsReport("With Code Mode", cmp.withCodeMode);
    assert.match(rep, /run_script=2 \(ops=5, err=1\)/);
    const table = formatCompareReport(cmp.standardFast, cmp.withCodeMode);
    assert.match(table, /Turns \/ 10 actions/);
  });
});
