import { opendir, realpath } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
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
