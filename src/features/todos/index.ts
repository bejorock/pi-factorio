import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TodoGuidance } from "../../core/settings.ts";
import { toolCard } from "../../core/tool-cards.ts";
import { toolError } from "../../core/tool-bridge.ts";
import { makeSnapshot, readSnapshotRequest, todoEvents, todoRevision, type TodoChanged, type TodoReset } from "./events.ts";
import { todoBranchStamp } from "./branch.ts";
import { MOSHI_TODO_ENTRY, MOSHI_TODO_TOOL, moshiTodoSnapshot } from "./moshi.ts";
import { applyTodo, EMPTY_TODOS, normalizeTodo, restoreTodos, TODO_ENTRY, todoParameters, type TodoState } from "./state.ts";

export type TodoView = { state: TodoState; sessionId: string; error?: string };
type ViewReason = TodoReset["reason"] | "mutation" | "agent_start" | "shutdown";
export type TodoViewObserver = (view: TodoView | undefined, reason: ViewReason, ctx: ExtensionContext) => void;
export type TodoCommitObserver = (before: TodoView, after: TodoState, ctx: ExtensionContext) => void;

export function registerTodos(pi: ExtensionAPI, observe?: TodoViewObserver, moshiCompatibility = false, guidance: TodoGuidance = {}, afterCommit?: TodoCommitObserver): void {
  let active: TodoView | undefined;
  let closed = false;
  const publish = (channel: string, payload: TodoChanged | TodoReset | ReturnType<typeof makeSnapshot>) => {
    try { pi.events.emit(channel, Object.freeze(payload)); } catch { /* event consumers do not own state */ }
  };
  const notify = (reason: ViewReason, ctx: ExtensionContext) => {
    try { observe?.(active, reason, ctx); } catch { /* presentation does not own state */ }
  };
  const read = (ctx: ExtensionContext): TodoView => {
    const sessionId = ctx.sessionManager.getSessionId();
    try { return { sessionId, state: restoreTodos(ctx.sessionManager.getBranch()) }; }
    catch { return { sessionId, state: EMPTY_TODOS, error: "The latest Factorio Todo snapshot is invalid. Switch branches or inspect the saved session before editing it." }; }
  };
  const restore = (ctx: ExtensionContext, reason: TodoReset["reason"]) => {
    const next = read(ctx);
    if (reason !== "session_start" && (!active || active.sessionId !== next.sessionId)) return;
    const previous = active;
    active = next;
    if (reason === "session_start" || previous?.state.revision !== next.state.revision || previous?.error !== next.error) {
      notify(reason, ctx);
      if (!next.error) publish(todoEvents.reset, { ...todoRevision(next.sessionId, next.state), reason });
    }
  };
  const unsubscribe = pi.events?.on(todoEvents.request, (raw) => {
    const request = readSnapshotRequest(raw);
    if (request && active && !active.error && (!request.sessionId || request.sessionId === active.sessionId)) {
      publish(todoEvents.snapshot, makeSnapshot(active.sessionId, active.state, request.requestId));
    }
  });
  pi.on("session_start", (_event, ctx) => { if (!closed) restore(ctx, "session_start"); });
  pi.on("session_tree", (_event, ctx) => { if (!closed) restore(ctx, "session_tree"); });
  pi.on("session_compact", (_event, ctx) => { if (!closed) restore(ctx, "session_compact"); });
  pi.on("agent_start", (_event, ctx) => { if (!closed && active?.sessionId === ctx.sessionManager.getSessionId()) notify("agent_start", ctx); });
  pi.on("session_shutdown", (_event, ctx) => {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    active = undefined;
    notify("shutdown", ctx);
  });

  const definition: ToolDefinition<typeof todoParameters> = {
    name: "todo",
    exposure: moshiCompatibility ? "codemode" : "direct",
    // Pi can restore a previously active codemode tool on reload; leave it callable but not declared.
    prepareLoadout: moshiCompatibility ? () => ({ hiddenDeclarations: ["todo"] }) : undefined,
    label: "Todo",
    description: "Track concrete work on the current session branch. create: pass subject or tasks[]; update: pass id and changed fields, such as status; list: pass view compact for a short in-progress, ready and blocked summary, or full for all matching tasks; get/delete: pass id; clear: reset the whole list. Delete keeps a tombstone.",
    promptSnippet: guidance.promptSnippet ?? "Track concrete multi-step work and report current progress",
    promptGuidelines: guidance.promptGuidelines ?? [
      "Use todo for concrete multi-step work or a user-requested checklist; skip trivial tasks and long-term project planning.",
      'Use list with view: "compact" to see active, ready and blocked work. Choose the next task yourself. Use get or the full list when you need more detail.',
      "Mark a task in_progress before starting and completed when it is actually finished. Keep one foreground task in progress and never mark unverified or blocked work completed.",
      'Use update with id and status, for example {"action":"update","id":3,"status":"in_progress","activeForm":"testing replay"}.',
      "Create independent tasks together using tasks[]. Create prerequisites first, then reference their IDs with blockedBy.",
    ],
    parameters: todoParameters,
    executionMode: "sequential",
    prepareArguments: normalizeTodo,
    ...toolCard("Todo", (p) => typeof p.action === "string" ? `${p.action}${Number.isSafeInteger(p.id) ? ` #${p.id}` : ""}` : undefined),
    async execute(_callId, params, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (closed) return toolError("Todo is unavailable in a closed session.");
      const view = read(ctx);
      if (view.error) return toolError(view.error);
      let result: ReturnType<typeof applyTodo>;
      try { result = applyTodo(view.state, params); }
      catch (error) { return toolError(error instanceof Error ? error.message : "Invalid Todo request."); }
      if (result.kind === "changed") {
        try {
          const origin = afterCommit && todoBranchStamp(ctx.sessionManager);
          if (origin) result = { ...result, state: { ...result.state, origin } };
          pi.appendEntry(TODO_ENTRY, result.state);
        }
        catch { return toolError("Could not save the Todo change. No change was published."); }
      }
      const state = result.kind === "changed" ? result.state : view.state;
      if (moshiCompatibility && ctx.sessionManager.getSessionFile() && (result.kind === "changed" || params.action === "list")) {
        try { pi.appendEntry(MOSHI_TODO_ENTRY, moshiTodoSnapshot(state)); }
        catch { /* A display-only entry never invalidates the committed Todo state. */ }
      }
      if (result.kind === "changed") {
        active = { sessionId: view.sessionId, state: result.state };
        notify("mutation", ctx);
        publish(todoEvents.changed, {
          ...todoRevision(view.sessionId, result.state), previousRevision: view.state.revision,
          action: result.action, taskIds: Object.freeze([...result.taskIds]),
        });
        try { afterCommit?.(view, result.state, ctx); } catch { /* a remote mirror never invalidates the local commit */ }
      }
      return {
        content: [{ type: "text" as const, text: result.text }],
        details: {
          ...todoRevision(view.sessionId, state), action: params.action,
          ...(result.tasks ? { tasks: structuredClone(result.tasks) } : {}),
          ...(result.kind === "read" && result.blocks ? { blocks: result.blocks } : {}),
          ...(result.kind === "read" && result.readiness ? { readiness: result.readiness } : {}),
          ...(result.kind === "read" && result.compact ? { compact: result.compact } : {}),
        },
      };
    },
  };
  pi.registerTool(definition);
  if (moshiCompatibility) pi.registerTool({
    ...definition,
    name: MOSHI_TODO_TOOL,
    exposure: "model-only",
    description: `Factorio Todo with Moshi checklist display. ${definition.description}`,
  });
}
