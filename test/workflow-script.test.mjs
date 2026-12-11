import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { compileIsolatedWorkflow } from "../src/features/workflow/isolated.ts";
import { compileWorkflow } from "../src/features/workflow/script.ts";

const unexpected = () => assert.fail("unexpected activity");
const header = `export const meta = {
  name: "preflight",
  description: 'Check the plan {then decide}',
  phases: ["Check", "Review"],
  tools: ["read", "grep"],
};`;

function capture() {
  const snapshots = [];
  return { snapshots, onProgress: (progress) => snapshots.push(progress) };
}

function statuses(snapshots) {
  return snapshots.map(({ status, phases }) => [status, ...phases.map(({ status: phaseStatus }) => phaseStatus)]);
}

test("script body has top-level await and return; metadata is readable before the body runs", async () => {
  const workflow = compileWorkflow(`// Not a regex-based header: comments, braces and trailing commas work.\n${header}
    phase("Check");
    const passed = await tools.read({ path: args });
    if (!passed) return { checked: true };
    phase("Review");
    return { review: await tools.grep({ pattern: args }) };
  `);
  assert.deepEqual(workflow.meta, {
    name: "preflight", description: "Check the plan {then decide}", phases: ["Check", "Review"], tools: ["read", "grep"],
  });
  const calls = [];
  const { snapshots, onProgress } = capture();
  const result = await workflow.run("task", {
    onProgress,
    dispatch: ({ name, input }) => { calls.push([name, input]); return false; },
  });
  assert.deepEqual(result, { status: "completed", value: { checked: true } });
  assert.deepEqual(calls, [["read", { path: "task" }]]);
  assert.deepEqual(statuses(snapshots), [
    ["running", "pending", "pending"],
    ["running", "active", "pending"],
    ["completed", "visited", "skipped"],
  ]);
  assert.deepEqual(snapshots.at(-1).phases.map(({ title }) => title), ["Check", "Review"]);
});

test("ordinary JavaScript control flow, JSON and caught activity errors work in both runtimes", async () => {
  const script = (isolated) => `export const meta = { name: "basics", description: "JS basics", isolated: ${isolated}, tools: ["read"] };
    const values = [];
    for (const value of args.values) values.push(value * 2);
    let count = 0;
    while (count < values.length) count++;
    let caught;
    try { await tools.read({path: "missing.txt"}); }
    catch (error) { caught = error.message; }
    return JSON.stringify({values, count, caught});`;
  for (const workflow of [compileWorkflow(script(false)), compileIsolatedWorkflow(script(true)).compiled]) {
    const result = await workflow.run({ values: [2, 3] }, {
      dispatch: () => { throw new Error("Not found"); },
    });
    assert.deepEqual(result, { status: "completed", value: '{"values":[4,6],"count":2,"caught":"Not found"}' });
  }
});

test("phases are markers, not a graph: the script may revisit or enter them out of declaration order", async () => {
  const workflow = compileWorkflow(`${header}
    for (const title of args) phase(title);
    return true;
  `);
  const { onProgress, snapshots } = capture();
  const result = await workflow.run(["Review", "Check", "Check", "Review"], { dispatch: unexpected, onProgress });
  assert.deepEqual(result, { status: "completed", value: true });
  assert.deepEqual(statuses(snapshots), [
    ["running", "pending", "pending"],
    ["running", "pending", "active"],
    ["running", "active", "visited"],
    ["running", "visited", "active"],
    ["completed", "visited", "visited"],
  ]);
});

test("an undeclared phase fails the run with the authored source line", async () => {
  const workflow = compileWorkflow(`${header}\nphase("Typo");`, "preflight.workflow.js");
  const { onProgress, snapshots } = capture();
  const result = await workflow.run(null, { dispatch: unexpected, onProgress });
  assert.equal(result.status, "failed");
  assert.match(result.error.message, /undeclared phase.*Typo/i);
  assert.match(result.error.stack, /preflight\.workflow\.js:7:/);
  assert.deepEqual(statuses(snapshots), [["running", "pending", "pending"], ["failed", "pending", "pending"]]);
});

test("metadata is literal, unique, and first; invalid scripts fail before execution", () => {
  const script = (phases) => `export const meta = { name: "n", description: "d", phases: ${phases} }; return true;`;
  for (const [source, message] of [
    [`return 4;`, /start with export const meta/i],
    [`export const meta = getMetadata();`, /object literal/i],
    [`export const meta = { ...extra, name: "n", description: "d" };`, /literal properties/i],
    [`export const meta = { name: "one", name: "two", description: "d" };`, /duplicate metadata/i],
    [script('["Check", "Check"]'), /duplicate phase/i],
    [script('["  "]'), /non-empty string/i],
    [script('[,,]'), /non-empty string/i],
    [script('undefined'), /literal array/i],
    [`${header}\nimport "./other.js";`, /imports and exports/i],
    [`${header}\nexport default 2;`, /imports and exports/i],
    [`${header}\nconst broken = ;`, /bad.workflow.js:7:/i],
  ]) {
    assert.throws(() => compileWorkflow(source, "bad.workflow.js"), message);
  }
});

