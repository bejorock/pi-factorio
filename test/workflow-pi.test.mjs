import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerAsk } from "../src/features/ask/index.ts";
import { registerSubagents } from "../src/features/subagents/index.ts";
import { createRunner } from "../src/features/subagents/runner.ts";
import { registerWorkflows } from "../src/features/workflow/index.ts";
import { listWorkflowRuns, openJournal } from "../src/features/workflow/journal.ts";
import { createPiToolDispatcher, PiToolActivityError } from "../src/features/workflow/pi-tools.ts";
import { runWorkflow } from "../src/features/workflow/engine.ts";
import activate from "../src/index.ts";

const workspaceJournalPath = (cwd, id) => join(cwd, ".pi", "extensions", "pi-factorio", "runs", "workflows", id, "journal.jsonl");
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
let testAgentDir;
before(async () => { process.env.PI_CODING_AGENT_DIR = testAgentDir = await mkdtemp(join(tmpdir(), "factorio-workflow-config-")); });
after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  if (testAgentDir) await rm(testAgentDir, { recursive: true, force: true });
});

// These tests manufacture the durable prefix that a stopped process would leave.
// Stage both copies; a Pi transcript rollback alone must never authorize replay.
async function stageWorkspaceCheckpoint(cwd, id, callerFile) {
  const source = await readFile(callerFile, "utf8");
  const rows = source.trimEnd().split("\n").map(JSON.parse)
    .filter((row) => row.customType === "factorio.workflow.v1" && row.data?.id === id)
    .map((row) => JSON.stringify(row.data));
  assert.ok(rows.length);
  await writeFile(workspaceJournalPath(cwd, id), `${rows.join("\n")}\n`);
}

const workflow = {
  run: ({ tool, input }, { dispatch, signal }) => runWorkflow((_args, { activity }) => activity(tool, input), {}, { dispatch, signal }),
};

const noDialogs = {
  setWidget() {},
  select: () => assert.fail("workflow must not ask for approval"),
  custom: () => assert.fail("workflow must not require source review"),
};

async function startSession(t, configure, { call, prepare, uiContext, tools, createSessionManager, directory } = {}) {
  const cwd = directory ?? await mkdtemp(join(tmpdir(), "factorio-workflow-pi-"));
  const settingsManager = SettingsManager.inMemory();
  const agentDir = join(cwd, "config");
  const errors = [];
  let session;
  t.after(async () => {
    session?.dispose();
    if (!directory) await rm(cwd, { recursive: true, force: true });
  });
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [(pi) => {
      pi.registerProvider("workflow-fixture", {
        api: "workflow-fixture-api", apiKey: "fixture-only", baseUrl: "http://127.0.0.1",
        models: [{ id: "fixture", contextWindow: 16_000, maxTokens: 1024 }],
        streamSimple(model, context) {
          const stream = createAssistantMessageEventStream();
          const reply = context.messages.at(-1).role === "toolResult";
          const message = {
            role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
            usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
            content: reply ? [{ type: "text", text: "Done" }] : [{ type: "toolCall", id: "workflow_call", name: "workflow_fixture", arguments: {}, ...call }],
            stopReason: reply ? "stop" : "toolUse",
          };
          stream.push({ type: "done", reason: message.stopReason, message });
          stream.end();
          return stream;
        },
      });
      configure(pi);
    }],
  });
  await writeFile(join(cwd, "fixture.txt"), "PI READ RESULT\n");
  await prepare?.(cwd);
  await loader.reload();
  ({ session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader: loader,
    sessionManager: await createSessionManager?.(cwd) ?? SessionManager.inMemory(cwd), tools: tools ?? ["read", call?.name ?? "workflow_fixture", "fixture_slow"],
  }));
  await session.bindExtensions({ onError: (error) => errors.push(error), uiContext, mode: uiContext ? "tui" : "print" });
  const model = session.modelRuntime.getModel("workflow-fixture", "fixture");
  assert.ok(model, "the in-memory provider registered");
  await session.setModel(model);
  return { session, errors };
}

function registerWorkflowFixture(pi, execute) {
  pi.registerTool({
    name: "workflow_fixture", label: "Workflow fixture", description: "Run a fixed test script", parameters: Type.Object({}),
    execute,
  });
}

const emptyResult = { content: [{ type: "text", text: "Fixture finished" }], details: {} };

test("Pi shows delegation and workflow guidance for active tools only", async (t) => {
  const { session, errors } = await startSession(t, (pi) => {
    registerSubagents(pi);
    registerWorkflows(pi);
  }, { tools: ["read", "list_agents", "subagent", "workflow_run", "workflow_validate"] });
  assert.match(session.systemPrompt, /Delegate one focused job or a parallel batch to configured subagents/);
  assert.match(session.systemPrompt, /Use workflow_run when a script helps coordinate work or combine results/);

  session.setActiveToolsByName(["read", "workflow_run", "workflow_validate"]);
  assert.doesNotMatch(session.systemPrompt, /Delegate one focused job or a parallel batch to configured subagents/);
  assert.match(session.systemPrompt, /Use workflow_run when/);

  session.setActiveToolsByName(["read", "list_agents", "subagent"]);
  assert.match(session.systemPrompt, /Delegate one focused job or a parallel batch to configured subagents/);
  assert.doesNotMatch(session.systemPrompt, /Use workflow_run when/);
  assert.deepEqual(errors, []);
});

test("the saved launcher needs no approval and uses the nested tool policy", { timeout: 10_000 }, async (t) => {
  const checks = [];
  const updates = [];
  const { session, errors } = await startSession(t, (pi) => {
    activate(pi);
    pi.on("tool_call", (event) => {
      if (event.toolName === "read") {
        checks.push([event.parentToolCallId, event.input.path]);
        if (event.input.path === "blocked.txt") return new Promise((resolve) => setTimeout(() => resolve({ block: true, reason: "Nested policy blocked this read" }), 250));
      }
    });
  }, {
    call: { name: "workflow_run", arguments: { name: "review", args: { path: "fixture.txt" } } },
    async prepare(cwd) {
      const dir = join(cwd, ".pi", "extensions", "pi-factorio", "workflows");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "review.js"), `export const meta = { name: "review", description: "Read a fixture", phases: ["Read", "Check", "Unused"] };
phase("Read");
const result = await tools.read({ path: args.path });
phase("Check");
try { await tools.read({ path: "blocked.txt" }); } catch (error) { return result.content[0].text + error.message; }
throw new Error("Expected a policy block");`);
    },
    uiContext: noDialogs,
  });
  const latestResult = () => session.messages.filter(({ role }) => role === "toolResult").at(-1);
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "tool_execution_update" && event.toolName === "workflow_run") updates.push(event.partialResult.details.card);
  });
  t.after(unsubscribe);
  await session.prompt("Run saved workflow review");
  assert.equal(latestResult().toolName, "workflow_run");
  assert.match(latestResult().content[0].text, /PI READ RESULT/);
  assert.match(latestResult().content[0].text, /Nested policy blocked this read/);
  assert.deepEqual(checks, [["workflow_call", "fixture.txt"], ["workflow_call", "blocked.txt"]]);
  const card = latestResult().details.card;
  assert.equal(card.title, "review");
  assert.equal(card.status, "completed");
  assert.deepEqual(card.rows, [{ label: "Read", status: "visited" }, { label: "Check", status: "visited" }, { label: "Unused", status: "skipped" }]);
  assert.ok(updates.some((update) => update.phase === "Check" && update.status === "running"));
  assert.ok(updates.every((update) => update.runId === card.runId));
  assert.deepEqual(errors, []);
});

test("an inline workflow honors real Pi nested policy without source review", { timeout: 15_000 }, async (t) => {
  const seen = [];
  const source = `export const meta = { name: "inline", description: "Read fixture", isolated: true, tools: ["read"], phases: ["Read"] };
phase("Read");
const result = await tools.read({ path: args.path });
try { await tools.read({ path: "blocked.txt" }); } catch (error) {
  return result.content[0].text + error.message + ":" + typeof process;
}
throw new Error("Expected the policy to block the read");`;
  const { session, errors } = await startSession(t, (pi) => {
    activate(pi);
    pi.on("tool_call", ({ toolName, parentToolCallId, input }) => {
      if (toolName !== "read") return;
      seen.push([parentToolCallId, input.path]);
      if (input.path === "blocked.txt") return { block: true, reason: "Blocked by Pi policy" };
    });
  }, {
    call: { name: "workflow_run", arguments: { source, args: { path: "fixture.txt" } } },
    uiContext: noDialogs,
  });
  const latest = () => session.messages.filter(({ role }) => role === "toolResult").at(-1);
  await session.prompt("Run an inline read workflow");
  assert.equal(latest().toolName, "workflow_run");
  assert.equal(latest().details.status, "completed");
  assert.ok(latest().details.draftId);
  assert.match(latest().content[0].text, new RegExp(`Run ID: ${latest().details.runId} \\(factorio_workflow_status\\)`));
  assert.match(latest().content[0].text, new RegExp(`Draft ID \\(workflow_save only\\): ${latest().details.draftId}`));
  assert.notEqual(latest().details.runId, latest().details.draftId);
  assert.match(latest().content[0].text, /PI READ RESULT\s+Pi tool "read" failed: Blocked by Pi policy:undefined/);
  assert.deepEqual(seen, [["workflow_call", "fixture.txt"], ["workflow_call", "blocked.txt"]]);
  assert.deepEqual(errors, []);
});

test("a reopened Pi session resumes a checkpoint without repeating Bash side effects", { timeout: 10_000 }, async (t) => {
  const source = `export const meta = { name: "recover", description: "Recover a check", recoverable: true, tools: ["bash"] };
const first = await tools.bash({ command: "printf FIRST" });
const second = await tools.bash({ command: "printf SECOND" });
return first.content[0].text + " / " + second.content[0].text;`;
  const call = { name: "workflow_resume", arguments: { name: "recover" } };
  const dispatched = [];
  let runId;
  const { session, errors } = await startSession(t, (pi) => {
    activate(pi);
    pi.on("tool_call", ({ toolName, input }) => {
      if (toolName === "bash") dispatched.push(input.command);
    });
  }, {
    call, tools: ["workflow_resume", "bash"],
    async prepare(cwd) {
      const dir = join(cwd, ".pi", "extensions", "pi-factorio", "workflows");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "recover.js"), source);
    },
    async createSessionManager(cwd) {
      const manager = SessionManager.create(cwd, cwd);
      manager.appendMessage({ role: "user", content: "Previous run", timestamp: Date.now() });
      const run = openJournal({ appendEntry: (...a) => manager.appendCustomEntry(...a) }, { sessionManager: manager }, "recover", source, undefined, true);
      // Seed a durable checkpoint as if the previous Pi exited between activities.
      await run.dispatch(() => ({ content: [{ type: "text", text: "RECORDED FIRST" }] }))({ sequence: 1, name: "bash", input: { command: "printf FIRST" } }, new AbortController().signal);
      run.release();
      runId = run.id;
      const reopened = SessionManager.open(manager.getSessionFile());
      assert.equal(listWorkflowRuns({ sessionManager: reopened })[0].status, "interrupted");
      return reopened;
    },
  });
  call.arguments.runId = runId;
  await session.prompt("Resume the interrupted workflow using its run ID");
  const result = session.messages.filter(({ role }) => role === "toolResult").at(-1);
  assert.match(result.content[0].text, /RECORDED FIRST \/ SECOND/);
  assert.equal(result.details.resumed, true);
  assert.equal(result.details.runId, runId);
  assert.deepEqual(dispatched, ["printf SECOND"]);
  assert.deepEqual(errors, []);
});

