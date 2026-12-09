import { promises as fs } from "node:fs";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";

export const CORE_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
] as const;

export const ALL_TOOLS = [
  ...CORE_TOOLS,
  "run_script",
] as const;

export type ClineFastToolName = (typeof ALL_TOOLS)[number];
const ALL_TOOL_SET = new Set<string>(ALL_TOOLS);

export type ClineFastProfileName = "ollama-64k" | "ollama-96k" | "standard";
export type ContextProfileName = ClineFastProfileName;
export type ToolProfileName = "full" | "readonly" | "minimal";
export type SchemaCompatMode = "standard" | "minimal";

export const TOOL_PROFILES: Record<ToolProfileName, readonly ClineFastToolName[]> = {
  full: [...CORE_TOOLS],
  readonly: ["batch_search", "quick_outline", "read_slices"],
  minimal: ["batch_search", "apply_edits", "run_checks"],
};

export interface ProfileDefaults {
  profile: ClineFastProfileName;
  contextProfile: ClineFastProfileName;
  toolProfile: ToolProfileName;
  maxBytes: number;
  maxSnapshotBytes: number;
  schemaCompat: SchemaCompatMode;
  compactRules: boolean;
  includeOllamaGuidance: boolean;
  pluginBudgetSec: number;
  mcpBudgetSec: number;
  snapshotEnabled: boolean;
  codeMode: boolean;
}

export const PROFILE_DEFAULTS: Record<ClineFastProfileName, ProfileDefaults> = {
  "ollama-64k": {
    profile: "ollama-64k",
    contextProfile: "ollama-64k",
    toolProfile: "full",
    maxBytes: 8_000,
    maxSnapshotBytes: 1_200,
    schemaCompat: "minimal",
    compactRules: true,
    includeOllamaGuidance: true,
    pluginBudgetSec: 150,
    mcpBudgetSec: 50,
    snapshotEnabled: true,
    codeMode: false,
  },
  "ollama-96k": {
    profile: "ollama-96k",
    contextProfile: "ollama-96k",
    toolProfile: "full",
    maxBytes: 12_000,
    maxSnapshotBytes: 1_400,
    schemaCompat: "minimal",
    compactRules: true,
    includeOllamaGuidance: true,
    pluginBudgetSec: 150,
    mcpBudgetSec: 50,
    snapshotEnabled: true,
    codeMode: false,
  },
  standard: {
    profile: "standard",
    contextProfile: "standard",
    toolProfile: "full",
    maxBytes: 16_000,
    maxSnapshotBytes: 1_600,
    schemaCompat: "standard",
    compactRules: false,
    includeOllamaGuidance: false,
    pluginBudgetSec: 150,
    mcpBudgetSec: 50,
    snapshotEnabled: true,
    codeMode: false,
  },
};

export interface ClineFastUserConfig {
  profile?: ClineFastProfileName | ToolProfileName;
  contextProfile?: ClineFastProfileName;
  toolProfile?: ToolProfileName;
  maxBytes?: number;
  maxSnapshotBytes?: number;
  schemaCompat?: SchemaCompatMode;
  compactRules?: boolean;
  includeOllamaGuidance?: boolean;
  pluginBudgetSec?: number;
  mcpBudgetSec?: number;
  snapshotEnabled?: boolean;
  codeMode?: boolean;
  tools?: ClineFastToolName[];
}

export interface ResolvedClineFastConfig extends ProfileDefaults {
  tools?: Set<ClineFastToolName>;
  configSource: "default" | "global" | "workspace" | "env";
}

export function resolveEnabledTools(
  config: Pick<ResolvedClineFastConfig, "tools" | "codeMode" | "toolProfile">,
  overrideTools?: ReadonlySet<ClineFastToolName>,
): Set<ClineFastToolName> {
  const explicit = overrideTools ?? config.tools;
  if (explicit) return new Set(explicit);
  const preset = TOOL_PROFILES[config.toolProfile ?? "full"] ?? CORE_TOOLS;
  const out = new Set<ClineFastToolName>(preset);
  if (config.codeMode && (config.toolProfile ?? "full") === "full") {
    out.add("run_script");
  }
  return out;
}

