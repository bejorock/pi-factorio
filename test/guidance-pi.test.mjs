import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { contentText, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import activate from "../src/index.ts";

const section = /<factorio_working_guidance>/g;
const tools = ["read", "workflow_run", "workflow_validate", "list_factorio_workflows", "subagent", "task_update", "fixture_tool"];
const registeredTips = [/Use workflow_run when/, /When a handoff helps, use subagent/, /To smoke-test a saved workflow, find it/, /Use task_update for concrete multi-step work/];
const modeStatus = "factorio-mode";
const badge = "[warning:⚡] [bold:[accent:UltraCode]]";

async function fixture(t, { customPrompt, forcedPrompt, settings, activeTools = tools } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-guidance-"));
  const agentDir = join(cwd, "agent");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const settingsManager = SettingsManager.inMemory();
  const sessionManager = SessionManager.inMemory(cwd);
  const errors = [];
  const prompts = [];
  const notices = [];
  const statuses = new Map([["fixture", "Unrelated extension status"]]);
  const toolLists = [];
  const settingsPath = join(agentDir, "factorio-settings.json");
  let session;
  t.after(async () => {
    session?.dispose();
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(cwd, { recursive: true, force: true });
  });
  if (settings !== undefined) {
    await mkdir(agentDir, { recursive: true });
    await writeFile(settingsPath, JSON.stringify(settings));
  }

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
          toolLists.push(getCurrentTools(context.messages).map(({ name }) => name));
          const last = context.messages.findLast(({ role }) => role === "user" || role === "toolResult");
          const useTool = last?.role === "user" && contentText(last.content) === "Use the fixture tool";
          const stopReason = useTool ? "toolUse" : "stop";
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason: stopReason, message: {
            role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
            usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason, content: useTool ? [{ type: "toolCall", id: "guidance-fixture-call", name: "fixture_tool", arguments: {} }] : [{ type: "text", text: "Done" }],
          } });
          stream.end();
          return stream;
        },
      });
      pi.registerTool({
        name: "fixture_tool", label: "Fixture tool", description: "Run a harmless fixture",
        parameters: { type: "object", properties: {} }, promptGuidelines: ["Another tool's guideline."],
        execute: async () => ({ content: [{ type: "text", text: "Tool result" }], details: {} }),
      });
      pi.on("before_agent_start", (event) => {
        const { sections, toolGuidelines } = event.systemPromptOptions;
        sections.fixture = "Another extension's guidance.";
        (toolGuidelines.workflow_run ??= []).push("Another extension's workflow guideline.");
        if (forcedPrompt !== undefined) return { systemPrompt: forcedPrompt };
      });
    }, activate],
  });
  await loader.reload();
  ({ session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager,
    tools: activeTools,
  }));
  await session.bindExtensions({ onError: (error) => errors.push(error), mode: "tui", uiContext: {
    notify: (message) => notices.push(message),
    theme: { fg: (color, text) => `[${color}:${text}]`, bold: (text) => `[bold:${text}]` },
    setStatus(key, text) { if (text === undefined) statuses.delete(key); else statuses.set(key, text); },
  } });
  const model = session.modelRuntime.getModel("factorio-guidance-fixture", "fixture");
  assert.ok(model);
  await session.setModel(model);
  return { session, sessionManager, prompts, errors, notices, statuses, settingsPath, toolLists };
}

test("Default keeps the normal Pi prompt and tool tips without a Factorio working brief or badge", async (t) => {
  const { session, sessionManager, prompts, errors, statuses, settingsPath } = await fixture(t);
  assert.ok(!statuses.has(modeStatus));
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
    for (const tip of registeredTips) assert.match(prompt, tip);
    assert.doesNotMatch(prompt, section);
  }
  assert.ok(!sessionManager.getBranch().some(({ type, message }) =>
    type === "message" && message.role === "system" && Object.hasOwn(message.sections ?? {}, "factorio_working_guidance")));
  assert.ok(!statuses.has(modeStatus));
  await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
  assert.deepEqual(errors, []);
});