test("a recoverable inline draft resumes by ID in a reopened Pi session", { timeout: 15_000 }, async (t) => {
  const source = `export const meta = { name: "inline-recovery", description: "Two reads", isolated: true, recoverable: true, tools: ["read"] };
const first = await tools.read({ path: args.first });
const second = await tools.read({ path: args.second });
return first.content[0].text.trim() + " / " + second.content[0].text.trim();`;
  const args = { first: "before.txt", second: "fixture.txt" };
  const directory = await mkdtemp(join(tmpdir(), "factorio-inline-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let manager, runId, interruptedFile, unknownFile;
  const seen = [];
  const configure = (pi) => {
    activate(pi);
    pi.on("tool_call", async ({ toolName, input }) => {
      if (toolName !== "read") return;
      seen.push(input.path);
      if (interruptedFile || input.path !== args.second) return;
      // Snapshot the actual durable journal just before the second read. At
      // this hook its start is already recorded, so omit only that final start.
      interruptedFile = join(directory, "interrupted.jsonl");
      const lines = (await readFile(manager.getSessionFile(), "utf8")).trimEnd().split("\n");
      const entries = lines.map(JSON.parse);
      const start = entries.find((e) => e.customType === "factorio.workflow.v1" && e.data.kind === "start");
      assert.deepEqual(start.data.inline, { source, argsJson: JSON.stringify(args), cwd: directory });
      runId = start.data.id;
      const boundary = entries.findIndex((e) => e.customType === "factorio.workflow.v1" && e.data.kind === "activity" && e.data.sequence === 2);
      assert.ok(boundary > 0);
      await writeFile(interruptedFile, `${lines.slice(0, boundary).join("\n")}\n`);
      unknownFile = join(directory, "unknown.jsonl");
      await writeFile(unknownFile, `${lines.slice(0, boundary + 1).join("\n")}\n`);
    });
  };
  const first = await startSession(t, configure, {
    directory, call: { name: "workflow_run", arguments: { source, args } },
    async prepare(cwd) { await writeFile(join(cwd, "before.txt"), "CONFIRMED BEFORE\n"); },
    createSessionManager: (cwd) => manager = SessionManager.create(cwd, cwd),
    uiContext: noDialogs,
  });
  await first.session.prompt("Run this recoverable inline workflow.");
  const latest = (s) => s.messages.filter(({ role }) => role === "toolResult").at(-1);
  assert.equal(latest(first.session).details.status, "completed", latest(first.session).content[0].text);
  assert.deepEqual(first.errors, []);
  await writeFile(join(directory, "before.txt"), "CHANGED SINCE FIRST READ\n");
  const call = { name: "workflow_resume", arguments: { runId, args: { first: "changed" } } };
  const reopened = await startSession(t, configure, {
    directory, call, createSessionManager: () => SessionManager.open(interruptedFile),
  });
  await reopened.session.prompt("Try overriding the recorded input.");
  assert.match(latest(reopened.session).content[0].text, /only runId/);
  delete call.arguments.args;
  await reopened.session.prompt("Try a Pi transcript that is behind the workspace journal.");
  assert.match(latest(reopened.session).content[0].text, /workspace workflow journal and Pi branch disagree/);
  assert.deepEqual(seen, ["before.txt", "fixture.txt"]);
  await stageWorkspaceCheckpoint(directory, runId, interruptedFile);
  await reopened.session.prompt("Resume the inline draft by its run ID.");
  const result = latest(reopened.session);
  assert.equal(result.details.status, "completed", result.content[0].text);
  assert.equal(result.details.resumed, true);
  assert.equal(result.details.runId, runId);
  assert.match(result.content[0].text, /CONFIRMED BEFORE \/ PI READ RESULT/);
  assert.deepEqual(seen, ["before.txt", "fixture.txt", "fixture.txt"]);
  assert.deepEqual(reopened.errors, []);
  await stageWorkspaceCheckpoint(directory, runId, unknownFile);
  const unknown = await startSession(t, configure, {
    directory, call, createSessionManager: () => SessionManager.open(unknownFile),
    uiContext: { async select() { assert.fail("unknown checkpoint must not ask for approval"); } },
  });
  await unknown.session.prompt("Resume the inline draft whose second read outcome was not confirmed.");
  assert.match(latest(unknown.session).content[0].text, /Outcome unknown for read #2/);
  assert.deepEqual(seen, ["before.txt", "fixture.txt", "fixture.txt"]);
  assert.deepEqual(unknown.errors, []);
});

test("workflow state resumes historical reads without prompts", { timeout: 20_000 }, async (t) => {
  const source = `export const meta = { name: "state", description: "Run state", recoverable: true, tools: ["workflow_state", "read"] };
const original = await tools.workflow_state({ op: "set", key: "step", value: "OLD VALUE", expectedRevision: null });
const historical = await tools.workflow_state({ op: "get", key: "step" });
const latest = await tools.workflow_state({ op: "set", key: "step", value: "NEW VALUE" });
await tools.read({ path: "fixture.txt" });
return [original.revision, historical.value, latest.revision];`;
  const directory = await mkdtemp(join(tmpdir(), "factorio-state-pi-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateDir = join(directory, ".pi", "extensions", "pi-factorio", "workflows");
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "state.js"), source);
  let manager, originalId;
  const snapshot = [];
  const configure = (pi) => {
    activate(pi);
    pi.on("tool_call", async ({ toolName }) => {
      if (toolName !== "read" || snapshot.length) return;
      const all = (await readFile(manager.getSessionFile(), "utf8")).trimEnd().split("\n");
      const activity = (line, kind, sequence) => {
        const entry = JSON.parse(line);
        return entry.customType === "factorio.workflow.v1" && entry.data.kind === kind && entry.data.sequence === sequence;
      };
      originalId = JSON.parse(all.find((line) => JSON.parse(line).data?.kind === "start")).data.id;
      const boundary = all.findIndex((line) => activity(line, "settled", 3));
      assert.ok(boundary > 0);
      snapshot.push(...all.slice(0, boundary));
      assert.ok(snapshot.every((line) => !line.includes("OLD VALUE") && !line.includes("NEW VALUE")));
    });
  };
  const call = { name: "workflow_run", arguments: { name: "state" } };
  const uiContext = noDialogs;
  const tools = ["workflow_run", "workflow_resume", "read"];
  const first = await startSession(t, configure, { directory, tools, call, uiContext,
    createSessionManager: (cwd) => manager = SessionManager.create(cwd, cwd) });
  const result = (s) => s.messages.filter(({ role }) => role === "toolResult").at(-1);
  await first.session.prompt("Run state.");
  assert.equal(result(first.session).details.status, "completed", result(first.session).content[0].text);
  assert.deepEqual(first.errors, []);
  const file = manager.getSessionFile();
  first.session.dispose();
  await writeFile(file, `${snapshot.join("\n")}\n`);
  await stageWorkspaceCheckpoint(directory, originalId, file);
  call.name = "workflow_resume";
  call.arguments = { name: "state", runId: originalId };
  const resumed = await startSession(t, configure, { directory, tools, call, uiContext,
    createSessionManager: () => SessionManager.open(file) });
  await resumed.session.prompt("Resume state.");
  assert.equal(result(resumed.session).details.status, "completed", result(resumed.session).content[0].text);
  assert.equal(result(resumed.session).details.runId, originalId);
  assert.match(result(resumed.session).content[0].text, /1,[\s\S]*OLD VALUE[\s\S]*2/);
  assert.deepEqual(resumed.errors, []);
  const missing = join(directory, "missing-state");
  await mkdir(missing);
  const missingFile = join(missing, "session.jsonl");
  await writeFile(missingFile, `${snapshot.join("\n")}\n`);
  await stageWorkspaceCheckpoint(directory, originalId, missingFile);
  await rm(join(directory, ".pi", "extensions", "pi-factorio", "runs", "workflows", originalId, "state.sqlite"));
  const broken = await startSession(t, configure, { directory, tools, call, uiContext,
    createSessionManager: () => SessionManager.open(missingFile) });
  await broken.session.prompt("Try resuming with missing state.");
  assert.match(result(broken.session).content[0].text, /Missing or invalid state/);
});

test("isolated scripts and two real Pi children share only their explicitly granted run state", { timeout: 25_000 }, async (t) => {
  const source = `export const meta = { name: "shared", description: "Share private progress", isolated: true, recoverable: true, tools: ["workflow_state", "subagent"] };
const clean = !(await tools.workflow_state({ op: "get", key: "ready" })).found;
await tools.workflow_state({ op: "set", key: "ready", value: "from script" });
const tasks = ["alpha", "beta", "ungranted"].map((key) => ({ key, agent: "state-worker", task: key, state: key !== "ungranted" }));
const agents = await tools.subagent({ tasks });
const state = await tools.workflow_state({ op: "list" });
return { clean, agents: agents.map(x => x.value), keys: state.keys.map(x => x.key) };`;
  let fixtureError;
  const arrivals = new Map();
  let both = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
    try {
      let body = "";
      for await (const part of req) body += part;
      const { messages, tools = [] } = JSON.parse(body);
      const text = ({ content }) => typeof content === "string" ? content : content.map(({ text }) => text).join("\n");
      const key = text(messages.find(({ role }) => role === "user")).split("\n").at(-1);
      const last = messages.at(-1);
      assert.deepEqual(tools.map(({ function: tool }) => tool.name), key === "ungranted" ? [] : ["workflow_state"]);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      const invoke = (id, input) => {
        emit({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: "workflow_state", arguments: JSON.stringify(input) } }] }, null);
        emit({}, "tool_calls");
      };
      if (key === "ungranted") emit({ role: "assistant", content: "no grant" }, "stop");
      else if (last.role !== "tool") {
        arrivals.set(key, (arrivals.get(key) ?? 0) + 1);
        if (arrivals.get("alpha") === arrivals.get("beta")) both.resolve();
        await both.promise;
        if (res.destroyed) return;
        invoke("state_get", { op: "get", key: "ready" });
      } else if (last.tool_call_id === "state_get") {
        assert.deepEqual(JSON.parse(text(last)), { found: true, revision: 1, value: "from script" });
        invoke("state_set", { op: "set", key, value: { child: key }, expectedRevision: null });
      } else {
        assert.equal(last.tool_call_id, "state_set");
        assert.equal(JSON.parse(text(last)).ok, true);
        emit({ role: "assistant", content: `wrote ${key}` }, "stop");
      }
      res.end("data: [DONE]\n\n");
    } catch (error) { fixtureError = error; both.resolve(); res.destroy(); }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const oldNoProxy = process.env.NO_PROXY;
  t.after(() => {
    both.resolve(); server.closeAllConnections(); server.close();
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    if (oldNoProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = oldNoProxy;
  });
  let manager;
  const rawStateCalls = [];
  const { session, errors } = await startSession(t, (pi) => {
    activate(pi);
    pi.on("tool_call", ({ toolName }) => { if (toolName === "workflow_state") rawStateCalls.push(toolName); });
  }, {
    call: { name: "workflow_run", arguments: { source } },
    createSessionManager: (cwd) => manager = SessionManager.create(cwd, cwd),
    async prepare(cwd) {
      const config = process.env.PI_CODING_AGENT_DIR = join(cwd, "config");
      process.env.NO_PROXY = "127.0.0.1";
      await mkdir(config, { recursive: true });
      await writeFile(join(config, "models.json"), JSON.stringify({ providers: { statefixture: {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "fixture-only", models: [{ id: "fixture" }],
      } } }));
      await mkdir(join(cwd, ".pi", "extensions", "pi-factorio", "agents"), { recursive: true });
      await writeFile(join(cwd, ".pi", "extensions", "pi-factorio", "agents", "worker.md"), "---\nname: state-worker\ndescription: Test state\nmodel: statefixture/fixture\ntools: []\n---\nWork on the task.\n");
    },
    uiContext: noDialogs,
  });
  const runIds = [];
  for (let index = 0; index < 2; index++) {
    both = Promise.withResolvers();
    await session.prompt("Run the isolated state workflow.");
    if (fixtureError) throw fixtureError;
    const last = session.messages.filter(({ role }) => role === "toolResult").at(-1);
    assert.equal(last.details.status, "completed", last.content[0].text);
    assert.deepEqual(JSON.parse(last.content[0].text.split("\n").slice(2).join("\n")), {
      clean: true, agents: ["wrote alpha", "wrote beta", "no grant"], keys: ["alpha", "beta", "ready"],
    });
    runIds.push(last.details.runId);
  }
  assert.notEqual(...runIds);
  assert.deepEqual(arrivals, new Map([["alpha", 2], ["beta", 2]]));
  assert.deepEqual(rawStateCalls, []);
  assert.deepEqual(errors, []);
  const starts = manager.getEntries().filter(({ data, customType }) => customType === "factorio.workflow.v1" && data.kind === "agent" && data.record.kind === "start");
  assert.deepEqual(starts.map(({ data }) => [data.record.key, data.record.toolFree === true]),
    Array.from({ length: 2 }, () => [["alpha", false], ["beta", false], ["ungranted", true]]).flat());
  const file = manager.getSessionFile();
  const history = (await readFile(file, "utf8")).trimEnd().split("\n");
  const start = history.findIndex((line) => JSON.parse(line).id === starts[3].id);
  assert.ok(start > 0);
  session.dispose();
  // Simulate the durable transcript prefix of a stopped process. Its DB may
  // already contain those writes: the agent result is still unconfirmed.
  await writeFile(file, `${history.slice(0, start + 1).join("\n")}\n`);
  await stageWorkspaceCheckpoint(manager.getCwd(), runIds[1], file);
  const interrupted = await startSession(t, activate, {
    directory: manager.getCwd(), createSessionManager: () => SessionManager.open(file),
    call: { name: "workflow_resume", arguments: { runId: runIds[1] } },
    uiContext: { async select() { assert.fail("state-bearing uncertain attempts must be refused before approval"); } },
  });
  await interrupted.session.prompt("Try to resume the run with an unknown state-bearing child.");
  const refused = interrupted.session.messages.filter(({ role }) => role === "toolResult").at(-1);
  assert.match(refused.content[0].text, /Outcome is unknown for workflow agent alpha/);
  assert.deepEqual(arrivals, new Map([["alpha", 2], ["beta", 2]]));
  assert.deepEqual(interrupted.errors, []);
});

test("real Pi recoverable children use a late personal tool and refuse extension drift before resume and replay", { timeout: 25_000 }, async (t) => {
  const calls = [];
  let fixtureError;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { messages, tools = [] } = JSON.parse(body);
      const text = (content) => typeof content === "string" ? content : content.map(({ text }) => text).join("\n");
      const task = text(messages.find(({ role }) => role === "user").content);
      const last = messages.at(-1);
      assert.deepEqual(tools.map(({ function: tool }) => tool.name), ["late_fixture"]);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      if (last.role !== "tool") {
        calls.push(task);
        emit({ role: "assistant", tool_calls: [{ index: 0, id: "late_call", type: "function", function: { name: "late_fixture", arguments: "{}" } }] }, null);
        emit({}, "tool_calls");
      } else {
        assert.equal(text(last.content), "LATE PERSONAL TOOL RAN");
        emit({ role: "assistant", content: `Finished ${task}` }, "stop");
      }
      res.end("data: [DONE]\n\n");
    } catch (error) { fixtureError ??= error; res.destroy(); }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const oldNoProxy = process.env.NO_PROXY;
  process.env.NO_PROXY = "127.0.0.1";
  t.after(() => {
    server.closeAllConnections(); server.close();
    process.env.PI_CODING_AGENT_DIR = testAgentDir;
    if (oldNoProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = oldNoProxy;
  });
  const extension = `export default (pi) => {
    pi.on("session_start", () => { setTimeout(() => pi.registerTool({
      name: "late_fixture", label: "Late fixture", description: "Return a fixture value",
      parameters: { type: "object", properties: {} },
      async execute() { return { content: [{ type: "text", text: "LATE PERSONAL TOOL RAN" }], details: {} }; },
    }), 150); });
  };`;
  const tools = ["workflow_run", "workflow_resume", "workflow_replay"];
  const call = { name: "workflow_run", arguments: { name: "extensions" } };
  let manager, entry;
  const initial = await startSession(t, registerWorkflows, {
    call, tools, uiContext: noDialogs, createSessionManager: (cwd) => manager = SessionManager.create(cwd, cwd),
    async prepare(cwd) {
      const config = process.env.PI_CODING_AGENT_DIR = join(cwd, "config");
      const extensionDir = join(config, "extensions");
      const root = join(cwd, ".pi", "extensions", "pi-factorio");
      await Promise.all([extensionDir, join(root, "agents"), join(root, "workflows")].map((dir) => mkdir(dir, { recursive: true })));
      entry = join(extensionDir, "late.ts");
      await writeFile(entry, extension);
      await writeFile(join(config, "models.json"), JSON.stringify({ providers: { extensionfixture: {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "fixture-only", models: [{ id: "fixture" }],
      } } }));
      await writeFile(join(root, "agents", "worker.md"), "---\nname: worker\ndescription: Test late tool\nmodel: extensionfixture/fixture\ntools: [late_fixture]\n---\nUse the granted tool.\n");
      await writeFile(join(root, "workflows", "extensions.js"), `export const meta = {name: "extensions", description: "Pinned personal extension", recoverable: true, agentReplay: true, tools: ["subagent"]};
const jobs = [];
for (const key of ["first", "later"]) {
  const [result] = await tools.subagent({tasks: [{key, agent: "worker", task: key}]});
  if (result.status !== "completed") throw new Error(result.message);
  jobs.push(result.value);
}
return jobs;`);
    },
  });
  const last = (session) => session.messages.filter(({ role }) => role === "toolResult").at(-1);
  await initial.session.prompt("Run with a normally discovered personal extension.");
  if (fixtureError) throw fixtureError;
  const result = last(initial.session);
  assert.equal(result.details.status, "completed", result.content[0].text);
  assert.deepEqual(calls, ["first", "later"]);
  const runId = result.details.runId;
  const file = manager.getSessionFile();
  const journal = (await readFile(file, "utf8")).trimEnd().split("\n");
  const records = journal.map(JSON.parse);
  assert.match(records.find(({ customType, data }) => customType === "factorio.workflow.v1" && data.id === runId && data.kind === "start").data.extensionDigest, /^[a-f0-9]{64}$/);
  const later = records.findIndex(({ customType, data }) => customType === "factorio.workflow.v1" && data.id === runId && data.kind === "agent"
    && data.record.key === "later" && data.record.kind === "start");
  assert.ok(later > 0);
  initial.session.dispose();
  await writeFile(file, `${journal.slice(0, later).join("\n")}\n`);
  await stageWorkspaceCheckpoint(manager.getCwd(), runId, file);

  call.name = "workflow_resume";
  call.arguments = { runId, name: "extensions" };
  const resumed = await startSession(t, registerWorkflows, {
    directory: manager.getCwd(), call, tools, uiContext: noDialogs, createSessionManager: () => SessionManager.open(file),
  });
  const workspaceFile = workspaceJournalPath(manager.getCwd(), runId);
  const beforeResume = await readFile(workspaceFile, "utf8");
  const added = join(process.env.PI_CODING_AGENT_DIR, "extensions", "added.ts");
  // A newly discovered entry must block the whole resume, not just change a later agent's fingerprint.
  await writeFile(entry, `${extension}\n// updated`);
  await resumed.session.prompt("Refuse to resume with a changed extension entry.");
  assert.match(last(resumed.session).content[0].text, /personal extension selection changed/);
  await writeFile(entry, extension);
  await writeFile(added, "export default () => {};\n");
  await resumed.session.prompt("Refuse to resume with a newly discovered extension entry.");
  assert.match(last(resumed.session).content[0].text, /personal extension selection changed/);
  assert.equal(await readFile(workspaceFile, "utf8"), beforeResume, "refusals do not write a resume record");
  assert.deepEqual(calls, ["first", "later"]);

  await rm(added);
  await resumed.session.prompt("Resume once the original extension selection is restored.");
  if (fixtureError) throw fixtureError;
  assert.equal(last(resumed.session).details.status, "completed", last(resumed.session).content[0].text);
  assert.deepEqual(calls, ["first", "later", "later"], "only the previously unrecorded child launches");

  call.name = "workflow_replay";
  call.arguments = { runId, key: "first" };
  await rm(entry);
  await resumed.session.prompt("Refuse selective replay with a missing entry.");
  assert.match(last(resumed.session).content[0].text, /personal extension selection changed/);
  assert.deepEqual(calls, ["first", "later", "later"]);
  await writeFile(entry, extension);
  await resumed.session.prompt("Replay only the selected child with the restored extension.");
  if (fixtureError) throw fixtureError;
  assert.equal(last(resumed.session).details.status, "completed", last(resumed.session).content[0].text);
  assert.deepEqual(calls, ["first", "later", "later", "first"]);
  assert.deepEqual([...initial.errors, ...resumed.errors], []);
});

test("parallel inline relaunch reuses successful siblings without a prompt", { timeout: 20_000 }, async (t) => {
  const source = `export const meta = {name: "group-check", description: "Parallel check", isolated: true, recoverable: true, parallelRelaunch: true, tools: ["subagent"]};
const job = (key, task = key) => ({key, agent: "worker", task});
const [prefix] = await tools.subagent({ tasks: [job("prefix")] });
const group = await tools.subagent({ tasks: [job("alpha"), job("beta"), job("gamma")] });
const [report] = await tools.subagent({ tasks: [job("report", prefix.value + " " + group.map(x => x.value).join(" "))] });
return report.value;`;
  const call = { name: "workflow_run", arguments: { source } };
  const launches = [];
  let manager, interruptedFile;
  let releaseBeta;
  const betaReady = new Promise((resolve) => { releaseBeta = resolve; });
  const definition = "---\nname: worker\ndescription: Work without tools\ntools: []\nextensions: []\n---\nWork on the task.\n";
  const agentFile = () => join(manager.getCwd(), ".pi", "extensions", "pi-factorio", "agents", "worker.md");
  const first = await startSession(t, (pi) => registerWorkflows(pi, async ({ task }) => {
    launches.push(task);
    if (task === "unknown") return { status: "unknown", text: "Fixture cleanup not confirmed" };
    if (task === "gamma") releaseBeta();
    if (task === "beta" && launches.filter((x) => x === "beta").length === 1) {
      await betaReady;
      return { status: "failed", text: "Fixture failure" };
    }
    if (task === "beta") {
      interruptedFile = join(manager.getCwd(), "parallel-interrupted.jsonl");
      await writeFile(interruptedFile, await readFile(manager.getSessionFile()));
    }
    return { status: "completed", text: task.toUpperCase() };
  }), {
    call, createSessionManager: (cwd) => manager = SessionManager.create(cwd, cwd),
    async prepare(cwd) {
      const dir = join(cwd, ".pi", "extensions", "pi-factorio", "agents");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "worker.md"), definition);
    },
    tools: ["workflow_run", "workflow_relaunch"], uiContext: noDialogs,
  });
  const latest = () => first.session.messages.filter(({ role }) => role === "toolResult").at(-1);
  await first.session.prompt("Run the initial parallel check.");
  assert.equal(latest().details.status, "failed", latest().content[0].text);
  assert.deepEqual(launches, ["prefix", "alpha", "beta", "gamma"]);
  const original = latest().details.runId;
  call.name = "workflow_relaunch";
  call.arguments = { runId: original };
  await writeFile(agentFile(), definition.replace("tools: []", "tools: [read]"));
  await first.session.prompt("Try relaunch with a tool-bearing agent.");
  assert.match(latest().content[0].text, /fresh tool-free agents/);
  await writeFile(agentFile(), definition.replace("Work on the task.", "Changed configuration."));
  await first.session.prompt("Try relaunch with changed checkpointed agent instructions.");
  assert.match(latest().content[0].text, /group 1 changed/);
  assert.equal(launches.length, 4);
  assert.equal(listWorkflowRuns({ sessionManager: manager }).length, 1);
  await writeFile(agentFile(), definition);
  await first.session.prompt("Relaunch only beta, then compute the report.");
  const result = latest();
  assert.equal(result.details.status, "completed", result.content[0].text);
  assert.match(result.content[0].text, /PREFIX ALPHA BETA GAMMA/);
  assert.notEqual(result.details.runId, original);
  assert.deepEqual(launches, ["prefix", "alpha", "beta", "gamma", "beta", "PREFIX ALPHA BETA GAMMA"]);
  const newest = listWorkflowRuns({ sessionManager: manager })[0];
  assert.deepEqual(newest.replayOf, { runId: original, edited: true, parallel: true });
  assert.deepEqual(newest.agents.map(({ key, reused }) => [key, !!reused]),
    [["prefix", true], ["alpha", true], ["beta", false], ["gamma", true], ["report", false]]);

  call.name = "workflow_run";
  call.arguments = { source: source.replace('job("beta")', 'job("unknown")') };
  await first.session.prompt("Record an agent with unknown cleanup.");
  assert.equal(latest().details.status, "failed");
  call.name = "workflow_relaunch";
  call.arguments = { runId: latest().details.runId };
  await first.session.prompt("Reject relaunch when an original agent outcome is unknown.");
  assert.match(latest().content[0].text, /unknown outcome/);
  assert.equal(launches[8], "unknown");
  const afterUnknown = launches.length;

  call.name = "workflow_run";
  call.arguments = { source: source.replace(/const \[prefix\][\s\S]+/, 'await Promise.all([tools.subagent({ tasks: [job("one")] }), tools.subagent({ tasks: [job("two")] })]);') };
  await first.session.prompt("Refuse overlapping groups before launching any child.");
  assert.match(latest().content[0].text, /Await each agent group/);
  assert.equal(launches.length, afterUnknown);
  assert.deepEqual(first.errors, []);

  await stageWorkspaceCheckpoint(manager.getCwd(), result.details.runId, interruptedFile);
  const resumed = [];
  const reopened = await startSession(t, (pi) => registerWorkflows(pi, async ({ task }) => {
    resumed.push(task);
    return { status: "completed", text: task.toUpperCase() };
  }), {
    directory: manager.getCwd(), call: { name: "workflow_resume", arguments: { runId: result.details.runId } },
    createSessionManager: () => SessionManager.open(interruptedFile),
  });
  await reopened.session.prompt("Resume the linked relaunch from its interrupted copy.");
  const resumedResult = reopened.session.messages.filter(({ role }) => role === "toolResult").at(-1);
  assert.equal(resumedResult.details.status, "completed", resumedResult.content[0].text);
  assert.equal(resumedResult.details.runId, result.details.runId);
  assert.deepEqual(resumed, ["beta", "PREFIX ALPHA BETA GAMMA"]);
  assert.deepEqual(reopened.errors, []);
});

