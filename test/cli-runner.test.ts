import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runClineFastCli, shouldCliExitNonZero } from "../src/cli-runner.js";

const MCP_SERVER_SCRIPT = path.resolve(process.cwd(), "dist", "mcp-server.mjs");

function runCliSubprocess(
  args: string[],
  options: { cwd: string; stdin?: string; closeStdin?: boolean },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SERVER_SCRIPT, "--cli", ...args], {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    if (options.closeStdin !== false) {
      child.stdin.end();
    }
  });
}

describe("cline-fast --cli direct runner", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-cli-test-"));
    await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "src", "math.ts"),
      [
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "",
        "export function multiply(a: number, b: number): number {",
        "  return a * b;",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, "src", "greet.ts"),
      [
        "export function greet(name: string): string {",
        "  return `hello ${name}`;",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("supports outline, slice, search, check, and edit via built dist/mcp-server.mjs --cli", async () => {
    const helpRes = await runCliSubprocess(["--help"], { cwd: tmpDir });
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /cline-fast direct CLI mode/);

    const outlineRes = await runCliSubprocess(["outline", "src/math.ts", "src/greet.ts"], {
      cwd: tmpDir,
      closeStdin: false,
    });
    assert.equal(outlineRes.code, 0, outlineRes.stderr);
    assert.match(outlineRes.stdout, /\[function\] add/);
    assert.match(outlineRes.stdout, /\[function\] greet/);

    const sliceRes = await runCliSubprocess(
      ["slice", "src/math.ts:1-3", "--outline", "src/greet.ts"],
      { cwd: tmpDir },
    );
    assert.equal(sliceRes.code, 0, sliceRes.stderr);
    assert.match(sliceRes.stdout, /return a \+ b/);
    assert.match(sliceRes.stdout, /\[function\] greet/);

    const searchFlagsRes = await runCliSubprocess(
      ["search", "--text", "multiply", "--glob", "src/*.ts"],
      { cwd: tmpDir },
    );
    assert.equal(searchFlagsRes.code, 0, searchFlagsRes.stderr);
    assert.match(searchFlagsRes.stdout, /Query 1 \[text\] multiply/);
    assert.match(searchFlagsRes.stdout, /src\/greet\.ts/);

    const searchPipeRes = await runCliSubprocess(["search"], {
      cwd: tmpDir,
      stdin: JSON.stringify([{ type: "text", pattern: "hello", path: "src" }]),
    });
    assert.equal(searchPipeRes.code, 0, searchPipeRes.stderr);
    assert.match(searchPipeRes.stdout, /src\/greet\.ts/);

    const checkRes = await runCliSubprocess(
      ["check", "--full", "node -e \"console.log('ALPHA_OK')\"", "node -e \"console.log('BETA_OK')\""],
      { cwd: tmpDir },
    );
    assert.equal(checkRes.code, 0, checkRes.stderr);
    assert.match(checkRes.stdout, /ALPHA_OK/);
    assert.match(checkRes.stdout, /BETA_OK/);

    const editRes = await runCliSubprocess(["edit", "--stdin"], {
      cwd: tmpDir,
      stdin: JSON.stringify({
        edits: [
          {
            path: "src/greet.ts",
            hunks: [{ target: "hello ${name}", replacement: "hi ${name}" }],
          },
        ],
      }),
    });
    assert.equal(editRes.code, 0, editRes.stderr);
    assert.match(editRes.stdout, /Applied edits to 1 file/);
    const updated = await fs.readFile(path.join(tmpDir, "src", "greet.ts"), "utf8");
    assert.match(updated, /hi \$\{name\}/);
  });

  it("propagates non-zero exit codes on failing checks or verify failures", async () => {
    assert.equal(
      shouldCliExitNonZero("run_checks", { text: "Checks: 0/1 passed, 1 failed", isError: false }),
      true,
    );
    assert.equal(
      shouldCliExitNonZero("apply_edits", { text: "Applied\nVerify [FAIL (exit 1)]:", isError: false }),
      true,
    );
    const code = await runClineFastCli(["unknown-cmd"], {
      stdout: { write: () => true } as unknown as NodeJS.WritableStream,
      stderr: { write: () => true } as unknown as NodeJS.WritableStream,
    });
    assert.equal(code, 1);
  });

  it("supports --from-file/--file with UTF-8 BOM stripping, --diff, search aliases, UTF-16 guard, and Valid flags hint", async () => {
    const cliDir = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-cli-flags-"));
    try {
      const target = path.join(cliDir, "sample.ts");
      await fs.writeFile(target, "export const n = 1;\n", "utf8");

      const bomJsonPath = path.join(cliDir, "edits-bom.json");
      await fs.writeFile(
        bomJsonPath,
        "\uFEFF" + JSON.stringify({ edits: [{ path: "sample.ts", hunks: [{ target: "n = 1;", replacement: "n = 2;" }] }] }),
        "utf8",
      );
      const editRes = await runCliSubprocess(["edit", "--diff", "--from-file", bomJsonPath], { cwd: cliDir });
      assert.equal(editRes.code, 0, editRes.stderr);
      assert.match(editRes.stdout, /--- a\/sample\.ts/);
      assert.match(editRes.stdout, /-export const n = 1;\n\+export const n = 2;/);

      const utf16Path = path.join(cliDir, "utf16.json");
      await fs.writeFile(utf16Path, Buffer.from([0xff, 0xfe, 0x7b, 0x00, 0x7d, 0x00]));
      const utf16Res = await runCliSubprocess(["edit", "--file", utf16Path], { cwd: cliDir });
      assert.equal(utf16Res.code, 1);
      assert.match(utf16Res.stderr, /UTF-8/);

      const dupRes = await runCliSubprocess(["edit", "--file", bomJsonPath, "--from-file", bomJsonPath], { cwd: cliDir });
      assert.equal(dupRes.code, 1);
      assert.match(dupRes.stderr, /Cannot pass '--file'\/'--from-file' more than once/);

      const searchRes = await runCliSubprocess(["search", "-q", "n = 2", "--paths", "sample.ts"], { cwd: cliDir });
      assert.equal(searchRes.code, 0, searchRes.stderr);
      assert.match(searchRes.stdout, /sample\.ts/);

      const badFlagRes = await runCliSubprocess(["edit", "--bogus-flag"], { cwd: cliDir });
      assert.equal(badFlagRes.code, 1);
      assert.match(badFlagRes.stderr, /Valid flags:/);
    } finally {
      await fs.rm(cliDir, { recursive: true, force: true });
    }
  });

  it("emits actionable misuse hints for MCP-vs-CLI flag mix-ups (including --flag=value)", async () => {
    const spaceCases: Array<[string[], RegExp]> = [
      [["slice", "--lineRanges", "src/math.ts:1-2"], /Pass ranges as positional args instead/],
      [["slice", "--outlines", "src/math.ts"], /Use --outline <file> \(repeatable\) instead of --outlines/],
      [["outline", "--paths", "src/math.ts"], /Pass file paths as positional args instead/],
      [["edit", "--edits", "[]"], /Pass edits via UTF-8 JSON using --from-file/],
      [["check", "--commands", "echo ok"], /Pass commands as positional args instead/],
      [["search", "--queries", "[]"], /Pass queries via --text\/--regex\/--glob\/--fuzzy\/--git flags/],
    ];
    for (const [args, pattern] of spaceCases) {
      const res = await runCliSubprocess(args, { cwd: tmpDir });
      assert.equal(res.code, 1, `expected exit 1 for ${args.join(" ")}`);
      assert.match(res.stderr, pattern);
    }

    const equalsCases: Array<[string[], RegExp]> = [
      [["slice", "--lineRanges=src/math.ts:1-2"], /Pass ranges as positional args instead/],
      [["slice", "--outlines=src/math.ts"], /Use --outline <file> \(repeatable\) instead of --outlines/],
      [["outline", "--files=src/math.ts"], /Pass file paths as positional args instead/],
      [["outline", "--PATH=src/math.ts"], /Pass file paths as positional args instead/],
      [["edit", "--edits=[]"], /Pass edits via UTF-8 JSON using --from-file/],
      [["check", "--commands=echo ok"], /Pass commands as positional args instead/],
      [["search", "--queries=[]"], /Pass queries via --text\/--regex\/--glob\/--fuzzy\/--git flags/],
    ];
    for (const [args, pattern] of equalsCases) {
      const res = await runCliSubprocess(args, { cwd: tmpDir });
      assert.equal(res.code, 1, `expected exit 1 for ${args.join(" ")}`);
      assert.match(res.stderr, pattern);
    }

    const unknownSlice = await runCliSubprocess(["slice", "--definitely-unknown"], { cwd: tmpDir });
    assert.equal(unknownSlice.code, 1);
    assert.match(unknownSlice.stderr, /Unknown option '--definitely-unknown' for 'read_slices'\. Valid flags:/);
    assert.doesNotMatch(unknownSlice.stderr, /Pass .* instead|Use --outline/);
  });

  it("supports v0.3.5 flags (--json-b64, inline edit, --skeleton, --symbol, --fail-fast) and shouldCliExitNonZero section logic", async () => {
    const cliB64Dir = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-cli-v035-"));
    try {
      await fs.writeFile(
        path.join(cliB64Dir, "sample.ts"),
        [
          "export function greetUser(name: string): string {",
          '  const prefix = "hello";',
          "  return `${prefix} ${name}`;",
          "}",
        ].join("\n"),
        "utf8",
      );

      // 1. outline --skeleton and slice --symbol
      const skelRes = await runCliSubprocess(["outline", "--skeleton", "sample.ts"], { cwd: cliB64Dir });
      assert.equal(skelRes.code, 0, skelRes.stderr);
      assert.match(skelRes.stdout, /## Skeleton: sample\.ts/);
      assert.match(skelRes.stdout, /greetUser/);

      const symSliceRes = await runCliSubprocess(["slice", "--symbol", "sample.ts::greetUser"], { cwd: cliB64Dir });
      assert.equal(symSliceRes.code, 0, symSliceRes.stderr);
      assert.match(symSliceRes.stdout, /const prefix = "hello"/);

      // 2. search --symbol / --enclosing and --json-b64
      const symSearchRes = await runCliSubprocess(["search", "--symbol", "greetUser", "--enclosing"], { cwd: cliB64Dir });
      assert.equal(symSearchRes.code, 0, symSearchRes.stderr);
      assert.match(symSearchRes.stdout, /sample\.ts/);

      const b64Payload = Buffer.from(
        JSON.stringify({ queries: [{ type: "text", pattern: "prefix" }] }),
        "utf8",
      ).toString("base64");
      const b64Res = await runCliSubprocess(["search", "--json-b64", b64Payload], { cwd: cliB64Dir });
      assert.equal(b64Res.code, 0, b64Res.stderr);
      assert.match(b64Res.stdout, /const prefix = "hello"/);

      // 3. inline edit --path --old --new
      const inlineEditRes = await runCliSubprocess(
        ["edit", "--path", "sample.ts", "--old", 'const prefix = "hello";', "--new", 'const prefix = "hi";', "--diff"],
        { cwd: cliB64Dir },
      );
      assert.equal(inlineEditRes.code, 0, inlineEditRes.stderr);
      assert.match(inlineEditRes.stdout, /Applied edits to 1 file/);
      assert.match(await fs.readFile(path.join(cliB64Dir, "sample.ts"), "utf8"), /const prefix = "hi";/);

      // 4. check --fail-fast
      const ffRes = await runCliSubprocess(
        [
          "check",
          "--fail-fast",
          "--concurrency",
          "1",
          `${JSON.stringify(process.execPath)} -e "process.exit(1)"`,
          `${JSON.stringify(process.execPath)} -e "console.log('SKIPPED_' + 'TAIL')"`,
        ],
        { cwd: cliB64Dir },
      );
      assert.equal(ffRes.code, 1);
      assert.match(ffRes.stdout, /skipped \(failFast\)/);
      assert.doesNotMatch(ffRes.stdout, /SKIPPED_TAIL/);

      // 5. shouldCliExitNonZero all-error vs mixed sections
      assert.equal(
        shouldCliExitNonZero("quick_outline", {
          isError: false,
          text: "## Outline: missing.ts\nERROR: File not found\n",
        }),
        true,
      );
      assert.equal(
        shouldCliExitNonZero("quick_outline", {
          isError: false,
          text: "## Outline: missing.ts\nERROR: File not found\n\n## Outline: ok.ts (1 lines)\nL1 [function] ok\n",
        }),
        false,
      );
      assert.equal(
        shouldCliExitNonZero("batch_search", {
          isError: false,
          text: "## Query 1 [git] log -1 --format=%s\nabc123 ERROR: benign commit subject\n",
        }),
        false,
      );

      // Missing symbol with apostrophe triggers exit code 1 & allSectionsFailed pre-truncation honors true
      const apoSlice = await runCliSubprocess(["slice", "--symbol", "sample.ts::o'brien"], {
        cwd: cliB64Dir,
      });
      assert.equal(apoSlice.code, 1);
      assert.match(apoSlice.stdout, /NOT FOUND/);

      assert.equal(
        shouldCliExitNonZero("read_slices", {
          isError: false,
          allSectionsFailed: true,
          text: "truncated output without full symbol line",
        }),
        true,
      );
    } finally {
      await fs.rm(cliB64Dir, { recursive: true, force: true });
    }
  });
});
