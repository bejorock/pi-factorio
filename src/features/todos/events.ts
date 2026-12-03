import type { MutationAction, TodoState, TodoTask } from "./state.ts";

export const todoEvents = {
  changed: "factorio:todo:changed",
  reset: "factorio:todo:reset",
  request: "factorio:todo:snapshot:request",
  snapshot: "factorio:todo:snapshot",
} as const;

export type TodoCounts = Record<TodoTask["status"], number>;
type TodoRevision = {
  version: 1;
  sessionId: string;
  revision: string | null;
  counts: TodoCounts;
};
export type TodoChanged = TodoRevision & { action: MutationAction; previousRevision: string | null; taskIds: readonly number[] };
export type TodoReset = TodoRevision & { reason: "session_start" | "session_tree" | "session_compact" };
export type TodoSnapshotRequest = { version: 1; requestId: string; sessionId?: string };
export type TodoSnapshot = TodoRevision & {
  requestId: string;
  tasks: readonly (Pick<TodoTask, "id" | "subject" | "status" | "activeForm"> & { blockedBy?: readonly number[] })[];
};

export function countTodos(tasks: readonly TodoTask[]): TodoCounts {
  const counts: TodoCounts = { pending: 0, in_progress: 0, completed: 0, deleted: 0 };
  for (const { status } of tasks) counts[status]++;
  return counts;
}
export function todoRevision(sessionId: string, state: TodoState): TodoRevision {
  return { version: 1, sessionId, revision: state.revision, counts: Object.freeze(countTodos(state.tasks)) };
}
export function makeSnapshot(sessionId: string, state: TodoState, requestId: string): TodoSnapshot {
  return Object.freeze({
    ...todoRevision(sessionId, state), requestId,
    tasks: Object.freeze(state.tasks.map(({ id, subject, status, activeForm, blockedBy }) => Object.freeze({
      id, subject, status, ...(activeForm ? { activeForm } : {}), ...(blockedBy ? { blockedBy: Object.freeze([...blockedBy]) } : {}),
    }))),
  });
}
export function readSnapshotRequest(value: unknown): TodoSnapshotRequest | undefined {
  if (typeof value !== "object" || !value) return;
  const { version, requestId, sessionId } = value as Partial<TodoSnapshotRequest>;
  if (version !== 1 || typeof requestId !== "string" || !/^[A-Za-z0-9_.:-]{1,96}$/.test(requestId)
    || sessionId !== undefined && (typeof sessionId !== "string" || sessionId.length > 128)) return;
  return { version, requestId, sessionId };
}