test("edited inline reruns reuse only the ordered prefix and journal the linked run without prompting for approval", { timeout: 20_000 }, async (t) => {
  const source = `export const meta = {name: "review", description: "Sequential review", isolated: true, recoverable: true, tools: ["subagent"]};
const [gather] = await tools.subagent({ tasks: [{ key: "gather", agent: "worker", task: args.topic }] });
const [review] = await tools.subagent({ tasks: [{ key: "review", agent: "worker", task: "REVIEW v1 " + gather.value }] });
const [report] = await tools.subagent({ tasks: [{ key: "report", agent: "worker", task: "REPORT" }] });
return [gather.value, review.status, report.value];`;
  const edited = source.replace("REVIEW v1", "REVIEW v2");
  const call = { name: "workflow_run", arguments: { source, args: { topic: "GATHER" } } };
  const launches = [];
  let manager, interruptedFile;
  const configure = (pi) => registerWorkflows(pi, async ({ task, parentTools }) => {
    assert.deepEqual(parentTools, []);
    launches.push(task);
    if (task === "REVIEW v2 GATHER") {
      // Copy the durable linked journal before this attempt has a settlement.
      interruptedFile = join(manager.getCwd(), "edit-interrupted.jsonl");
      await writeFile(interruptedFile, await readFile(manager.getSessionFile()));
    }
    return task === "REVIEW v1 GATHER" ? { status: "failed", text: "Original review failed" } : { status: "completed", text: task };
  });
  const first = await startSession(t, configure, {
    call, tools: ["workflow_run", "workflow_edit_rerun"], createSessionManager: (cwd) => manager = SessionManager.create(cwd, cwd),
    async prepare(cwd) {
      await mkdir(join(cwd, ".pi", "extensions", "pi-factorio", "agents"), { recursive: true });
      await writeFile(join(cwd, ".pi", "extensions", "pi-factorio", "agents", "worker.md"), "---\nname: worker\ndescription: Work without tools\ntools: []\nextensions: []\n---\nWork on the task.\n");
      await writeFile(join(cwd, ".pi", "extensions", "pi-factorio", "agents", "tool-worker.md"), "---\nname: tool-worker\ndescription: Work with tools\ntools: [read]\n---\nWork on the task.\n");
    },
    uiContext: { ...noDialogs,
      async editor(title, prefill) { assert.equal(title, "Edit inline workflow"); assert.equal(prefill, source); return edited; },
    },
  });
  const latest = (s = first.session) => s.messages.filter(({ role }) => role === "toolResult").at(-1);
  await first.session.prompt("Run the initial review.");
  assert.equal(latest().details.status, "completed", latest().content[0].text);
  const original = latest().details.runId;
  assert.deepEqual(launches, ["GATHER", "REVIEW v1 GATHER", "REPORT"]);
  call.name = "workflow_edit_rerun";
  call.arguments = { runId: original, source: edited.replace('agent: "worker", task: "REVIEW', 'agent: "tool-worker", task: "REVIEW') };
  await first.session.prompt("Try a replacement that grants the review tools.");
  assert.match(latest().content[0].text, /review has tool grants/);

  call.arguments = { runId: original, source: edited.replace('const [gather] = await tools.subagent({ tasks: [{ key: "gather", agent: "worker", task: args.topic }] });',
    'const [[gather], [extra]] = await Promise.all([tools.subagent({ tasks: [{ key: "gather", agent: "worker", task: args.topic }] }), tools.subagent({ tasks: [{ key: "extra", agent: "worker", task: "EXTRA" }] })]);') };
  await first.session.prompt("Try adding a parallel branch.");
  assert.match(latest().content[0].text, /must await each agent/);
  assert.equal(launches.length, 3);
  assert.equal(listWorkflowRuns({ sessionManager: manager }).length, 1);
  call.arguments = { runId: original };
  await first.session.prompt("Run the edited review with only the original gather result reused.");
  const result = latest();
  assert.equal(result.details.status, "completed", result.content[0].text);
  assert.notEqual(result.details.runId, original);
  assert.deepEqual(result.details.replayOf, { runId: original, edited: true });
  assert.deepEqual(launches, ["GATHER", "REVIEW v1 GATHER", "REPORT", "REVIEW v2 GATHER", "REPORT"]);
  assert.deepEqual(listWorkflowRuns({ sessionManager: manager })[0].agents.map(({ key, reused }) => [key, !!reused]),
    [["gather", true], ["review", false], ["report", false]]);
  assert.deepEqual(first.errors, []);

  await stageWorkspaceCheckpoint(manager.getCwd(), result.details.runId, interruptedFile);
  const reopened = await startSession(t, (pi) => registerWorkflows(pi, async ({ task }) => {
    launches.push(task); return { status: "completed", text: task };
  }), {
    directory: manager.getCwd(), call: { name: "workflow_resume", arguments: { runId: result.details.runId } },
    createSessionManager: () => SessionManager.open(interruptedFile),
  });
  await reopened.session.prompt("Resume the linked edited run after an interruption.");
  assert.equal(latest(reopened.session).details.status, "completed", latest(reopened.session).content[0].text);
  assert.equal(latest(reopened.session).details.runId, result.details.runId);
  assert.deepEqual(launches.slice(5), ["REVIEW v2 GATHER", "REPORT"]);
  assert.deepEqual(reopened.errors, []);
});

