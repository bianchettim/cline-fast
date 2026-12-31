import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { extractSymbols } from "../src/tools/outliners/index.js";
import { runQuickOutline, runReadSlices } from "../src/tools/read-slices.js";
import {
  boundedEditDistance,
  formatDidYouMeanSuffix,
  suggestSimilarPaths,
} from "../src/utils/path-suggest.js";
import { buildEnclosingSection } from "../src/utils/smart-search.js";
import { buildWorkspaceSnapshot } from "../src/utils/snapshot.js";
import {
  clearWorkspaceCaches,
  getCachedOutline,
  getCachedWorkspaceFileIndex,
  getOrBuildWorkspaceFileIndex,
  getWorkspaceCacheStats,
  getWorkspaceFileIndexGeneration,
  invalidateCachedOutline,
  invalidateWorkspaceFileIndexForPath,
  OUTLINE_CACHE_MAX_ENTRIES,
  setCachedOutline,
  storeWorkspaceFileIndex,
} from "../src/utils/workspace-cache.js";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-cache-suggest-"));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("workspace-cache", () => {
  it("caches outlines across calls and refreshes on external write or apply_edits", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (dir) => {
      const file = path.join(dir, "sample.ts");
      await fs.writeFile(file, "export function alpha() {\n  return 1;\n}\n", "utf8");

      const first = await runQuickOutline({ cwd: dir, paths: ["sample.ts"] });
      assert.equal(first.isError, false);
      assert.match(first.text, /\[function\] alpha/);
      assert.equal(getWorkspaceCacheStats().outlines, 1);

      const second = await runQuickOutline({ cwd: dir, paths: ["sample.ts"] });
      assert.equal(second.text, first.text);

      const tmpReplace = path.join(dir, "sample.ts.next");
      await fs.writeFile(
        tmpReplace,
        "export function beta() {\n  return 2;\n}\n",
        "utf8",
      );
      await fs.rename(tmpReplace, file);

      const afterExternal = await runQuickOutline({ cwd: dir, paths: ["sample.ts"] });
      assert.match(afterExternal.text, /\[function\] beta/);
      assert.doesNotMatch(afterExternal.text, /\[function\] alpha/);

      await getOrBuildWorkspaceFileIndex(dir);
      assert.ok(getCachedWorkspaceFileIndex(dir) !== null);

      const editRes = await runApplyEdits({
        cwd: dir,
        edits: [
          {
            path: "sample.ts",
            hunks: [{ target: "export function beta()", replacement: "export function gamma()" }],
          },
          {
            path: "brand-new.ts",
            create: "export const created = true;\n",
          },
        ],
      });
      assert.equal(editRes.isError, false);
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      const afterEdit = await runQuickOutline({ cwd: dir, paths: ["sample.ts"] });
      assert.match(afterEdit.text, /\[function\] gamma/);
      assert.doesNotMatch(afterEdit.text, /\[function\] beta/);
    });
  });

  it("enforces bounded LRU size on outline cache and ignores timed-out file indexes", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (dir) => {
      const dummyFile = path.join(dir, "dummy.ts");
      await fs.writeFile(dummyFile, "export const x = 1;\n", "utf8");
      const st = await fs.stat(dummyFile);

      for (let i = 0; i < OUTLINE_CACHE_MAX_ENTRIES + 12; i++) {
        setCachedOutline(path.join(dir, `f-${i}.ts`), st, {
          lineCount: 1,
          encoding: "utf-8",
          symbols: [],
        });
      }
      assert.equal(getWorkspaceCacheStats().outlines, OUTLINE_CACHE_MAX_ENTRIES);
      assert.equal(getCachedOutline(path.join(dir, "f-0.ts"), st), null);
      assert.notEqual(
        getCachedOutline(path.join(dir, `f-${OUTLINE_CACHE_MAX_ENTRIES + 11}.ts`), st),
        null,
      );

      storeWorkspaceFileIndex({
        rootDir: dir,
        includeHidden: false,
        files: ["dummy.ts"],
        truncated: true,
        timedOut: true,
        dirsTruncated: false,
        createdAtMs: Date.now(),
      });
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      storeWorkspaceFileIndex({
        rootDir: dir,
        includeHidden: false,
        files: ["dummy.ts"],
        truncated: true,
        timedOut: false,
        dirsTruncated: false,
        createdAtMs: Date.now(),
      });
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      for (let i = 0; i < 12; i++) {
        await fs.writeFile(path.join(dir, `item-${String(i).padStart(2, "0")}.ts`), `export const n = ${i};\n`);
      }
      const tight = await getOrBuildWorkspaceFileIndex(dir, { maxFiles: 5 });
      assert.equal(tight.truncated, true);
      assert.equal(tight.files.length, 5);
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      const full = await getOrBuildWorkspaceFileIndex(dir, { maxFiles: 50 });
      assert.equal(full.truncated, false);
      assert.equal(full.files.length, 13);
      assert.notEqual(getCachedWorkspaceFileIndex(dir), null);

      const staleGen = getWorkspaceFileIndexGeneration();
      invalidateWorkspaceFileIndexForPath(path.join(dir, "brand-new.ts"));
      assert.equal(getCachedWorkspaceFileIndex(dir), null);
      storeWorkspaceFileIndex(
        {
          rootDir: dir,
          includeHidden: false,
          files: ["dummy.ts"],
          truncated: false,
          timedOut: false,
          dirsTruncated: false,
          createdAtMs: Date.now(),
        },
        staleGen,
      );
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      if (process.platform === "darwin" || process.platform === "win32") {
        setCachedOutline(dummyFile, st, { lineCount: 1, encoding: "utf-8", symbols: [] });
        const upperFile = path.join(dir, "DUMMY.TS");
        invalidateCachedOutline(upperFile);
        assert.equal(getCachedOutline(dummyFile, st), null);

        await getOrBuildWorkspaceFileIndex(dir, { maxFiles: 50 });
        assert.notEqual(getCachedWorkspaceFileIndex(dir), null);
        invalidateWorkspaceFileIndexForPath(path.join(dir.toUpperCase(), "new.ts"));
        assert.equal(getCachedWorkspaceFileIndex(dir), null);
      }

      storeWorkspaceFileIndex({
        rootDir: dir,
        includeHidden: false,
        files: ["dummy.ts"],
        truncated: false,
        timedOut: false,
        dirsTruncated: false,
        createdAtMs: Date.now() - 10_000,
      });
      assert.equal(getCachedWorkspaceFileIndex(dir, false, Date.now(), 5_000), null);
    });
  });

  it("bypasses stale outlines on same-size and different-size replacements during a read", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "worker.ts");
      const source = (name: string) => `export function ${name}() {\n  return 123;\n}\n`;
      for (const name of ["newName", "newLongerName"]) {
        for (const mode of ["enclosing", "symbols"]) {
          clearWorkspaceCaches();
          await fs.writeFile(file, source("oldName"));
          await fs.writeFile(file + ".next", source(name));
          await runQuickOutline({ cwd: dir, paths: ["worker.ts"] });
          const original = fs.readFile;
          fs.readFile = (async (...args: Parameters<typeof original>) => {
            if (args[0] === file) await fs.rename(file + ".next", file);
            return original(...args);
          }) as typeof fs.readFile;
          try {
            const result = mode === "symbols"
              ? await runReadSlices({ cwd: dir, symbols: ["worker.ts::" + name] })
              : await buildEnclosingSection({
                  baseCwd: dir,
                  header: "search",
                  scanTruncated: false,
                  useOutlineCache: true,
                  files: [{ file: "worker.ts", lines: [{ lineNumber: 2, text: "  return 123;", isMatch: true }] }],
                  extractSymbols,
                });
            assert.ok(result.text.includes("function " + name), result.text);
            assert.doesNotMatch(result.text, /oldName|NOT FOUND/);
          } finally {
            fs.readFile = original;
          }
          assert.equal(getCachedOutline(file, await fs.stat(file)), null);
        }
      }
    });
  });

  it("renders GB18030 enclosing text identically with cold and warm outlines", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (dir) => {
      const file = path.join(dir, "legacy.md");
      const chinese = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
      await fs.writeFile(file, Buffer.concat([Buffer.from("# "), chinese, Buffer.from("\n"), chinese, Buffer.from(" KEY_WORD\n")]));
      const search = () => runBatchSearch(
        { cwd: dir, queries: [{ type: "text", pattern: "KEY_WORD", enclosing: true }] },
        { forceNodeFallback: true },
      );
      const cold = await search();
      assert.match(cold.text, /中文 KEY_WORD/);
      assert.doesNotMatch(cold.text, /\uFFFD/);
      clearWorkspaceCaches();
      await runQuickOutline({ cwd: dir, paths: ["legacy.md"] });
      assert.equal((await search()).text, cold.text);
    });
  });

  it("reuses and populates outline cache in batch_search enclosing mode", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (dir) => {
      const file = path.join(dir, "worker.ts");
      await fs.writeFile(
        file,
        "export function computeDelta(a: number, b: number) {\n  const needle = a - b;\n  return needle * 2;\n}\n",
        "utf8",
      );

      assert.equal(getWorkspaceCacheStats().outlines, 0);
      const searchRes = await runBatchSearch({
        cwd: dir,
        queries: [{ type: "text", pattern: "const needle", enclosing: true }],
      });
      assert.equal(searchRes.isError, false);
      assert.match(searchRes.text, /\[function computeDelta L1-L4\]/);
      assert.equal(getWorkspaceCacheStats().outlines, 1);

      let extractCalls = 0;
      const cachedRes = await buildEnclosingSection({
        header: "## Query 1 [text] const needle",
        baseCwd: dir,
        files: [{ file: "worker.ts", lines: [{ lineNumber: 2, text: "  const needle = a - b;", isMatch: true }] }],
        extractSymbols: (fp, content) => {
          extractCalls += 1;
          return extractSymbols(fp, content);
        },
        scanTruncated: false,
        useOutlineCache: true,
      });
      assert.equal(extractCalls, 0);
      assert.match(cachedRes.text, /\[function computeDelta L1-L4\]/);
    });
  });
});

