import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const questions = [
  { id: "tests", label: "Tests", prompt: "Run the tests?", options: [{ label: "Run" }, { label: "Skip" }] },
  { id: "notes", label: "Notes", prompt: "Write a note?", options: [{ label: "Yes" }, { label: "No" }] },
];

test("Pi loads the migrated Ask tool from the package and handles RPC replies in order", { timeout: 10000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-ask-pi-"));
  let session;
  try {
    const settingsManager = SettingsManager.inMemory();
    const agentDir = join(cwd, "agent");
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true,
      additionalExtensionPaths: [process.env.FACTORIO_TEST_PACKAGE ?? fileURLToPath(new URL("../", import.meta.url))],
    });
    await resourceLoader.reload();
    ({ session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd) }));
    let dismissSecond = false;
    const titles = [];
    await session.bindExtensions({
      mode: "rpc",
      uiContext: { select: async (title, choices) => {
        titles.push(title);
        return dismissSecond && title.startsWith(questions[1].prompt) ? undefined : choices[1];
      } },
    });
    const tool = session.extensionRunner.getToolDefinition("questionnaire");
    assert.ok(tool, "Pi loaded questionnaire from the manifest");
    assert.ok(session.getActiveToolNames().includes("questionnaire"));
    assert.equal(session.extensionRunner.getToolDefinition("ask"), undefined);
    const execute = (id) => tool.execute(id, { questions }, undefined, undefined, session.extensionRunner.createToolContext(id, undefined));
    assert.deepEqual((await execute("choose")).details, { answers: [
      { questionIndex: 0, kind: "option", answer: "Skip" }, { questionIndex: 1, kind: "option", answer: "No" },
    ], cancelled: false });
    assert.deepEqual(titles.splice(0), ["Run the tests? (1/2)", "Write a note? (2/2)"]);
    dismissSecond = true;
    assert.deepEqual((await execute("dismiss")).details, { answers: [], cancelled: true });
  } finally {
    session?.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});
