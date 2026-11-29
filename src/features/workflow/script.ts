import { compileFunction } from "node:vm";
import { parse } from "acorn";
import type { Expression, Node, Program } from "acorn";
import { runWorkflow } from "./engine.ts";
import type { WorkflowContext, WorkflowOptions, WorkflowResult } from "./engine.ts";

export interface WorkflowMetadata {
  readonly name: string;
  readonly description: string;
  readonly phases: readonly string[];
  readonly tools?: readonly string[];
  readonly recoverable?: boolean;
  readonly agentReplay?: boolean;
  readonly parallelRelaunch?: boolean;
  readonly isolated?: boolean;
}

export type PhaseStatus = "pending" | "active" | "visited" | "skipped";

export interface WorkflowProgress {
  readonly status: "running" | WorkflowResult<unknown>["status"];
  readonly phases: readonly { readonly title: string; readonly status: PhaseStatus }[];
}

export interface WorkflowScriptOptions extends WorkflowOptions {
  readonly onProgress?: (progress: WorkflowProgress) => void | PromiseLike<void>;
}

export interface CompiledWorkflow {
  readonly meta: WorkflowMetadata;
  readonly run: (args: unknown, options: WorkflowScriptOptions) => Promise<WorkflowResult<unknown>>;
}

type ScriptBody = (
  args: unknown,
  activity: WorkflowContext["activity"],
  phase: (title: string) => void,
  signal: AbortSignal,
  state?: ReturnType<typeof scriptState>,
) => Promise<unknown>;

function scriptState(activity: WorkflowContext["activity"]) {
  return Object.freeze({
    get: (key: string) => activity("workflow_state", { op: "get", key }),
    set: (key: string, value: unknown, { expectedRevision }: { expectedRevision?: number | null } = {}) =>
      activity("workflow_state", { op: "set", key, value, ...(expectedRevision !== undefined && { expectedRevision }) }),
    delete: (key: string, { expectedRevision }: { expectedRevision?: number | null } = {}) =>
      activity("workflow_state", { op: "delete", key, ...(expectedRevision !== undefined && { expectedRevision }) }),
    list: (options: { prefix?: string; after?: string; limit?: number } = {}) => activity("workflow_state", { ...options, op: "list" }),
  });
}

export function parseWorkflow(source: string, filename = "workflow.js") {
  let program: Program;
  try {
    program = parse(source, {
      ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true, locations: true,
    });
  } catch (error) {
    if (!(error instanceof SyntaxError) || !("loc" in error)) throw error;
    const { line, column } = error.loc as { line: number; column: number };
    throw new SyntaxError(`${filename}:${line}:${column + 1}: ${error.message}`, { cause: error });
  }

  const invalid = (message: string, node?: Node): never => {
    const where = node?.loc?.start;
    throw new SyntaxError(`${filename}:${where?.line ?? 1}:${(where?.column ?? 0) + 1}: ${message}`);
  };
  const [header, ...body] = program.body;
  if (!header || header.type !== "ExportNamedDeclaration" || header.declaration?.type !== "VariableDeclaration" ||
      header.declaration.kind !== "const" || header.declaration.declarations.length !== 1) {
    return invalid("Workflow must start with export const meta.", header);
  }
  const [{ id, init }] = header.declaration.declarations;
  if (id.type !== "Identifier" || id.name !== "meta") return invalid("Workflow must start with export const meta.", id);
  if (init?.type !== "ObjectExpression") return invalid("Workflow meta must be an object literal.", init ?? id);
  for (const statement of body) {
    if (statement.type === "ImportDeclaration" || statement.type.startsWith("Export")) {
      invalid("Imports and exports are not supported after workflow metadata.", statement);
    }
  }

  const fields = new Map<string, Expression>();
  for (const property of init.properties) {
    if (property.type !== "Property" || property.computed || property.shorthand || property.method || property.kind !== "init") {
      return invalid("Workflow meta accepts only literal properties.", property);
    }
    const key = property.key.type === "Identifier" ? property.key.name :
      property.key.type === "Literal" ? property.key.value : undefined;
    if (key !== "name" && key !== "description" && key !== "phases" && key !== "tools" && key !== "recoverable" && key !== "agentReplay" && key !== "parallelRelaunch" && key !== "isolated") return invalid("Unknown workflow metadata field.", property);
    if (fields.has(key)) return invalid(`Duplicate metadata field: ${key}.`, property);
    fields.set(key, property.value);
  }
  const literalText = (value: Expression | null | undefined, label: string): string => {
    if (value?.type !== "Literal" || typeof value.value !== "string" || !value.value.trim()) {
      return invalid(`${label} must be a non-empty string literal.`, value ?? init);
    }
    return value.value;
  };
  const declared = fields.get("phases");
  if (declared && declared.type !== "ArrayExpression") return invalid("Phases must be a literal array.", declared);
  const titles = new Set<string>();
  const phases = (declared?.elements ?? []).map((entry) => {
    const title = literalText(entry?.type === "SpreadElement" ? undefined : entry, "Phase title");
    if (titles.has(title)) return invalid(`Duplicate phase: ${title}.`, entry ?? undefined);
    titles.add(title);
    return title;
  });
  const tools = fields.get("tools");
  if (tools && tools.type !== "ArrayExpression") return invalid("Workflow tools must be a literal array.", tools);
  const toolNames = new Set<string>();
  for (const entry of tools?.elements ?? []) {
    const name = literalText(entry?.type === "SpreadElement" ? undefined : entry, "Workflow tool name");
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) return invalid(`Invalid workflow tool name: ${name}.`, entry ?? undefined);
    if (toolNames.has(name)) return invalid(`Duplicate workflow tool: ${name}.`, entry ?? undefined);
    toolNames.add(name);
  }
  const recoverable = fields.get("recoverable");
  if (recoverable && (recoverable.type !== "Literal" || typeof recoverable.value !== "boolean")) return invalid("Workflow recoverable must be a boolean literal.", recoverable);
  const isolated = fields.get("isolated");
  if (isolated && (isolated.type !== "Literal" || typeof isolated.value !== "boolean")) return invalid("Workflow isolated must be a boolean literal.", isolated);
  const agentReplay = fields.get("agentReplay");
  if (agentReplay && (agentReplay.type !== "Literal" || typeof agentReplay.value !== "boolean")) return invalid("Workflow agentReplay must be a boolean literal.", agentReplay);
  if (agentReplay?.value === true && (recoverable?.value !== true || isolated?.value === true || !toolNames.has("agent"))) {
    return invalid('agentReplay requires a saved, recoverable workflow with the "agent" grant.', agentReplay);
  }
  const parallelRelaunch = fields.get("parallelRelaunch");
  if (parallelRelaunch && (parallelRelaunch.type !== "Literal" || typeof parallelRelaunch.value !== "boolean")) return invalid("Workflow parallelRelaunch must be a boolean literal.", parallelRelaunch);
  if (parallelRelaunch?.value === true && (isolated?.value !== true || recoverable?.value !== true || toolNames.size !== 1 || !toolNames.has("agent"))) {
    return invalid('parallelRelaunch requires an isolated, recoverable workflow with only the "agent" grant.', parallelRelaunch);
  }
  if (toolNames.has("workflow_state") && (recoverable?.value !== true || agentReplay?.value === true || parallelRelaunch?.value === true)) {
    return invalid('workflow_state requires recoverable: true and cannot be combined with selective replay or relaunch.', tools);
  }
  const meta: WorkflowMetadata = Object.freeze({
    name: literalText(fields.get("name"), "Workflow name"),
    description: literalText(fields.get("description"), "Workflow description"),
    phases: Object.freeze(phases),
    ...(tools && { tools: Object.freeze([...toolNames]) }),
    ...(recoverable && { recoverable: recoverable.value === true }),
    ...(agentReplay && { agentReplay: agentReplay.value === true }),
    ...(parallelRelaunch && { parallelRelaunch: parallelRelaunch.value === true }),
    ...(isolated && { isolated: isolated.value === true }),
  });
  // Blank metadata without shifting the body.
  const padding = source.slice(0, header.end).replace(/[^\r\n\u2028\u2029]/g, " ");
  return { meta, body: padding + source.slice(header.end), statements: body };
}

