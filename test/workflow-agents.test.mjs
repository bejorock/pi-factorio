import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWorkflowAgents } from "../src/features/workflow/agents.ts";
import { compileWorkflow } from "../src/features/workflow/script.ts";

async function setup(t, run, { allowed = true, journal, isolated = false } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-workflow-agents-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "extensions", "pi-factorio", "agents");
  await mkdir(dir, { recursive: true });
  const definition = (name, tools = "[]") => `---\nname: ${name}\ndescription: fixture\n${tools ? `tools: ${tools}\n` : ""}---\nReview the fixture.\n`;
  await writeFile(join(dir, "reviewer.md"), definition("suite-reviewer"));
  await writeFile(join(dir, "defaults.md"), definition("suite-defaults", ""));
  await writeFile(join(dir, "profile.md"), definition("suite-profile").replace("tools: []", "tools: []\nmodel: provider/test:medium\nthinking: low\nsystemPromptMode: replace\ntimeoutMs: 3000"));
  await writeFile(join(dir, "supervised.md"), definition("suite-supervised", "ask_supervisor"));
  const pi = { getAllTools: () => [], getActiveTools: () => [] };
  const ctx = { cwd, tools: [], isProjectTrusted: () => true };
  const controller = new AbortController();
  const agents = createWorkflowAgents(pi, ctx, run, journal, controller.signal, allowed,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, isolated);
  t.after(() => agents.close());
  return { agents, controller, cwd, dir };
}

// Most tests exercise the managed per-job path and its recorded replay shape.
const request = (key, values) => ({ sequence: 1, name: "agent", input: { key, agent: "suite-reviewer", task: "Review this file", ...values } });
const outputSchema = { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false };

test("a manually restarted named workflow job reopens the same conversation after cleanup", { timeout: 5_000, skip: process.platform !== "linux" }, async (t) => {
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const drain = Promise.withResolvers();
  t.after(() => drain.resolve());
  const records = [];
  const paths = [];
  const id = "4761955e-f0c7-4a6d-b658-2ad0f24ff317";
  let snapshot;
  const journal = { id, recordedAgents: [], commitAgent(entry) { records.push(entry); }, recording() {
    return { attempt: () => snapshot };
  } };
  const { agents, controller, cwd } = await setup(t, async ({ recording, signal, task }) => {
    assert.equal(task, "Review this file");
    const file = recording.attempt();
    paths.push(file);
    if (paths.length > 1) {
      assert.equal(JSON.parse(await readFile(file, "utf8")).id, id);
      return { status: "completed", text: "replacement finished" };
    }
    await writeFile(file, `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd })}\n`);
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    started.resolve();
    await drain.promise;
    return { status: "cancelled", text: "cancelled" };
  }, { journal });
  snapshot = join(cwd, "snapshot.jsonl");
  await writeFile(snapshot, "");
  const final = agents.replay(request("job", { instance: "bob", context: "fresh", overrides: { tools: ["read", "bash"] } }), controller.signal);
  await Promise.race([started.promise, final.then(() => assert.fail("job finished before restart"))]);
  assert.equal(agents.canControl("job", 1, "restart"), true);
  assert.equal(agents.control("job", 1, "restart"), true);
  await aborted.promise;
  assert.equal(paths.length, 1);
  drain.resolve();
  assert.deepEqual(await final, { status: "completed", value: "replacement finished" });
  assert.equal(paths.length, 2);
  assert.equal(paths[0], paths[1]);
  assert.deepEqual(records.filter(({ kind }) => kind === "start").map(({ attempt }) => attempt), [1, 2]);
});

test("workflow recovery records only explicitly empty grants as tool-free", async (t) => {
  const records = [];
  const launches = [];
  const { agents, controller } = await setup(t, async (options) => {
    launches.push(options);
    return { status: "completed", text: "done" };
  }, { journal: { recoverable: true, recordedAgents: [], commitAgent(record) { records.push(record); } } });
  await agents.replay(request("defaults", { agent: "suite-defaults" }), controller.signal);
  await agents.replay(request("empty"), controller.signal);
  await agents.replay(request("profile", { agent: "suite-profile" }), controller.signal);
  assert.deepEqual(launches.map(({ useDefaultTools }) => useDefaultTools), [true, undefined, undefined]);
  assert.deepEqual(records.filter(({ kind }) => kind === "start").map(({ toolFree }) => toolFree), [undefined, true, true]);
  const { model, thinking, systemPromptMode, timeoutMs } = launches[2];
  assert.deepEqual({ model, thinking, systemPromptMode, timeoutMs }, {
    model: "provider/test", thinking: "medium", systemPromptMode: "replace", timeoutMs: 3000,
  });
});

