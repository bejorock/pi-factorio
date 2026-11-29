import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { registerAsk } from "../src/features/ask/index.ts";
import { forwardAttachedAsk, startChild } from "../prototypes/attached-ask/forward.ts";

const opened = "factorio:ask:opened";
const closed = "factorio:ask:closed";

for (const ending of ["answer", "dismiss", "child exit", "parent reload"]) {
  test(`attached Pi RPC child: ${ending}`, { timeout: 15000 }, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "factorio-attached-ask-"));
    let session, child, forwarding;
    const shown = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const events = [];
    const errors = [];
    let parentAsk;
    try {
      const settingsManager = SettingsManager.inMemory();
      const resourceLoader = new DefaultResourceLoader({
        cwd, agentDir: cwd, settingsManager,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true,
        extensionFactories: [
          (pi) => { parentAsk = registerAsk(pi); },
          (pi) => {
            for (const name of [opened, closed]) pi.events.on(name, (event) => events.push([name, event]));
          },
        ],
      });
      await resourceLoader.reload();
      ({ session } = await createAgentSession({
        cwd, agentDir: cwd, settingsManager, resourceLoader,
        sessionManager: SessionManager.inMemory(cwd),
      }));
      const ui = {
        select(title, options, { signal }) {
          shown.resolve({ title, options, signal });
          return reply.promise;
        },
      };
      await session.bindExtensions({ uiContext: ui, onError: (error) => errors.push(error) });
      child = startChild(cwd);
      forwarding = forwardAttachedAsk(child, (input, signal) =>
        parentAsk(input, session.extensionRunner.createToolContext("attached-demo", signal), signal));
      const dialog = await Promise.race([
        shown.promise,
        forwarding.then(() => { throw new Error("Child finished without showing a parent dialog."); }),
      ]);
      assert.equal(dialog.title, "Child question (demo): focused tests or full suite? Nothing will run. (1/1)");
      assert.deepEqual(dialog.options, ["Focused tests", "Full suite"]);
      assert.equal(dialog.signal.aborted, false);
      const requestId = events[0]?.[1]?.requestId;
      assert.ok(typeof requestId === "string" && requestId.length > 0);
      assert.deepEqual(events, [[opened, { version: 1, requestId }]]);

      if (ending === "answer") reply.resolve("Full suite");
      if (ending === "dismiss") reply.resolve(undefined);
      if (ending === "child exit") child.kill("SIGKILL");
      if (ending === "parent reload") await session.reload();
      assert.equal(await forwarding, ending === "answer" ? "Full suite" : undefined);
      assert.ok(child.exitCode !== null || child.signalCode !== null, "child has been reaped");
      if (ending === "parent reload" || ending === "child exit") {
        assert.equal(dialog.signal.aborted, true);
        reply.resolve("Focused tests");
        await new Promise(setImmediate);
      }
      assert.deepEqual(events, [
        [opened, { version: 1, requestId }],
        [closed, { version: 1, requestId, status: ending === "answer" ? "answered" : "cancelled" }],
      ]);
      assert.deepEqual(errors, []);
    } finally {
      child?.kill();
      await forwarding?.catch(() => {});
      session?.dispose();
      await rm(cwd, { recursive: true, force: true });
    }
  });
}
