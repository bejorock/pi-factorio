import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantMessageComponent, UserMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import piFactorio from "../src/index.ts";

function loadFactorio() {
  const handlers = new Map();
  piFactorio({
    registerTool() {},
    registerCommand() {}, registerFlag() {}, getFlag() { return false; },
    events: { on: () => () => {} },
    on(event, handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
  });
  return handlers;
}

const theme = { fg: (_role, text) => text };
const clean = (lines) => lines.map(stripTerminalSequences);
const sessionManager = { getSessionId: () => "appearance-test", getBranch: () => [] };

test("Factorio automatically styles only terminal user messages and restores Pi's renderer on shutdown", () => {
  initTheme("dark");
  const prototype = UserMessageComponent.prototype;
  const original = prototype.render;
  const assistant = AssistantMessageComponent.prototype.render;
  const message = new UserMessageComponent("Can you check the diff?");
  const narrow = message.render(20);
  const normal = message.render(80);
  const handlers = loadFactorio();
  const start = (ctx) => { for (const handler of handlers.get("session_start")) handler({}, { cwd: process.cwd(), isProjectTrusted: () => false, ...ctx, sessionManager }); };
  let currentTheme = theme;
  const ui = { get theme() { return currentTheme; } };
  start({ mode: "rpc", ui });
  assert.equal(prototype.render, original);
  start({ mode: "tui", ui });
  try {
    assert.notEqual(prototype.render, original);
    assert.equal(AssistantMessageComponent.prototype.render, assistant);
    for (const width of [24, 32, 55, 80, 120, 240]) {
      const card = message.render(width);
      assert.match(card[0], /^\x1b\]133;A\x07 +╭─ You /);
      assert.match(card.at(-1), /^\x1b\]133;B\x07\x1b\]133;C\x07 +╰/);
      assert.ok(card.every((line) => visibleWidth(line) === width - 2));
      assert.equal(new Set(clean(card).map((line) => line.search(/\S/))).size, 1);
      assert.equal(clean(card).slice(1, -1).map((line) => line.trim().slice(1, -1).trim()).join(" "), "Can you check the diff?");
      assert.equal(message.render(width), card);
    }
    assert.deepEqual(message.render(20), narrow);
    const rich = new UserMessageComponent('**Bold** 中文 👩‍💻\n\n1. First\n2. Second\n\n```js\nfunction hello() {\n  return "世界";\n}\n```');
    for (const width of [38, 90]) {
      const card = rich.render(width);
      const text = clean(card).join("\n");
      assert.match(text, /Bold 中文 👩‍💻/);
      assert.match(text, /1\. First/);
      assert.match(text, /│ {5}return "世界";/);
      assert.ok(card.every((line) => visibleWidth(line) === width - 2));
    }
    currentTheme = { fg: (_role, text) => `\x1b[31m${text}\x1b[39m` };
    assert.match(message.render(80)[0], /\x1b\[31m/);
  } finally {
    for (const stop of handlers.get("session_shutdown")) stop({}, { mode: "tui", ui });
  }
  assert.equal(prototype.render, original);
  assert.deepEqual(message.render(80), normal);
});

test("preserves another renderer's trailing rows and does not overwrite a later wrapper on cleanup", () => {
  initTheme("dark");
  const prototype = UserMessageComponent.prototype;
  const original = prototype.render;
  const message = new UserMessageComponent("Hi");
  const stock = message.render(80);
  prototype.render = function(width) { return [...original.call(this, width), "Activity row"]; };
  const handlers = loadFactorio();
  const ctx = { cwd: process.cwd(), isProjectTrusted: () => false, mode: "tui", ui: { theme }, sessionManager };
  try {
    for (const start of handlers.get("session_start")) start({}, ctx);
    const styled = prototype.render;
    assert.match(clean(message.render(80))[0], /╭─ You/);
    assert.equal(message.render(80).at(-1), "Activity row");
    const later = function(width) { return [...styled.call(this, width), "Another row"]; };
    prototype.render = later;
    for (const stop of handlers.get("session_shutdown")) stop({}, ctx);
    assert.equal(prototype.render, later);
    assert.deepEqual(message.render(80), [...stock, "Activity row", "Another row"]);
  } finally {
    prototype.render = original;
  }
});
