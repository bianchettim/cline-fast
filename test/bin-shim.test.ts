import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fsSync, { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { UPDATER_RUNTIME_FILES } from "../src/utils/updater-core.js";

const INSTALL_SCRIPT = path.resolve(process.cwd(), "scripts", "install.mjs");
const IS_WIN = process.platform === "win32";
const SHELL_RC_FILES = [
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".zshrc",
  ".zprofile",
  ".zshenv",
];

interface ShimHelpers {
  getDefaultBinShimDirs: (env?: NodeJS.ProcessEnv) => string[];
  inspectBinShim: (
    binDir: string,
    spec: { name: string; relTarget: string },
  ) => Promise<{
    status: string;
    owned: boolean;
    kind: string | null;
    targetPath: string | null;
    pluginDir: string | null;
  }>;
  isInsideNodeModules: (targetPath: string) => boolean;
  parseShimWrapper: (content: string) => {
    hasMarker: boolean;
    targetPath: string | null;
  };
  renderPosixShimWrapper: (targetScriptPath: string) => string;
  renderWindowsCmdShim: (targetScriptPath: string) => string;
  renderWindowsPs1Shim: (targetScriptPath: string, nodeExecutable?: string | null) => string;
  isPowerShellExecutionPolicyPermissive: (policy: unknown) => boolean;
  shouldWriteWindowsPs1Shim: (env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform) => boolean;
  writeFileAtomically: (
    filePath: string,
    content: string,
    mode?: number | null,
    fsOps?: typeof fs,
  ) => Promise<void>;
}

let helpers: ShimHelpers;

function shimFileName(base: string): string {
  return IS_WIN ? `${base}.cmd` : base;
}

function findExecutableDir(cmdName: string): string | null {
  const rawPath = process.env.PATH || (IS_WIN ? process.env.Path || "" : "");
  const exts = IS_WIN ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const rawEntry of rawPath.split(path.delimiter)) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!entry) continue;
    for (const ext of exts) {
      const candidate = path.join(entry, `${cmdName}${ext}`);
      try {
        if (fsSync.statSync(candidate).isFile()) {
          return entry;
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

const GIT_BIN_DIR = findExecutableDir("git");

function makeIsolatedEnv(
  homeDir: string,
  extraPathEntries: string[] = [],
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const nodeDir = path.dirname(process.execPath);
  const systemDirs = IS_WIN
    ? [process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32") : "C:\\Windows\\System32"]
    : ["/usr/bin", "/bin"];
  const pathParts = [...extraPathEntries, nodeDir, GIT_BIN_DIR, ...systemDirs].filter(
    (p): p is string => Boolean(p),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLINE_FAST_SKIP_CLI: "1",
    PATH: pathParts.join(path.delimiter),
  };
  delete env.CLINE_DATA_DIR;
  delete env.CLINE_MCP_SETTINGS_PATH;
  delete env.CLINE_FAST_TOOLS;
  delete env.CLINE_FAST_REPO;
  delete env.CLINE_FAST_CACHE_DIR;
  if (IS_WIN) {
    delete env.Path;
    const drive = path.parse(homeDir).root.replace(/[\\/]+$/, "");
    env.HOMEDRIVE = drive;
    env.HOMEPATH = homeDir.slice(drive.length);
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runInstaller(
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [INSTALL_SCRIPT, ...args], {
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function runShimCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cmdExtraFlags: string[] = [],
): { status: number; stdout: string; stderr: string } {
  if (IS_WIN) {
    const quoteWin = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const cmdLine = [quoteWin(command), ...args.map(quoteWin)].join(" ");
    const res = spawnSync(
      process.env.ComSpec || "cmd.exe",
      [...cmdExtraFlags, "/d", "/s", "/c", `"${cmdLine}"`],
      {
        env,
        encoding: "utf8",
        windowsHide: true,
        windowsVerbatimArguments: true,
      },
    );
    if (res.error) throw res.error;
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  }
  const res = spawnSync(command, args, {
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function createLocalTagRepo(rootDir: string, tagVersion: string): Promise<string> {
  const repoRoot = process.cwd();
  const bareDir = path.join(rootDir, `bare-${tagVersion}.git`);
  const workDir = path.join(rootDir, `work-${tagVersion}`);
  await fs.mkdir(bareDir, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });
  gitSync(bareDir, ["init", "--bare"]);
  gitSync(workDir, ["init", "-b", "main"]);
  gitSync(workDir, ["config", "user.name", "Test User"]);
  gitSync(workDir, ["config", "user.email", "test@example.com"]);
  gitSync(workDir, ["config", "commit.gpgsign", "false"]);
  gitSync(workDir, ["config", "tag.gpgsign", "false"]);
  for (const rel of UPDATER_RUNTIME_FILES) {
    const src = path.join(repoRoot, rel);
    const dst = path.join(workDir, rel);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
  const pkgPath = path.join(workDir, "package.json");
  const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8")) as Record<string, unknown>;
  pkg.version = tagVersion;
  await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  gitSync(workDir, ["add", "."]);
  gitSync(workDir, ["commit", "-m", `release v${tagVersion}`]);
  gitSync(workDir, ["tag", "-a", `v${tagVersion}`, "-m", `v${tagVersion}`]);
  gitSync(workDir, ["remote", "add", "origin", bareDir]);
  gitSync(workDir, ["push", "origin", "main", "--tags"]);
  return pathToFileURL(bareDir).href;
}

describe("installer --bin-shim", () => {
  let tmpRoot: string;
  let repoVersion: string;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-bin-shim-"));
    helpers = (await import(pathToFileURL(INSTALL_SCRIPT).href)) as ShimHelpers;
    const pkg = JSON.parse(
      await fs.readFile(path.resolve(process.cwd(), "package.json"), "utf8"),
    ) as { version: string };
    repoVersion = pkg.version;
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("installs shims into ~/.local/bin when on PATH and executes cline-fast & cline-fast-mcp cleanly", async () => {
    const home = path.join(tmpRoot, "case-default-home");
    const localBin = path.join(home, ".local", "bin");
    await fs.mkdir(localBin, { recursive: true });

    const env = makeIsolatedEnv(home, [localBin]);
    const out = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--mode", "plugin", "--bin-shim"],
      { env, encoding: "utf8" },
    );
    const pluginDir = path.join(home, ".cline", "plugins", "cline-fast");

    assert.match(out, /Installed bin shim\(s\) in .*\.local[\\/]+bin: cline-fast(?:\.cmd)?, cline-fast-mcp(?:\.cmd)?/);
    assert.match(out, /- Bin shims: OK \(cline-fast(?:\.cmd)?, cline-fast-mcp(?:\.cmd)? in /);

    const cliShim = path.join(localBin, shimFileName("cline-fast"));
    const mcpShim = path.join(localBin, shimFileName("cline-fast-mcp"));

    if (IS_WIN) {
      const cliBody = await fs.readFile(cliShim, "utf8");
      const mcpBody = await fs.readFile(mcpShim, "utf8");
      assert.match(cliBody, /@rem cline-fast-bin-shim/);
      assert.match(cliBody, /@setlocal DisableDelayedExpansion/);
      assert.doesNotMatch(cliBody, /@?endlocal/i);
      assert.match(mcpBody, /@rem cline-fast-bin-shim/);
      assert.equal(
        helpers.parseShimWrapper(cliBody).targetPath,
        path.join(pluginDir, "scripts", "install.mjs"),
      );
      assert.equal(
        helpers.parseShimWrapper(mcpBody).targetPath,
        path.join(pluginDir, "dist", "mcp-server.mjs"),
      );
    } else {
      assert.ok((await fs.lstat(cliShim)).isSymbolicLink());
      assert.ok((await fs.lstat(mcpShim)).isSymbolicLink());
      assert.equal(
        await fs.realpath(cliShim),
        await fs.realpath(path.join(pluginDir, "scripts", "install.mjs")),
      );
      assert.equal(
        await fs.realpath(mcpShim),
        await fs.realpath(path.join(pluginDir, "dist", "mcp-server.mjs")),
      );
      assert.notEqual((await fs.stat(cliShim)).mode & 0o111, 0);
      assert.notEqual((await fs.stat(mcpShim)).mode & 0o111, 0);
    }

    const helpRes = runShimCommand("cline-fast", ["--help"], env);
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /cline-fast installer/);
    assert.match(helpRes.stdout, /--bin-shim/);

    const mcpHelpRes = runShimCommand("cline-fast-mcp", ["--cli", "--help"], env);
    assert.equal(mcpHelpRes.status, 0, mcpHelpRes.stderr);
    assert.match(mcpHelpRes.stdout, /cline-fast direct CLI mode/);
  });

  it("includes ~/bin as a default user PATH bin directory and removes shims cleanly on uninstall", async () => {
    const home = path.join(tmpRoot, "case-home-bin");
    const homeBin = path.join(home, "bin");
    await fs.mkdir(homeBin, { recursive: true });

    const env = makeIsolatedEnv(home, [homeBin]);
    const installOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--mode", "plugin", "--bin-shim"],
      { env, encoding: "utf8" },
    );
    assert.match(installOut, /Installed bin shim\(s\) in .*[\\/]bin: cline-fast(?:\.cmd)?, cline-fast-mcp(?:\.cmd)?/);

    const cliShim = path.join(homeBin, shimFileName("cline-fast"));
    assert.ok(await fs.lstat(cliShim));

    const docRes = runInstaller(["doctor"], env);
    assert.equal(docRes.status, 0, docRes.stderr);
    assert.match(docRes.stdout, /- Bin shims: OK \(cline-fast(?:\.cmd)?, cline-fast-mcp(?:\.cmd)? in /);

    const rmOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "uninstall"],
      { env, encoding: "utf8" },
    );
    assert.match(rmOut, /Removed bin shim\(s\) from /);
    await assert.rejects(fs.lstat(cliShim));
  });

  it("supports --bin-shim-dir (creating directory, noting non-PATH, and re-pointing)", async () => {
    const home1 = path.join(tmpRoot, "case-custom-dir-home-1");
    const home2 = path.join(tmpRoot, "case-custom-dir-home-2");
    const customBin = path.join(tmpRoot, "custom bin dir", "nested");
    await fs.mkdir(home1, { recursive: true });
    await fs.mkdir(home2, { recursive: true });

    const env1 = makeIsolatedEnv(home1);
    const out1 = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--mode", "plugin", "--bin-shim-dir", customBin],
      { env: env1, encoding: "utf8" },
    );
    assert.match(out1, /Installed bin shim\(s\) in /);
    assert.match(out1, /is not currently on PATH/);
    assert.match(out1, /- Bin shims: OK /);

    const env2 = makeIsolatedEnv(home2);
    execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--mode", "plugin", `--bin-shim-dir=${customBin}`],
      { env: env2, encoding: "utf8" },
    );
    const pluginDir2 = path.join(home2, ".cline", "plugins", "cline-fast");
    const cliShim = path.join(customBin, shimFileName("cline-fast"));
    const mcpShim = path.join(customBin, shimFileName("cline-fast-mcp"));
    if (!IS_WIN) {
      assert.equal(
        await fs.realpath(cliShim),
        await fs.realpath(path.join(pluginDir2, "scripts", "install.mjs")),
      );
    } else {
      assert.equal(
        helpers.parseShimWrapper(await fs.readFile(cliShim, "utf8")).targetPath,
        path.join(pluginDir2, "scripts", "install.mjs"),
      );
    }

    const res = runShimCommand(cliShim, ["--help"], env2);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /cline-fast installer/);

    const mcpRes = runShimCommand(mcpShim, ["--cli", "--help"], env2);
    assert.equal(mcpRes.status, 0, mcpRes.stderr);
    assert.match(mcpRes.stdout, /cline-fast direct CLI mode/);
  });

  it("prints a non-fatal actionable hint without modifying shell rc files when no user PATH bin dir exists", async () => {
    const homeMissing = path.join(tmpRoot, "case-no-local-bin");
    const homeNotOnPath = path.join(tmpRoot, "case-not-on-path");
    await fs.mkdir(homeMissing, { recursive: true });
    await fs.mkdir(path.join(homeNotOnPath, ".local", "bin"), { recursive: true });

    const outMissing = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--mode", "plugin", "--bin-shim"],
      { env: makeIsolatedEnv(homeMissing), encoding: "utf8" },
    );
    assert.match(outMissing, /skipped --bin-shim/i);
    assert.match(outMissing, /--bin-shim-dir/);

    const outNotOnPath = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--mode", "plugin", "--bin-shim"],
      { env: makeIsolatedEnv(homeNotOnPath), encoding: "utf8" },
    );
    assert.match(outNotOnPath, /is not on PATH/);
    assert.match(outNotOnPath, /--bin-shim-dir/);

    for (const h of [homeMissing, homeNotOnPath]) {
      for (const rc of SHELL_RC_FILES) {
        await assert.rejects(fs.lstat(path.join(h, rc)), `Must never create ${rc}`);
      }
    }

    const tildeEnv = makeIsolatedEnv(homeNotOnPath, ["~/.local/bin/"]);
    const outTilde = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--mode", "plugin", "--bin-shim"],
      { env: tildeEnv, encoding: "utf8" },
    );
    assert.match(outTilde, /Installed bin shim\(s\) in /);
    assert.match(outTilde, /- Bin shims: OK /);
  });

  it("skips global --bin-shim on --project unless --bin-shim-dir is given", async () => {
    const home = path.join(tmpRoot, "case-proj-home");
    const localBin = path.join(home, ".local", "bin");
    const projDir = path.join(tmpRoot, "case-project-repo");
    const projBin = path.join(tmpRoot, "case-project-bin");
    await fs.mkdir(localBin, { recursive: true });
    await fs.mkdir(projDir, { recursive: true });

    const env = makeIsolatedEnv(home, [localBin]);

    const projSkipOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--mode", "plugin", "--project", projDir, "--bin-shim"],
      { env, encoding: "utf8" },
    );
    assert.match(projSkipOut, /skipped --bin-shim for --project/i);
    await assert.rejects(fs.lstat(path.join(localBin, shimFileName("cline-fast"))));

    const projExplicitOut = execFileSync(
      process.execPath,
      [
        INSTALL_SCRIPT,
        "install",
        "--mode",
        "plugin",
        "--project",
        projDir,
        "--bin-shim-dir",
        projBin,
      ],
      { env, encoding: "utf8" },
    );
    assert.match(projExplicitOut, /Installed bin shim\(s\) in /);

    const rmProj = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "uninstall", "--project", projDir, "--bin-shim-dir", projBin],
      { env, encoding: "utf8" },
    );
    assert.match(rmProj, /Removed bin shim\(s\) from /);
    await assert.rejects(fs.lstat(path.join(projBin, shimFileName("cline-fast"))));
  });

  it("protects pre-existing unrelated files, symlinks, and node_modules symlinks from overwriting or deletion", async () => {
    assert.equal(helpers.isInsideNodeModules("/usr/local/lib/node_modules/cline-fast"), true);
    assert.equal(
      helpers.isInsideNodeModules("C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\cline-fast"),
      true,
    );
    assert.equal(helpers.isInsideNodeModules("/home/u/.cline/plugins/cline-fast"), false);
    assert.equal(helpers.isInsideNodeModules("/home/u/my_node_modules/cline-fast"), false);
    assert.equal(helpers.isInsideNodeModules("/home/u/node_modules/../cline-fast"), false);

    const home = path.join(tmpRoot, "case-collision-home");
    const binDir = path.join(tmpRoot, "case-collision-bin");
    const unrelatedDir = path.join(tmpRoot, "unrelated-tool");
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(path.join(unrelatedDir, "scripts"), { recursive: true });

    const foreignCli = path.join(binDir, shimFileName("cline-fast"));
    const originalContent = IS_WIN ? "@echo FOREIGN_CLI\r\n" : "#!/bin/sh\necho FOREIGN_CLI\n";
    await fs.writeFile(foreignCli, originalContent, "utf8");
    if (!IS_WIN) await fs.chmod(foreignCli, 0o755);

    const foreignMcp = path.join(binDir, shimFileName("cline-fast-mcp"));
    const unrelatedScript = path.join(unrelatedDir, "scripts", "install.mjs");
    await fs.writeFile(unrelatedScript, "// unrelated tool\n", "utf8");
    if (!IS_WIN) {
      await fs.symlink(unrelatedScript, foreignMcp);
    } else {
      await fs.writeFile(foreignMcp, "@echo FOREIGN_MCP\r\n", "utf8");
    }

    const env = makeIsolatedEnv(home, [binDir]);
    const res = runInstaller(["install", "--mode", "plugin", "--bin-shim-dir", binDir], env);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /Warning: skipped bin shim .*cline-fast/);
    assert.match(res.stderr, /Warning: skipped bin shim .*cline-fast-mcp/);
    assert.equal(await fs.readFile(foreignCli, "utf8"), originalContent);
    if (!IS_WIN) assert.equal(await fs.readlink(foreignMcp), unrelatedScript);

    if (!IS_WIN) {
      const npmPrefix = path.join(tmpRoot, "case-npm-global-prefix");
      const npmBin = path.join(npmPrefix, "bin");
      const npmPkgRoot = path.join(npmPrefix, "lib", "node_modules", "cline-fast");
      await fs.mkdir(npmBin, { recursive: true });
      await fs.mkdir(path.join(npmPkgRoot, "scripts"), { recursive: true });
      await fs.mkdir(path.join(npmPkgRoot, "dist"), { recursive: true });
      await fs.writeFile(
        path.join(npmPkgRoot, "package.json"),
        JSON.stringify({ name: "cline-fast", version: repoVersion }),
        "utf8",
      );
      const npmCliTarget = path.join(npmPkgRoot, "scripts", "install.mjs");
      const npmMcpTarget = path.join(npmPkgRoot, "dist", "mcp-server.mjs");
      await fs.writeFile(npmCliTarget, "#!/usr/bin/env node\n", "utf8");
      await fs.writeFile(npmMcpTarget, "#!/usr/bin/env node\n", "utf8");
      await fs.chmod(npmCliTarget, 0o755);
      await fs.chmod(npmMcpTarget, 0o755);

      const npmCliLink = path.join(npmBin, "cline-fast");
      const npmMcpLink = path.join(npmBin, "cline-fast-mcp");
      await fs.symlink("../lib/node_modules/cline-fast/scripts/install.mjs", npmCliLink);
      await fs.symlink("../lib/node_modules/cline-fast/dist/mcp-server.mjs", npmMcpLink);

      const inspectedCli = await helpers.inspectBinShim(npmBin, {
        name: "cline-fast",
        relTarget: path.join("scripts", "install.mjs"),
      });
      assert.equal(inspectedCli.status, "foreign");
      assert.equal(inspectedCli.owned, false);

      const npmInstallRes = runInstaller(
        ["install", "--mode", "plugin", "--bin-shim-dir", npmBin],
        makeIsolatedEnv(home, [npmBin]),
      );
      assert.equal(npmInstallRes.status, 0, npmInstallRes.stderr);
      assert.equal(
        await fs.readlink(npmCliLink),
        "../lib/node_modules/cline-fast/scripts/install.mjs",
      );

      const npmUninstRes = runInstaller(
        ["uninstall", "--bin-shim-dir", npmBin],
        makeIsolatedEnv(home, [npmBin]),
      );
      assert.equal(npmUninstRes.status, 0, npmUninstRes.stderr);
      assert.equal(
        await fs.readlink(npmCliLink),
        "../lib/node_modules/cline-fast/scripts/install.mjs",
      );
    }
  });

  it("never follows symlinks in writeFileAtomically fallback when rename fails", async () => {
    const dir = path.join(tmpRoot, "case-atomic-symlink");
    await fs.mkdir(dir, { recursive: true });
    const sentinelContent = "// ORIGINAL PLUGIN SCRIPT\n";
    const targetScript = path.join(dir, "install.mjs");
    await fs.writeFile(targetScript, sentinelContent, "utf8");

    if (!IS_WIN) {
      const linkOnce = path.join(dir, "shim-retry-ok");
      await fs.symlink(targetScript, linkOnce);
      let renameCalls = 0;
      const failOnceOps: typeof fs = {
        ...fs,
        rename: async (...args) => {
          renameCalls++;
          if (renameCalls === 1) {
            const err = new Error("EPERM") as NodeJS.ErrnoException;
            err.code = "EPERM";
            throw err;
          }
          return fs.rename(...args);
        },
      };
      await helpers.writeFileAtomically(linkOnce, "#!/usr/bin/env sh\necho NEW\n", 0o755, failOnceOps);
      assert.equal(await fs.readFile(targetScript, "utf8"), sentinelContent);
      assert.equal((await fs.lstat(linkOnce)).isSymbolicLink(), false);
    }
  });

  it("reports doctor status accurately, restores +x on update, and validates --bin-shim-dir flags", async () => {
    const home = path.join(tmpRoot, "case-doctor-home");
    const localBin = path.join(home, ".local", "bin");
    const projDir = path.join(tmpRoot, "case-doctor-project");
    const wrapperBin = path.join(tmpRoot, "case-doctor-wrapper-bin");
    const repoFixtureRoot = path.join(tmpRoot, "case-doctor-repo");
    await fs.mkdir(localBin, { recursive: true });
    await fs.mkdir(projDir, { recursive: true });
    await fs.mkdir(wrapperBin, { recursive: true });
    await fs.mkdir(repoFixtureRoot, { recursive: true });

    const bareRepoUrl = await createLocalTagRepo(repoFixtureRoot, repoVersion);
    const env = makeIsolatedEnv(home, [localBin], {
      CLINE_FAST_CACHE_DIR: path.join(tmpRoot, "case-doctor-cache"),
      CLINE_FAST_REPO: bareRepoUrl,
    });

    execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--mode", "plugin", "--bin-shim"],
      { env, encoding: "utf8" },
    );
    const pluginDir = path.join(home, ".cline", "plugins", "cline-fast");

    const okDoc = runInstaller(["status"], env);
    assert.equal(okDoc.status, 0, okDoc.stderr);
    assert.match(okDoc.stdout, /- Bin shims: OK \(cline-fast(?:\.cmd)?, cline-fast-mcp(?:\.cmd)? in /);

    if (!IS_WIN) {
      const quotePath = path.join(tmpRoot, "o'brien-plugin", "scripts", "install.mjs");
      const renderedPosix = helpers.renderPosixShimWrapper(quotePath);
      assert.deepEqual(helpers.parseShimWrapper(renderedPosix), {
        hasMarker: true,
        targetPath: quotePath,
      });

      // Stripping +x on script causes broken shim -> doctor fails -> update restores +x!
      const installedScript = path.join(pluginDir, "scripts", "install.mjs");
      await fs.chmod(installedScript, 0o644);
      const brokenByChmod = runInstaller(["doctor"], env);
      assert.notEqual(brokenByChmod.status, 0);
      assert.match(brokenByChmod.stdout, /- Bin shims: BROKEN \(cline-fast/);

      const updFixed = runInstaller(["update"], env);
      assert.equal(updFixed.status, 0, updFixed.stderr);
      const restoredDoc = runInstaller(["doctor"], env);
      assert.equal(restoredDoc.status, 0, restoredDoc.stderr);
      assert.match(restoredDoc.stdout, /- Bin shims: OK /);
    }

    // Break owned global shim (dangling) -> global doctor fails, but doctor --project skips unrelated global shims
    const brokenShim = path.join(localBin, shimFileName("cline-fast"));
    await fs.unlink(brokenShim);
    const deletedPlugin = path.join(tmpRoot, "deleted-old-plugin");
    if (IS_WIN) {
      await fs.writeFile(
        brokenShim,
        helpers.renderWindowsCmdShim(path.join(deletedPlugin, "scripts", "install.mjs")),
        "utf8",
      );
    } else {
      await fs.symlink(path.join(deletedPlugin, "scripts", "install.mjs"), brokenShim);
    }
    const brokenDoc = runInstaller(["doctor"], env);
    assert.notEqual(brokenDoc.status, 0);
    assert.match(brokenDoc.stdout, /- Bin shims: BROKEN/);

    execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--mode", "plugin", "--project", projDir],
      { env, encoding: "utf8" },
    );
    const projDoc = runInstaller(["doctor", "--project", projDir], env);
    assert.equal(projDoc.status, 0, projDoc.stderr);
    assert.doesNotMatch(projDoc.stdout, /- Bin shims: BROKEN/);

    for (const args of [
      ["install", "--bin-shim-dir"],
      ["install", "--bin-shim-dir", "--force"],
      ["install", "--bin-shim-dir="],
    ]) {
      const res = runInstaller(args, env);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Missing value after --bin-shim-dir|Missing directory path after --bin-shim-dir/);
    }
    for (const cmd of ["config", "mcp-config"]) {
      const res = runInstaller([cmd, "--bin-shim"], env);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /only supported with install, update, status, doctor, and uninstall/);
    }
  });

  it("renders and parses Windows .ps1 companion shims and checks ExecutionPolicy & override", () => {
    const asciiTarget = "C:\\Users\\Alice\\.cline\\plugins\\cline-fast\\scripts\\install.mjs";
    const cjkTarget = "C:\\Users\\测试\\.cline\\plugins\\cline-fast\\dist\\mcp-server.mjs";
    const nodeExe = "C:\\Program Files\\nodejs\\node.exe";

    const barePs1 = helpers.renderWindowsPs1Shim(asciiTarget);
    assert.match(barePs1, /# cline-fast-bin-shim/);
    assert.match(barePs1, /\$nodeBin = 'node'/);
    assert.deepEqual(helpers.parseShimWrapper(barePs1), {
      hasMarker: true,
      targetPath: asciiTarget,
    });

    const pinnedPs1 = helpers.renderWindowsPs1Shim(cjkTarget, nodeExe);
    assert.match(pinnedPs1, /\$nodeBin = 'C:\\Program Files\\nodejs\\node\.exe'/);
    assert.match(pinnedPs1, /Test-Path -LiteralPath \$nodeBin -PathType Leaf/);
    assert.match(pinnedPs1, /\$global:LASTEXITCODE = \$null/);
    assert.match(pinnedPs1, /if \(\$null -eq \$global:LASTEXITCODE\) \{ exit 1 \}/);
    assert.deepEqual(helpers.parseShimWrapper(pinnedPs1), {
      hasMarker: true,
      targetPath: cjkTarget,
    });

    assert.equal(helpers.isPowerShellExecutionPolicyPermissive("RemoteSigned"), true);
    assert.equal(helpers.isPowerShellExecutionPolicyPermissive("Unrestricted"), true);
    assert.equal(helpers.isPowerShellExecutionPolicyPermissive("Bypass"), true);
    assert.equal(helpers.isPowerShellExecutionPolicyPermissive("Restricted"), false);
    assert.equal(helpers.isPowerShellExecutionPolicyPermissive("AllSigned"), false);
    assert.equal(helpers.isPowerShellExecutionPolicyPermissive(""), false);

    assert.equal(helpers.shouldWriteWindowsPs1Shim({ CLINE_FAST_BIN_SHIM_PS1: "1" }, "win32"), true);
    assert.equal(helpers.shouldWriteWindowsPs1Shim({ CLINE_FAST_BIN_SHIM_PS1: "0" }, "win32"), false);
    assert.equal(helpers.shouldWriteWindowsPs1Shim({}, "linux"), false);
  });
});
