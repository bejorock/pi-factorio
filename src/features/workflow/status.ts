import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toolCard } from "../../core/tool-cards.ts";
import { asRecord } from "../../core/jsonl.ts";
import type { WorkflowAgentView } from "./agent-view.ts";
import { displayLine } from "./catalog.ts";
import { listWorkflowRuns, type WorkflowRunSummary } from "./journal.ts";

const detailLimit = 12;
export const WORKFLOW_RUN_ID_DESCRIPTION = "Workflow run ID (UUID labeled Run ID in a Factorio workflow result, or runs[].runId from list_factorio_workflow_runs). Never use a draft ID, saved script name, or child session ID.";

function summarize(run: WorkflowRunSummary) {
  const agents: Partial<Record<WorkflowAgentView["status"], number>> = {};
  for (const { status } of run.agents) agents[status] = (agents[status] ?? 0) + 1;
  return {
    runId: run.id,
    name: run.name,
    ...(run.directory && { directory: run.directory }),
    status: ["completed", "failed", "cancelled", "interrupted"].includes(run.status) ? run.status : "invalid journal",
    agents,
    activities: run.activities.length,
    activitiesWithoutOutcome: run.activities.filter(({ outcome }) => !outcome).length,
    ...(run.replayOf && { replayOf: { ...run.replayOf, ...(run.replayOf.phase !== undefined && { phase: displayLine(run.replayOf.phase, 160) }) } }),
  };
}

function result(message: string, data: object = {}, isError = false) {
  return { content: [{ type: "text" as const, text: Object.keys(data).length ? `${message}\n${JSON.stringify(data)}` : message }], details: data, isError };
}

function statusReport(details: unknown): string | undefined {
  const data = asRecord(details);
  const run = asRecord(data?.run);
  if (Array.isArray(data?.runs) && data.runs.length) return data.runs.map((value) => {
    const row = asRecord(value);
    return `${row?.name} · ${row?.status}\nRun ID: ${row?.runId}`;
  }).join("\n");
  if (!run) return undefined;
  const agent = asRecord(data?.agent);
  if (agent) return [`Agent: ${agent.key}`, `Status: ${agent.status}`, ...(agent.attempt === undefined ? [] : [`Attempt: ${agent.attempt}`])].join("\n");
  if (!Array.isArray(data?.latestActivities) || !data.latestActivities.length) return "No recorded Pi activities.";
  return ["Recent Pi activities", ...data.latestActivities.map((value) => {
    const row = asRecord(value);
    return `#${row?.sequence} ${row?.name} · ${row?.outcome}${row?.phase ? ` · ${row.phase}` : ""}`;
  }), ...(data.omittedActivities ? [`… ${data.omittedActivities} older activities`] : [])].join("\n");
}

/** Main-model, between-turn administration. This is a projection, not a recovery check. */
export function registerWorkflowStatus(pi: ExtensionAPI, currentDraftId: (cwd: string, session?: string) => string | undefined = () => undefined): void {
  let stopped = false;
  pi.on("session_shutdown", () => { stopped = true; });
  const runIdParam = Type.String({ pattern: "^[a-f0-9-]{36}$", description: WORKFLOW_RUN_ID_DESCRIPTION });
  const agentKeyParam = Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$", description: "Exact activity key shown in factorio_workflow_status or the Agents view in /workflow-runs, not a profile name." });
  const exact = { additionalProperties: false };
  function inspect(runId: string | undefined, agentKey: string | undefined, signal: AbortSignal | undefined, ctx: Parameters<typeof listWorkflowRuns>[0]) {
      if (stopped || signal?.aborted) return result("Workflow status request cancelled.", {}, true);
      const runs = listWorkflowRuns(ctx);
      if (runId === undefined) return result(runs.length ? "Recent workflow runs in this workspace:" : "No workflow runs in this workspace.", { runs: runs.map(summarize) });
      const run = runs.find(({ id }) => id === runId);
      if (!run) {
        const knownDraft = currentDraftId(ctx.cwd ?? process.cwd(), ctx.sessionManager?.getSessionId?.()) === runId;
        return result(knownDraft
          ? "That is a Draft ID, used only by workflow_save. Call list_factorio_workflow_runs for recent Run IDs, then use the matching runs[].runId."
          : "No matching recent workflow run in this workspace. Call list_factorio_workflow_runs and use a runs[].runId (not a Draft ID).", {}, true);
      }
      const summary = summarize(run);
      if (agentKey !== undefined) {
        const agent = run.agents.find(({ key }) => key === agentKey);
        if (!agent) return result("No matching agent key. Call factorio_workflow_status with runId to see firstAgents[].key, or open /workflow-runs for the full agent list.", {}, true);
        return result("Recorded workflow agent status:", { run: summary, agent });
      }
      return result("Recorded workflow status. Unknown outcomes are not permission to retry:", {
        run: summary,
        firstAgents: run.agents.slice(0, detailLimit).map(({ key, status, attempt }) => ({ key, status, attempt })),
        omittedAgents: Math.max(0, run.agents.length - detailLimit),
        latestActivities: run.activities.slice(-detailLimit).reverse().map(({ sequence, name, phase, outcome }) => ({ sequence, name, phase, outcome: outcome === "completed" || outcome === "failed" || outcome === "cancelled" ? outcome : "unknown" })),
        omittedActivities: Math.max(0, run.activities.length - detailLimit),
      });
  }
  pi.registerTool({
    name: "list_factorio_workflow_runs", label: "List Factorio workflow runs", exposure: "model-only",
    description: "List recent Factorio run history and Run IDs in this workspace. No arguments. For available scripts, use list_factorio_workflows instead.",
    parameters: Type.Object({}, exact), ...toolCard("Recent Factorio workflow runs", undefined, statusReport),
    async execute(_id, _args, signal, _update, ctx) { return inspect(undefined, undefined, signal, ctx); },
  });
  pi.registerTool({
    name: "factorio_workflow_status", label: "Factorio workflow status", exposure: "model-only",
    description: "Inspect one prior Factorio run by exact Run ID. Use list_factorio_workflow_runs first if you do not have an ID. Not a way to find or test saved workflow scripts.",
    parameters: Type.Object({ runId: runIdParam }, exact), ...toolCard("Factorio workflow status", undefined, statusReport),
    async execute(_id, { runId }, signal, _update, ctx) { return inspect(runId, undefined, signal, ctx); },
  });
  pi.registerTool({
    name: "factorio_workflow_agent_status", label: "Factorio workflow agent status", exposure: "model-only",
    description: "Inspect one recorded agent attempt. Get the exact activity key from factorio_workflow_status, not from the agent profile list.",
    parameters: Type.Object({ runId: runIdParam, agentKey: agentKeyParam }, exact), ...toolCard("Factorio workflow agent status", ({ agentKey }) => typeof agentKey === "string" ? agentKey : undefined, statusReport),
    async execute(_id, { runId, agentKey }, signal, _update, ctx) { return inspect(runId, agentKey, signal, ctx); },
  });
}
