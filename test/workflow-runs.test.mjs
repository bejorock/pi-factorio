import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick, setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { registerWorkflows } from "../src/features/workflow/index.ts";
import { appendWorkspaceRecord, workflowRunDirectory } from "../src/features/workflow/workspace-journal.ts";
import { listWorkflowRuns, openJournal } from "../src/features/workflow/journal.ts";

async function setup(t, runAgent) {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-runs-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const dir = join(cwd, ".pi", "extensions", "pi-factorio", "workflows");
  await mkdir(dir, { recursive: true });
  const manager = SessionManager.inMemory(cwd);
  const commands = new Map(), tools = new Map(), events = new Map();
  const pi = {
    registerCommand: (name, command) => commands.set(name, command),
    registerTool: (tool) => tools.set(tool.name, tool),
    appendEntry: (...args) => manager.appendCustomEntry(...args),
    getAllTools: () => ctx.tools,
    on(name, callback) { events.set(name, [...(events.get(name) ?? []), callback]); },
  };
  registerWorkflows(pi, runAgent);
  const holder = { renders: 0, opened: 0, terminal: { rows: 40 } };
  const ctx = {
    cwd, sessionManager: manager, mode: "tui", hasUI: true, tools: [],
    isIdle: () => false, isProjectTrusted: () => true,
    ui: {
      select: async () => assert.fail("running a workflow must not prompt"),
      setWidget() {},
      notify: (...args) => { holder.notification = args; },
      custom: (factory, options) => new Promise((resolve) => {
        holder.opened++;
        assert.equal(options.overlay, true);
        assert.equal(options.overlayOptions.anchor, "center");
        const keys = { matches: (input, key) => ({ up: "\x1b[A", down: "\x1b[B", confirm: "\r", cancel: "\x1b" })[key.split(".").at(-1)] === input };
        const previous = holder.component;
        const next = factory({ terminal: holder.terminal, requestRender: () => { holder.renders++; } }, { fg: (_c, s) => s, bg: (_c, s) => s, bold: (s) => s }, keys, () => {
          next.dispose?.();
          if (holder.component === next) holder.component = previous;
          resolve();
        });
        holder.component = next;
      }),
    },
  };
  const show = (overrides = {}) => commands.get("workflow-runs").handler("", { ...ctx, ...overrides });
  const text = () => holder.component.render(90).map((line) => stripVTControlCharacters(line).trimEnd()).join("\n");
  const key = (data) => holder.component.handleInput(data);
  const record = (name) => openJournal(pi, ctx, name, "", undefined, false);
  const run = (update) => tools.get("workflow_run").execute("workflow", { name: "live" }, undefined, update, ctx);
  const shutdown = () => { for (const handler of events.get("session_shutdown")) handler({}, ctx); };
  const save = (body, tools = ["read", "subagent"]) => writeFile(join(dir, "live.js"), `export const meta = { name: "Live", description: "test", phases: ["Gather", "Review"], tools: ${JSON.stringify(tools)} };\n${body}`);
  return { ctx, manager, show, key, text, record, holder, run, shutdown, save, commands };
}

