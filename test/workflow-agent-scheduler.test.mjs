import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate as tick } from "node:timers/promises";
import { test } from "node:test";
import { createWorkflowAgentScheduler } from "../src/features/workflow/agent-scheduler.ts";
import { createWorkflowPause } from "../src/features/workflow/pause.ts";

const spec = (key, input = key) => ({ key, fingerprint: createHash("sha256").update(input).digest("hex") });
const success = (value) => ({ status: "completed", value });

function fixture(records = [], signal, write = (record) => { records.push(record); }) {
  return createWorkflowAgentScheduler({ recorded: [...records], commit: write, signal });
}

test("unconfirmed cleanup blocks a requested restart and durable recovery", async () => {
  const records = [];
  const scheduler = fixture(records);
  const pure = { ...spec("target"), toolFree: true };
  const result = scheduler.submit(pure, (signal, attempt) => {
    assert.equal(attempt, 1);
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ status: "unknown" }), { once: true }));
  });
  assert.equal(scheduler.control("target", 1, "restart"), true);
  await assert.rejects(result, /Outcome unknown/);
  await scheduler.close();
  assert.equal(records.at(-1).kind, "uncertain");
  const reopened = createWorkflowAgentScheduler({ recorded: records, commit: () => assert.fail("wrote"), recoverInterrupted: true });
  assert.deepEqual(await reopened.submit(pure, () => assert.fail("relaunched")), { status: "unknown" });
  await reopened.close();
});

test("1000 logical agents share one FIFO with at most sixteen concurrent attempts", async () => {
  const records = [];
  const scheduler = fixture(records);
  const starts = [];
  let active = 0;
  let peak = 0;
  const jobs = Array.from({ length: 1000 }, (_, i) => scheduler.submit(spec(`agent-${i}`), async () => {
    assert.deepEqual(records.at(-1), { kind: "start", ...spec(`agent-${i}`), attempt: 1 });
    starts.push(i);
    peak = Math.max(peak, ++active);
    await tick();
    active--;
    return success(i);
  }));
  await assert.rejects(scheduler.submit(spec("over-limit"), () => assert.fail("ran over limit")), /1000/);
  const results = await Promise.all(jobs);
  assert.equal(peak, 16);
  assert.deepEqual(starts, jobs.map((_, i) => i));
  assert.deepEqual(results, jobs.map((_, i) => success(i)));
  assert.equal(records.length, 2000);
  assert.equal(records.at(-1).kind, "settled");
});

test("named jobs wait outside the active slots and restart only after the prior attempt drains", { timeout: 2_000 }, async (t) => {
  const records = [];
  const scheduler = fixture(records);
  t.after(() => scheduler.close());
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const drained = Promise.withResolvers();
  let ready = false;
  const attempts = [];
  const launch = scheduler.submit(spec("named"), async (signal, attempt) => {
    attempts.push(attempt);
    if (attempt > 1) return success("restarted");
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    started.resolve();
    await drained.promise;
    return { status: "cancelled" };
  }, undefined, { instance: "bob", ready: () => ready });
  const unnamed = await scheduler.submit(spec("unnamed"), () => success("runs first"));
  assert.deepEqual(unnamed, success("runs first"));
  assert.equal(records.some(({ key }) => key === "named"), false);
  ready = true;
  await started.promise;
  assert.equal(scheduler.control("named", 1, "restart"), true);
  await aborted.promise;
  assert.deepEqual(attempts, [1]);
  drained.resolve();
  assert.deepEqual(await launch, success("restarted"));
  assert.deepEqual(attempts, [1, 2]);
});

