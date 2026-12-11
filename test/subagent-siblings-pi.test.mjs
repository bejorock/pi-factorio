import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { registerSubagents } from "../src/features/subagents/index.ts";

test("Pi's model can issue six sibling subagent calls; each succeeds and at most four children run", { timeout: 15_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-sibling-pi-"));
  let session;
  t.after(async () => { session?.dispose(); await rm(cwd, { recursive: true, force: true }); });
  const agents = join(cwd, ".pi", "extensions", "pi-factorio", "agents");
  await mkdir(agents, { recursive: true });
  await writeFile(join(agents, "worker.md"), "---\nname: worker\ndescription: Worker fixture\ntools: []\nallowOverride: false\ndefaultContext: fresh\n---\nReturn the task.\n");
  const agentDir = join(cwd, "agent");
  const settingsManager = SettingsManager.inMemory();
  settingsManager.setProjectTrusted(true);
  const firstFour = Promise.withResolvers();
  const release = Promise.withResolvers();
  const plans = Array.from({ length: 6 }, (_, index) => ({ type: "toolCall", id: `sibling_${index}`, name: "subagent",
    arguments: { tasks: [{ agent: "worker", task: `Worker ${index}` }] } }));
  let launched = 0;
  let live = 0;
  let peak = 0;
  let declarations;
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
    extensionFactories: [(pi) => {
      registerSubagents(pi, async ({ task, signal }) => {
        peak = Math.max(peak, ++live);
        if (++launched === 4) firstFour.resolve();
        try { await release.promise; signal.throwIfAborted(); }
        finally { live--; }
        return { status: "completed", text: task };
      });
      pi.registerProvider("factorio-siblings-fixture", { api: "factorio-siblings-api", apiKey: "fixture-only", baseUrl: "http://127.0.0.1", models: [{ id: "local", contextWindow: 16_000, maxTokens: 1024 }],
        streamSimple(model, context) {
          declarations ??= getCurrentTools(context.messages);
          const call = !context.messages.some(({ role }) => role === "toolResult");
          const reason = call ? "toolUse" : "stop";
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason, message: { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
            stopReason: reason, usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            content: call ? plans : [{ type: "text", text: "Done" }],
          } });
          stream.end();
          return stream;
        },
      });
    }],
  });
  await loader.reload();
  ({ session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd) }));
  const errors = [];
  await session.bindExtensions({ mode: "print", onError: (e) => errors.push(e) });
  await session.setModel(session.modelRuntime.getModel("factorio-siblings-fixture", "local"));
  const prompt = session.prompt("Run independent jobs");
  try {
    await Promise.race([firstFour.promise, prompt.then(() => assert.fail("Pi settled before admitting the sibling jobs"))]);
    assert.equal(launched, 4);
    assert.equal(peak, 4);
  } finally { release.resolve(); await prompt; }
  assert.equal(launched, 6);
  assert.equal(peak, 4);
  assert.equal(declarations.some(({ name }) => name === "subagent_run"), false);
  assert.deepEqual(declarations.find(({ name }) => name === "subagent").parameters.required, ["tasks"]);
  const results = session.messages.filter(({ role }) => role === "toolResult");
  assert.deepEqual(results.map((r) => [r.toolCallId, r.isError, r.content[0].text]), plans.map(({ id }, index) => [id, false, `Worker ${index}`]));
  assert.deepEqual(errors, []);
});
