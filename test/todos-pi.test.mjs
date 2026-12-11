import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import piFactorio from "../src/index.ts";
import { todoEvents } from "../src/features/todos/events.ts";
import { registerTodos } from "../src/features/todos/index.ts";
import { TODO_ENTRY } from "../src/features/todos/state.ts";

const empty = { content: [{ type: "text", text: "Done" }], details: {} };

test("a real Pi nested Todo call commits on its branch and notifies a separate extension", { timeout: 15_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-todos-pi-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const errors = [];
  const calls = [];
  let nextCall = 0;
  async function open(manager) {
    const agentDir = join(cwd, "config");
    const settingsManager = SettingsManager.inMemory();
    const reports = [];
    let args = {};
    const resources = new DefaultResourceLoader({ cwd, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
      extensionFactories: [registerTodos, (pi) => {
        pi.events.on(todoEvents.reset, (event) => reports.push(["reset", event]));
        pi.events.on(todoEvents.snapshot, (event) => reports.push(["snapshot", event]));
        pi.events.on(todoEvents.changed, (event) => {
          reports.push(["changed", event]);
          pi.events.emit(todoEvents.request, { version: 1, requestId: "after-change", sessionId: event.sessionId });
        });
        pi.registerTool({ name: "todo_fixture", label: "Todo fixture", description: "Call Todo inside another Pi tool", parameters: Type.Object({}),
          async execute(_id, _params, _signal, _update, ctx) {
            calls.push(await ctx.executeTool("task_update", args));
            return empty;
          },
        });
        pi.registerProvider("todo-fixture", {
          api: "todo-fixture-api", apiKey: "fixture", baseUrl: "http://127.0.0.1",
          models: [{ id: "fixture", contextWindow: 16_000, maxTokens: 1024 }],
          streamSimple(model, context) {
            const stream = createAssistantMessageEventStream();
            const reply = context.messages.at(-1).role === "toolResult";
            const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
              usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
              content: reply ? [{ type: "text", text: "Done" }] : [{ type: "toolCall", id: `todo_${++nextCall}`, name: "todo_fixture", arguments: {} }],
              stopReason: reply ? "stop" : "toolUse" };
            stream.push({ type: "done", reason: message.stopReason, message });
            stream.end();
            return stream;
          },
        });
      }],
    });
    await resources.reload();
    const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: resources, sessionManager: manager, tools: ["todo_fixture", "task_update"] });
    const close = () => session.dispose();
    t.after(close);
    await session.bindExtensions({ onError: (error) => errors.push(error), mode: "rpc" });
    await session.setModel(session.modelRuntime.getModel("todo-fixture", "fixture"));
    return { session, reports, close, async invoke(input) {
      args = input;
      await session.prompt(`Test Todo ${input.action}`);
      assert.equal(calls.at(-1).isError, false, JSON.stringify(calls.at(-1)));
      return calls.at(-1).result.details;
    } };
  }

  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  const original = await open(manager);
  const first = await original.invoke({ action: "create", subject: "First branch task", description: "PRIVATE DETAIL" });
  assert.equal(first.tasks[0].id, 1);
  const largeDescription = "x".repeat(520 * 1024);
  assert.equal(original.reports.find(([kind]) => kind === "snapshot")[1].revision, first.revision);
  assert.doesNotMatch(JSON.stringify(original.reports), /PRIVATE DETAIL/);
  const base = manager.getLeafId();
  await original.invoke({ action: "create", subject: "Abandoned branch task" });
  assert.equal(manager.getBranch().filter((row) => row.customType === TODO_ENTRY).length, 2);
  const movement = await original.session.navigateTree(base, { summarize: false });
  assert.equal(movement.cancelled, false);
  const reset = original.reports.filter(([kind]) => kind === "reset").at(-1)[1];
  assert.equal(reset.reason, "session_tree");
  assert.equal(reset.revision, first.revision);
  const alternate = await original.invoke({ action: "create", subject: "Active branch task", description: largeDescription });
  assert.equal(alternate.tasks[0].id, 2);
  assert.equal(original.session.messages.filter(({ role, toolName }) => role === "toolResult" && toolName === "task_update").length, 0);
  const path = manager.getSessionFile();
  original.close();

  const reopened = await open(SessionManager.open(path));
  const restored = await reopened.invoke({ action: "list" });
  assert.deepEqual(restored.tasks.map(({ subject }) => subject), ["First branch task", "Active branch task"]);
  assert.equal(restored.revision, alternate.revision);
  assert.deepEqual(restored.readiness, [{ id: 1, state: "ready", waitingOn: [] }, { id: 2, state: "ready", waitingOn: [] }]);
  assert.equal(restored.tasks[1].description, largeDescription);
  assert.equal(reopened.reports.find(([kind]) => kind === "reset")[1].revision, alternate.revision);
  assert.deepEqual(reopened.reports.filter(([kind]) => kind === "changed"), []);
  const mixed = await reopened.invoke({ action: "create", tasks: [{ subject: "Plain task" }, '{"subject":"Encoded task","blockedBy":[1]}'] });
  assert.deepEqual(mixed.tasks.map(({ subject }) => subject), ["Plain task", "Encoded task"]);
  assert.deepEqual(mixed.tasks.at(-1).blockedBy, [1]);
  assert.deepEqual(errors, []);
});

