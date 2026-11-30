import path from "node:path";
import {
  analyzeClineSessions,
  analyzeCodeModeComparison,
  discoverClineSessions,
  formatCompareReport,
  formatMetricsReport,
} from "./benchmark-core.js";
import { getClineDataDir } from "./utils/profile.js";

function printHelp(): void {
  process.stdout.write(
    [
      "cline-fast offline session benchmark CLI",
      "",
      "Usage:",
      "  node dist/benchmark.mjs analyze --local [--recent N] [--since ISO] [--until ISO] [--model substr] [--split-usage] [--split-code-mode] [--json]",
      "  node dist/benchmark.mjs analyze <sessionPath...> [--split-usage] [--split-code-mode] [--json]",
      "  node dist/benchmark.mjs compare --before <path> --after <path> [--json]",
      "",
    ].join("\n"),
  );
}

function takeFlag(args: string[], idx: number, flag: string): string {
  const val = args[idx + 1];
  if (!val || val.startsWith("-")) {
    throw new Error(`Missing value after ${flag}`);
  }
  return val;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  let local = false;
  let recent: number | undefined;
  let sinceMs: number | undefined;
  let untilMs: number | undefined;
  let modelFilter: string | undefined;
  let splitUsage = false;
  let splitCodeMode = false;
  let json = false;
  let beforePath: string | undefined;
  let afterPath: string | undefined;
  let dataDir: string | undefined;
  const positionals: string[] = [];

  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--local") local = true;
    else if (a === "--split-usage") splitUsage = true;
    else if (a === "--split-code-mode") splitCodeMode = true;
    else if (a === "--json") json = true;
    else if (a === "--recent") {
      recent = Number.parseInt(takeFlag(args, i, a), 10);
      i++;
    } else if (a === "--since") {
      sinceMs = Date.parse(takeFlag(args, i, a));
      i++;
    } else if (a === "--until") {
      untilMs = Date.parse(takeFlag(args, i, a));
      i++;
    } else if (a === "--model") {
      modelFilter = takeFlag(args, i, a);
      i++;
    } else if (a === "--before") {
      beforePath = takeFlag(args, i, a);
      i++;
    } else if (a === "--after") {
      afterPath = takeFlag(args, i, a);
      i++;
    } else if (a === "--data-dir") {
      dataDir = takeFlag(args, i, a);
      i++;
    } else if (a === "-h" || a === "--help") {
      printHelp();
      return;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      positionals.push(a);
    }
  }

  const effectiveEnv = dataDir ? { ...process.env, CLINE_DATA_DIR: dataDir } : process.env;
  const hooksLogPath = path.join(getClineDataDir(effectiveEnv), "logs", "hooks.jsonl");

  if (cmd === "analyze") {
    const targets = local
      ? await discoverClineSessions(undefined, effectiveEnv)
      : positionals;
    if (targets.length === 0) {
      throw new Error(
        local
          ? `No Cline sessions found under ${path.join(getClineDataDir(effectiveEnv), "sessions")}`
          : "Pass --local or one or more session directories/message files.",
      );
    }
    const res = await analyzeClineSessions(targets, {
      recent,
      sinceMs: Number.isFinite(sinceMs) ? sinceMs : undefined,
      untilMs: Number.isFinite(untilMs) ? untilMs : undefined,
      modelFilter,
      hooksLogPath,
    });

    if (json) {
      if (splitCodeMode) {
        const cm = await analyzeCodeModeComparison(targets, {
          recent,
          sinceMs: Number.isFinite(sinceMs) ? sinceMs : undefined,
          untilMs: Number.isFinite(untilMs) ? untilMs : undefined,
          modelFilter,
          hooksLogPath,
        });
        process.stdout.write(`${JSON.stringify({ overall: res.overall, ...cm }, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${JSON.stringify(splitUsage ? res : res.overall, null, 2)}\n`);
      return;
    }
    process.stdout.write(`${formatMetricsReport("Cline Sessions (Overall)", res.overall)}\n`);
    if (splitUsage) {
      process.stdout.write(
        `\n${formatMetricsReport("Without cline-fast", res.withoutClineFast)}\n\n${formatMetricsReport("With cline-fast", res.withClineFast)}\n`,
      );
      if (res.withoutClineFast.sessions > 0 && res.withClineFast.sessions > 0) {
        process.stdout.write(
          `\n${formatCompareReport(res.withoutClineFast, res.withClineFast)}\n`,
        );
      }
    }
    if (splitCodeMode) {
      const cm = await analyzeCodeModeComparison(targets, {
        recent,
        sinceMs: Number.isFinite(sinceMs) ? sinceMs : undefined,
        untilMs: Number.isFinite(untilMs) ? untilMs : undefined,
        modelFilter,
        hooksLogPath,
      });
      process.stdout.write(
        `\n${formatMetricsReport("cline-fast Standard (without run_script)", cm.standardFast)}\n\n${formatMetricsReport("cline-fast With Code Mode (run_script)", cm.withCodeMode)}\n`,
      );
      if (cm.standardFast.sessions > 0 && cm.withCodeMode.sessions > 0) {
        process.stdout.write(
          `\n${formatCompareReport(cm.standardFast, cm.withCodeMode)}\n`,
        );
      }
    }
    return;
  }

  if (cmd === "compare") {
    if (!beforePath || !afterPath) {
      throw new Error("compare requires both --before <path> and --after <path>");
    }
    const [beforeRes, afterRes] = await Promise.all([
      analyzeClineSessions([beforePath], { hooksLogPath }),
      analyzeClineSessions([afterPath], { hooksLogPath }),
    ]);
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ before: beforeRes.overall, after: afterRes.overall }, null, 2)}\n`,
      );
      return;
    }
    process.stdout.write(
      `${formatMetricsReport("Before", beforeRes.overall)}\n\n${formatMetricsReport("After", afterRes.overall)}\n\n${formatCompareReport(beforeRes.overall, afterRes.overall)}\n`,
    );
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run with --help for usage.`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
