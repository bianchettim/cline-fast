import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const testDir = path.join(rootDir, "test");
const tmpDir = path.join(rootDir, ".tmp");
const tmpOutDir = path.join(tmpDir, "tests");

const entries = (await fs.readdir(testDir))
  .filter((f) => f.endsWith(".test.ts"))
  .sort();

if (entries.length === 0) {
  console.error("No test files found in test/");
  process.exit(1);
}

const outFiles = [];
for (const file of entries) {
  const outFile = path.join(tmpOutDir, file.replace(/\.ts$/, ".mjs"));
  await build({
    entryPoints: [path.join(testDir, file)],
    outfile: outFile,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    sourcemap: "inline",
  });
  outFiles.push(outFile);
}

const envConcurrency = Number.parseInt(process.env.CLINE_FAST_TEST_CONCURRENCY ?? "", 10);
const concurrencyArgs = Number.isInteger(envConcurrency) && envConcurrency > 0
  ? [`--test-concurrency=${envConcurrency}`]
  : os.availableParallelism() <= 4
    ? ["--test-concurrency=1"]
    : !process.env.CI && process.platform === "win32"
      ? ["--test-concurrency=2"]
      : [];

const testArgs = ["--test", ...concurrencyArgs, ...outFiles];

// Run hermetically with an isolated temp HOME so user Cline configs, git settings,
// or CLINE_FAST_* / AGY_FAST_* env variables cannot influence tests.
const DROPPED_ENV = new RegExp(
  `^(?:${[
    "CLINE_FAST_.*",
    "AGY_FAST_.*",
    "CLINE_MCP_SETTINGS_PATH",
    "CLINE_DATA_DIR",
    "CLINE_PLUGIN_ROOT|PLUGIN_ROOT",
    "NODE_USE_ENV_PROXY",
    "HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|XDG_CONFIG_HOME",
    "GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM|PARAMETERS|COUNT|KEY_.*|VALUE_.*)",
    "GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX)",
  ].join("|")})$`,
  "i",
);

const testHome = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fast-test-home-"));
let status = 1;
try {
  await fs.writeFile(path.join(testHome, ".gitconfig"), "[safe]\n\tdirectory = *\n", "utf8");
  const testEnv = { ...process.env };
  for (const key of Object.keys(testEnv)) {
    if (DROPPED_ENV.test(key)) delete testEnv[key];
  }
  testEnv.HOME = testHome;
  testEnv.USERPROFILE = testHome;
  testEnv.GIT_CONFIG_NOSYSTEM = "1";
  if (process.platform === "win32") {
    const drive = path.parse(testHome).root.replace(/[\\/]+$/, "");
    testEnv.HOMEDRIVE = drive;
    testEnv.HOMEPATH = testHome.slice(drive.length);
  }
  const res = spawnSync(process.execPath, testArgs, {
    cwd: rootDir,
    env: testEnv,
    stdio: "inherit",
  });
  status = res.status ?? 1;
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
  await fs.rm(testHome, { recursive: true, force: true });
}

process.exit(status);
