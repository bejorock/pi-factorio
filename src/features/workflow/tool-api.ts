import { asRecord } from "../../core/jsonl.ts";
import type { ActivityRequest, WorkflowContext } from "./engine.ts";

export const WORKFLOW_SUBAGENT = "subagent";
export const MAX_WORKFLOW_TASKS = 32;

/** One declared tool, with the same request envelope in either workflow runtime. */
export function workflowTasks(input: unknown, maxTasks = MAX_WORKFLOW_TASKS): readonly unknown[] {
  const args = asRecord(input);
  const descriptor = args && Object.getOwnPropertyDescriptor(args, "tasks");
  const tasks = descriptor && "value" in descriptor ? descriptor.value : undefined;
  if (!Array.isArray(tasks) || Reflect.ownKeys(args!).length !== 1 || !tasks.length || tasks.length > maxTasks) {
    throw new Error(`tools.subagent requires { tasks: [...] } with ${maxTasks === 1 ? "exactly one task" : `1–${maxTasks} tasks`}.`);
  }
  const values: unknown[] = [];
  for (let i = 0; i < tasks.length; i++) {
    const item = Object.getOwnPropertyDescriptor(tasks, String(i));
    if (!item || !("value" in item)) throw new Error("tools.subagent requires a plain array of tasks.");
    values.push(item.value);
  }
  return values;
}

type Tools = Readonly<Record<string, (input: unknown) => Promise<unknown>>>;
export function createWorkflowTools(grants: readonly string[], dispatch: WorkflowContext["activity"]): Tools {
  const methods = Object.fromEntries(grants.map((name) => [name, (input: unknown) => dispatch(name, input)]));
  return Object.freeze(Object.assign(Object.create(null), methods));
}

export function withTask(request: ActivityRequest, input: unknown, sequence = request.sequence): ActivityRequest {
  return { ...request, input, sequence };
}
