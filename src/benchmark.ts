import { promises as fs } from "node:fs";
import path from "node:path";
import {
  analyzeClineSessions,
  analyzeCodeModeComparison,
  discoverClineSessions,
  formatCompareReport,
  formatMetricsReport,
} from "./benchmark-core.js";
import {
  MAX_DAYS_VALUE,
  hasUnsafeControlChars,
  parsePositiveInt,
  parseTimeFilter,
} from "./utils/benchmark-cli-helpers.js";
import { getClineDataDir } from "./utils/profile.js";

function printHelp(): void {
  process.stdout.write(
    [
      "cline-fast offline session benchmark CLI",
      "",
      "Usage:",
      "  node dist/benchmark.mjs analyze --local [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--model <substr>] [--data-dir <dir>] [--split-usage] [--split-code-mode] [--json]",
      "  node dist/benchmark.mjs analyze <sessionPath...> [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--model <substr>] [--split-usage] [--split-code-mode] [--json]",
      "  node dist/benchmark.mjs compare --before <path> --after <path> [--json]",
      "",
      "Time filters:",
      "  --since / --until  ISO-8601 date/timestamp (e.g. 2026-11-19) or relative window (7d, 24h, 30m, 2w, today, yesterday, now)",
      `  --days <N>         Analyze sessions from the last N days (1..${MAX_DAYS_VALUE}; cannot combine with --since)`,
      "",
    ].join("\n"),
  );
}

async function assertPathsExist(paths: string[]): Promise<void> {
  for (const p of paths) {
    try {
      await fs.stat(path.resolve(p));
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : "";
      if (code === "EACCES" || code === "EPERM") {
        throw new Error(
          `permission denied (${code}) accessing path: ${p} — check agent/OS sandbox read access to the Cline sessions directory or run outside sandbox`,
        );
      }
      throw new Error(`path does not exist: ${p}`);
    }
  }
}

function parseTimeOption(
  flagName: "--since" | "--until",
  raw: string | undefined,
  fromEquals: boolean,
  endOfDayIfDateOnly: boolean,
  nowMs: number,
): number {
  if (raw === undefined || (!fromEquals && raw.startsWith("-"))) {
    throw new Error(
      `${flagName} requires a value (ISO-8601 date/timestamp or relative window like 7d, 24h, today, yesterday)`,
    );
  }
  const parsed = parseTimeFilter(raw, { endOfDayIfDateOnly, nowMs });
  if (parsed === null) {
    throw new Error(
      `${flagName} must be a valid ISO-8601 date/timestamp or relative window (e.g. 2026-11-19, 7d, 24h, 30m, 2w, today, yesterday, now)`,
    );
  }
  return parsed;
}