test("reopen matches committed results by key, not scheduling or finish order", async () => {
  const records = [];
  const s = fixture(records);
  const gate = Promise.withResolvers();
  const alpha = s.submit(spec("alpha"), () => gate.promise);
  assert.deepEqual(await s.submit(spec("beta"), () => success({ id: 2 })), success({ id: 2 }));
  gate.resolve(success({ id: 1 }));
  await alpha;
  assert.deepEqual(records.map(({ key }) => key), ["alpha", "beta", "beta", "alpha"]);
  const reopened = fixture(records);
  const noLaunch = () => assert.fail("replayed work must not run again");
  await assert.rejects(reopened.submit(spec("fresh"), noLaunch), /Match all recorded agents/);
  const output = await reopened.submit(spec("beta"), noLaunch);
  output.value.id = 999;
  assert.match(reopened.failure().message, /did not match all recorded agents/);
  assert.deepEqual(await reopened.submit(spec("alpha"), noLaunch), success({ id: 1 }));
  assert.equal(reopened.failure(), undefined);
  await assert.rejects(reopened.submit(spec("beta"), noLaunch), /already submitted/);
  await assert.rejects(fixture(records).submit(spec("beta", "new prompt"), noLaunch), /changed/);
  assert.equal(records.length, 4);
});

test("unsettled attempts remain unknown and block fresh admissions on reopen", async () => {
  const records = [{ kind: "start", ...spec("possibly-ran"), attempt: 1 }];
  const s = fixture(records);
  const noLaunch = () => assert.fail("uncertain or fresh work must not run");
  const old = await s.submit(spec("possibly-ran"), noLaunch);
  assert.equal(old.status, "unknown");
  assert.match(s.failure().message, /unknown/);
  await assert.rejects(s.submit(spec("fresh"), noLaunch), /unknown/);
  assert.equal(records.length, 1);
  assert.throws(() => fixture([...records, records[0]]), /Invalid agent checkpoint/);
  assert.throws(() => fixture([{ kind: "settled", key: "missing", attempt: 1, payload: JSON.stringify(success(1)) }]), /Invalid agent checkpoint/);
});

test("an approved interruption restarts at the next durable attempt", async () => {
  const pure = { ...spec("interrupted"), toolFree: true };
  const records = [{ kind: "start", ...pure, attempt: 1 }];
  assert.deepEqual(await fixture(records).submit(pure, () => assert.fail("not approved")), { status: "unknown" });
  const resume = (entries = records) => createWorkflowAgentScheduler({ recorded: [...entries], recoverInterrupted: true, commit(record) { records.push(record); } });
  const gate = Promise.withResolvers();
  const scheduler = resume();
  const restarted = scheduler.submit(pure, (_, attempt) => {
    assert.equal(attempt, 2);
    assert.deepEqual(records.at(-1), { kind: "start", ...pure, attempt: 2, recovered: true });
    return gate.promise;
  });
  let ran = false;
  const next = scheduler.submit(spec("new"), () => { ran = true; return success("new"); });
  await tick();
  assert.equal(ran, false);
  assert.match(scheduler.failure().message, /has not settled/);
  gate.resolve(success("retry"));
  assert.deepEqual(await restarted, success("retry"));
  assert.deepEqual(await next, success("new"));
  assert.deepEqual(await resume().submit(pure, () => assert.fail("already settled")), success("retry"));
  const noLaunch = () => assert.fail("unsafe interruption must not restart");
  await assert.rejects(resume(records.slice(0, 1)).submit(spec("interrupted"), noLaunch), /tool grants/);
  await assert.rejects(resume([{ kind: "start", ...spec("interrupted"), attempt: 1 }]).submit(pure, noLaunch), /tool grants/);
  assert.throws(() => resume([{ kind: "start", ...spec("interrupted"), attempt: 1 }, { kind: "start", ...pure, attempt: 2, recovered: true }]), /Invalid agent checkpoint/);
});

