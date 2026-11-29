import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { runWorkflow } from "../src/features/workflow/engine.ts";

function deferred() {
  return Promise.withResolvers();
}

const unexpected = () => assert.fail("unexpected activity");

// Deferred gates let the tests choose settlement order without relying on timers.
test("workflow scripts use ordinary branches and transformations around named activities", async () => {
  const calls = [];
  const result = await runWorkflow(async (input, { activity }) => {
    const items = await activity("collect", input);
    if (items.length === 0) return [];
    return activity("report", items.map((item) => item.toUpperCase()));
  }, { prefix: "test" }, {
    dispatch: async ({ name, input, sequence }, signal) => {
      assert.equal(signal.aborted, false);
      calls.push({ name, input, sequence });
      return name === "collect" ? ["one", "two"] : input;
    },
  });
  assert.deepEqual(result, { status: "completed", value: ["ONE", "TWO"] });
  assert.deepEqual(calls, [
    { name: "collect", input: { prefix: "test" }, sequence: 1 },
    { name: "report", input: ["ONE", "TWO"], sequence: 2 },
  ]);
});

test("a script can start activities together and combine results in input order", async () => {
  const first = deferred();
  const second = deferred();
  const started = deferred();
  const names = [];
  const run = runWorkflow(async (_, { activity }) => {
    return Promise.all([activity("first", null), activity("second", null)]);
  }, null, {
    dispatch: ({ name }) => {
      names.push(name);
      if (names.length === 2) started.resolve();
      return name === "first" ? first.promise : second.promise;
    },
  });
  await started.promise;
  assert.deepEqual(names, ["first", "second"]);
  second.resolve("B");
  first.resolve("A");
  assert.deepEqual(await run, { status: "completed", value: ["A", "B"] });
});

test("activity failures reach the script unchanged and are not retried", async () => {
  const failure = new Error("unavailable");
  const script = (_, { activity }) => activity("lookup", null);
  let calls = 0;
  const dispatch = () => { calls++; throw failure; };
  assert.deepEqual(await runWorkflow(script, null, { dispatch }), { status: "failed", error: failure });
  assert.deepEqual(await runWorkflow(async (input, context) => {
    try {
      return await script(input, context);
    } catch (error) {
      assert.equal(error, failure);
      return "fallback";
    }
  }, null, { dispatch }), { status: "completed", value: "fallback" });
  assert.equal(calls, 2);
});

test("pre-cancelled runs do not invoke the script or dispatcher", async () => {
  const reason = new Error("stop before start");
  const result = await runWorkflow(unexpected, null, { dispatch: unexpected, signal: AbortSignal.abort(reason) });
  assert.deepEqual(result, { status: "cancelled", reason });
});

test("cancellation blocks further dispatch, reaches active work, and waits for cleanup", async () => {
  const controller = new AbortController();
  const reason = new Error("user cancelled");
  const started = deferred();
  const notified = deferred();
  const cleanup = deferred();
  const caught = deferred();
  const dispatched = [];
  let settled = false;
  const run = runWorkflow(async (_, { activity, signal }) => {
    try {
      await activity("in-flight", null);
    } catch (error) {
      const afterCancellation = await activity("too-late", null).catch((error) => error);
      caught.resolve({ error, signalReason: signal.reason, afterCancellation });
    }
    return "cannot turn cancellation into success";
  }, null, {
    signal: controller.signal,
    dispatch: ({ name }, signal) => {
      dispatched.push(name);
      if (name !== "in-flight") return null;
      signal.addEventListener("abort", () => notified.resolve(signal.reason), { once: true });
      started.resolve();
      return cleanup.promise;
    },
  });
  void run.then(() => { settled = true; });
  await started.promise;
  controller.abort(reason);
  assert.equal(await notified.promise, reason);
  await nextTurn();
  assert.equal(settled, false);
  cleanup.resolve("late success");
  assert.deepEqual(await run, { status: "cancelled", reason });
  assert.deepEqual(await caught.promise, { error: reason, signalReason: reason, afterCancellation: reason });
  assert.deepEqual(dispatched, ["in-flight"]);
});

test("a script failure aborts parallel siblings and preserves the original error after cleanup", async () => {
  const fail = deferred();
  const cleanup = deferred();
  const started = deferred();
  const aborted = deferred();
  const error = new Error("first activity failed");
  let settled = false;
  const run = runWorkflow(async (_, { activity }) => {
    return Promise.all([activity("broken", null), activity("sibling", null)]);
  }, null, {
    dispatch: ({ name }, signal) => {
      if (name === "broken") return fail.promise;
      signal.addEventListener("abort", () => aborted.resolve(signal.reason), { once: true });
      started.resolve();
      return cleanup.promise;
    },
  });
  void run.then(() => { settled = true; });
  await started.promise;
  fail.reject(error);
  assert.equal(await aborted.promise, error);
  await nextTurn();
  assert.equal(settled, false);
  cleanup.reject(new Error("cleanup failed too"));
  assert.deepEqual(await run, { status: "failed", error });
});

test("returning with pending work fails the run and closes escaped contexts", async () => {
  const started = deferred();
  const cleanup = deferred();
  const aborted = deferred();
  let escaped;
  const run = runWorkflow(async (_, context) => {
    escaped = context;
    void context.activity("unjoined", null);
    await started.promise;
    return "not cleanly finished";
  }, null, {
    dispatch: ({ name }, signal) => {
      assert.equal(name, "unjoined");
      signal.addEventListener("abort", () => aborted.resolve(signal.reason), { once: true });
      started.resolve();
      return cleanup.promise;
    },
  });
  const error = await aborted.promise;
  assert.match(error.message, /pending activities/);
  cleanup.reject(new Error("cancelled unjoined work"));
  assert.deepEqual(await run, { status: "failed", error });
  await assert.rejects(escaped.activity("escaped", null), /no longer active/);
});

test("cancellation before dispatch prevents an already-requested activity from starting", async () => {
  const controller = new AbortController();
  const reason = new Error("stop before dispatch");
  let calls = 0;
  const result = await runWorkflow((_, { activity }) => {
    const result = activity("not-started", null);
    controller.abort(reason);
    return result;
  }, null, { dispatch: () => { calls++; }, signal: controller.signal });
  assert.deepEqual(result, { status: "cancelled", reason });
  assert.equal(calls, 0);
});

test("a successful run closes its context and validates activity names before dispatch", async () => {
  let escaped;
  const result = await runWorkflow(async (_, context) => {
    escaped = context;
    await assert.rejects(context.activity("  ", null), /name is required/);
    return "done";
  }, null, { dispatch: unexpected });
  assert.deepEqual(result, { status: "completed", value: "done" });
  await assert.rejects(escaped.activity("escaped", null), /no longer active/);
});
