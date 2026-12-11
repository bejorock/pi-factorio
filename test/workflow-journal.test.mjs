import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { inspectAgentReplay, inspectPhaseReplay, inspectRecordedAgent, listReplayPhases, listWorkflowRuns, openAgentReplayJournal, openJournal, preflightWorkflowResume } from "../src/features/workflow/journal.ts";
import { compileWorkflow } from "../src/features/workflow/script.ts";

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "factorio-journal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let manager = SessionManager.create(dir, dir);
  manager.appendMessage({ role: "user", content: "Start workflow", timestamp: Date.now() });
  const ctx = { get sessionManager() { return manager; } };
  let rejectEntry;
  const pi = { appendEntry: (type, data) => {
    if (data.kind === rejectEntry) throw new Error("disk full");
    return manager.appendCustomEntry(type, data);
  } };
  const open = (id, { source = "review source", args = { check: true }, recoverable = true, agentReplay = false, expectedInterrupted = [], extensionDigest } = {}) =>
    openJournal(pi, ctx, "review", source, args, recoverable, id, agentReplay, expectedInterrupted, undefined, false, extensionDigest);
  const openReplay = (plan, source = "review source") => openAgentReplayJournal(pi, ctx, plan, source);
  return { ctx, open, openReplay, reject: (kind) => { rejectEntry = kind; }, restart: () => { manager = SessionManager.open(manager.getSessionFile()); } };
}

const signal = new AbortController().signal;
const request = (sequence, command = "printf OK") => ({ sequence, name: "bash", input: { command }, phase: "Check" });

test("journal survives opening the session on disk and reuses success without dispatch", async (t) => {
  const h = await setup(t);
  const original = h.open();
  const expected = { content: [{ type: "text", text: "CHECK_OK" }], details: { optional: undefined } };
  let calls = 0;
  const dispatch = () => { calls++; return expected; };
  assert.equal(await original.dispatch(dispatch)(request(1), signal), expected);
  original.release();
  h.restart();
  assert.deepEqual(listWorkflowRuns(h.ctx)[0], {
    id: original.id, name: "review", status: "interrupted", diagnostic: undefined, agents: [],
    activities: [{ sequence: 1, name: "bash", phase: "Check", outcome: "completed" }],
  });
  assert.throws(() => h.open(original.id, { args: { check: false } }), /source or arguments changed/);
  const resumed = h.open(original.id);
  const next = resumed.dispatch(dispatch);
  assert.deepEqual(await next(request(1), signal), { content: expected.content, details: {} });
  assert.equal(calls, 1);
  await next(request(2, "printf NEW"), signal);
  assert.equal(calls, 2);
  assert.equal(resumed.failure(), undefined);
  resumed.finish("completed", "Final report");
  resumed.release();
  h.restart();
  assert.equal(listWorkflowRuns(h.ctx)[0].status, "completed");
  assert.equal(listWorkflowRuns(h.ctx)[0].diagnostic, "Final report");
  assert.throws(() => h.open(original.id), /Only an interrupted/);
});

