import assert from "node:assert/strict";
import { test } from "node:test";
import piFactorio from "../src/index.ts";

test("registers /factorio-status and reports that the extension is loaded", async () => {
  const commands = new Map();
  piFactorio({
    registerCommand: (name, options) => commands.set(name, options),
    registerTool() {}, registerFlag() {},
    events: { on: () => () => {} }, on() {},
  });

  const command = commands.get("factorio-status");
  assert.ok(command);

  const notifications = [];
  await command.handler("", {
    ui: { notify: (message, level) => notifications.push({ message, level }) },
  });
  assert.deepEqual(notifications, [{ message: "Pi Factorio is loaded.", level: "info" }]);
});