function takeValueFlag(
  args: string[],
  index: number,
  flagName: string,
): { value: string; nextIndex: number; fromEquals: boolean } {
  const token = args[index]!;
  const prefix = `${flagName}=`;
  if (token.startsWith(prefix)) {
    return {
      value: token.slice(prefix.length),
      nextIndex: index,
      fromEquals: true,
    };
  }
  const next = args[index + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new Error(`Missing value after ${flagName}`);
  }
  return { value: next, nextIndex: index + 1, fromEquals: false };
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
  let days: number | undefined;
  let hasSince = false;
  let hasDays = false;
  let modelFilter: string | undefined;
  let splitUsage = false;
  let splitCodeMode = false;
  let json = false;
  let beforePath: string | undefined;
  let afterPath: string | undefined;
  let dataDir: string | undefined;
  const positionals: string[] = [];
  const nowMs = Date.now();
  let afterDoubleDash = false;

  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a === "--local") {
      local = true;
    } else if (!afterDoubleDash && a === "--split-usage") {
      splitUsage = true;
    } else if (!afterDoubleDash && a === "--split-code-mode") {
      splitCodeMode = true;
    } else if (!afterDoubleDash && a === "--json") {
      json = true;
    } else if (!afterDoubleDash && (a === "--recent" || a.startsWith("--recent="))) {
      const taken = takeValueFlag(args, i, "--recent");
      const parsed = parsePositiveInt(taken.value);
      if (parsed === null) {
        throw new Error("--recent must be a positive integer");
      }
      recent = parsed;
      i = taken.nextIndex;
    } else if (!afterDoubleDash && (a === "--since" || a.startsWith("--since="))) {
      const fromEquals = a.startsWith("--since=");
      const nextIdx = fromEquals ? i : i + 1;
      const raw = fromEquals ? a.slice("--since=".length) : args[nextIdx];
      sinceMs = parseTimeOption("--since", raw, fromEquals, false, nowMs);
      hasSince = true;
      i = nextIdx;
    } else if (!afterDoubleDash && (a === "--until" || a.startsWith("--until="))) {
      const fromEquals = a.startsWith("--until=");
      const nextIdx = fromEquals ? i : i + 1;
      const raw = fromEquals ? a.slice("--until=".length) : args[nextIdx];
      untilMs = parseTimeOption("--until", raw, fromEquals, true, nowMs);
      i = nextIdx;
    } else if (!afterDoubleDash && (a === "--days" || a.startsWith("--days="))) {
      const fromEquals = a.startsWith("--days=");
      const nextIdx = fromEquals ? i : i + 1;
      const raw = fromEquals ? a.slice("--days=".length) : args[nextIdx];
      const parsed = raw !== undefined ? parsePositiveInt(raw, MAX_DAYS_VALUE) : null;
      if (parsed === null) {
        throw new Error(`--days must be a positive integer between 1 and ${MAX_DAYS_VALUE}`);
      }
      days = parsed;
      hasDays = true;
      i = nextIdx;
    } else if (!afterDoubleDash && (a === "--model" || a.startsWith("--model="))) {
      const taken = takeValueFlag(args, i, "--model");
      modelFilter = taken.value;
      i = taken.nextIndex;
    } else if (!afterDoubleDash && (a === "--before" || a.startsWith("--before="))) {
      const taken = takeValueFlag(args, i, "--before");
      beforePath = taken.value;
      i = taken.nextIndex;
    } else if (!afterDoubleDash && (a === "--after" || a.startsWith("--after="))) {
      const taken = takeValueFlag(args, i, "--after");
      afterPath = taken.value;
      i = taken.nextIndex;
    } else if (!afterDoubleDash && (a === "--data-dir" || a.startsWith("--data-dir="))) {
      const taken = takeValueFlag(args, i, "--data-dir");
      if (hasUnsafeControlChars(taken.value)) {
        throw new Error("--data-dir contains invalid control characters");
      }
      dataDir = taken.value;
      i = taken.nextIndex;
    } else if (!afterDoubleDash && (a === "-h" || a === "--help")) {
      printHelp();
      return;
    } else if (!afterDoubleDash && a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      positionals.push(a);
    }
  }

  if (hasDays && hasSince) {
    throw new Error("--days cannot be combined with --since");
  }
  const effectiveSinceMs = days !== undefined ? nowMs - days * 86_400_000 : sinceMs;
  if (
    effectiveSinceMs !== undefined &&
    untilMs !== undefined &&
    effectiveSinceMs > untilMs
  ) {
    throw new Error(
      hasDays
        ? "--days window starts after --until"
        : "--since must be earlier than or equal to --until",
    );
  }

  const effectiveEnv = dataDir ? { ...process.env, CLINE_DATA_DIR: dataDir } : process.env;
  const hooksLogPath = path.join(getClineDataDir(effectiveEnv), "logs", "hooks.jsonl");

  if (cmd === "analyze") {
    if (beforePath || afterPath) {
      throw new Error("--before and --after are only supported with 'compare'.");
    }
    if (!local && positionals.length === 0) {
      throw new Error("Pass --local or one or more session directories/message files.");
    }
    if (!local) {
      await assertPathsExist(positionals);
    }
    const targets = local
      ? await discoverClineSessions(undefined, effectiveEnv)
      : positionals;
    if (targets.length === 0) {
      throw new Error(
        `No Cline sessions found under ${path.join(getClineDataDir(effectiveEnv), "sessions")}`,
      );
    }
    const res = await analyzeClineSessions(targets, {
      recent,
      sinceMs: effectiveSinceMs,
      untilMs,
      modelFilter,
      hooksLogPath,
    });

    if (json) {
      if (splitCodeMode) {
        const cm = await analyzeCodeModeComparison(targets, {
          recent,
          sinceMs: effectiveSinceMs,
          untilMs,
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
        sinceMs: effectiveSinceMs,
        untilMs,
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
    if (local || splitUsage || splitCodeMode || positionals.length > 0) {
      throw new Error("compare only accepts --before <path> and --after <path> (plus time/model filters and --json).");
    }
    if (!beforePath || !afterPath) {
      throw new Error("compare requires both --before <path> and --after <path>");
    }
    await assertPathsExist([beforePath, afterPath]);
    const compareOpts = {
      recent,
      sinceMs: effectiveSinceMs,
      untilMs,
      modelFilter,
      hooksLogPath,
    };
    const [beforeRes, afterRes] = await Promise.all([
      analyzeClineSessions([beforePath], compareOpts),
      analyzeClineSessions([afterPath], compareOpts),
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
