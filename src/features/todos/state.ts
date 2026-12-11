import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { compactTodoListView, readinessLabel, todoLine, todoListView, todoReadiness, waitingSummary, type TodoCompactSummary, type TodoReadiness } from "./readiness.ts";

export const TODO_ENTRY = "factorio.todo.v1";
const MAX_ID = Number.MAX_SAFE_INTEGER - 1;
const id = Type.Integer({ minimum: 1, maximum: MAX_ID });
const ids = Type.Array(id);
const status = Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed"), Type.Literal("deleted")], {
  description: "Update can set pending, in_progress, or completed. Use delete to remove a task. List can filter deleted tasks with includeDeleted: true.",
});
const action = Type.Union([Type.Literal("create"), Type.Literal("update"), Type.Literal("list"), Type.Literal("get"), Type.Literal("delete"), Type.Literal("clear")]);
const subject = Type.String({ minLength: 1, description: "Short imperative task name, e.g. 'Test replay'." });
const fields = {
  description: Type.Optional(Type.String()),
  activeForm: Type.Optional(Type.String({ description: "Present-continuous activity label, e.g. 'testing replay'." })),
  owner: Type.Optional(Type.String()),
  metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
};
const spec = Type.Object({ subject, ...fields, blockedBy: Type.Optional(ids) }, { additionalProperties: false });
export const todoParameters = Type.Object({
  action, subject: Type.Optional(subject), ...fields, blockedBy: Type.Optional(ids),
  tasks: Type.Optional(Type.Array(spec, { minItems: 1, description: "Batch create only. Use tasks or subject, never both." })),
  id: Type.Optional(id), status: Type.Optional(status),
  addBlockedBy: Type.Optional(ids), removeBlockedBy: Type.Optional(ids), includeDeleted: Type.Optional(Type.Boolean()),
  view: Type.Optional(Type.Union([Type.Literal("compact"), Type.Literal("full")], {
    description: "List only. compact shows a bounded open-work summary and counts; full (default) returns every matching task.",
  })),
}, { additionalProperties: false });
const taskSchema = Type.Object({ ...spec.properties, id, status }, { additionalProperties: false });
const snapshotSchema = Type.Object({
  // Origin of this mutation, not the current reader. Pi can copy entries into a fork.
  origin: Type.Optional(Type.Object({ sessionId: Type.String(), branchId: Type.String() }, { additionalProperties: false })),
  version: Type.Literal(1), revision: Type.String({ pattern: "^[0-9a-f-]{36}$" }),
  tasks: Type.Array(taskSchema), nextId: Type.Integer({ minimum: 1, maximum: MAX_ID + 1 }),
}, { additionalProperties: false });

type Status = Static<typeof status>;
export type TodoParams = Static<typeof todoParameters>;
type Task = Static<typeof taskSchema>;
export type TodoTask = Readonly<Task>;
export type TodoState = Readonly<Omit<Static<typeof snapshotSchema>, "revision" | "tasks"> & { revision: string | null; tasks: readonly TodoTask[] }>;
export const EMPTY_TODOS: TodoState = Object.freeze({ version: 1, revision: null, tasks: Object.freeze([]), nextId: 1 });
export type MutationAction = "create" | "update" | "delete" | "clear";
export type TodoResult =
  | { kind: "changed"; state: TodoState; action: MutationAction; taskIds: number[]; text: string; tasks?: TodoTask[] }
  | { kind: "read"; text: string; tasks?: TodoTask[]; blocks?: number[]; readiness?: TodoReadiness[]; compact?: TodoCompactSummary };

const entries = Object.entries;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const actions: Record<TodoParams["action"], string[]> = {
  create: ["subject", "tasks", ...Object.keys(fields), "blockedBy"],
  update: ["id", "subject", ...Object.keys(fields), "status", "addBlockedBy", "removeBlockedBy"],
  list: ["status", "includeDeleted", "view"], get: ["id"], delete: ["id"], clear: [],
};

// Validate plain JSON without imposing a byte or nesting limit of our own.
function validateJson(value: unknown): void {
  type Step = { visit: unknown } | { leave: object };
  const pending: Step[] = [{ visit: value }];
  const ancestors = new Set<object>();
  while (pending.length) {
    const step = pending.pop()!;
    if ("leave" in step) { ancestors.delete(step.leave); continue; }
    const item = step.visit;
    if (item === null || typeof item === "string" || typeof item === "boolean" || typeof item === "number" && Number.isFinite(item)) continue;
    if (!Array.isArray(item) && !record(item)) throw new Error("Todo data must be JSON.");
    if (ancestors.has(item)) throw new Error("Todo data must not contain circular references.");
    ancestors.add(item);
    pending.push({ leave: item });
    if (Array.isArray(item)) {
      for (const child of item) pending.push({ visit: child });
    } else {
      for (const [key, child] of entries(item)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") throw new Error("Reserved key in Todo data.");
        pending.push({ visit: child });
      }
    }
  }
}
const metadata = (value: Record<string, unknown> | undefined) =>
  value && Object.keys(value).length ? JSON.parse(JSON.stringify(value)) as Record<string, unknown> : undefined;
