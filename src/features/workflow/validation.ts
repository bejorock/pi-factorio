import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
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
  };
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export function registerWorkflowValidation(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "workflow_validate",
    label: "Validate workflow",
    exposure: "model-only",
    description: `Statically check a Factorio workflow draft (source) or a saved ${WORKFLOW_DIRECTORY}/<name>.js file (name). Pass exactly one. Checks syntax, metadata, tool grants, and statically visible agent overrides without executing or saving anything. Review warnings even when valid is true; computed requests are checked at runtime.`,
    parameters: Type.Object({
      source: Type.Optional(Type.String({ maxLength: MAX_SOURCE_BYTES })),
      name: Type.Optional(Type.String({ pattern: WORKFLOW_NAME })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal, _update, ctx) {
      if (signal?.aborted) return failure("cancelled", "Validation was cancelled.");
      if (!args || Object.keys(args).length !== 1 ||
          !(typeof args.source === "string" || typeof args.name === "string")) {
        return failure("input", "Pass exactly one of source or name.");
      }
      let path = "inline-workflow.js";
      let source: string;
      if (typeof args.source === "string") {
        if (args.source.length > MAX_SOURCE_BYTES || Buffer.byteLength(args.source) > MAX_SOURCE_BYTES) {
          return failure("input", "Workflow source is too large (256 KiB maximum).");
        }
        source = args.source;
      } else {
        if (!ctx.isProjectTrusted()) return failure("read", "Saved workflows require a trusted Pi project.");
        try { ({ path, source } = await readSavedWorkflow(ctx.cwd, args.name!)); }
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
        content: [{ type: "text", text: [heading, "The script was not executed.", ...notes].join("\n") }],
        details: { valid, mode: "static", path, meta, grants, diagnostics },
      };
    },
  });
}
