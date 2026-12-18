import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import {
  createClineFastPlugin,
  isSubagentPluginContext,
  type AgentTool,
  type PluginApi,
} from "../src/cline-plugin.js";

const BUILT_PLUGIN_PATH = path.resolve(process.cwd(), "dist", "cline-plugin.js");

describe("ClineCore native plugin (cline-fast)", () => {
  let tmpRoot: string;
  let fakeHome: string;
  let wsDir: string;
  let wsOtherDir: string;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-plugin-test-"));
    fakeHome = path.join(tmpRoot, "home");
    wsDir = path.join(tmpRoot, "ws-alpha");
    wsOtherDir = path.join(tmpRoot, "ws-beta");
    await fs.mkdir(path.join(fakeHome, ".cline", "data", "settings"), { recursive: true });
    await fs.mkdir(path.join(wsDir, "src"), { recursive: true });
    await fs.mkdir(path.join(wsOtherDir, "src"), { recursive: true });

    await fs.writeFile(
      path.join(wsDir, "package.json"),
      JSON.stringify({ name: "ws-alpha", scripts: { test: "echo ok" } }, null, 2),
      "utf8",
    );
    await fs.writeFile(
      path.join(wsDir, "src", "index.ts"),
      "export function alphaHello(name: string): string {\n  return `hi ${name}`;\n}\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(wsOtherDir, "src", "other.ts"),
      "export const betaToken = 'BETA_MARKER';\n",
      "utf8",
    );
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("exports valid zero-dependency ClineCore plugin bundle from dist/cline-plugin.js", async () => {
    const bundleText = await fs.readFile(BUILT_PLUGIN_PATH, "utf8");
    assert.ok(!bundleText.includes("@cline/sdk"), "bundle must have zero runtime @cline/sdk imports");

    const mod = (await import(pathToFileURL(BUILT_PLUGIN_PATH).href)) as {
      default?: {
        name?: string;
        manifest?: { capabilities?: string[] };
        setup?: unknown;
      };
    };
    const plugin = mod.default;
    assert.ok(plugin);
    assert.equal(plugin.name, "cline-fast");
    assert.deepEqual(plugin.manifest?.capabilities, ["tools", "rules", "commands"]);
    assert.equal(typeof plugin.setup, "function");
  });

  it("registers all 5 tools, static snapshot rule, and slash commands with ollama-64k defaults", async () => {
    const tools: AgentTool[] = [];
    const rules: Array<{ id: string; content: string; source?: string }> = [];
    const commands: Array<{ name: string; description: string; handler: (i: string) => unknown }> = [];

    const api: PluginApi = {
      registerTool: (t) => tools.push(t),
      registerRule: (r) => rules.push(r),
      registerCommand: (c) => commands.push(c),
    };

    const plugin = createClineFastPlugin({
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
      pluginDir: process.cwd(),
      enableUpdater: false,
    });

    await plugin.setup(api, {
      session: { sessionId: "sess-1" },
      client: { name: "cline-desktop", version: "0.0.50" },
      workspaceInfo: { rootPath: wsDir },
    });

    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["apply_edits", "batch_search", "quick_outline", "read_slices", "run_checks"],
    );

    // ollama-64k defaults to minimal schema compat (no minItems/maximum keywords)
    const batchSearchTool = tools.find((t) => t.name === "batch_search")!;
    const schemaJson = JSON.stringify(batchSearchTool.inputSchema);
    assert.ok(!schemaJson.includes('"minItems"'));
    assert.ok(!schemaJson.includes('"maximum"'));
    // Preserves literal "pattern" property
    assert.ok(schemaJson.includes('"pattern"'));

    // Single static rule combining compact routing + workspace snapshot
    assert.equal(rules.length, 1);
    assert.equal(rules[0]!.id, "cline-fast-routing");
    assert.match(rules[0]!.content, /# cline-fast Routing Rules/);
    assert.match(rules[0]!.content, /Do not re-read unchanged files/);
    assert.match(rules[0]!.content, /OLLAMA|single-slot GPU/i);
    assert.match(rules[0]!.content, /\[cline-fast workspace snapshot\] Workspace:/);
    assert.match(rules[0]!.content, /alphaHello|package\.json/);

    // Execute tools in-process using session workspace root (omitting cwd)
    const outlineRes = await tools
      .find((t) => t.name === "quick_outline")!
      .execute({ paths: ["src/index.ts"] });
    assert.equal(typeof outlineRes, "string");
    assert.match(outlineRes as string, /\[function\] alphaHello/);

    const searchRes = await tools
      .find((t) => t.name === "batch_search")!
      .execute({ queries: [{ type: "text", pattern: "alphaHello" }] });
    assert.equal(typeof searchRes, "string");
    assert.match(searchRes as string, /src\/index\.ts/);

    const editRes = await tools
      .find((t) => t.name === "apply_edits")!
      .execute({
        edits: [
          {
            path: "src/index.ts",
            hunks: [{ target: "return `hi ${name}`;", replacement: "return `hello ${name}`;" }],
          },
        ],
      });
    assert.equal(typeof editRes, "string");
    assert.match(editRes as string, /Applied edits to 1 file/);

    const checkRes = await tools
      .find((t) => t.name === "run_checks")!
      .execute({
        commands: [{ name: "echo", command: `${JSON.stringify(process.execPath)} -e "console.log('CHK_OK')"` }],
      });
    assert.equal(typeof checkRes, "string");
    assert.match(checkRes as string, /Checks: 1\/1 passed/);

    // Invalid tool call returns structured recoverable error object
    const badRes = await tools
      .find((t) => t.name === "quick_outline")!
      .execute({ paths: [] });
    assert.equal(typeof badRes, "object");
    assert.ok(badRes && "error" in (badRes as Record<string, unknown>));

    // Slash commands
    assert.deepEqual(commands.map((c) => c.name).sort(), ["fast-snapshot", "fast-status"]);
    const statusOut = (await commands.find((c) => c.name === "fast-status")!.handler("")) as {
      reply: string;
    };
    assert.match(statusOut.reply, /profile: ollama-64k/);
    const snapOut = (await commands.find((c) => c.name === "fast-snapshot")!.handler("")) as {
      reply: string;
    };
    assert.match(snapOut.reply, /\[cline-fast workspace snapshot\]/);
  });

  it("isolates concurrent sessions and merges 3-tier global/workspace/env configs", async () => {
    // Global config sets standard profile
    await fs.writeFile(
      path.join(fakeHome, ".cline", "data", "settings", "cline-fast.json"),
      JSON.stringify({ profile: "standard" }),
      "utf8",
    );
    // Workspace beta overrides tools subset + local rules
    await fs.mkdir(path.join(wsOtherDir, ".cline"), { recursive: true });
    await fs.writeFile(
      path.join(wsOtherDir, ".cline", "cline-fast.json"),
      JSON.stringify({ tools: ["batch_search", "quick_outline"], maxBytes: 12000 }),
      "utf8",
    );
    await fs.writeFile(
      path.join(wsOtherDir, ".cline", "cline-fast.local.md"),
      "Always prefer vitest over jest in ws-beta.",
      "utf8",
    );

    const toolsA: AgentTool[] = [];
    const rulesA: Array<{ id: string; content: string }> = [];
    const toolsB: AgentTool[] = [];
    const rulesB: Array<{ id: string; content: string }> = [];

    const plugin = createClineFastPlugin({
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
      pluginDir: process.cwd(),
      enableUpdater: false,
    });

    await plugin.setup(
      {
        registerTool: (t) => toolsA.push(t),
        registerRule: (r) => rulesA.push(r),
        registerCommand: () => {},
      },
      { session: { sessionId: "sess-a" }, workspaceInfo: { rootPath: wsDir } },
    );

    await plugin.setup(
      {
        registerTool: (t) => toolsB.push(t),
        registerRule: (r) => rulesB.push(r),
        registerCommand: () => {},
      },
      { session: { sessionId: "sess-b" }, workspaceInfo: { rootPath: wsOtherDir } },
    );

    assert.equal(toolsA.length, 5);
    assert.equal(toolsB.length, 2);
    assert.deepEqual(toolsB.map((t) => t.name), ["batch_search", "quick_outline"]);
    assert.match(rulesB[0]!.content, /Always prefer vitest over jest in ws-beta/);

    // Calling session A's search must search ws-alpha, not ws-beta
    const resA = (await toolsA
      .find((t) => t.name === "batch_search")!
      .execute({ queries: [{ type: "text", pattern: "BETA_MARKER" }] })) as string;
    assert.match(resA, /\(no matches\)/);

    // Calling session B's search must search ws-beta
    const resB = (await toolsB
      .find((t) => t.name === "batch_search")!
      .execute({ queries: [{ type: "text", pattern: "BETA_MARKER" }] })) as string;
    assert.match(resB, /src\/other\.ts/);
  });

  it("propagates AbortSignal to run_checks child processes", async () => {
    const tools: AgentTool[] = [];
    const plugin = createClineFastPlugin({
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
      pluginDir: process.cwd(),
      enableUpdater: false,
    });
    await plugin.setup(
      {
        registerTool: (t) => tools.push(t),
        registerRule: () => {},
        registerCommand: () => {},
      },
      { session: { sessionId: "sess-abort" }, workspaceInfo: { rootPath: wsDir } },
    );

    const runChecksTool = tools.find((t) => t.name === "run_checks")!;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    const t0 = Date.now();
    const out = await runChecksTool.execute(
      {
        commands: [
          {
            name: "slow",
            command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('done'), 8000)"`,
          },
        ],
      },
      { signal: ac.signal },
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 4000, `Expected quick abort (<4s), took ${elapsed}ms`);
    assert.equal(typeof out, "string");
    assert.match(out as string, /0\/1 passed/);
  });

  it("applies ollama-96k profile limits and Local 96K routing guidance", async () => {
    await fs.writeFile(
      path.join(fakeHome, ".cline", "data", "settings", "cline-fast.json"),
      JSON.stringify({ profile: "ollama-96k" }),
      "utf8",
    );

    const tools: AgentTool[] = [];
    const rules: Array<{ id: string; content: string }> = [];
    const commands: Array<{ name: string; description: string; handler: (i: string) => unknown }> = [];

    const plugin = createClineFastPlugin({
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
      pluginDir: process.cwd(),
      enableUpdater: false,
    });

    await plugin.setup(
      {
        registerTool: (t) => tools.push(t),
        registerRule: (r) => rules.push(r),
        registerCommand: (c) => commands.push(c),
      },
      { session: { sessionId: "sess-96k" }, workspaceInfo: { rootPath: wsDir } },
    );

    const schemaJson = JSON.stringify(tools.find((t) => t.name === "batch_search")!.inputSchema);
    assert.ok(!schemaJson.includes('"minItems"'));
    assert.match(rules[0]!.content, /Local 96K \/ single-slot GPU hygiene/);
    assert.match(rules[0]!.content, />25s[\s\S]*run_checks/);
    assert.match(rules[0]!.content, /fixed 30s timeout/);
    assert.match(rules[0]!.content, /<=150/);
    assert.match(rules[0]!.content, /Do not re-read unchanged files/);

    const statusOut = (await commands.find((c) => c.name === "fast-status")!.handler("")) as {
      reply: string;
    };
    assert.match(statusOut.reply, /profile: ollama-96k/);
    assert.match(statusOut.reply, /maxBytes=12000, snapshotMaxBytes=1400, schemaCompat=minimal/);
    assert.match(statusOut.reply, /toolProfile: full/);

    // Verify toolProfile preset ("minimal") filters registered tools
    await fs.writeFile(
      path.join(fakeHome, ".cline", "data", "settings", "cline-fast.json"),
      JSON.stringify({ contextProfile: "ollama-64k", toolProfile: "minimal" }),
      "utf8",
    );
    const minTools: AgentTool[] = [];
    const minCommands: Array<{ name: string; description: string; handler: (i: string) => unknown }> = [];
    const minPlugin = createClineFastPlugin({
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
      pluginDir: process.cwd(),
      enableUpdater: false,
    });
    await minPlugin.setup(
      {
        registerTool: (t) => minTools.push(t),
        registerRule: () => {},
        registerCommand: (c) => minCommands.push(c),
      },
      { session: { sessionId: "sess-minimal" }, workspaceInfo: { rootPath: wsDir } },
    );
    assert.deepEqual(
      minTools.map((t) => t.name).sort(),
      ["apply_edits", "batch_search", "run_checks"],
    );
    const minStatus = (await minCommands.find((c) => c.name === "fast-status")!.handler("")) as {
      reply: string;
    };
    assert.match(minStatus.reply, /toolProfile: minimal/);
  });

  it("identifies subagent PluginContext sessions so background updater is skipped", async () => {
    assert.equal(isSubagentPluginContext(undefined), false);
    assert.equal(isSubagentPluginContext({ session: { sessionId: "main-1" } }), false);
    assert.equal(isSubagentPluginContext({ session: { sessionId: "sub-1", isSubagent: true } }), true);
    assert.equal(isSubagentPluginContext({ session: { sessionId: "sub-2", parentSessionId: "main-1" } }), true);
    assert.equal(isSubagentPluginContext({ session: { sessionId: "sub-3", conversationId: "c-2", rootConversationId: "c-1" } }), true);
    assert.equal(isSubagentPluginContext({ isSubagent: true }), true);
    assert.equal(isSubagentPluginContext({ session: { sessionId: "sub-4" }, parentSessionId: "main-1" }), true);
    assert.equal(isSubagentPluginContext({ session: { sessionId: "child", rootSessionId: "root-1" } }), true);

    const subPlugin = createClineFastPlugin({
      env: { HOME: fakeHome, USERPROFILE: fakeHome, CLINE_FAST_AUTO_UPDATE: "auto" },
      pluginDir: process.cwd(),
      enableUpdater: true,
    });
    const tools: AgentTool[] = [];
    await subPlugin.setup(
      {
        registerTool: (t) => tools.push(t),
        registerRule: () => {},
        registerCommand: () => {},
      },
      { session: { sessionId: "sess-subagent", isSubagent: true }, workspaceInfo: { rootPath: wsDir } },
    );
    assert.ok(tools.length >= 3);
  });
});
