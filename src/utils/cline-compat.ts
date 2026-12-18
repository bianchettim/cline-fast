import {
  resolveEnabledTools,
  type ClineFastToolName,
  type ResolvedClineFastConfig,
} from "./profile.js";

export interface ClineToolDefinition {
  name: ClineFastToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  timeoutMs: number;
}

const MINIMAL_SCHEMA_STRIPPED_KEYWORDS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "multipleOf",
]);

/**
 * Recursively strips JSON Schema constraint keywords (minimum, maximum, minItems,
 * maxItems, etc.) for strict JSON Schema hosts and smaller local models while
 * preserving schema structure and property names (including properties literally
 * named "pattern"). Runtime validation inside every tool remains unchanged.
 */
export function sanitizeSchemaToMinimalSubset(
  node: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (MINIMAL_SCHEMA_STRIPPED_KEYWORDS.has(key)) continue;
    if (
      key === "properties" &&
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(
        value as Record<string, unknown>,
      )) {
        props[propName] =
          propSchema !== null &&
          typeof propSchema === "object" &&
          !Array.isArray(propSchema)
            ? sanitizeSchemaToMinimalSubset(propSchema as Record<string, unknown>)
            : propSchema;
      }
      out.properties = props;
    } else if (
      key === "items" &&
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      out.items = sanitizeSchemaToMinimalSubset(value as Record<string, unknown>);
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        item !== null && typeof item === "object" && !Array.isArray(item)
          ? sanitizeSchemaToMinimalSubset(item as Record<string, unknown>)
          : item,
      );
    } else if (value !== null && typeof value === "object") {
      out[key] = sanitizeSchemaToMinimalSubset(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function buildToolDefinitions(opts: {
  mode: "plugin" | "mcp";
  profile: ResolvedClineFastConfig;
  tools?: ReadonlySet<ClineFastToolName>;
}): ClineToolDefinition[] {
  const { mode, profile } = opts;
  const selected = opts.tools ?? profile.tools;
  const budgetSec = mode === "plugin" ? profile.pluginBudgetSec : profile.mcpBudgetSec;
  const maxBytes = profile.maxBytes;
  const defaultMaxChars = Math.min(8_500, Math.max(1_500, maxBytes - 300));
  const cwdNote =
    mode === "plugin"
      ? "cwd optional (defaults to session workspace)."
      : "Pass absolute cwd if host omits MCP roots/list.";

  const rawDefs: ClineToolDefinition[] = [
    {
      name: "batch_search",
      timeoutMs: 65_000,
      description: `PREFERRED over search_codebase and shell grep/rg/find/ls/git: run up to 20 parallel queries in 1 call (text, regex, symbol, related, glob, fuzzy paths, read-only git; enclosing:true for fn/class scope; skips lockfiles/*.min.*/*.map). ${cwdNote} Output <= ${maxBytes}B UTF-8.`,
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          queries: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  enum: ["text", "regex", "symbol", "related", "glob", "fuzzy", "git"],
                },
                pattern: { type: "string" },
                path: { type: "string" },
                cwd: { type: "string" },
                glob: { type: "string" },
                multiline: { type: "boolean" },
                enclosing: { type: "boolean" },
                outputMode: {
                  type: "string",
                  enum: ["content", "files_with_matches", "count"],
                },
                fileType: { type: "string" },
                sortBy: { type: "string", enum: ["path", "mtime"] },
                caseSensitive: { type: "boolean" },
                contextLines: { type: "integer", minimum: 0, maximum: 20 },
                maxResults: { type: "integer", minimum: 1, maximum: 200 },
              },
              required: ["type", "pattern"],
            },
          },
          maxChars: { type: "integer", minimum: 500, maximum: maxBytes },
        },
        required: ["queries"],
      },
    },
    {
      name: "apply_edits",
      timeoutMs: (budgetSec + 10) * 1000,
      description: `PREFERRED over repeated editor calls: atomic multi-hunk/multi-file edits (1-50 files) + optional shell verify (<= ${budgetSec}s). Omit line bounds on unique targets (<=50-line drifts auto-recover); 1-based bounds or replaceAll. Nonempty hunks XOR full-file create (overwrite replaces). bestEffort=true commits valid files; diff=true shows +-2 lines. ${cwdNote}`,
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          edits: {
            type: "array",
            minItems: 1,
            maxItems: 50,
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                hunks: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      target: { type: "string" },
                      replacement: { type: "string" },
                      startLine: { type: "integer", minimum: 1 },
                      endLine: { type: "integer", minimum: 1 },
                      replaceAll: { type: "boolean" },
                    },
                    required: ["target", "replacement"],
                  },
                },
                create: { type: "string" },
                overwrite: { type: "boolean" },
              },
              required: ["path"],
            },
          },
          dryRun: { type: "boolean" },
          bestEffort: { type: "boolean" },
          diff: { type: "boolean" },
          verify: { type: "string" },
          verifyTimeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: budgetSec,
          },
          maxVerifyChars: {
            type: "integer",
            minimum: 300,
            maximum: Math.max(1_000, maxBytes - 800),
          },
        },
        required: ["edits"],
      },
    },
    {
      name: "quick_outline",
      timeoutMs: 30_000,
      description: `PREFERRED over shell grep "def "/"function" or full read_files on files >300 lines: extract symbol/section [startLine, endLine] maps or signatures-only skeleton (mode="skeleton") across files (prefer 5-8 medium/large, max 40) before read_files/read_slices. ${cwdNote} Default maxChars=${defaultMaxChars}.`,
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          paths: {
            type: "array",
            minItems: 1,
            maxItems: 40,
            items: { type: "string" },
          },
          mode: { type: "string", enum: ["outline", "skeleton"] },
          maxChars: { type: "integer", minimum: 1000, maximum: maxBytes },
        },
        required: ["paths"],
      },
    },
    {
      name: "read_slices",
      timeoutMs: 30_000,
      description: `Batch symbol outlines (prefer 5-8, max 40), direct symbol bodies (symbols: 'path::sym1,Cls.m'), plus small <=120-line slices (lineRanges: 'path:start-end,s2-e2'). For >150 known lines, use built-in read_files(start_line, end_line). ${cwdNote}`,
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          outlines: {
            type: "array",
            maxItems: 40,
            items: { type: "string" },
          },
          symbols: {
            type: "array",
            maxItems: 30,
            items: { type: "string" },
          },
          slices: {
            type: "array",
            maxItems: 30,
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                ranges: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "array",
                    minItems: 2,
                    maxItems: 2,
                    items: { type: "integer", minimum: 1 },
                  },
                },
              },
              required: ["path", "ranges"],
            },
          },
          lineRanges: {
            type: "array",
            maxItems: 30,
            items: { type: "string" },
          },
          maxChars: { type: "integer", minimum: 1000, maximum: maxBytes },
        },
      },
    },
    {
      name: "run_checks",
      timeoutMs: (budgetSec + 10) * 1000,
      description: `PREFERRED over run_commands for >=2 independent build/lint/test/diagnostic/SSH commands OR any command >25s (built-in run_commands has a fixed 30s timeout and ignores timeoutSec): run up to 12 commands concurrently (shared ${budgetSec}s budget, integer timeoutSec, CI=1 default). 'compact' (default) folds failures; 'full' keeps stdout; failFast stops on first failure. ${cwdNote}`,
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          commands: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                command: { type: "string" },
                cwd: { type: "string" },
                timeoutSec: {
                  type: "integer",
                  minimum: 1,
                  maximum: budgetSec,
                },
              },
              required: ["command"],
            },
          },
          concurrency: { type: "integer", minimum: 1, maximum: 8 },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: budgetSec,
          },
          outputMode: { type: "string", enum: ["compact", "full"] },
          failFast: { type: "boolean" },
          maxChars: { type: "integer", minimum: 500, maximum: maxBytes },
        },
        required: ["commands"],
      },
    },
    {
      name: "run_script",
      timeoutMs: (Math.min(budgetSec, 120) + 10) * 1000,
      description: `PREFERRED for multi-step workflows (search -> filter -> readLines/readSpill -> edit/check) instead of 3+ serial turns: execute 1 async JS snippet with fast.* workspace API. ${cwdNote} Output <= ${maxBytes}B UTF-8.`,
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          code: { type: "string" },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: Math.min(budgetSec, 120),
          },
          maxChars: { type: "integer", minimum: 500, maximum: maxBytes },
        },
        required: ["code"],
      },
    },
  ];

  const activeSet = resolveEnabledTools(profile, selected);
  return rawDefs
    .filter((def) => activeSet.has(def.name))
    .map((def) =>
      profile.schemaCompat === "minimal"
        ? { ...def, inputSchema: sanitizeSchemaToMinimalSubset(def.inputSchema) }
        : def,
    );
}