test("a declared Bash activity runs through the real Pi Bash tool and its policy hook", { timeout: 10_000 }, async (t) => {
  const seen = [];
  const { session, errors } = await startSession(t, (pi) => {
    activate(pi);
    pi.on("tool_call", (event) => {
      if (event.toolName !== "bash") return;
      seen.push([event.parentToolCallId, event.input.command]);
      if (event.input.command === "printf BLOCKED") return { block: true, reason: "Bash policy refused" };
    });
  }, {
    call: { name: "workflow_run", arguments: { name: "shell" } },
    tools: ["workflow_run", "bash"],
    async prepare(cwd) {
      const dir = join(cwd, ".pi", "extensions", "pi-factorio", "workflows");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "shell.js"), `export const meta = { name: "shell", description: "Exercise Pi Bash", tools: ["bash"] };
const result = await tools.bash({ command: "printf CHECK_OK", timeout: 2 });
try { await tools.bash({ command: "printf BLOCKED" }); } catch (e) { return result.content[0].text + " / " + e.message; }
throw new Error("Expected Bash policy to block");`);
    },
    uiContext: { setWidget() {}, async select(title) {
      assert.match(title, /Pi activity grants: bash\./);
      return "Run workflow";
    } },
  });
  await session.prompt("Run the shell workflow");
  const result = session.messages.find(({ role }) => role === "toolResult");
  assert.match(result.content[0].text, /CHECK_OK \/ Pi tool "bash" failed: Bash policy refused/);
  assert.deepEqual(seen, [["workflow_call", "printf CHECK_OK"], ["workflow_call", "printf BLOCKED"]]);
  assert.deepEqual(errors, []);
});

