import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpStdioServer } from "./protocol/mcp.js";
import { runApplyEdits, type ApplyEditsInput } from "./tools/apply-edits.js";
import { runBatchSearch, type BatchSearchInput } from "./tools/batch-search.js";
import { runScript, type RunScriptInput } from "./tools/code-mode.js";
import {
  runQuickOutline,
  runReadSlices,
  type QuickOutlineInput,
  type ReadSlicesInput,
} from "./tools/read-slices.js";
import { runChecks, type RunChecksInput } from "./tools/run-checks.js";
import { buildToolDefinitions } from "./utils/cline-compat.js";
import {
  detectNonWorkspaceCwd,
  inferCwdFromAllAbsoluteToolArgs,
} from "./utils/mcp-cwd.js";
import {
  ALL_TOOLS,
  normalizeProvidedTools,
  parseContextProfile,
  parseSchemaCompatMode,
  parseToolFilter,
  parseToolProfile,
  resolveClineFastConfigSync,
  type ClineFastProfileName,
  type ClineFastToolName,
  type SchemaCompatMode,
  type ToolProfileName,
} from "./utils/profile.js";

const SERVER_VERSION = "0.4.0";
const DEFAULT_PLUGIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const ALL_MCP_TOOLS = ALL_TOOLS;
export type ClineFastMcpToolName = ClineFastToolName;

export interface ClineFastServerOptions {
  env?: NodeJS.ProcessEnv;
  profile?: ClineFastProfileName;
  contextProfile?: ClineFastProfileName;
  toolProfile?: ToolProfileName;
  schemaCompat?: SchemaCompatMode;
  maxBytes?: number;
  processCwd?: () => string;
  pluginRoot?: string;
  codeMode?: boolean;
  tools?: readonly ClineFastToolName[] | ReadonlySet<ClineFastToolName>;
}

type ParsedServerCliArgs =
  | { ok: true; help: true }
  | {
      ok: true;
      help: false;
      profile?: ClineFastProfileName;
      contextProfile?: ClineFastProfileName;
      toolProfile?: ToolProfileName;
      schemaCompat?: SchemaCompatMode;
      maxBytes?: number;
      codeMode?: boolean;
      tools?: Set<ClineFastToolName>;
    }
  | { ok: false; error: string };

