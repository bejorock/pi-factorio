import { randomUUID } from "node:crypto";
import { safeTerminalText } from "../../core/tool-cards.ts";
import type { TodoState } from "./state.ts";

export const MOSHI_TODO_TOOL = "task_update";
export const MOSHI_TODO_ENTRY = "pi-tasks:event";
const taskId = "factorio-todo";
const stepStatus = { pending: "pending", in_progress: "active", completed: "done" } as const;

// Moshi 0.4.71 reads this pi-tasks transcript shape beside a task_update call.
// Factorio's own snapshot remains the only source of state. No socket or hook API is involved.
export function moshiTodoSnapshot(todos: TodoState) {
  return {
    version: 1, id: randomUUID(), type: "task.snapshot", taskId,
    createdAt: new Date().toISOString(), source: "system", reason: "manual", resume: {},
    state: {
      activeTaskId: taskId,
      tasks: { [taskId]: {
        id: taskId, title: "Factorio Todo", status: "active",
        planSteps: todos.tasks.flatMap(({ id, subject, status }) => status === "deleted" ? [] : [{
          id: `${taskId}:s${id}`, text: safeTerminalText(subject), status: stepStatus[status],
        }]),
      } },
    },
  };
}
