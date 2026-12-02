import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import piFactorio from "../src/index.ts";

const questions = [
  { question: "Run the tests?", header: "Tests", options: [
    { label: "Run", description: "Check the change" }, { label: "Skip" },
  ] },
  { question: "Write a note?", header: "Note", options: [{ label: "Yes" }, { label: "No" }] },
];
const keys = { down: "\x1b[B", tab: "\t", enter: "\r", esc: "\x1b", pageUp: "\x1b[5~", pageDown: "\x1b[6~" };
const theme = { fg: (_color, text) => text, bold: (text) => text, italic: (text) => text, underline: (text) => text, strikethrough: (text) => text };

function harness({ mode = "tui", hasUI = true } = {}) {
  const hooks = new Map();
  const tools = new Map();
  const events = new EventEmitter();
  const history = [];
  for (const suffix of ["opened", "closed"]) events.on(`factorio:ask:${suffix}`, (event) => history.push([suffix, event]));
  piFactorio({ events, on: (event, fn) => hooks.set(event, [...(hooks.get(event) ?? []), fn]), registerTool: (tool) => tools.set(tool.name, tool), registerCommand() {} });
  const ui = {
    select: () => assert.fail("select was not expected"),
    custom(factory) {
      const answer = Promise.withResolvers();
      ui.form = factory({ requestRender() {}, terminal: { rows: 30 } }, theme, {}, answer.resolve);
      return answer.promise;
    },
  };
  let call = 0;
  const run = (name, params, signal) => {
    const tool = tools.get(name);
    assert.ok(tool, `${name} is registered`);
    return tool.execute(`tool-${++call}`, params, signal, undefined, {
      mode, hasUI, ui, cwd: "/workspace/project", model: { id: "fictional-model" },
      sessionManager: { getSessionId: () => "test-session", getSessionFile: () => "/test/transcript.jsonl" },
    });
  };
  return {
    run, ask: (q = questions, signal) => run("ask", { questions: q }, signal), ui, history, events,
    reload: async () => {
      for (const handler of hooks.get("session_shutdown")) await handler({ type: "session_shutdown", reason: "reload" });
    },
    press: (...inputs) => inputs.forEach((key) => ui.form.handleInput(keys[key])),
    render: () => ui.form.render(80).join("\n"),
  };
}

const answer = (questionIndex, label) => ({ questionIndex, kind: "option", answer: label });

test("Ask numbers its explicit choices and only submits a complete batch", async () => {
  const { ask, press, render, history } = harness();
  const result = ask();
  assert.match(render(), /> 1\. Run\n {5}Check the change\n {2}2\. Skip/);
  assert.match(render(), /Ask · 0\/2 answered/);
  assert.match(render(), /\[1 Tests\].*2 Note.*Submit/);
  press("tab", "tab", "enter");
  assert.match(render(), /Review answers/);
  assert.match(render(), /Answer every question/);
  assert.doesNotMatch(render(), /Enter Submit/);
  assert.equal(history.length, 1);
  press("tab", "down", "enter");
  assert.match(render(), /Ask · 1\/2 answered/);
  assert.match(render(), /1 Tests ✓.*\[2 Note\]/);
  press("enter");
  assert.match(render(), /Ask · 2\/2 answered/);
  assert.match(render(), /Tests: Skip.*\n.*Note: Yes/);
  assert.match(render(), /Enter Submit/);
  assert.doesNotMatch(render(), /↑\/↓ Move/);
  press("enter");
  assert.deepEqual((await result).details, { answers: [answer(0, "Skip"), answer(1, "Yes")], cancelled: false });
  const [{ requestId }] = history.map(([, event]) => event);
  assert.deepEqual(history, [["opened", { version: 1, requestId }], ["closed", { version: 1, requestId, status: "answered" }]]);
});

test("Ask captures viewport keys for its scrollable Markdown preview", async () => {
  const { ask, ui, press, render } = harness();
  const result = ask([{
    question: "Read the preview?", header: "Preview", options: [{
      label: "Read", preview: Array.from({ length: 20 }, (_, i) => `- Line ${i + 1}`).join("\n"),
    }],
  }]);
  assert.equal(ui.form.capturesViewportInput, true);
  assert.match(render(), /Preview \(1–10\/20\)/);
  press("pageDown");
  assert.match(render(), /Preview \(6–15\/20\)/);
  press("pageUp");
  assert.match(render(), /Preview \(1–10\/20\)/);
  press("esc");
  assert.equal((await result).details.cancelled, true);
});

