import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { TOOL_NAME } from "../../core/tool-bridge.ts";
import { MCP_SELECTOR } from "../../core/child-mcp.ts";
import { parseToolBudget, parseTurnBudget, type ToolBudget, type TurnBudget } from "../../core/child-budgets.ts";
import { modelSelector } from "../../core/child-overrides.ts";

export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type AgentThinking = typeof thinkingLevels[number];
export const selectorThinking = /:(off|minimal|low|medium|high|xhigh|max)$/;

export type AgentDefinition = {
  name: string;
  description: string;
  instructions: string;
  /** Undefined keeps the child Pi selection; [] explicitly disables user tools. */
  tools?: string[];
  model?: string;
  allowOverride?: boolean;
  fallbackModels?: string[];
  package?: string;
  thinking?: AgentThinking | false;
  systemPromptMode?: "append" | "replace";
  timeoutMs?: number;
  maxSubagentDepth?: number;
  defaultContext?: "fresh" | "fork";
  inheritProjectContext?: boolean;
  turnBudget?: TurnBudget;
  toolBudget?: ToolBudget;
  completionGuard?: boolean;
  inheritSkills?: boolean;
  skills?: string[];
  skillPath?: string[];
  defaultReads?: string[];
  memory?: { scope: "project" | "user"; path: string };
  extensions?: string[];
  subagentOnlyExtensions?: string[];
  source: "user" | "project";
  configRoot: string;
};

function stringList(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const values = raw === null ? [] : typeof raw === "string" ? raw.split(",").map((value) => value.trim()).filter(Boolean) : raw;
  if (!Array.isArray(values) || values.length > 16 || !values.every((value): value is string => typeof value === "string"
    && !!value.trim() && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value))) throw new Error(`Invalid ${field} list.`);
  return values.map((value) => value.trim());
}