test("Moshi checklist projection changes at reload while the canonical tool and Todo state stay the same", { timeout: 15_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-todos-moshi-pi-"));
  const agentDir = join(cwd, "config");
  await mkdir(agentDir);
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    await rm(cwd, { recursive: true, force: true });
  });
  const settingsManager = SettingsManager.inMemory();
  let action = { name: "task_update", arguments: { action: "create", subject: "First checklist item", description: "PRIVATE DESCRIPTION" } };
  let callId = 0;
  let declared = [];
  const resources = new DefaultResourceLoader({ cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [piFactorio, (pi) => {
      pi.registerProvider("todo-fixture", {
        api: "todo-fixture-api", apiKey: "fixture", baseUrl: "http://127.0.0.1",
        models: [{ id: "fixture", contextWindow: 16_000, maxTokens: 1024 }],
        streamSimple(model, context) {
          declared = getCurrentTools(context.messages).map(({ name }) => name);
          const stream = createAssistantMessageEventStream();
          const reply = context.messages.at(-1).role === "toolResult";
          const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
            usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
            content: reply ? [{ type: "text", text: "Done" }] : [{ type: "toolCall", id: `call_${++callId}`, ...action }],
            stopReason: reply ? "stop" : "toolUse" };
          stream.push({ type: "done", reason: message.stopReason, message });
          stream.end();
          return stream;
        },
      });
    }],
  });
  await resources.reload();
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: resources, sessionManager: manager });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ onError: (error) => errors.push(error), mode: "rpc" });
  const setModel = () => session.setModel(session.modelRuntime.getModel("todo-fixture", "fixture"));
  await setModel();
  const names = () => {
    assert.ok(!session.getAllTools().some(({ name }) => name === "todo"));
    assert.ok(session.getActiveToolNames().includes("task_update"));
    assert.ok(session.getCallableToolNames().includes("task_update"));
  };
  const result = () => session.messages.findLast(({ role }) => role === "toolResult");
  const file = join(agentDir, "factorio-settings.json");
  names();
  await session.prompt("Create one task with the regular Todo tool");
  assert.equal(result().isError, false);
  assert.doesNotMatch(await readFile(manager.getSessionFile(), "utf8"), /pi-tasks:event/);
  await writeFile(file, JSON.stringify({ moshiTodoCompatibility: true }));
  await session.reload();
  await setModel();
  names();
  action = { name: "task_update", arguments: { action: "update", id: 1, status: "in_progress" } };
  await session.prompt("Activate the existing task with Moshi compatibility");
  assert.ok(declared.includes("task_update") && !declared.includes("todo") && declared.includes("questionnaire") && !declared.includes("ask"), JSON.stringify(declared));
  assert.equal(result().isError, false);
  assert.equal(result().toolName, "task_update");
  const rows = (await readFile(manager.getSessionFile(), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const index = rows.findIndex(({ customType }) => customType === "pi-tasks:event");
  assert.ok(index > 0);
  assert.equal(rows[index - 1].customType, TODO_ENTRY);
  assert.equal(rows[index + 1].message?.toolName, "task_update");
  const snapshot = rows[index].data;
  assert.deepEqual(snapshot.state.tasks["factorio-todo"].planSteps, [{ id: "factorio-todo:s1", text: "First checklist item", status: "active" }]);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE|readiness/);
  action = { name: "task_update", arguments: { action: "list" } };
  await session.prompt("Read readiness through the Moshi-compatible tool");
  assert.equal(result().isError, false);
  assert.match(result().content[0].text, /In progress:\n\[in_progress\] #1 First checklist item/);
  assert.deepEqual(result().details.readiness, [{ id: 1, state: "in_progress", waitingOn: [] }]);
  await writeFile(file, "{}");
  await session.reload();
  names();
  await setModel();
  action = { name: "task_update", arguments: { action: "update", id: 1, status: "deleted" } };
  await session.prompt("Try the removed status update");
  assert.ok(result().isError);
  assert.match(result().content[0].text, /Use action: delete/);
  action = { name: "task_update", arguments: { action: "delete", id: 1 } };
  await session.prompt("Delete the task explicitly");
  assert.equal(result().isError, false);
  const latest = (await readFile(manager.getSessionFile(), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(latest.findLast(({ customType }) => customType === TODO_ENTRY).data.tasks[0].status, "deleted");
  assert.equal(latest.filter(({ customType }) => customType === "pi-tasks:event").length, 2, "disabling projection keeps prior snapshots but emits no new one");
  assert.deepEqual(errors, []);
});