export function getClineHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") {
    const userProfile = env.USERPROFILE?.trim();
    if (userProfile) return userProfile;
    const driveHome =
      env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}`.trim() : "";
    if (driveHome) return driveHome;
    return env.HOME?.trim() || os.homedir();
  }
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}

export function getClineDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.CLINE_DATA_DIR?.trim();
  if (custom) return path.resolve(custom);
  return path.join(getClineHomeDir(env), ".cline", "data");
}

export function getGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getClineDataDir(env), "settings", "cline-fast.json");
}

export function getWorkspaceConfigPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".cline", "cline-fast.json");
}

export function parseProfileName(raw: unknown): ClineFastProfileName | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "ollama-64k" || v === "ollama64k" || v === "ollama") return "ollama-64k";
  if (v === "ollama-96k" || v === "ollama96k") return "ollama-96k";
  if (v === "standard" || v === "default" || v === "cloud") return "standard";
  return null;
}

export const parseContextProfile = parseProfileName;

export function parseToolProfile(raw: unknown): ToolProfileName | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "full" || v === "readonly" || v === "minimal") return v;
  return null;
}

export function parseSchemaCompatMode(raw: unknown): SchemaCompatMode | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "standard" || v === "minimal") return v;
  return null;
}

export function parseToolFilter(
  raw: string,
  sourceLabel = "--tools",
): Set<ClineFastToolName> {
  const parts = raw.split(",").map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new Error(
      `Invalid ${sourceLabel} value "${raw}". Expected comma-separated tool names from: ${ALL_TOOLS.join(", ")}.`,
    );
  }
  const invalid = parts.filter((p) => !ALL_TOOL_SET.has(p));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in ${sourceLabel}: ${invalid.join(", ")}. Valid tools: ${ALL_TOOLS.join(", ")}.`,
    );
  }
  return new Set(parts as ClineFastToolName[]);
}

