import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import piFactorio from "../src/index.ts";

const questions = [
  { id: "tests", label: "Tests", prompt: "Run the tests?", options: [
    { label: "Run", description: "Check the change", preview: "**Pi-only preview**" }, { label: "Skip" },
  ] },
  { id: "note", label: "Note", prompt: "Write a note?", options: [{ label: "Yes" }, { label: "No" }] },
];
const keys = { down: "\x1b[B", tab: "\t", enter: "\r", esc: "\x1b", pageUp: "\x1b[5~", pageDown: "\x1b[6~" };
const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text, italic: (text) => text, underline: (text) => text, strikethrough: (text) => text };

function harness({ mode = "tui", hasUI = true } = {}) {
  const hooks = new Map();
  const tools = new Map();
  const events = new EventEmitter();
  const history = [];
  for (const suffix of ["opened", "closed"]) events.on(`factorio:ask:${suffix}`, (event) => history.push([suffix, event]));
  piFactorio({
    events: { emit: events.emit.bind(events), on(name, handler) { events.on(name, handler); return () => events.off(name, handler); } },
    on: (event, fn) => hooks.set(event, [...(hooks.get(event) ?? []), fn]),
    registerTool: (tool) => tools.set(tool.name, tool), registerCommand() {}, registerFlag() {}, getFlag() { return false; },
  });
  const ui = {
    select: () => assert.fail("select was not expected"),
    custom(factory) {
      const answer = Promise.withResolvers();
      ui.form = factory({ requestRender() {}, terminal: { rows: 30 } }, theme, {}, answer.resolve);
      return answer.promise;
    },
  };
  let call = 0;
  const ask = (q = questions, signal) => {
    const tool = tools.get("questionnaire");
    return tool.execute(`tool-${++call}`, { questions: q }, signal, undefined, {
      mode, hasUI, ui, cwd: "/workspace/project", model: { id: "fictional-model" },
      sessionManager: { getSessionId: () => "test-session", getSessionFile: () => "/test/transcript.jsonl" },
    });
  };
  return {
    ask, ui, history, events, tools,
    reload: async () => {
      for (const handler of hooks.get("session_shutdown")) await handler({ type: "session_shutdown", reason: "reload" });
    },
    press: (...inputs) => inputs.forEach((key) => ui.form.handleInput(keys[key])),
    render: () => ui.form.render(80).join("\n"),
  };
}

const answer = (questionIndex, label) => ({ questionIndex, kind: "option", answer: label });

test("questionnaire keeps Moshi's terminal grammar and only submits a complete batch", async () => {
  const { ask, press, render, history } = harness();
  const result = ask();
  assert.match(render(), /←.*□ Tests.*□ Note.*✓ Submit.*→/);
  assert.match(render(), /> 1\. Run\n {5}Check the change\n {2}2\. Skip/);
  assert.match(render(), /Pi-only preview/);
  assert.match(render(), /Tab\/←→ navigate • ↑↓ select • Enter confirm • Esc cancel/);
  press("tab", "tab", "enter");
  assert.match(render(), /Answer every question/);
  assert.doesNotMatch(render(), /Press Enter to submit/);
  assert.equal(history.length, 1);
  press("tab", "down", "enter");
  assert.match(render(), /■ Tests.*□ Note/);
  press("enter");
  assert.match(render(), /Ready to submit/);
  assert.match(render(), /Tests: Skip.*\n.*Note: Yes/);
  assert.match(render(), /Press Enter to submit/);
  press("enter");
  assert.deepEqual((await result).details, { answers: [answer(0, "Skip"), answer(1, "Yes")], cancelled: false });
  const [{ requestId }] = history.map(([, event]) => event);
  assert.deepEqual(history, [["opened", { version: 1, requestId }], ["closed", { version: 1, requestId, status: "answered" }]]);
});

test("Ask captures viewport keys for its scrollable Markdown preview", async () => {
  const { ask, ui, press, render } = harness();
  const result = ask([{
    id: "preview", label: "Preview", prompt: "Read the preview?", options: [{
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
    id: "wide", label: "選項", prompt: "哪個選項？", options: [
      { label: "Run ✅", description: "Read the complete description on narrow terminals", preview: "Short preview" },
      { label: "Skip" },
    ],
  }]);
  assert.match(render(), /↑↓ navigate • Enter select • Esc cancel/);
  assert.match(render(), /Preview \(1–1\/1\)/);
  assert.doesNotMatch(render(), /PgUp\/PgDn|Tab\/←→/);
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
  const exact = { id: "limit", label: "😀".repeat(12), prompt: "❓".repeat(240), options: [{ label: "😀".repeat(60), description: "😀".repeat(160) }] };
  const result = ask([exact]);
  press("enter");
  assert.deepEqual((await result).details.answers, [answer(0, exact.options[0].label)]);
  history.length = 0;
  for (const [field, max, option] of [["prompt", 240], ["label", 12], ["label", 60, true], ["description", 160, true]]) {
    const item = structuredClone(exact);
    (option ? item.options[0] : item)[field] += "😀";
    const result = await ask([item]);
    assert.equal(result.isError, true);
    assert.match(result.details.error, new RegExp(`${field} exceeds ${max} characters`));
  }
  for (const invalid of [[], Array(5).fill(exact), [questions[0], { ...questions[0], id: "duplicate-prompt" }], [{ ...questions[0], options: [{ label: "Yes" }, { label: "yes" }] }], [{ ...questions[0], options: [] }]]) {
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

test("Ask registers one tool with the stock hook schema and accepts four questions", async () => {
  const { ask, press, tools, history } = harness();
  const tool = tools.get("questionnaire");
  assert.deepEqual([...tools.values()].filter(({ label }) => label === "Ask").map(({ name }) => name), ["questionnaire"]);
  assert.equal(tools.has("ask"), false);
  assert.equal(tool.executionMode, "sequential");
  assert.deepEqual(tool.parameters.properties.questions.items.required, ["id", "label", "prompt", "options"]);
  const invalid = await ask([questions[0], { ...questions[1], id: questions[0].id }]);
  assert.equal(invalid.details.error, "duplicate_id");
  assert.deepEqual(history, []);
  const pending = ask([...questions, { id: "color", label: "Color", prompt: "Pick a color?", options: [{ label: "Blue" }] },
    { id: "size", label: "Size", prompt: "Pick a size?", options: [{ label: "Small" }] }]);
  press("enter", "enter", "enter", "enter", "enter");
  assert.deepEqual((await pending).details, { answers: [answer(0, "Run"), answer(1, "Yes"), answer(2, "Blue"), answer(3, "Small")], cancelled: false });
});