describe("path-suggest", () => {
  it("handles typos, transpositions, extension swaps, wrong parent dirs, and token overlap", async () => {
    clearWorkspaceCaches();
    assert.equal(boundedEditDistance("snapshot.ts", "snapshott.ts", 3), 1);
    assert.equal(boundedEditDistance("snapshot.ts", "snaphsot.ts", 3), 1);

    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, "src/utils"), { recursive: true });
      await fs.mkdir(path.join(dir, "src/tools"), { recursive: true });
      await fs.mkdir(path.join(dir, "src/java"), { recursive: true });
      await fs.writeFile(path.join(dir, "src/utils/snapshot.ts"), "export const s = 1;\n");
      await fs.writeFile(path.join(dir, "src/utils/fuzzy-match.ts"), "export const f = 1;\n");
      await fs.writeFile(path.join(dir, "src/tools/apply-edits.ts"), "export const a = 1;\n");
      await fs.writeFile(path.join(dir, "src/java/VoucherService.java"), "class VoucherService {}\n");

      const typo = await suggestSimilarPaths(path.join(dir, "src/utils/snapshott.ts"), dir);
      assert.equal(typo[0], "src/utils/snapshot.ts");

      const trans = await suggestSimilarPaths(path.join(dir, "src/utils/snaphsot.ts"), dir);
      assert.equal(trans[0], "src/utils/snapshot.ts");

      const extSwap = await suggestSimilarPaths(path.join(dir, "src/utils/snapshot.js"), dir);
      assert.equal(extSwap[0], "src/utils/snapshot.ts");

      const abbr = await suggestSimilarPaths(path.join(dir, "src/utils/fuzzy.ts"), dir);
      assert.equal(abbr[0], "src/utils/fuzzy-match.ts");

      const wrongDir = await suggestSimilarPaths(path.join(dir, "src/tool/apply-edits.ts"), dir);
      assert.equal(wrongDir[0], "src/tools/apply-edits.ts");

      const dirTypo = await suggestSimilarPaths(path.join(dir, "src/tool"), dir, {
        allowDirs: true,
      });
      assert.equal(dirTypo[0], "src/tools");

      const tokOverlap = await suggestSimilarPaths(
        path.join(dir, "src/java/VoucherSettlementService.java"),
        dir,
      );
      assert.equal(tokOverlap[0], "src/java/VoucherService.java");

      const unrelated = await suggestSimilarPaths(
        path.join(dir, "src/utils/zzz-completely-different-999.yaml"),
        dir,
      );
      assert.deepEqual(unrelated, []);
    });
  });

  it("enforces workspace boundary, symlink target checks, and nested/worktree .git isolation", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (outer) => {
      const ws = path.join(outer, "workspace");
      const secretDir = path.join(outer, "secret");
      await fs.mkdir(path.join(ws, "src/tools"), { recursive: true });
      await fs.mkdir(path.join(ws, "packages/sub/.git"), { recursive: true });
      await fs.mkdir(secretDir, { recursive: true });
      await fs.writeFile(path.join(secretDir, "credentials.env"), "SECRET=1\n");
      await fs.writeFile(path.join(ws, "credential.env"), "LOCAL=1\n");
      await fs.writeFile(path.join(ws, "src/tools/real.ts"), "export const ok = 1;\n");
      await fs.writeFile(path.join(ws, ".git"), "gitdir: /tmp/worktree-meta\n");
      await fs.writeFile(path.join(ws, ".gitignore"), "node_modules/\n");
      await fs.writeFile(path.join(ws, "packages/sub/.git/config"), "[core]\n");

      const outside = await suggestSimilarPaths(
        path.join(outer, "secret/credential.env"),
        ws,
      );
      assert.deepEqual(outside, []);

      const subGit = await suggestSimilarPaths(path.join(ws, "packages/sub/.git/confg"), ws);
      assert.deepEqual(subGit, []);

      const worktreeGit = await suggestSimilarPaths(path.join(ws, ".giti"), ws);
      assert.ok(!worktreeGit.includes(".git"));

      const escapedDirLink = path.join(ws, "escape-link");
      const escapedFileLink = path.join(ws, "ext-creds.env");
      const danglingLink = path.join(ws, "dangling-file.ts");
      const dirLink = path.join(ws, "tools-link");
      const gitTargetLink = path.join(ws, "git-cfg.txt");
      try {
        await fs.symlink(secretDir, escapedDirLink, "dir");
        await fs.symlink(path.join(secretDir, "credentials.env"), escapedFileLink, "file");
        await fs.symlink(path.join(ws, "nonexistent-target.ts"), danglingLink, "file");
        await fs.symlink(path.join(ws, "src/tools"), dirLink, "dir");
        await fs.symlink(path.join(ws, "packages/sub/.git/config"), gitTargetLink, "file");
      } catch {
        return;
      }

      assert.deepEqual(
        await suggestSimilarPaths(path.join(escapedDirLink, "credential.env"), ws),
        [],
      );
      assert.deepEqual(
        await suggestSimilarPaths(path.join(escapedDirLink, "missing-sub/credential.env"), ws),
        [],
      );

      const extFileRes = await suggestSimilarPaths(path.join(ws, "ext-cred.env"), ws);
      assert.ok(!extFileRes.includes("ext-creds.env"));

      const danglingTypo = await suggestSimilarPaths(path.join(ws, "dangling-fil.ts"), ws);
      assert.ok(!danglingTypo.includes("dangling-file.ts"));
      const danglingSelf = await suggestSimilarPaths(danglingLink, ws);
      assert.ok(!danglingSelf.includes("dangling-file.ts"));

      const dirLinkAsFile = await suggestSimilarPaths(path.join(ws, "tools-lin"), ws, {
        allowDirs: false,
      });
      assert.ok(!dirLinkAsFile.includes("tools-link"));
      const dirLinkAsDir = await suggestSimilarPaths(path.join(ws, "tools-lin"), ws, {
        allowDirs: true,
      });
      assert.ok(dirLinkAsDir.includes("tools-link"));

      const gitLinkRes = await suggestSimilarPaths(path.join(ws, "git-cf.txt"), ws);
      assert.ok(!gitLinkRes.includes("git-cfg.txt"));
    });
  });

  it("surfaces did-you-mean hints across read_slices, apply_edits, and batch_search ENOENT errors", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, "src/tools"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "src/tools/apply-edits.ts"),
        "export function runApplyEdits() {\n  return true;\n}\n",
        "utf8",
      );

      const outlineErr = await runQuickOutline({ cwd: dir, paths: ["src/tool/apply-edits.ts"] });
      assert.match(outlineErr.text, /did you mean: src\/tools\/apply-edits\.ts\?/);

      const sliceErr = await runReadSlices({
        cwd: dir,
        lineRanges: ["src/tools/apply-edit.ts:1-2"],
      });
      assert.match(sliceErr.text, /did you mean: src\/tools\/apply-edits\.ts\?/);

      const symErr = await runReadSlices({
        cwd: dir,
        symbols: ["src/tools/apply-edit.ts::runApplyEdits"],
      });
      assert.match(symErr.text, /did you mean: src\/tools\/apply-edits\.ts\?/);

      const editErr = await runApplyEdits({
        cwd: dir,
        edits: [
          {
            path: "src/tools/apply-edit.ts",
            hunks: [{ target: "return true;", replacement: "return false;" }],
          },
        ],
      });
      assert.equal(editErr.isError, true);
      assert.match(editErr.text, /did you mean: src\/tools\/apply-edits\.ts\?/);

      const searchPathErr = await runBatchSearch({
        cwd: dir,
        queries: [{ type: "text", pattern: "runApplyEdits", path: "src/tool" }],
      });
      assert.match(searchPathErr.text, /did you mean: src\/tools\?/);

      const relatedErr = await runBatchSearch({
        cwd: dir,
        queries: [{ type: "related", pattern: "src/tools/apply-edit.ts" }],
      });
      assert.match(relatedErr.text, /did you mean: src\/tools\/apply-edits\.ts\?/);

      const cleanSuffix = await formatDidYouMeanSuffix(
        path.join(dir, "nope-9999.bin"),
        dir,
      );
      assert.equal(cleanSuffix, "");

      const stdOutline = await runQuickOutline({
        cwd: dir,
        paths: ["src/tools/apply-edits.ts"],
        mode: "outline",
      });
      assert.match(stdOutline.text, /\[function\] runApplyEdits/);
      const skel = await runQuickOutline({
        cwd: dir,
        paths: ["src/tools/apply-edits.ts"],
        mode: "skeleton",
      });
      assert.match(skel.text, /runApplyEdits/);

      const manyMissing = Array.from({ length: 8 }, (_, i) => `src/tools/apply-edit-${i}.ts`);
      const throttled = await runQuickOutline({ cwd: dir, paths: manyMissing });
      const hintCount = (throttled.text.match(/did you mean:/g) ?? []).length;
      assert.ok(hintCount > 0 && hintCount <= 5, `expected 1..5 hints, got ${hintCount}`);

      if (process.platform !== "win32") {
        const nonEnoent = await runBatchSearch({
          cwd: dir,
          queries: [{ type: "related", pattern: "src/tools/apply-edits.ts/not-a-dir.ts" }],
        });
        assert.match(nonEnoent.text, /Cannot access target file/);
        assert.doesNotMatch(nonEnoent.text, /did you mean:/);
      }
    });
  });
});

