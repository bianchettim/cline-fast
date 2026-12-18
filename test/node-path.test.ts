import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  isElectronNodeProcess,
  isEphemeralNodePath,
  MIN_SUPPORTED_NODE_MAJOR,
  parseNodePathPreference,
  resolveAutoNodeCommand,
  resolveNodeCommandForPlugin,
} from "../src/utils/node-path.js";

const INSTALL_SCRIPT = path.resolve(process.cwd(), "scripts", "install.mjs");
const IS_WIN = process.platform === "win32";

interface InstallerNodeHelpers {
  parseNodePathPreference: (raw: unknown, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform) => string;
  resolveNodeCommandForPlugin: (opts?: Record<string, unknown>) => {
    command: string;
    source: string;
  };
  assertValidExplicitNodePath: (nodePath: string) => void;
  buildMcpServerEntry: (
    serverEntryPath: string,
    opts?: Record<string, unknown>,
    env?: NodeJS.ProcessEnv,
    existingCommand?: string | null,
  ) => { transport: { type: string; command: string; args: string[] } };
}

describe("node-path resolution and GUI MCP pinning (Node >= 22)", () => {
  let tmpRoot: string;
  let installerHelpers: InstallerNodeHelpers;

  before(async () => {
    tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-nodepath-")));
    installerHelpers = (await import(pathToFileURL(INSTALL_SCRIPT).href)) as InstallerNodeHelpers;
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("parses nodePath preferences and expands ~/ while rejecting unsafe values", () => {
    assert.equal(MIN_SUPPORTED_NODE_MAJOR, 22);
    const fakeHome = IS_WIN ? "C:\\Users\\Alice" : "/home/alice";
    const env = { HOME: fakeHome, USERPROFILE: fakeHome };

    assert.equal(parseNodePathPreference("auto", env), "auto");
    assert.equal(parseNodePathPreference("  AUTO ", env), "auto");
    assert.equal(parseNodePathPreference("node", env), "node");
    assert.equal(parseNodePathPreference("bare", env), "node");
    assert.equal(
      parseNodePathPreference("~/bin/node", env),
      path.normalize(path.join(fakeHome, "bin", "node")),
    );
    assert.equal(
      installerHelpers.parseNodePathPreference("~/bin/node", env),
      path.normalize(path.join(fakeHome, "bin", "node")),
    );

    const absBin = IS_WIN ? "C:\\Program Files\\nodejs\\node.exe" : "/opt/homebrew/bin/node";
    assert.equal(parseNodePathPreference(absBin, env), path.normalize(absBin));

    for (const bad of ["", "   ", "-bad", "--upload-pack", "rel/node", "bogus", "/a\nb/node", "/a\0/node"]) {
      assert.equal(parseNodePathPreference(bad, env), "", `Expected empty parse for ${JSON.stringify(bad)}`);
    }
    assert.equal(parseNodePathPreference(null, env), "");
    assert.equal(parseNodePathPreference(123, env), "");
  });

  it("identifies ephemeral fnm_multishells and tmp paths while keeping stable dirs", () => {
    const tmpBase = path.join(tmpRoot, "isolated-tmp");
    const env = { TMPDIR: tmpBase, TEMP: tmpBase };

    assert.equal(
      isEphemeralNodePath(
        path.join(tmpRoot, "fnm_multishells", "12345_1700", "bin", "node"),
        env,
      ),
      true,
    );
    assert.equal(isEphemeralNodePath(path.join(tmpBase, "bin", "node"), env), true);
    assert.equal(
      isEphemeralNodePath(path.join(tmpRoot, "stable-opt", "bin", "node"), env),
      false,
    );
  });

  it("prefers stable PATH symlinks and Homebrew Cellar prefix links over ephemeral or versioned execPath", async () => {
    if (IS_WIN) return;

    const fakeEnvTmp = path.join(tmpRoot, "non-matching-tmp");
    const ephemeralDir = path.join(tmpRoot, "fnm_multishells", "999_1", "bin");
    const stableBinDir = path.join(tmpRoot, "stable-homebrew", "bin");
    const brewRoot = path.join(tmpRoot, "custom-brew");
    const cellarBinDir = path.join(brewRoot, "Cellar", "node@22", "22.14.0", "bin");
    const optBinDir = path.join(brewRoot, "opt", "node@22", "bin");

    await fs.mkdir(ephemeralDir, { recursive: true });
    await fs.mkdir(stableBinDir, { recursive: true });
    await fs.mkdir(cellarBinDir, { recursive: true });
    await fs.mkdir(optBinDir, { recursive: true });

    const ephNode = path.join(ephemeralDir, "node");
    const stableNode = path.join(stableBinDir, "node");
    const cellarNode = path.join(cellarBinDir, "node");
    const optNode = path.join(optBinDir, "node");
    const ephRealDir = path.join(tmpRoot, "real-node-dir");
    await fs.mkdir(ephRealDir, { recursive: true });
    const ephRealNode = path.join(ephRealDir, "node");

    await fs.writeFile(cellarNode, "#!/bin/sh\n", { mode: 0o755 });
    await fs.writeFile(ephRealNode, "#!/bin/sh\n", { mode: 0o755 });
    await fs.symlink(process.execPath, stableNode);
    await fs.symlink(cellarNode, optNode);
    await fs.symlink(ephRealNode, ephNode);

    const viaPath = resolveAutoNodeCommand({
      env: {
        PATH: `${ephemeralDir}:${stableBinDir}`,
        TMPDIR: fakeEnvTmp,
      },
      execPath: process.execPath,
    });
    assert.equal(viaPath.command, stableNode);
    assert.equal(viaPath.source, "path-symlink");

    const viaBrew = resolveAutoNodeCommand({
      env: {
        PATH: "",
        TMPDIR: fakeEnvTmp,
      },
      execPath: cellarNode,
    });
    assert.equal(viaBrew.command, optNode);
    assert.equal(viaBrew.source, "homebrew-prefix");

    const viaEphExec = resolveAutoNodeCommand({
      env: { PATH: "", TMPDIR: fakeEnvTmp },
      execPath: ephNode,
    });
    assert.equal(viaEphExec.command, await fs.realpath(ephRealNode));
    assert.equal(viaEphExec.source, "exec-path");
  });

  it("avoids raw Electron helper binary when ELECTRON_RUN_AS_NODE=1 and requires Node >= 22", async () => {
    assert.equal(isElectronNodeProcess({ ELECTRON_RUN_AS_NODE: "1" }, "darwin"), true);
    assert.equal(isElectronNodeProcess({ electron_run_as_node: "1" }, "win32"), true);
    assert.equal(isElectronNodeProcess({ ELECTRON_RUN_AS_NODE: "0" }, "linux"), false);
    assert.equal(isElectronNodeProcess({}, "darwin"), false);

    const electronFakeHome = path.join(tmpRoot, "electron-home");
    const electronBinDir = path.join(tmpRoot, "electron-path-bin");
    await fs.mkdir(electronFakeHome, { recursive: true });
    await fs.mkdir(electronBinDir, { recursive: true });

    const fakeElectronHelper = path.join(tmpRoot, "Cline Helper");
    const standaloneName = IS_WIN ? "node.exe" : "node";
    const standaloneNode = path.join(electronBinDir, standaloneName);
    const oldNode20 = path.join(tmpRoot, IS_WIN ? "old-node20.exe" : "old-node20");

    await fs.writeFile(fakeElectronHelper, "helper", "utf8");
    await fs.writeFile(standaloneNode, "standalone", "utf8");
    await fs.writeFile(oldNode20, "old20", "utf8");
    if (!IS_WIN) {
      await fs.chmod(fakeElectronHelper, 0o755);
      await fs.chmod(standaloneNode, 0o755);
      await fs.chmod(oldNode20, 0o755);
    }

    const resStandalone = resolveAutoNodeCommand({
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        HOME: electronFakeHome,
        USERPROFILE: electronFakeHome,
        PATH: electronBinDir,
        TMPDIR: path.join(tmpRoot, "unused-tmp"),
      },
      execPath: fakeElectronHelper,
      existingCommand: oldNode20,
      probeNodeMajor: (bin) => {
        if (bin === oldNode20) return 20;
        if (bin === standaloneNode) return 22;
        return null;
      },
    });
    assert.equal(resStandalone.command, standaloneNode);
    assert.equal(resStandalone.source, "electron-fallback-node");
    assert.notEqual(resStandalone.command, fakeElectronHelper);

    const resOnly20 = resolveAutoNodeCommand({
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        HOME: electronFakeHome,
        USERPROFILE: electronFakeHome,
        PATH: "",
        TMPDIR: path.join(tmpRoot, "unused-tmp"),
      },
      execPath: fakeElectronHelper,
      existingCommand: oldNode20,
      probeNodeMajor: (bin) => (bin === oldNode20 ? 20 : null),
    });
    assert.equal(resOnly20.command, "node");
    assert.equal(resOnly20.source, "bare-fallback");
  });

  it("matches scripts/install.mjs parity and enforces --node-path CLI / config / doctor / mcp-config flow", async () => {
    assert.equal(
      resolveNodeCommandForPlugin({ modeOrPath: "node" }).command,
      installerHelpers.resolveNodeCommandForPlugin({ modeOrPath: "node" }).command,
    );

    const missingBin = path.join(tmpRoot, "missing-node-bin");
    const fallbackRes = resolveNodeCommandForPlugin({ modeOrPath: missingBin });
    assert.equal(fallbackRes.source, "explicit-fallback-auto");
    assert.notEqual(fallbackRes.command, missingBin);
    assert.throws(() => installerHelpers.assertValidExplicitNodePath(missingBin), /executable file not found/);

    if (!IS_WIN) {
      const fakeOldNode = path.join(tmpRoot, "node-v20");
      await fs.writeFile(fakeOldNode, "#!/bin/sh\necho v20.18.0\n", { mode: 0o755 });
      assert.throws(() => installerHelpers.assertValidExplicitNodePath(fakeOldNode), /Node\.js >= 22 \(found v20\)/);
    }

    const fakeHome = path.join(tmpRoot, "cli-home");
    const fakeData = path.join(fakeHome, ".cline", "data");
    const fakeCache = path.join(fakeHome, ".cline", "cache", "cline-fast");
    await fs.mkdir(fakeData, { recursive: true });
    const env = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CLINE_DATA_DIR: fakeData,
      CLINE_FAST_CACHE_DIR: fakeCache,
      CLINE_FAST_SKIP_CLI: "1",
    };

    const bareEntry = installerHelpers.buildMcpServerEntry(
      "/tmp/mcp-server.mjs",
      { contextProfile: "ollama-64k", nodePath: "node" },
      env,
    );
    assert.equal(bareEntry.transport.command, "node");

    const explicitEntry = installerHelpers.buildMcpServerEntry(
      "/tmp/mcp-server.mjs",
      { contextProfile: "ollama-64k", nodePath: process.execPath },
      env,
    );
    assert.equal(explicitEntry.transport.command, path.normalize(process.execPath));

    const cfgBare = spawnSync(
      process.execPath,
      [INSTALL_SCRIPT, "config", "--node-path", "node", "--json"],
      { env, encoding: "utf8" },
    );
    assert.equal(cfgBare.status, 0, cfgBare.stderr);
    const cfgBareJson = JSON.parse(cfgBare.stdout) as {
      updaterConfig: { nodePath?: string };
      effective: { nodePath: { preference: string; command: string; source: string } };
    };
    assert.equal(cfgBareJson.updaterConfig.nodePath, "node");
    assert.equal(cfgBareJson.effective.nodePath.preference, "node");
    assert.equal(cfgBareJson.effective.nodePath.command, "node");

    const mcpCfgOut = spawnSync(
      process.execPath,
      [INSTALL_SCRIPT, "mcp-config", "--node-path", process.execPath, "--json"],
      { env, encoding: "utf8" },
    );
    assert.equal(mcpCfgOut.status, 0, mcpCfgOut.stderr);
    const mcpCfgJson = JSON.parse(mcpCfgOut.stdout) as {
      clineDesktop: { mcpServers: { "cline-fast": { transport: { command: string } } } };
      standardMcp: { mcpServers: { "cline-fast": { command: string } } };
    };
    assert.equal(
      mcpCfgJson.clineDesktop.mcpServers["cline-fast"].transport.command,
      path.normalize(process.execPath),
    );
    assert.equal(
      mcpCfgJson.standardMcp.mcpServers["cline-fast"].command,
      path.normalize(process.execPath),
    );

    const badCombo = spawnSync(
      process.execPath,
      [INSTALL_SCRIPT, "doctor", "--node-path", "auto"],
      { env, encoding: "utf8" },
    );
    assert.notEqual(badCombo.status, 0);
    assert.match(badCombo.stderr, /--node-path is only supported/);
  });
});
