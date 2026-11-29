import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { listSubagentHistory, prepareContinuation, startSubagentHistory } from "../src/features/subagents/history.ts";

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-history-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const sessionManager = SessionManager.create(cwd, cwd);
  const root = sessionManager.appendMessage({ role: "user", content: "Parent prompt", timestamp: 1 });
  const ctx = { sessionManager };
  const pi = { appendEntry: (...args) => sessionManager.appendCustomEntry(...args) };
  const profile = { agent: "history", cwd, profile: "a".repeat(64), pure: true };
  const reopen = () => ({ sessionManager: SessionManager.open(sessionManager.getSessionFile()) });
  function addPrompt(path, text) {
    const session = SessionManager.open(path, cwd, cwd);
    session.appendMessage({ role: "user", content: text, timestamp: 2 });
  }
  return { ctx, pi, profile, reopen, root, addPrompt };
}

test("recording survives reopen and continuation takes a copy without changing the original", async (t) => {
  const { ctx, pi, profile, reopen, root, addPrompt } = await fixture(t);
  const run = startSubagentHistory(pi, ctx, profile);
  const path = run.recording.attempt();
  addPrompt(path, "original goal");
  run.settle({ status: "failed", text: "Model stopped." });
  const source = prepareContinuation(reopen(), run.id);
  assert.match(source.source, /original goal/);
  assert.equal(listSubagentHistory(reopen())[0].status, "failed");
  assert.equal(JSON.stringify(listSubagentHistory(reopen())).includes("original goal"), false);
  const next = startSubagentHistory(pi, ctx, profile, source);
  const nextPath = next.recording.attempt();
  addPrompt(nextPath, "new goal");
  assert.match(await readFile(nextPath, "utf8"), /new goal/);
  assert.doesNotMatch(await readFile(path, "utf8"), /new goal/);
  assert.equal(listSubagentHistory(reopen())[0].continuationOf, run.id);
  ctx.sessionManager.branch(root);
  assert.throws(() => prepareContinuation(ctx, run.id), /this Pi session branch/);
  await writeFile(path, source.source.replace("original goal", "changed goal"));
  assert.throws(() => prepareContinuation(reopen(), run.id), /changed after settlement/);
});

test("only confirmed tool-bearing completions can continue; unknown cleanup never can", async (t) => {
  const { ctx, pi, profile, reopen, addPrompt } = await fixture(t);
  const pure = startSubagentHistory(pi, ctx, profile);
  const effectful = startSubagentHistory(pi, ctx, { ...profile, pure: false });
  addPrompt(effectful.recording.attempt(), "Prior tool work");
  const path = pure.recording.attempt();
  addPrompt(path, "Prior tool-free task");
  assert.deepEqual(listSubagentHistory(reopen()).map(({ status }) => status), ["unsettled", "unsettled"]);
  assert.throws(() => prepareContinuation(reopen(), effectful.id), /Check its tool effects/);
  assert.throws(() => prepareContinuation(reopen(), pure.id), /previous Pi process may still own/);
  pure.settle({ status: "unknown", text: "Unconfirmed shutdown." });
  assert.throws(() => prepareContinuation(reopen(), pure.id), /Check its tool effects/);
});