test("workflow-runs lists workspace history across branches and excludes standalone runs", async (t) => {
  const h = await setup(t);
  assert.ok(!h.commands.has("workflow-history"));
  h.manager.appendCustomEntry("subagent-run", { name: "STANDALONE" });
  const first = h.record("older");
  await assert.rejects(first.dispatch(() => { throw new Error("private input"); })({ sequence: 1, name: "read", phase: "確認" }, new AbortController().signal));
  first.finish("failed", "Activity failed.");
  const leaf = h.manager.getLeafId();
  h.record("other-branch").finish("completed", "");
  h.manager.branch(leaf);
  h.record("latest").finish("cancelled", "");
  const open = h.show();
  assert.match(h.text(), /cancelled — latest/);
  assert.doesNotMatch(h.text(), /STANDALONE/);
  assert.match(h.text(), /completed — other-branch/);
  assert.match(h.text(), /failed — older/);
  // Records can have identical timestamps; select the row by name in either order.
  for (let moves = 0; moves < 3 && !h.text().includes("› failed — older"); moves++) h.key("\x1b[B");
  assert.match(h.text(), /› failed — older/);
  h.key("\r");
  assert.match(h.text(), /older — failed[\s\S]*Run ID: [a-f0-9-]{36}[\s\S]*#1 read — failed · 確認/);
  assert.doesNotMatch(h.text(), /private input/);
  for (const width of [12, 24, 60]) assert.ok(h.holder.component.render(width).every((line) => visibleWidth(line) <= width));
  h.key("\x1b[D");
  assert.match(h.text(), /› failed — older/);
  await h.show(); // Does not create another overlay.
  assert.equal(h.holder.opened, 1);
  h.key("\x1b");
  await open;
});

test("active detail follows phase, pending activity and final status without polling or cancellation", { timeout: 5_000 }, async (t) => {
  const h = await setup(t);
  let dispatches = 0;
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  h.ctx.executeTool = async () => {
    const i = dispatches++;
    started[i].resolve();
    return await [first.promise, second.promise][i];
  };
  await h.save(`phase("Gather"); await tools.read({ path: "private path" });\nphase("Review"); await tools.grep({ pattern: "PRIVATE_PATTERN" });`, ["read", "grep"]);
  const run = h.run();
  const launchFailed = run.then((result) => assert.fail(`Tool never reached fixture: ${result.content[0].text}`));
  await Promise.race([started[0].promise, launchFailed]);
  const open = h.show();
  t.after(async () => {
    const aborted = { result: { content: [] }, isError: false };
    first.resolve(aborted); second.resolve(aborted);
    h.shutdown();
    await Promise.all([open, run]);
  });
  assert.match(h.text(), /live — running[\s\S]*Current phase: Gather[\s\S]*#1 read — running/);
  const renders = h.holder.renders;
  first.resolve({ result: { content: [{ type: "text", text: "PRIVATE_PAYLOAD" }] }, isError: false });
  await Promise.race([started[1].promise, launchFailed]);
  await Promise.resolve();
  assert.ok(h.holder.renders > renders);
  assert.match(h.text(), /Current phase: Review[\s\S]*#2 grep — running · Review[\s\S]*#1 read — completed/);
  second.resolve({ result: { content: [] }, isError: false });
  assert.equal((await run).details.status, "completed");
  assert.match(h.text(), /live — completed[\s\S]*#2 grep — completed/);
  assert.doesNotMatch(h.text(), /PRIVATE|private path|interrupted/);
  h.key("\x1b[D");
  assert.match(h.text(), /› completed — live/);
  h.key("\x1b");
  await open;
});

test("workflow cards show active Pi tools and agent stages, then replace progress with the final result", { timeout: 5_000 }, async (t) => {
  const read = Promise.withResolvers(), ready = Promise.withResolvers(), exit = Promise.withResolvers();
  const h = await setup(t, ({ onProgress }) => { ready.resolve(onProgress); return exit.promise; });
  t.after(() => {
    read.resolve({ result: { content: [] }, isError: false });
    exit.resolve({ status: "completed", text: "PRIVATE REPORT" });
    h.shutdown();
  });
  h.ctx.executeTool = () => read.promise;
  const profiles = join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents");
  await mkdir(profiles, { recursive: true });
  await writeFile(join(profiles, "reviewer.md"), "---\nname: reviewer\ndescription: Test agent\ntools: []\nextensions: []\n---\nInstructions\n");
  await h.save('phase("Gather"); await tools.read({path:"PRIVATE PATH"}); phase("Review"); return await tools.subagent({ tasks: [{key:"review", agent:"reviewer", task:"PRIVATE TASK"}] });', ["read", "subagent"]);
  const updates = [];
  const run = h.run((update) => updates.push(update));
  const waitRow = async (label, progress, phase) => {
    for (let i = 0; i < 100; i++) {
      const card = updates.find(({ details: { card } }) => card.phase === phase && card.rows.some((row) => row.label === label && row.progress === progress))?.details.card;
      if (card) return card;
      await sleep(20);
    }
    assert.fail(`Missing ${label} / ${progress}: ${JSON.stringify(updates)}`);
  };
  assert.equal((await waitRow("read", "Running tool", "Gather")).runningChildren, undefined);
  read.resolve({ result: { content: [] }, isError: false });
  const report = await ready.promise;
  await waitRow("review", "Starting", "Review");
  report({ kind: "provider" });
  assert.deepEqual((await waitRow("review", "Waiting for provider", "Review")).runningChildren, { count: 1, progress: "Waiting for provider" });
  report({ kind: "generating" });
  await waitRow("review", "Generating response", "Review");
  exit.resolve({ status: "completed", text: "PRIVATE REPORT" });
  const result = await run;
  assert.equal(result.details.status, "completed");
  assert.match(result.content[0].text, /PRIVATE REPORT/);
  assert.ok(result.details.card.rows.every((row) => !row.progress));
  assert.equal(result.details.card.runningChildren, undefined);
  assert.doesNotMatch(JSON.stringify(updates), /PRIVATE PATH|PRIVATE TASK|PRIVATE REPORT/);
});

test("lists workflow agents in submission order and inspects one across out-of-order updates", { timeout: 5_000 }, async (t) => {
  const first = Promise.withResolvers(), second = Promise.withResolvers(), started = Promise.withResolvers();
  let launched = 0;
  const h = await setup(t, ({ task }) => {
    if (++launched === 16) started.resolve();
    return task.endsWith("0") ? first.promise : second.promise;
  });
  await mkdir(join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents"), { recursive: true });
  await writeFile(join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents", "test.md"), "---\nname: reviewer\ndescription: Test agent\n---\nPRIVATE INSTRUCTIONS\n");
  await h.save(`await tools.subagent({ tasks: Array.from({length:17}, (_, i) => ({ key: "item-" + i, agent: "reviewer", task: "PRIVATE TASK " + i })) });`, ["subagent"]);
  const run = h.run();
  await started.promise;
  const open = h.show();
  t.after(async () => { first.resolve({ status: "completed", text: "done" }); second.resolve({ status: "completed", text: "done" }); h.shutdown(); await Promise.all([run, open]); });
  assert.match(h.text(), /17 agents.*1 queued.*16 running/);
  h.key("\r");
  assert.match(h.text(), /item-0 — running[\s\S]*item-1 — running/);
  h.key("\x1b[B"); h.key("\r");
  assert.match(h.text(), /Agent: item-1[\s\S]*Status: running[\s\S]*Elapsed: /);
  const before = h.holder.renders;
  second.resolve({ status: "failed", text: "PRIVATE ERROR\x1b[31m" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.holder.renders > before);
  assert.match(h.text(), /Agent: item-1[\s\S]*Status: failed[\s\S]*Agent attempt failed\./);
  assert.doesNotMatch(h.text(), /PRIVATE/);
  h.key("\x1b[D");
  assert.match(h.text(), /item-0 — running[\s\S]*› item-1 — failed/);
  h.key("\x1b[6~"); h.key("\r");
  assert.match(h.text(), /Agent: item-16/);
  first.resolve({ status: "completed", text: "PRIVATE OUTPUT" });
  assert.equal((await run).details.status, "completed");
  assert.match(h.text(), /Agent: item-16[\s\S]*Status: failed/);
  h.key("\x1b"); await open;
  const reopened = h.show();
  h.key("\r"); h.key("\r");
  assert.match(h.text(), /item-0 — completed[\s\S]*item-1 — failed/);
  assert.doesNotMatch(h.text(), /PRIVATE/);
  h.key("\x1b"); await reopened;
});

test("workflow transcript browser groups recordings and filters the selected agent's sessions", async (t) => {
  const h = await setup(t, async ({ task, recording }) => {
    const header = { type: "session" };
    const row = { type: "message", id: "1", parentId: null, message: { role: "assistant", content: [{ type: "text", text: task }] } };
    await writeFile(recording.attempt(), `${JSON.stringify(header)}\n${JSON.stringify(row)}\n`);
    return { status: "completed", text: "done" };
  });
  const dir = join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "reviewer.md"), "---\nname: reviewer\ndescription: Test agent\n---\nReview the fixture.\n");
  await h.save(`await tools.subagent({ tasks: [{key:"alpha",agent:"reviewer",task:"ALPHA RESPONSE"},{key:"beta",agent:"reviewer",task:"BETA RESPONSE"}] });`, ["subagent"]);
  assert.equal((await h.run()).details.status, "completed");
  const open = h.show();
  t.after(h.shutdown);
  h.key("\r"); h.key("t");
  assert.match(h.text(), /alpha · Session 1/);
  assert.match(h.text(), /beta · Session 1/);
  assert.doesNotMatch(h.text(), /RESPONSE/);
  h.key("\x1b"); h.key("\r"); h.key("\r"); h.key("t");
  assert.match(h.text(), /Transcript · alpha[\s\S]*ALPHA RESPONSE/);
  assert.doesNotMatch(h.text(), /BETA RESPONSE/);
  h.key("\x1b");
  assert.match(h.text(), /Agent: alpha/);
  h.key("\x1b");
  await open;
});

test("groups agents by phase, skips headings, and filters live and historical rows", { timeout: 5_000 }, async (t) => {
  const hold = Promise.withResolvers(), launched = Promise.withResolvers();
  let count = 0;
  const h = await setup(t, ({ task }) => {
    if (++count === 4) launched.resolve();
    if (task === "Hold") return hold.promise;
    return Promise.resolve({ status: task === "Fail" ? "failed" : "completed", text: "Result" });
  });
  await mkdir(join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents"), { recursive: true });
  await writeFile(join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents", "test.md"), "---\nname: reviewer\ndescription: Test agent\n---\nReview the fixture.\n");
  await h.save(`
    const submit = (key, task) => tools.subagent({ tasks: [{ key, task, agent: "reviewer" }] });
    const unphased = submit("unphased", "Done");
    phase("Gather"); const first = submit("first", "Done");
    phase("Review"); const running = submit("pending", "Hold");
    phase("Gather"); const last = submit("last", "Fail");
    await Promise.all([unphased, first, running, last]);`, ["subagent"]);
  const run = h.run();
  await Promise.race([launched.promise, run.then((result) => assert.fail(`Agents never started: ${result.content[0].text}`))]);
  await tick();
  const panel = h.show();
  t.after(async () => {
    hold.resolve({ status: "completed", text: "Result" });
    h.shutdown();
    await Promise.all([run, panel]);
  });
  h.key("\r");
  assert.match(h.text(), /agents · all[\s\S]*No phase \(1\)[\s\S]*unphased — completed[^\n]*\n│ +│\n│ ┈ Gather \(2\)[\s\S]*first — completed[\s\S]*last — failed[^\n]*\n│ +│\n│ ┈ Review \(1\)[\s\S]*pending — running/);
  h.holder.terminal.rows = 17; // Fits all seven list rows, but not both group gaps.
  assert.match(h.text(), /unphased — completed[^\n]*\n│ ┈ Gather \(2\)[\s\S]*last — failed[^\n]*\n│ ┈ Review \(1\)[\s\S]*pending — running/);
  h.holder.terminal.rows = 13;
  assert.match(h.text(), /1–4\/7/);
  assert.doesNotMatch(h.text(), /^│ +│$/m);
  h.holder.terminal.rows = 40;
  h.key("\x1b[B"); h.key("\r");
  assert.match(h.text(), /Agent: first[\s\S]*Phase: Gather/);
  h.key("\x1b[D"); h.key("f");
  assert.match(h.text(), /agents · running[\s\S]*Review \(1\)[\s\S]*› pending — running/);
  assert.doesNotMatch(h.text(), /Gather|unphased|last —/);
  h.key("\r");
  hold.resolve({ status: "completed", text: "Result" });
  assert.equal((await run).details.status, "completed");
  assert.match(h.text(), /Agent: pending[\s\S]*Phase: Review[\s\S]*Status: completed/);
  h.key("\x1b[D");
  assert.match(h.text(), /No agents match this filter/);
  h.key("\r"); // An empty filter does not open a hidden agent.
  assert.match(h.text(), /No agents match this filter/);
  h.key("f");
  assert.match(h.text(), /agents · completed/);
  assert.doesNotMatch(h.text(), /last — failed/);
  h.key("f");
  assert.match(h.text(), /agents · failed[\s\S]*Gather \(1\)[\s\S]*› last — failed/);
  h.key("\x1b"); await panel;
  const reopened = h.show();
  h.key("\r"); h.key("\r");
  assert.match(h.text(), /Gather \(2\)[\s\S]*last — failed[\s\S]*Review \(1\)[\s\S]*pending — completed/);
  h.key("\x1b"); await reopened;
});

test("opt-in terminal preview shows bounded task, tool names and output without adding records", { timeout: 5_000 }, async (t) => {
  const started = Promise.withResolvers(), stop = Promise.withResolvers();
  const h = await setup(t, async (options) => { started.resolve(options); return stop.promise; });
  await mkdir(join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents"), { recursive: true });
  await writeFile(join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents", "test.md"), "---\nname: reviewer\ndescription: Test agent\ntools: [read]\n---\nPRIVATE INSTRUCTIONS\n");
  await h.save(`await tools.subagent({ tasks: [{ key: "inspect", agent: "reviewer", task: "VIEW TASK\\x1b[31m\\u202e" }] });`, ["subagent"]);
  const run = h.run();
  const { parentTools, localTools, onToolStart } = await Promise.race([started.promise, run.then((result) => assert.fail(result.content[0].text))]);
  assert.deepEqual(parentTools, []);
  assert.deepEqual(localTools, ["read"]);
  const panel = h.show();
  t.after(async () => { stop.resolve({ status: "completed", text: "done" }); h.shutdown(); await Promise.all([run, panel]); });
  h.key("\r"); h.key("\r");
  assert.doesNotMatch(h.text(), /VIEW TASK|Recent tool calls/);
  h.key("v");
  assert.match(h.text(), /Task prompt\s+│\s*\n│\s+VIEW TASK/);
  for (let i = 0; i < 9; i++) onToolStart("read");
  await tick();
  assert.equal(h.text().split("\n").filter((line) => /^│\s+read\s+│$/.test(line)).length, 8);
  stop.resolve({ status: "completed", text: "VIEW OUTPUT\n" + "x".repeat(2_000) });
  assert.equal((await run).details.status, "completed");
  h.key("\x1b[6~");
  assert.match(h.text(), /Result preview\s+│\s*\n│\s+VIEW OUTPUT/);
  h.key("\x1b[6~");
  assert.match(h.text(), /preview truncated/);
  assert.doesNotMatch(h.text(), /PRIVATE ARG|PRIVATE INSTRUCTIONS|\u202e/);
  h.key("v");
  assert.doesNotMatch(h.text(), /VIEW OUTPUT|VIEW TASK/);
  assert.doesNotMatch(JSON.stringify(h.manager.getEntries()), /VIEW OUTPUT|VIEW TASK|PRIVATE ARG/);
  h.key("\x1b"); await panel;
});

test("stall warnings follow live model progress, not tools, recovery, or the journal", { timeout: 5_000 }, async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  let attempts = 0;
  const h = await setup(t, (options) => { attempts++; started.resolve(options); return result.promise; });
  await mkdir(join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents"), { recursive: true });
  await writeFile(join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents", "test.md"), "---\nname: reviewer\ndescription: Test agent\n---\nReview the fixture.\n");
  await h.save(`await tools.subagent({ tasks: [{ key: "review", agent: "reviewer", task: "Review" }] });`, ["subagent"]);
  const run = h.run();
  const child = await started.promise;
  const panel = h.show();
  t.after(async () => { result.resolve({ status: "completed", text: "done" }); h.shutdown(); await Promise.all([run, panel]); });
  const noWarning = () => assert.doesNotMatch(h.text(), /Possible stall/i);

  now = 301_000;
  noWarning(); // Startup or an uninstrumented runner is not a model wait.
  child.onActivity("model");
  await tick();
  now += 299_999;
  noWarning();
  child.onActivity("model"); // Streaming delta resets the deadline.
  now += 299_999;
  noWarning();
  now++;
  assert.match(h.text(), /Possible stall: 1 agent has shown no model activity/);
  h.key("\r");
  assert.match(h.text(), /review — possible stall/);
  h.key("\r");
  assert.match(h.text(), /Status: running[\s\S]*Possible stall/);
  assert.equal(child.signal.aborted, false);
  assert.equal(attempts, 1);

  child.onActivity("tool");
  await tick();
  now += 600_000;
  noWarning();
  assert.match(h.text(), /Waiting on a tool or approval/);
  child.onActivity("recovery");
  await tick();
  now += 600_000;
  noWarning();
  assert.match(h.text(), /Waiting for Pi retry or context compaction/);
  child.onActivity("model");
  await tick();
  noWarning();
  now += 300_000;
  assert.match(h.text(), /Possible stall/);
  child.onActivity("idle");
  await tick();
  noWarning();
  result.resolve({ status: "completed", text: "done" });
  assert.equal((await run).details.status, "completed");
  child.onActivity("model"); // Late callbacks cannot revive a settled attempt.
  await tick();
  now += 600_000;
  noWarning();
  assert.match(h.text(), /Status: completed/);
  assert.equal(attempts, 1);
  assert.doesNotMatch(JSON.stringify(h.manager.getEntries()), /Possible stall|Waiting on a tool|Waiting for Pi retry/);
  h.key("\x1b");
  await panel;
});

test("historical checkpoints show elapsed and unknown outcomes without exposing recorded values", async (t) => {
  const h = await setup(t);
  const run = h.record("interrupted");
  const directory = workflowRunDirectory(h.ctx.cwd, run.id, false);
  const append = (at, record) => appendWorkspaceRecord(directory, { session: h.manager.getSessionId(), id: run.id, at, kind: "agent", record });
  const start = (key) => ({ kind: "start", attempt: 1, key, phase: "Gather\x1b[31m\u202e", fingerprint: "a".repeat(64) });
  const settle = (key, payload) => ({ kind: "settled", attempt: 1, key, payload });
  append(1_000, start("missing"));
  append(1_000, start("done"));
  append(1_000, start("malformed"));
  append(3_000, settle("done", '{"status":"completed","value":"PRIVATE OUTPUT"}'));
  append(4_000, settle("malformed", 'PRIVATE INVALID PAYLOAD'));
  assert.equal(listWorkflowRuns(h.ctx)[0].status, "interrupted");
  const open = h.show();
  h.key("\r"); h.key("\r");
  assert.match(h.text(), /Gather\s*\(3\)[\s\S]*missing — unknown · —[\s\S]*done — completed · 2s[\s\S]*malformed — unknown/);
  assert.doesNotMatch(h.text(), /\u202e/);
  h.key("\r");
  assert.match(h.text(), /Status: unknown[\s\S]*not confirmed/);
  assert.doesNotMatch(h.text(), /PRIVATE|aaaaaa/);
  h.key("\x1b[D"); h.key("\x1b[B"); h.key("\r"); h.key("v");
  // This synthetic journal is not recoverable; stray records do not grant access to values.
  assert.match(h.text(), /Result preview\s+│\s*\n│\s+Not available\./);
  assert.doesNotMatch(h.text(), /PRIVATE OUTPUT/);
  h.key("\x1b"); await open;
});

test("pause holds a later Pi tool until resumed", { timeout: 5_000 }, async (t) => {
  const h = await setup(t);
  const first = Promise.withResolvers(), firstStarted = Promise.withResolvers(), secondStarted = Promise.withResolvers();
  let launches = 0;
  h.ctx.executeTool = async (_tool, _args, { signal }) => {
    if (++launches === 1) { firstStarted.resolve(signal); await first.promise; }
    else secondStarted.resolve();
    return { result: { content: [] }, isError: false };
  };
  await h.save('await tools.read({}); await tools.read({});', ["read"]);
  const run = h.run();
  const firstSignal = await firstStarted.promise;
  const open = h.show();
  t.after(async () => { first.resolve(); h.shutdown(); await Promise.all([run, open]); });
  assert.match(h.text(), /p Pause run/);
  h.key("p");
  await tick();
  assert.match(h.text(), /live — paused[\s\S]*p Resume run/);
  first.resolve();
  await tick();
  assert.equal(firstSignal.aborted, false);
  assert.equal(launches, 1);
  h.key("p");
  await secondStarted.promise;
  assert.equal((await run).details.status, "completed");
  assert.doesNotMatch(h.text(), /Stop run/);
  h.key("\x1b");
  await open;
});

test("whole-run stop aborts a running Pi tool and does not admit work held by pause", { timeout: 5_000 }, async (t) => {
  const h = await setup(t);
  const started = Promise.withResolvers(), aborted = Promise.withResolvers(), release = Promise.withResolvers();
  let launches = 0;
  h.ctx.executeTool = async (_tool, _args, { signal }) => {
    launches++;
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    started.resolve();
    await release.promise;
    return { result: { content: [] }, isError: false };
  };
  await h.save('await tools.read({}); await tools.read({});', ["read"]);
  const run = h.run();
  await started.promise;
  const open = h.show();
  t.after(async () => { release.resolve(); h.shutdown(); await Promise.all([run, open]); });
  h.key("p"); h.key("x");
  await aborted.promise;
  await tick();
  assert.match(h.text(), /live — stopping/);
  release.resolve();
  assert.equal((await run).details.status, "cancelled");
  assert.equal(launches, 1);
  h.key("\x1b"); await open;
});

test("agent controls act immediately, show attempts, and never affect a sibling or historical row", { timeout: 5_000 }, async (t) => {
  const launches = [];
  const started = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const exits = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const h = await setup(t, ({ task, signal }) => {
    const index = launches.length;
    launches.push({ task, signal });
    started[index].resolve();
    return exits[index].promise;
  });
  await mkdir(join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents"), { recursive: true });
  await writeFile(join(h.ctx.cwd, ".pi", "extensions", "pi-factorio", "agents", "test.md"), "---\nname: reviewer\ndescription: Test agent\n---\nInstructions\n");
  await h.save('return await tools.subagent({ tasks: [{key:"first", agent:"reviewer", task:"ONE"}, {key:"second", agent:"reviewer", task:"TWO"}] });', ["subagent"]);
  const run = h.run();
  await started[1].promise;
  const open = h.show();
  t.after(async () => { for (const exit of exits) exit.resolve({ status: "completed", text: "Done" }); h.shutdown(); await Promise.all([run, open]); });
  h.key("\r"); h.key("\r");
  h.key("r");
  assert.equal(launches[0].signal.aborted, true);
  assert.equal(launches[1].signal.aborted, false);
  await tick();
  assert.match(h.text(), /Status: restarting/);
  assert.equal(launches.length, 2);
  exits[0].resolve({ status: "completed", text: "Stale" });
  await started[2].promise;
  await tick();
  assert.match(h.text(), /Agent: first[\s\S]*Status: running[\s\S]*Attempt: 2/);
  h.key("x");
  assert.equal(launches[2].signal.aborted, true);
  assert.equal(launches[1].signal.aborted, false);
  exits[2].resolve({ status: "completed", text: "Too late" });
  exits[1].resolve({ status: "completed", text: "Sibling" });
  assert.equal((await run).details.status, "completed");
  assert.match(h.text(), /Status: cancelled[\s\S]*Attempt: 2/);
  h.key("r");
  assert.equal(launches.length, 3);
  h.key("\x1b"); await open;
});

test("shows an empty state, skips non-TUI sessions and closes on shutdown", async (t) => {
  const h = await setup(t);
  await h.show({ mode: "rpc" });
  assert.equal(h.holder.opened, 0);
  assert.match(h.holder.notification[0], /terminal UI/);
  const open = h.show();
  assert.match(h.text(), /No workflow runs/);
  h.shutdown();
  await open;
  await h.show();
  assert.equal(h.holder.opened, 1);
});
