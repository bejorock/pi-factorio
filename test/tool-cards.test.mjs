import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { toolCard } from "../src/core/tool-cards.ts";

const theme = { bold: (s) => s, fg: (_color, s) => s };
const card = toolCard("Workflow", ({ name }) => name);
const render = (result, expanded = false, isPartial = false, width = 90) => card.renderResult(result, { expanded, isPartial }, theme).render(width);

test("cards show bounded progress, preserve report on expand, and never show raw inputs", () => {
  const source = { name: "測試", source: "DO NOT RENDER SOURCE", args: { secret: "SECRET" } };
  const header = card.renderCall(source, theme).render(90).join("\n");
  assert.equal(header, "Workflow · 測試");
  const report = { content: [{ type: "text", text: "COMPLETE REPORT\nwith \x1b[31mwide 測試 text" }], details: { card: {
    title: "Review", status: "running", phase: "Check", elapsedMs: 1400, runId: "example",
    rows: Array.from({ length: 20 }, (_, i) => ({ label: `測試 ${i}`, status: i ? "queued" : "running", progress: "Waiting for provider" })),
  } } };
  const partial = render(report, false, true).join("\n");
  assert.match(partial, /Review · Running · 1s[\s\S]*Phase · Check[\s\S]*測試 0 · Waiting for provider[\s\S]*測試 1 · queued[\s\S]*15 more/);
  assert.doesNotMatch(partial, /COMPLETE REPORT|example|測試 19/);
  const expanded = render(report, true).join("\n");
  assert.match(expanded, /Run ID: example[\s\S]*COMPLETE REPORT/);
  assert.doesNotMatch(expanded, /Waiting for provider/);
  assert.equal(expanded, stripVTControlCharacters(expanded));
  for (const width of [1, 8, 22, 52]) assert.ok(render(report, true, false, width).every((row) => visibleWidth(row) <= width));
});

test("Pi's renderer context marks a result without an isError field as failed", () => {
  const result = { content: [{ type: "text", text: "Run ID not found" }], details: { status: "completed" } };
  const output = card.renderResult(result, { expanded: false, isPartial: false }, theme, { isError: true }).render(90).join("\n");
  assert.match(output, /× Failed[\s\S]*Run ID not found/);
  assert.doesNotMatch(output, /Completed|\{\}/);
  const uncertain = card.renderResult({ ...result, details: { status: "unknown" } }, { expanded: false, isPartial: false }, theme, { isError: true }).render(90).join("\n");
  assert.match(uncertain, /! Unknown[\s\S]*Run ID not found/);
});

test("errors and supervisor questions remain visible in collapsed view", () => {
  for (const [status, isError] of [["failed", true], ["waiting_for_supervisor", false]]) {
    assert.match(render({ content: [{ type: "text", text: "ACTION NEEDED" }], details: { status, agent: "worker" }, isError }).join("\n"), /ACTION NEEDED/);
  }
});
