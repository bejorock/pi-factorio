import { Ajv, type ErrorObject } from "ajv";
import type { TSchema } from "typebox";
import { asRecord } from "./jsonl.ts";

export const STRUCTURED_OUTPUT_TOOL = "structured_output";
export const OUTPUT_SCHEMA_BYTES = 16 * 1024;
export const STRUCTURED_VALUE_BYTES = 48 * 1024;

const validator = new Ajv({ strict: true, ownProperties: true, addUsedSchema: false, allowUnionTypes: true });
const location = (error: ErrorObject) => `${error.instancePath.slice(0, 160) || "/"} ${error.message ?? "is invalid"}`;

// These keywords alter document scope, require asynchronous validation, or cannot
// be safely embedded unchanged inside a tool's `value` parameter.
function checkSchemaNodes(value: unknown) {
  const schema = asRecord(value);
  if (!schema) return; // The meta-schema checks whether this is a valid subschema.
  for (const keyword of ["$schema", "$id", "$ref", "$async", "definitions", "$defs"]) {
    if (Object.hasOwn(schema, keyword)) throw new Error(`outputSchema does not support ${keyword}.`);
  }
  for (const keyword of ["properties", "patternProperties", "dependencies"]) {
    const fields = asRecord(schema[keyword]);
    if (fields) {
      // Ajv deliberately skips __proto__ in properties, so reject it rather
      // than silently accepting an unconstrained value for that field.
      if (Object.hasOwn(fields, "__proto__")) throw new Error(`outputSchema does not support __proto__ in ${keyword}.`);
      for (const field of Object.values(fields)) checkSchemaNodes(field);
    }
  }
  for (const keyword of ["allOf", "anyOf", "oneOf", "items"]) {
    const items = schema[keyword];
    if (Array.isArray(items)) items.forEach(checkSchemaNodes);
    else checkSchemaNodes(items);
  }
  for (const keyword of ["additionalItems", "additionalProperties", "contains", "propertyNames", "not", "if", "then", "else"]) {
    checkSchemaNodes(schema[keyword]);
  }
}

export function compileStructuredOutput(schema: Record<string, unknown>) {
  checkSchemaNodes(schema);
  // Use a fresh wrapper for Ajv's cache, then remove it: callers can supply a
  // different schema for every job, and no schema registry should grow across runs.
  const parameters = { type: "object", properties: { value: schema }, required: ["value"], additionalProperties: false };
  try {
    const check = validator.compile(parameters);
    return {
      parameters: parameters as unknown as TSchema,
      validate(input: unknown) {
        if (!check(input)) throw new Error(`Structured output validation failed: ${location(check.errors![0])}.`);
      },
    };
  } catch (error) {
    throw new Error(`Invalid outputSchema: ${(error instanceof Error ? error.message : String(error)).slice(0, 400)}`);
  } finally { validator.removeSchema(parameters); }
}
