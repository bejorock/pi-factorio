import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { framedPanel, inlineRail, panelKeys, panelLine } from "../src/core/panel-style.ts";

const colors = { accent: 36, borderMuted: 37, muted: 35, dim: 34 };
const style = (code, value) => `\x1b[${code}m${value}\x1b[0m`;
const theme = { fg: (role, value) => style(colors[role], value), bg: (_role, value) => style(40, value), bold: (value) => style(1, value) };
const plain = stripTerminalSequences;

test("panel chrome keeps a fixed row budget and respects actual terminal columns", () => {
  for (let width = 4; width <= 125; width++) {
    const lines = framedPanel(theme, width, "Workflow · 作業 👩‍💻", ["› 測試 · running 🐢"], panelKeys(theme, "Enter Inspect · Esc Close"), { context: "This workspace", meta: "1/4" });
    assert.equal(lines.length, 5);
    assert.ok(lines.every((line) => visibleWidth(line) === width), `frame width ${width}`);
    assert.match(plain(lines[0]), /^╭.*╮$/);
    assert.match(plain(lines.at(-1)), /^╰.*╯$/);
  }
  const large = framedPanel(theme, 64, "Workflow runs", ["Run A"], panelKeys(theme, "Enter Inspect · Esc Close"), { context: "This workspace", meta: "1/4" }).map(plain);
  assert.match(large[0], /^╭─ Workflow runs ─+╮$/);
  assert.match(large[1], /This workspace\s+1\/4 │$/);
  assert.match(large.at(-2), /Enter Inspect · Esc Close/);
  assert.equal(plain(panelLine(10, "Workspace", "1/4")), "Workspace");
  assert.match(panelKeys(theme, "Enter Inspect · Esc Close"), /\x1b\[36mEnter/);
});

test("panel padding gives the content breathing room without reducing its row budget", () => {
  const body = ["Run A", "Run B"];
  const draw = (bodyLimit) => framedPanel(theme, 48, "Workflow runs", body, "Esc Close", { bodyLimit }).map(plain);
  const blank = /^│ +│$/;
  assert.equal(draw(2).filter((line) => blank.test(line)).length, 0);
  assert.match(draw(3)[2], blank);
  const roomy = draw(4);
  assert.equal(roomy.length, 8);
  assert.match(roomy[2], blank);
  assert.match(roomy[3], /Run A/);
  assert.match(roomy[4], /Run B/);
  assert.match(roomy[5], blank);
});

test("inline Ask rail hides secondary detail before it can crowd the heading", () => {
  for (let width = 0; width <= 80; width++) assert.equal(visibleWidth(inlineRail(theme, width, "Ask · 1/4 answered", "● ◉ ○ ○")), width);
  assert.match(plain(inlineRail(theme, 50, "Ask · 1/4 answered", "● ◉ ○ ○")), /Ask · 1\/4 answered.*● ◉ ○ ○/);
  assert.doesNotMatch(plain(inlineRail(theme, 25, "Ask · 1/4 answered", "● ◉ ○ ○")), /●/);
});