const name = (value: string) => {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("Todo subject must not be blank.");
  return trimmed;
};

export function normalizeTodo(input: unknown): TodoParams {
  if (!record(input) || input.action !== "create") return parse(input);
  let tasks: unknown = input.tasks;
  if (typeof tasks === "string") {
    try { tasks = JSON.parse(tasks); } catch { throw new Error("tasks must be an array of task objects."); }
  }
  if (!Array.isArray(tasks) || !tasks.some((item) => typeof item === "string")) {
    return parse(tasks === input.tasks ? input : { ...input, tasks });
  }
  const decoded = tasks.map((item: unknown, index: number) => {
    if (typeof item !== "string") return item;
    let value: unknown;
    try { value = JSON.parse(item); } catch { /* described by the indexed error below */ }
    if (!record(value)) throw new Error(`tasks[${index}] must be a task object.`);
    return value;
  });
  return parse({ ...input, tasks: decoded });
}

function parse(input: unknown): TodoParams {
  if (!record(input)) throw new Error("Invalid Todo arguments. Expected a JSON object.");
  validateJson(input);
  if (!Value.Check(todoParameters, input)) throw new Error("Invalid Todo arguments. Check the fields and types for the requested action.");
  const params = input as TodoParams;
  const extra = Object.keys(params).find((key) => key !== "action" && !actions[params.action].includes(key));
  if (extra) throw new Error(`${params.action} does not accept ${extra}.`);
  if (params.action === "update" && params.status === "deleted") throw new Error("Use action: delete to remove a task.");
  return params;
}

function dependency(tasks: ReadonlyMap<number, TodoTask>, target: number, self?: number): void {
  if (target === self) throw new Error(`Cannot block #${self} on itself.`);
  const task = tasks.get(target);
  if (!task) throw new Error(`Dependency #${target} does not exist.`);
  if (task.status === "deleted") throw new Error(`Dependency #${target} is deleted.`);
}
function reaches(tasks: ReadonlyMap<number, TodoTask>, starts: number[], target: number): boolean {
  const seen = new Set<number>();
  const queue = [...starts];
  while (queue.length) {
    const id = queue.pop()!;
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of tasks.get(id)?.blockedBy ?? []) if (!seen.has(next)) queue.push(next);
  }
  return false;
}
const transitions: Record<Status, readonly Status[]> = {
  pending: ["pending", "in_progress", "completed"],
  in_progress: ["in_progress", "pending", "completed"],
  completed: ["completed"], deleted: ["deleted"],
};
const unique = (values: number[]) => [...new Set(values)];
function optional<K extends "description" | "activeForm" | "owner" | "blockedBy" | "metadata">(task: Task, key: K, value: Task[K]): void {
  if (value === undefined || value === "" || Array.isArray(value) && !value.length) delete task[key];
  else task[key] = value;
}
function change(state: TodoState, action: MutationAction, tasks: TodoTask[], nextId: number,
  changed: TodoTask[], text: string, taskIds = changed.map(({ id }) => id)): TodoResult {
  const snapshot = { ...state, tasks, nextId, revision: randomUUID() };
  return { kind: "changed", state: snapshot, action, taskIds, text, tasks: changed };
}

