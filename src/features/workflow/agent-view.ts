import { displayLine } from "./catalog.ts";

export const workflowAgentKey = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const workflowAgentStatuses = ["queued", "running", "stopping", "restarting", "completed", "failed", "cancelled", "unknown"] as const;
export type WorkflowAgentStatus = typeof workflowAgentStatuses[number];

const diagnostics = {
  attempt: "Agent attempt failed.",
  preparation: "Agent could not be prepared. Check its definition and tool grants.",
  scheduling: "Agent was not started. Check the workflow journal and admission limits.",
  unknown: "The agent result was not confirmed. Check its effects before rerunning.",
  outputLimit: "Agent reached its output limit.",
  structured: "Agent did not return valid structured output.",
  model: "Agent model was unavailable or did not finish a response.",
  watchdog: "The agent exceeded its model-generation or recovery watchdog.",
  result: "Agent result exceeded the journal limits or was not valid JSON.",
} as const;
type Diagnostic = keyof typeof diagnostics;

export interface WorkflowAgentView {
  readonly key: string;
  readonly status: WorkflowAgentStatus;
  readonly phase?: string;
  readonly attempt?: number;
  readonly stallRestarted?: true;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly reused?: true;
  readonly diagnostic?: Diagnostic;
}

export function agentDiagnostic(view: WorkflowAgentView): string | undefined {
  return view.diagnostic && diagnostics[view.diagnostic];
}

/** Only project fixed diagnostics, never a provider message or a child result. */
export function classifyAgentFailure(message: string): Diagnostic {
  if (/^Subagent (?:model generation stalled: (?:no completed response within|no output for)|model generation exceeded its hard deadline of|model retry or compaction exceeded) \d+ms\.$/.test(message)) return "watchdog";
  switch (message) {
    case "The subagent reached its output limit before finishing.": return "outputLimit";
    case "The subagent did not finish with a valid standalone structured_output submission.":
    case "Invalid structured output.": return "structured";
    case "The requested model is not available in a fresh Pi CLI session.":
    case "The subagent did not finish a model response. Check its model and tool results before retrying.": return "model";
    case "Agent result is not valid bounded JSON.": return "result";
    default: return "attempt";
  }
}

export function agentPhase(value: unknown): string | undefined {
  return typeof value === "string" ? displayLine(value, 160).trim() || undefined : undefined;
}

export function readAgentView(value: unknown): WorkflowAgentView | undefined {
  if (!value || typeof value !== "object") return;
  const { key, status, phase: rawPhase, attempt, startedAt, finishedAt, reused, stallRestarted, diagnostic } = value as WorkflowAgentView;
  if (typeof key !== "string" || !workflowAgentKey.test(key) || !workflowAgentStatuses.includes(status)) return;
  const phase = agentPhase(rawPhase);
  return { key, status, ...(phase && { phase }),
    ...(Number.isSafeInteger(attempt) && attempt! >= 1 && attempt! <= 6 && { attempt }),
    ...(Number.isSafeInteger(startedAt) && startedAt! >= 0 && { startedAt }),
    ...(Number.isSafeInteger(finishedAt) && finishedAt! >= 0 && { finishedAt }),
    ...(reused === true && { reused }),
    ...(stallRestarted === true && { stallRestarted }),
    ...(typeof diagnostic === "string" && Object.hasOwn(diagnostics, diagnostic) && { diagnostic }),
  };
}

export function agentElapsed(view: WorkflowAgentView, now = Date.now()): string {
  if (view.startedAt === undefined || (view.finishedAt === undefined && !["running", "stopping", "restarting"].includes(view.status))) return "—";
  const seconds = Math.max(0, Math.floor(((view.finishedAt ?? now) - view.startedAt) / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}
