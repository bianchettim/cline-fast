import path from "node:path";
import { fileURLToPath } from "node:url";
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
  loadUserLocalRules,
  resolveClineFastConfig,
  type ClineFastToolName,
  type ResolvedClineFastConfig,
} from "./utils/profile.js";
import { renderRoutingRules } from "./utils/rules-template.js";
import { buildWorkspaceSnapshot } from "./utils/snapshot.js";
import {
  consumeSnapshotUpdateNotice,
  readInstalledVersion,
  readUpdateState,
  resolveUpdaterSettings,
  shouldTriggerBackgroundCheck,
  spawnBackgroundUpdateCheck,
  writeUpdateState,
} from "./utils/updater-core.js";

export interface AgentToolContext {
  sessionId?: string;
  signal?: AbortSignal;
  metadata?: Record<string, unknown>;
}

export interface AgentTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  timeoutMs?: number;
  retryable?: boolean;
  execute: (input: Record<string, unknown>, context?: AgentToolContext) => Promise<unknown>;
}

export interface PluginContext {
  session?: {
    sessionId?: string;
    parentSessionId?: string;
    rootSessionId?: string;
    isSubagent?: boolean;
    conversationId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
  };
  parentSessionId?: string;
  rootSessionId?: string;
  isSubagent?: boolean;
  client?: { name?: string; version?: string };
  workspaceInfo?: {
    rootPath?: string;
    hint?: string;
    latestGitBranchName?: string;
    latestGitCommitHash?: string;
  };
  logger?: { log?: (...args: unknown[]) => void };
}

