import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import {
  buildGithubCompareUrl,
  buildGithubReleaseUrl,
  compareSemver,
  consumeSnapshotUpdateNotice,
  detectTagHijack,
  extractGithubSlug,
  fetchReleaseChecksumsAsset,
  getUpdaterPaths,
  isValidRepoUrlFormat,
  parseAutoUpdateMode,
  parseSha256Sums,
  parseUpdateChannel,
  pickLatestSemverTag,
  readInstalledVersion,
  readUpdaterConfig,
  readUpdateState,
  resolveUpdaterSettings,
  runPluginUpdate,
  shouldTriggerBackgroundCheck,
  skipUpdateVersion,
  syncRuntimeFilesAtomically,
  UPDATER_RUNTIME_FILES,
  verifyStagedChecksums,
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

  it("defaults autoUpdate to notify, defends against tag hijacking, peels annotated tags, and verifies SHA256SUMS.txt", async () => {
    const peeled = pickLatestSemverTag(
      [
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/tags/v0.2.0",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/tags/v0.2.0^{}",
      ].join("\n"),
    );
    assert.deepEqual(peeled, {
      tag: "v0.2.0",
      version: "0.2.0",
      commitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      tagObjectSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });

    assert.equal(
      buildGithubCompareUrl("https://github.com/bianchettim/cline-fast.git", "0.2.0", "v0.3.0"),
      "https://github.com/bianchettim/cline-fast/compare/v0.2.0...v0.3.0",
    );
    assert.equal(
      buildGithubCompareUrl("https://github.com/bianchettim/cline-fast.git", "0.3.0", "v0.3.0"),
      undefined,
    );

    const shaA = "1111111111111111111111111111111111111111";
    const shaB = "2222222222222222222222222222222222222222";
    const tagObjA = "3333333333333333333333333333333333333333";
    const tagObjB = "4444444444444444444444444444444444444444";
    assert.equal(detectTagHijack({ knownTagCommits: { "v0.5.0": shaA } }, "v0.5.0", shaA), null);
    assert.match(
      detectTagHijack({ knownTagCommits: { "v0.5.0": shaA } }, "v0.5.0", shaB, tagObjA) ?? "",
      /possible tag hijack or force re-tag/i,
    );
    assert.equal(
      detectTagHijack(
        { latestRef: "v0.5.0", lastAppliedVersion: "0.5.0", lastAppliedCommit: tagObjA },
        "v0.5.0",
        shaA,
        tagObjA,
      ),
      null,
    );
    assert.match(
      detectTagHijack(
        { latestRef: "v0.5.0", lastAppliedVersion: "0.5.0", lastAppliedCommit: tagObjA },
        "v0.5.0",
        shaB,
        tagObjB,
      ) ?? "",
      /possible tag hijack or force re-tag/i,
    );

    const hijackBare = path.join(rootTmp, "hijack-origin.git");
    const hijackWork = path.join(rootTmp, "hijack-work");
    await fs.mkdir(hijackBare, { recursive: true });
    await fs.mkdir(hijackWork, { recursive: true });
    git(hijackBare, ["init", "--bare"]);
    const hijackRepoUrl = pathToFileURL(hijackBare).href;

    git(hijackWork, ["init", "-b", "main"]);
    git(hijackWork, ["config", "user.email", "test@example.com"]);
    git(hijackWork, ["config", "user.name", "Test"]);
    git(hijackWork, ["remote", "add", "origin", hijackRepoUrl]);

    await seedPluginTree(hijackWork, "0.5.0");
    git(hijackWork, ["add", "."]);
    git(hijackWork, ["commit", "-m", "release v0.5.0"]);
    git(hijackWork, ["tag", "-a", "v0.5.0", "-m", "v0.5.0"]);
    git(hijackWork, ["push", "origin", "main", "--tags"]);
    const legitCommit = git(hijackWork, ["rev-parse", "HEAD"]).trim();

    const hijackHome = path.join(rootTmp, "hijack-home");
    const targetPlugin = path.join(hijackHome, ".cline", "plugins", "cline-fast");
    const targetCache = path.join(hijackHome, ".cline", "cache", "cline-fast");
    await seedPluginTree(targetPlugin, "0.2.0");
    const hijackEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: hijackHome,
      USERPROFILE: hijackHome,
      CLINE_FAST_CACHE_DIR: targetCache,
      CLINE_FAST_REPO: hijackRepoUrl,
    };

    const defaultSettings = await resolveUpdaterSettings(hijackEnv);
    assert.equal(defaultSettings.mode, "notify");
    const bgDefaultRes = await runPluginUpdate({
      pluginDir: targetPlugin,
      background: true,
      env: hijackEnv,
    });
    assert.equal(bgDefaultRes.status, "available");
    assert.equal(bgDefaultRes.commitSha, legitCommit);
    assert.equal(await readInstalledVersion(targetPlugin), "0.2.0");
    assert.equal((await readUpdateState(hijackEnv, targetPlugin)).knownTagCommits?.["v0.5.0"], legitCommit);

    const sumLines = [
      "# cline-fast release checksums",
      "# tag: v0.5.0",
      `# commit: ${legitCommit}`,
    ];
    for (const rel of UPDATER_RUNTIME_FILES) {
      const digest = crypto
        .createHash("sha256")
        .update(await fs.readFile(path.join(hijackWork, rel)))
        .digest("hex");
      sumLines.push(`${digest}  ${rel}`);
    }
    const validSums = `${sumLines.join("\n")}\n`;

    assert.throws(() => parseSha256Sums(`${"a".repeat(64)}  ../escape.js\n`), /Unsafe relative path/);
    const okSums = await verifyStagedChecksums(hijackWork, validSums, {
      tag: "v0.5.0",
      commitSha: legitCommit,
    });
    assert.equal(okSums.ok, true);
    assert.equal(okSums.verifiedCount, UPDATER_RUNTIME_FILES.length);

    const tamperedSums = validSums.replace(
      /^[0-9a-f]{64}  dist\/mcp-server\.mjs$/m,
      `${"0".repeat(64)}  dist\/mcp-server\.mjs`,
    );
    const liveTamper = await runPluginUpdate({
      pluginDir: targetPlugin,
      env: hijackEnv,
      checksumsText: tamperedSums,
    });
    assert.equal(liveTamper.status, "error");
    assert.match(liveTamper.message, /checksum mismatch/i);

    const requireMissing = await runPluginUpdate({
      pluginDir: targetPlugin,
      env: { ...hijackEnv, CLINE_FAST_REQUIRE_CHECKSUMS: "1" },
    });
    assert.equal(requireMissing.status, "error");
    assert.match(requireMissing.message, /CLINE_FAST_REQUIRE_CHECKSUMS=1/);

    const crlfHome = path.join(rootTmp, "hijack-valid-home");
    const validTargetPlugin = path.join(crlfHome, ".cline", "plugins", "cline-fast");
    const crlfGitConfig = path.join(crlfHome, ".gitconfig");
    await seedPluginTree(validTargetPlugin, "0.2.0");
    await fs.writeFile(crlfGitConfig, "[safe]\n\tdirectory = *\n[core]\n\tautocrlf = true\n", "utf8");
    const crlfEnv: NodeJS.ProcessEnv = {
      ...hijackEnv,
      HOME: crlfHome,
      USERPROFILE: crlfHome,
      GIT_CONFIG_GLOBAL: crlfGitConfig,
      CLINE_FAST_CACHE_DIR: path.join(crlfHome, ".cline", "cache", "cline-fast"),
    };
    const validUpd = await runPluginUpdate({
      pluginDir: validTargetPlugin,
      env: crlfEnv,
      checksumsText: validSums,
    });
    assert.equal(validUpd.status, "updated");
    assert.equal(validUpd.checksumVerified, true);
    assert.match(validUpd.message, /SHA-256 verified/);
    assert.equal(await readInstalledVersion(validTargetPlugin), "0.5.0");

    await fs.writeFile(path.join(hijackWork, "rules", "cline-fast.md"), "# hijacked rules\n", "utf8");
    git(hijackWork, ["add", "."]);
    git(hijackWork, ["commit", "-m", "hijacked commit"]);
    git(hijackWork, ["tag", "-fa", "v0.5.0", "-m", "hijacked v0.5.0"]);
    git(hijackWork, ["push", "-f", "origin", "refs/tags/v0.5.0"]);

    const hijackedCheck = await runPluginUpdate({
      pluginDir: targetPlugin,
      force: true,
      env: hijackEnv,
    });
    assert.equal(hijackedCheck.status, "error");
    assert.match(hijackedCheck.message, /possible tag hijack or force re-tag/i);
    assert.equal(await readInstalledVersion(targetPlugin), "0.2.0");

    // #178: CLINE_FAST_REQUIRE_CHECKSUMS=1 enforces checksums on untagged/main channel refs
    const mainTarget = path.join(rootTmp, "main-req-checksum-target");
    await seedPluginTree(mainTarget, "0.2.0");
    const mainHome = path.join(rootTmp, "main-req-checksum-home");
    const mainEnv: NodeJS.ProcessEnv = {
      ...hijackEnv,
      HOME: mainHome,
      USERPROFILE: mainHome,
      CLINE_FAST_CACHE_DIR: path.join(mainHome, ".cline", "cache", "cline-fast"),
      CLINE_FAST_REQUIRE_CHECKSUMS: "1",
    };
    const mainBlocked = await runPluginUpdate({
      pluginDir: mainTarget,
      channel: "main",
      env: mainEnv,
    });
    assert.equal(mainBlocked.status, "error");
    assert.match(mainBlocked.message, /SHA256SUMS\.txt verification required/);
    assert.equal(await readInstalledVersion(mainTarget), "0.2.0");

    // #196: fetchReleaseChecksumsAsset fatal vs non-fatal + strict config guards + updater CLI flags
    const mockFound = await fetchReleaseChecksumsAsset({
      repoUrl: "https://github.com/bianchettim/cline-fast.git",
      tag: "v0.4.0",
      timeoutMs: 2000,
      fetchFn: (async (url: string) => {
        if (url.includes("/releases/tags/")) {
          return new Response(
            JSON.stringify({
              assets: [{ name: "SHA256SUMS.txt", browser_download_url: "https://github.com/bianchettim/cline-fast/releases/download/v0.4.0/SHA256SUMS.txt", size: 128 }],
            }),
            { status: 200 },
          );
        }
        return new Response("abc  package.json\n", { status: 200 });
      }) as unknown as typeof fetch,
    });
    assert.equal(mockFound.status, "found");

    const mockUntrustedHost = await fetchReleaseChecksumsAsset({
      repoUrl: "https://github.com/bianchettim/cline-fast.git",
      tag: "v0.4.0",
      timeoutMs: 2000,
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            assets: [{ name: "SHA256SUMS.txt", browser_download_url: "https://example.test/SHA256SUMS.txt", size: 128 }],
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    assert.deepEqual(
      mockUntrustedHost.status === "error" ? { status: mockUntrustedHost.status, fatal: mockUntrustedHost.fatal } : null,
      { status: "error", fatal: true },
    );

    const mock404 = await fetchReleaseChecksumsAsset({
      repoUrl: "https://github.com/bianchettim/cline-fast.git",
      tag: "v0.4.0",
      timeoutMs: 2000,
      fetchFn: (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch,
    });
    assert.equal(mock404.status, "missing");

    const mockApi500 = await fetchReleaseChecksumsAsset({
      repoUrl: "https://github.com/bianchettim/cline-fast.git",
      tag: "v0.4.0",
      timeoutMs: 2000,
      fetchFn: (async () => new Response("API error", { status: 500 })) as unknown as typeof fetch,
    });
    assert.deepEqual(
      mockApi500.status === "error" ? { status: mockApi500.status, fatal: mockApi500.fatal } : null,
      { status: "error", fatal: false },
    );

    const mockDownload500 = await fetchReleaseChecksumsAsset({
      repoUrl: "https://github.com/bianchettim/cline-fast.git",
      tag: "v0.4.0",
      timeoutMs: 2000,
      fetchFn: (async (url: string) => {
        if (url.includes("/releases/tags/")) {
          return new Response(
            JSON.stringify({
              assets: [{ name: "SHA256SUMS.txt", browser_download_url: "https://github.com/bianchettim/cline-fast/releases/download/v0.4.0/SHA256SUMS.txt", size: 128 }],
            }),
            { status: 200 },
          );
        }
        return new Response("CDN error", { status: 500 });
      }) as unknown as typeof fetch,
    });
    assert.deepEqual(
      mockDownload500.status === "error" ? { status: mockDownload500.status, fatal: mockDownload500.fatal } : null,
      { status: "error", fatal: true },
    );

    assert.equal(parseAutoUpdateMode(123), null);
    assert.equal(parseAutoUpdateMode("notify"), "notify");
    assert.equal(parseUpdateChannel(["main"]), null);
    assert.equal(isValidRepoUrlFormat("--upload-pack"), false);
    assert.equal(isValidRepoUrlFormat("https://github.com/bianchettim/cline-fast.git"), true);

    const bomHome = path.join(rootTmp, "bom-cfg-home");
    const bomCache = path.join(bomHome, ".cline", "cache", "cline-fast");
    await fs.mkdir(bomCache, { recursive: true });
    await fs.writeFile(
      path.join(bomCache, "config.json"),
      `\uFEFF${JSON.stringify({ autoUpdate: "off", checkIntervalHours: Number.NaN, repoUrl: ["bad"] })}`,
      "utf8",
    );
    const bomCfg = await readUpdaterConfig({ HOME: bomHome, CLINE_FAST_CACHE_DIR: bomCache });
    assert.equal(bomCfg.autoUpdate, "off");
    const resolvedBom = await resolveUpdaterSettings({ HOME: bomHome, CLINE_FAST_CACHE_DIR: bomCache });
    assert.equal(resolvedBom.mode, "off");
    assert.match(resolvedBom.repoUrl, /^https:\/\/github\.com\/bianchettim\/cline-fast\.git$/);

    const updBin = path.resolve(process.cwd(), "dist", "updater.mjs");
    const helpRes = spawnSync(process.execPath, [updBin, "--help"], { encoding: "utf8" });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--plugin-dir/);

    const badRepoCli = spawnSync(process.execPath, [updBin, "--repo=--upload-pack"], { encoding: "utf8" });
    assert.notEqual(badRepoCli.status, 0);
    assert.match(badRepoCli.stderr, /Invalid update repository URL/);

    const badSkipCli = spawnSync(process.execPath, [updBin, "--skip-version", "--force"], { encoding: "utf8" });
    assert.notEqual(badSkipCli.status, 0);
    assert.match(badSkipCli.stderr, /Missing value after --skip-version/);
  });

  it("refuses unmanaged copied dirs (even on checkOnly) and symlink targets in syncRuntimeFilesAtomically", async () => {
    const unmanagedRoot = path.join(rootTmp, "unmanaged-dir");
    await fs.mkdir(unmanagedRoot, { recursive: true });
    const envBase = {
      HOME: path.join(rootTmp, "unmanaged-home"),
      CLINE_FAST_CACHE_DIR: path.join(rootTmp, "unmanaged-cache"),
    };

    const missingManifest = await runPluginUpdate({
      pluginDir: unmanagedRoot,
      checkOnly: true,
      env: envBase,
    });
    assert.equal(missingManifest.status, "error");
    assert.match(missingManifest.message, /unmanaged directory/i);

    await fs.writeFile(
      path.join(unmanagedRoot, "package.json"),
      JSON.stringify({ name: "other-pkg", version: "9.9.9" }),
      "utf8",
    );
    const foreignManifest = await runPluginUpdate({
      pluginDir: unmanagedRoot,
      checkOnly: true,
      env: envBase,
    });
    assert.equal(foreignManifest.status, "error");
    assert.match(foreignManifest.message, /does not belong to cline-fast/i);

    const symSrc = path.join(rootTmp, "sym-src");
    const symDst = path.join(rootTmp, "sym-dst");
    await seedPluginTree(symSrc, "0.4.1");
    await fs.mkdir(symDst, { recursive: true });
    const realOutside = path.join(rootTmp, "outside.json");
    await fs.writeFile(realOutside, "{}", "utf8");
    const symPkg = path.join(symDst, "package.json");
    try {
      await fs.symlink(realOutside, symPkg, "file");
    } catch {
      return;
    }
    await assert.rejects(
      () => syncRuntimeFilesAtomically(symSrc, symDst),
      /symbolic link/i,
    );
    const linkDir = path.join(rootTmp, "sym-dst-link");
    await fs.symlink(symDst, linkDir, "dir");
    await assert.rejects(
      () => syncRuntimeFilesAtomically(symSrc, linkDir),
      /symbolic link/i,
    );
  });
});
