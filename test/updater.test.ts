import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import {
  buildGithubReleaseUrl,
  compareSemver,
  consumeSnapshotUpdateNotice,
  extractGithubSlug,
  getUpdaterPaths,
  pickLatestSemverTag,
  runPluginUpdate,
  shouldTriggerBackgroundCheck,
  skipUpdateVersion,
  UPDATER_RUNTIME_FILES,
} from "../src/utils/updater-core.js";

function git(cwd: string, args: string[]) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout;
}

async function seedPluginTree(dstDir: string, version: string) {
  await fs.mkdir(dstDir, { recursive: true });
  for (const rel of UPDATER_RUNTIME_FILES) {
    const src = path.join(process.cwd(), rel);
    const dst = path.join(dstDir, rel);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
  const pkgPath = path.join(dstDir, "package.json");
  const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8")) as { version: string };
  pkg.version = version;
  await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
}

describe("cline-fast updater", () => {
  let rootTmp: string;
  let originRepoDir: string;
  let workRepoDir: string;
  let originRepoUrl: string;

  before(async () => {
    rootTmp = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-updater-test-"));
    originRepoDir = path.join(rootTmp, "origin.git");
    workRepoDir = path.join(rootTmp, "work");
    await fs.mkdir(originRepoDir, { recursive: true });
    git(originRepoDir, ["init", "--bare"]);

    await seedPluginTree(workRepoDir, "0.2.0");
    git(workRepoDir, ["init", "-b", "main"]);
    git(workRepoDir, ["config", "user.name", "Tester"]);
    git(workRepoDir, ["config", "user.email", "tester@example.com"]);
    git(workRepoDir, ["add", "."]);
    git(workRepoDir, ["commit", "-m", "v0.2.0"]);
    git(workRepoDir, ["tag", "v0.2.0"]);
    originRepoUrl = pathToFileURL(originRepoDir).href;
    git(workRepoDir, ["remote", "add", "origin", originRepoUrl]);
    git(workRepoDir, ["push", "origin", "main", "--tags"]);

    // Publish v0.3.0
    await seedPluginTree(workRepoDir, "0.3.0");
    git(workRepoDir, ["add", "."]);
    git(workRepoDir, ["commit", "-m", "v0.3.0"]);
    git(workRepoDir, ["tag", "v0.3.0"]);
    git(workRepoDir, ["push", "origin", "main", "--tags"]);
  });

  after(async () => {
    await fs.rm(rootTmp, { recursive: true, force: true });
  });

  it("handles semver, GitHub URLs, throttling, auto-update, and broken staged rejection", async () => {
    assert.equal(compareSemver("0.3.0", "0.2.0"), 1);
    assert.equal(extractGithubSlug("https://github.com/bianchettim/cline-fast.git"), "bianchettim/cline-fast");
    assert.equal(
      buildGithubReleaseUrl("https://github.com/bianchettim/cline-fast.git", "v0.3.0"),
      "https://github.com/bianchettim/cline-fast/releases/tag/v0.3.0",
    );
    assert.equal(
      pickLatestSemverTag("aaa\trefs/tags/v0.1.0\nbbb\trefs/tags/v0.3.0\n")?.version,
      "0.3.0",
    );
    assert.equal(shouldTriggerBackgroundCheck({}, Date.now(), 60_000), true);

    const fakeHome = path.join(rootTmp, "home");
    const pluginDir = path.join(fakeHome, ".cline", "plugins", "cline-fast");
    const cacheDir = path.join(fakeHome, ".cline", "cache", "cline-fast");
    await seedPluginTree(pluginDir, "0.2.0");

    const envBase: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CLINE_FAST_CACHE_DIR: cacheDir,
      CLINE_FAST_REPO: originRepoUrl,
    };

    const offRes = await runPluginUpdate({
      pluginDir,
      background: true,
      env: { ...envBase, CLINE_FAST_AUTO_UPDATE: "off" },
    });
    assert.equal(offRes.status, "skipped-disabled");

    const notifyRes = await runPluginUpdate({
      pluginDir,
      background: true,
      env: { ...envBase, CLINE_FAST_AUTO_UPDATE: "notify" },
    });
    assert.equal(notifyRes.status, "available");
    assert.equal(notifyRes.latestVersion, "0.3.0");

    const notice = await consumeSnapshotUpdateNotice(pluginDir, "0.2.0", envBase);
    assert.ok(notice && notice.includes("v0.2.0 -> v0.3.0"));

    // Skip v0.3.0
    await skipUpdateVersion("0.3.0", envBase);
    const afterSkip = await consumeSnapshotUpdateNotice(pluginDir, "0.2.0", envBase);
    assert.equal(afterSkip, null);

    // Apply auto update
    const updatedRes = await runPluginUpdate({
      pluginDir,
      env: { ...envBase, CLINE_FAST_AUTO_UPDATE: "auto" },
    });
    assert.equal(updatedRes.status, "updated");
    assert.equal(updatedRes.latestVersion, "0.3.0");

    // Broken v0.4.0 staged bundle must be rejected without touching v0.3.0
    await seedPluginTree(workRepoDir, "0.4.0");
    await fs.writeFile(
      path.join(workRepoDir, "dist", "cline-plugin.js"),
      "export default { invalid syntax !!;",
      "utf8",
    );
    git(workRepoDir, ["add", "."]);
    git(workRepoDir, ["commit", "-m", "broken v0.4.0"]);
    git(workRepoDir, ["tag", "v0.4.0"]);
    git(workRepoDir, ["push", "origin", "main", "--tags"]);

    const failRes = await runPluginUpdate({
      pluginDir,
      env: { ...envBase, CLINE_FAST_AUTO_UPDATE: "auto" },
    });
    assert.equal(failRes.status, "error");
    const stillPkg = JSON.parse(await fs.readFile(path.join(pluginDir, "package.json"), "utf8"));
    assert.equal(stillPkg.version, "0.3.0");
  });

  it("isolates updater state and lock files per install path when pluginDir differs", async () => {
    const isoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-upd-iso-"));
    try {
      const fakeHome = path.join(isoRoot, "isolated-home");
      const env = { HOME: fakeHome, USERPROFILE: fakeHome };
      const pathsA = getUpdaterPaths(env, path.join(isoRoot, "install-a"));
      const pathsB = getUpdaterPaths(env, path.join(isoRoot, "install-b"));
      assert.notEqual(pathsA.stateFile, pathsB.stateFile);
      assert.notEqual(pathsA.lockFile, pathsB.lockFile);
      assert.match(pathsA.stateFile, /installs[/\\][a-f0-9]{16}[/\\]update-state\.json$/);
      assert.match(pathsB.stateFile, /installs[/\\][a-f0-9]{16}[/\\]update-state\.json$/);
    } finally {
      await fs.rm(isoRoot, { recursive: true, force: true });
    }
  });
});
