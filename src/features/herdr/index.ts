import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { asRecord } from "../../core/jsonl.ts";
import type { ToolCardRow } from "../../core/tool-cards.ts";
import type { TodoCounts } from "../todos/events.ts";
import { createHerdrReporter, findHerdrTarget, type HerdrPresentation } from "./metadata.ts";

const waitingForAnswer = "Waiting for your answer";
const workflows = new Set(["workflow_run", "workflow_run_inline", "workflow_resume", "workflow_edit_rerun", "workflow_relaunch", "workflow_replay_agent", "workflow_replay_phase"]);
const subagents = new Set(["subagent_run", "subagent", "subagent_wait"]);
const childStages = new Set([
  "Starting", "Waiting for provider", "Generating response", "Waiting for human", "Waiting for supervisor", "Retrying provider",
  "Compacting context", "Processing tool result", "Finishing", "Running tool",
]);

function safeChildStage(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  // Never display a child tool name (which can be defined by an arbitrary extension).
  return childStages.has(value) ? value : value.startsWith("Running tool:") ? "Running tool" : undefined;
}
function childrenLabel(kind: string, count: unknown, stage: unknown): string | undefined {
  if (count === 1) return `${kind} · ${safeChildStage(stage) ?? "1 agent running"}`;
  if (typeof count === "number" && Number.isSafeInteger(count) && count > 1) return `${kind} · ${count} agents running`;
}
function subagentDetail(tasks: readonly unknown[]): string {
  let running = 0;
  let stage: unknown;
  let waiting = false;
  for (const task of tasks) {
    const row = asRecord(task);
    if (row?.status === "running") { running++; stage = row.progress; }
    if (row?.status === "waiting_for_supervisor") waiting = true;
  }
  return childrenLabel("Subagent", running, stage) ?? (waiting ? "Subagent · Waiting for supervisor" : "Running subagents");
}
function toolDetail(name: string): string {
  switch (name) {
    case "bash": return "Running Bash";
    case "powershell": return "Running PowerShell";
    case "read": return "Reading files";
    case "write": return "Writing files";
    case "edit": return "Editing files";
    case "grep": case "find": case "ls": return "Searching files";
    case "todo": case "task_update": return "Using Todos";
    default: return workflows.has(name) ? "Running workflow" : subagents.has(name) ? "Running subagents" : "Running tool";
  }
}

type ToolActivity = { parent?: string; kind?: "workflow" | "subagent"; detail: string };

