import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { SettingsManager, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { MCP_SELECTOR } from "../../core/child-mcp.ts";
import { readChildOverrides } from "../../core/child-overrides.ts";
import { HUMAN_QUESTION_TOOL, reservedChildTools, type ParentTool } from "../../core/tool-bridge.ts";
import { selectorThinking, type AgentSettings, type AgentThinking } from "../../core/agent-profile.ts";
import { readModelCategories, type ModelCategories } from "../../core/settings.ts";
import { discoverAgents, type AgentDefinition } from "./agents.ts";
import type { ChildExtensionSnapshot } from "./extension-snapshot.ts";
import { prepareMcp } from "./mcp.ts";
import type { RunOptions } from "./runner.ts";
import { SUPERVISOR_ASK, supervisorControlTools } from "./supervisor.ts";

export const DEFAULT_MAX_DEPTH = 2;
export const DELEGATE_TOOL = "subagent";

export interface ChildCaller { cwd: string; model?: string; depth: number; limit: number }

export interface ChildTask {
  agent: string;
  task: string;
  cwd?: string;
  context?: "fresh" | "fork";
  overrides?: unknown;
}

// The caller channel is not a fallback for unknown tool names. Only
// capabilities that need the caller's session are routed across it.
const localBuiltins = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);

async function resolveChildCwd(parent: string, requested: string | undefined) {
  if (requested === undefined) return parent;
  try {
    const directory = await realpath(resolve(parent, requested));
    if ((await stat(directory)).isDirectory()) return directory;
  } catch { /* Report a stable error without OS path diagnostics. */ }
}

const localExtensionName = /\.(?:[cm]?[jt]s)$/i;
const extensionSizeLimit = 1024 * 1024;

function isInside(directory: string, file: string) {
  const distance = relative(directory, file);
  return distance !== ".." && !distance.startsWith("../") && !distance.startsWith("..\\") && !isAbsolute(distance);
}

async function resolveExtensions(root: string, paths: readonly string[], forbidRoot?: string) {
  const entries: Array<{ path: string; sha256: string }> = [];
  const seen = new Set<string>();
  for (const requested of paths) {
    if (!localExtensionName.test(requested) || (!isAbsolute(requested) && !isInside(root, resolve(root, requested)))) {
      throw new Error("Child extensions must be local JavaScript or TypeScript files. Relative paths must stay in their agent’s configuration directory.");
    }
    let file: string;
    let bytes: Buffer;
    try {
      file = await realpath(resolve(root, requested));
      if ((!isAbsolute(requested) && !isInside(root, file)) || (forbidRoot && isInside(forbidRoot, file))) throw new Error();
      if (seen.has(file)) continue;
      const entry = await stat(file);
      if (!entry.isFile() || entry.size > extensionSizeLimit) throw new Error();
      bytes = await readFile(file);
      if (bytes.length > extensionSizeLimit) throw new Error();
    } catch {
      throw new Error("A configured child extension is not an accessible, permitted local file of at most 1 MiB.");
    }
    seen.add(file);
    entries.push({ path: file, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  return entries;
}

async function loadAgentMemory(memory: { scope: "project" | "user"; path: string }, cwd: string, trustedRoot: string | undefined) {
  const root = await realpath(memory.scope === "user" ? homedir() : cwd);
  if (memory.scope === "project") {
    if (!trustedRoot) return undefined;
    if (!isInside(trustedRoot, root)) throw new Error("Project memory requires a child directory inside the trusted caller project.");
  }
  const requested = resolve(root, memory.path);
  if (!isInside(root, requested)) throw new Error("Agent memory path must stay within its scope.");
  let file: string;
  try { file = await realpath(requested); } catch { return undefined; }
  if (!isInside(root, file)) throw new Error("Agent memory path must stay within its scope.");
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)); }
  catch { return undefined; }
  try {
    const sizeLimit = 32 * 1024;
    const entry = await handle.stat();
    if (!entry.isFile() || entry.size > sizeLimit) throw new Error("Agent memory must be a regular file of at most 32 KiB.");
    const buffer = Buffer.alloc(sizeLimit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > sizeLimit) throw new Error("Agent memory exceeds 32 KiB.");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
    return text.trim() ? text : undefined;
  } finally { await handle.close(); }
}

// Isolated source may compute overrides from runtime inputs. Those inputs must
// not give the host new permissions beyond the selected on-disk profile.
function enforceIsolatedOverrides(profile: AgentSettings, patch: Partial<AgentSettings>): void {
  for (const field of ["tools", "extensions", "subagentOnlyExtensions"] as const) {
    if (patch[field]?.some((entry) => !profile[field]?.includes(entry))) {
      throw new Error(`Isolated workflow overrides.${field} may only remove configured entries.`);
    }
  }
  if ((patch.inheritSkills && !profile.inheritSkills) || (patch.inheritProjectContext && !profile.inheritProjectContext)) {
    throw new Error("Isolated workflow overrides cannot enable inherited skills or project context.");
  }
  if (patch.memory && (patch.memory.scope !== profile.memory?.scope || patch.memory.path !== profile.memory?.path)) {
    throw new Error("Isolated workflow overrides.memory cannot select a new file.");
  }
}

