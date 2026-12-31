import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const INSTALLER_SCRIPT = path.resolve(process.cwd(), "scripts", "install.mjs");

function runInstaller(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [INSTALLER_SCRIPT, ...args], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
}

describe("cline-fast installer, config, doctor, and uninstall", () => {
  let tmpRoot: string;
  let fakeHome: string;
  let baseEnv: NodeJS.ProcessEnv;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-installer-test-"));
    fakeHome = path.join(tmpRoot, "home");
    await fs.mkdir(path.join(fakeHome, ".cline", "data", "settings"), { recursive: true });

    // Pre-populate cline_mcp_settings.json with existing servers to ensure they are preserved
    await fs.writeFile(
      path.join(fakeHome, ".cline", "data", "settings", "cline_mcp_settings.json"),
      JSON.stringify(
        {
          mcpServers: {
            "chrome-devtools": {
              transport: { type: "stdio", command: "npx", args: ["chrome-devtools-mcp@1.2.0"] },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    baseEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CLINE_FAST_SKIP_CLI: "1",
    };
    delete baseEnv.CLINE_DATA_DIR;
    delete baseEnv.CLINE_MCP_SETTINGS_PATH;
    delete baseEnv.CLINE_FAST_CACHE_DIR;
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("installs plugin mode, configures profiles, runs doctor, installs/removes mcp preserving existing servers", async () => {
    // 1. Install in plugin mode
    const instPlugin = runInstaller(["install", "--mode", "plugin", "--profile", "ollama-64k", "--json"], baseEnv);
    assert.equal(instPlugin.status, 0, instPlugin.stderr);
    const parsedPlugin = JSON.parse(instPlugin.stdout);
    assert.equal(parsedPlugin.ok, true);
    assert.equal(parsedPlugin.profile, "ollama-64k");
    assert.equal(parsedPlugin.pluginSmoke.toolNames.length, 5);
    assert.equal(parsedPlugin.mcpSmoke.tools.length, 5);

    // 2. Config switch to standard, ollama-96k, and back to ollama-64k
    const cfgRes = runInstaller(["config", "--profile", "standard", "--auto-update", "notify", "--json"], baseEnv);
    assert.equal(cfgRes.status, 0, cfgRes.stderr);
    const parsedCfg = JSON.parse(cfgRes.stdout);
    assert.equal(parsedCfg.profileConfig.profile, "standard");
    assert.equal(parsedCfg.profileConfig.maxBytes, 16000);
    assert.equal(parsedCfg.updaterConfig.autoUpdate, "notify");

    const cfg96Res = runInstaller(["config", "--profile", "ollama-96k", "--json"], baseEnv);
    assert.equal(cfg96Res.status, 0, cfg96Res.stderr);
    const parsed96Cfg = JSON.parse(cfg96Res.stdout);
    assert.equal(parsed96Cfg.profileConfig.profile, "ollama-96k");
    assert.equal(parsed96Cfg.profileConfig.maxBytes, 12000);
    assert.equal(parsed96Cfg.profileConfig.schemaCompat, "minimal");

    const cfg64Res = runInstaller(["config", "--profile", "ollama-64k", "--json"], baseEnv);
    assert.equal(cfg64Res.status, 0, cfg64Res.stderr);
    const parsed64Cfg = JSON.parse(cfg64Res.stdout);
    assert.equal(parsed64Cfg.profileConfig.profile, "ollama-64k");
    assert.equal(parsed64Cfg.profileConfig.maxBytes, 8000);
    assert.equal(parsed64Cfg.profileConfig.schemaCompat, "minimal");

    // 3. Install MCP mode & verify existing chrome-devtools entry is preserved
    const instMcp = runInstaller(["install", "--mode", "mcp", "--profile", "ollama-64k", "--json"], baseEnv);
    assert.equal(instMcp.status, 0, instMcp.stderr);
    const mcpSettings = JSON.parse(
      await fs.readFile(
        path.join(fakeHome, ".cline", "data", "settings", "cline_mcp_settings.json"),
        "utf8",
      ),
    );
    assert.ok(mcpSettings.mcpServers["chrome-devtools"], "existing MCP server must be preserved");
    assert.equal(mcpSettings.mcpServers["cline-fast"].transport.type, "stdio");
    assert.notEqual(mcpSettings.mcpServers["cline-fast"].transport.command, "node");
    assert.ok(path.isAbsolute(mcpSettings.mcpServers["cline-fast"].transport.command));
    const rulesInstalled = await fs.readFile(path.join(fakeHome, ".cline", "rules", "cline-fast.md"), "utf8");
    assert.match(rulesInstalled, /cline-fast Routing Rules/);

    // Explicit --node-path node writes bare "node"; config --node-path updates existing MCP command
    const instBareNode = runInstaller(["install", "--mode", "mcp", "--node-path", "node", "--json"], baseEnv);
    assert.equal(instBareNode.status, 0, instBareNode.stderr);
    const mcpBare = JSON.parse(
      await fs.readFile(
        path.join(fakeHome, ".cline", "data", "settings", "cline_mcp_settings.json"),
        "utf8",
      ),
    );
    assert.equal(mcpBare.mcpServers["cline-fast"].transport.command, "node");

    const cfgPinNode = runInstaller(["config", "--node-path", process.execPath, "--json"], baseEnv);
    assert.equal(cfgPinNode.status, 0, cfgPinNode.stderr);
    const mcpPinned = JSON.parse(
      await fs.readFile(
        path.join(fakeHome, ".cline", "data", "settings", "cline_mcp_settings.json"),
        "utf8",
      ),
    );
    assert.equal(mcpPinned.mcpServers["cline-fast"].transport.command, path.normalize(process.execPath));

    // 4. Doctor passes
    const docRes = runInstaller(["doctor", "--json"], baseEnv);
    assert.equal(docRes.status, 0, docRes.stderr);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.ok, true);
    assert.equal(docJson.mcpSettingsHasEntry, true);

    // 5. mcp-config prints Cline Desktop snippet
    const mcpCfgRes = runInstaller(["mcp-config", "--json"], baseEnv);
    assert.equal(mcpCfgRes.status, 0, mcpCfgRes.stderr);
    const snippet = JSON.parse(mcpCfgRes.stdout);
    assert.equal(snippet.clineDesktop.mcpServers["cline-fast"].transport.type, "stdio");

    // 6. Uninstall removes cline-fast but keeps chrome-devtools
    const uninstRes = runInstaller(["uninstall", "--json"], baseEnv);
    assert.equal(uninstRes.status, 0, uninstRes.stderr);
    const mcpAfter = JSON.parse(
      await fs.readFile(
        path.join(fakeHome, ".cline", "data", "settings", "cline_mcp_settings.json"),
        "utf8",
      ),
    );
    assert.ok(mcpAfter.mcpServers["chrome-devtools"], "existing MCP server must remain after uninstall");
    assert.equal(mcpAfter.mcpServers["cline-fast"], undefined);
  });

  it("supports --context-profile, --profile full|readonly|minimal, --spill, --repo, config --reset, and doctor spillCache", async () => {
    const instRo = runInstaller(
      ["install", "--mode", "mcp", "--context-profile", "ollama-96k", "--profile", "readonly", "--json"],
      baseEnv,
    );
    assert.equal(instRo.status, 0, instRo.stderr);
    const parsedRo = JSON.parse(instRo.stdout);
    assert.equal(parsedRo.contextProfile, "ollama-96k");
    assert.equal(parsedRo.toolProfile, "readonly");
    assert.deepEqual(parsedRo.pluginSmoke.toolNames.sort(), ["batch_search", "quick_outline", "read_slices"]);
    assert.deepEqual(parsedRo.mcpSmoke.tools.sort(), ["batch_search", "quick_outline", "read_slices"]);

    const conflict = runInstaller(["install", "--profile", "readonly", "--tools", "batch_search"], baseEnv);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /Cannot combine --profile and --tools/);

    const spillCfg = runInstaller(
      ["config", "--spill", "off", "--repo", "https://example.com/custom/cline-fast.git", "--json"],
      baseEnv,
    );
    assert.equal(spillCfg.status, 0, spillCfg.stderr);
    const parsedSpill = JSON.parse(spillCfg.stdout);
    assert.equal(parsedSpill.updaterConfig.spill, false);
    assert.equal(parsedSpill.updaterConfig.repoUrl, "https://example.com/custom/cline-fast.git");
    assert.equal(parsedSpill.effective.spill, false);

    const docSpill = runInstaller(["doctor", "--json"], baseEnv);
    assert.equal(docSpill.status, 0, docSpill.stderr);
    const docSpillJson = JSON.parse(docSpill.stdout);
    assert.equal(docSpillJson.spillCache.enabled, false);
    assert.equal(docSpillJson.spillCache.source, "config");

    const clearRepo = runInstaller(["config", "--repo", "default", "--spill=on", "--json"], baseEnv);
    assert.equal(clearRepo.status, 0, clearRepo.stderr);
    const parsedClear = JSON.parse(clearRepo.stdout);
    assert.equal(parsedClear.updaterConfig.repoUrl, undefined);
    assert.equal(parsedClear.effective.spill, true);

    const resetRes = runInstaller(["config", "--reset", "--json"], baseEnv);
    assert.equal(resetRes.status, 0, resetRes.stderr);
    const parsedReset = JSON.parse(resetRes.stdout);
    assert.equal(parsedReset.reset, true);
    assert.equal(parsedReset.profileConfig.profile, undefined);
    assert.equal(parsedReset.updaterConfig.spill, undefined);
    assert.equal(parsedReset.updaterConfig.nodePath, undefined);
  });

  it("warns on invalid CLINE_FAST_TOOLS in config and doctor while keeping MCP smoke passing, and rejects symlink targets", async () => {
    const badEnv = { ...baseEnv, CLINE_FAST_TOOLS: "not_a_real_tool" };
    const cfgTxt = runInstaller(["config"], badEnv);
    assert.equal(cfgTxt.status, 0, cfgTxt.stderr);
    assert.match(cfgTxt.stderr, /CLINE_FAST_TOOLS="not_a_real_tool" is invalid/);

    const cfgJson = runInstaller(["config", "--json"], badEnv);
    assert.equal(cfgJson.status, 0, cfgJson.stderr);
    const parsedCfg = JSON.parse(cfgJson.stdout);
    assert.equal(parsedCfg.invalidEnvOverrides.tools.value, "not_a_real_tool");

    const docTxt = runInstaller(["doctor"], badEnv);
    assert.equal(docTxt.status, 1, docTxt.stderr);
    assert.match(docTxt.stderr, /CLINE_FAST_TOOLS="not_a_real_tool" is invalid/);

    const docJson = runInstaller(["doctor", "--json"], badEnv);
    assert.equal(docJson.status, 1, docJson.stderr);
    const parsedDoc = JSON.parse(docJson.stdout);
    assert.equal(parsedDoc.ok, false);
    assert.equal(parsedDoc.pluginCheck.ok, false);
    assert.match(parsedDoc.pluginCheck.error, /CLINE_FAST_TOOLS/);
    assert.equal(parsedDoc.mcpCheck.ok, true);
    assert.equal(parsedDoc.invalidEnvOverrides.tools.value, "not_a_real_tool");

    const { pathToFileURL } = await import("node:url");
    const installUrl = pathToFileURL(path.resolve(process.cwd(), "scripts", "install.mjs")).href;
    const { assertNoSymlinkUnderRoot } = (await import(installUrl)) as {
      assertNoSymlinkUnderRoot: (rootDir: string, targetPath: string) => Promise<void>;
    };
    const symRoot = path.join(tmpRoot, "sym-root");
    const outsideDir = path.join(tmpRoot, "outside-dir");
    await fs.mkdir(symRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    try {
      await fs.symlink(outsideDir, path.join(symRoot, "dist"), "dir");
    } catch {
      return;
    }
    await assert.rejects(
      () => assertNoSymlinkUnderRoot(symRoot, path.join(symRoot, "dist", "mcp-server.mjs")),
      /symbolic link/i,
    );
  });
});