export function normalizeProvidedTools(
  tools: Iterable<ClineFastToolName>,
): Set<ClineFastToolName> {
  const list = [...tools];
  if (list.length === 0) {
    throw new Error(
      `Invalid tools list (empty). Expected at least one tool from: ${ALL_TOOLS.join(", ")}.`,
    );
  }
  const invalid = list.filter((name) => !ALL_TOOL_SET.has(name));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s): ${invalid.join(", ")}. Valid tools: ${ALL_TOOLS.join(", ")}.`,
    );
  }
  return new Set(list);
}

function readJsonConfigSync(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fsSync.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore missing or unreadable config
  }
  return null;
}

async function readJsonConfigAsync(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore missing or unreadable config
  }
  return null;
}

function clampBoundedInt(raw: unknown, min: number, max: number): number | undefined {
  if (typeof raw !== "number" && typeof raw !== "string") return undefined;
  if (typeof raw === "string" && !raw.trim()) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function parseBooleanValue(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v === "true" || v === "1" || v === "on" || v === "yes") return true;
    if (v === "false" || v === "0" || v === "off" || v === "no") return false;
  }
  return undefined;
}

function mergeConfigLayer(
  base: ResolvedClineFastConfig,
  layer: Record<string, unknown> | null,
  sourceTag: ResolvedClineFastConfig["configSource"],
): ResolvedClineFastConfig {
  if (!layer) return base;
  let next: ResolvedClineFastConfig = { ...base };
  const contextProfile =
    parseProfileName(layer.contextProfile) ?? parseProfileName(layer.profile);
  if (contextProfile) {
    next = {
      ...PROFILE_DEFAULTS[contextProfile],
      toolProfile: next.toolProfile,
      codeMode: next.codeMode,
      tools: next.tools,
      configSource: sourceTag,
    };
  }
  const toolProfile =
    parseToolProfile(layer.toolProfile) ?? parseToolProfile(layer.profile);
  if (toolProfile) {
    next.toolProfile = toolProfile;
  }
  const maxBytes = clampBoundedInt(layer.maxBytes, 1_000, 32_000);
  if (maxBytes !== undefined) next.maxBytes = maxBytes;
  const maxSnapshotBytes = clampBoundedInt(layer.maxSnapshotBytes, 300, 4_000);
  if (maxSnapshotBytes !== undefined) next.maxSnapshotBytes = maxSnapshotBytes;
  const schemaCompat = parseSchemaCompatMode(layer.schemaCompat);
  if (schemaCompat) next.schemaCompat = schemaCompat;
  const compactRules = parseBooleanValue(layer.compactRules);
  if (compactRules !== undefined) next.compactRules = compactRules;
  const includeOllamaGuidance = parseBooleanValue(layer.includeOllamaGuidance);
  if (includeOllamaGuidance !== undefined) next.includeOllamaGuidance = includeOllamaGuidance;
  const pluginBudgetSec = clampBoundedInt(layer.pluginBudgetSec, 10, 600);
  if (pluginBudgetSec !== undefined) next.pluginBudgetSec = pluginBudgetSec;
  const mcpBudgetSec = clampBoundedInt(layer.mcpBudgetSec, 10, 300);
  if (mcpBudgetSec !== undefined) next.mcpBudgetSec = mcpBudgetSec;
  const snapshotEnabled = parseBooleanValue(layer.snapshotEnabled);
  if (snapshotEnabled !== undefined) next.snapshotEnabled = snapshotEnabled;
  const codeMode = parseBooleanValue(layer.codeMode);
  if (codeMode !== undefined) next.codeMode = codeMode;

  if (Array.isArray(layer.tools)) {
    const valid = layer.tools.filter(
      (t): t is ClineFastToolName => typeof t === "string" && ALL_TOOL_SET.has(t),
    );
    if (valid.length > 0) next.tools = new Set(valid);
  } else if (typeof layer.tools === "string" && layer.tools.trim()) {
    try {
      next.tools = parseToolFilter(layer.tools, "config.tools");
    } catch {
      // Ignore invalid string tool filter in config file
    }
  }
  next.configSource = sourceTag;
  return next;
}

function applyEnvLayer(
  base: ResolvedClineFastConfig,
  env: NodeJS.ProcessEnv,
): ResolvedClineFastConfig {
  let next: ResolvedClineFastConfig = { ...base };
  let touched = false;

  const envContextProfile =
    parseProfileName(env.CLINE_FAST_CONTEXT_PROFILE) ??
    parseProfileName(env.CLINE_FAST_PROFILE);
  if (envContextProfile) {
    next = {
      ...PROFILE_DEFAULTS[envContextProfile],
      toolProfile: next.toolProfile,
      codeMode: next.codeMode,
      tools: next.tools,
      configSource: "env",
    };
    touched = true;
  }

  const envToolProfile =
    parseToolProfile(env.CLINE_FAST_TOOL_PROFILE) ??
    parseToolProfile(env.CLINE_FAST_PROFILE);
  if (envToolProfile) {
    next.toolProfile = envToolProfile;
    touched = true;
  }

  const maxBytes = clampBoundedInt(env.CLINE_FAST_MAX_BYTES, 1_000, 32_000);
  if (maxBytes !== undefined) {
    next.maxBytes = maxBytes;
    touched = true;
  }
  const maxSnapshotBytes = clampBoundedInt(env.CLINE_FAST_SNAPSHOT_MAX_BYTES, 300, 4_000);
  if (maxSnapshotBytes !== undefined) {
    next.maxSnapshotBytes = maxSnapshotBytes;
    touched = true;
  }
  const schemaCompat = parseSchemaCompatMode(env.CLINE_FAST_SCHEMA_COMPAT);
  if (schemaCompat) {
    next.schemaCompat = schemaCompat;
    touched = true;
  }
  const snapshotEnabled = parseBooleanValue(env.CLINE_FAST_SNAPSHOT);
  if (snapshotEnabled !== undefined) {
    next.snapshotEnabled = snapshotEnabled;
    touched = true;
  }
  const pluginBudgetSec = clampBoundedInt(env.CLINE_FAST_PLUGIN_BUDGET_SEC, 10, 600);
  if (pluginBudgetSec !== undefined) {
    next.pluginBudgetSec = pluginBudgetSec;
    touched = true;
  }
  const mcpBudgetSec = clampBoundedInt(env.CLINE_FAST_MCP_BUDGET_SEC, 10, 300);
  if (mcpBudgetSec !== undefined) {
    next.mcpBudgetSec = mcpBudgetSec;
    touched = true;
  }
  const codeMode = parseBooleanValue(env.CLINE_FAST_CODE_MODE);
  if (codeMode !== undefined) {
    next.codeMode = codeMode;
    touched = true;
  }
  const envTools = env.CLINE_FAST_TOOLS?.trim();
  if (envTools) {
    next.tools = parseToolFilter(envTools, "CLINE_FAST_TOOLS");
    touched = true;
  }

  if (touched) {
    next.configSource = "env";
  }
  return next;
}

export function resolveClineFastConfigSync(
  workspaceRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedClineFastConfig {
  let resolved: ResolvedClineFastConfig = {
    ...PROFILE_DEFAULTS["ollama-64k"],
    configSource: "default",
  };
  const globalLayer = readJsonConfigSync(getGlobalConfigPath(env));
  resolved = mergeConfigLayer(resolved, globalLayer, "global");
  if (workspaceRoot) {
    const wsLayer = readJsonConfigSync(getWorkspaceConfigPath(workspaceRoot));
    resolved = mergeConfigLayer(resolved, wsLayer, "workspace");
  }
  return applyEnvLayer(resolved, env);
}

export async function resolveClineFastConfig(
  workspaceRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedClineFastConfig> {
  let resolved: ResolvedClineFastConfig = {
    ...PROFILE_DEFAULTS["ollama-64k"],
    configSource: "default",
  };
  const [globalLayer, wsLayer] = await Promise.all([
    readJsonConfigAsync(getGlobalConfigPath(env)),
    workspaceRoot ? readJsonConfigAsync(getWorkspaceConfigPath(workspaceRoot)) : Promise.resolve(null),
  ]);
  resolved = mergeConfigLayer(resolved, globalLayer, "global");
  resolved = mergeConfigLayer(resolved, wsLayer, "workspace");
  return applyEnvLayer(resolved, env);
}

export async function loadUserLocalRules(
  workspaceRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const candidates = [
    path.join(getClineDataDir(env), "settings", "cline-fast.local.md"),
  ];
  if (workspaceRoot) {
    candidates.push(path.join(workspaceRoot, ".cline", "cline-fast.local.md"));
  }
  const chunks: string[] = [];
  for (const filePath of candidates) {
    try {
      const content = (await fs.readFile(filePath, "utf8")).trim();
      if (content) chunks.push(content);
    } catch {
      // Optional user override file not present
    }
  }
  return chunks;
}
