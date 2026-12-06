import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import activate from "../src/index.ts";

const section = /<factorio_working_guidance>/g;

async function fixture(t, { customPrompt, forcedPrompt } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-guidance-"));
  const agentDir = join(cwd, "agent");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const settingsManager = SettingsManager.inMemory();
  const sessionManager = SessionManager.inMemory(cwd);
  const errors = [];
  const prompts = [];
  let session;
  t.after(async () => {
    session?.dispose();
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(cwd, { recursive: true, force: true });
  });

  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    additionalSkillPaths: [fileURLToPath(new URL("../skills/factorio-workflows", import.meta.url))],
    agentsFilesOverride: () => ({ agentsFiles: [{ path: join(cwd, "AGENTS.md"), content: "Fixture project context." }] }),
    systemPrompt: customPrompt,
    appendSystemPrompt: ["Fixture prompt addendum."],
    extensionFactories: [(pi) => {
      pi.registerProvider("factorio-guidance-fixture", {
        api: "factorio-guidance-fixture-api", baseUrl: "http://127.0.0.1", apiKey: "fixture-only",
        models: [{ id: "fixture", contextWindow: 16_000, maxTokens: 1024 }],
        streamSimple(model, context) {
          prompts.push(getCurrentSystemPrompt(context.messages));
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason: "stop", message: {
            role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
            usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop", content: [{ type: "text", text: "Done" }],
          } });
          stream.end();
          return stream;
        },
      });
      pi.on("before_agent_start", (event) => {
        event.systemPromptOptions.sections.fixture = "Another extension's guidance.";
        if (forcedPrompt !== undefined) return { systemPrompt: forcedPrompt };
      });
    }, activate],
  });
  await loader.reload();
  ({ session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager,
    tools: ["read", "workflow_run", "workflow_validate"],
  }));
  await session.bindExtensions({ onError: (error) => errors.push(error), mode: "print" });
  const model = session.modelRuntime.getModel("factorio-guidance-fixture", "fixture");
  assert.ok(model);
  await session.setModel(model);
  return { session, sessionManager, prompts, errors };
}

test("Factorio adds one working brief to the model prompt without replacing Pi or other sections", async (t) => {
  const { session, sessionManager, prompts, errors } = await fixture(t);
  await session.prompt("First turn");
  await session.prompt("Second turn");
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.match(prompt, /^You are a coding assistant running inside pi, a coding agent harness\./);
    assert.match(prompt, /extensions \(docs\/extensions\.md, examples\/extensions\/\)/);
    assert.match(prompt, /Main documentation: .*README\.md/);
    assert.match(prompt, /Fixture prompt addendum\./);
    assert.match(prompt, /Fixture project context\./);
    assert.match(prompt, /Another extension's guidance\./);
    assert.match(prompt, /<name>factorio-workflows<\/name>/);
    assert.match(prompt, /Use workflow_run when a script helps coordinate work/);
    assert.equal([...prompt.matchAll(section)].length, 1);
    assert.match(prompt, /When asked to discuss, review, or plan, stay within that scope\./);
    assert.match(prompt, /Use a check that would catch a wrong result/);
  }
  const patches = sessionManager.getBranch().filter(({ type, message }) =>
    type === "message" && message.role === "system" && Object.hasOwn(message.sections ?? {}, "factorio_working_guidance"));
  assert.equal(patches.length, 1, "unchanged guidance is not re-added on later turns");
  assert.deepEqual(errors, []);
});

test("Factorio leaves an explicit custom Pi prompt intact", async (t) => {
  const { session, prompts, errors } = await fixture(t, { customPrompt: "Explicit custom Pi prompt." });
  await session.prompt("First turn");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /^Explicit custom Pi prompt\./);
  assert.doesNotMatch(prompts[0], /<factorio_working_guidance>/);
  assert.deepEqual(errors, []);
});

test("Factorio leaves a prompt forced by another extension intact", async (t) => {
  const forcedPrompt = "Exact prompt from another extension.";
  const { session, sessionManager, prompts, errors } = await fixture(t, { forcedPrompt });
  await session.prompt("First turn");
  assert.deepEqual(prompts, [forcedPrompt]);
  assert.ok(!sessionManager.getBranch().some(({ type, message }) =>
    type === "message" && message.role === "system" && Object.hasOwn(message.sections ?? {}, "factorio_working_guidance")));
  assert.deepEqual(errors, []);
});
