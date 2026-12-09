import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { runChecks } from "../src/tools/run-checks.js";
import { DEFAULT_INLINE_MAX_BYTES } from "../src/utils/output-filter.js";
import {
  SPILL_FILENAME_RE,
  SPILL_MAX_FILE_BYTES,
  SPILL_MAX_FILES,
  SPILL_TTL_MS,
  capSpillContent,
  isSpillEnabled,
  resolveSpillDir,
  rotateSpillFiles,
  writeSpillFile,
} from "../src/utils/spill.js";

const nodeBin = JSON.stringify(process.execPath);
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const SPILL_FOOTER_RE =
  /\n\.\.\. \[Full output saved: (.+?) \([^)]+\); inspect with read_files\(start_line, end_line\) or batch_search\]$/;

function extractSpillPath(text: string): string | null {
  const match = SPILL_FOOTER_RE.exec(text);
  return match ? match[1]! : null;
}

async function listSpillFiles(cacheDir: string): Promise<string[]> {
  const spillDir = path.join(cacheDir, "spills");
  try {
    return (await fsp.readdir(spillDir)).filter((name) => SPILL_FILENAME_RE.test(name)).sort();
  } catch {
    return [];
  }
}

async function withIsolatedSpillEnv<T>(
  fn: (ctx: { rootDir: string; cacheDir: string }) => Promise<T>,
  extraEnv: Record<string, string | undefined> = {},
): Promise<T> {
  const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cline-fast-spill-test-"));
  const cacheDir = path.join(rootDir, "cache");
  const savedKeys = new Set([
    "CLINE_FAST_CACHE_DIR",
    "CLINE_FAST_SPILL",
    ...Object.keys(extraEnv),
  ]);
  const prev = new Map<string, string | undefined>();
  for (const key of savedKeys) {
    prev.set(key, process.env[key]);
  }
  process.env.CLINE_FAST_CACHE_DIR = cacheDir;
  delete process.env.CLINE_FAST_SPILL;
  for (const [key, val] of Object.entries(extraEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  try {
    return await fn({ rootDir, cacheDir });
  } finally {
    for (const [key, val] of prev.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    await fsp.rm(rootDir, { recursive: true, force: true });
  }
}

describe("spill-on-overflow", () => {
  it("spills at most 1 full file for run_checks in compact and full modes (ASCII + multibyte) and skips when not truncated", async () => {
    await withIsolatedSpillEnv(async ({ rootDir, cacheDir }) => {
      const scriptsDir = path.join(rootDir, "scripts");
      await fsp.mkdir(scriptsDir, { recursive: true });
      const writeScript = async (name: string, lines: string[]): Promise<string> => {
        const scriptPath = path.join(scriptsDir, name);
        await fsp.writeFile(scriptPath, `${lines.join("\n")}\n`, "utf8");
        return `${nodeBin} ${JSON.stringify(scriptPath)}`;
      };

      // 1. Non-truncated compact & full calls write 0 spill files
      const smallCompact = await runChecks({
        outputMode: "compact",
        commands: [
          { name: "ok-pass", command: await writeScript("ok-pass.mjs", ["console.log('All 5 tests passed');"]) },
          { name: "ok-fail", command: await writeScript("ok-fail.mjs", ["console.error('Error: tiny');", "process.exitCode = 1;"]) },
        ],
      });
      assert.equal(smallCompact.isError, false);
      assert.equal(extractSpillPath(smallCompact.text), null);
      assert.deepEqual(await listSpillFiles(cacheDir), []);

      // 2. Truncated compact mode -> 1 spill file
      const passOneCmd = await writeScript("pass-one.mjs", [
        "console.log('PASS_CMD_RAW_LINE_1');",
        "console.log('PASS_SUMMARY: 10 passed');",
      ]);
      const asciiFailCmd = await writeScript("ascii-fail.mjs", [
        "console.error('ROOT_HEAD_MARKER: first error line');",
        "for (let i = 0; i < 220; i++) console.error('Error: COMPACT_MID_' + String(i).padStart(3, '0') + ' ' + 'x'.repeat(60));",
        "console.error('TAIL_END_MARKER: 222 errors total');",
        "process.exitCode = 1;",
      ]);
      const compactRes = await runChecks({
        outputMode: "compact",
        commands: [
          { name: "pass-one", command: passOneCmd },
          { name: "fail-big", command: asciiFailCmd },
        ],
      });
      assert.equal(compactRes.isError, false);
      assert.ok(Buffer.byteLength(compactRes.text, "utf8") <= DEFAULT_INLINE_MAX_BYTES);
      assert.match(compactRes.text, /ROOT_HEAD_MARKER/);
      assert.match(compactRes.text, /TAIL_END_MARKER/);
      const compactSpillPath = extractSpillPath(compactRes.text);
      assert.ok(compactSpillPath, `Expected spill footer:\n${compactRes.text}`);
      assert.equal((await listSpillFiles(cacheDir)).length, 1);
      const compactSpillText = await fsp.readFile(compactSpillPath, "utf8");
      assert.match(compactSpillText, /PASS_CMD_RAW_LINE_1/);
      assert.match(compactSpillText, /COMPACT_MID_110/);
      assert.match(compactSpillText, /TAIL_END_MARKER/);

      // 3. Truncated multibyte CJK + 4-byte emoji in full mode
      const cjkCmd = await writeScript("cjk-fail.mjs", [
        "console.error('Error: 中文头部根因🚀_CJK_HEAD');",
        "for (let i = 0; i < 160; i++) console.error('Error: 中文编译详情🔥_' + i + '_' + '测试内容🚀'.repeat(12));",
        "console.error('Error: 中文尾部汇总✅_CJK_TAIL');",
        "process.exitCode = 1;",
      ]);
      const cjkRes = await runChecks({
        outputMode: "full",
        commands: [{ name: "cjk-full", command: cjkCmd }],
      });
      assert.equal(cjkRes.isError, false);
      assert.ok(Buffer.byteLength(cjkRes.text, "utf8") <= DEFAULT_INLINE_MAX_BYTES);
      assert.equal(LONE_SURROGATE_RE.test(cjkRes.text), false);
      const spillPath = extractSpillPath(cjkRes.text);
      assert.ok(spillPath);
      const raw = await fsp.readFile(spillPath, "utf8");
      assert.match(raw, /中文编译详情🔥_80_/);
      assert.match(raw, /中文尾部汇总✅_CJK_TAIL/);
      assert.equal((await listSpillFiles(cacheDir)).length, 2);
    });
  });

  it("spills raw verify output for apply_edits when truncated and keeps diff before trailing spill footer", async () => {
    await withIsolatedSpillEnv(async ({ rootDir, cacheDir }) => {
      const workDir = path.join(rootDir, "repo");
      await fsp.mkdir(workDir, { recursive: true });
      await fsp.writeFile(path.join(workDir, "app.ts"), "export const v = 1;\n", "utf8");

      const smallVerify = await runApplyEdits({
        cwd: workDir,
        edits: [{ path: "app.ts", hunks: [{ target: "v = 1", replacement: "v = 2" }] }],
        verify: `${nodeBin} -e "console.log('verify ok')"`,
      });
      assert.equal(smallVerify.isError, false);
      assert.equal(extractSpillPath(smallVerify.text), null);

      const rawVerifyFile = path.join(rootDir, "raw-verify.mjs");
      await fsp.writeFile(
        rawVerifyFile,
        [
          'for (let i = 0; i < 40; i++) console.log(JSON.stringify({ level: 30, msg: "RAW_PINO_NOISE_" + i, pad: "p".repeat(50) }));',
          'console.error("VERIFY_ROOT_ERROR: type mismatch in src/app.ts");',
          'for (let i = 0; i < 160; i++) console.error("Error: VERIFY_DETAIL_" + String(i).padStart(3, "0") + " " + "详情中文🚀".repeat(8));',
          'console.error("VERIFY_FINAL_TAIL: 161 errors");',
          "process.exitCode = 1;",
        ].join("\n") + "\n",
        "utf8",
      );
      const truncVerify = await runApplyEdits({
        cwd: workDir,
        edits: [{ path: "app.ts", hunks: [{ target: "v = 2", replacement: "v = 3" }] }],
        verify: `${nodeBin} ${JSON.stringify(rawVerifyFile)}`,
      });
      assert.equal(truncVerify.isError, false);
      assert.ok(Buffer.byteLength(truncVerify.text, "utf8") <= DEFAULT_INLINE_MAX_BYTES);
      assert.doesNotMatch(truncVerify.text, /RAW_PINO_NOISE_15/);
      const spillPath = extractSpillPath(truncVerify.text);
      assert.ok(spillPath);
      const rawSpill = await fsp.readFile(spillPath, "utf8");
      assert.match(rawSpill, /RAW_PINO_NOISE_15/);
      assert.match(rawSpill, /VERIFY_DETAIL_080/);
      assert.match(rawSpill, /VERIFY_FINAL_TAIL: 161 errors/);

      // Passing truncated verify + diff: true anchors spill footer at very end
      const passDiffSpill = await runApplyEdits({
        cwd: workDir,
        diff: true,
        maxVerifyChars: 800,
        edits: [{ path: "app.ts", hunks: [{ target: "v = 3", replacement: "v = 4" }] }],
        verify: `${nodeBin} -e "for (let i = 0; i < 4; i++) console.error('WARNING: pass_verify_' + i + '_' + 'z'.repeat(500))"`,
      });
      assert.equal(passDiffSpill.isError, false);
      assert.ok(Buffer.byteLength(passDiffSpill.text, "utf8") <= DEFAULT_INLINE_MAX_BYTES);
      assert.match(passDiffSpill.text, /-export const v = 3;\n\+export const v = 4;/);
      const passSpillPath = extractSpillPath(passDiffSpill.text);
      assert.ok(passSpillPath);
      assert.equal((await listSpillFiles(cacheDir)).length, 2);
    });
  });

  it("spills batch_search overflow honoring configurable maxBytes (e.g. ollama-96k 12000B) and supports kill switch", async () => {
    await withIsolatedSpillEnv(async ({ rootDir, cacheDir }) => {
      const searchDir = path.join(rootDir, "search-proj");
      await fsp.mkdir(searchDir, { recursive: true });
      await fsp.writeFile(
        path.join(searchDir, "ascii.ts"),
        Array.from(
          { length: 220 },
          (_, i) => `export const row${i} = "SPILL_HIT_${String(i).padStart(3, "0")}_${"x".repeat(70)}";`,
        ).join("\n") + "\n",
        "utf8",
      );

      // 1. Spills cleanly under 12000B profile ceiling
      const multi96k = await runBatchSearch(
        {
          cwd: searchDir,
          queries: [{ type: "text", pattern: "SPILL_HIT", path: "ascii.ts", maxResults: 200 }],
        },
        { maxBytes: 12_000 },
      );
      assert.equal(multi96k.isError, false);
      assert.ok(Buffer.byteLength(multi96k.text, "utf8") <= 12_000);
      const spillPath = extractSpillPath(multi96k.text);
      assert.ok(spillPath, "Expected spill footer under 12000B ceiling");
      assert.match(await fsp.readFile(spillPath, "utf8"), /SPILL_HIT_190/);

      // 2. Small budget safety writes 0 spill files
      const small = await runBatchSearch(
        {
          cwd: searchDir,
          maxChars: 500,
          queries: [{ type: "text", pattern: "SPILL_HIT", path: "ascii.ts", maxResults: 60 }],
        },
        { maxBytes: 500 },
      );
      assert.equal(extractSpillPath(small.text), null);
      assert.equal((await listSpillFiles(cacheDir)).length, 1);
    });

    await withIsolatedSpillEnv(
      async ({ rootDir, cacheDir }) => {
        const searchDir = path.join(rootDir, "no-spill");
        await fsp.mkdir(searchDir, { recursive: true });
        await fsp.writeFile(
          path.join(searchDir, "a.ts"),
          Array.from({ length: 160 }, (_, i) => `export const n${i} = "KILL_${"y".repeat(60)}";`).join("\n"),
          "utf8",
        );
        assert.equal(isSpillEnabled(), false);
        const res = await runBatchSearch({
          cwd: searchDir,
          queries: [{ type: "text", pattern: "KILL_", path: "a.ts", maxResults: 160 }],
        });
        assert.equal(extractSpillPath(res.text), null);
        assert.deepEqual(await listSpillFiles(cacheDir), []);
      },
      { CLINE_FAST_SPILL: "0" },
    );
  });

  it("caps individual spill files, enforces FIFO/TTL rotation, and rejects symlinked spill dirs", async () => {
    await withIsolatedSpillEnv(async ({ rootDir, cacheDir }) => {
      const capped = capSpillContent("A".repeat(SPILL_MAX_FILE_BYTES + 5_000));
      assert.equal(capped.capped, true);
      assert.ok(capped.bytes <= SPILL_MAX_FILE_BYTES);

      const spillDir = resolveSpillDir()!;
      assert.equal(spillDir, path.join(cacheDir, "spills"));

      for (let i = 0; i < SPILL_MAX_FILES + 4; i++) {
        const w = writeSpillFile({
          tool: "run_checks",
          rawContent: `entry-${i}`,
          nowMs: 1_000_000 + i * 10,
        });
        assert.ok(w);
      }
      assert.equal((await listSpillFiles(cacheDir)).length, SPILL_MAX_FILES);

      // Expired TTL file gets purged on rotation
      const stalePath = path.join(spillDir, "spill-1000-run_checks-deadbeef0001.txt");
      await fsp.writeFile(stalePath, "stale", "utf8");
      const oldDate = new Date(Date.now() - SPILL_TTL_MS - 60_000);
      await fsp.utimes(stalePath, oldDate, oldDate);
      const keep = writeSpillFile({ tool: "run_checks", rawContent: "fresh" });
      assert.ok(keep);
      rotateSpillFiles(spillDir, keep.fileName);
      assert.equal(fs.existsSync(stalePath), false);

      // Symlinked cache dir fails open safely (skip if Windows blocks symlinks)
      const symCache = path.join(rootDir, "sym-cache");
      const symTarget = path.join(rootDir, "real-target");
      await fsp.mkdir(symTarget, { recursive: true });
      try {
        await fsp.symlink(symTarget, symCache, process.platform === "win32" ? "junction" : "dir");
      } catch {
        return;
      }
      const res = writeSpillFile({
        tool: "batch_search",
        rawContent: "blocked",
        env: { ...process.env, CLINE_FAST_CACHE_DIR: symCache },
      });
      assert.equal(res, null);
    });

    await withIsolatedSpillEnv(async ({ cacheDir }) => {
      await fsp.mkdir(cacheDir, { recursive: true });
      await fsp.writeFile(path.join(cacheDir, "config.json"), JSON.stringify({ spill: false }), "utf8");
      assert.equal(isSpillEnabled({ CLINE_FAST_CACHE_DIR: cacheDir }), false);
      assert.equal(isSpillEnabled({ CLINE_FAST_CACHE_DIR: cacheDir, CLINE_FAST_SPILL: "1" }), true);
    });
  });
});