test("workflow overrides affect checkpoint identity and a locked profile cannot start or record an attempt", async (t) => {
  const records = [];
  const launches = [];
  const { agents, controller, cwd, dir } = await setup(t, async (options) => {
    launches.push(options);
    return { status: "completed", text: "done" };
  }, { journal: { recoverable: true, recordedAgents: [], capturesAgentInputs: true, commitAgent(record) { records.push(record); } } });
  await writeFile(join(dir, "locked.md"), "---\nname: suite-locked\ndescription: fixture\ntools: []\nallowOverride: false\n---\nOriginal instructions.\n");
  const dispatch = (key, values) => agents.replay(request(key, values), controller.signal);
  await assert.rejects(dispatch("locked", { agent: "suite-locked", overrides: { instructions: "Do something else" } }), /allowOverride: false.*Remove `overrides`/);
  assert.deepEqual(records, []);
  assert.deepEqual(launches, []);
  const overrides = { model: "provider/override:high", instructions: "Only review correctness.", tools: ["read"], turnBudget: { maxTurns: 2 } };
  await dispatch("default", { agent: "suite-profile" });
  await dispatch("overridden", { agent: "suite-profile", overrides });
  assert.equal(launches[1].model, "provider/override");
  assert.equal(launches[1].thinking, "high");
  assert.equal(launches[1].instructions, "Only review correctness.");
  assert.equal(launches[1].systemPromptMode, "replace");
  const starts = records.filter(({ kind }) => kind === "start");
  assert.deepEqual(launches[1].localTools, ["read"]);
  assert.deepEqual(launches[1].turnBudget, { maxTurns: 2, graceTurns: 1 });
  assert.equal(starts[0].toolFree, true);
  assert.equal(starts[1].toolFree, undefined);
  assert.notEqual(starts[0].fingerprint, starts[1].fingerprint);
  assert.deepEqual(JSON.parse(starts[1].replayInput).input.overrides, overrides);
  const pi = { getAllTools: () => [], getActiveTools: () => [] };
  const ctx = { cwd, tools: [], isProjectTrusted: () => true };
  const signal = controller.signal;
  const resume = createWorkflowAgents(pi, ctx, () => assert.fail("resume unexpectedly started a child"), {
    recoverable: true, recordedAgents: records.filter(({ key }) => key === "overridden"),
  }, signal, true);
  t.after(() => resume.close());
  await assert.rejects(resume.replay(request("overridden", { agent: "suite-profile", overrides: { ...overrides, turnBudget: { maxTurns: 3 } } }), signal), /changed since checkpoint/);
});

test("isolated overrides cannot add local tools, extension code, or new prompt file access", async (t) => {
  const launches = [];
  const { agents, controller, dir } = await setup(t, async (options) => {
    launches.push(options);
    return { status: "completed", text: "done" };
  }, { isolated: true });
  await writeFile(join(dir, "narrow.md"), "---\nname: suite-narrow\ndescription: Fixture\ntools: [read]\nextensions: []\n---\nFixture.\n");
  const dispatch = (key, overrides, agent = "suite-reviewer") => agents.replay(request(key, { agent, overrides }), controller.signal);
  await assert.rejects(dispatch("tool", { tools: ["write"] }), /overrides.tools may only remove/);
  await assert.rejects(dispatch("extension", { extensions: ["new.mjs"] }), /overrides.extensions may only remove/);
  await assert.rejects(dispatch("memory", { memory: { scope: "user", path: ".sensitive" } }), /overrides.memory cannot select a new file/);
  await assert.rejects(dispatch("inherit", { inheritProjectContext: true }), /cannot enable inherited/);
  assert.deepEqual(launches, []);
  await dispatch("remove-read", { tools: [], turnBudget: { maxTurns: 7 } }, "suite-narrow");
  assert.equal(launches[0].localTools, undefined);
  assert.equal(launches[0].turnBudget.maxTurns, 7);
});

