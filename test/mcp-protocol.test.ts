import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const MCP_SERVER_SCRIPT = path.resolve(process.cwd(), "dist", "mcp-server.mjs");

function sendMessages(
  messages: unknown[],
  extraArgs: string[] = [],
  extraEnv: Record<string, string | undefined> = {},
  spawnCwd?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };
    delete env.CLINE_FAST_TOOLS;
    delete env.CLINE_FAST_PROFILE;
    delete env.CLINE_FAST_SCHEMA_COMPAT;
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }

    const child = spawn(process.execPath, [MCP_SERVER_SCRIPT, ...extraArgs], {
      cwd: spawnCwd,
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
    timer.unref();

    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });

    for (const m of messages) {
      child.stdin.write(JSON.stringify(m) + "\n");
    }
    child.stdin.end();
  });
}

describe("cline-fast MCP stdio server", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-mcp-test-"));
    await fs.writeFile(
      path.join(tmpDir, "demo.ts"),
      "export function demoFn(x: number): number {\n  return x * 2;\n}\n",
      "utf8",
    );
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("handles initialize, ping, tools/list (ollama-64k minimal schema), and all 5 tools", async () => {
    const msgs = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "cline-desktop", version: "0.0.50" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "batch_search",
          arguments: { cwd: tmpDir, queries: [{ type: "text", pattern: "demoFn" }] },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "quick_outline",
          arguments: { cwd: tmpDir, paths: ["demo.ts"] },
        },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "read_slices",
          arguments: { cwd: tmpDir, lineRanges: ["demo.ts:1-3"] },
        },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "apply_edits",
          arguments: {
            cwd: tmpDir,
            edits: [
              {
                path: "demo.ts",
                hunks: [{ target: "x * 2", replacement: "x * 3" }],
              },
            ],
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "run_checks",
          arguments: {
            cwd: tmpDir,
            commands: [{ name: "ok", command: `${JSON.stringify(process.execPath)} -e "console.log('MCP_CHK')"` }],
          },
        },
      },
    ];

    const res = await sendMessages(msgs, ["--profile", "ollama-64k"]);
    assert.equal(res.code, 0, res.stderr);
    const parsed = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const init = parsed.find((m) => m.id === 1);
    assert.equal(init.result.serverInfo.name, "cline-fast");

    const list = parsed.find((m) => m.id === 3);
    const tools = list.result.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>;
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["apply_edits", "batch_search", "quick_outline", "read_slices", "run_checks"],
    );
    // Minimal schema strips minItems/maximum
    assert.ok(!JSON.stringify(tools[0]!.inputSchema).includes('"minItems"'));

    assert.match(parsed.find((m) => m.id === 4).result.content[0].text, /demo\.ts/);
    assert.match(parsed.find((m) => m.id === 5).result.content[0].text, /\[function\] demoFn/);
    assert.match(parsed.find((m) => m.id === 6).result.content[0].text, /return x \* 2/);
    assert.match(parsed.find((m) => m.id === 7).result.content[0].text, /Applied edits to 1 file/);
    assert.match(parsed.find((m) => m.id === 8).result.content[0].text, /Checks: 1\/1 passed/);
  });

  it("supports --tools filtering and --profile standard", async () => {
    const res = await sendMessages(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } },
        },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
      ["--profile", "standard", "--tools", "batch_search,quick_outline"],
    );
    assert.equal(res.code, 0, res.stderr);
    const parsed = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const list = parsed.find((m) => m.id === 2);
    const tools = list.result.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>;
    assert.deepEqual(tools.map((t) => t.name), ["batch_search", "quick_outline"]);
    assert.ok(JSON.stringify(tools[0]!.inputSchema).includes('"minItems"'));
  });

  it("supports --profile ollama-96k with minimal schema and v0.4.0 serverInfo", async () => {
    const res = await sendMessages(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } },
        },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
      ["--profile", "ollama-96k"],
    );
    assert.equal(res.code, 0, res.stderr);
    const parsed = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const init = parsed.find((m) => m.id === 1);
    assert.equal(init.result.serverInfo.version, "0.4.0");
    const list = parsed.find((m) => m.id === 2);
    const tools = list.result.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>;
    assert.equal(tools.length, 5);
    assert.ok(!JSON.stringify(tools[0]!.inputSchema).includes('"minItems"'));
  });

  it("infers cwd from explicit absolute targets when cwd is omitted (and still rejects relative targets)", async () => {
    const targetDir = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-infer-cwd-"));
    try {
      const absFile = path.join(targetDir, "hello.ts");
      await fs.writeFile(absFile, "export const greeting = 'hi';\n", "utf8");

      const res = await sendMessages(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } },
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "batch_search",
              arguments: { queries: [{ type: "text", pattern: "greeting", path: absFile }] },
            },
          },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "apply_edits",
              arguments: { edits: [{ path: absFile, hunks: [{ target: "'hi'", replacement: "'hello'" }] }] },
            },
          },
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "apply_edits",
              arguments: { edits: [{ path: "relative-file.ts", create: "x\n" }] },
            },
          },
        ],
        [],
        {},
        os.homedir(),
      );
      assert.equal(res.code, 0, res.stderr);
      const parsed = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
      const searchReply = parsed.find((m) => m.id === 2);
      assert.equal(searchReply.result.isError, false, JSON.stringify(searchReply));
      assert.match(searchReply.result.content[0].text, /greeting/);

      const editReply = parsed.find((m) => m.id === 3);
      assert.equal(editReply.result.isError, false, JSON.stringify(editReply));
      assert.equal(await fs.readFile(absFile, "utf8"), "export const greeting = 'hello';\n");

      const relReply = parsed.find((m) => m.id === 4);
      assert.equal(relReply.result.isError, true);
      assert.match(relReply.result.content[0].text, /cwd/i);
    } finally {
      await fs.rm(targetDir, { recursive: true, force: true });
    }
  });

  it("supports --context-profile and --profile full|readonly|minimal (and rejects --profile + --tools)", async () => {
    const roRes = await sendMessages(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } },
        },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
      ["--context-profile", "ollama-96k", "--profile", "readonly"],
    );
    assert.equal(roRes.code, 0, roRes.stderr);
    const roParsed = roRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const roTools = roParsed.find((m) => m.id === 2).result.tools as Array<{ name: string }>;
    assert.deepEqual(
      roTools.map((t) => t.name).sort(),
      ["batch_search", "quick_outline", "read_slices"],
    );

    const minRes = await sendMessages(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } },
        },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
      ["--profile=minimal"],
    );
    assert.equal(minRes.code, 0, minRes.stderr);
    const minParsed = minRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const minTools = minParsed.find((m) => m.id === 2).result.tools as Array<{ name: string }>;
    assert.deepEqual(
      minTools.map((t) => t.name).sort(),
      ["apply_edits", "batch_search", "run_checks"],
    );

    const conflictRes = await sendMessages([], ["--profile", "readonly", "--tools", "batch_search"]);
    assert.equal(conflictRes.code, 1);
    assert.match(conflictRes.stderr, /Cannot combine --profile and --tools/);
  });

  it("rejects empty/missing --schema-compat and resets defaultCwd on empty roots/list", async () => {
    for (const badArgs of [["--schema-compat="], ["--schema-compat"]]) {
      const badSchema = await sendMessages([], badArgs);
      assert.equal(badSchema.code, 1);
      assert.match(badSchema.stderr, /Invalid --schema-compat|Missing value (?:for|after) --schema-compat/);
    }

    const res = await sendMessages(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: { roots: { listChanged: true } },
            clientInfo: { name: "test", version: "1" },
          },
        },
        { jsonrpc: "2.0", id: 2, method: "notifications/initialized" },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "batch_search",
            arguments: { queries: [{ type: "glob", pattern: "*.ts" }] },
          },
        },
      ],
      [],
      {},
      os.homedir(),
    );
    assert.equal(res.code, 0, res.stderr);
    const parsed = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const listRootsReq = parsed.find((m) => m.method === "roots/list");
    assert.ok(listRootsReq, "Expected server to request roots/list");
  });
});