test("Ask presentation keeps option rows and fits narrow terminals with wide text", async () => {
  const { ask, ui, press, render } = harness();
  const result = ask([{
    question: "哪個選項？", header: "選項", options: [
      { label: "Run ✅", description: "Read the complete description on narrow terminals", preview: "Short preview" },
      { label: "Skip" },
    ],
  }]);
  assert.match(render(), /Ask · Choose one/);
  assert.match(render(), /Preview \(1–1\/1\)/);
  assert.doesNotMatch(render(), /PgUp\/PgDn|Switch step/);
  const narrow = ui.form.render(22);
  assert.ok(narrow.every((line) => visibleWidth(line) <= 22), narrow.join("\n"));
  assert.ok(narrow.includes("> 1. Run ✅"), narrow.join("\n"));
  assert.ok(narrow.includes("  2. Skip"), narrow.join("\n"));
  assert.ok(narrow.filter((line) => line.startsWith("     ")).length > 1, narrow.join("\n"));
  press("down", "enter");
  assert.deepEqual((await result).details.answers, [answer(0, "Skip")]);
});

test("Ask counts Unicode code points, rejects overflowing fields and never truncates routing labels", async () => {
  const { ask, press, history } = harness();
  const exact = { question: "❓".repeat(240), header: "😀".repeat(12), options: [{ label: "😀".repeat(60), description: "😀".repeat(160) }] };
  const result = ask([exact]);
  press("enter");
  assert.deepEqual((await result).details.answers, [answer(0, exact.options[0].label)]);
  history.length = 0;
  for (const [field, max] of [["question", 240], ["header", 12], ["label", 60], ["description", 160]]) {
    const item = structuredClone(exact);
    (field in item ? item : item.options[0])[field] += "😀";
    const result = await ask([item]);
    assert.equal(result.isError, true);
    assert.match(result.details.error, new RegExp(`${field} exceeds ${max} characters`));
  }
  for (const invalid of [[], Array(5).fill(exact), [questions[0], questions[0]], [{ ...questions[0], options: [{ label: "Yes" }, { label: "yes" }] }], [{ ...questions[0], options: [] }]]) {
    const result = await ask(invalid);
    assert.equal(result.isError, true);
    assert.deepEqual(result.details.answers, []);
  }
  assert.deepEqual(history, []);
});

test("Escape, abort, and reload discard partial answers even with a throwing observer", async () => {
  for (const how of ["escape", "reload", "abort"]) {
    const { ask, press, reload, events, history } = harness();
    for (const suffix of ["opened", "closed"]) events.on(`factorio:ask:${suffix}`, () => { throw new Error("observer failed"); });
    const controller = new AbortController();
    const result = ask(questions, controller.signal);
    press("enter");
    if (how === "escape") press("esc");
    if (how === "abort") controller.abort();
    if (how === "reload") await reload();
    assert.deepEqual((await result).details, { answers: [], cancelled: true });
    press("enter", "enter");
    assert.deepEqual(history.map(([name, data]) => [name, data.status]), [["opened", undefined], ["closed", "cancelled"]]);
  }
});

test("simultaneous questionnaires keep FIFO order and Escape dismisses only the visible one", { timeout: 2000 }, async () => {
  const { ask, press, render, history } = harness();
  const first = ask([questions[0]]);
  const second = ask([questions[1]]);
  assert.match(render(), /Run the tests/);
  assert.equal(history.length, 1);
  press("esc");
  assert.deepEqual((await first).details, { answers: [], cancelled: true });
  assert.match(render(), /Write a note/);
  press("down", "enter");
  assert.deepEqual((await second).details, { answers: [answer(0, "No")], cancelled: false });
  assert.deepEqual(history.map(([event, { status }]) => [event, status]), [
    ["opened", undefined], ["closed", "cancelled"], ["opened", undefined], ["closed", "answered"],
  ]);
  assert.equal(history[0][1].requestId, history[1][1].requestId);
  assert.equal(history[2][1].requestId, history[3][1].requestId);
  assert.notEqual(history[0][1].requestId, history[2][1].requestId);
});

test("queued abort and reload never open a stale questionnaire", { timeout: 2000 }, async () => {
  const { ask, reload, history } = harness();
  const first = ask([questions[0]]);
  const controller = new AbortController();
  const cancelled = ask([questions[1]], controller.signal);
  const waiting = ask([questions[1]]);
  controller.abort();
  assert.equal((await cancelled).details.cancelled, true);
  assert.equal(history.length, 1);
  await reload();
  assert.equal((await first).details.cancelled, true);
  assert.equal((await waiting).details.cancelled, true);
  assert.deepEqual(history.map(([event]) => event), ["opened", "closed"]);
});

