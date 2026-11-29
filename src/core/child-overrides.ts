import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { modelCategories, modelSelector, parseAgentSettings, thinkingLevels, type AgentSettings } from "./agent-profile.ts";

const instructionBytes = 32 * 1024;
const list = (maxItems = 16) => Type.Union([Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems }), Type.String({ maxLength: 65_536 })]);
const integer = (minimum: number, maximum = Number.MAX_SAFE_INTEGER) => Type.Integer({ minimum, maximum });
export const childOverridesSchema = Type.Object({
  description: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  package: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
  tools: Type.Optional(list(32)),
  model: Type.Optional(Type.String({ pattern: modelSelector.source, description: "Model for this call only when no category is active. Inherited fallbacks are disabled unless fallbackModels is supplied here too." })),
  modelCategory: Type.Optional(Type.Union([Type.Null(), ...modelCategories.map((category) => Type.Literal(category))], { description: "Choose a model category for this call, or null to clear the profile category and use the model/default." })),
  fallbackModels: Type.Optional(list(8)),
  thinking: Type.Optional(Type.Union([Type.Literal(false), ...thinkingLevels.map((level) => Type.Literal(level))])),
  systemPromptMode: Type.Optional(Type.Union([Type.Literal("append"), Type.Literal("replace")])),
  timeoutMs: Type.Optional(integer(1, 2_147_483_647)),
  maxSubagentDepth: Type.Optional(integer(0)),
  defaultContext: Type.Optional(Type.Union([Type.Literal("fresh"), Type.Literal("fork")])),
  inheritProjectContext: Type.Optional(Type.Boolean()),
  inheritSkills: Type.Optional(Type.Boolean()),
  skill: Type.Optional(list()),
  skills: Type.Optional(list()),
  skillPath: Type.Optional(list()),
  defaultReads: Type.Optional(list()),
  memory: Type.Optional(Type.Union([Type.Null(), Type.Object({
    scope: Type.Union([Type.Literal("project"), Type.Literal("user")]), path: Type.String({ minLength: 1, maxLength: 4096 }),
  }, { additionalProperties: false })])),
  extensions: Type.Optional(list()),
  subagentOnlyExtensions: Type.Optional(list()),
  turnBudget: Type.Optional(Type.Object({ maxTurns: integer(1), graceTurns: Type.Optional(integer(0)) }, { additionalProperties: false })),
  toolBudget: Type.Optional(Type.Object({
    hard: integer(1), soft: Type.Optional(integer(1)),
    block: Type.Optional(Type.Union([Type.Literal("*"), Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })])),
  }, { additionalProperties: false })),
  completionGuard: Type.Optional(Type.Boolean()),
  instructions: Type.Optional(Type.String({ minLength: 1, maxLength: instructionBytes, description: "Replace the profile’s Markdown body, not the task (up to 32 KiB)." })),
}, { additionalProperties: false, description: "Replace agent profile settings for this task only. Omit when allowOverride is false. Cannot change name or allowOverride." });

type RawOverrides = Static<typeof childOverridesSchema>;
export type ChildOverrides = Partial<AgentSettings> & { instructions?: string };

/** Read data fields without invoking accessors or allowing schema coercion. */
function readData(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object" || depth > 3) throw new Error("overrides must contain only JSON values.");
  if (Array.isArray(value)) {
    if (value.length > 512 || Reflect.ownKeys(value).length !== value.length + 1) throw new Error("Invalid overrides list.");
    return Array.from({ length: value.length }, (_, i) => {
      const field = Object.getOwnPropertyDescriptor(value, i);
      if (!field || !("value" in field)) throw new Error("Invalid overrides list entry.");
      return readData(field.value, depth + 1);
    });
  }
  if (![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new Error("Invalid overrides object.");
  const fields = Object.getOwnPropertyDescriptors(value);
  return Object.fromEntries(Reflect.ownKeys(fields).map((key) => {
    if (typeof key !== "string" || !("value" in fields[key])) throw new Error("Invalid overrides field.");
    return [key, readData(fields[key].value, depth + 1)];
  }));
}

export function readChildOverrides(value: unknown): ChildOverrides | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("overrides must be an object with agent profile settings.");
  const raw = readData(value) as RawOverrides;
  if (!Value.Check(childOverridesSchema, raw)) {
    const error = Value.Errors(childOverridesSchema, raw)[0];
    throw new Error(`Invalid overrides${error?.instancePath?.replaceAll("/", ".") ?? ""}: ${error?.message ?? "use supported profile settings; name and allowOverride cannot be changed"}.`);
  }
  if (raw.skill !== undefined && raw.skills !== undefined) throw new Error("Invalid overrides: use skill or skills, not both.");
  if (raw.instructions !== undefined && (!raw.instructions.trim() || Buffer.byteLength(raw.instructions) > instructionBytes || raw.instructions.includes("\0"))) {
    throw new Error("overrides.instructions must be non-blank text of at most 32 KiB without NUL characters.");
  }
  try {
    const parsed = parseAgentSettings({ ...raw, modelCategory: raw.modelCategory ?? undefined });
    // Omitted keys are untouched. Null intentionally clears memory or category.
    return Object.fromEntries(Object.keys(raw).map((key) => {
      if (key === "instructions") return [key, raw.instructions];
      const field = key === "skill" ? "skills" : key as keyof AgentSettings;
      return [field, parsed[field]];
    }));
  } catch (error) {
    throw new Error(`Invalid overrides: ${error instanceof Error ? error.message : "invalid profile settings"}`);
  }
}

/** Check model-provided overrides before Pi drops optional nulls or coerces strings. */
export function validateRawChildOverrides(input: unknown): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const read = (item: unknown) => {
    if (item && typeof item === "object" && Object.hasOwn(item, "overrides")) readChildOverrides((item as { overrides: unknown }).overrides);
  };
  read(input);
  const tasks = (input as { tasks?: unknown }).tasks;
  if (Array.isArray(tasks)) for (const task of tasks) read(task);
}
