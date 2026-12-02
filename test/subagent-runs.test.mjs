import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { registerSubagentRuns } from "../src/features/subagents/runs-panel.ts";
import { startSubagentHistory } from "../src/features/subagents/history.ts";

const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
const row = (agent, cwd, extra = {}) => ({ agent, cwd, profile: "f".repeat(64), pure: true, ...extra });

function harness(cwd, live) {
  let command, shutdown, component, renders = 0;
  const notices = [];
  registerSubagentRuns({
    registerCommand(name, def) { assert.equal(name, "subagent-runs"); command = def; },
    on(event, handler) { assert.equal(event, "session_shutdown"); shutdown = handler; },
  }, live);
  const context = {
    cwd, hasUI: true, mode: "tui", isProjectTrusted: () => true,
    ui: {
      notify(text) { notices.push(text); },
      async custom(factory, options) {
        assert.equal(options.overlay, true);
        assert.equal(options.overlayOptions.anchor, "center");
        const previous = component;
        return new Promise((resolve) => {
          const next = factory({ terminal: { rows: 24 }, requestRender() { renders++; } }, theme, { matches: () => false }, () => {
            next.dispose();
            if (component === next) component = previous;
            resolve();
          });
          component = next;
        });
      },
    },
  };
  return {
    open(overrides = {}) { return command.handler("", { ...context, ...overrides }); },
    draw(width = 100) {
      const lines = component.render(width);
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
      return lines.join("\n");
    },
    input(data) { component.handleInput(data); },
    get renders() { return renders; },
    shutdown, notices,
  };
}

test("subagent runs shows open tasks once and transitions to workspace history with the effective model", async (t) => {
  const cwd = realpathSync(await mkdtemp(join(tmpdir(), "factorio-runs-panel-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = startSubagentHistory(cwd, row("architect", cwd, { instance: "bob" }));
  await writeFile(run.recording.attempt(), '{"type":"session"}\n{"type":"message","id":"a","parentId":null,"message":{"role":"assistant","content":[{"type":"text","text":"RECORDED RESPONSE"}]}}\n');
  const previous = startSubagentHistory(cwd, row("reviewer", cwd));
  previous.settle({ status: "failed", text: "PRIVATE PREVIOUS OUTPUT" });
  let current = { runId: "live-batch", attached: true, resultsReady: false, tasks: [{
    agent: "architect", status: "running", taskIndex: 0, historyId: run.id, instance: "bob", model: "provider/primary",
  }] };
  const ui = harness(cwd, (dir) => dir === cwd ? current : undefined);
  const opened = ui.open();
  t.after(ui.shutdown);
  assert.match(ui.draw(), /\[Open\] architect \[bob\].*running.*provider\/primary/);
  assert.equal((ui.draw().match(/architect/g) ?? []).length, 1);
  ui.input("\r");
  assert.match(ui.draw(), /Open batch: live-batch/);
  assert.match(ui.draw(), new RegExp(`History ID: ${run.id}`));
  assert.doesNotMatch(ui.draw(), /RECORDED RESPONSE/);
  ui.input("t");
  assert.match(ui.draw(), /Transcript[\s\S]*RECORDED RESPONSE/);
  ui.input("\x1b");
  assert.match(ui.draw(), new RegExp(`History ID: ${run.id}`));
  run.settle({ status: "completed", model: "provider/fallback", text: "PRIVATE FINAL OUTPUT" });
  current = undefined;
  const limit = Date.now() + 2000;
  while (!ui.renders || !ui.draw().includes("provider/fallback")) {
    assert.ok(Date.now() < limit, "panel updates from open task to recorded result");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.match(ui.draw(), /Status: ✓ completed/);
  assert.doesNotMatch(ui.draw(), /PRIVATE|Open batch/);
  ui.input("\x1b");
  assert.match(ui.draw(), /reviewer.*failed/);
  assert.doesNotThrow(() => ui.draw(18));
  ui.input("\x1b");
  await opened;
});

test("subagent runs remains empty without records and does not open outside a trusted terminal", async (t) => {
  const cwd = realpathSync(await mkdtemp(join(tmpdir(), "factorio-runs-empty-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const ui = harness(cwd, () => undefined);
  await ui.open({ mode: "rpc" });
  await ui.open({ isProjectTrusted: () => false });
  assert.match(ui.notices[0], /terminal UI/);
  assert.match(ui.notices[1], /trusted/);
  const opened = ui.open();
  assert.match(ui.draw(), /No standalone subagent runs/);
  ui.shutdown();
  await opened;
});