export function resolveProfileOverrides(profile: AgentDefinition, overrides: unknown, isolated: boolean) {
  if (overrides !== undefined && profile.allowOverride === false) {
    throw new Error(`Agent ${profile.name} has allowOverride: false. Remove \`overrides\` to run it with its configured settings.`);
  }
  const patch = readChildOverrides(overrides);
  if (isolated && patch) enforceIsolatedOverrides(profile, patch);
  return patch;
}

/** Shared preparation: native tools stay local; caller endpoints need a live callable grant. */
export async function loadChildPreparation(
  pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools">, ctx: Pick<ExtensionToolContext, "cwd" | "isProjectTrusted" | "model" | "modelRegistry"> & Partial<Pick<ExtensionToolContext, "tools">>, signal: AbortSignal, isolated = false,
) {
  const projectTrusted = ctx.isProjectTrusted();
  const definitions = await discoverAgents(ctx.cwd, projectTrusted);
  signal.throwIfAborted();
  const callable = new Set(ctx.tools?.map((tool) => tool.name));
  const available = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
  const catalog = new Map(definitions.agents.map((definition) => [definition.name, definition]));
  let categories: Promise<ModelCategories> | undefined;
  let piDefaults: SettingsManager | undefined;
  return async ({ agent, task, cwd, context, overrides }: ChildTask, attachedOnly: boolean, position: number, defaultContext: "fresh" | "fork" = "fork", ambientExtensions: boolean | ChildExtensionSnapshot = true, caller?: ChildCaller) => {
    signal.throwIfAborted();
    const profile = catalog.get(agent);
    if (!profile) throw new Error(`No configured subagent named ${agent}. Run list_agents to see available definitions and errors.`);
    const effectiveOverrides = resolveProfileOverrides(profile, overrides, isolated);
    const selected = { ...profile, ...effectiveOverrides };
    const supervised = selected.tools?.includes(SUPERVISOR_ASK) === true;
    if (supervised && !caller) {
      if (attachedOnly) throw new Error(`Subagent ${agent} is granted ask_supervisor and cannot run in attached-only mode.`);
      const selectedTools = new Set(pi.getActiveTools());
      if (supervisorControlTools.some((name) => !selectedTools.has(name))) {
        throw new Error("Enable subagent_reply and subagent_wait in the parent before running a subagent granted ask_supervisor.");
      }
    }
    const depth = (caller?.depth ?? 0) + 1;
    const limit = Math.min(caller?.limit ?? DEFAULT_MAX_DEPTH, selected.maxSubagentDepth ?? DEFAULT_MAX_DEPTH);
    const delegation = selected.tools?.includes(DELEGATE_TOOL) && depth < limit ? { depth, limit } : undefined;
    const childCwd = await resolveChildCwd(caller?.cwd ?? ctx.cwd, cwd);
    signal.throwIfAborted();
    if (!childCwd) throw new Error(`Working directory for task ${position} (${agent}) is not an accessible directory.`);
    const inheritExtensions = selected.extensions === undefined && ambientExtensions === true;
    const pinnedExtensions = selected.extensions === undefined && typeof ambientExtensions === "object" ? ambientExtensions : undefined;
    const extensionPaths = [...(selected.extensions ?? []), ...(selected.subagentOnlyExtensions ?? [])];
    const extensions = extensionPaths.length ? await resolveExtensions(await realpath(selected.configRoot), extensionPaths,
      projectTrusted ? undefined : await realpath(ctx.cwd)) : [];
    const mcp = await prepareMcp(selected.tools, ctx.cwd, projectTrusted);
    signal.throwIfAborted();
    const tools: Array<Omit<ParentTool, "invoke">> = [];
    const localTools: string[] = [];
    const requiredExtensionTools: string[] = [];
    for (const name of selected.tools ?? []) {
      if (name === SUPERVISOR_ASK || name === DELEGATE_TOOL || MCP_SELECTOR.test(name)) continue;
      if (localBuiltins.has(name)) {
        localTools.push(name);
        continue;
      }
      if ((extensions.length || inheritExtensions || pinnedExtensions?.entries.length || pinnedExtensions?.builtins.length)
        && name !== HUMAN_QUESTION_TOOL && !reservedChildTools.includes(name)) {
        localTools.push(name);
        requiredExtensionTools.push(name);
        continue;
      }
      const tool = name === HUMAN_QUESTION_TOOL ? available.get(name) : undefined;
      if (!tool || !callable.has(name) || tool.reachesTools) {
        throw new Error(`Tool ${name} is not available for subagent ${agent}.`);
      }
      tools.push({ name, description: tool.description, parameters: tool.parameters });
    }
    const category = selected.modelCategory;
    let model: string | undefined;
    if (category) {
      const mappings = await (categories ??= readModelCategories());
      signal.throwIfAborted();
      model = mappings[category];
      if (!model) throw new Error(`No model is configured for the ${category} category. Set it with /factorio-config.`);
      const slash = model.indexOf("/");
      if (!ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1))) {
        throw new Error(`The ${category} category model ${model} is not in Pi's model registry. Update /factorio-config.`);
      }
    } else if (selected.model) {
      model = selected.model.replace(selectorThinking, "");
    } else {
      piDefaults ??= SettingsManager.create(ctx.cwd, undefined, { projectTrusted });
      const provider = piDefaults.getDefaultProvider();
      const id = piDefaults.getDefaultModel();
      model = provider && id ? `${provider}/${id}` : caller?.model ?? (ctx.model && `${ctx.model.provider}/${ctx.model.id}`);
    }
    const overrideThinking = effectiveOverrides?.thinking;
    const overrideSuffix = (category ? undefined : effectiveOverrides?.model?.match(selectorThinking)?.[1]) as AgentThinking | undefined;
    const profileSuffix = (category ? undefined : profile.model?.match(selectorThinking)?.[1]) as AgentThinking | undefined;
    const thinking = overrideSuffix ?? (overrideThinking === undefined ? profileSuffix ?? (selected.thinking || undefined) : overrideThinking || undefined);
    const explicitModelOverride = !!effectiveOverrides?.model || Object.hasOwn(effectiveOverrides ?? {}, "modelCategory");
    const inheritProjectContext = selected.inheritProjectContext ?? selected.name === "delegate";
    if (inheritProjectContext && !projectTrusted) throw new Error(`Subagent ${agent} requires project context, but this project is not trusted.`);
    if (caller && context === "fork") throw new Error('Nested subagents cannot fork the caller’s conversation; pass context in the task.');
    const fork = !caller && (context ?? selected.defaultContext ?? defaultContext) === "fork";
    if (selected.skills?.length && selected.tools !== undefined && !localTools.includes("read")) {
      throw new Error(`Subagent ${agent} lists skills but does not grant the native read tool.`);
    }
    const memory = selected.memory && await loadAgentMemory(selected.memory, childCwd, projectTrusted ? await realpath(ctx.cwd) : undefined);
    signal.throwIfAborted();
    const options: Omit<RunOptions, "parentTools" | "signal"> = {
      cwd: childCwd, agentName: agent, task, instructions: `${selected.instructions}${memory ? `\n\n## Agent Memory\n\n${memory}` : ""}${selected.completionGuard ? "\n\n## Completion guard\nOnly declare completion when you have fully addressed the task. Do not stop prematurely." : ""}`, model,
      ...(selected.turnBudget && { turnBudget: selected.turnBudget }), ...(selected.toolBudget && { toolBudget: selected.toolBudget }),
      ...(selected.inheritSkills && { inheritSkills: true }),
      ...(thinking && { thinking }),
      ...(inheritProjectContext && { inheritProjectContext: true }),
      ...((!explicitModelOverride || effectiveOverrides?.fallbackModels !== undefined) && selected.fallbackModels?.length && { fallbackModels: selected.fallbackModels.map((selector) => {
        const suffix = selector.match(selectorThinking);
        return suffix ? { model: selector.slice(0, -suffix[0].length), thinking: suffix[1] as AgentThinking }
          : { model: selector, ...(selected.thinking && { thinking: selected.thinking }) };
      }) }),
      ...(selected.systemPromptMode === "replace" && { systemPromptMode: selected.systemPromptMode }),
      ...(selected.timeoutMs !== undefined && { timeoutMs: selected.timeoutMs }),
      ...(localTools.length && { localTools }),
      ...(extensions.length && { extensions }),
      ...(inheritExtensions && { inheritExtensions: true }),
      ...(pinnedExtensions && { pinnedExtensions }),
      ...(mcp.length && { mcp }),
      ...(requiredExtensionTools.length && { requiredExtensionTools }),
      ...(selected.tools === undefined && { useDefaultTools: true }),
    };
    return { agent, supervised, fork, tools, options, delegation, toolFree: selected.tools?.length === 0 && extensions.length === 0
      && !inheritExtensions && !pinnedExtensions?.entries.length && !selected.inheritSkills };
  };
}