export function applyTodo(state: TodoState, input: unknown): TodoResult {
  const p = parse(input);
  const all = state.tasks;
  const byId = new Map(all.map((task) => [task.id, task]));
  const find = () => {
    if (p.id === undefined) throw new Error(`id required for ${p.action}.`);
    const task = byId.get(p.id);
    if (!task) throw new Error(`#${p.id} not found on this branch.`);
    return task;
  };
  switch (p.action) {
    case "create": {
      if ((p.subject === undefined) === (p.tasks === undefined)) throw new Error("Create requires either subject or tasks, not both.");
      if (p.tasks && [...Object.keys(fields), "blockedBy"].some((key) => Object.hasOwn(p, key))) throw new Error("Batch create takes per-task fields inside tasks[].");
      const specs = p.tasks ?? [{ ...p, subject: p.subject! }];
      if (state.nextId + specs.length - 1 > MAX_ID) throw new Error("Todo task IDs exhausted. Clear the list before adding more.");
      const created = specs.map((item, index) => {
        const newTask: Task = { id: state.nextId + index, subject: name(item.subject), status: "pending" };
        const deps = unique(item.blockedBy ?? []);
        for (const dep of deps) {
          if (dep >= state.nextId && dep < state.nextId + specs.length && p.tasks) throw new Error(`Dependency #${dep} is a sibling in this batch. Create the prerequisite first.`);
          dependency(byId, dep, newTask.id);
        }
        optional(newTask, "description", item.description);
        optional(newTask, "activeForm", item.activeForm);
        optional(newTask, "owner", item.owner);
        optional(newTask, "blockedBy", deps);
        optional(newTask, "metadata", metadata(item.metadata));
        return newTask;
      });
      return change(state, p.action, [...all, ...created], state.nextId + created.length, created, created.map((task) => `Created #${task.id}: ${task.subject} (pending)`).join("\n"));
    }
    case "list": {
      const tasks = all.filter((task) => (p.includeDeleted || task.status !== "deleted") && (p.status === undefined || task.status === p.status));
      return p.view === "compact"
        ? { kind: "read", ...compactTodoListView(tasks, byId) }
        : { kind: "read", tasks, ...todoListView(tasks, byId) };
    }
    case "get": {
      const task = find();
      const item = todoReadiness(task, byId);
      const blocks = all.filter((other) => other.blockedBy?.includes(task.id)).map(({ id }) => id);
      return { kind: "read", tasks: [task], blocks, readiness: [item], text: [todoLine(task),
        `Readiness: ${readinessLabel[item.state]}`, item.waitingOn.length && `Waiting for: ${waitingSummary(item)}`,
        task.description, task.owner && `Owner: ${task.owner}`,
        task.blockedBy?.length && `Depends on: ${task.blockedBy.map((id) => `#${id}`).join(", ")}`,
        blocks.length && `Blocks: ${blocks.map((id) => `#${id}`).join(", ")}`,
      ].filter(Boolean).join("\n") };
    }
    case "delete": {
      const task = find();
      if (task.status === "deleted") throw new Error(`#${task.id} is already deleted.`);
      const next: TodoTask = { ...task, status: "deleted" };
      return change(state, p.action, all.map((t) => t === task ? next : t), state.nextId, [next], `Deleted #${task.id}: ${task.subject}`);
    }
    case "clear":
      return all.length ? change(state, p.action, [], 1, [], `Cleared ${all.length} tasks.`, all.map(({ id }) => id)) : { kind: "read", text: "No change: Todo list is already empty." };
    case "update": {
      const task = find();
      if (!["subject", ...Object.keys(fields), "status"].some((key) => Object.hasOwn(p, key)) && !p.addBlockedBy?.length && !p.removeBlockedBy?.length) throw new Error("Update requires at least one mutable field.");
      const next = { ...task, status: p.status ?? task.status };
      if (!transitions[task.status].includes(next.status)) throw new Error(`Illegal transition ${task.status} → ${next.status}.`);
      if (p.subject !== undefined) next.subject = name(p.subject);
      for (const key of ["description", "activeForm", "owner"] as const) if (p[key] !== undefined) optional(next, key, p[key]);
      if (p.metadata !== undefined) {
        const merged = { ...task.metadata };
        for (const [key, value] of entries(p.metadata)) {
          if (value === null) delete merged[key];
          else merged[key] = value;
        }
        optional(next, "metadata", metadata(merged));
      }
      const removed = new Set(p.removeBlockedBy);
      const blockedBy = new Set((task.blockedBy ?? []).filter((id) => !removed.has(id)));
      const added = unique(p.addBlockedBy ?? []);
      for (const dep of added) dependency(byId, dep, task.id);
      if (reaches(byId, added, task.id)) throw new Error("The dependency would create a cycle.");
      for (const dep of added) blockedBy.add(dep);
      optional(next, "blockedBy", [...blockedBy]);
      if (isDeepStrictEqual(next, task)) return { kind: "read", text: `No change: #${task.id} already matches (status: ${task.status}).`, tasks: [task] };
      const transition = next.status !== task.status ? ` (${task.status} → ${next.status})` : "";
      return change(state, p.action, all.map((t) => t === task ? next : t), state.nextId, [next], `Updated #${task.id}${transition}`);
    }
  }
}

function validGraph(tasks: ReadonlyMap<number, TodoTask>, nextId: number): boolean {
  const remaining = new Map<number, number>();
  const dependents = new Map<number, number[]>();
  const ready: number[] = [];
  for (const [id, task] of tasks) {
    if (id >= nextId || !task.subject.trim()) return false;
    const deps = task.blockedBy ?? [];
    remaining.set(id, deps.length);
    if (!deps.length) ready.push(id);
    for (const dep of deps) {
      if (!tasks.has(dep)) return false;
      const group = dependents.get(dep);
      if (group) group.push(id);
      else dependents.set(dep, [id]);
    }
  }
  for (let i = 0; i < ready.length; i++) {
    for (const id of dependents.get(ready[i]) ?? []) {
      const count = remaining.get(id)! - 1;
      remaining.set(id, count);
      if (!count) ready.push(id);
    }
  }
  return ready.length === tasks.size;
}

export function parseTodoSnapshot(data: unknown): TodoState | undefined {
  try {
    validateJson(data);
    if (Value.Check(snapshotSchema, data)) {
      const tasks = new Map(data.tasks.map((task) => [task.id, task]));
      if (tasks.size === data.tasks.length && validGraph(tasks, data.nextId)) return data;
    }
  } catch { /* malformed stored JSON fails closed */ }
}

export function restoreTodos(branch: readonly { type: string; customType?: string; data?: unknown }[]): TodoState {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "custom" || entry.customType !== TODO_ENTRY) continue;
    const snapshot = parseTodoSnapshot(entry.data);
    if (snapshot) return snapshot;
    throw new Error("The latest Factorio Todo snapshot is invalid. Switch branches or inspect the saved session before writing new tasks.");
  }
  return EMPTY_TODOS;
}