test("workflow agents with extension startup code are never recorded as tool-free", async (t) => {
  const records = [];
  const launches = [];
  const { agents, controller, cwd, dir } = await setup(t, async (options) => {
    launches.push(options);
    return { status: "completed", text: "done" };
  }, { journal: { recordedAgents: [], commitAgent(record) { records.push(record); } } });
  await writeFile(join(dir, "..", "local.ts"), "export default () => {};\n");
  await writeFile(join(dir, "local.md"), "---\nname: suite-local\ndescription: Fixture\ntools: []\nextensions: [local.ts]\n---\nFixture.\n");
  assert.deepEqual(await agents.replay(request("local", { agent: "suite-local" }), controller.signal), { status: "completed", value: "done" });
  assert.deepEqual(launches[0].extensions, [{ path: join(dir, "..", "local.ts"), sha256: launches[0].extensions[0].sha256 }]);
  assert.match(launches[0].extensions[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(records.find(({ kind }) => kind === "start").toolFree, undefined);
});

test("recoverable workflows refuse a fork profile unless the call explicitly starts fresh", async (t) => {
  const launches = [];
  const { agents, controller, dir } = await setup(t, async (options) => {
    launches.push(options);
    return { status: "completed", text: "done" };
  }, { journal: { recoverable: true, recordedAgents: [], commitAgent() {} } });
  await writeFile(join(dir, "fork.md"), "---\nname: suite-fork\ndescription: Fixture\ntools: []\ndefaultContext: fork\n---\nFixture.\n");
  await assert.rejects(agents.replay(request("fork", { agent: "suite-fork" }), controller.signal), /require context: "fresh"/);
  await agents.replay(request("fresh", { agent: "suite-fork", context: "fresh" }), controller.signal);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].parentContext, undefined);
});

test("bad output schemas are refused before creating attempts or committing journal entries", async (t) => {
  const { agents, controller } = await setup(t, () => assert.fail("invalid schema launched a child"), {
    journal: { recordedAgents: [], commitAgent() { assert.fail("invalid schema reached the journal"); } },
  });
  const dispatch = (outputSchema) => agents.replay(request("invalid", { outputSchema }), controller.signal);
  await assert.rejects(dispatch(true), /must be a JSON Schema object/);
  await assert.rejects(dispatch({ type: "integer", minimun: 0 }), /unknown keyword/);
  await assert.rejects(dispatch({ type: "array", items: { $ref: "https://example.invalid/schema" } }), /does not support \$ref/);
  await assert.rejects(dispatch(JSON.parse('{"type":"object","properties":{"__proto__":{"type":"integer"}}}')), /does not support __proto__/);
  await assert.rejects(dispatch({ description: "x".repeat(17 * 1024) }), /exceeds 16 KiB/);
  let invoked = false;
  const accessor = { get type() { invoked = true; return "object"; } };
  await assert.rejects(dispatch(accessor), /plain JSON/);
  assert.equal(invoked, false);
});

test("structured values are checked without coercion before journal settlement", async (t) => {
  const records = [];
  const values = [{ count: "3" }, { count: 3, extra: true }, "x".repeat(49 * 1024), null, false];
  const { agents, controller } = await setup(t, async ({ outputSchema }) => {
    assert.ok(outputSchema);
    return { status: "completed", text: "never used", value: values.shift() };
  }, { journal: { recordedAgents: [], commitAgent(record) { records.push(record); } } });
  const dispatch = (key, schema) => agents.replay(request(key, { outputSchema: schema }), controller.signal);
  assert.match((await dispatch("wrong-type", outputSchema)).message, /\/value\/count must be integer/);
  assert.match((await dispatch("extra", outputSchema)).message, /additional properties/);
  assert.match((await dispatch("oversize", { type: "string" })).message, /exceeds 48 KiB/);
  assert.deepEqual(await dispatch("null", { type: "null" }), { status: "completed", value: null });
  assert.deepEqual(await dispatch("false", { type: "boolean" }), { status: "completed", value: false });
  assert.deepEqual(records.filter(({ kind }) => kind === "settled").map(({ payload }) => JSON.parse(payload).status), ["failed", "failed", "failed", "completed", "completed"]);
});