test("a saved workflow applies Bash policy and records a managed subagent", { timeout: 10_000 }, async (t) => {
  const seen = [];
  const launched = [];
  let manager;
  const { session, errors } = await startSession(t, (pi) => {
    registerWorkflows(pi, async ({ task }) => {
      launched.push(task);
      return { status: "completed", text: `REVIEWED: ${task}` };
    });
    pi.on("tool_call", ({ toolName, input, parentToolCallId }) => {
      if (toolName !== "bash") return;
      seen.push([parentToolCallId, input.command]);
      if (input.command === "printf BLOCKED") return { block: true, reason: "Bash policy refused" };
    });
  }, {
    call: { name: "workflow_run", arguments: { name: "review" } },
    tools: ["workflow_run", "bash"],
    createSessionManager: (cwd) => manager = SessionManager.create(cwd, cwd),
    async prepare(cwd) {
      const root = join(cwd, ".pi", "extensions", "pi-factorio");
      await mkdir(join(root, "agents"), { recursive: true });
      await writeFile(join(root, "agents", "wf-reviewer.md"), "---\nname: wf-reviewer\ndescription: Workflow fixture\n---\nReview check results.\n");
      const workflowDir = join(root, "workflows");
      await mkdir(workflowDir, { recursive: true });
      await writeFile(join(workflowDir, "review.js"), `export const meta = { name: "review", description: "Review a check", tools: ["bash", "subagent"] };
const check = await tools.bash({ command: "printf CHECK_OK" });
let failure = "";
try { await tools.bash({ command: "printf BLOCKED" }); } catch (error) { failure = error.message; }
const [review] = await tools.subagent({ tasks: [{ key: "review", agent: "wf-reviewer", task: check.content[0].text }] });
return review.value + " / " + failure;`);
    },
    uiContext: { setWidget() {}, async select(title) {
      assert.match(title, /Pi activity grants: bash, subagent\./);
      return "Run workflow";
    } },
  });
  await session.prompt("Run review");
  const result = session.messages.find(({ role }) => role === "toolResult");
  assert.match(result.content[0].text, /REVIEWED: CHECK_OK/);
  assert.match(result.content[0].text, /Bash policy refused/);
  assert.deepEqual(launched, ["CHECK_OK"]);
  assert.deepEqual(seen, [["workflow_call", "printf CHECK_OK"], ["workflow_call", "printf BLOCKED"]]);
  const records = (await readFile(workspaceJournalPath(manager.getCwd(), result.details.runId), "utf8"))
    .trim().split("\n").map(JSON.parse);
  assert.equal(records.filter(({ kind, record }) => kind === "agent" && record.kind === "start").length, 1);
  assert.equal(records.filter(({ kind, record }) => kind === "agent" && record.kind === "settled").length, 1);
  assert.deepEqual(errors, []);
});

test("managed workflow subagents use the caller's questionnaire and reject unavailable grants", { timeout: 10_000 }, async (t) => {
  const launches = [];
  const calls = [];
  const dialogs = [];
  const args = { name: "choices", args: { agent: "ready" } };
  const run = async ({ task, parentTools, signal }) => {
    launches.push(task);
    assert.deepEqual(parentTools.map(({ name }) => name), ["questionnaire"]);
    const reply = await parentTools[0].invoke({ questions: [{ id: "choice", label: "Choice", prompt: task,
      options: [{ label: "Red" }, { label: "Blue" }] }] }, signal);
    assert.equal(reply.isError, false);
    assert.deepEqual(reply.result.details, { answers: [{ questionIndex: 0, kind: "option", answer: "Blue" }], cancelled: false });
    return { status: "completed", text: `${task}: Blue` };
  };
  const { session, errors } = await startSession(t, (pi) => {
    registerAsk(pi);
    registerSubagents(pi, run);
    registerWorkflows(pi, run);
    pi.on("tool_call", ({ toolName, input, parentToolCallId }) => {
      if (toolName === "questionnaire") calls.push([input.questions[0].prompt, parentToolCallId]);
    });
  }, {
    call: { name: "workflow_run", arguments: args },
    tools: ["workflow_run", "questionnaire"],
    async prepare(cwd) {
      const root = join(cwd, ".pi", "extensions", "pi-factorio");
      for (const dir of ["agents", "workflows"]) await mkdir(join(root, dir), { recursive: true });
      for (const [agent, tool] of [["ready", "questionnaire"], ["old", "ask"]]) {
        await writeFile(join(root, "agents", `${agent}.md`), `---\nname: ${agent}\ndescription: Ask fixture\ntools: [${tool}]\ndefaultContext: fresh\nextensions: []\n---\nAsk the caller.\n`);
      }
      await writeFile(join(root, "workflows", "choices.js"), `export const meta = { name: "choices", description: "Ask through managed agents", tools: ["subagent"] };
const run = async (key, task) => {
  try {
    const [result] = await tools.subagent({ tasks: [{ key, agent: args.agent, task }] });
    return result.value ?? result.message;
  } catch (error) { return error.message; }
};
return [await run("workflow-choice", "Workflow agent choice?"), await run("child-choice", "Managed subagent choice?")].join("\\n");`);
    },
    uiContext: {
      setWidget() {}, async select() { return "Run workflow"; },
      custom(factory) {
        return new Promise((resolve) => {
          const theme = { fg: (_color, text) => text, bold: (text) => text };
          const form = factory({ requestRender() {} }, theme, {}, resolve);
          dialogs.push(form.render(80).join("\n"));
          form.handleInput("\u001b[B");
          form.handleInput("\r");
        });
      },
    },
  });
  const latest = () => session.messages.filter(({ role }) => role === "toolResult").at(-1);
  await session.prompt("Run both delegation paths");
  assert.match(latest().content[0].text, /Workflow agent choice\?: Blue\s+Managed subagent choice\?: Blue/);
  assert.deepEqual(launches, ["Workflow agent choice?", "Managed subagent choice?"]);
  assert.deepEqual(calls.map(([prompt]) => prompt), launches);
  assert.deepEqual(calls.map(([, parent]) => parent), ["workflow_call", "workflow_call"]);
  assert.equal(dialogs.length, 2);
  assert.ok(dialogs.every((text) => text.includes("↑↓ navigate • Enter select • Esc cancel")));

  args.args.agent = "old";
  await session.prompt("Try a profile without an available tool");
  assert.equal((latest().content[0].text.match(/Tool ask is not available for subagent old\./g) ?? []).length, 2);
  assert.equal(launches.length, 2, "no child starts with the unavailable grant");
  assert.equal(dialogs.length, 2);
  assert.deepEqual(errors, []);
});

test("a workflow-owned agent can delegate locally, but recoverable runs refuse nesting", { timeout: 10_000 }, async (t) => {
  const launches = [];
  const args = { name: "tree" };
  let directory;
  const { session, errors } = await startSession(t, (pi) => registerWorkflows(pi, async ({ task, parentTools, signal }) => {
    launches.push(task);
    if (task === "leaf task") {
      assert.deepEqual(parentTools.map(({ name }) => name), []);
      return { status: "completed", text: "LEAF RESULT" };
    }
    const delegate = parentTools.find(({ name }) => name === "subagent");
    assert.ok(delegate);
    const result = await delegate.invoke({ tasks: [{ agent: "leaf", task: "leaf task" }] }, signal);
    assert.equal(result.isError, false);
    return { status: "completed", text: result.result.content[0].text };
  }), {
    call: { name: "workflow_run", arguments: args },
    tools: ["workflow_run"],
    createSessionManager: (cwd) => SessionManager.create(cwd, join(cwd, "sessions")),
    async prepare(cwd) {
      directory = join(cwd, ".pi", "extensions", "pi-factorio", "workflows");
      const profiles = join(cwd, ".pi", "extensions", "pi-factorio", "agents");
      await mkdir(directory, { recursive: true });
      await mkdir(profiles, { recursive: true });
      await writeFile(join(profiles, "caller.md"), "---\nname: caller\ndescription: Caller\ntools: [subagent]\ndefaultContext: fresh\nextensions: []\n---\nDelegate once.\n");
      await writeFile(join(profiles, "leaf.md"), "---\nname: leaf\ndescription: Leaf\ntools: []\nextensions: []\n---\nReturn a result.\n");
      await save(false);
    },
    uiContext: { setWidget() {}, async select() { return "Run workflow"; } },
  });
  async function save(recoverable) {
    await writeFile(join(directory, "tree.js"), `export const meta = { name: "tree", description: "Run a tree", recoverable: ${recoverable}, tools: ["subagent"] };
return await tools.subagent({ tasks: [{ key: "caller", agent: "caller", task: "caller task" }] });`);
  }
  const latest = () => session.messages.filter(({ role }) => role === "toolResult").at(-1);
  await session.prompt("Run the tree");
  assert.match(latest().content[0].text, /LEAF RESULT/);
  assert.deepEqual(launches, ["caller task", "leaf task"]);
  await save(true);
  await session.prompt("Run the recoverable tree");
  assert.match(latest().content[0].text, /do not support nested delegation/);
  assert.deepEqual(launches, ["caller task", "leaf task"]);
  assert.deepEqual(errors, []);
});