function readNonEmptyContextId(a: unknown, b: unknown): string | null {
  for (const v of [a, b]) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

/**
 * Returns true when `PluginContext` explicitly identifies a delegated subagent session.
 * Strictly inspects per-invocation `ctx` metadata (never ambient env) and fails safe (`false`).
 */
export function isSubagentPluginContext(ctx?: PluginContext): boolean {
  if (!ctx) return false;
  if (ctx.isSubagent === true || ctx.session?.isSubagent === true) return true;
  const sessionId = readNonEmptyContextId(ctx.session?.conversationId, ctx.session?.sessionId);
  if (!sessionId) return false;
  const rootId = readNonEmptyContextId(
    ctx.session?.rootConversationId ?? ctx.session?.rootSessionId,
    ctx.rootSessionId,
  );
  const parentId = readNonEmptyContextId(
    ctx.session?.parentConversationId ?? ctx.session?.parentSessionId,
    ctx.parentSessionId,
  );
  return Boolean((rootId && sessionId !== rootId) || (parentId && sessionId !== parentId));
}

export interface PluginApi {
  registerTool: (tool: AgentTool) => void;
  registerRule: (rule: { id: string; content: string; source?: string }) => void;
  registerCommand: (cmd: {
    name: string;
    description: string;
    handler: (input: string) => unknown;
  }) => void;
}

export interface AgentPlugin {
  name: string;
  manifest: { capabilities: string[] };
  setup: (api: PluginApi, ctx?: PluginContext) => Promise<void> | void;
}

export interface CreateClineFastPluginOptions {
  env?: NodeJS.ProcessEnv;
  pluginDir?: string;
  enableUpdater?: boolean;
}

interface SessionState {
  sessionId: string;
  workspaceRoot?: string;
  config: ResolvedClineFastConfig;
  version: string;
  enabledTools: ClineFastToolName[];
  snapshotGenerated: boolean;
}

const MAX_TRACKED_SESSIONS = 64;

function getDefaultPluginDir(): string {
  try {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  } catch {
    return process.cwd();
  }
}

function resolvePluginCwd(
  toolName: ClineFastToolName,
  args: Record<string, unknown>,
  workspaceRoot: string | undefined,
  env: NodeJS.ProcessEnv,
): { ok: true; cwd: string | undefined } | { ok: false; error: string } {
  const rawCwd = args.cwd;
  if (rawCwd !== undefined && rawCwd !== null && typeof rawCwd !== "string") {
    return {
      ok: false,
      error: `Error: 'cwd' must be a string path (received ${Array.isArray(rawCwd) ? "array" : typeof rawCwd}).`,
    };
  }
  const trimmed = typeof rawCwd === "string" ? rawCwd.trim() : "";
  const isHomePath =
    trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\");

  if (!trimmed) {
    if (workspaceRoot) {
      return { ok: true, cwd: workspaceRoot };
    }
    if (detectNonWorkspaceCwd(env, process.cwd()) !== null) {
      const inferred = inferCwdFromAllAbsoluteToolArgs(toolName, args, process.platform, env);
      if (inferred) {
        return { ok: true, cwd: inferred };
      }
      return {
        ok: false,
        error:
          "Error: 'cwd' is required because no session workspace root is configured and the process CWD is not a project directory.",
      };
    }
    return { ok: true, cwd: undefined };
  }

  if (!path.isAbsolute(trimmed) && !isHomePath) {
    if (workspaceRoot) {
      return { ok: true, cwd: path.resolve(workspaceRoot, trimmed) };
    }
  }

  return { ok: true, cwd: trimmed };
}

export function createClineFastPlugin(
  options: CreateClineFastPluginOptions = {},
): AgentPlugin {
  const sessions = new Map<string, SessionState>();
  const env = options.env ?? process.env;
  const pluginDir = options.pluginDir ?? getDefaultPluginDir();
  const enableUpdater = options.enableUpdater ?? true;

  const rememberSession = (state: SessionState): void => {
    if (sessions.has(state.sessionId)) {
      sessions.delete(state.sessionId);
    }
    sessions.set(state.sessionId, state);
    while (sessions.size > MAX_TRACKED_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey === undefined) break;
      sessions.delete(oldestKey);
    }
  };

  return {
    name: "cline-fast",
    manifest: {
      capabilities: ["tools", "rules", "commands"],
    },

    async setup(api: PluginApi, ctx?: PluginContext): Promise<void> {
      const sessionId = ctx?.session?.sessionId?.trim() || "default";
      const workspaceRoot = ctx?.workspaceInfo?.rootPath?.trim() || undefined;
      const [config, version, localRuleSnippets] = await Promise.all([
        resolveClineFastConfig(workspaceRoot, env),
        readInstalledVersion(pluginDir),
        loadUserLocalRules(workspaceRoot, env),
      ]);

      const toolDefs = buildToolDefinitions({
        mode: "plugin",
        profile: config,
      });

      const sessionState: SessionState = {
        sessionId,
        workspaceRoot,
        config,
        version,
        enabledTools: toolDefs.map((d) => d.name),
        snapshotGenerated: false,
      };

      for (const def of toolDefs) {
        api.registerTool({
          name: def.name,
          description: def.description,
          inputSchema: def.inputSchema,
          timeoutMs: def.timeoutMs,
          retryable: false,
          execute: async (input, toolCtx) => {
            const safeInput = input ?? {};
            const resolvedCwd = resolvePluginCwd(def.name, safeInput, workspaceRoot, env);
            if (!resolvedCwd.ok) {
              return { error: resolvedCwd.error };
            }
            const args = {
              ...safeInput,
              ...(resolvedCwd.cwd !== undefined ? { cwd: resolvedCwd.cwd } : {}),
            };

            let res: { text: string; isError: boolean };
            if (def.name === "batch_search") {
              res = await runBatchSearch(args as unknown as BatchSearchInput, {
                maxBytes: config.maxBytes,
              });
            } else if (def.name === "apply_edits") {
              res = await runApplyEdits(args as unknown as ApplyEditsInput, {
                maxBytes: config.maxBytes,
                budgetSec: config.pluginBudgetSec,
                signal: toolCtx?.signal,
              });
            } else if (def.name === "quick_outline") {
              res = await runQuickOutline(args as unknown as QuickOutlineInput, {
                maxBytes: config.maxBytes,
              });
            } else if (def.name === "read_slices") {
              res = await runReadSlices(args as unknown as ReadSlicesInput, {
                maxBytes: config.maxBytes,
              });
            } else if (def.name === "run_script") {
              res = await runScript(args as unknown as RunScriptInput, {
                maxBytes: config.maxBytes,
                budgetSec: Math.min(config.pluginBudgetSec, 120),
                signal: toolCtx?.signal,
                env,
              });
            } else {
              res = await runChecks(
                args as unknown as RunChecksInput,
                config.pluginBudgetSec * 1000,
                {
                  maxBytes: config.maxBytes,
                  signal: toolCtx?.signal,
                },
              );
            }

            if (res.isError) {
              return { error: res.text };
            }
            return res.text;
          },
        });
      }

      // Compute rules + workspace snapshot ONCE during setup() so the system prompt
      // remains byte-identical across turns (maximizing Ollama KV cache reuse).
      const ruleSections: string[] = [renderRoutingRules(config, sessionState.enabledTools)];
      for (const snippet of localRuleSnippets) {
        ruleSections.push(snippet);
      }

      if (config.snapshotEnabled && workspaceRoot) {
        try {
          const snapshot = await buildWorkspaceSnapshot(workspaceRoot, {
            maxChars: config.maxSnapshotBytes,
            maxBytes: config.maxSnapshotBytes,
            gitTimeoutMs: 600,
            scanTimeoutMs: 250,
          });
          if (snapshot) {
            sessionState.snapshotGenerated = true;
            ruleSections.push(snapshot);
          }
        } catch {
          // Fail-open: never block session startup if snapshot fails
        }
      }

      if (enableUpdater && workspaceRoot && !isSubagentPluginContext(ctx)) {
        try {
          const updaterSettings = await resolveUpdaterSettings(env);
          if (updaterSettings.mode !== "off") {
            const state = await readUpdateState(env, pluginDir);
            const notice = await consumeSnapshotUpdateNotice(pluginDir, version, env);
            if (notice) {
              ruleSections.push(notice);
            }
            const nowMs = Date.now();
            if (shouldTriggerBackgroundCheck(state, nowMs, updaterSettings.checkIntervalMs)) {
              await writeUpdateState(
                { lastCheckAttemptAt: new Date(nowMs).toISOString() },
                env,
                pluginDir,
              ).catch(() => {});
              spawnBackgroundUpdateCheck(pluginDir, env);
            }
          }
        } catch {
          // Never fail session startup on updater errors
        }
      }

      rememberSession(sessionState);

      api.registerRule({
        id: "cline-fast-routing",
        source: "cline-fast",
        content: ruleSections.join("\n\n"),
      });

      api.registerCommand({
        name: "fast-status",
        description: "Show cline-fast plugin profile, active tools, and context limits.",
        handler: async () => {
          const state = sessions.get(sessionId) ?? sessionState;
          let updateLine = "updater: disabled";
          try {
            const [uSettings, uState] = await Promise.all([
              resolveUpdaterSettings(env),
              readUpdateState(env, pluginDir),
            ]);
            updateLine = `updater: ${uSettings.mode} (${uSettings.channel}), lastCheck=${uState.lastCheckAt ?? "never"}${uState.availableVersion ? `, available=v${uState.availableVersion}` : ""}`;
          } catch {
            // ignore
          }
          return {
            reply: [
              `cline-fast v${state.version} (plugin mode)`,
              `profile: ${state.config.profile} (toolProfile: ${state.config.toolProfile}, source: ${state.config.configSource})`,
              `limits: maxBytes=${state.config.maxBytes}, snapshotMaxBytes=${state.config.maxSnapshotBytes}, schemaCompat=${state.config.schemaCompat}, pluginBudgetSec=${state.config.pluginBudgetSec}s, codeMode=${state.config.codeMode ? "on" : "off"}`,
              `tools (${state.enabledTools.length}): ${state.enabledTools.join(", ")}`,
              `workspace: ${state.workspaceRoot ?? "(none)"} (snapshot=${state.snapshotGenerated ? "injected" : "skipped"})`,
              updateLine,
            ].join("\n"),
          };
        },
      });

      api.registerCommand({
        name: "fast-snapshot",
        description: "Refresh and display the current workspace snapshot.",
        handler: async () => {
          if (!workspaceRoot) {
            return { reply: "No workspace root is attached to this session." };
          }
          try {
            const snap = await buildWorkspaceSnapshot(workspaceRoot, {
              maxChars: config.maxSnapshotBytes,
              maxBytes: config.maxSnapshotBytes,
              gitTimeoutMs: 800,
              scanTimeoutMs: 400,
            });
            return {
              reply: snap ?? `No snapshot available for workspace: ${workspaceRoot}`,
            };
          } catch (err) {
            return {
              reply: `Snapshot failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        },
      });
    },
  };
}

const plugin: AgentPlugin = createClineFastPlugin();
export default plugin;