test("a direct subagent retry requires matching preflight, durable intent and a remaining attempt", async (t) => {
  const h = await setup(t);
  const job = { sequence: 1, name: "subagent", input: { tasks: [{ agent: "worker", task: "Write report" }] }, phase: "Check" };
  const original = h.open();
  const exitAfterStart = async (run, kind) => {
    const started = Promise.withResolvers();
    // Simulate a process that never returns an activity result after the journal write.
    void run.dispatch(() => { started.resolve(); return new Promise(() => {}); })(job, signal);
    await started.promise;
    assert.equal(h.ctx.sessionManager.getEntries().at(-1).data.kind, kind);
    run.release();
    h.restart();
  };
  await exitAfterStart(original, "activity");
  assert.throws(() => h.open(original.id), /changed during resume preflight/);
  const options = { expectedInterrupted: ["subagent #1"] };
  h.reject("retry-subagent");
  const refused = h.open(original.id, options);
  await assert.rejects(refused.dispatch(() => assert.fail("retry intent was not recorded"))(job, signal), /Could not journal the start/);
  refused.release();
  h.reject(undefined);
  for (let attempt = 2; attempt <= 6; attempt++) {
    await exitAfterStart(h.open(original.id, options), "retry-subagent");
    assert.equal(h.ctx.sessionManager.getEntries().at(-1).data.attempt, attempt);
  }
  assert.throws(() => h.open(original.id, options), /Outcome unknown for subagent #1/);
});

test("copied Pi files cannot acquire the same workspace recovery lock", async (t) => {
  const h = await setup(t);
  const manager = h.ctx.sessionManager;
  const cwd = manager.getCwd();
  const pi = (session) => ({ appendEntry: (type, data) => session.appendCustomEntry(type, data) });
  const open = (session, id) => openJournal(pi(session), { cwd, sessionManager: session }, "review", "source", {}, true, id);
  const run = open(manager);
  await run.dispatch(() => "confirmed")(request(1), signal);
  const copy = join(cwd, "copied-session.jsonl");
  await writeFile(copy, await readFile(manager.getSessionFile()), { mode: 0o600 });
  try {
    assert.throws(() => open(SessionManager.open(copy), run.id), /recoverable workflow already owns/);
  } finally { run.release(); }
  const resumed = open(SessionManager.open(copy), run.id);
  try {
    assert.equal(await resumed.dispatch(() => assert.fail("must reuse confirmed activity"))(request(1), signal), "confirmed");
    resumed.finish("completed", "Done");
  } finally { resumed.release(); }
  assert.throws(() => open(SessionManager.open(manager.getSessionFile()), run.id), /workspace workflow journal and Pi branch disagree/);
});

test("an explicit stop remains terminal even if Pi exits before its final snapshot", async (t) => {
  const h = await setup(t);
  const run = h.open();
  await run.dispatch(() => "confirmed")(request(1), signal);
  run.recordStop();
  run.release();
  h.restart();
  assert.match(listWorkflowRuns(h.ctx)[0].diagnostic, /Stop was requested/);
  assert.throws(() => h.open(run.id), /explicitly stopped workflow cannot resume/);
});

const startAgent = (journal, key, capture = true, sequence = 1, phase) => journal.commitAgent({ kind: "start", key, attempt: 1, fingerprint: "a".repeat(64),
  ...(capture && { replayInput: JSON.stringify({ input: { key, agent: "reviewer", task: "PRIVATE TASK" }, phase, sequence }) }) });
const finishAgent = (journal, key, outcome = { status: "completed", value: "PRIVATE RESULT" }) => journal.commitAgent({ kind: "settled", key, attempt: 1, payload: JSON.stringify(outcome) });

test("historical terminal inspection only uses already recorded data from the selected branch", async (t) => {
  const h = await setup(t);
  const before = h.ctx.sessionManager.getLeafId();
  const resultOnly = h.open();
  startAgent(resultOnly, "first", false); finishAgent(resultOnly, "first");
  resultOnly.finish("completed", ""); resultOnly.release();
  const withInput = h.open(undefined, { agentReplay: true });
  startAgent(withInput, "second"); finishAgent(withInput, "second", { status: "completed", value: { count: 2 } });
  withInput.finish("completed", ""); withInput.release();
  h.restart();
  assert.deepEqual(inspectRecordedAgent(h.ctx, resultOnly.id, "first"), { prompt: undefined, result: "PRIVATE RESULT" });
  assert.deepEqual(inspectRecordedAgent(h.ctx, withInput.id, "second"), { prompt: "PRIVATE TASK", result: '{\n  "count": 2\n}' });
  assert.doesNotMatch(JSON.stringify(listWorkflowRuns(h.ctx)), /PRIVATE TASK|PRIVATE RESULT/);
  h.ctx.sessionManager.branch(before);
  assert.equal(inspectRecordedAgent(h.ctx, withInput.id, "second"), undefined);
});

test("targeted replay has its own durable identity, blocks full continuation and keeps the source outcome intact", async (t) => {
  const h = await setup(t);
  const original = h.open(undefined, { agentReplay: true });
  startAgent(original, "first"); finishAgent(original, "first");
  startAgent(original, "second"); finishAgent(original, "second", { status: "failed", message: "Fault" });
  original.release();
  h.restart();
  assert.throws(() => inspectAgentReplay(h.ctx, original.id, "absent"), /No confirmed/);
  const plan = inspectAgentReplay(h.ctx, original.id, "second");
  assert.match(plan.input, /PRIVATE TASK/);
  assert.throws(() => h.openReplay(plan, "different"), /source changed/);
  const replay = h.openReplay(plan);
  assert.notEqual(replay.id, original.id);
  assert.equal(replay.capturesAgentInputs, false);
  startAgent(replay, "second", false); finishAgent(replay, "second");
  replay.finish("completed", ""); replay.release();
  h.restart();
  const [newRun, oldRun] = listWorkflowRuns(h.ctx);
  assert.deepEqual(newRun.replayOf, { runId: original.id, agentKey: "second" });
  assert.equal(newRun.agents[0].status, "completed");
  assert.equal(oldRun.agents[1].status, "failed");
  assert.doesNotMatch(JSON.stringify([newRun, oldRun]), /PRIVATE/);
  assert.throws(() => h.open(original.id, { agentReplay: true }), /linked agent replay/);
  assert.throws(() => inspectAgentReplay(h.ctx, newRun.id, "second"), /did not opt/);
});

test("targeted replay refuses unknown attempts, unwritten settlements, disabled input capture and changed branches", async (t) => {
  const h = await setup(t);
  const legacy = h.open();
  startAgent(legacy, "first", false); finishAgent(legacy, "first"); legacy.release();
  assert.throws(() => inspectAgentReplay(h.ctx, legacy.id, "first"), /did not opt/);
  const uncertain = h.open(undefined, { agentReplay: true });
  startAgent(uncertain, "first"); finishAgent(uncertain, "first"); startAgent(uncertain, "second"); uncertain.release();
  assert.throws(() => inspectAgentReplay(h.ctx, uncertain.id, "first"), /prior agent attempt has an unknown outcome/);
  const incomplete = h.open(undefined, { agentReplay: true });
  startAgent(incomplete, "first"); finishAgent(incomplete, "first");
  h.reject("settled");
  await assert.rejects(incomplete.dispatch(() => 1)(request(1), signal), /Could not journal/);
  incomplete.release();
  assert.throws(() => inspectAgentReplay(h.ctx, incomplete.id, "first"), /prior Pi activity has an unknown outcome/);
  h.reject(undefined);
  const original = h.open(undefined, { agentReplay: true });
  startAgent(original, "first"); finishAgent(original, "first"); original.release();
  const plan = inspectAgentReplay(h.ctx, original.id, "first");
  h.ctx.sessionManager.appendMessage({ role: "user", content: "Other turn", timestamp: Date.now() });
  assert.throws(() => h.openReplay(plan), /changed after replay review/);
  const replay = h.openReplay(inspectAgentReplay(h.ctx, original.id, "first"));
  startAgent(replay, "first", false);
  replay.finish("failed", "Check effects first"); replay.release();
  assert.throws(() => inspectAgentReplay(h.ctx, original.id, "first"), /linked replay has an unknown outcome/);
  h.ctx.sessionManager.branch(plan.leafId);
  assert.throws(() => inspectAgentReplay(h.ctx, original.id, "first"), /No valid workflow run/);
});

test("phase replay sorts the selected phase by submission and refuses mixed and cancelled phases", async (t) => {
  const h = await setup(t);
  const original = h.open(undefined, { agentReplay: true });
  startAgent(original, "second", true, 2, "Review"); finishAgent(original, "second");
  startAgent(original, "first", true, 1, "Review"); finishAgent(original, "first");
  startAgent(original, "mixed", true, 3, "Check"); finishAgent(original, "mixed");
  startAgent(original, "cancel", true, 4, "Draft"); finishAgent(original, "cancel", { status: "cancelled" });
  await original.dispatch(async () => ({ content: [] }))(request(1), signal);
  original.finish("completed", ""); original.release();
  h.restart();
  assert.deepEqual(listReplayPhases(h.ctx, original.id), ["Review"]);
  assert.throws(() => inspectPhaseReplay(h.ctx, original.id, "Check"), /direct Pi activity/);
  assert.throws(() => inspectPhaseReplay(h.ctx, original.id, "Draft"), /cancelled agent/);
  assert.throws(() => inspectPhaseReplay(h.ctx, original.id, "Other"), /No recorded workflow agents/);
  const plan = inspectPhaseReplay(h.ctx, original.id, "Review");
  assert.deepEqual(plan.agents.map(({ key }) => key), ["first", "second"]);
  const linked = h.openReplay(plan);
  linked.finish("completed", ""); linked.release();
  h.restart();
  assert.deepEqual(listWorkflowRuns(h.ctx)[0].replayOf, { runId: original.id, phase: "Review" });
  assert.equal(listWorkflowRuns(h.ctx)[1].id, original.id);
});

test("phase replay refuses an interrupted source or unknown outcome anywhere in its history", async (t) => {
  const h = await setup(t);
  const original = h.open(undefined, { agentReplay: true });
  startAgent(original, "first", true, 1, "Review"); finishAgent(original, "first");
  original.release();
  assert.throws(() => inspectPhaseReplay(h.ctx, original.id, "Review"), /completed workflow run/);
  const uncertain = h.open(undefined, { agentReplay: true });
  startAgent(uncertain, "first", true, 1, "Review"); finishAgent(uncertain, "first");
  startAgent(uncertain, "unknown", true, 2, "Other");
  uncertain.finish("completed", ""); uncertain.release();
  assert.throws(() => inspectPhaseReplay(h.ctx, uncertain.id, "Review"), /unknown outcome/);
});

test("recording failure before or after dispatch never retries uncertain side effects", async (t) => {
  const h = await setup(t);
  let calls = 0;
  const dispatch = () => { calls++; return 1; };
  let run = h.open();
  h.reject("activity");
  await assert.rejects(run.dispatch(dispatch)(request(1), signal), /No activity was dispatched/);
  assert.equal(calls, 0);
  run.release();
  h.reject("settled");
  run = h.open();
  await assert.rejects(run.dispatch(dispatch)(request(1), signal), /Check its effects/);
  run.release();
  h.restart();
  assert.equal(calls, 1);
  assert.equal(listWorkflowRuns(h.ctx)[0].activities[0].outcome, undefined);
  assert.match(listWorkflowRuns(h.ctx)[0].diagnostic, /Outcome unknown.*cannot resume/);
  assert.throws(() => h.open(run.id), /Outcome unknown.*will not be rerun/);
});

test("diverging replay, failure, unusable output and rewind fail closed", async (t) => {
  const h = await setup(t);
  const run = h.open();
  const priorToActivity = h.ctx.sessionManager.getLeafId();
  await run.dispatch(() => 1)(request(1), signal);
  run.release();
  const resumed = h.open(run.id);
  const whenDiverged = resumed.dispatch(() => assert.fail("dispatched after divergence"));
  await assert.rejects(whenDiverged(request(1, "printf DIFFERENT"), signal), /diverged/);
  await assert.rejects(whenDiverged(request(2), signal), /diverged/);
  resumed.release();
  h.ctx.sessionManager.branch(priorToActivity);
  assert.throws(() => h.open(run.id), /valid journal/);
  const failed = h.open();
  await assert.rejects(failed.dispatch(() => { throw new Error("failed dispatch"); })(request(1), signal), /failed dispatch/);
  failed.release();
  assert.throws(() => h.open(failed.id), /No replayable success/);
  assert.deepEqual(listWorkflowRuns(h.ctx)[0].activities[0], { sequence: 1, name: "bash", phase: "Check", outcome: "failed" });
  const oversized = h.open();
  assert.equal((await oversized.dispatch(() => "x".repeat(70_000))(request(1), signal)).length, 70_000);
  oversized.release();
  assert.throws(() => h.open(oversized.id), /No replayable success/);
});

test("a parallel replay cannot open a new side effect before the recorded prefix settles", async (t) => {
  const h = await setup(t);
  const run = h.open();
  await run.dispatch(() => 1)(request(1), signal);
  run.release();
  const resumed = h.open(run.id);
  const dispatch = resumed.dispatch(() => assert.fail("unexpected dispatch during replay"));
  const results = await Promise.allSettled([dispatch(request(1), signal), dispatch(request(2), signal)]);
  assert.deepEqual(results.map(({ status }) => status), ["rejected", "rejected"]);
  assert.match(resumed.failure().message, /must await each activity/);
  resumed.release();
});

test("separate Pi session handles cannot claim the same journal concurrently or resume stale state", async (t) => {
  const h = await setup(t);
  const run = h.open();
  const other = SessionManager.open(h.ctx.sessionManager.getSessionFile());
  const resume = () => openJournal({ appendEntry: () => assert.fail("stale handle appended") }, { sessionManager: other }, "review", "review source", { check: true }, true, run.id);
  assert.throws(resume, /already owns this session/);
  await run.dispatch(() => 1)(request(1), signal);
  run.release();
  assert.throws(resume, /changed on disk/);
  h.open(run.id).release();
});

test("preflight writes no workflow entries and the lock recheck is authoritative", async (t) => {
  const h = await setup(t);
  const extensionDigest = "a".repeat(64);
  const run = h.open(undefined, { extensionDigest });
  await run.dispatch(() => "first")(request(1), signal);
  run.release();
  h.restart();
  const file = h.ctx.sessionManager.getSessionFile();
  const before = await readFile(file, "utf8");
  const preflight = preflightWorkflowResume(h.ctx, "review", "review source", { check: true }, true, run.id, false);
  assert.deepEqual(preflight, { interrupted: [], extensionDigest });
  assert.throws(() => h.open(run.id, { extensionDigest: "b".repeat(64) }), /extension selection changed during resume preflight/);
  assert.equal(await readFile(file, "utf8"), before);
  const competing = h.open(run.id, { extensionDigest });
  assert.throws(() => h.open(run.id, { extensionDigest }), /already owns this session/);
  competing.recordStop();
  competing.release();
  assert.throws(() => h.open(run.id, { extensionDigest }), /explicitly stopped workflow cannot resume/);
});

test("an unverifiable legacy marker is not removed or overwritten", async (t) => {
  const h = await setup(t);
  const file = h.ctx.sessionManager.getSessionFile();
  const marker = `${file}.factorio-workflow.lock`;
  await writeFile(marker, "2147483647\n", { flag: "wx" });
  assert.throws(() => h.open(), /verify the former owner has exited.*cannot verify this lock automatically/);
  assert.equal(await readFile(marker, "utf8"), "2147483647\n");
});

test("SIGKILL releases the journal claim without repeating a confirmed effect", {
  skip: process.platform !== "linux" || !["/usr/bin/flock", "/bin/flock"].some(existsSync),
}, async (t) => {
  const h = await setup(t);
  const file = h.ctx.sessionManager.getSessionFile();
  const crashed = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { SessionManager } from '@earendil-works/pi-coding-agent';
    import { openJournal } from ${JSON.stringify(new URL("../src/features/workflow/journal.ts", import.meta.url).href)};
    const sessionManager = SessionManager.open(process.argv[1]);
    const run = openJournal({ appendEntry: (...args) => sessionManager.appendCustomEntry(...args) },
      { sessionManager }, 'review', 'review source', { check: true }, true);
    await run.dispatch(() => 'confirmed')(${JSON.stringify(request(1))}, new AbortController().signal);
    process.kill(process.pid, 'SIGKILL');
  `, file], { encoding: "utf8", timeout: 5_000 });
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  const marker = `${file}.factorio-workflow.lock`;
  const kernelFile = `${file}.factorio-workflow.flock`;
  assert.equal((await stat(marker)).ino, (await stat(kernelFile)).ino, "crash left a verifiable marker");
  h.restart();
  const recovered = h.open(listWorkflowRuns(h.ctx)[0].id);
  try {
    assert.equal(await recovered.dispatch(() => assert.fail("repeated confirmed work"))(request(1), signal), "confirmed");
    recovered.finish("completed", "");
  } finally { recovered.release(); }
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(kernelFile), true, "the shared lock inode remains stable");
});

test("phase belongs to the activity call site and only opted-in scripts retain outputs", async (t) => {
  const h = await setup(t);
  const script = compileWorkflow(`export const meta = {name:"phase", description:"label", phases:["One","Two"], tools:["bash"]};
phase("One"); const first = tools.bash({ command: "true" });
phase("Two"); await first; return await tools.bash({ command: "true" });`);
  const run = h.open(undefined, { recoverable: false });
  let sequence = 0;
  const result = await script.run({}, { dispatch: run.dispatch(() => {
    if (++sequence === 2) throw new Error("fixture failure");
    return "DO-NOT-STORE-ME";
  }) });
  assert.equal(result.status, "failed");
  assert.equal(run.diagnostic(result.error), "bash #2 in phase Two");
  assert.equal(run.diagnostic(new Error("different failure")), undefined);
  const entries = h.ctx.sessionManager.getEntries().filter(({ type }) => type === "custom").map(({ data }) => data);
  assert.deepEqual(entries.filter(({ kind }) => kind === "activity").map(({ phase }) => phase), ["One", "Two"]);
  assert.doesNotMatch(JSON.stringify(entries), /DO-NOT-STORE-ME/);
  assert.throws(() => h.open(run.id, { recoverable: false }), /did not opt in/);
});
