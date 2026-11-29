import { Type, type Static } from "typebox";

export const modelSelector = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/;
const instructionBytes = 32 * 1024;

export const childOverridesSchema = Type.Object({
  model: Type.Optional(Type.String({ pattern: modelSelector.source, description: "Select a model for this call only, preferably provider/model-id. No profile fallback models apply." })),
  instructions: Type.Optional(Type.String({ minLength: 1, maxLength: instructionBytes, description: "Replace the agent’s Markdown instruction body for this call only (up to 32 KiB)." })),
}, { additionalProperties: false, description: "Optional per-call settings. Omit overrides when the profile has allowOverride: false." });

export type ChildOverrides = Static<typeof childOverridesSchema>;

/** Read only explicitly supplied data fields; never coerce an override. */
export function readChildOverrides(value: unknown): ChildOverrides | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new Error("overrides must be an object with optional model and instructions fields.");
  const fields = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(fields);
  if (keys.some((key) => (key !== "model" && key !== "instructions") || !("value" in fields[key]))) {
    throw new Error("overrides only supports model and instructions.");
  }
  const overrides: ChildOverrides = {};
  if (fields.model) {
    const model = fields.model.value;
    if (typeof model !== "string" || !modelSelector.test(model)) throw new Error("overrides.model must be a valid model selector.");
    overrides.model = model;
  }
  if (fields.instructions) {
    const instructions = fields.instructions.value;
    if (typeof instructions !== "string" || !instructions.trim() || Buffer.byteLength(instructions) > instructionBytes || instructions.includes("\0")) {
      throw new Error("overrides.instructions must be non-blank text of at most 32 KiB without NUL characters.");
    }
    overrides.instructions = instructions;
  }
  return overrides;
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