test("workflow grants are a frozen list of distinct literal tool names", () => {
  const source = (value) => `export const meta = { name: "n", description: "d", tools: ${value} };`;
  const { tools } = compileWorkflow(source('["read", "bash"]')).meta;
  assert.deepEqual(tools, ["read", "bash"]);
  assert.throws(() => tools.push("ls"), TypeError);
  for (const [value, pattern] of [
    ['["bash", "bash"]', /duplicate workflow tool/i], ["chooseTools()", /literal array/i],
    ['["*"]', /invalid workflow tool/i], ['["bash", ...extra]', /non-empty string literal/i],
    ['["agent"]', /was removed.*tools\.subagent/], ['["agent_group"]', /was removed.*tools\.subagent/],
  ]) assert.throws(() => compileWorkflow(source(value)), pattern);
});

test("agent replay requires explicit literal opt-in on a saved recoverable agent workflow", () => {
  const configured = (extra) => `export const meta = { name: "review", description: "review", ${extra} };`;
  assert.equal(compileWorkflow(configured('agentReplay: true, recoverable: true, tools: ["subagent"]')).meta.agentReplay, true);
  assert.equal(compileWorkflow(configured('recoverable: true, tools: ["subagent"]')).meta.agentReplay, undefined);
  assert.throws(() => compileWorkflow(configured('agentReplay: true, tools: ["subagent"]')), /requires a saved, recoverable/);
  assert.throws(() => compileWorkflow(configured('agentReplay: true, recoverable: true')), /"subagent" grant/);
  assert.throws(() => compileWorkflow(configured('agentReplay: "yes", recoverable: true, tools: ["subagent"]')), /boolean literal/);
});

test("a script may omit phases, and observer failures do not affect the run", async () => {
  const workflow = compileWorkflow(`export const meta = { name: "n", description: "d" }\nreturn args;`);
  let count = 0;
  const result = await workflow.run(3, {
    dispatch: unexpected,
    onProgress: () => {
      if (++count === 1) throw new Error("observer failure");
      return Promise.reject(new Error("async observer failure"));
    },
  });
  await nextTurn();
  assert.deepEqual(workflow.meta.phases, []);
  assert.deepEqual(result, { status: "completed", value: 3 });
  assert.equal(count, 2);
});

test("pre-cancellation reports a terminal snapshot without evaluating the script", async () => {
  const workflow = compileWorkflow(`${header}\nargs.started = true;`);
  const { onProgress, snapshots } = capture();
  const reason = new Error("stop before start");
  const args = { started: false };
  const result = await workflow.run(args, { signal: AbortSignal.abort(reason), dispatch: unexpected, onProgress });
  assert.equal(args.started, false);
  assert.deepEqual(result, { status: "cancelled", reason });
  assert.deepEqual(statuses(snapshots), [["cancelled", "pending", "pending"]]);
  assert.throws(() => workflow.meta.phases.push("Other"), TypeError);
  assert.throws(() => { snapshots[0].phases[0].status = "active"; }, TypeError);
});

test("progress is per run, closes with the script, and reports cancellation only after cleanup", async () => {
  const workflow = compileWorkflow(`${header}
    phase(args.title);
    args.capture?.(phase);
    return await tools.read({ path: "fixture.txt" });
  `);
  const controller = new AbortController();
  const { promise: cleanup, resolve } = Promise.withResolvers();
  const { promise: dispatchStarted, resolve: started } = Promise.withResolvers();
  const first = capture();
  const second = capture();
  let markPhase;
  const run = workflow.run({ title: "Check", capture: (phase) => { markPhase = phase; } }, {
    signal: controller.signal,
    onProgress: first.onProgress,
    dispatch: (_, signal) => { started(signal); return cleanup; },
  });
  const signal = await dispatchStarted;
  const otherResult = await workflow.run({ title: "Review" }, { dispatch: () => "done", onProgress: second.onProgress });
  const reason = new Error("cancel");
  controller.abort(reason);
  assert.equal(signal.reason, reason);
  assert.throws(() => markPhase("Review"), (error) => error === reason);
  await nextTurn();
  assert.deepEqual(statuses(first.snapshots), [["running", "pending", "pending"], ["running", "active", "pending"]]);
  resolve("late result");
  assert.deepEqual(await run, { status: "cancelled", reason });
  assert.throws(() => markPhase("Review"), /no longer active/);
  assert.deepEqual(statuses(first.snapshots).at(-1), ["cancelled", "visited", "pending"]);
  assert.deepEqual(otherResult, { status: "completed", value: "done" });
  assert.deepEqual(statuses(second.snapshots).at(-1), ["completed", "skipped", "visited"]);
});
