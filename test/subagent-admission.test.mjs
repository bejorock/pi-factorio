import assert from "node:assert/strict";
import { test } from "node:test";
import { createChildSlots } from "../src/features/subagents/slots.ts";
import { createSubagentBatches } from "../src/features/subagents/supervisor.ts";

const signal = new AbortController().signal;
const dispatch = () => assert.fail("unexpected parent tool");
const start = (batches, task) => batches.start(false, [{ agent: "worker", tools: [], ...task }], dispatch, signal);

test("sibling batches share a bounded pool and retain their own results", { timeout: 5_000 }, async () => {
  const batches = createSubagentBatches(createChildSlots(4));
  const firstFour = Promise.withResolvers();
  const release = Promise.withResolvers();
  const starts = [];
  let live = 0;
  let peak = 0;
  const calls = Array.from({ length: 7 }, (_, index) => start(batches, { async launch() {
    starts.push(index);
    peak = Math.max(peak, ++live);
    if (starts.length === 4) firstFour.resolve();
    await release.promise;
    live--;
    return { status: "completed", text: String(index) };
  } }));
  await firstFour.promise;
  assert.deepEqual(starts, [0, 1, 2, 3]);
  const runs = (await batches.wait.invoke({ status: true }, signal, dispatch)).details.runs;
  assert.equal(runs.length, 7);
  assert.deepEqual(runs.map(({ tasks }) => tasks[0].status), [...Array(4).fill("running"), ...Array(3).fill("queued")]);
  release.resolve();
  assert.deepEqual((await Promise.all(calls)).map((r) => r.content[0].text), ["0", "1", "2", "3", "4", "5", "6"]);
  assert.equal(peak, 4);
});

test("a queued sibling yields the turn when a parked supervisor holds its slot", { timeout: 5_000 }, async () => {
  const batches = createSubagentBatches(createChildSlots(1));
  const asking = start(batches, { supervised: true, async launch(tools, signal) {
    const answer = await tools.find(({ name }) => name === "ask_supervisor").invoke({ question: "Which mode?" }, signal);
    return { status: "completed", text: answer.result.details.answer };
  } });
  const waiting = start(batches, { async launch() { return { status: "completed", text: "second" }; } });
  const [question, queued] = (await Promise.all([asking, waiting])).map(({ details }) => details);
  assert.equal(question.status, "waiting_for_supervisor");
  assert.equal(queued.status, "waiting_for_admission");
  assert.deepEqual(queued.waitingFor, [question.runId]);
  assert.notEqual(queued.runId, question.runId);
  assert.equal((await batches.reply.invoke({ runId: question.runId, questionId: question.questionId, answer: "safe" }, signal)).isError, false);
  const rejoin = (runId) => batches.wait.invoke({ runId }, signal, dispatch);
  assert.equal((await rejoin(question.runId)).content[0].text, "safe");
  assert.equal((await rejoin(queued.runId)).content[0].text, "second");
});

test("shutdown cancels all batches without launching queued siblings", { timeout: 5_000 }, async () => {
  const batches = createSubagentBatches(createChildSlots(1));
  const first = start(batches, { async launch(_tools, active) {
    await new Promise((resolve) => active.addEventListener("abort", resolve, { once: true }));
    return { status: "cancelled", text: "cancelled" };
  } });
  const second = start(batches, { async launch() { assert.fail("queued child was started"); } });
  await batches.shutdown();
  assert.deepEqual((await Promise.all([first, second])).map(({ details }) => details.status), ["cancelled", "cancelled"]);
  assert.equal(batches.active, false);
});
