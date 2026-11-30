import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { WorkflowAgentView } from "./agent-view.ts";
import { displayLine } from "./catalog.ts";
import { listWorkflowRuns, type WorkflowRunSummary } from "./journal.ts";

const detailLimit = 12;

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
  return { content: [{ type: "text" as const, text: `${message}\n${JSON.stringify(data)}` }], details: data, isError };
}

/** Main-model, between-turn administration. This is a projection, not a recovery check. */
export function registerWorkflowStatus(pi: ExtensionAPI): void {
  let stopped = false;
  pi.on("session_shutdown", () => { stopped = true; });
  pi.registerTool({
    name: "workflow_status",
    label: "Workflow status",
    description: "Read workflow history from the current Factorio workspace. Omit arguments for recent run IDs, use runId for a run summary, or runId and agentKey for one agent’s latest recorded attempt. Does not run, resume, replay or change any work. Use /workflow-runs to control an attached run while it is executing.",
    parameters: Type.Object({
      runId: Type.Optional(Type.String({ pattern: "^[a-f0-9-]{36}$" })),
      agentKey: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$" })),
    }, { additionalProperties: false }),
    exposure: "model-only",
    async execute(_id, { runId, agentKey }, signal, _onUpdate, ctx) {
      if (stopped || signal?.aborted) return result("Workflow status request cancelled.", {}, true);
      if (agentKey !== undefined && runId === undefined) return result("Supply runId to inspect an agent.", {}, true);
      const runs = listWorkflowRuns(ctx);
      if (runId === undefined) return result(runs.length ? "Recent workflow runs in this workspace:" : "No workflow runs in this workspace.", { runs: runs.map(summarize) });
      const run = runs.find(({ id }) => id === runId);
      if (!run) return result("No matching recent workflow run in this workspace.", {}, true);
      const summary = summarize(run);
      if (agentKey !== undefined) {
        const agent = run.agents.find(({ key }) => key === agentKey);
        if (!agent) return result("No matching recorded workflow agent in this run.", {}, true);
        return result("Recorded workflow agent status:", { run: summary, agent });
      }
      return result("Recorded workflow status. Unknown outcomes are not permission to retry:", {
        run: summary,
        firstAgents: run.agents.slice(0, detailLimit).map(({ key, status, attempt }) => ({ key, status, attempt })),
        omittedAgents: Math.max(0, run.agents.length - detailLimit),
        latestActivities: run.activities.slice(-detailLimit).reverse().map(({ sequence, name, phase, outcome }) => ({ sequence, name, phase, outcome: outcome === "completed" || outcome === "failed" || outcome === "cancelled" ? outcome : "unknown" })),
        omittedActivities: Math.max(0, run.activities.length - detailLimit),
      });
    },
  });
}
