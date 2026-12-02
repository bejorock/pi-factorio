import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toolCard } from "../../core/tool-cards.ts";
import { resolveWorkflowGrants } from "./grants.ts";
import { MAX_SOURCE_BYTES, readSavedWorkflow, WORKFLOW_DIRECTORY, WORKFLOW_NAME } from "./saved.ts";
import { compileIsolatedWorkflow } from "./isolated.ts";
import { compileWorkflow, parseWorkflow } from "./script.ts";
import { inspectWorkflowOverrides } from "./override-validation.ts";

type Diagnostic = { code: "input" | "read" | "compile" | "grants" | "cancelled"; message: string; line?: number; column?: number };

function failure(code: Diagnostic["code"], message: string, path?: string) {
  const prefix = path ? `${path}:` : "";
  const location = code === "compile" && prefix && message.startsWith(prefix)
    ? /^(\d+):(\d+): (.*)$/s.exec(message.slice(prefix.length)) : null;
  const diagnostic: Diagnostic = {
    code,
    message: (location?.[3] ?? message).slice(0, 1_024),
    ...(location && { line: Number(location[1]), column: Number(location[2]) }),
  };
  return {
    content: [{ type: "text" as const, text: `Workflow validation failed${path ? ` (${path}${location ? `:${location[1]}:${location[2]}` : ""})` : ""}: ${diagnostic.message}` }],
    details: { valid: false, mode: "static", path, diagnostics: [diagnostic] },
    isError: true,
  };
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export function registerWorkflowValidation(pi: ExtensionAPI): void {
  async function validate(args: { source: string } | { name: string }, signal: AbortSignal | undefined, ctx: Pick<ExtensionToolContext, "cwd" | "isProjectTrusted">) {
      if (signal?.aborted) return failure("cancelled", "Validation was cancelled.");
      let path = "inline-workflow.js";
      let source: string;
      if ("source" in args) {
        if (args.source.length > MAX_SOURCE_BYTES || Buffer.byteLength(args.source) > MAX_SOURCE_BYTES) {
          return failure("input", "Workflow source is too large (256 KiB maximum).");
        }
        source = args.source;
      } else {
        if (!ctx.isProjectTrusted()) return failure("read", "Saved workflows require a trusted Pi project.");
        try { ({ path, source } = await readSavedWorkflow(ctx.cwd, args.name)); }
        catch (error) { return failure("read", messageOf(error)); }
      }
      if (signal?.aborted) return failure("cancelled", "Validation was cancelled.", path);
      let meta, statements;
      try {
        ({ meta, statements } = parseWorkflow(source, path));
        if (!meta.isolated) ({ meta } = compileWorkflow(source, path));
      } catch (error) { return failure("compile", messageOf(error), path); }
      let grants;
      try { grants = meta.isolated ? compileIsolatedWorkflow(source, path).grants : resolveWorkflowGrants(meta.tools); }
      catch (error) { return failure(error instanceof SyntaxError ? "compile" : "grants", messageOf(error), path); }
      let diagnostics;
      try {
        diagnostics = await inspectWorkflowOverrides(statements, ctx.cwd, () => ctx.isProjectTrusted(), meta.isolated === true, signal);
      } catch (error) {
        if (signal?.aborted) return failure("cancelled", "Validation was cancelled.", path);
        throw error;
      }
      const valid = !diagnostics.some(({ severity }) => severity === "error");
      const heading = valid ? `Valid workflow static checks (${path}). Declared grants: ${grants.join(", ") || "none"}.`
        : `Workflow validation failed (${path}).`;
      const notes = diagnostics.map(({ severity, line, column, message }) => `${severity}${line ? ` ${line}:${column}` : ""}: ${message}`);
      return {
        content: [{ type: "text" as const, text: [heading, "The script was not executed.", ...notes].join("\n") }],
        details: { valid, mode: "static", path, meta, grants, diagnostics },
        isError: !valid,
      };
  }
  const common = "Checks syntax, metadata, grants, and visible agent overrides. It never runs or saves anything. Review warnings even when valid; computed requests are checked at runtime.";
  pi.registerTool({
    name: "workflow_validate", label: "Validate inline workflow", exposure: "model-only",
    ...toolCard("Validate inline workflow"),
    description: `Check exact inline Factorio JavaScript supplied as source. ${common} For a saved script use workflow_validate_saved.`,
    parameters: Type.Object({ source: Type.String({ minLength: 1, maxLength: MAX_SOURCE_BYTES, description: "Exact JavaScript source, not a filename, path, run ID, or draft ID." }) }, { additionalProperties: false }),
    execute: async (_id, args, signal, _update, ctx) => Object.keys(args).length === 1 && typeof args.source === "string" && args.source.length > 0
      ? validate({ source: args.source }, signal, ctx) : failure("input", "Pass only source to workflow_validate. For a saved name use workflow_validate_saved."),
  });
  pi.registerTool({
    name: "workflow_validate_saved", label: "Validate saved workflow", exposure: "model-only",
    ...toolCard("Validate saved workflow", ({ name }) => typeof name === "string" ? name : undefined),
    description: `Check a saved ${WORKFLOW_DIRECTORY}/<name>.js script. Get its exact name from list_factorio_workflows. ${common}`,
    parameters: Type.Object({ name: Type.String({ pattern: WORKFLOW_NAME, description: "Exact saved workflow filename stem, without .js or directories." }) }, { additionalProperties: false }),
    execute: async (_id, args, signal, _update, ctx) => Object.keys(args).length === 1 && typeof args.name === "string"
      ? validate({ name: args.name }, signal, ctx) : failure("input", "Pass only name to workflow_validate_saved. For inline source use workflow_validate."),
  });
}