export async function discoverAgents(cwd: string, projectTrusted: boolean, agentDir = getAgentDir()) {
  const agents = new Map<string, AgentDefinition>();
  const errors: string[] = [];
  async function load(root: string, source: AgentDefinition["source"]) {
    const dir = join(root, "agents");
    const names = new Set<string>();
    const duplicates = new Set<string>();
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push(`Cannot read ${source} agents directory.`);
      return;
    }
    for (const file of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!file.isFile() || !file.name.endsWith(".md")) continue;
      try {
        const filename = join(dir, file.name);
        if ((await lstat(filename)).size > 64 * 1024) throw new Error("Definition exceeds 64 KiB.");
        const text = await readFile(filename, "utf8");
        const { frontmatter: { name, description, tools, model, allowOverride, fallbackModels, package: group, thinking, systemPromptMode, timeoutMs, maxSubagentDepth, defaultContext, inheritProjectContext, inheritSkills, skill, skills, skillPath, defaultReads, memory, turnBudget, toolBudget, completionGuard, extensions, subagentOnlyExtensions }, body } = parseFrontmatter(text);
        if (typeof name !== "string" || !TOOL_NAME.test(name)) throw new Error("Invalid agent name.");
        if (names.has(name)) {
          duplicates.add(name);
          agents.delete(name);
          throw new Error(`Duplicate agent name: ${name}.`);
        }
        names.add(name);
        // An invalid project override must not silently run a different, global agent.
        agents.delete(name);
        if (typeof description !== "string" || !description.trim() || description.length > 500) throw new Error("Invalid agent description.");
        if (model !== undefined && (typeof model !== "string" || !modelSelector.test(model))) throw new Error("Invalid model selector.");
        if (allowOverride !== undefined && typeof allowOverride !== "boolean") throw new Error("Invalid agent allowOverride; use true or false.");
        const fallbacks = stringList(fallbackModels, "fallbackModels");
        if (fallbacks && (fallbacks.length > 8 || !fallbacks.every((selector) => modelSelector.test(selector)))) throw new Error("Invalid fallback model selector list.");
        if (group !== undefined && (typeof group !== "string" || !group.trim() || group.length > 100 || /[\x00-\x1f\x7f]/.test(group))) throw new Error("Invalid agent package label.");
        const level = thinking === "false" ? false : thinking;
        const isThinkingLevel = (value: unknown): value is AgentThinking => thinkingLevels.some((item) => item === value);
        if (level !== undefined && level !== false && !isThinkingLevel(level)) throw new Error("Invalid agent thinking level.");
        if (systemPromptMode !== undefined && systemPromptMode !== "append" && systemPromptMode !== "replace") throw new Error("Invalid agent systemPromptMode.");
        if (defaultContext !== undefined && defaultContext !== "fresh" && defaultContext !== "fork") throw new Error("Invalid agent defaultContext.");
        const projectContext = inheritProjectContext === "true" ? true : inheritProjectContext === "false" ? false : inheritProjectContext;
        if (projectContext !== undefined && typeof projectContext !== "boolean") throw new Error("Invalid agent inheritProjectContext.");
        const skillsInherited = inheritSkills === "true" || inheritSkills === true;
        if (inheritSkills !== undefined && !skillsInherited && inheritSkills !== "false" && inheritSkills !== false) throw new Error("Invalid agent inheritSkills.");
        const namedSkills = stringList(skills ?? skill, "skills");
        let memorySource: AgentDefinition["memory"];
        if (memory !== undefined && memory !== null) {
          if (typeof memory !== "object" || Array.isArray(memory)) throw new Error("Invalid agent memory.");
          const { scope, path } = memory as Record<string, unknown>;
          if ((scope !== "project" && scope !== "user") || typeof path !== "string" || !path.trim()
            || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path)) throw new Error("Invalid agent memory scope or path.");
          memorySource = { scope, path: path.trim() };
        }
        const turnLimits = parseTurnBudget(turnBudget);
        const toolLimits = parseToolBudget(toolBudget);
        const guarded = completionGuard === true || completionGuard === "true";
        if (completionGuard !== undefined && !guarded && completionGuard !== false && completionGuard !== "false") throw new Error("Invalid completionGuard.");
        const deadline = typeof timeoutMs === "string" && /^\d+$/.test(timeoutMs) ? Number(timeoutMs) : timeoutMs;
        if (deadline !== undefined && (typeof deadline !== "number" || !Number.isInteger(deadline) || deadline < 1 || deadline > 2_147_483_647)) {
          throw new Error("Agent timeoutMs must be a positive integer within the timer range.");
        }
        const depth = typeof maxSubagentDepth === "string" && /^\d+$/.test(maxSubagentDepth) ? Number(maxSubagentDepth) : maxSubagentDepth;
        if (depth !== undefined && (typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 0)) throw new Error("Invalid maxSubagentDepth.");
        const values: unknown = typeof tools === "string" ? tools.split(",").map((tool) => tool.trim()).filter(Boolean)
          : tools === null ? [] : tools;
        if (values !== undefined && (!Array.isArray(values) || values.length > 32
          || !values.every((tool): tool is string => typeof tool === "string" && (TOOL_NAME.test(tool) || MCP_SELECTOR.test(tool))))) {
          throw new Error("Tools must be up to 32 exact names or MCP selectors (no wildcards).");
        }
        if (values && new Set(values).size !== values.length) throw new Error("Duplicate tool name.");
        if (!body.trim()) throw new Error("Agent instructions are empty.");
        if (!duplicates.has(name)) agents.set(name, {
          name, description: description.trim(), instructions: body.trim(), tools: values, model, source, configRoot: root,
          ...(allowOverride !== undefined && { allowOverride }),
          ...(fallbacks?.length && { fallbackModels: [...new Set(fallbacks)] }),
          ...(group && { package: group.trim() }), ...(level !== undefined && { thinking: level }),
          ...(systemPromptMode && { systemPromptMode }), ...(deadline !== undefined && { timeoutMs: deadline }),
          ...(depth !== undefined && { maxSubagentDepth: depth }),
          ...(defaultContext && { defaultContext }), ...(projectContext !== undefined && { inheritProjectContext: projectContext }),
          ...(turnLimits && { turnBudget: turnLimits }), ...(toolLimits && { toolBudget: toolLimits }), ...(guarded && { completionGuard: true }),
          ...(skillsInherited && { inheritSkills: true }), ...(namedSkills?.length && { skills: namedSkills }),
          skillPath: stringList(skillPath, "skillPath"), defaultReads: stringList(defaultReads, "defaultReads"), memory: memorySource,
          extensions: stringList(extensions, "extensions"), subagentOnlyExtensions: stringList(subagentOnlyExtensions, "subagentOnlyExtensions"),
        });
      } catch (error) {
        errors.push(`${source}/${file.name}: ${error instanceof Error ? error.message : "Invalid agent definition."}`);
      }
    }
  }
  await load(agentDir, "user");
  if (projectTrusted) await load(join(cwd, ".pi"), "project");
  return { agents: [...agents.values()].sort((a, b) => a.name.localeCompare(b.name)), errors };
}
