import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { registerHerdr } from "../src/features/herdr/index.ts";
import { createHerdrReporter, findHerdrTarget } from "../src/features/herdr/metadata.ts";

const paneId = "w1:p9";
const env = (endpoint) => ({ HERDR_ENV: "1", HERDR_SOCKET_PATH: endpoint, HERDR_PANE_ID: paneId });

async function socketFixture(t, respond = (ack) => ack()) {
  const dir = await mkdtemp(join(tmpdir(), "factorio-herdr-"));
  const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\factorio-herdr-${process.pid}-${dir.split(/[\\/]/).at(-1)}` : join(dir, "hook.sock");
  const messages = [], sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let line = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      line += chunk;
      if (!line.endsWith("\n")) return;
      const request = JSON.parse(line);
      messages.push(request);
      respond(() => socket.end(`${JSON.stringify({ id: request.id, result: {} })}\n`), messages.length);
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(endpoint, resolve); });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  async function find(predicate, after = 0) {
    const until = performance.now() + 3_000;
    do {
      const found = messages.slice(after).find(({ params }) => predicate(params));
      if (found) return found.params;
      await sleep(10);
    } while (performance.now() < until);
    assert.fail(`Expected Herdr metadata after request ${after}. Got ${JSON.stringify(messages)}`);
  }
  return { endpoint, messages, find };
}

function hooks() {
  const bus = new EventEmitter();
  const handlers = new Map();
  const blocks = [];
  const pi = {
    events: { emit: (...args) => bus.emit(...args), on(name, fn) { bus.on(name, fn); return () => bus.off(name, fn); } },
    on(name, handler) { handlers.set(name, handler); },
  };
  pi.events.on("herdr:blocked", (event) => blocks.push(event));
  const fire = (name, fields = {}, ctx = {}) => handlers.get(name)?.({ type: name, ...fields }, { mode: "tui", hasUI: true, isIdle: () => true, ...ctx });
  return { pi, blocks, fire, handlers, bus };
}

test("only a parent inside Herdr with an explicit local endpoint and pane can register", () => {
  const target = env("/tmp/herdr.sock");
  assert.deepEqual(findHerdrTarget(target, "linux"), { endpoint: target.HERDR_SOCKET_PATH, paneId });
  const endpoint = "\\\\.\\pipe\\herdr";
  assert.deepEqual(findHerdrTarget(env("herdr"), "win32"), { endpoint, paneId });
  assert.deepEqual(findHerdrTarget(env(endpoint), "win32"), { endpoint, paneId });
  assert.equal(findHerdrTarget({ ...target, HERDR_ENV: "0" }, "linux"), undefined);
  assert.equal(findHerdrTarget({ ...target, FACTORIO_CHILD_SESSION: "1" }, "linux"), undefined);
  assert.equal(findHerdrTarget({ ...target, HERDR_PANE_ID: " " }, "linux"), undefined);
  assert.equal(findHerdrTarget(env("herdr.sock"), "linux"), undefined);
  const h = hooks();
  assert.equal(registerHerdr(h.pi, {}), undefined);
  assert.equal(h.handlers.size, 0);
});

test("RPC and print never use a Herdr socket even with pane variables inherited", async (t) => {
  const socket = await socketFixture(t);
  for (const mode of ["rpc", "print", "json"]) {
    const h = hooks();
    const bridge = registerHerdr(h.pi, env(socket.endpoint));
    h.fire("session_start", {}, { mode, hasUI: mode === "rpc" });
    assert.equal(h.bus.listenerCount("factorio:ask:opened"), 0);
    h.fire("agent_start");
    h.fire("ui_prompt_start", { kind: "confirm" });
    h.pi.events.emit("factorio:ask:opened", { version: 1, requestId: "fake" });
    bridge.todos({ pending: 1, in_progress: 0, completed: 0, deleted: 0 });
    await h.fire("session_shutdown");
    assert.deepEqual(h.blocks, []);
  }
  assert.equal(socket.messages.length, 0);
});

test("Herdr uses guarded pane display metadata for Pi, Factorio agents and committed Todo counts", { timeout: 10_000 }, async (t) => {
  const socket = await socketFixture(t);
  const h = hooks();
  const bridge = registerHerdr(h.pi, env(socket.endpoint));
  t.after(() => h.fire("session_shutdown"));
  const activity = (text) => socket.find((params) => params.tokens.factorio_activity === text, socket.messages.length);
  h.fire("session_start");
  h.fire("agent_start");
  let next = activity("Waiting for provider");
  h.fire("turn_start");
  assert.deepEqual((await next).state_labels, { working: "Working · Waiting for provider" });
  next = activity("Generating response");
  h.fire("message_update", { assistantMessageEvent: { type: "text_delta", delta: "PRIVATE STREAM" } });
  await next;
  next = activity("Editing files");
  h.fire("tool_execution_start", { toolCallId: "private-edit", toolName: "edit", args: { path: "PRIVATE PATH" } });
  await next;
  h.fire("tool_execution_end", { toolCallId: "private-edit" });
  next = activity("Running Bash");
  h.fire("tool_execution_start", { toolCallId: "bash", toolName: "bash", args: { command: "PRIVATE COMMAND" } });
  await next;
  h.fire("tool_execution_end", { toolCallId: "bash" });
  next = activity("Running tool");
  h.fire("tool_execution_start", { toolCallId: "custom", toolName: "PRIVATE_EXTENSION_TOOL" });
  await next;
  h.fire("tool_execution_end", { toolCallId: "custom" });
  next = activity("Compacting context");
  h.fire("session_before_compact");
  await next;
  h.fire("session_compact_failed");

  next = activity("Workflow · 3 agents running");
  h.fire("tool_execution_start", { toolCallId: "workflow", toolName: "workflow_run" });
  h.fire("tool_execution_start", { toolCallId: "child", parentToolCallId: "workflow", toolName: "subagent" });
  h.fire("tool_execution_update", { toolCallId: "child", partialResult: { details: { tasks: [{ status: "running", progress: "Starting" }] } } });
  h.fire("tool_execution_update", { toolCallId: "workflow", partialResult: { details: { card: {
    title: "PRIVATE WORKFLOW", phase: "PRIVATE PHASE", runningChildren: { count: 3 },
  } } } });
  await next;
  next = activity("Workflow · Running tool");
  h.fire("tool_execution_update", { toolCallId: "workflow", partialResult: { details: { card: { runningChildren: { count: 1, progress: "Running tool: PRIVATE_CHILD_TOOL" } } } } });
  await next;
  h.fire("tool_execution_end", { toolCallId: "child" });
  h.fire("tool_execution_end", { toolCallId: "workflow" });
  next = activity("Subagent · Waiting for supervisor");
  h.fire("tool_execution_start", { toolCallId: "subagent", toolName: "subagent_run" });
  h.fire("tool_execution_update", { toolCallId: "subagent", partialResult: { details: { tasks: [
    { status: "waiting_for_supervisor", agent: "PRIVATE AGENT" },
  ] } } });
  await next;
  assert.deepEqual(h.blocks, []); // A parent-agent decision is not a human question.
  h.fire("tool_execution_end", { toolCallId: "subagent" });
  h.fire("agent_settled");

  next = activity("Subagent · Waiting for provider");
  bridge.directSubagent([{ label: "PRIVATE AGENT", status: "running", model: "PRIVATE MODEL", progress: "Waiting for provider" }]);
  assert.equal((await next).state_labels.idle, "Idle · Subagent · Waiting for provider");
  const withTodo = socket.find((params) => params.tokens.factorio_activity === null && params.tokens.factorio_todo === "Todos 2/6 · 1 active", socket.messages.length);
  bridge.directSubagent(undefined);
  bridge.todos({ pending: 3, in_progress: 1, completed: 2, deleted: 9, secret: "PRIVATE TODO" });
  assert.equal((await withTodo).clear_state_labels, true);
  await h.fire("session_shutdown");
  assert.deepEqual(socket.messages.at(-1).params.tokens, { factorio_activity: null, factorio_todo: null });
  assert.doesNotMatch(JSON.stringify(socket.messages), /PRIVATE|private-edit/);
  for (const [i, { id, method, params }] of socket.messages.entries()) {
    assert.equal(method, "pane.report_metadata");
    assert.equal(id, `pi-factorio:activity:${params.seq}`);
    assert.equal(params.source, "pi-factorio:activity");
    assert.equal(params.pane_id, paneId);
    assert.equal(params.agent, "pi");
    assert.equal(params.applies_to_source, "herdr:pi");
    assert.equal(params.ttl_ms, 60_000);
    assert.equal(Boolean(params.state_labels), !params.clear_state_labels);
    assert.ok(!Object.hasOwn(params, "state") && !Object.hasOwn(params, "agent_session_id"));
    if (i) assert.ok(params.seq > socket.messages[i - 1].params.seq);
  }
});

test("only active human inputs claim a balanced Herdr blocker; browsing, stale closures and shutdown are safe", { timeout: 5_000 }, async (t) => {
  const socket = await socketFixture(t);
  const h = hooks();
  registerHerdr(h.pi, env(socket.endpoint));
  t.after(() => h.fire("session_shutdown"));
  assert.equal(h.bus.listenerCount("factorio:ask:opened"), 0);
  h.fire("session_start");
  h.fire("session_start");
  assert.equal(h.bus.listenerCount("factorio:ask:opened"), 1);
  h.fire("ui_prompt_start", { kind: "editor", title: "idle" });
  h.fire("ui_prompt_end");
  h.fire("agent_start");
  h.fire("ui_prompt_start", { kind: "custom", title: "read only" });
  h.fire("ui_prompt_end");
  assert.deepEqual(h.blocks, []);
  const blocked = { active: true, label: "Waiting for your answer" };
  const release = { active: false };
  const ask = (stage, requestId) => h.pi.events.emit(`factorio:ask:${stage}`, { version: 1, requestId });
  ask("opened", "first");
  ask("opened", "first");
  h.fire("ui_prompt_start", { kind: "select", title: "PRIVATE TITLE" });
  ask("closed", "stale");
  assert.deepEqual(h.blocks, [blocked]);
  const report = await socket.find(({ tokens }) => tokens.factorio_activity === blocked.label);
  assert.equal(report.state_labels.blocked, "Blocked · Waiting for your answer");
  ask("closed", "first");
  assert.deepEqual(h.blocks, [blocked]);
  h.fire("ui_prompt_end");
  assert.deepEqual(h.blocks, [blocked, release]);
  h.fire("ui_prompt_start", { kind: "confirm" });
  h.fire("agent_settled", {}, { isIdle: () => false });
  assert.deepEqual(h.blocks, [blocked, release, blocked]);
  h.fire("agent_settled");
  assert.deepEqual(h.blocks, [blocked, release, blocked, release]);
  ask("opened", "last");
  await h.fire("session_shutdown");
  assert.equal(h.bus.listenerCount("factorio:ask:closed"), 0);
  ask("closed", "last");
  assert.deepEqual(h.blocks, [blocked, release, blocked, release, blocked, release]);
  assert.doesNotMatch(JSON.stringify(socket.messages), /PRIVATE TITLE|first|stale|last/);
});

test("a slow Herdr server receives only the latest queued presentation, and shutdown clears it", { timeout: 5_000 }, async (t) => {
  let release;
  const socket = await socketFixture(t, (ack, i) => { if (i === 1) release = ack; else ack(); });
  const reporter = createHerdrReporter({ endpoint: socket.endpoint, paneId });
  const publish = (activity) => reporter.publish({ activity, todo: null, labels: { working: activity } });
  publish("Starting");
  await socket.find(({ tokens }) => tokens.factorio_activity === "Starting");
  publish("Intermediate");
  publish("Generating response");
  release();
  await socket.find(({ tokens }) => tokens.factorio_activity === "Generating response");
  await reporter.close();
  assert.deepEqual(socket.messages.map(({ params }) => params.tokens.factorio_activity), ["Starting", "Generating response", null]);
  assert.equal(socket.messages[2].params.clear_state_labels, true);
});
