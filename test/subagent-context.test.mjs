import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { summarizeParentContext } from "../src/features/subagents/context.ts";

function harness(sessionManager, response = "A concise handoff") {
  const inputs = [];
  const ctx = {
    sessionManager,
    model: { maxTokens: 16_384 },
    modelRegistry: {
      streamSimple(_model, context, options) {
        inputs.push({ context, options });
        return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: response }] }) };
      },
    },
  };
  return { ctx, inputs };
}

const userMessage = (content) => ({ role: "user", content, timestamp: Date.now() });
const summaryPrompt = ({ messages }) => {
  const { content } = messages.find(({ role }) => role === "user");
  return typeof content === "string" ? content : content[0].text;
};

test("fork summarizes the active projection and honors omitted and replaced text", async () => {
  const manager = SessionManager.inMemory();
  const root = manager.appendMessage(userMessage("old raw context"));
  manager.appendCompaction("existing compaction checkpoint", null, 10);
  const omitted = manager.appendMessage(userMessage("omitted private text"));
  const changed = manager.appendMessage(userMessage("original private text"));
  manager.appendContextEdit(omitted, null);
  const leaf = manager.appendContextEdit(changed, { content: "edited conversation text" });
  manager.branch(root);
  manager.appendMessage(userMessage("unrelated branch text"));
  manager.branch(leaf);
  manager.appendMessage(userMessage([
    { type: "text", text: "current task" }, { type: "image", data: "image payload", mimeType: "image/png" },
  ]));
  const { ctx, inputs } = harness(manager);
  assert.equal(await summarizeParentContext(ctx, new AbortController().signal), "A concise handoff");
  assert.equal(inputs.length, 1);
  const { context, options } = inputs[0];
  const prompt = summaryPrompt(context);
  assert.match(prompt, /existing compaction checkpoint[\s\S]*edited conversation text[\s\S]*current task/);
  assert.doesNotMatch(prompt, /old raw context|omitted private|original private|unrelated branch|image payload/);
  assert.equal(options.maxTokens, 4_096);
  assert.equal(options.cacheRetention, "none");
});

test("fork bounds model input and handoff text and skips empty or aborted sessions", async () => {
  const manager = SessionManager.inMemory();
  const { ctx, inputs } = harness(manager, "s".repeat(9_000));
  const controller = new AbortController();
  assert.equal(await summarizeParentContext(ctx, controller.signal), undefined);
  assert.equal(inputs.length, 0);
  manager.appendMessage(userMessage("too old to include"));
  for (let i = 0; i < 70; i++) manager.appendMessage(userMessage("x".repeat(8_000)));
  const result = await summarizeParentContext(ctx, controller.signal);
  assert.match(result, /^s{8000}\n\[Parent summary truncated\]$/);
  const prompt = summaryPrompt(inputs[0].context);
  assert.ok((prompt.match(/x/g) ?? []).length < 16_050);
  assert.doesNotMatch(prompt, /too old to include/);
  controller.abort();
  await assert.rejects(summarizeParentContext(ctx, controller.signal), { name: "AbortError" });
  assert.equal(inputs.length, 1);
});
