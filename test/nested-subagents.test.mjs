import assert from "node:assert/strict";
import { test } from "node:test";
import { createNestedBudget, runChildTree } from "../src/features/subagents/nesting.ts";

const signal = new AbortController().signal;
const noRootTool = async () => assert.fail("not a caller-session tool");
const options = { cwd: process.cwd(), task: "caller", instructions: "Caller" };

test("root tasks and descendants share live slots; only roots queue", async () => {
  const budget = createNestedBudget(1, 2);
  const releaseRoot = await budget.holdRoot(signal);
  const releaseChild = budget.claim();
  assert.throws(() => budget.claim(), /concurrency limit/);
  const abort = new AbortController();
  const blocked = budget.holdRoot(abort.signal);
  abort.abort();
  await assert.rejects(blocked, { name: "AbortError" });
  const nextRoot = budget.holdRoot(signal);
  releaseChild();
  releaseChild();
  const releaseNext = await nextRoot;
  releaseNext();
  assert.throws(() => budget.claim(), /launch limit/);
  releaseRoot();
});

test("finishing a caller cancels and drains its parked descendant", async () => {
  const budget = createNestedBudget(1, 2);
  const release = await budget.holdRoot(signal);
  let drained = false;
  const run = async ({ task, parentTools, signal }) => {
    if (task === "leaf task") {
      const reply = await parentTools.find(({ name }) => name === "ask_supervisor").invoke({ question: "Continue?" }, signal);
      assert.equal(reply.isError, true);
      assert.equal(signal.aborted, true);
      drained = true;
      return { status: "cancelled", text: "Cancelled" };
    }
    const delegated = await parentTools.find(({ name }) => name === "subagent").invoke({ tasks: [{ agent: "leaf", task: "leaf task" }] }, signal);
    assert.equal(delegated.result.details.status, "waiting_for_supervisor");
    const wait = parentTools.find(({ name }) => name === "subagent_wait");
    const timedWait = await wait.invoke({ runId: delegated.result.details.runId, timeoutMs: 10 }, signal);
    assert.equal(timedWait.isError, true);
    assert.equal(drained, false);
    return { status: "completed", text: "Caller done" };
  };
  const prepare = async ({ agent, task }) => ({ agent, options: { ...options, task }, tools: [], supervised: true });
  const answer = await runChildTree(run, options, [], signal, prepare, { depth: 1, limit: 2 }, budget, noRootTool);
  assert.equal(answer.text, "Caller done");
  assert.equal(drained, true);
  release();
});