describe("snapshot gitignore, workspaces, paths, and symlink guard", () => {
  it("filters Layout by .gitignore and discovers Workspaces + tsconfig Paths with negative glob exclusions", async () => {
    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, "packages/core/src"), { recursive: true });
      await fs.mkdir(path.join(dir, "packages/ignored"), { recursive: true });
      await fs.mkdir(path.join(dir, "scratch"), { recursive: true });
      await fs.writeFile(path.join(dir, ".gitignore"), "scratch/\n", "utf8");
      await fs.writeFile(path.join(dir, "scratch/junk.txt"), "ignored\n", "utf8");
      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "monorepo-root",
          workspaces: ["packages/*", "!packages/ignored"],
        }),
        "utf8",
      );
      await fs.writeFile(
        path.join(dir, "packages/core/package.json"),
        JSON.stringify({ name: "@acme/core" }),
        "utf8",
      );
      await fs.writeFile(
        path.join(dir, "packages/ignored/package.json"),
        JSON.stringify({ name: "@acme/ignored" }),
        "utf8",
      );
      await fs.writeFile(
        path.join(dir, "tsconfig.json"),
        `{
          // JSONC comment allowed
          "compilerOptions": {
            "paths": {
              "@acme/core": ["packages/core/src/index.ts"],
            }
          }
        }`,
        "utf8",
      );

      const snap = await buildWorkspaceSnapshot(dir, { scanTimeoutMs: 2000 });
      assert.ok(snap);
      assert.ok(snap.startsWith(`[cline-fast workspace snapshot] Workspace: ${dir}`));
      assert.doesNotMatch(snap, /scratch/);
      assert.match(snap, /^Workspaces: packages\/\* \(1 pkg, @acme\/\*\) \| Paths: @acme\/core$/m);
      assert.doesNotMatch(snap, /@acme\/ignored/);
      const ignoredSnap = await buildWorkspaceSnapshot(dir, { scanTimeoutMs: 2000 });
      assert.ok(ignoredSnap && !/2 pkg/.test(ignoredSnap));
    });
  });

  it("guards against workspace symlink loops and outside-workspace escapes in snapshot discovery", async () => {
    await withTempDir(async (outer) => {
      const dir = path.join(outer, "ws");
      const extPkg = path.join(outer, "outside-pkg");
      await fs.mkdir(path.join(dir, "packages/real"), { recursive: true });
      await fs.mkdir(extPkg, { recursive: true });
      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "sym-ws", workspaces: ["packages/*"] }),
        "utf8",
      );
      await fs.writeFile(
        path.join(dir, "packages/real/package.json"),
        JSON.stringify({ name: "real-pkg" }),
        "utf8",
      );
      await fs.writeFile(
        path.join(extPkg, "package.json"),
        JSON.stringify({ name: "leaked-ext-pkg" }),
        "utf8",
      );
      try {
        await fs.symlink(extPkg, path.join(dir, "packages/ext-link"), "dir");
        await fs.symlink(path.join(dir, "packages"), path.join(dir, "packages/self-loop"), "dir");
      } catch {
        // skip symlink assertions on restricted Windows environments
      }

      const snap = await buildWorkspaceSnapshot(dir, { scanTimeoutMs: 2000 });
      assert.ok(snap);
      assert.match(snap, /^Workspaces: packages\/\* \(1 pkg\)$/m);
      assert.doesNotMatch(snap, /leaked-ext-pkg|\(2 pkg\)/);
    });
  });

  it("sorts snapshot entries deterministically by UTF-16 code units and handles non-ENOENT suggest ancestors safely", async () => {
    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, "Zdir"), { recursive: true });
      await fs.mkdir(path.join(dir, "adir"), { recursive: true });
      await fs.writeFile(path.join(dir, "Zdir/file.ts"), "export const z = 1;\n", "utf8");
      await fs.writeFile(path.join(dir, "adir/file.ts"), "export const a = 1;\n", "utf8");
      const snap = await buildWorkspaceSnapshot(dir, { scanTimeoutMs: 2000 });
      assert.ok(snap);
      const zIdx = snap.indexOf("Zdir");
      const aIdx = snap.indexOf("adir");
      assert.ok(zIdx >= 0 && aIdx >= 0 && zIdx < aIdx, `expected Zdir before adir in:\n${snap}`);

      // File used as parent directory triggers ENOTDIR (non-ENOENT) — suggestSimilarPaths must fail closed
      const notDir = path.join(dir, "plain.txt");
      await fs.writeFile(notDir, "hello\n", "utf8");
      const suggestions = await suggestSimilarPaths(path.join(notDir, "child.ts"), dir);
      assert.deepEqual(suggestions, []);
    });
  });
});