/** Compile trusted JavaScript source without running its body. Not a sandbox. */
export function compileWorkflow(source: string, filename = "workflow.js"): CompiledWorkflow {
  const { meta, body } = parseWorkflow(source, filename);
  if (meta.isolated) throw new Error("Isolated workflows require the isolated runtime.");
  const script = compileFunction(
    `return async (args, activity, phase, signal${meta.tools?.includes("workflow_state") ? ", state" : ""}) => {\n"use strict";\n${body}\n};`,
    [], { filename, lineOffset: -2 },
  )() as ScriptBody;
  return wrapWorkflow(meta, script);
}

export function wrapWorkflow(meta: WorkflowMetadata, script: ScriptBody): CompiledWorkflow {
  const titles = new Set(meta.phases);
  return Object.freeze({
    meta,
    run: async (args: unknown, { onProgress, ...options }: WorkflowScriptOptions) => {
      const visited = new Set<string>();
      let active: string | undefined;
      const publish = (status: WorkflowProgress["status"]) => {
        if (!onProgress) return;
        const snapshot: WorkflowProgress = Object.freeze({
          status,
          phases: Object.freeze(meta.phases.map((title) => Object.freeze({
            title,
            status: active === title ? "active" : visited.has(title) ? "visited" : status === "completed" ? "skipped" : "pending",
          }))),
        });
        try {
          void Promise.resolve(onProgress(snapshot)).catch(() => {});
        } catch { /* progress consumers cannot change the run outcome */ }
      };

      const result = await runWorkflow(async (input, { activity, signal }) => {
        let open = true;
        const phase = (title: string) => {
          if (!open) throw new Error("Workflow phase marker is no longer active.");
          signal.throwIfAborted();
          if (typeof title !== "string") throw new TypeError("Workflow phase title must be a string.");
          if (!titles.has(title)) throw new Error(`Undeclared phase: ${title}.`);
          if (active === title) return;
          active = title;
          visited.add(title);
          publish("running");
        };
        try {
          publish("running");
          signal.throwIfAborted();
          return await script(input, activity, phase, signal, meta.tools?.includes("workflow_state") ? scriptState(activity) : undefined);
        } finally {
          open = false;
        }
      }, args, { ...options, getActivityPhase: () => active });
      active = undefined;
      publish(result.status);
      return result;
    },
  });
}