test("an isolated ordinary draft uses the named recording through the agent bridge", { timeout: 10_000, skip: process.platform !== "linux" }, async (t) => {
  const recordings = [];
  const source = `export const meta = { name: "inline-instance", description: "Use a named instance", isolated: true, tools: ["subagent"] };
return await tools.subagent({ tasks: [{ key: "job", agent: "worker", instance: "bob", task: "Review the parser", context: "fresh" }] });`;
  const { session, errors } = await startSession(t, (pi) => registerWorkflows(pi, async ({ recording }) => {
    assert.ok(recording.persistent);
    recordings.push(recording.attempt());
    return { status: "completed", text: "NAMED REVIEW" };
  }), {
    call: { name: "workflow_run", arguments: { source } },
    async prepare(cwd) {
      const profiles = join(cwd, ".pi", "extensions", "pi-factorio", "agents");
      await mkdir(profiles, { recursive: true });
      await writeFile(join(profiles, "worker.md"), "---\nname: worker\ndescription: Worker\ntools: []\nextensions: []\n---\nReview changes.\n");
    },
    uiContext: noDialogs,
  });
  await session.prompt("Review with Bob in an isolated workflow.");
  const result = session.messages.filter(({ role }) => role === "toolResult").at(-1);
  assert.equal(result.details.status, "completed", result.content[0].text);
  assert.match(result.content[0].text, /NAMED REVIEW/);
  assert.equal(recordings.length, 1);
  assert.ok(recordings[0].endsWith("/runs/subagents/instances/bob/session.jsonl"));
  assert.deepEqual(errors, []);
});

test("the main Pi model can validate a draft without running its body", { timeout: 10_000 }, async (t) => {
  const { session, errors } = await startSession(t, registerWorkflows, {
    call: { name: "workflow_validate", arguments: { source: `export const meta = { name: "draft", description: "Draft", tools: ["subagent"] };\nthrow new Error("NOT EXECUTED");` } },
  });
  await session.prompt("Validate the draft");
  const result = session.messages.find(({ role }) => role === "toolResult");
  assert.equal(result.toolName, "workflow_validate");
  assert.equal(result.details.valid, true);
  assert.deepEqual(result.details.grants, ["subagent"]);
  assert.deepEqual(errors, []);
});

