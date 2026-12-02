import { opendir, realpath } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toolCard } from "../../core/tool-cards.ts";
import { resolveWorkflowGrants } from "./grants.ts";
import { compileIsolatedWorkflow } from "./isolated.ts";
import { checkWorkflowDirectory, readSavedWorkflow, workflowDirectories, WORKFLOW_NAME } from "./saved.ts";
import { compileWorkflow, parseWorkflow, type CompiledWorkflow } from "./script.ts";

const namePattern = new RegExp(WORKFLOW_NAME);
const maxEntries = 512;
const maxCandidates = 64;

export interface WorkflowSnapshot {
  readonly name: string;
  readonly path: string;
  readonly source: string;
  readonly compiled: CompiledWorkflow;
  readonly grants: readonly string[];
}

export function displayLine(text: string, length = 100): string {
  return Array.from(stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, " ")).slice(0, length).join("");
}

export async function inspectWorkflow(cwd: string, name: string): Promise<WorkflowSnapshot> {
  const { path, source } = await readSavedWorkflow(cwd, name);
  if (parseWorkflow(source, path).meta.isolated) return { name, path, source, ...compileIsolatedWorkflow(source, path) };
  const compiled = compileWorkflow(source, path);
  return { name, path, source, compiled, grants: resolveWorkflowGrants(compiled.meta.tools) };
}

export async function listSavedWorkflows(cwd: string): Promise<{ workflows: WorkflowSnapshot[]; skipped: number }> {
  const root = await realpath(cwd);
  const directories = workflowDirectories(root);
  const location = directories.at(-1)!;
  const names: string[] = [];
  try {
    for (const path of directories) await checkWorkflowDirectory(path);
    let entries = 0;
    for await (const entry of await opendir(location)) {
      if (++entries > maxEntries) throw new Error(`Workflow directory has more than ${maxEntries} entries.`);
      const match = entry.name.endsWith(".js") && entry.name.slice(0, -3);
      if (!match || !namePattern.test(match)) continue;
      names.push(match);
      if (names.length > maxCandidates) throw new Error(`Workflow directory has more than ${maxCandidates} candidates.`);
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { workflows: [], skipped: 0 };
    throw error;
  }
  const workflows: WorkflowSnapshot[] = [];
  for (const name of names.sort()) {
    try { workflows.push(await inspectWorkflow(cwd, name)); } catch { /* invalid entries are counted, never loaded */ }
  }
  return { workflows, skipped: names.length - workflows.length };
}

export function registerWorkflowCatalog(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "list_factorio_workflows",
    label: "List saved Factorio workflows",
    description: "List existing saved Factorio workflow scripts in this workspace, without running them. Start here to find or smoke-test a saved workflow. If none exist, say so; an inline smoke test would be a separate test, not a test of a saved script. For past runs use list_factorio_workflow_runs instead.",
    promptSnippet: "Discover saved Factorio scripts before choosing one to validate, run, or smoke-test",
    promptGuidelines: [
      "For a request to smoke-test a Factorio workflow, start with list_factorio_workflows, not run history or a filesystem search. Validate the chosen saved script with workflow_validate_saved and then call workflow_run on its exact name.",
      "If no saved scripts are listed, say no saved workflow was tested. An isolated inline smoke test is a separate engine test; never report it as a saved-script test.",
    ],
    parameters: Type.Object({}, { additionalProperties: false }), exposure: "model-only",
    ...toolCard("Saved Factorio workflows"),
    async execute(_id, _args, signal, _update, ctx) {
      const result = (text: string, workflows: unknown[] = [], skipped = 0, isError = false) => ({
        content: [{ type: "text" as const, text }], details: { workflows, skipped }, isError,
      });
      if (signal?.aborted) return result("Workflow catalog request cancelled.", [], 0, true);
      if (!ctx.isProjectTrusted()) return result("Saved workflow discovery requires a trusted Pi project.", [], 0, true);
      try {
        const catalog = await listSavedWorkflows(ctx.cwd);
        if (signal?.aborted) return result("Workflow catalog request cancelled.", [], 0, true);
        const workflows = catalog.workflows.map(({ name, compiled, grants }) => ({
          name, description: displayLine(compiled.meta.description), mode: compiled.meta.isolated ? "isolated" : "host", tools: grants,
        }));
        const heading = workflows.length ? "Saved Factorio workflows (use the exact name):" : "No runnable saved Factorio workflows in this workspace.";
        const next = workflows.length ? "To check a script use workflow_validate_saved({name}); to start a new run use workflow_run({name})."
          : "Past runs are not saved scripts. To test the engine separately, use workflow_validate({source}) then workflow_run_inline({source}) with a pure isolated script if requested.";
        return result([heading, ...workflows.map(({ name, description, mode, tools }) => `- ${name} [${mode}; declared activities: ${tools.join(", ") || "none"}] — ${description}`),
          ...(catalog.skipped ? [`Skipped ${catalog.skipped} invalid workflow file(s).`] : []), next].join("\n"), workflows, catalog.skipped);
      } catch (error) {
        return result(`Cannot list saved Factorio workflows: ${error instanceof Error ? error.message : "catalog unavailable"}.`, [], 0, true);
      }
    },
  });
}