test("an approved tool-enabled retry keeps its normal admission gate and refuses known cleanup uncertainty", async () => {
  const job = spec("interrupted");
  const start = { kind: "start", ...job, attempt: 1 };
  const records = [start];
  const noLaunch = () => assert.fail("unconfirmed cleanup must not restart");
  const unknown = createWorkflowAgentScheduler({ recorded: [start, { kind: "uncertain", key: job.key, attempt: 1 }], recoverInterrupted: true, commit: noLaunch });
  assert.deepEqual(await unknown.submit(job, noLaunch), { status: "unknown" });
  const s = createWorkflowAgentScheduler({ recorded: [...records], recoverInterrupted: true, commit: (record) => { records.push(record); } });
  let ready = false;
  const result = s.submit(job, (_, attempt) => {
    assert.equal(attempt, 2);
    assert.deepEqual(records.at(-1), { kind: "start", ...job, attempt: 2, recovered: true });
    return success("retried");
  }, undefined, { instance: "bob", ready: () => ready });
  await tick();
  assert.equal(records.length, 1);
  ready = true;
  assert.deepEqual(await result, success("retried"));
});

test("a journal start failure never launches the uncommitted agent", async () => {
  const s = fixture([], undefined, () => { throw new Error("disk full"); });
  const noLaunch = () => assert.fail("journal must commit start before dispatch");
  await assert.rejects(s.submit(spec("agent"), noLaunch), /start.*journal/i);
  await assert.rejects(s.submit(spec("next"), noLaunch), /start.*journal/i);
});

test("a settlement failure blocks pending work and aborts and drains launched siblings", async () => {
  const records = [];
  const release = Promise.withResolvers();
  const s = fixture(records, undefined, (record) => {
    if (record.kind === "settled") throw new Error("disk closed");
    records.push(record);
  });
  const blocked = Promise.withResolvers();
  const first = s.submit(spec("agent"), () => release.promise);
  const siblings = Array.from({ length: 15 }, (_, i) => s.submit(spec(`sibling-${i}`), (signal) => new Promise((resolve) => {
    signal.addEventListener("abort", () => void blocked.promise.then(() => resolve(success("too late"))), { once: true });
  })));
  const queued = s.submit(spec("queued"), () => assert.fail("queued job ran"));
  const siblingResults = Promise.allSettled(siblings);
  const queueResult = assert.rejects(queued, /result.*journal/i);
  const firstResult = assert.rejects(first, /result.*journal/i);
  release.resolve(success("must not be returned"));
  await firstResult;
  await queueResult;
  assert.equal(records.length, 16);
  let closed = false;
  const close = s.close().then(() => { closed = true; });
  await tick();
  assert.equal(closed, false);
  blocked.resolve();
  assert.ok((await siblingResults).every(({ status }) => status === "rejected"));
  await close;
  assert.equal(records.length, 16);
});

test("abort cancels queued work without journaling a start and waits for started cleanup", async () => {
  const records = [];
  const abort = new AbortController();
  const release = Promise.withResolvers();
  const s = fixture(records, abort.signal);
  const running = Array.from({ length: 16 }, (_, i) => s.submit(spec(`running-${i}`), async (signal) => {
    await release.promise;
    assert.ok(signal.aborted);
    return success("must not leak");
  }));
  const queued = s.submit(spec("queued"), () => assert.fail("ran after abort"));
  abort.abort();
  assert.deepEqual(await queued, { status: "cancelled" });
  assert.equal(records.length, 16);
  release.resolve();
  assert.ok((await Promise.all(running)).every(({ status }) => status === "cancelled"));
  assert.equal(records.length, 32);
});