test("the output schema is fingerprinted and replays must satisfy it before new effects", async (t) => {
  const records = [];
  const cwd = await mkdtemp(join(tmpdir(), "factorio-agent-schema-replay-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".pi", "extensions", "pi-factorio", "agents"), { recursive: true });
  await writeFile(join(cwd, ".pi", "extensions", "pi-factorio", "agents", "review.md"), "---\nname: suite-reviewer\ndescription: fixture\n---\nReview the fixture.\n");
  const pi = { getAllTools: () => [], getActiveTools: () => [] };
  const ctx = { cwd, tools: [], isProjectTrusted: () => true };
  const signal = new AbortController().signal;
  const launch = () => ({ status: "completed", text: "not used", value: { count: 3 } });
  const register = (recordedAgents, run) => {
    const agents = createWorkflowAgents(pi, ctx, run, { recordedAgents, commitAgent(record) { records.push(record); } }, signal, true);
    t.after(() => agents.close());
    return agents;
  };
  const first = register([], launch);
  assert.deepEqual(await first.replay(request("review", { outputSchema }), signal), { status: "completed", value: { count: 3 } });
  const [start, settled] = records;
  const noRun = () => assert.fail("checkpoint unexpectedly launched a child");
  const changed = register([start, settled], noRun);
  const changedSchema = { ...outputSchema, properties: { count: { type: "number" } } };
  await assert.rejects(changed.replay(request("review", { outputSchema: changedSchema }), signal), /changed since checkpoint/);
  const corrupt = register([start, { ...settled, payload: '{"status":"completed","value":{"count":"3"}}' }], noRun);
  await assert.rejects(corrupt.replay(request("review", { outputSchema }), signal), /invalid structured output in its checkpoint/);
  assert.match(corrupt.failure().message, /invalid structured output/);
  await assert.rejects(corrupt.replay(request("new-work"), signal), /invalid structured output/);
  assert.equal(records.length, 2);
});

test("workflow-owned agent activities require a grant, a stable unique key, and an attached definition", async (t) => {
  const run = () => assert.fail("disallowed or malformed job launched");
  const disabled = await setup(t, run, { allowed: false });
  await assert.rejects(disabled.agents.replay(request("test"), disabled.controller.signal), /Declare "subagent"/);
  const { agents, controller } = await setup(t, run);
  const dispatch = (key, values) => agents.dispatch({ name: "subagent", sequence: 1, input: { tasks: [request(key, values).input] } }, controller.signal);
  await assert.rejects(dispatch("invalid key"), /key must be unique/);
  await assert.rejects(dispatch("invalid-input", { timeoutMs: 1 }), /key must be unique/);
  await assert.rejects(dispatch("supervised", { agent: "suite-supervised" }), /attached-only/);
  await assert.rejects(dispatch("supervised"), /already submitted/);
});

test("an uncaught script error drains sixteen attached agents without starting queued children", { timeout: 5000 }, async (t) => {
  const full = Promise.withResolvers();
  const cleaned = Promise.withResolvers();
  let launched = 0;
  let cancelled = 0;
  const records = [];
  const { agents, controller } = await setup(t, async ({ signal }) => {
    if (++launched === 16) full.resolve();
    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    cancelled++;
    await cleaned.promise;
    return { status: "cancelled", text: "Cancelled" };
  }, { journal: { recordedAgents: [], commitAgent(record) { records.push(record); } } });
  const compiled = compileWorkflow(`export const meta = { name: "cancel", description: "Check queue cleanup", tools: ["read", "subagent"] };
    void tools.subagent({ tasks: Array.from({ length: 20 }, (_, i) => ({ key: "agent-" + i, agent: "suite-reviewer", task: "Review" })) });
    await tools.read({ path: "barrier" });
    throw new Error("Script stopped");`);
  let finished = false;
  const running = compiled.run(null, {
    dispatch: (_request, signal) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      void full.promise.then(resolve);
    }),
    dispatchAgent: agents.dispatch,
    signal: controller.signal,
  }).then((result) => { finished = true; return result; });
  t.after(() => { cleaned.resolve(); controller.abort(); });
  try {
    await Promise.race([full.promise, running.then((result) => assert.fail(`No full wave: ${result.error}`))]);
    await new Promise(setImmediate);
    assert.equal(cancelled, 16);
    assert.equal(finished, false);
    assert.equal(records.length, 16);
  } finally { cleaned.resolve(); }
  const result = await running;
  assert.equal(result.status, "failed");
  assert.equal(result.error.message, "Script stopped");
  assert.equal(launched, 16);
  assert.equal(records.filter(({ kind }) => kind === "settled").length, 16);
});
