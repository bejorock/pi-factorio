import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { registerWorkflowStatus } from "../src/features/workflow/status.ts";

function fixture(draftId) {
  let shutdown;
  const tools = new Map();
  registerWorkflowStatus({ registerTool: (definition) => { tools.set(definition.name, definition); }, on: (_event, handler) => { shutdown = handler; } }, () => draftId);
  const tool = tools.get("factorio_workflow_status");
  const agentTool = tools.get("factorio_workflow_agent_status");
  assert.ok([...tools.values()].every((definition) => definition.exposure === "model-only"));
  const sessionManager = SessionManager.inMemory();
  const call = (input = {}, signal) => (input.agentKey ? agentTool : input.runId ? tool : tools.get("list_factorio_workflow_runs")).execute("status", input, signal, undefined, { sessionManager });
  const append = (id, data, type = "factorio.workflow.v1") => sessionManager.appendCustomEntry(type, { id, session: sessionManager.getSessionId(), at: Date.now(), ...data });
  const start = (name, type) => { const id = randomUUID(); append(id, { kind: "start", name }, type); return id; };
  return { sessionManager, call, append, start, shutdown, tool, agentTool };
}

test("status returns only recent workflow metadata from the current branch and never writes", async () => {
  const { sessionManager, call, append, start } = fixture();
  assert.deepEqual((await call()).details, { runs: [] });
  const runId = start("Review");
  append(runId, { kind: "activity", sequence: 1, name: "bash", phase: "Check", inputHash: "PRIVATE INPUT" });
  append(runId, { kind: "settled", sequence: 1, outcome: "completed", payload: "PRIVATE OUTPUT" });
  append(runId, { kind: "agent", record: { kind: "start", key: "alpha", attempt: 1, replayInput: "PRIVATE TASK" } });
  append(runId, { kind: "end", status: "completed", text: "PRIVATE DIAGNOSTIC", agents: [{ key: "alpha", status: "completed", attempt: 1 }] });
  const leaf = sessionManager.getLeafId();
  const offBranch = start("On another branch");
  sessionManager.branch(leaf);
  start("Standalone only", "factorio.subagent.v1");
  const before = sessionManager.getEntries();
  const recent = await call();
  assert.deepEqual(recent.details.runs.map(({ runId }) => runId), [runId]);
  assert.equal((await call({ runId: offBranch })).isError, true);
  const detail = await call({ runId });
  assert.deepEqual(detail.details.latestActivities, [{ sequence: 1, name: "bash", phase: "Check", outcome: "completed" }]);
  const agent = await call({ runId, agentKey: "alpha" });
  assert.deepEqual(agent.details.agent, { key: "alpha", status: "completed", attempt: 1 });
  assert.doesNotMatch(JSON.stringify([recent, detail, agent]), /PRIVATE|Standalone|On another branch/);
  assert.deepEqual(sessionManager.getEntries(), before);
});

test("the status schema and error explain how to recover from passing a draft ID", async () => {
  const draftId = randomUUID();
  const { call, start, tool, agentTool } = fixture(draftId);
  const runId = start("Inline execution");
  assert.match(tool.parameters.properties.runId.description, /Never use a draft ID/);
  assert.deepEqual(tool.parameters.required, ["runId"]);
  assert.deepEqual(agentTool.parameters.required, ["runId", "agentKey"]);
  assert.match(agentTool.parameters.properties.agentKey.description, /not a profile name/);
  const wrong = await call({ runId: draftId });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0].text, /Draft ID, used only by workflow_save.*list_factorio_workflow_runs/);
  const [recent] = (await call()).details.runs;
  assert.equal(recent.runId, runId);
  assert.equal((await call({ runId: recent.runId })).details.run.runId, runId);
});

test("status bounds listings, distinguishes unknown, and reports invalid or stopped requests", async () => {
  const { call, append, start, shutdown } = fixture();
  const old = start("Old");
  for (let i = 0; i < 15; i++) start(`Run ${i}`);
  const runId = start("Interrupted");
  for (let i = 1; i <= 20; i++) append(runId, { kind: "activity", sequence: i, name: "read" });
  append(runId, { kind: "agent", record: { kind: "start", key: "unknown", attempt: 1 } });
  const list = await call();
  assert.equal(list.details.runs.length, 15);
  assert.equal(list.details.runs[0].runId, runId);
  assert.equal(list.details.runs[0].activitiesWithoutOutcome, 20);
  const detail = await call({ runId });
  assert.equal(detail.details.latestActivities.length, 12);
  assert.equal(detail.details.latestActivities[0].sequence, 20);
  assert.equal(detail.details.omittedActivities, 8);
  assert.ok(detail.details.latestActivities.every(({ outcome }) => outcome === "unknown"));
  const agent = await call({ runId, agentKey: "unknown" });
  assert.equal(agent.details.agent.status, "unknown");
  assert.equal((await call({ runId: old })).isError, true);
  assert.equal((await call({ runId, agentKey: "missing" })).isError, true);
  assert.equal((await call({}, AbortSignal.abort())).isError, true);
  shutdown();
  assert.equal((await call()).isError, true);
});
