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

      } catch (error) { return failure("compile", messageOf(error), path); }
      let grants;
      try {
        grants = meta.isolated ? compileIsolatedWorkflow(source, path).grants : resolveWorkflowGrants(meta.tools);
        if (!meta.isolated) compileWorkflow(source, path);
      }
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
  pi.registerTool({
    name: "workflow_validate", label: "Validate workflow", exposure: "model-only",
    ...toolCard("Validate workflow", ({ name }) => typeof name === "string" ? name : undefined),
    description: `Check syntax, metadata, grants, and visible agent overrides without running or saving anything. Supply exactly one of source (JavaScript text) or name (saved ${WORKFLOW_DIRECTORY}/<name>.js from list_factorio_workflows). Review warnings; computed requests are checked at runtime.`,
    parameters: Type.Object({
      source: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_SOURCE_BYTES, description: "Exact JavaScript source, not a filename, path, run ID, or draft ID." })),
      name: Type.Optional(Type.String({ pattern: WORKFLOW_NAME, description: "Exact saved workflow filename stem, without .js or directories." })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal, _update, ctx) {
      if (Object.keys(args).length === 1) {
        if (typeof args.source === "string" && args.source.length > 0) return validate({ source: args.source }, signal, ctx);
        if (typeof args.name === "string") return validate({ name: args.name }, signal, ctx);
      }
      return failure("input", "Pass exactly one of source (JavaScript text) or name (saved script) to workflow_validate.");
    },
  });
}