/** Share presentation and a balanced human blocker; never report agent authority or a session ref. */
export function registerHerdr(pi: ExtensionAPI, env = process.env) {
  const target = findHerdrTarget(env);
  if (!target) return;

  let reporter: ReturnType<typeof createHerdrReporter> | undefined;
  let working = false;
  let stage = "Starting";
  let compacting = false;
  let nativePrompt = false;
  let held = false;
  let direct: string | undefined;
  let todo: string | null = null;
  const questions = new Set<string>();
  const tools = new Map<string, ToolActivity>();
  const unsubscribe: Array<() => void> = [];

  const syncBlock = (blocked: boolean) => {
    if (held === blocked) return;
    held = blocked;
    // The official integration counts blockers, so claim/release exactly once even with overlapping dialogs.
    try { pi.events.emit("herdr:blocked", blocked ? { active: true, label: waitingForAnswer } : { active: false }); }
    catch { /* Herdr is optional; it must never hold up the dialog. */ }
  };
  function toolActivity() {
    const calls = [...tools.values()];
    if (!calls.length) return;
    // A workflow already rolls up its delegates. Don't count nested calls as new agents.
    const workflow = calls.findLast(({ kind }) => kind === "workflow");
    if (workflow) return workflow.detail;
    const delegate = calls.findLast(({ kind }) => kind === "subagent");
    if (delegate) return delegate.detail;
    const parents = new Set(calls.map(({ parent }) => parent));
    const leaves = [...tools].filter(([id]) => !parents.has(id));
    return leaves.length > 1 ? `Running ${leaves.length} tools` : (leaves[0]?.[1] ?? calls.at(-1))?.detail;
  }
  function publish() {
    if (!reporter) return;
    const blocked = questions.size > 0 || nativePrompt;
    syncBlock(blocked);
    const work = compacting ? "Compacting context" : working ? toolActivity() ?? stage : direct;
    const activity = blocked ? waitingForAnswer : work ?? null;
    const labels: HerdrPresentation["labels"] = {};
    if (work) {
      labels.working = `Working · ${work}`;
      if (!working) {
        // /subagents and manual compaction need not start a parent model turn. Detail only.
        labels.idle = `Idle · ${work}`;
        labels.done = `Done · ${work}`;
      }
    }
    if (blocked) labels.blocked = `Blocked · ${waitingForAnswer}`;
    reporter.publish({ activity, todo, labels });
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI || reporter) return;
    reporter = createHerdrReporter(target);
    working = !ctx.isIdle();
    for (const phase of ["opened", "closed"] as const) {
      unsubscribe.push(pi.events.on(`factorio:ask:${phase}`, (raw) => {
        const event = asRecord(raw);
        if (!reporter || event?.version !== 1 || typeof event.requestId !== "string" || !event.requestId) return;
        if (phase === "opened") questions.add(event.requestId);
        else questions.delete(event.requestId);
        publish();
      }));
    }
    publish();
  });
  pi.on("agent_start", () => {
    if (!reporter) return;
    working = true;
    stage = "Starting";
    tools.clear();
    publish();
  });
  pi.on("turn_start", () => {
    if (!reporter || !working) return;
    stage = "Waiting for provider";
    publish();
  });
  pi.on("message_update", ({ assistantMessageEvent: event }) => {
    if (!reporter || !working || stage === "Generating response") return;
    if ((event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") && event.delta) {
      stage = "Generating response";
      publish();
    }
  });
  pi.on("message_end", ({ message }) => {
    if (!reporter || !working || message.role !== "assistant") return;
    stage = "Processing response";
    publish();
  });
  pi.on("tool_execution_start", ({ toolCallId, toolName, parentToolCallId }) => {
    if (!reporter || !working) return;
    const kind = workflows.has(toolName) ? "workflow" : subagents.has(toolName) ? "subagent" : undefined;
    tools.set(toolCallId, { parent: parentToolCallId, kind, detail: toolDetail(toolName) });
    publish();
  });
  pi.on("tool_execution_update", ({ toolCallId, partialResult }) => {
    const call = tools.get(toolCallId);
    if (!reporter || !call?.kind) return;
    const details = asRecord(asRecord(partialResult)?.details);
    if (call.kind === "workflow") {
      const card = asRecord(details?.card);
      if (!card) return;
      const children = asRecord(card.runningChildren);
      call.detail = card.status === "paused" ? "Workflow · Paused" : card.status === "stopping" ? "Workflow · Stopping"
        : childrenLabel("Workflow", children?.count, children?.progress) ?? "Running workflow";
    } else {
      if (!Array.isArray(details?.tasks)) return;
      call.detail = subagentDetail(details.tasks);
    }
    publish();
  });
  pi.on("tool_execution_end", ({ toolCallId }) => {
    if (!reporter || !tools.delete(toolCallId)) return;
    stage = "Processing tool result";
    publish();
  });
  pi.on("session_before_compact", () => {
    if (!reporter) return;
    compacting = true;
    publish();
  });
  const endCompaction = () => { if (compacting) { compacting = false; publish(); } };
  pi.on("session_compact", endCompaction);
  pi.on("session_compact_failed", endCompaction);
  pi.on("agent_settled", (_event, ctx) => {
    if (!reporter || !ctx.isIdle()) return;
    working = false;
    compacting = false;
    nativePrompt = false;
    tools.clear();
    publish();
  });
  pi.on("ui_prompt_start", ({ kind }) => {
    // Pi coalesces nested UI prompts, and custom spans also include read-only panels.
    // Factorio Ask has its own precise opened/closed events instead.
    if (!reporter || !working || kind === "custom") return;
    nativePrompt = true;
    publish();
  });
  pi.on("ui_prompt_end", () => {
    if (!nativePrompt) return;
    nativePrompt = false;
    publish();
  });
  pi.on("session_shutdown", async () => {
    const current = reporter;
    reporter = undefined;
    syncBlock(false);
    questions.clear();
    tools.clear();
    for (const off of unsubscribe.splice(0)) off();
    await current?.close();
  });
  return {
    directSubagent(rows: readonly ToolCardRow[] | undefined) {
      if (!reporter) return;
      direct = rows && subagentDetail(rows);
      publish();
    },
    todos(counts: TodoCounts | undefined) {
      if (!reporter) return;
      const total = counts && counts.pending + counts.in_progress + counts.completed;
      todo = counts && total ? `Todos ${counts.completed}/${total}${counts.in_progress ? ` · ${counts.in_progress} active` : ""}` : null;
      publish();
    },
  };
}