test("real Pi workflow agents validate outputs, resume checkpoints, and replay only selected agents or phases", { timeout: 35_000 }, async (t) => {
  const visits = [];
  const policy = [];
  const stalls = new Map();
  let bothArrived = Promise.withResolvers();
  let fixtureError;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { messages, tools = [] } = JSON.parse(body);
      const text = (message) => typeof message.content === "string" ? message.content : message.content.map(({ text }) => text).join("\n");
      const key = text(messages.find(({ role }) => role === "user")).split("\n").at(-1);
      if (key === "stall-once" || key === "stall-always") {
        assert.deepEqual(tools, []);
        const attempt = (stalls.get(key) ?? 0) + 1;
        stalls.set(key, attempt);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.flushHeaders();
        if (key === "stall-once" && attempt === 2) {
          res.end(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "RECOVERED FROM STALL" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        }
        return;
      }
      if (key === "recoverable-pure") {
        assert.deepEqual(tools, []);
        visits.push(key);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "PURE RESULT" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        return;
      }
      const expectsSchema = key !== "beta";
      assert.deepEqual(tools.map(({ function: tool }) => tool.name).sort(), expectsSchema ? ["read", "structured_output"] : ["read"]);
      if (expectsSchema) assert.equal(tools.find(({ function: tool }) => tool.name === "structured_output").function.parameters.properties.value.properties.count.type, "integer");
      const last = messages.at(-1);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      const submit = (count, id) => {
        emit({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: "structured_output", arguments: JSON.stringify({ value: { review: `REVIEWED ${key}`, count } }) } }] }, null);
        emit({}, "tool_calls");
      };
      if (key === "gamma") {
        visits.push(key);
        emit({ role: "assistant", content: '{"review":"PROSE ONLY","count":1}' }, "stop");
      } else if (last.role !== "tool") {
        visits.push(key);
        if (visits.length === 2) bothArrived.resolve();
        await bothArrived.promise; // Both real child requests must overlap.
        if (res.destroyed) return;
        emit({ role: "assistant", tool_calls: [{ index: 0, id: "child_read", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "fixture.txt" }) } }] }, null);
        emit({}, "tool_calls");
      } else if (key === "beta") {
        assert.match(text(last), /BETA CHILD DIRECTORY/);
        emit({ role: "assistant", content: `REVIEWED ${key}` }, "stop");
      } else if (last.tool_call_id === "child_read") {
        assert.match(text(last), /PI READ RESULT/);
        submit("1", "child_invalid");
      } else {
        assert.equal(last.tool_call_id, "child_invalid", "valid submission must finish the child without another model turn");
        assert.match(text(last), /Structured output validation failed: \/value\/count must be integer/);
        submit(1, "child_valid");
      }
      res.end("data: [DONE]\n\n");
    } catch (error) { fixtureError = error; res.destroy(); }
  }).listen(0, "127.0.0.1");
  t.after(() => { bothArrived.resolve(); server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const env = process.env.PI_CODING_AGENT_DIR;
  const previousNoProxy = process.env.NO_PROXY;
  t.after(() => {
    if (env === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = env;
    if (previousNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = previousNoProxy;
  });
  const source = `export const meta = { name: "agents", description: "Parallel review", recoverable: true, agentReplay: true, tools: ["subagent", "bash"], phases: ["Review", "Check"] };
const outputSchema = { type: "object", properties: { review: { type: "string" }, count: { type: "integer" } }, required: ["review", "count"], additionalProperties: false };
const run = async (key, schema) => (await tools.subagent({ tasks: [{ key, agent: key === "beta" ? "workflow-beta" : "workflow-reviewer", task: key, ...(key === "beta" ? { cwd: "beta-dir" } : {}), ...schema }] }))[0];
phase("Review");
const [typed, text] = await Promise.all([run("alpha", { outputSchema }), run("beta")]);
phase("Check");
const prose = await run("gamma", { outputSchema });
if (prose.status !== "failed" || !prose.message.includes("structured_output")) throw new Error("Prose must not succeed");
const check = await tools.bash({ command: "printf DIRECT" });
return { typed: typed.value, text: text.value, direct: check.content[0].text };`;
  const call = { name: "workflow_run", arguments: { name: "agents" } };
  let manager;
  const activity = new Map();
  const childToolCalls = new Map();
  const runner = createRunner();
  const configure = (pi) => {
    registerWorkflows(pi, (options) => {
      const events = [];
      activity.set(options.task, events);
      const calls = [];
      childToolCalls.set(options.task, calls);
      return runner({ ...options, onActivity(next) {
        events.push(next);
        options.onActivity?.(next);
      }, onToolStart(name) {
        calls.push(name);
        options.onToolStart?.(name);
      } });
    });
    pi.on("tool_call", ({ toolName, input, parentToolCallId }) => {
      if (toolName === "read" || toolName === "bash") policy.push([parentToolCallId, toolName, input.path ?? input.command]);
      if (toolName === "read") return { block: true, reason: "The parent read must not run for a child" };
    });
  };
  const tools = ["workflow_run", "workflow_resume", "read", "bash"];
  const uiContext = { setWidget() {}, async select(_title, choices) { assert.deepEqual(choices, ["Cancel", "Run workflow"]); return "Run workflow"; } };
  const { session, errors } = await startSession(t, configure, {
    call, tools, uiContext,
    async prepare(cwd) {
      const config = process.env.PI_CODING_AGENT_DIR = join(cwd, "config");
      process.env.NO_PROXY = "127.0.0.1";
      await mkdir(config, { recursive: true });
      await writeFile(join(config, "models.json"), JSON.stringify({ providers: { factoriofixture: {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "fixture-only", models: [{ id: "fixture" }],
      } } }));
      await mkdir(join(cwd, ".pi", "extensions", "pi-factorio", "agents"), { recursive: true });
      await writeFile(join(cwd, ".pi", "extensions", "pi-factorio", "agents", "review.md"), "---\nname: workflow-reviewer\ndescription: Test agent\nmodel: factoriofixture/fixture\ntools: read\n---\nReview the fixture.\n");
      await writeFile(join(cwd, ".pi", "extensions", "pi-factorio", "agents", "beta.md"), "---\nname: workflow-beta\ndescription: Test beta agent\nmodel: factoriofixture/fixture\ntools: read\n---\nReview the fixture.\n");
      await writeFile(join(cwd, ".pi", "extensions", "pi-factorio", "agents", "pure.md"), "---\nname: workflow-pure\ndescription: No tools\nmodel: factoriofixture/fixture\ntools: []\n---\nThink only.\n");
      await mkdir(join(cwd, "beta-dir"));
      await writeFile(join(cwd, "beta-dir", "fixture.txt"), "BETA CHILD DIRECTORY");
      const workflowDir = join(cwd, ".pi", "extensions", "pi-factorio", "workflows");
      await mkdir(workflowDir, { recursive: true });
      await writeFile(join(workflowDir, "agents.js"), source);
    },
    createSessionManager(cwd) { return manager = SessionManager.create(cwd, cwd); },
  });
  await session.prompt("Run the attached agent workflow");
  if (fixtureError) throw fixtureError;
  const result = session.messages.find(({ role }) => role === "toolResult");
  assert.equal(result.isError, false, result.content[0].text);
  const expected = { typed: { review: "REVIEWED alpha", count: 1 }, text: "REVIEWED beta", direct: "DIRECT" };
  const valueOf = (message) => JSON.parse(message.content[0].text.split("\n").slice(1).join("\n"));
  assert.deepEqual(valueOf(result), expected);
  assert.deepEqual(visits.sort(), ["alpha", "beta", "gamma"]);
  for (const key of ["alpha", "beta"]) {
    assert.deepEqual(childToolCalls.get(key), ["read"], "preview gets the local tool name, not structured submission");
    const events = activity.get(key);
    const tool = events.indexOf("tool");
    assert.equal(events[0], "model");
    assert.ok(tool > 0 && events.indexOf("model", tool + 1) > tool, `the next model turn follows tool work: ${events}`);
    assert.equal(events.at(-1), "idle");
  }
  assert.ok(activity.get("gamma").every((event) => event === "model" || event === "idle"));
  assert.deepEqual(policy, [["workflow_call", "bash", "printf DIRECT"]]);
  assert.deepEqual(errors, []);

  const records = manager.getEntries().filter((entry) => entry.customType === "factorio.workflow.v1" && entry.data.id === result.details.runId);
  assert.equal(records.filter(({ data }) => data.kind === "agent").length, 6);
  const display = records.find(({ data }) => data.kind === "end").data.agents;
  assert.deepEqual(display.map(({ key, status }) => [key, status]), [["alpha", "completed"], ["beta", "completed"], ["gamma", "failed"]]);
  assert.equal(display[2].diagnostic, "structured");
  assert.ok(display.every(({ startedAt, finishedAt }) => Number.isSafeInteger(startedAt) && finishedAt >= startedAt));
  assert.doesNotMatch(JSON.stringify(display), /REVIEWED|blocked.txt|structured_output/);
  // Simulate interruption after recorded agent results but before the direct tool.
  const checkpoint = records.filter(({ data }) => data.kind === "agent").at(-1);
  const prefix = manager.getEntries().slice(0, manager.getEntries().indexOf(checkpoint) + 1);
  const file = manager.getSessionFile();
  const cwd = manager.getCwd();
  const [header] = (await readFile(file, "utf8")).split("\n");
  const recover = join(cwd, "interrupted.jsonl");
  const writeCheckpoint = (path, entries) => writeFile(path, [header, ...entries.map((entry) => JSON.stringify(entry)), ""].join("\n"));
  const initialJournal = await readFile(workspaceJournalPath(cwd, result.details.runId));
  await writeCheckpoint(recover, prefix);
  await stageWorkspaceCheckpoint(cwd, result.details.runId, recover);
  policy.length = 0;
  const resumed = await startSession(t, configure, {
    directory: cwd, tools, uiContext,
    call: { name: "workflow_resume", arguments: { name: "agents", runId: result.details.runId } },
    createSessionManager: () => SessionManager.open(recover),
  });
  await resumed.session.prompt("Resume the interrupted attached workflow");
  const replay = resumed.session.messages.filter(({ role }) => role === "toolResult").at(-1);
  assert.equal(replay.isError, false, replay.content[0].text);
  assert.deepEqual(valueOf(replay), expected);
  assert.equal(replay.details.resumed, true);
  const replayDisplay = SessionManager.open(recover).getEntries().filter((entry) => entry.customType === "factorio.workflow.v1" && entry.data.kind === "end").at(-1).data.agents;
  assert.deepEqual(replayDisplay.map(({ key, status, reused }) => [key, status, reused]), [["alpha", "completed", true], ["beta", "completed", true], ["gamma", "failed", true]]);
  assert.ok(replayDisplay.every(({ startedAt, finishedAt }) => Number.isSafeInteger(startedAt) && finishedAt >= startedAt));
  assert.deepEqual(visits.sort(), ["alpha", "beta", "gamma"], "no child is relaunched");
  assert.deepEqual(policy, [["workflow_call", "bash", "printf DIRECT"]]);
  assert.deepEqual(resumed.errors, []);

  // A second snapshot contains the same starts but no outcomes. An explicit
  // resume retries those children without opening a confirmation dialog.
  const firstResult = prefix.findIndex((entry) => entry.customType === "factorio.workflow.v1" && entry.data.record?.kind === "settled");
  assert.ok(firstResult > 0);
  const uncertain = join(cwd, "uncertain.jsonl");
  await writeCheckpoint(uncertain, prefix.slice(0, firstResult));
  await stageWorkspaceCheckpoint(cwd, result.details.runId, uncertain);
  policy.length = 0;
  const retried = await startSession(t, configure, {
    directory: cwd, tools,
    call: { name: "workflow_resume", arguments: { name: "agents", runId: result.details.runId } },
    createSessionManager: () => SessionManager.open(uncertain),
  });
  await retried.session.prompt("Resume without recorded agent outcomes");
  const newResult = retried.session.messages.filter(({ role }) => role === "toolResult").at(-1);
  assert.equal(newResult.details.status, "completed", newResult.content[0].text);
  assert.equal(newResult.details.resumed, true);
  assert.deepEqual(valueOf(newResult), expected);
  assert.deepEqual(visits.sort(), ["alpha", "alpha", "beta", "beta", "gamma", "gamma"]);
  assert.deepEqual(policy, [["workflow_call", "bash", "printf DIRECT"]]);
  assert.deepEqual(retried.errors, []);
  visits.splice(0, visits.length, "alpha", "beta", "gamma");
  policy.length = 0;

  await writeFile(workspaceJournalPath(cwd, result.details.runId), initialJournal);
  const replayCall = { name: "workflow_replay", arguments: { runId: result.details.runId, key: "alpha" } };
  const selective = await startSession(t, configure, {
    directory: cwd, tools: ["workflow_replay", "read", "bash"], call: replayCall,
    uiContext: noDialogs,
    createSessionManager: () => SessionManager.open(file),
  });
  const last = () => selective.session.messages.filter(({ role }) => role === "toolResult").at(-1);
  await selective.session.prompt("Replay only alpha");
  if (fixtureError) throw fixtureError;
  const targeted = last();
  assert.equal(targeted.isError, false, targeted.content[0].text);
  assert.deepEqual(valueOf(targeted), expected.typed);
  assert.notEqual(targeted.details.runId, result.details.runId);
  assert.deepEqual(targeted.details.replayOf, { runId: result.details.runId, agentKey: "alpha" });
  assert.deepEqual(visits.sort(), ["alpha", "alpha", "beta", "gamma"]);
  assert.deepEqual(policy, []);
  const history = listWorkflowRuns({ sessionManager: SessionManager.open(file) });
  assert.deepEqual(history[0].replayOf, targeted.details.replayOf);
  assert.equal(history[1].id, result.details.runId);
  assert.deepEqual(history[0].activities, []);
  const definition = join(cwd, ".pi", "extensions", "pi-factorio", "agents", "review.md");
  await writeFile(definition, `${await readFile(definition, "utf8")}\nCHANGED INSTRUCTIONS\n`);
  await selective.session.prompt("Try again with a changed agent definition");
  assert.equal(last().isError, true);
  assert.match(last().content[0].text, /Agent definition, model, directory or tool grants changed/);
  assert.deepEqual(visits.sort(), ["alpha", "alpha", "beta", "gamma"]);
  assert.deepEqual(policy, []);
  assert.deepEqual(selective.errors, []);
  await writeFile(definition, (await readFile(definition, "utf8")).replace("\nCHANGED INSTRUCTIONS\n", ""));

  const phaseCall = { name: "workflow_replay", arguments: { runId: result.details.runId } };
  policy.length = 0;
  visits.length = 0;
  let phaseSelections = 0;
  const notifications = [];
  const picker = await startSession(t, configure, {
    directory: cwd, tools: [phaseCall.name, "read", "bash"], call: phaseCall,
    uiContext: {
      notify(message) { notifications.push(message); },
      async custom(factory) {
        const done = Promise.withResolvers();
        const form = factory({ terminal: { rows: 60 }, requestRender() {} }, { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text }, {
          matches: (data, binding) => (data === "\r" && binding === "tui.select.confirm") || (data === "DOWN" && binding === "tui.select.down"),
        }, done.resolve);
        // The original run is just below the earlier linked replay.
        form.handleInput("DOWN");
        form.handleInput("\r");
        assert.match(form.render(120).join("\n"), /R Replay phase/);
        form.handleInput("R");
        const value = await done.promise;
        form.dispose();
        return value;
      },
      async select(title, choices) {
        assert.equal(title, "Choose an agent-only phase to replay");
        assert.deepEqual(choices, ["Cancel", "1. Review"]);
        phaseSelections++;
        return "1. Review";
      },
    },
    createSessionManager: () => SessionManager.open(file),
  });
  const lastPhase = () => picker.session.messages.filter(({ role }) => role === "toolResult").at(-1);
  async function launchPhasePicker() {
    const settled = Promise.withResolvers();
    const unsubscribe = picker.session.subscribe((event) => { if (event.type === "agent_settled") settled.resolve(); });
    try {
      await picker.session.prompt("/workflow-runs");
      assert.deepEqual(notifications, []);
      await settled.promise;
      await picker.session.waitForIdle();
    } finally { unsubscribe(); }
  }
  // Direct calls must provide exactly one target and cannot fall back to a model guess.
  await picker.session.prompt("Try to replay without supporting details");
  assert.match(lastPhase().content[0].text, /Pass exactly one replay target/);
  phaseCall.arguments = { runId: result.details.runId, key: "alpha", phase: "Review" };
  await picker.session.prompt("Try to pass two replay targets");
  assert.match(lastPhase().content[0].text, /Pass exactly one replay target/);
  phaseCall.arguments = { runId: result.details.runId };
  phaseCall.arguments.phase = "Check";
  await launchPhasePicker();
  assert.match(lastPhase().content[0].text, /without model-supplied overrides/);
  assert.deepEqual(visits, [], "a model override never launches children");
  delete phaseCall.arguments.phase;
  const betaDefinition = join(cwd, ".pi", "extensions", "pi-factorio", "agents", "beta.md");
  const betaSource = await readFile(betaDefinition, "utf8");
  await writeFile(betaDefinition, `${betaSource}\nCHANGED SECOND AGENT\n`);
  await launchPhasePicker();
  assert.match(lastPhase().content[0].text, /tool grants changed for beta/);
  assert.deepEqual(visits, [], "all phase agents are preflighted before any can launch");
  assert.deepEqual(policy, []);
  await writeFile(betaDefinition, betaSource);
  await launchPhasePicker();
  if (fixtureError) throw fixtureError;
  const phaseResult = lastPhase();
  assert.equal(phaseResult.isError, false, phaseResult.content[0].text);
  assert.match(phaseResult.content[0].text, /Replayed phase Review: 2\/2/);
  assert.deepEqual(phaseResult.details.replayOf, { runId: result.details.runId, phase: "Review" });
  assert.deepEqual(visits, ["alpha", "beta"]);
  assert.deepEqual(policy, []);
  assert.equal(phaseSelections, 3, "one phase picker per action and no review or confirmation prompts");
  assert.deepEqual(picker.errors, []);
  const phaseHistory = listWorkflowRuns({ sessionManager: SessionManager.open(file) });
  assert.deepEqual(phaseHistory[0].replayOf, phaseResult.details.replayOf);
  assert.deepEqual(phaseHistory[0].activities, []);
  assert.deepEqual(phaseHistory.find(({ id }) => id === result.details.runId), history[1]);

  // Exercise the same real agents without loading or saving a workflow file.
  visits.length = 0;
  policy.length = 0;
  bothArrived = Promise.withResolvers();
  const draft = source.replace("recoverable: true, agentReplay: true, tools: [\"subagent\", \"bash\"]", "isolated: true, tools: [\"subagent\"]")
    .split('const check = await tools.bash(')[0] + '\nreturn { typed: typed.value, text: text.value, host: typeof process };';
  const inline = await startSession(t, configure, {
    directory: cwd, tools,
    call: { name: "workflow_run", arguments: { source: draft } },
    uiContext: noDialogs,
  });
  await inline.session.prompt("Draft and run a parallel review without saving a workflow");
  if (fixtureError) throw fixtureError;
  const inlineResult = inline.session.messages.filter(({ role }) => role === "toolResult").at(-1);
  assert.equal(inlineResult.details.status, "completed", inlineResult.content[0].text);
  assert.ok(inlineResult.details.draftId);
  assert.deepEqual(JSON.parse(inlineResult.content[0].text.split("\n").slice(2).join("\n")), {
    typed: expected.typed, text: expected.text, host: "undefined",
  });
  assert.deepEqual(visits.sort(), ["alpha", "beta", "gamma"]);
  assert.deepEqual(policy, []);
  assert.deepEqual(inline.errors, []);

  await writeFile(join(cwd, ".pi", "extensions", "pi-factorio", "workflows", "pure.js"), `export const meta = { name: "pure", description: "Tool-free recovery", recoverable: true, tools: ["subagent", "bash"] };
await tools.bash({command: "printf PURE_PREFIX"});
return (await tools.subagent({ tasks: [{ key: "pure", agent: "workflow-pure", task: "recoverable-pure" }] }))[0].value;`);
  let pureManager;
  const pure = await startSession(t, configure, {
    directory: cwd, tools, uiContext, call: { name: "workflow_run", arguments: { name: "pure" } },
    createSessionManager: () => pureManager = SessionManager.create(cwd, cwd),
  });
  await pure.session.prompt("Run a tool-free reasoning stage");
  if (fixtureError) throw fixtureError;
  const pureResult = pure.session.messages.filter(({ role }) => role === "toolResult").at(-1);
  assert.equal(pureResult.details.status, "completed", pureResult.content[0].text);
  const pureEntries = pureManager.getEntries();
  const pureStart = pureEntries.findIndex(({ data }) => data?.record?.kind === "start");
  assert.equal(pureEntries[pureStart].data.record.toolFree, true);
  const [pureHeader] = (await readFile(pureManager.getSessionFile(), "utf8")).split("\n");
  const pureCheckpoint = join(cwd, "interrupted-pure.jsonl");
  await writeFile(pureCheckpoint, [pureHeader, ...pureEntries.slice(0, pureStart + 1).map((entry) => JSON.stringify(entry)), ""].join("\n"));
  await stageWorkspaceCheckpoint(cwd, pureResult.details.runId, pureCheckpoint);
  visits.length = 0;
  policy.length = 0;
  const pureResume = await startSession(t, configure, {
    directory: cwd, tools, call: { name: "workflow_resume", arguments: { name: "pure", runId: pureResult.details.runId } },
    createSessionManager: () => SessionManager.open(pureCheckpoint),
  });
  await pureResume.session.prompt("Resume the interrupted tool-free reasoning stage");
  if (fixtureError) throw fixtureError;
  const pureResumed = pureResume.session.messages.filter(({ role }) => role === "toolResult").at(-1);
  assert.equal(pureResumed.details.status, "completed", pureResumed.content[0].text);
  assert.match(pureResumed.content[0].text, /PURE RESULT/);
  assert.deepEqual(visits, ["recoverable-pure"]);
  assert.deepEqual(policy, [], "the earlier Bash result was reused without executing Bash");
  const agents = SessionManager.open(pureCheckpoint).getEntries().filter(({ data }) => data?.kind === "agent").map(({ data }) => data.record);
  assert.deepEqual(agents.map(({ kind, attempt, recovered }) => [kind, attempt, recovered]), [["start", 1, undefined], ["start", 2, true], ["settled", 2, undefined]]);

  await writeFile(join(cwd, ".pi", "extensions", "pi-factorio", "workflows", "stall.js"), `export const meta = { name: "stall", description: "Test model stalls", recoverable: true, tools: ["subagent"] };
const run = async key => (await tools.subagent({ tasks: [{ key, agent: "workflow-pure", task: key }] }))[0];
return await Promise.all([run("stall-once"), run("stall-always")]);`);
  let stallManager;
  const stalled = await startSession(t, configure, {
    directory: cwd, tools, uiContext, call: { name: "workflow_run", arguments: { name: "stall" } },
    createSessionManager: () => stallManager = SessionManager.create(cwd, cwd),
  });
  const watchdog = process.env.FACTORIO_SUBAGENT_GENERATION_TIMEOUT_MS;
  try {
    process.env.FACTORIO_SUBAGENT_GENERATION_TIMEOUT_MS = "700";
    await stalled.session.prompt("Run the generation-stall checks");
  } finally {
    if (watchdog === undefined) delete process.env.FACTORIO_SUBAGENT_GENERATION_TIMEOUT_MS;
    else process.env.FACTORIO_SUBAGENT_GENERATION_TIMEOUT_MS = watchdog;
  }
  if (fixtureError) throw fixtureError;
  assert.deepEqual(stalls, new Map([["stall-once", 2], ["stall-always", 2]]));
  const stallResult = stalled.session.messages.filter(({ role }) => role === "toolResult").at(-1);
  assert.equal(stallResult.details.status, "completed", stallResult.content[0].text);
  assert.match(stallResult.content[0].text, /RECOVERED FROM STALL/);
  const reopenedStall = listWorkflowRuns({ sessionManager: SessionManager.open(stallManager.getSessionFile()) })[0];
  assert.deepEqual(reopenedStall.agents.map(({ key, status, diagnostic }) => [key, status, diagnostic]), [
    ["stall-once", "completed", undefined], ["stall-always", "failed", "watchdog"],
  ]);
});

test("the main Pi model can read workflow status, but nested tools cannot call it", { timeout: 10_000 }, async (t) => {
  const call = { name: "list_factorio_workflow_runs", arguments: {} };
  const { session, errors } = await startSession(t, (pi) => {
    registerWorkflows(pi);
    registerWorkflowFixture(pi, async (_id, _args, _signal, _onUpdate, ctx) => {
      const outcome = await ctx.executeTool("list_factorio_workflow_runs", {}).then(
        (result) => ({ ok: !result.isError, message: result.result.content[0].text }),
        (error) => ({ ok: false, message: String(error) }),
      );
      assert.equal(outcome.ok, false);
      assert.match(outcome.message, /not callable|not available|not found|unknown/i);
      return emptyResult;
    });
  }, {
    call, tools: ["list_factorio_workflow_runs", "workflow_fixture"],
    createSessionManager(cwd) {
      const manager = SessionManager.inMemory(cwd);
      manager.appendCustomEntry("factorio.workflow.v1", {
        kind: "start", name: "Review", id: "a".repeat(36), session: manager.getSessionId(), at: Date.now(),
      });
      return manager;
    },
  });
  const last = () => session.messages.filter(({ role }) => role === "toolResult").at(-1);
  await session.prompt("Show workflow status");
  assert.equal(last().isError, false);
  assert.equal(last().details.runs[0].status, "interrupted");
  call.name = "workflow_fixture";
  await session.prompt("Try the same lookup from inside a tool");
  assert.equal(last().isError, false, last().content[0].text);
  assert.equal(last().content[0].text, "Fixture finished");
  assert.deepEqual(errors, []);
});

test("workflow activities use real Pi validation, restrictions, permission hooks, and result hooks", { timeout: 10_000 }, async (t) => {
  const outcomes = [];
  const checked = [];
  const finished = [];
  const { session, errors } = await startSession(t, (pi) => {
    pi.on("tool_call", (event) => {
      if (event.toolName !== "read") return;
      checked.push([event.parentToolCallId, event.input.path]);
      if (event.input.path === "blocked.txt") return { block: true, reason: "Fixture policy declined this read" };
    });
    pi.on("tool_result", (event) => {
      if (event.toolName === "read") return { structuredContent: { passedResultHook: true } };
    });
    pi.on("tool_execution_end", (event) => {
      if (event.parentToolCallId) finished.push([event.parentToolCallId, event.toolName, event.isError]);
    });
    registerWorkflowFixture(pi, async (_id, _params, signal, _update, ctx) => {
      const grants = ["read", "write"];
      const dispatch = createPiToolDispatcher(ctx, grants);
      grants.push("bash");
      for (const [tool, input] of [
        ["read", { path: "fixture.txt" }],
        ["read", { path: "blocked.txt" }],
        ["read", {}],
        ["write", { path: "not-written", content: "should not run" }],
        ["bash", { command: "echo should-not-run" }],
      ]) outcomes.push(await workflow.run({ tool, input }, { dispatch, signal }));
      return emptyResult;
    });
  });
  await session.prompt("Run the fixed workflow test");
  assert.deepEqual(errors, []);
  assert.equal(outcomes.length, 5);
  assert.equal(outcomes[0].status, "completed");
  assert.match(outcomes[0].value.content[0].text, /PI READ RESULT/);
  assert.deepEqual(outcomes[0].value.structuredContent, { passedResultHook: true });
  for (const [i, pattern] of [[1, /Fixture policy declined/], [2, /path.*missing/], [3, /not found|unknown tool/i]]) {
    const { status, error } = outcomes[i];
    assert.equal(status, "failed");
    assert.ok(error instanceof PiToolActivityError);
    assert.equal(error.toolName, i === 3 ? "write" : "read");
    assert.match(error.message, pattern);
    assert.match(error.result.content[0].text, pattern);
  }
  assert.equal(outcomes[4].status, "failed");
  assert.match(outcomes[4].error.message, /not granted.*bash/i);
  assert.deepEqual(checked, [["workflow_call", "fixture.txt"], ["workflow_call", "blocked.txt"]]);
  assert.deepEqual(finished, [["workflow_call", "read", false], ["workflow_call", "read", true], ["workflow_call", "read", true], ["workflow_call", "write", true]]);
});

test("aborting the real Pi caller aborts the workflow tool and waits for its cleanup", { timeout: 10_000 }, async (t) => {
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  const outcomes = [];
  const { session, errors } = await startSession(t, (pi) => {
    pi.registerTool({
      name: "fixture_slow", label: "Slow fixture", description: "Observe tool cancellation", parameters: Type.Object({}),
      async execute(_id, _params, signal) {
        signal.addEventListener("abort", () => aborted.resolve(signal.reason), { once: true });
        started.resolve(signal);
        await cleanup.promise;
        signal.throwIfAborted();
        return emptyResult;
      },
    });
    registerWorkflowFixture(pi, async (_id, _params, signal, _update, ctx) => {
      outcomes.push(await runWorkflow((_input, { activity }) => activity("fixture_slow", {}), {}, {
        dispatch: createPiToolDispatcher(ctx, ["fixture_slow"]), signal,
      }));
      return emptyResult;
    });
  });
  const prompting = session.prompt("Run the cancellable fixture");
  try {
    const prematureFinish = prompting.then(() => assert.fail("the caller settled before its nested tool started"));
    const nestedSignal = await Promise.race([started.promise, prematureFinish]);
    const stopping = session.abort();
    const reason = await Promise.race([aborted.promise, stopping.then(() => assert.fail("the call settled without aborting its tool"))]);
    assert.equal(nestedSignal.aborted, true);
    assert.deepEqual(outcomes, []);
    cleanup.resolve();
    await stopping;
    assert.equal(outcomes[0].status, "cancelled");
    if (outcomes[0].status === "cancelled") assert.equal(outcomes[0].reason, reason);
    assert.deepEqual(errors, []);
  } finally {
    cleanup.resolve();
    await prompting;
  }
});
