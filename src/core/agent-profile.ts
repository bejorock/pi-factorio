import { MCP_SELECTOR } from "./child-mcp.ts";
import { parseToolBudget, parseTurnBudget, type ToolBudget, type TurnBudget } from "./child-budgets.ts";
import { TOOL_NAME } from "./tool-bridge.ts";

export const modelSelector = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/;
export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type AgentThinking = typeof thinkingLevels[number];
export const selectorThinking = /:(off|minimal|low|medium|high|xhigh|max)$/;
export const modelCategories = ["high", "medium", "low"] as const;
export type ModelCategory = typeof modelCategories[number];

/** Mutable settings shared by profile frontmatter and per-call overrides. */
export type AgentSettings = {
  description: string;
  tools?: string[];
  model?: string;
  modelCategory?: ModelCategory;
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
};

function stringList(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const values = raw === null ? [] : typeof raw === "string" ? raw.split(",").map((value) => value.trim()).filter(Boolean) : raw;
  if (!Array.isArray(values) || values.length > 16 || !values.every((value): value is string => typeof value === "string"
    && !!value.trim() && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value))) throw new Error(`Invalid ${field} list.`);
  return values.map((value) => value.trim());
}

export function parseAgentSettings(raw: Record<string, unknown>): Partial<AgentSettings> {
  const { description, tools, model, modelCategory, fallbackModels, package: group, thinking, systemPromptMode, timeoutMs, maxSubagentDepth,
    defaultContext, inheritProjectContext, inheritSkills, skills, skillPath, defaultReads, memory, turnBudget, toolBudget,
    completionGuard, extensions, subagentOnlyExtensions } = raw;
  if (Object.hasOwn(raw, "skill")) throw new Error('The "skill" setting was removed; use "skills".');
  if (description !== undefined && (typeof description !== "string" || !description.trim() || description.length > 500)) throw new Error("Invalid agent description.");
  if (model !== undefined && (typeof model !== "string" || !modelSelector.test(model))) throw new Error("Invalid model selector.");
  const category = modelCategories.find((category) => category === modelCategory);
  if (modelCategory !== undefined && !category) throw new Error("Invalid modelCategory; use high, medium, or low.");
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
  const guarded = completionGuard === true || completionGuard === "true";
  if (completionGuard !== undefined && !guarded && completionGuard !== false && completionGuard !== "false") throw new Error("Invalid completionGuard.");
  let memorySource: AgentSettings["memory"];
  if (memory !== undefined && memory !== null) {
    if (typeof memory !== "object" || Array.isArray(memory)) throw new Error("Invalid agent memory.");
    const { scope, path } = memory as Record<string, unknown>;
    if ((scope !== "project" && scope !== "user") || typeof path !== "string" || !path.trim()
      || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path)) throw new Error("Invalid agent memory scope or path.");
    memorySource = { scope, path: path.trim() };
  }
  const deadline = typeof timeoutMs === "string" && /^\d+$/.test(timeoutMs) ? Number(timeoutMs) : timeoutMs;
  if (deadline !== undefined && (typeof deadline !== "number" || !Number.isInteger(deadline) || deadline < 1 || deadline > 2_147_483_647)) {
    throw new Error("Agent timeoutMs must be a positive integer within the timer range.");
  }
  const depth = typeof maxSubagentDepth === "string" && /^\d+$/.test(maxSubagentDepth) ? Number(maxSubagentDepth) : maxSubagentDepth;
  if (depth !== undefined && (typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 0)) throw new Error("Invalid maxSubagentDepth.");
  const values: unknown = typeof tools === "string" ? tools.split(",").map((tool) => tool.trim()).filter(Boolean) : tools === null ? [] : tools;
  if (values !== undefined && (!Array.isArray(values) || values.length > 32
    || !values.every((tool): tool is string => typeof tool === "string" && (TOOL_NAME.test(tool) || MCP_SELECTOR.test(tool))))) {
    throw new Error("Tools must be up to 32 exact names or MCP selectors (no wildcards).");
  }
  if (values && new Set(values).size !== values.length) throw new Error("Duplicate tool name.");
  return {
    description: description?.trim(), tools: values, model, modelCategory: category,
    fallbackModels: fallbacks && [...new Set(fallbacks)], package: group?.trim(), thinking: level, systemPromptMode,
    timeoutMs: deadline, maxSubagentDepth: depth, defaultContext, inheritProjectContext: projectContext,
    turnBudget: parseTurnBudget(turnBudget), toolBudget: parseToolBudget(toolBudget),
    completionGuard: completionGuard === undefined ? undefined : guarded, inheritSkills: inheritSkills === undefined ? undefined : skillsInherited,
    skills: stringList(skills, "skills"), skillPath: stringList(skillPath, "skillPath"), defaultReads: stringList(defaultReads, "defaultReads"),
    memory: memorySource, extensions: stringList(extensions, "extensions"), subagentOnlyExtensions: stringList(subagentOnlyExtensions, "subagentOnlyExtensions"),
  };
}