export function parseMcpServerCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedServerCliArgs {
  let profile: ClineFastProfileName | undefined;
  let contextProfile: ClineFastProfileName | undefined;
  let toolProfile: ToolProfileName | undefined;
  let explicitCliTools = false;
  let schemaCompat: SchemaCompatMode | undefined;
  let maxBytes: number | undefined;
  let codeMode: boolean | undefined;
  let tools: Set<ClineFastToolName> | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      return { ok: true, help: true };
    }
    if (arg === "--context-profile" || arg.startsWith("--context-profile=")) {
      const rawValue = arg.startsWith("--context-profile=")
        ? arg.slice("--context-profile=".length)
        : argv[++i];
      const parsed = parseContextProfile(rawValue);
      if (!parsed) {
        return {
          ok: false,
          error: `Invalid --context-profile value ${JSON.stringify(rawValue)} (expected: ollama-64k | ollama-96k | standard).`,
        };
      }
      contextProfile = parsed;
      profile = parsed;
      continue;
    }
    if (arg === "--profile" || arg.startsWith("--profile=")) {
      const rawValue = arg.startsWith("--profile=")
        ? arg.slice("--profile=".length)
        : argv[++i];
      const parsedTool = parseToolProfile(rawValue);
      if (parsedTool) {
        toolProfile = parsedTool;
        continue;
      }
      const parsedContext = parseContextProfile(rawValue);
      if (parsedContext) {
        contextProfile = parsedContext;
        profile = parsedContext;
        continue;
      }
      return {
        ok: false,
        error: `Invalid --profile value ${JSON.stringify(rawValue)} (expected: full | readonly | minimal, or context profile ollama-64k | ollama-96k | standard).`,
      };
    }
    if (arg === "--max-bytes" || arg.startsWith("--max-bytes=")) {
      const rawValue = arg.startsWith("--max-bytes=")
        ? arg.slice("--max-bytes=".length)
        : argv[++i];
      const n = rawValue !== undefined ? Number(rawValue) : NaN;
      if (!Number.isFinite(n) || n < 1_000 || n > 32_000) {
        return {
          ok: false,
          error: `Invalid --max-bytes value ${JSON.stringify(rawValue)} (expected integer 1000..32000).`,
        };
      }
      maxBytes = Math.trunc(n);
      continue;
    }
    if (arg === "--tools" || arg.startsWith("--tools=")) {
      let rawTools: string;
      if (arg.startsWith("--tools=")) {
        rawTools = arg.slice("--tools=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) {
          return {
            ok: false,
            error: `Missing value after --tools. Valid tools: ${ALL_TOOLS.join(", ")}.`,
          };
        }
        rawTools = next;
        i++;
      }
      try {
        tools = parseToolFilter(rawTools, "--tools");
        explicitCliTools = true;
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      continue;
    }
    if (arg === "--schema-compat" || arg.startsWith("--schema-compat=")) {
      const rawValue = arg.startsWith("--schema-compat=")
        ? arg.slice("--schema-compat=".length)
        : argv[++i];
      if (rawValue === undefined || !rawValue.trim()) {
        return {
          ok: false,
          error: "Missing value for --schema-compat (expected: standard | minimal).",
        };
      }
      const parsed = parseSchemaCompatMode(rawValue);
      if (!parsed) {
        return {
          ok: false,
          error: `Invalid --schema-compat value ${JSON.stringify(rawValue)} (expected: standard | minimal).`,
        };
      }
      schemaCompat = parsed;
      continue;
    }
    if (arg === "--code-mode") {
      codeMode = true;
      continue;
    }
    if (arg === "--no-code-mode") {
      codeMode = false;
      continue;
    }
    return {
      ok: false,
      error: `Unknown argument ${JSON.stringify(arg)}. Run with --help for usage.`,
    };
  }

  if (toolProfile !== undefined && explicitCliTools) {
    return {
      ok: false,
      error: "Cannot combine --profile and --tools; specify one or the other.",
    };
  }

  if (tools === undefined) {
    const envTools = env.CLINE_FAST_TOOLS?.trim();
    if (envTools) {
      try {
        tools = parseToolFilter(envTools, "CLINE_FAST_TOOLS");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  return {
    ok: true,
    help: false,
    profile,
    contextProfile,
    toolProfile,
    schemaCompat,
    maxBytes,
    codeMode,
    tools,
  };
}

export function printMcpServerHelp(): void {
  process.stdout.write(
    [
      "cline-fast MCP stdio server",
      "",
      "Usage:",
      "  cline-fast-mcp [--context-profile <ollama-64k|ollama-96k|standard>] [--profile <full|readonly|minimal>] [--tools <list>] [--schema-compat <standard|minimal>] [--max-bytes <N>] [--code-mode]",
      "  cline-fast-mcp --cli <search|outline|slice|edit|check|script> [args...]",
      "",
      "Options:",
      "  --context-profile <name>       Context/budget preset (ollama-64k | ollama-96k | standard; env: CLINE_FAST_CONTEXT_PROFILE)",
      "  --profile <preset>             Tool preset (full | readonly | minimal; env: CLINE_FAST_PROFILE; also accepts legacy context profiles)",
      `  --tools <list>                 Comma-separated subset (${ALL_TOOLS.join(", ")}; env: CLINE_FAST_TOOLS)`,
      "  --schema-compat <mode>         Schema subset (standard | minimal; env: CLINE_FAST_SCHEMA_COMPAT)",
      "  --max-bytes <N>                Inline UTF-8 output ceiling (1000..32000; env: CLINE_FAST_MAX_BYTES)",
      "  --code-mode | --no-code-mode   Enable or disable the opt-in run_script Code Mode tool (env: CLINE_FAST_CODE_MODE)",
      "  -h, --help                     Show this help message",
      "",
    ].join("\n"),
  );
}

function canonicalizeDir(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isSameOrSubdir(candidate: string, root: string): boolean {
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  const normCandidate = caseInsensitive ? candidate.toLowerCase() : candidate;
  const normRoot = caseInsensitive ? root.toLowerCase() : root;
  const rel = path.relative(normRoot, normCandidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function isInstalledPluginPath(dirPath: string): boolean {
  const posix = dirPath.replace(/\\/g, "/");
  return /(?:^|\/)(?:\.cline\/plugins|\.agents\/plugins|Documents\/Cline\/Plugins)\/[^/]+(?:\/|$)/i.test(
    posix,
  );
}

function detectPluginInstallCwd(
  env: NodeJS.ProcessEnv,
  currentCwd: string,
  scriptPluginRoot: string,
): string | null {
  const canonCwd = canonicalizeDir(currentCwd);
  for (const envRoot of [env.CLINE_PLUGIN_ROOT, env.PLUGIN_ROOT]) {
    if (typeof envRoot === "string" && envRoot.trim()) {
      const canonEnvRoot = canonicalizeDir(envRoot.trim());
      if (isSameOrSubdir(canonCwd, canonEnvRoot)) {
        return envRoot.trim();
      }
    }
  }
  const canonScriptRoot = canonicalizeDir(scriptPluginRoot);
  if (isSameOrSubdir(canonCwd, canonScriptRoot)) {
    const isRuntimeOnlyInstall =
      fs.existsSync(path.join(canonScriptRoot, "package.json")) &&
      !fs.existsSync(path.join(canonScriptRoot, "src", "mcp-server.ts"));
    if (isInstalledPluginPath(canonScriptRoot) || isRuntimeOnlyInstall) {
      return scriptPluginRoot;
    }
  }
  return null;
}

export function createClineFastServer(
  options: ClineFastServerOptions = {},
): McpStdioServer {
  const env = options.env ?? process.env;
  const getProcessCwd = options.processCwd ?? (() => process.cwd());
  const scriptPluginRoot = options.pluginRoot ?? DEFAULT_PLUGIN_ROOT;

  const effectiveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(options.contextProfile ?? options.profile
      ? { CLINE_FAST_CONTEXT_PROFILE: options.contextProfile ?? options.profile }
      : {}),
    ...(options.toolProfile ? { CLINE_FAST_TOOL_PROFILE: options.toolProfile } : {}),
    ...(options.schemaCompat ? { CLINE_FAST_SCHEMA_COMPAT: options.schemaCompat } : {}),
    ...(options.maxBytes !== undefined ? { CLINE_FAST_MAX_BYTES: String(options.maxBytes) } : {}),
    ...(options.codeMode !== undefined
      ? { CLINE_FAST_CODE_MODE: options.codeMode ? "true" : "false" }
      : {}),
  };

  const selectedTools =
    options.tools !== undefined ? normalizeProvidedTools(options.tools) : undefined;

  let defaultCwd: string | undefined;

  const getActiveConfig = () => resolveClineFastConfigSync(defaultCwd, effectiveEnv);

  const resolveToolArgs = <T extends { cwd?: string }>(
    toolName: ClineFastToolName,
    args: Record<string, unknown>,
  ): { ok: true; value: T } | { ok: false; error: string } => {
    if (args.cwd !== undefined && args.cwd !== null && typeof args.cwd !== "string") {
      return {
        ok: false,
        error: `Error: 'cwd' must be a string path (received ${Array.isArray(args.cwd) ? "array" : typeof args.cwd}).`,
      };
    }
    const rawCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
    const isHomePath =
      rawCwd === "~" || rawCwd.startsWith("~/") || rawCwd.startsWith("~\\");
    if (!rawCwd) {
      if (defaultCwd) {
        return {
          ok: true,
          value: { ...args, cwd: defaultCwd } as unknown as T,
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot,
      );
      if (pluginFallbackDir) {
        const inferred = inferCwdFromAllAbsoluteToolArgs(toolName, args, process.platform, env);
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred } as unknown as T,
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). Pass the active workspace root explicitly in 'cwd'.`,
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        const inferred = inferCwdFromAllAbsoluteToolArgs(toolName, args, process.platform, env);
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred } as unknown as T,
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. Pass the active workspace root explicitly in 'cwd'.`,
        };
      }
      return {
        ok: true,
        value: { ...args, cwd: undefined } as unknown as T,
      };
    }
    if (!path.isAbsolute(rawCwd) && !isHomePath) {
      if (defaultCwd) {
        return {
          ok: true,
          value: { ...args, cwd: path.resolve(defaultCwd, rawCwd) } as unknown as T,
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot,
      );
      if (pluginFallbackDir) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). Received relative cwd: ${JSON.stringify(rawCwd)}.`,
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. Received relative cwd: ${JSON.stringify(rawCwd)}.`,
        };
      }
    }
    return { ok: true, value: { ...args, cwd: rawCwd } as unknown as T };
  };

  const server = new McpStdioServer({
    name: "cline-fast",
    version: SERVER_VERSION,
    shouldRequestRoots: (_toolName, args) => {
      const rawCwd = args.cwd;
      if (rawCwd !== undefined && rawCwd !== null && typeof rawCwd !== "string") {
        return false;
      }
      if (typeof rawCwd !== "string" || !rawCwd.trim()) return true;
      const trimmed = rawCwd.trim();
      const isHome =
        trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\");
      return !path.isAbsolute(trimmed) && !isHome;
    },
    onWorkspaceRoots: (paths) => {
      defaultCwd = undefined;
      for (const candidate of paths) {
        try {
          if (fs.statSync(candidate).isDirectory()) {
            defaultCwd = candidate;
            return;
          }
        } catch {
          // Ignore nonexistent root paths
        }
      }
    },
  });

  const initialDefs = buildToolDefinitions({
    mode: "mcp",
    profile: getActiveConfig(),
    tools: selectedTools,
  });

  for (const initialDef of initialDefs) {
    server.registerTool(
      () => {
        const defs = buildToolDefinitions({
          mode: "mcp",
          profile: getActiveConfig(),
          tools: selectedTools,
        });
        const match = defs.find((d) => d.name === initialDef.name) ?? initialDef;
        return {
          name: match.name,
          description: match.description,
          inputSchema: match.inputSchema,
        };
      },
      async (args) => {
        const resolved = resolveToolArgs<Record<string, unknown>>(initialDef.name, args);
        if (!resolved.ok) return { text: resolved.error, isError: true };
        const cfg = getActiveConfig();

        if (initialDef.name === "batch_search") {
          return runBatchSearch(resolved.value as unknown as BatchSearchInput, {
            maxBytes: cfg.maxBytes,
          });
        }
        if (initialDef.name === "apply_edits") {
          return runApplyEdits(resolved.value as unknown as ApplyEditsInput, {
            maxBytes: cfg.maxBytes,
            budgetSec: cfg.mcpBudgetSec,
          });
        }
        if (initialDef.name === "read_slices") {
          return runReadSlices(resolved.value as unknown as ReadSlicesInput, {
            maxBytes: cfg.maxBytes,
          });
        }
        if (initialDef.name === "quick_outline") {
          return runQuickOutline(resolved.value as unknown as QuickOutlineInput, {
            maxBytes: cfg.maxBytes,
          });
        }
        if (initialDef.name === "run_script") {
          return runScript(resolved.value as unknown as RunScriptInput, {
            maxBytes: cfg.maxBytes,
            budgetSec: Math.min(cfg.mcpBudgetSec, 120),
            env,
          });
        }
        return runChecks(
          resolved.value as unknown as RunChecksInput,
          cfg.mcpBudgetSec * 1000,
          { maxBytes: cfg.maxBytes },
        );
      },
    );
  }

  return server;
}
