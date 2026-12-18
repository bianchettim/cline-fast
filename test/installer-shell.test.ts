import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const ROOT_DIR = process.cwd();
const INSTALL_SH = path.resolve(ROOT_DIR, "install.sh");
const INSTALL_PS1 = path.resolve(ROOT_DIR, "install.ps1");
const TEST_RUNNER_SCRIPT = path.resolve(ROOT_DIR, "scripts", "test.mjs");
const BUILD_SCRIPT = path.resolve(ROOT_DIR, "scripts", "build.mjs");
const posixOnly = { skip: process.platform === "win32" };

interface InstallerFixture {
  tmp: string;
  project: string;
  repo: string;
  env: NodeJS.ProcessEnv;
}

async function withFixture(run: (fixture: InstallerFixture) => Promise<void>): Promise<void> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-shell-safety-"));
  try {
    const project = path.join(tmp, "workspace");
    const binDir = path.join(tmp, "bin");
    const repo = path.join(tmp, "local-plugin");
    const home = path.join(tmp, "home");
    await fs.mkdir(path.join(project, "scripts"), { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(path.join(repo, "scripts"), { recursive: true });
    await fs.mkdir(home, { recursive: true });

    const fakeGit = path.join(binDir, "git");
    await fs.writeFile(fakeGit, "#!/bin/sh\necho REMOTE_CLONE_ATTEMPT >&2\nexit 19\n");
    await fs.chmod(fakeGit, 0o755);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
    };
    delete env.CLINE_FAST_REPO;
    await run({ tmp, project, repo, env });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

test("piped install never executes a workspace-local decoy installer", posixOnly, async () => {
  await withFixture(async ({ project, env }) => {
    await fs.writeFile(path.join(project, "package.json"), JSON.stringify({ name: "cline-fast" }));
    await fs.writeFile(path.join(project, "scripts", "install.mjs"), 'console.log("DECOY_EXECUTED");\n');
    const source = await fs.readFile(INSTALL_SH, "utf8");
    const res = spawnSync("sh", ["-s"], {
      cwd: project,
      env,
      input: source,
      encoding: "utf8",
    });
    assert.equal(res.status, 19, res.stderr);
    assert.match(res.stderr, /REMOTE_CLONE_ATTEMPT/);
    assert.doesNotMatch(res.stdout, /DECOY_EXECUTED/);
  });
});

test("explicit local shell install resolves its own directory from another cwd", posixOnly, async () => {
  await withFixture(async ({ project, repo, env }) => {
    await fs.copyFile(INSTALL_SH, path.join(repo, "install.sh"));
    await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "cline-fast" }));
    await fs.writeFile(
      path.join(repo, "scripts", "install.mjs"),
      'console.log("LOCAL_INSTALLER", process.argv.slice(2).join(" "));\n',
    );
    const absolutePath = path.join(repo, "install.sh");
    const res = spawnSync("sh", [absolutePath, "doctor"], { cwd: project, env, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /LOCAL_INSTALLER doctor/);
    assert.doesNotMatch(res.stderr, /REMOTE_CLONE_ATTEMPT/);
  });
});

test("explicit local shell install rejects another plugin's manifest", posixOnly, async () => {
  await withFixture(async ({ project, repo, env }) => {
    await fs.copyFile(INSTALL_SH, path.join(repo, "install.sh"));
    await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "different-plugin" }));
    await fs.writeFile(path.join(repo, "scripts", "install.mjs"), 'console.log("WRONG_PLUGIN_EXECUTED");\n');
    const res = spawnSync("sh", [path.join(repo, "install.sh")], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(res.status, 19, res.stderr);
    assert.match(res.stderr, /REMOTE_CLONE_ATTEMPT/);
    assert.doesNotMatch(res.stdout, /WRONG_PLUGIN_EXECUTED/);
  });
});