test("Ask supports RPC choices and does not invent answers without UI", async () => {
  const rpc = harness({ mode: "rpc" });
  const replies = ["Run", "No"];
  rpc.ui.select = async () => replies.shift();
  assert.deepEqual((await rpc.ask()).details, { answers: [answer(0, "Run"), answer(1, "No")], cancelled: false });
  const headless = harness({ mode: "print", hasUI: false });
  const result = await headless.ask();
  assert.equal(result.isError, true);
  assert.deepEqual(result.details, { answers: [], cancelled: false, error: "no_ui" });
  assert.deepEqual(headless.history, []);
});

test("Moshi is opt-in and pairs the rendered native card with a close, without carrying answers", { timeout: 5000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "factorio-moshi-"));
  const path = join(dir, "moshi.sock");
  const messages = [];
  const received = new EventEmitter();
  const server = createServer((socket) => {
    let reply = "";
    socket.setEncoding("utf8").on("data", (data) => { reply += data; });
    socket.on("end", () => { messages.push(JSON.parse(reply)); received.emit("message"); });
  });
  server.listen(path);
  try {
    await once(server, "listening");
    const env = { ...process.env };
    t.after(() => { for (const key of ["MOSHI_SOCKET_PATH", "FACTORIO_MOSHI_ASK", "TMUX", "TMUX_PANE", "HERDR_ENV", "PI_SUBAGENT_CHILD"]) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    } });
    process.env.MOSHI_SOCKET_PATH = path;
    process.env.TMUX = "/tmp/test-tmux,123,0";
    process.env.TMUX_PANE = "%1";
    delete process.env.HERDR_ENV;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.FACTORIO_MOSHI_ASK;
    const disabled = harness();
    const silent = disabled.ask();
    disabled.render();
    await new Promise((resolve) => setTimeout(resolve, 150));
    disabled.press("esc");
    await silent;
    assert.deepEqual(messages, []);

    process.env.FACTORIO_MOSHI_ASK = "1";
    const neverRendered = harness();
    const queued = neverRendered.ask();
    neverRendered.press("esc");
    await queued;
    assert.deepEqual(messages, []);

    const visible = harness();
    const [question] = structuredClone(questions);
    const preview = "😀".repeat(2500);
    question.options[0].preview = preview;
    const pending = visible.ask([question]);
    assert.match(visible.render(), /Preview.*PgUp\/PgDn/);
    await once(received, "message");
    const [open] = messages;
    assert.equal(open.type, "session.update");
    assert.equal(open.source, "pi");
    assert.equal(open.eventName, "QuestionAsked");
    assert.equal(open.sessionId, "test-session");
    assert.equal(open.toolName, "ask");
    assert.equal(open.tmuxPane, "%1");
    assert.equal(open.tmuxSocket, "/tmp/test-tmux");
    const clipped = "😀".repeat(2047) + "…";
    const { toolUseId } = open.interactivePrompt;
    assert.equal(typeof toolUseId, "string");
    assert.deepEqual(open.interactivePrompt, { kind: "question", toolUseId, questions: [{
      ...question, multiSelect: false, options: [{ ...question.options[0], preview: clipped }, question.options[1]],
    }] });
    visible.press("down", "enter");
    assert.deepEqual((await pending).details.answers, [answer(0, "Skip")]);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].sessionId, open.sessionId);
    assert.equal(messages[1].eventName, "QuestionResolved");
    assert.deepEqual(messages[1].interactivePrompt, { kind: "question", toolUseId });
    assert.equal(messages[1].message, undefined);

    const reloading = harness();
    const interrupted = reloading.ask();
    reloading.render();
    await once(received, "message");
    reloading.press("enter");
    await reloading.reload();
    assert.deepEqual((await interrupted).details, { answers: [], cancelled: true });
    assert.equal(messages.length, 4);
    const nextId = messages[2].interactivePrompt.toolUseId;
    assert.notEqual(nextId, toolUseId);
    assert.equal(messages[3].eventName, "QuestionResolved");
    assert.deepEqual(messages[3].interactivePrompt, { kind: "question", toolUseId: nextId });

    process.env.MOSHI_SOCKET_PATH = join(dir, "missing.sock");
    const offline = harness();
    const noMoshi = offline.ask([questions[0]]);
    offline.render();
    await new Promise((resolve) => setTimeout(resolve, 150));
    offline.press("enter");
    assert.deepEqual((await noMoshi).details.answers, [answer(0, "Run")]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