test("/factorio-mode adds and removes only the UltraCode brief and colored badge, without changing tools or effort", async (t) => {
  const otherSettings = { modelCategories: { high: "fixture/other" }, moshiTodoCompatibility: true, permissionsEnabled: false };
  const { session, sessionManager, prompts, errors, notices, statuses, settingsPath, toolLists } = await fixture(t, { settings: otherSettings });
  const initialEffort = session.thinkingLevel;
  await session.prompt("/factorio-mode");
  assert.match(notices.at(-1), /Factorio mode: Default/);
  await session.prompt("Default prompt");
  assert.ok(toolLists[0].includes("task_update"));

  await session.prompt("/factorio-mode ultracode");
  assert.match(notices.at(-1), /UltraCode.*next turn/);
  assert.equal(statuses.get(modeStatus), badge);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), { ...otherSettings, guidanceMode: "ultracode" });
  await session.prompt("Use the fixture tool");
  assert.equal(prompts.length, 3, "the brief persists for the follow-up request without starting another turn");
  for (const prompt of prompts.slice(1)) {
    assert.equal([...prompt.matchAll(section)].length, 1);
    assert.match(prompt, /Drive approved work to a verified finish.*every agreed phase/);
    assert.match(prompt, /restart known services.*known endpoints.*designated dev targets when in scope/);
    assert.match(prompt, /subagents.*workflows.*independent review/);
    assert.match(prompt, /Apply SOLID pragmatically.*reuse proven code.*normal entry point/);
    assert.match(prompt, /Pause for unresolved decisions the user owns.*architecture, specifications, library.*business processes, or scope changes/);
    assert.match(prompt, /Respect plan-only requests, stop requests, and existing permission checks/);
    assert.equal(prompt.replace(/\n*<factorio_working_guidance>[\s\S]*?<\/factorio_working_guidance>\s*$/, "").trimEnd(), prompts[0].trimEnd());
  }

  for (const oldOrInvalid of ["off", "drive", "standard", "ultracode default"]) {
    await session.prompt(`/factorio-mode ${oldOrInvalid}`);
    assert.match(notices.at(-1), /Usage: \/factorio-mode \[default\|ultracode\]/);
  }
  assert.equal(statuses.get(modeStatus), badge);
  assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).guidanceMode, "ultracode");

  await session.prompt("/factorio-mode default");
  assert.match(notices.at(-1), /Default.*next turn/);
  assert.ok(!statuses.has(modeStatus));
  assert.equal(statuses.get("fixture"), "Unrelated extension status");
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), otherSettings);
  await session.prompt("Use the fixture tool");
  assert.equal(prompts.length, 5);
  assert.deepEqual(prompts.slice(3), [prompts[0], prompts[0]], "switching back restores the exact Default prompt, also after tools");
  const patches = sessionManager.getBranch().filter(({ type, message }) =>
    type === "message" && message.role === "system" && Object.hasOwn(message.sections ?? {}, "factorio_working_guidance"));
  assert.equal(patches.length, 2, "only activation and removal are recorded; no duplicate brief");
  assert.equal(patches[1].message.sections.factorio_working_guidance, null);
  for (const list of toolLists) assert.deepEqual(list, toolLists[0]);
  assert.equal(session.thinkingLevel, initialEffort);
  assert.deepEqual(errors, []);
});

test("saved UltraCode shows its badge at startup and preserves custom tool guidance", async (t) => {
  const { session, prompts, errors, statuses } = await fixture(t, { settings: {
    guidanceMode: "ultracode", todoGuidance: { promptSnippet: "My checklist tool", promptGuidelines: ["Keep my own Todo rule."] },
  } });
  assert.equal(statuses.get(modeStatus), badge);
  await session.prompt("Start with saved UltraCode");
  assert.equal([...prompts[0].matchAll(section)].length, 1);
  assert.match(prompts[0], /Keep my own Todo rule\./);
  assert.match(prompts[0], /task_update: My checklist tool/);
  assert.match(prompts[0], /Another extension's workflow guideline\./);
  assert.match(prompts[0], /Another tool's guideline\./);
  assert.deepEqual(errors, []);
});

test("Factorio leaves an explicit custom Pi prompt intact", async (t) => {
  const { session, prompts, errors } = await fixture(t, { customPrompt: "Explicit custom Pi prompt.", settings: { guidanceMode: "ultracode" } });
  await session.prompt("First turn");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /^Explicit custom Pi prompt\./);
  assert.doesNotMatch(prompts[0], /<factorio_working_guidance>/);
  assert.deepEqual(errors, []);
});

test("Factorio leaves a prompt forced by another extension intact", async (t) => {
  const forcedPrompt = "Exact prompt from another extension.";
  const { session, sessionManager, prompts, errors } = await fixture(t, { forcedPrompt, settings: { guidanceMode: "ultracode" } });
  await session.prompt("First turn");
  assert.deepEqual(prompts, [forcedPrompt]);
  assert.ok(!sessionManager.getBranch().some(({ type, message }) =>
    type === "message" && message.role === "system" && Object.hasOwn(message.sections ?? {}, "factorio_working_guidance")));
  assert.deepEqual(errors, []);
});