test("explicit and installed shell invocations detect subcommands across value flags cleanly", posixOnly, async () => {
  await withFixture(async ({ project, repo, env }) => {
    await fs.copyFile(INSTALL_SH, path.join(repo, "install.sh"));
    await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "cline-fast" }));
    await fs.writeFile(
      path.join(repo, "scripts", "install.mjs"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );

    const localShell = path.join(repo, "install.sh");
    const mcpCfgRes = spawnSync("sh", [localShell, "mcp-config", "--rules"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(mcpCfgRes.status, 0, mcpCfgRes.stderr);
    assert.deepEqual(JSON.parse(mcpCfgRes.stdout), ["mcp-config", "--rules"]);

    const mcpRes = spawnSync("sh", [localShell, "mcp", "--schema-compat=minimal"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(mcpRes.status, 0, mcpRes.stderr);
    assert.deepEqual(JSON.parse(mcpRes.stdout), ["mcp", "--schema-compat=minimal"]);

    const flagRes = spawnSync("sh", [localShell, "--project", project], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(flagRes.status, 0, flagRes.stderr);
    assert.deepEqual(JSON.parse(flagRes.stdout), ["install", "--project", project]);

    const installedScripts = path.join(env.HOME!, ".cline", "plugins", "cline-fast", "scripts");
    await fs.mkdir(installedScripts, { recursive: true });
    await fs.writeFile(
      path.join(installedScripts, "install.mjs"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );
    const source = await fs.readFile(INSTALL_SH, "utf8");
    const pipedInstalledRes = spawnSync("sh", ["-s", "--", "mcp-config", "--json"], {
      cwd: project,
      env,
      input: source,
      encoding: "utf8",
    });
    assert.equal(pipedInstalledRes.status, 0, pipedInstalledRes.stderr);
    assert.deepEqual(JSON.parse(pipedInstalledRes.stdout), ["mcp-config", "--json"]);
    assert.doesNotMatch(pipedInstalledRes.stderr, /REMOTE_CLONE_ATTEMPT/);

    const leadingFlagRes = spawnSync("sh", [localShell, "--json", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(leadingFlagRes.status, 0, leadingFlagRes.stderr);
    assert.deepEqual(JSON.parse(leadingFlagRes.stdout), ["--json", "doctor"]);

    const valueFlagRes = spawnSync("sh", [localShell, "--project", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(valueFlagRes.status, 0, valueFlagRes.stderr);
    assert.deepEqual(JSON.parse(valueFlagRes.stdout), ["install", "--project", "doctor"]);

    const profileBeforeSubcmd = spawnSync("sh", [localShell, "--profile", "readonly", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(profileBeforeSubcmd.status, 0, profileBeforeSubcmd.stderr);
    assert.deepEqual(JSON.parse(profileBeforeSubcmd.stdout), ["--profile", "readonly", "doctor"]);

    const profileEqualsBeforeSubcmd = spawnSync("sh", [localShell, "--profile=readonly", "config"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(profileEqualsBeforeSubcmd.status, 0, profileEqualsBeforeSubcmd.stderr);
    assert.deepEqual(JSON.parse(profileEqualsBeforeSubcmd.stdout), ["--profile=readonly", "config"]);

    const profileValueMatchesSubcmd = spawnSync("sh", [localShell, "--profile", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(profileValueMatchesSubcmd.status, 0, profileValueMatchesSubcmd.stderr);
    assert.deepEqual(JSON.parse(profileValueMatchesSubcmd.stdout), ["install", "--profile", "doctor"]);

    const spillBeforeSubcmd = spawnSync("sh", [localShell, "--spill", "off", "config"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(spillBeforeSubcmd.status, 0, spillBeforeSubcmd.stderr);
    assert.deepEqual(JSON.parse(spillBeforeSubcmd.stdout), ["--spill", "off", "config"]);

    const nodePathBeforeSubcmd = spawnSync("sh", [localShell, "--node-path", "auto", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(nodePathBeforeSubcmd.status, 0, nodePathBeforeSubcmd.stderr);
    assert.deepEqual(JSON.parse(nodePathBeforeSubcmd.stdout), ["--node-path", "auto", "doctor"]);

    const nodePathValueMatchesSubcmd = spawnSync("sh", [localShell, "--node-path", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(nodePathValueMatchesSubcmd.status, 0, nodePathValueMatchesSubcmd.stderr);
    assert.deepEqual(JSON.parse(nodePathValueMatchesSubcmd.stdout), ["install", "--node-path", "doctor"]);

    // When PATH is empty, install.sh resolves Node via fallback locations
    const noPathEnv: NodeJS.ProcessEnv = { ...env, PATH: "" };
    const nodeDir = path.dirname(process.execPath);
    const localBin = path.join(env.HOME!, ".local", "bin");
    await fs.mkdir(localBin, { recursive: true });
    await fs.symlink(process.execPath, path.join(localBin, "node"));
    assert.ok(nodeDir);
    const fallbackNodeRes = spawnSync("/bin/sh", [localShell, "doctor"], {
      cwd: project,
      env: noPathEnv,
      encoding: "utf8",
    });
    assert.equal(fallbackNodeRes.status, 0, fallbackNodeRes.stderr);
    assert.deepEqual(JSON.parse(fallbackNodeRes.stdout), ["doctor"]);
  });
});

test("piped install rejects dash-prefixed CLINE_FAST_REPO before invoking git and passes -- to git clone", posixOnly, async () => {
  await withFixture(async ({ project, env }) => {
    const source = await fs.readFile(INSTALL_SH, "utf8");
    assert.match(source, /git clone --depth 1 -- "\$\{REPO_URL\}" "\$\{TMP_CLONE\}"/);

    for (const badRepo of ["--upload-pack=evil", "--version", "-bad"]) {
      const res = spawnSync("sh", ["-s"], {
        cwd: project,
        env: { ...env, CLINE_FAST_REPO: badRepo },
        input: source,
        encoding: "utf8",
      });
      assert.equal(res.status, 1, `Expected exit 1 for CLINE_FAST_REPO=${badRepo}`);
      assert.match(res.stderr, /Invalid CLINE_FAST_REPO URL/);
      assert.doesNotMatch(res.stderr, /REMOTE_CLONE_ATTEMPT/);
    }
  });
});

test("shell installer handles unset or empty HOME safely under set -eu", posixOnly, async () => {
  await withFixture(async ({ tmp, project, repo, env }) => {
    await fs.copyFile(INSTALL_SH, path.join(repo, "install.sh"));
    await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "cline-fast" }));
    await fs.writeFile(
      path.join(repo, "scripts", "install.mjs"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );

    const noHomeEnv: NodeJS.ProcessEnv = { ...env };
    delete noHomeEnv.HOME;

    const helpRes = spawnSync("sh", [path.join(repo, "install.sh"), "--help"], {
      cwd: project,
      env: noHomeEnv,
      encoding: "utf8",
    });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.deepEqual(JSON.parse(helpRes.stdout), ["--help"]);
    assert.doesNotMatch(helpRes.stderr, /unbound|not set/i);

    const customTarget = path.join(tmp, "custom-target");
    const emptyHomeRes = spawnSync("sh", [path.join(repo, "install.sh"), "--project", customTarget], {
      cwd: project,
      env: { ...env, HOME: "" },
      encoding: "utf8",
    });
    assert.equal(emptyHomeRes.status, 0, emptyHomeRes.stderr);
    assert.deepEqual(JSON.parse(emptyHomeRes.stdout), ["install", "--project", customTarget]);
    assert.doesNotMatch(emptyHomeRes.stderr, /unbound|not set/i);

    const source = await fs.readFile(INSTALL_SH, "utf8");
    const pipedNoHomeRes = spawnSync("sh", ["-s", "--", "--help"], {
      cwd: project,
      env: noHomeEnv,
      input: source,
      encoding: "utf8",
    });
    assert.equal(pipedNoHomeRes.status, 19, pipedNoHomeRes.stderr);
    assert.match(pipedNoHomeRes.stderr, /REMOTE_CLONE_ATTEMPT/);
    assert.doesNotMatch(pipedNoHomeRes.stderr, /unbound|not set/i);
  });
});

test("scripts/test.mjs strips cline/agy/git host env vars case-insensitively and cleans .tmp in finally", async () => {
  const src = await fs.readFile(TEST_RUNNER_SCRIPT, "utf8");
  const match = /const DROPPED_ENV = (new RegExp\([\s\S]*?\n\));/.exec(src);
  assert.ok(match?.[1], "Expected DROPPED_ENV RegExp in scripts/test.mjs");
  const droppedEnv = new Function(`return (${match[1]});`)() as RegExp;

  for (const droppedKey of [
    "CLINE_FAST_AUTO_UPDATE",
    "CLINE_FAST_NODE_PATH",
    "AGY_FAST_AUTO_UPDATE",
    "CLINE_DATA_DIR",
    "CLINE_MCP_SETTINGS_PATH",
    "CLINE_PLUGIN_ROOT",
    "PLUGIN_ROOT",
    "HOME",
    "UserProfile",
    "GIT_CONFIG_GLOBAL",
    "GIT_DIR",
  ]) {
    assert.equal(droppedEnv.test(droppedKey), true, `Expected DROPPED_ENV to strip ${droppedKey}`);
  }

  for (const keptKey of ["PATH", "Path", "TMPDIR", "TEMP", "NODE_ENV", "CI", "USER", "LANG"]) {
    assert.equal(droppedEnv.test(keptKey), false, `Expected DROPPED_ENV to keep ${keptKey}`);
  }

  const finallyIdx = src.indexOf("} finally {");
  assert.ok(finallyIdx !== -1, "Expected finally block in scripts/test.mjs");
  const finallyBlock = src.slice(finallyIdx);
  assert.match(finallyBlock, /fs\.rm\(testHome,\s*\{\s*recursive:\s*true,\s*force:\s*true\s*\}/);
});

test("scripts/build.mjs builds all expected bundles and install.ps1 keeps value-flag parity with install.sh", async () => {
  const buildSrc = await fs.readFile(BUILD_SCRIPT, "utf8");
  for (const bundleName of ["cline-plugin.js", "mcp-server.mjs", "benchmark.mjs", "updater.mjs"]) {
    assert.ok(buildSrc.includes(bundleName), `Expected build.mjs to build ${bundleName}`);
  }

  const shSrc = await fs.readFile(INSTALL_SH, "utf8");
  const ps1Src = await fs.readFile(INSTALL_PS1, "utf8");

  const shCaseMatch = /case "\$\{arg\}" in[\s\S]*?^\s*(--mode[^\n)]+)\)/m.exec(shSrc);
  assert.ok(shCaseMatch?.[1], "Expected value-flag case pattern in install.sh");
  const shValueFlags = shCaseMatch[1].split("|").map((s) => s.trim()).filter(Boolean);
  const psFlagsMatch = /\$valueFlags\s*=\s*@\(([^)]+)\)/.exec(ps1Src);
  assert.ok(psFlagsMatch?.[1], "Expected $valueFlags array in install.ps1");
  const psValueFlags = [...psFlagsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(psValueFlags, shValueFlags, "install.ps1 $valueFlags must match install.sh");

  const psCandidates = process.platform === "win32" ? ["pwsh", "powershell.exe"] : ["pwsh"];
  const availableBins: string[] = [];
  for (const bin of psCandidates) {
    const probe = spawnSync(bin, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
      encoding: "utf8",
    });
    if (!(probe.error as NodeJS.ErrnoException | undefined)?.code && probe.status === 0) {
      availableBins.push(bin);
    }
  }
  if (process.platform === "win32") {
    assert.ok(availableBins.includes("powershell.exe"), "Expected powershell.exe on Windows");
  }
  if (availableBins.length === 0) return;

  await withFixture(async ({ tmp, project, repo, env }) => {
    await fs.copyFile(INSTALL_PS1, path.join(repo, "install.ps1"));
    await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "cline-fast" }), "utf8");
    await fs.writeFile(
      path.join(repo, "scripts", "install.mjs"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
      "utf8",
    );

    const installedScripts = path.join(env.HOME!, ".cline", "plugins", "cline-fast", "scripts");
    await fs.mkdir(installedScripts, { recursive: true });
    await fs.writeFile(
      path.join(installedScripts, "install.mjs"),
      'console.log("INSTALLED_SHORTCUT", JSON.stringify(process.argv.slice(2)));\n',
      "utf8",
    );

    const buildPsEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
      const e: NodeJS.ProcessEnv = { ...env, USERPROFILE: env.HOME };
      let origPath = "";
      for (const k of Object.keys(e)) {
        if (k.toLowerCase() === "path") {
          origPath = origPath || e[k] || "";
          delete e[k];
        }
      }
      const binDir = path.join(tmp, "bin");
      const nodeDir = path.dirname(process.execPath);
      e.PATH = `${binDir}${path.delimiter}${nodeDir}${origPath ? `${path.delimiter}${origPath}` : ""}`;
      for (const [k, v] of Object.entries(extra)) {
        if (v === undefined) delete e[k];
        else e[k] = v;
      }
      return e;
    };

    if (process.platform === "win32") {
      await fs.writeFile(
        path.join(tmp, "bin", "git.cmd"),
        "@echo off\r\necho REMOTE_CLONE_ATTEMPT 1>&2\r\nexit /b 19\r\n",
        "utf8",
      );
    }

    const localPs1 = path.join(repo, "install.ps1");
    for (const bin of availableBins) {
      const baseFlags =
        process.platform === "win32"
          ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]
          : ["-NoProfile", "-NonInteractive"];

      const cases: Array<{ args: string[]; expected: string[] }> = [
        { args: ["--json", "doctor"], expected: ["--json", "doctor"] },
        { args: ["--profile", "readonly", "doctor"], expected: ["--profile", "readonly", "doctor"] },
        { args: ["--spill", "off", "config"], expected: ["--spill", "off", "config"] },
        { args: ["--project", "doctor"], expected: ["install", "--project", "doctor"] },
        { args: ["--profile", "doctor"], expected: ["install", "--profile", "doctor"] },
        { args: ["--node-path", "auto", "doctor"], expected: ["--node-path", "auto", "doctor"] },
      ];

      for (const tc of cases) {
        const res = spawnSync(bin, [...baseFlags, "-File", localPs1, ...tc.args], {
          cwd: project,
          env: buildPsEnv(),
          encoding: "utf8",
        });
        assert.equal(res.status, 0, `${bin} ${tc.args.join(" ")} failed: ${res.stderr}`);
        assert.deepEqual(JSON.parse(res.stdout), tc.expected);
      }

      const shortcutRes = spawnSync(
        bin,
        [
          ...baseFlags,
          "-Command",
          "$src = Get-Content -LiteralPath $env:CLINE_TEST_PS1_PATH -Raw; & ([scriptblock]::Create($src)) --json doctor",
        ],
        {
          cwd: project,
          env: buildPsEnv({ CLINE_TEST_PS1_PATH: INSTALL_PS1 }),
          encoding: "utf8",
        },
      );
      assert.equal(shortcutRes.status, 0, `${bin} shortcut failed: ${shortcutRes.stderr}`);
      assert.match(shortcutRes.stdout, /INSTALLED_SHORTCUT \["--json","doctor"\]/);
      assert.doesNotMatch(`${shortcutRes.stdout}\n${shortcutRes.stderr}`, /REMOTE_CLONE_ATTEMPT/);
    }
  });
});