test("restart is durable, drains the old attempt and respects pause without aborting siblings", async () => {
  const records = [];
  const pause = createWorkflowPause();
  const s = createWorkflowAgentScheduler({ pause, commit: (record) => { records.push(record); } });
  const exit = Promise.withResolvers(), oldAbort = Promise.withResolvers(), sibling = Promise.withResolvers();
  const attempts = [];
  const target = s.submit(spec("target"), async (signal, n) => {
    attempts.push(n);
    if (n === 2) return success("new output");
    signal.addEventListener("abort", () => oldAbort.resolve(records.at(-1)), { once: true });
    await exit.promise;
    return success("stale output");
  });
  const siblingResult = s.submit(spec("sibling"), async (signal) => {
    await sibling.promise;
    assert.equal(signal.aborted, false);
    return success("sibling output");
  });
  pause.toggle();
  const queued = s.submit(spec("queued"), () => success("after resume"));
  assert.equal(s.control("target", 1, "restart"), true);
  assert.deepEqual(await oldAbort.promise, { kind: "control", key: "target", attempt: 1, action: "restart" });
  assert.equal(s.control("target", 1, "restart"), false);
  sibling.resolve();
  assert.deepEqual(await siblingResult, success("sibling output"));
  assert.deepEqual(attempts, [1]);
  exit.resolve();
  await tick();
  assert.deepEqual(attempts, [1]);
  assert.equal(records.some(({ key }) => key === "queued"), false);
  const parked = fixture(records);
  assert.deepEqual(await parked.submit(spec("target"), () => assert.fail("restart must not be automatic after crash")), { status: "unknown" });
  assert.match(parked.failure().message, /unknown/);
  pause.toggle();
  assert.deepEqual(await target, success("new output"));
  assert.deepEqual(await queued, success("after resume"));
  assert.equal(s.control("target", 1, "stop"), false);
  assert.deepEqual(attempts, [1, 2]);
  assert.deepEqual(records.filter(({ key }) => key === "target").map(({ kind, attempt }) => [kind, attempt]), [
    ["start", 1], ["control", 1], ["settled", 1], ["start", 2], ["settled", 2],
  ]);
  assert.deepEqual(await fixture(records).submit(spec("target"), () => assert.fail("replayed restarted agent")), success("new output"));
  assert.throws(() => fixture(records.filter(({ kind }) => kind !== "control")), /Invalid agent checkpoint/);
  assert.throws(() => fixture(records.map((record) => record.kind === "settled" && record.key === "target" && record.attempt === 1
    ? { ...record, payload: JSON.stringify(success("stale output")) } : record)), /Invalid agent checkpoint/);
});

test("stopping one attempt cancels only that job and stale controls cannot select its replacement", async () => {
  const records = [];
  const s = fixture(records);
  const attempt2 = Promise.withResolvers();
  const job = s.submit(spec("job"), (signal, attempt) => new Promise((resolve) => {
    if (attempt === 2) attempt2.resolve();
    signal.addEventListener("abort", () => resolve(success("too late")), { once: true });
  }));
  assert.equal(s.control("job", 1, "restart"), true);
  await attempt2.promise;
  assert.equal(s.control("job", 1, "stop"), false);
  assert.equal(s.control("job", 2, "stop"), true);
  assert.deepEqual(await job, { status: "cancelled" });
  assert.deepEqual(await s.submit(spec("independent"), () => success("ran")), success("ran"));
  assert.deepEqual(await fixture(records).submit(spec("job"), () => assert.fail("restarted stopped job")), { status: "cancelled" });
});

test("failed control or whole-run abort prevents a replacement from starting", async () => {
  for (const failWrite of [true, false]) {
    const exit = Promise.withResolvers();
    const abort = new AbortController();
    const s = fixture([], abort.signal, (record) => { if (failWrite && record.kind === "control") throw new Error("disk full"); });
    let launches = 0;
    const job = s.submit(spec("job"), async () => { launches++; await exit.promise; return success(1); });
    assert.equal(s.control("job", 1, "restart"), !failWrite);
    abort.abort();
    exit.resolve();
    if (failWrite) await assert.rejects(job, /control.*journal/);
    else assert.deepEqual(await job, { status: "cancelled" });
    await s.close();
    assert.equal(launches, 1);
  }
});

test("adapter errors and non-JSON successes are recorded as failures, without automatic retry", async () => {
  const records = [];
  const s = fixture(records);
  assert.equal((await s.submit(spec("throw"), () => { throw new Error("provider error"); })).status, "failed");
  assert.equal((await s.submit(spec("cyclic"), () => { const o = {}; o.self = o; return success(o); })).status, "failed");
  assert.equal((await s.submit(spec("valid"), () => success([1, 2]))).status, "completed");
  assert.equal(records.length, 6);
  const reopen = fixture(records);
  assert.equal((await reopen.submit(spec("throw"), () => assert.fail("retried recorded failure"))).status, "failed");
});
