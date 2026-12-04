import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import piFactorio from "../src/index.ts";

const question = { id: "tests", label: "Tests", prompt: "Run the tests?", options: [{ label: "Run" }, { label: "Skip" }] };
const input = { questions: [question] };
const answered = (answer) => ({ answers: [{ questionIndex: 0, kind: "option", answer }], cancelled: false });
const cancelled = { answers: [], cancelled: true };
const opened = "factorio:ask:opened";
const closed = "factorio:ask:closed";

function harness(observe = true) {
  const events = new EventEmitter();
  const history = [];
  if (observe) {
    for (const name of [opened, closed]) events.on(name, (data) => history.push([name, data]));
  }
  const hooks = new Map();
  const tools = new Map();
  piFactorio({
    events: { emit: events.emit.bind(events), on(name, handler) { events.on(name, handler); return () => events.off(name, handler); } },
    on: (name, handler) => hooks.set(name, [...(hooks.get(name) ?? []), handler]),
    registerCommand() {}, registerFlag() {}, getFlag() { return false; },
    registerTool: (tool) => tools.set(tool.name, tool),
  });
  const tool = tools.get("questionnaire");
  assert.ok(tool, "questionnaire is registered");
  return {
    ask: (select, params = input, options = {}) =>
      tool.execute("tool-call-1", params, options.signal, undefined, {
        mode: "rpc", hasUI: options.hasUI ?? true,
        ui: { select },
      }),
    reload: async () => {
      for (const handler of hooks.get("session_shutdown")) await handler({ type: "session_shutdown", reason: "reload" });
    },
    history,
  };
}

function assertLifecycle(history, status) {
  const requestId = history[0]?.[1]?.requestId;
  assert.equal(typeof requestId, "string");
  assert.ok(requestId.length > 0);
  assert.notEqual(requestId, "tool-call-1");
  assert.deepEqual(history, [
    [opened, { version: 1, requestId }],
    [closed, { version: 1, requestId, status }],
  ]);
  return requestId;
}

test("returns the answer privately and publishes matching minimal events", async () => {
  const { ask, history } = harness();
  const select = async (title, options, { signal }) => {
    assert.equal(title, `${question.prompt} (1/1)`);
    assert.deepEqual(options, question.options.map(({ label }) => label));
    assert.equal(signal.aborted, false);
    assert.equal(history.length, 1, "already open when the dialog starts");
    return "Run";
  };
  const answer = await ask(select);
  assert.deepEqual(answer.details, answered("Run"));
  assert.match(answer.content[0].text, /Run/);
  const firstId = assertLifecycle(history, "answered");
  history.length = 0;
  await ask(select);
  assert.notEqual(assertLifecycle(history, "answered"), firstId);
});

test("dismissing the dialog closes it as cancelled", async () => {
  const { ask, history } = harness();
  const result = await ask(async () => undefined);
  assert.deepEqual(result.details, cancelled);
  assertLifecycle(history, "cancelled");
});

test("a question can be answered with no event subscribers", async () => {
  const { ask } = harness(false);
  assert.deepEqual((await ask(async () => "Skip")).details, answered("Skip"));
});

for (const [name, params] of [
  ["blank title", { prompt: "   " }],
  ["empty options", { options: [] }],
  ["blank option", { options: [{ label: "Run" }, { label: " " }] }],
  ["duplicate option", { options: [{ label: "Run" }, { label: "run" }] }],
  ["control character", { options: [{ label: "Run\x1b[2J" }] }],
]) {
  test(`rejects ${name} before opening a dialog or emitting events`, async () => {
    const { ask, history } = harness();
    let called = false;
    const result = await ask(async () => { called = true; }, { questions: [{ ...question, ...params }] });
    assert.equal(result.isError, true);
    assert.equal(called, false);
    assert.deepEqual(history, []);
  });
}

test("no UI or an already aborted call never opens a question or picks a default", async () => {
  const { ask, history } = harness();
  const unexpectedDialog = async () => assert.fail("dialog opened");
  assert.deepEqual((await ask(unexpectedDialog, input, { hasUI: false })).details, { answers: [], cancelled: false, error: "no_ui" });
  assert.deepEqual((await ask(unexpectedDialog, input, { signal: AbortSignal.abort() })).details, cancelled);
  assert.deepEqual(history, []);
});

test("an unknown reply or dialog error closes the question as failed", async () => {
  const { ask, history } = harness();
  await assert.rejects(ask(async () => "Not a choice"), /offered option/);
  assertLifecycle(history, "failed");
  history.length = 0;
  await assert.rejects(ask(async () => { throw new Error("dialog failed"); }), /dialog failed/);
  assertLifecycle(history, "failed");
});

test("aborting a call or reloading dismisses the dialog and ignores a late reply", async () => {
  for (const interrupt of ["tool", "reload"]) {
    const { ask, reload, history } = harness();
    const source = new AbortController();
    const { promise, resolve } = Promise.withResolvers();
    let dialogSignal;
    const pending = ask((_title, _options, { signal }) => {
      dialogSignal = signal;
      return promise;
    }, input, { signal: source.signal });

    if (interrupt === "tool") source.abort();
    else await reload();
    assert.equal(dialogSignal.aborted, true);
    assert.deepEqual((await pending).details, cancelled);
    assertLifecycle(history, "cancelled");
    resolve("Run");
    await new Promise(setImmediate);
    await reload();
    assertLifecycle(history, "cancelled");
  }
});

test("does not overlap dialogs in the same session", async () => {
  const { ask, history } = harness();
  const { promise, resolve } = Promise.withResolvers();
  const pending = ask(() => promise);
  const second = ask(async () => {
    assert.equal(history[1][0], closed);
    return "Skip";
  });
  assert.equal(history.length, 1);
  resolve("Run");
  assert.deepEqual((await pending).details, answered("Run"));
  assert.deepEqual((await second).details, answered("Skip"));
  assert.notEqual(history[0][1].requestId, history[2][1].requestId);
});
