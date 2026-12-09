import type { TodoTask } from "./state.ts";

type Blocker = { id: number; subject?: string; status: "pending" | "in_progress" | "deleted" | "missing" };
export type TodoReadiness = {
  id: number;
  state: "in_progress" | "ready" | "blocked" | "completed" | "deleted";
  waitingOn: Blocker[];
};

/** Derived from the full branch, even when a prerequisite is hidden by a view filter. */
export function todoReadiness(task: TodoTask, tasks: ReadonlyMap<number, TodoTask>): TodoReadiness {
  const { id, status } = task;
  const waitingOn: Blocker[] = [];
  if (status === "completed" || status === "deleted") return { id, state: status, waitingOn };
  for (const depId of task.blockedBy ?? []) {
    const dep = tasks.get(depId);
    if (!dep) waitingOn.push({ id: depId, status: "missing" });
    else if (dep.status !== "completed") waitingOn.push({ id: dep.id, subject: dep.subject, status: dep.status });
  }
  return { id, state: waitingOn.length ? "blocked" : status === "pending" ? "ready" : status, waitingOn };
}

export function waitingSummary({ waitingOn }: TodoReadiness): string {
  return waitingOn.map(({ id, subject, status }) => {
    const label = status === "in_progress" ? "in progress" : status;
    return `#${id}${subject ? ` ${subject}` : ""} (${label}${status === "deleted" || status === "missing" ? "; unlink or replace" : ""})`;
  }).join("; ");
}

export const readinessLabel = { in_progress: "In progress", ready: "Ready", blocked: "Blocked", completed: "Completed", deleted: "Deleted" } as const;

export function todoListView(tasks: readonly TodoTask[], byId: ReadonlyMap<number, TodoTask>) {
  const readiness: TodoReadiness[] = [];
  const groups = new Map<TodoReadiness["state"], string[]>();
  for (const task of tasks) {
    const item = todoReadiness(task, byId);
    readiness.push(item);
    const line = `${todoLine(task)}${item.waitingOn.length ? ` · waiting for ${waitingSummary(item)}` : ""}`;
    const group = groups.get(item.state);
    if (group) group.push(line); else groups.set(item.state, [line]);
  }
  const text = (Object.keys(readinessLabel) as TodoReadiness["state"][]).flatMap((state) => {
    const group = groups.get(state);
    return group ? [`${readinessLabel[state]}:\n${group.join("\n")}`] : [];
  }).join("\n\n") || "No tasks.";
  return { text, readiness };
}

const openStates = ["in_progress", "ready", "blocked"] as const;
const rowsPerGroup = 5;
const blockersPerRow = 3;
type CompactRow = Pick<TodoTask, "id" | "subject" | "status"> & { waitingOn: Blocker[]; waitingOnCount: number };
export type TodoCompactSummary = {
  groups: Record<typeof openStates[number], { total: number; rows: CompactRow[] }>;
  completed: number;
  deleted: number;
};

function compactLabel(text: string, limit: number): string {
  const clipped = text.length > limit;
  const label = (clipped ? text.slice(0, limit - 1) : text).toWellFormed().replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  return clipped ? `${label}…` : label;
}

/** A bounded read for choosing work, not another representation of saved state. */
export function compactTodoListView(tasks: readonly TodoTask[], byId: ReadonlyMap<number, TodoTask>) {
  const compact: TodoCompactSummary = {
    groups: { in_progress: { total: 0, rows: [] }, ready: { total: 0, rows: [] }, blocked: { total: 0, rows: [] } },
    completed: 0, deleted: 0,
  };
  for (const task of tasks) {
    const item = todoReadiness(task, byId);
    if (item.state === "completed" || item.state === "deleted") { compact[item.state]++; continue; }
    const group = compact.groups[item.state];
    group.total++;
    if (group.rows.length >= rowsPerGroup) continue;
    group.rows.push({ id: task.id, subject: compactLabel(task.subject, 96), status: task.status, waitingOnCount: item.waitingOn.length,
      waitingOn: item.waitingOn.slice(0, blockersPerRow).map(({ subject, ...blocker }) => subject === undefined ? blocker : { ...blocker, subject: compactLabel(subject, 48) }) });
  }
  if (!tasks.length) return { text: "No tasks.", compact };
  const sections: string[] = [];
  for (const state of openStates) {
    const { total, rows } = compact.groups[state];
    if (!total) continue;
    const lines = rows.map(({ id, subject, status, waitingOn, waitingOnCount }) => {
      const more = waitingOnCount - waitingOn.length;
      return `[${status}] #${id} ${subject}${waitingOnCount ? ` · waiting for ${waitingSummary({ id, state, waitingOn })}${more ? `; +${more} more` : ""}` : ""}`;
    });
    sections.push(`${readinessLabel[state]} (${total}):\n${lines.join("\n")}${total > rows.length ? `\n… ${total - rows.length} more` : ""}`);
  }
  if (!sections.length) sections.push("No open tasks match this view.");
  if (compact.completed) sections.push(`Completed: ${compact.completed} (not listed).`);
  if (compact.deleted) sections.push(`Deleted: ${compact.deleted} (not listed).`);
  sections.push('Use get with a task ID for details, or list with view="full" for all matching tasks.');
  return { text: sections.join("\n\n"), compact };
}

export function todoLine(task: TodoTask): string {
  return `[${task.status}] #${task.id} ${task.subject}${task.status === "in_progress" && task.activeForm ? ` (${task.activeForm})` : ""}`;
}
