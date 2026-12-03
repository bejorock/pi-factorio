import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const question = "Run the tests?";
const options = ["Run", "Skip"];
const opened = "factorio:ask:opened";
const closed = "factorio:ask:closed";

test("another Pi extension observes answer, dismissal, and reload of a pending ask", { timeout: 10000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-pi-test-"));
  let session;
  try {
    const history = [];
    const errors = [];
    const settingsManager = SettingsManager.inMemory();
    const agentDir = join(cwd, "agent");
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noContextFiles: true,
      additionalExtensionPaths: [process.env.FACTORIO_TEST_PACKAGE ?? fileURLToPath(new URL("../", import.meta.url))],
      extensionFactories: [(pi) => {
        for (const name of [opened, closed]) pi.events.on(name, (event) => history.push([name, event]));
      }],
    });
    await resourceLoader.reload();
    ({ session } = await createAgentSession({
      cwd, agentDir, settingsManager, resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    }));

    let dialog;
    await session.bindExtensions({
      onError: (error) => errors.push(error),
      uiContext: {
        select(title, choices, { signal }) {
          const reply = Promise.withResolvers();
          dialog = { title, choices, signal, ...reply };
          return reply.promise;
        },
      },
    });

    let call = 0;
    const requestIds = new Set();
    assert.equal(session.extensionRunner.getToolDefinition("factorio_ask"), undefined);
    assert.equal(session.extensionRunner.getToolDefinition("ask"), undefined);
    const ask = () => {
      const tool = session.extensionRunner.getToolDefinition("questionnaire");
      assert.ok(tool, "Pi loaded questionnaire from the package manifest");
      const id = `test-call-${++call}`;
      return tool.execute(id, { questions: [{ id: "tests", label: "Tests", prompt: question, options: options.map((label) => ({ label })) }] },
        undefined, undefined, session.extensionRunner.createToolContext(id, undefined));
    };
    const assertEvents = (status) => {
      const requestId = history[0]?.[1]?.requestId;
      assert.equal(typeof requestId, "string");
      assert.ok(requestId && !requestIds.has(requestId));
      requestIds.add(requestId);
      assert.deepEqual(history.splice(0), [
        [opened, { version: 1, requestId }],
        [closed, { version: 1, requestId, status }],
      ]);
    };

    const answered = ask();
    assert.equal(dialog.title, `${question} (1/1)`);
    assert.deepEqual(dialog.choices, options);
    dialog.resolve("Run");
    assert.deepEqual((await answered).details, { answers: [{ questionIndex: 0, kind: "option", answer: "Run" }], cancelled: false });
    assertEvents("answered");

    const dismissed = ask();
    dialog.resolve(undefined);
    assert.deepEqual((await dismissed).details, { answers: [], cancelled: true });
    assertEvents("cancelled");

    const pending = ask();
    const previousDialog = dialog;
    await session.reload();
    assert.equal(previousDialog.signal.aborted, true);
    assert.deepEqual((await pending).details, { answers: [], cancelled: true });
    assertEvents("cancelled");
    previousDialog.resolve("Run");
    await new Promise(setImmediate);
    assert.deepEqual(history, []);

    const next = ask();
    dialog.resolve("Skip");
    assert.deepEqual((await next).details, { answers: [{ questionIndex: 0, kind: "option", answer: "Skip" }], cancelled: false });
    assertEvents("answered");
    assert.deepEqual(errors, []);
  } finally {
    session?.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});
