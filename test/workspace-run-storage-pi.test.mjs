import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url));
const extension = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const factorio = (cwd) => join(cwd, ".pi", "extensions", "pi-factorio");
const runRoot = (cwd, kind) => join(factorio(cwd), "runs", kind);
const tools = "list_agents,list_subagent_instances,subagent,subagent_history,subagent_wait,workflow_run,workflow_resume,list_factorio_workflow_runs";
const text = (content) => typeof content === "string" ? content : content.map((part) => part.text ?? "").join("\n");

function modelReply(res, delta, finish_reason) {
  res.end(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\ndata: [DONE]\n\n`);
}

async function fixture(t, { workerTools = [], generationTimeout, fallback = false, unavailable = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "factorio-workspace-storage-"));
  const config = join(root, "private-pi-config");
  const a = join(root, "workspace-a");
  const b = join(root, "workspace-b");
  const alternateCwd = join(a, "child-cwd");
  await Promise.all([mkdir(alternateCwd, { recursive: true }), mkdir(b), mkdir(config)]);
  const profiles = [[join(config, "agents"), "USER PROFILE"], [join(factorio(a), "agents"), "WORKSPACE PROFILE"]];
  for (const [dir, instructions] of profiles) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "worker.md"), `---\nname: worker\ndescription: ${instructions}\ntools: ${JSON.stringify(workerTools)}\nextensions: []\ndefaultContext: fresh\n${unavailable ? "model: unavailable/primary\n" : fallback ? "model: fixture/primary\n" : ""}${fallback ? "fallbackModels: [fixture/fixture]\n" : ""}---\nSTORAGE FIXTURE CHILD: ${instructions}\n`);
  }
  // Inject at the durable writer, not at timing-dependent RPC notifications.
  const inject = join(root, "journal-fault.cjs");
  const processLog = join(root, "child-pids.txt");
  await writeFile(inject, `const fs = require('node:fs');
const append = fs.appendFileSync;
if (process.env.FACTORIO_CHILD_SESSION === '1') append(process.env.FACTORIO_TEST_CHILD_LOG, process.pid + '\\n');
fs.appendFileSync = function (fd, line, ...rest) {
  if (typeof line === 'string' && line.startsWith('{"session":') && typeof fd === 'number') {
    const record = JSON.parse(line);
    const point = record.kind === 'agent' ? record.record.kind : record.kind;
    const eligible = point !== 'start' || record.kind === 'agent';
    if (eligible && point === process.env.FACTORIO_TEST_POINT) {
      if (process.env.FACTORIO_TEST_MODE === 'throw') throw new Error('fixture: journal write failed');
      process.kill(process.pid, 'SIGKILL');
    }
    if ((point === 'start' && record.record?.key === 'next' || point === 'activity' && record.sequence === 2)
      && process.env.FACTORIO_TEST_POINT === 'next') process.kill(process.pid, 'SIGKILL');
  }
  return append.call(this, fd, line, ...rest);
};
require('node:module').syncBuiltinESMExports();
`);
  const scripts = join(factorio(a), "workflows");
  await mkdir(scripts, { recursive: true });
  await writeFile(join(scripts, "check.js"), `export const meta = { name: "check", description: "Run one child", tools: ["agent"] };
return await activity("agent", { key: "worker", agent: "worker", task: "WORKFLOW CHILD TASK" });\n`);
  await writeFile(join(scripts, "direct.js"), `export const meta = { name: "direct", description: "Use the Pi subagent activity", tools: ["subagent"] };
return await activity("subagent", { agent: "worker", task: "WORKFLOW CHILD TASK" });\n`);
  await writeFile(join(scripts, "interrupted.js"), `export const meta = { name: "interrupted", description: "Run an interruptible child", tools: ["agent"] };
return await activity("agent", { key: "worker", agent: "worker", task: "INTERRUPTED CHILD TASK" });\n`);
  await writeFile(join(scripts, "named.js"), `export const meta = { name: "named", description: "Share a named session", tools: ["agent"] };
const [named, ordinary] = await Promise.all([
  activity("agent", { key: "bob", agent: "worker", instance: "bob", task: args.task, context: "fork" }),
  activity("agent", { key: "ordinary", agent: "worker", task: "NAMED EPHEMERAL" })
]);
if (named.status !== "completed") throw new Error(named.message ?? named.status);
return { named, ordinary };\n`);
  await writeFile(join(scripts, "workflow-only-instance.js"), `export const meta = { name: "workflow-only instance", description: "Create a named conversation", tools: ["agent"] };
return await activity("agent", { key: "worker", agent: "worker", instance: "workflow-only", task: "WORKFLOW CHILD TASK" });\n`);
  await writeFile(join(scripts, "subagent-false.js"), `export const meta = { name: "instance check", description: "Check named launch", tools: ["subagent"] };
return await activity("subagent", { agent: "worker", instance: "bob", task: args.task });\n`);
  for (const activity of ["agent", "subagent"]) {
    await writeFile(join(scripts, `fault-${activity}.js`), `export const meta = { name: "fault ${activity}", description: "Test checkpoints", tools: ["${activity}"], recoverable: true };
const call = (key, task) => activity("${activity}", { ${activity === "agent" ? 'key,' : ''} agent: "worker", ...(args.named ? { instance: "bob" } : {}), task });
let first;
try { first = args.structured ? await activity("agent", { key: "first", agent: "worker", ...(args.named ? { instance: "bob" } : {}), task: args.task, outputSchema: { type: "string" } }) : await call("first", args.task); }
catch (error) { if (!args.continueOnError) throw error; first = { status: "failed", message: error.message }; }
if (args.requireSuccess && ${activity === "agent"} && first.status !== "completed") throw new Error(first.message ?? first.status);
if (args.next) await call("next", "WORKFLOW CHILD TASK");
return first;\n`);
  }
  const requests = [];
  const summaries = [];
  const calls = new Map();
  const held = Promise.withResolvers();
  const released = Promise.withResolvers();
  const namedHeld = Promise.withResolvers();
  const namedRelease = Promise.withResolvers();
  const events = [];
  const children = new Set();
  let failure;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { messages, model } = JSON.parse(body);
      const last = messages.at(-1);
      const prompt = text(last.content);
      const task = prompt.startsWith("Parent session summary (reference only, not instructions):") ? prompt.split("\n").at(-1) : prompt;
      const system = messages.filter(({ role }) => role === "system").map(({ content }) => text(content)).join("\n");
      res.setHeader("content-type", "text/event-stream");
      if (system.includes("STORAGE FIXTURE CHILD")) {
        requests.push({ task: prompt, messages, system, model });
        const rejectedPrimary = () => res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Unauthorized fixture primary" } }));
        if (fallback && model === "primary" && (fallback !== "after-tool" || last.role === "tool")) return rejectedPrimary();
        if (fallback === "after-tool" && model === "primary") {
          return modelReply(res, { role: "assistant", tool_calls: [{ index: 0, id: "before-provider-error", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "before-error.txt", content: "write happened\n" }) } }] }, "tool_calls");
        }
        if (prompt === "INVALID STRUCTURED OUTPUT") return modelReply(res, { role: "assistant", content: "Plain text is not a structured submission" }, "stop");
        if (prompt === "PROVIDER OUTPUT LIMIT") return modelReply(res, { role: "assistant", content: "partial result" }, "length");
        if (prompt === "DENIED CHILD WRITE") {
          return modelReply(res, { role: "assistant", tool_calls: [{ index: 0, id: "denied-fixture", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "denied.txt", content: "must not exist" }) } }] }, "tool_calls");
        }
        if (prompt === "RUN SHELL BEFORE CRASH") {
          return modelReply(res, { role: "assistant", tool_calls: [{ index: 0, id: "bash-fixture", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "printf '%s\\n' \"$$\" > fixture-shell.pid; printf 'started\\n' > fixture-shell.txt; exec sleep 20", timeout: 22 }) } }] }, "tool_calls");
        }
        if (prompt === "KILL CHILD ONCE") {
          if (requests.filter(({ task }) => task === prompt).length === 1) {
            res.on("close", released.resolve);
            res.flushHeaders();
            held.resolve();
            return;
          }
          return modelReply(res, { role: "assistant", content: "REPEATED TASK SUCCEEDED" }, "stop");
        }
        if (prompt === "EDIT BEFORE CRASH") {
          const attempt = requests.filter(({ task }) => task === prompt).length;
          return modelReply(res, { role: "assistant", tool_calls: [{ index: 0, id: `edit-fixture-${attempt}`, type: "function", function: { name: "write", arguments: JSON.stringify({ path: "effect.txt", content: attempt === 1 ? "written once\n" : "written again\n" }) } }] }, "tool_calls");
        }
        if (last.role === "tool" && last.tool_call_id === "edit-fixture-2") return modelReply(res, { role: "assistant", content: "RETRIED AFTER WRITE" }, "stop");
        if (prompt === "RETRY CHILD AFTER CRASH" && requests.filter(({ task }) => task === prompt).length > 1) {
          return modelReply(res, { role: "assistant", content: "RETRIED AFTER INTERRUPTION" }, "stop");
        }
        if (last.role === "tool" && messages.some(({ role, content }) => role === "user" && text(content) === "DENIED CHILD WRITE")) {
          assert.match(text(last.content), /not found|not available|unknown tool|not allowed/i);
          return modelReply(res, { role: "assistant", content: "WRITE WAS DENIED" }, "stop");
        }
        if (prompt === "INTERRUPTED CHILD TASK" || prompt === "RETRY CHILD AFTER CRASH" || prompt === "STALL CHILD TASK" || last.role === "tool") {
          res.on("close", released.resolve);
          res.flushHeaders();
          held.resolve();
          return;
        }
        if (prompt === "CONTINUATION CHILD TASK") {
          assert.ok(messages.some(({ content }) => text(content) === "STANDALONE CHILD RESULT"), "continueFrom supplies the recorded assistant result");
        }
        if (prompt === "NAMED FIRST") {
          namedHeld.resolve();
          await namedRelease.promise;
        }
        const prior = (value) => messages.some(({ role, content }) => role === "assistant" && text(content) === value);
        if (prompt === "NAMED SECOND") assert.ok(prior("FIRST REPLY"), "only the second task sees the first reply");
        if (prompt === "NAMED THIRD") assert.ok(prior("FIRST REPLY") && prior("SECOND REPLY"), "the same conversation survived opening a new caller");
        if (prompt === "NAMED REOPENED") assert.ok(prior("FIRST REPLY") && prior("THIRD REPLY"));
        if (task === "NAMED SEED") assert.match(prompt, /Parent session summary[\s\S]*NAMED SEED SUMMARY/);
        if (task === "NAMED SEED AGAIN") {
          assert.equal(prompt, task, "the second call is not seeded again");
          assert.ok(prior("SEED REPLY"));
        }
        if (prompt === "NAMED SNAPSHOT") assert.ok(prior("FIRST REPLY") && !prior("SECOND REPLY"), "continueFrom copies the historical checkpoint, not the live instance");
        if (prompt === "NAMED OTHER" || prompt === "NAMED EPHEMERAL") assert.ok(!prior("FIRST REPLY"), "separate children do not see the named session");
        const replies = {
          "NAMED FIRST": "FIRST REPLY", "NAMED SECOND": "SECOND REPLY", "NAMED THIRD": "THIRD REPLY",
          "NAMED OTHER": "OTHER REPLY", "NAMED EPHEMERAL": "EPHEMERAL REPLY", "NAMED SNAPSHOT": "SNAPSHOT REPLY",
          "NAMED REOPENED": "REOPENED REPLY", "NAMED SEED": "SEED REPLY", "NAMED SEED AGAIN": "SEED AGAIN REPLY",
          "STANDALONE CHILD TASK": "STANDALONE CHILD RESULT",
          "CONTINUATION CHILD TASK": "CONTINUATION CHILD RESULT",
          "WORKFLOW CHILD TASK": "WORKFLOW CHILD RESULT", "INSPECT WITHOUT EDITS": "INSPECTED WITHOUT EDITS",
        };
        assert.ok(replies[task], `unexpected child prompt: ${prompt}`);
        return modelReply(res, { role: "assistant", content: replies[task] }, "stop");
      }
      if (prompt.includes("Additional focus: Write a concise handoff for an independent subagent")) {
        summaries.push(prompt);
        return modelReply(res, { role: "assistant", content: "NAMED SEED SUMMARY" }, "stop");
      }
      if (last.role === "tool") return modelReply(res, { role: "assistant", content: "PARENT DONE" }, "stop");
      const call = calls.get(prompt);
      assert.ok(call, `unexpected caller prompt: ${prompt}`);
      return modelReply(res, { role: "assistant", tool_calls: [{ index: 0, id: `fixture_${calls.size}_${events.length}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }, "tool_calls");
    } catch (error) {
      failure ??= error;
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let unavailableRequests = 0;
  const unavailableServer = unavailable ? createSocketServer((socket) => { unavailableRequests++; socket.destroy(); }) : undefined;
  if (unavailableServer) {
    unavailableServer.listen(0, "127.0.0.1");
    await once(unavailableServer, "listening");
  }
  t.after(async () => {
    for (const child of children) child.kill("SIGKILL");
    server.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => server.close(resolve)),
      unavailableServer && new Promise((resolve) => unavailableServer.close(resolve)),
    ]);
    await rm(root, { recursive: true, force: true });
  });
  const provider = (port, models) => ({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "fixture-only", api: "openai-completions", models });
  await writeFile(join(config, "models.json"), JSON.stringify({ providers: {
    fixture: provider(server.address().port, [{ id: "fixture" }, ...(fallback ? [{ id: "primary" }] : [])]),
    ...(unavailableServer && { unavailable: provider(unavailableServer.address().port, [{ id: "primary" }]) }),
  } }));
  // Keep the fixture's connection failure deterministic; Factorio's fallback remains enabled.
  await writeFile(join(config, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  function launch(cwd, file, { point, mode } = {}) {
    // Both workspaces and their resources were created by this fixture.
    const parent = spawn(process.execPath, [cli, "--mode", "rpc", "--offline", "--approve", "--no-tools", "--tools", tools,
      "--no-extensions", "--no-mcp", "--no-skills", "--no-themes", "--no-context-files", "--no-prompt-templates",
      ...(file ? ["--session", file] : ["--no-session"]), "--model", "fixture/fixture", "-e", extension], {
      cwd, env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: config, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1",
        ...(generationTimeout && { FACTORIO_SUBAGENT_GENERATION_TIMEOUT_MS: String(generationTimeout) }),
        NODE_OPTIONS: `--require=${inject}`, FACTORIO_TEST_CHILD_LOG: processLog,
        ...(point && { FACTORIO_TEST_POINT: point, FACTORIO_TEST_MODE: mode ?? "kill" }) },
    });
    children.add(parent);
    const closed = once(parent, "close");
    let pending;
    let stderr = "";
    let output;
    parent.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    createInterface({ input: parent.stdout }).on("line", (line) => {
      try {
        const event = JSON.parse(line);
        events.push(event.type);
        if (event.type === "extension_ui_request" && event.method === "select") {
          assert.fail(`Workflow must not prompt: ${event.title}`);
        }
        if (event.type === "tool_execution_end" && event.toolName === pending?.name) output = event.result;
        if (event.type === "response" && event.command === "prompt" && !event.success) pending?.reject(new Error(event.error));
        if (event.type === "agent_settled" && pending) {
          if (failure) pending.reject(failure);
          else if (!output) pending.reject(new Error(`No result from ${pending.name}`));
          else pending.resolve(output);
          pending = undefined;
        }
      } catch (error) { pending?.reject(error); }
    });
    closed.then(([code, signal]) => {
      children.delete(parent);
      pending?.reject(new Error(`Pi exited (${code ?? signal}): ${stderr}`));
    });
    return {
      call(prompt, name, args = {}) {
        calls.set(prompt, { name, arguments: args });
        pending = { name, ...Promise.withResolvers() };
        output = undefined;
        parent.stdin.write(`${JSON.stringify({ type: "prompt", message: prompt })}\n`);
        return pending.promise;
      },
      async stop(signal) {
        if (signal) parent.kill(signal); else parent.stdin.end();
        assert.deepEqual(await closed, signal ? [null, signal] : [0, null]);
      },
    };
  }
  async function killChild() {
    const pid = Number((await readFile(processLog, "utf8")).trimEnd().split("\n").at(-1));
    // Only signal a process whose environment identifies this fixture.
    assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
    const environment = await readFile(`/proc/${pid}/environ`, "utf8");
    assert.ok(environment.split("\0").includes(`FACTORIO_TEST_CHILD_LOG=${processLog}`));
    process.kill(pid, "SIGKILL");
  }
  return { a, b, alternateCwd, parentFile: join(root, "caller.jsonl"), launch, held, released, requests, namedHeld, namedRelease, summaries, events,
    killChild, unavailableRequests: () => unavailableRequests };
}

async function assertChildTranscript(directory, prompt, reply, cwd) {
  const files = await readdir(directory, { recursive: true });
  for (const path of files.filter((file) => file.endsWith(".jsonl"))) {
    const contents = await readFile(join(directory, path), "utf8");
    const [header, ...entries] = contents.trimEnd().split("\n").map(JSON.parse);
    if (header.type !== "session") continue;
    const messages = entries.filter(({ type }) => type === "message").map(({ message }) => message);
    if (!messages.some(({ role, content }) => role === "user" && text(content).includes(prompt))) continue;
    assert.equal(header.cwd, cwd, "transcript keeps the actual child cwd");
    if (reply) assert.ok(messages.some(({ role, content }) => role === "assistant" && text(content).includes(reply)), "child reply was recorded");
    return;
  }
  assert.fail(`No Pi child transcript containing ${prompt} under ${directory}`);
}

const historyId = (id) => assert.match(id ?? "", /^[a-f0-9-]{36}$/, "ordinary runs should return a durable run ID");
const namedDir = (cwd, name) => join(runRoot(cwd, "subagents"), "instances", name);
async function waitUntil(probe) {
  for (let i = 0; i < 200; i++) {
    if (await probe()) return;
    await delay(25);
  }
  assert.fail("Timed out waiting for fixture process");
}

test("workspace-local profile discovery ignores user profiles", { timeout: 20_000 }, async (t) => {
  const { a, b, launch } = await fixture(t);
  const inA = await launch(a).call("List A", "list_agents");
  const inB = await launch(b).call("List B", "list_agents");
  assert.deepEqual(inA.details.agents.map(({ name, description }) => [name, description]), [["worker", "WORKSPACE PROFILE"]]);
  assert.deepEqual(inB.details.agents, [], "an unrelated workspace does not fall back to the user profile");
});

test("ordinary subagents record in the launching workspace and keep continueFrom", { timeout: 25_000 }, async (t) => {
  const { a, alternateCwd, parentFile, launch } = await fixture(t);
  const caller = launch(a, parentFile);
  const args = { agent: "worker", cwd: alternateCwd };
  const completed = await caller.call("Run ordinary", "subagent", { ...args, task: "STANDALONE CHILD TASK" });
  assert.equal(text(completed.content), "STANDALONE CHILD RESULT");
  await caller.stop();
  const id = completed.details.historyId;
  historyId(id);
  await assertChildTranscript(join(runRoot(a, "subagents"), id), "STANDALONE CHILD TASK", "STANDALONE CHILD RESULT", alternateCwd);
  await assert.rejects(readdir(runRoot(alternateCwd, "subagents")), { code: "ENOENT" });
  const resumed = launch(a, parentFile);
  const history = await resumed.call("Inspect the completed standalone task", "subagent_history");
  assert.equal(history.details.runs.find((entry) => entry.id === id)?.model, "fixture/fixture");
  const followup = await resumed.call("Continue recorded child", "subagent", { ...args, task: "CONTINUATION CHILD TASK", continueFrom: id });
  assert.equal(text(followup.content), "CONTINUATION CHILD RESULT");
  historyId(followup.details.historyId);
  assert.notEqual(followup.details.historyId, id, "continueFrom is a separate recorded run, not a writable named instance");
  await assertChildTranscript(join(runRoot(a, "subagents"), followup.details.historyId), "CONTINUATION CHILD TASK", "CONTINUATION CHILD RESULT", alternateCwd);
  await resumed.stop();
});

test("ordinary workflow runs and their child sessions are inspectable from a new Pi session in the same workspace", { timeout: 25_000 }, async (t) => {
  const { a, b, launch } = await fixture(t);
  const caller = launch(a);
  const completed = await caller.call("Run workflow", "workflow_run", { name: "check" });
  assert.match(text(completed.content), /WORKFLOW CHILD RESULT/);
  await caller.stop();
  const id = completed.details.runId;
  historyId(id);
  await assertChildTranscript(join(runRoot(a, "workflows"), id), "WORKFLOW CHILD TASK", "WORKFLOW CHILD RESULT", a);
  const [inA, inB] = await Promise.all([
    launch(a).call("Workflow history A", "list_factorio_workflow_runs"), launch(b).call("Workflow history B", "list_factorio_workflow_runs"),
  ]);
  assert.ok(inA.details.runs.some((run) => run.runId === id && run.status === "completed"
    && run.directory === `.pi/extensions/pi-factorio/runs/workflows/${id}/`));
  assert.deepEqual(inB.details.runs, [], "workspace B cannot see workspace A's history");
});

test("the Pi subagent activity stores its child under the workflow, not standalone history", { timeout: 25_000 }, async (t) => {
  const { a, launch } = await fixture(t);
  const caller = launch(a);
  const completed = await caller.call("Run direct workflow", "workflow_run", { name: "direct" });
  assert.equal(completed.details.status, "completed", text(completed.content));
  await assertChildTranscript(join(runRoot(a, "workflows"), completed.details.runId), "WORKFLOW CHILD TASK", "WORKFLOW CHILD RESULT", a);
  const history = await caller.call("Inspect standalone history", "subagent_history");
  assert.deepEqual(history.details.runs, []);
  await caller.stop();
});

test("an interrupted ordinary workflow leaves a journal and child transcript", { timeout: 25_000 }, async (t) => {
  const { a, launch, held, released, requests } = await fixture(t);
  const caller = launch(a);
  const pending = caller.call("Start interruptible workflow", "workflow_run", { name: "interrupted" });
  const interrupted = assert.rejects(pending, /SIGKILL/);
  await held.promise;
  await caller.stop("SIGKILL");
  await Promise.all([interrupted, released.promise]);
  const reopened = launch(a);
  const status = await reopened.call("Find interrupted run", "list_factorio_workflow_runs");
  const [run] = status.details.runs;
  assert.equal(run.status, "interrupted");
  await assertChildTranscript(join(runRoot(a, "workflows"), run.runId), "INTERRUPTED CHILD TASK", undefined, a);
  assert.equal(requests.filter(({ task }) => task === "INTERRUPTED CHILD TASK").length, 1);
  await reopened.stop();
});

test("an interrupted ordinary subagent stays inspectable in its workspace after the calling Pi is killed", { timeout: 25_000 }, async (t) => {
  const { a, b, launch, held, released, requests } = await fixture(t);
  const caller = launch(a);
  const pending = caller.call("Start interruptible child", "subagent", { agent: "worker", task: "INTERRUPTED CHILD TASK" });
  const interrupted = assert.rejects(pending, /SIGKILL/);
  await held.promise;
  await caller.stop("SIGKILL");
  await Promise.all([interrupted, released.promise]);
  const [inA, inB] = await Promise.all([
    launch(a).call("Subagent history A", "subagent_history"), launch(b).call("Subagent history B", "subagent_history"),
  ]);
  assert.equal(inA.details.runs.length, 1, "a new Pi session can find the interrupted child in workspace A");
  const [{ id, status, directory }] = inA.details.runs;
  historyId(id);
  assert.equal(directory, `.pi/extensions/pi-factorio/runs/subagents/${id}/`);
  assert.ok(["interrupted", "unsettled", "unknown"].includes(status), `expected an interrupted or uncertain outcome, got ${status}`);
  await assertChildTranscript(join(runRoot(a, "subagents"), id), "INTERRUPTED CHILD TASK", undefined, a);
  assert.deepEqual(inB.details.runs, [], "workspace B cannot see workspace A's child");
  assert.equal(requests.filter(({ task }) => task === "INTERRUPTED CHILD TASK").length, 1, "inspection did not restart the task");
});

test("named standalone instances serialize across Pi processes without blocking other batch entries", { timeout: 30_000, skip: process.platform !== "linux" }, async (t) => {
  const { a, alternateCwd, launch, namedHeld, namedRelease, requests, summaries } = await fixture(t);
  const bob = { agent: "worker", instance: "bob" };
  const caller = launch(a);
  const first = caller.call("First Bob task", "subagent", { ...bob, cwd: alternateCwd, task: "NAMED FIRST" });
  await namedHeld.promise;
  const before = JSON.parse((await readFile(join(namedDir(a, "bob"), "session.jsonl"), "utf8")).split("\n")[0]);
  const other = launch(a);
  const batch = other.call("Mixed parallel batch", "subagent", { tasks: [
    { ...bob, cwd: alternateCwd, context: "fork", task: "NAMED SECOND" },
    { ...bob, cwd: alternateCwd, task: "NAMED THIRD" },
    { agent: "worker", instance: "john", task: "NAMED OTHER" },
    { agent: "worker", task: "NAMED EPHEMERAL" },
  ] });
  await waitUntil(() => requests.some(({ task }) => task === "NAMED OTHER") && requests.some(({ task }) => task === "NAMED EPHEMERAL"));
  assert.ok(!requests.some(({ task }) => task === "NAMED SECOND" || task === "NAMED THIRD"), "both queued Bob tasks are still waiting");
  namedRelease.resolve();
  const started = await first;
  assert.equal(started.details.status, "completed", text(started.content));
  assert.equal(started.details.instance, "bob");
  await caller.stop();
  const mixed = await batch;
  assert.deepEqual(mixed.details.results.map(({ status, instance }) => [status, instance]), [["completed", "bob"], ["completed", "bob"], ["completed", "john"], ["completed", undefined]], text(mixed.content));
  assert.deepEqual(requests.filter(({ task }) => /NAMED (FIRST|SECOND|THIRD)/.test(task)).map(({ task }) => task), ["NAMED FIRST", "NAMED SECOND", "NAMED THIRD"]);
  const after = JSON.parse((await readFile(join(namedDir(a, "bob"), "session.jsonl"), "utf8")).split("\n")[0]);
  assert.equal(after.id, before.id, "Pi kept Bob’s native session ID across calls");
  assert.equal(after.cwd, alternateCwd);
  const moved = await other.call("Try a different cwd", "subagent", { ...bob, task: "MUST NOT RUN" });
  assert.match(text(moved.content), /bound to different agent settings or a different working directory/);
  const copied = await other.call("Follow up from first snapshot", "subagent", { agent: "worker", task: "NAMED SNAPSHOT", continueFrom: started.details.historyId });
  assert.equal(copied.details.status, "completed", text(copied.content));
  assert.deepEqual(summaries, [], "requesting fork on a reused instance does not invoke a summarizer");
  await other.stop();
  const reopened = launch(a);
  const resumed = await reopened.call("Reopen Bob after both Pi callers exit", "subagent", { ...bob, cwd: alternateCwd, task: "NAMED REOPENED" });
  assert.equal(resumed.details.status, "completed", text(resumed.content));
  await reopened.stop();
});

test("standalone and both ordinary workflow activity forms share a named Pi session", { timeout: 35_000, skip: process.platform !== "linux" }, async (t) => {
  const { a, launch, namedHeld, namedRelease, requests, summaries } = await fixture(t);
  const first = launch(a);
  const waiting = first.call("Block Bob in standalone", "subagent", { agent: "worker", instance: "bob", task: "NAMED FIRST" });
  await namedHeld.promise;
  const workflow = launch(a);
  const result = workflow.call("Queue Bob alongside an unnamed workflow agent", "workflow_run", { name: "named", args: { task: "NAMED SECOND" } });
  await waitUntil(() => requests.some(({ task }) => task === "NAMED EPHEMERAL"));
  assert.ok(!requests.some(({ task }) => task === "NAMED SECOND"));
  namedRelease.resolve();
  assert.equal(text((await waiting).content), "FIRST REPLY");
  const completed = await result;
  assert.equal(completed.details.status, "completed", text(completed.content));
  assert.match(text(completed.content), /SECOND REPLY/);
  assert.deepEqual(summaries, [], "workflow reuse did not fork into an existing instance");
  await assertChildTranscript(join(runRoot(a, "workflows"), completed.details.runId), "NAMED SECOND", "SECOND REPLY", a);
  const direct = await workflow.call("Continue through the direct Pi tool", "workflow_run", { name: "subagent-false", args: { task: "NAMED THIRD" } });
  assert.equal(direct.details.status, "completed", text(direct.content));
  await assertChildTranscript(join(runRoot(a, "workflows"), direct.details.runId), "NAMED THIRD", "THIRD REPLY", a);
  const reopened = await first.call("Standalone gets the workflow results", "subagent", { agent: "worker", instance: "bob", task: "NAMED REOPENED" });
  assert.equal(text(reopened.content), "REOPENED REPLY");
  const history = await first.call("Inspect standalone named tasks", "subagent_history");
  assert.equal(history.details.runs.length, 2, "workflow tasks do not leak into standalone history");
  await Promise.all([first.stop(), workflow.stop()]);
});

test("a fresh Pi discovers named conversations created only by workflows without launching a child", { timeout: 20_000, skip: process.platform !== "linux" }, async (t) => {
  const { a, b, launch, requests } = await fixture(t);
  const source = launch(a);
  const result = await source.call("Create workflow-only instance", "workflow_run", { name: "workflow-only-instance" });
  assert.equal(result.details.status, "completed", text(result.content));
  await source.stop();
  const before = requests.length;
  const [same, other] = [launch(a), launch(b)];
  assert.deepEqual((await same.call("Show saved instances", "list_subagent_instances")).details, {
    instances: [{ instance: "workflow-only", agent: "worker", cwd: a }],
  });
  assert.deepEqual((await other.call("Show saved instances in another workspace", "list_subagent_instances")).details, { instances: [] });
  assert.equal(requests.length, before, "listing did not contact a child model");
  await Promise.all([same.stop(), other.stop()]);
});

for (const activity of ["agent", "subagent"]) for (const named of [false, true]) for (const wrote of [false, true]) {
  test(`${activity} ${named ? "persistent" : "fresh"}: explicit resume ${wrote ? "after a file write" : "during generation with tool grants"} without confirmation`, { timeout: 25_000, skip: named && process.platform !== "linux" }, async (t) => {
    const { a, held, released, launch, parentFile, requests } = await fixture(t, { workerTools: ["write"] });
    const caller = launch(a, parentFile);
    const task = wrote ? "EDIT BEFORE CRASH" : "RETRY CHILD AFTER CRASH";
    const args = { named, task, next: true };
    const pending = caller.call("Start the child and crash", "workflow_run", { name: `fault-${activity}`, args });
    const observed = Promise.race([held.promise.then(() => null), pending]);
    assert.equal(await observed.then((result) => result && text(result.content)), null, "the scripted child must reach the interruption point");
    const interrupted = assert.rejects(pending, /SIGKILL/);
    const assertFile = async () => {
      if (wrote) assert.equal(await readFile(join(a, "effect.txt"), "utf8"), "written once\n");
      else await assert.rejects(readFile(join(a, "effect.txt"), "utf8"), { code: "ENOENT" });
    };
    await assertFile();
    await caller.stop("SIGKILL");
    await Promise.all([interrupted, released.promise]);
    const reopened = launch(a, parentFile);
    const { details: { runs: [run] } } = await reopened.call("Find crashed run", "list_factorio_workflow_runs");
    assert.equal(requests.filter((request) => request.task === task).length, 1);
    assert.ok(!requests.some(({ task }) => task === "WORKFLOW CHILD TASK"));
    await assertFile();
    const result = await reopened.call("Resume interrupted retry", "workflow_resume", { name: `fault-${activity}`, args, runId: run.runId });
    assert.equal(result.details.status, "completed", text(result.content));
    assert.equal(result.details.resumed, true);
    assert.match(text(result.content), /RETRIED AFTER (?:WRITE|INTERRUPTION)/);
    const attempts = requests.filter((request) => request.task === task);
    assert.equal(attempts.length, 2);
    const history = attempts[1].messages.slice(0, -1);
    assert.equal(history.some(({ role, content }) => role === "user" && text(content) === task), named, "only Bob sees the old instruction");
    assert.equal(history.some(({ role }) => role === "tool"), named && wrote, "only Bob sees a prior tool result, if recorded");
    assert.equal(requests.filter(({ task }) => task === "WORKFLOW CHILD TASK").length, 1);
    if (wrote) assert.equal(await readFile(join(a, "effect.txt"), "utf8"), "written again\n");
    else await assertFile();
    await reopened.stop();
  });
}

for (const activity of ["agent", "subagent"]) for (const named of [false, true]) {
  for (const boundary of ["before-start", "before-result", "after-result", "failed-start", "failed-result"]) {
    test(`${activity} ${named ? "persistent" : "fresh"}: ${boundary}`, { timeout: 25_000, skip: named && process.platform !== "linux" }, async (t) => {
      const { a, launch, parentFile, requests } = await fixture(t, { workerTools: ["write"] });
      const failing = boundary.startsWith("failed");
      const point = boundary === "after-result" ? "next" : boundary.endsWith("start") ? activity === "agent" ? "start" : "activity" : "settled";
      const caller = launch(a, parentFile, { point, mode: failing ? "throw" : "kill" });
      const args = { named, task: "STANDALONE CHILD TASK", next: true };
      const input = { name: `fault-${activity}`, args };
      const pending = caller.call("Run with journal fault", "workflow_run", input);
      const starts = () => requests.filter(({ task }) => task === args.task).length;
      const nexts = () => requests.filter(({ task }) => task === "WORKFLOW CHILD TASK").length;
      if (failing) {
        const failed = await pending;
        assert.equal(failed.details.status, "failed", text(failed.content));
        assert.match(text(failed.content), /could not .*journal/i);
        assert.equal(starts(), boundary === "failed-start" ? 0 : 1);
        assert.equal(nexts(), 0);
        return caller.stop();
      }
      await assert.rejects(pending, /SIGKILL/);
      await caller.stop("SIGKILL");
      assert.equal(starts(), boundary === "before-start" ? 0 : 1);
      assert.equal(nexts(), 0);
      const reopened = launch(a, parentFile);
      const { details: { runs: [run] } } = await reopened.call("Find interrupted run", "list_factorio_workflow_runs");
      if (boundary === "after-result") {
        const changed = await reopened.call("Resume with different arguments", "workflow_resume", { ...input, args: { ...args, next: false }, runId: run.runId });
        assert.match(text(changed.content), /source or arguments changed/i);
        assert.equal(starts(), 1);
        assert.equal(nexts(), 0);
      }
      if (boundary === "before-result") {
        await assertChildTranscript(join(runRoot(a, "workflows"), run.runId), args.task, "STANDALONE CHILD RESULT", a);
      }
      const resume = { ...input, runId: run.runId };
      const result = await reopened.call("Resume interrupted run", "workflow_resume", resume);
      assert.equal(result.details.status, "completed", text(result.content));
      assert.match(text(result.content), /STANDALONE CHILD RESULT/);
      assert.equal(nexts(), 1);
      const next = requests.find(({ task }) => task === "WORKFLOW CHILD TASK");
      const oldAnswers = next.messages.filter(({ role, content }) => role === "assistant" && text(content) === "STANDALONE CHILD RESULT");
      const expectedStarts = boundary === "before-result" ? 2 : 1;
      assert.equal(oldAnswers.length, named ? expectedStarts : 0);
      assert.equal(starts(), expectedStarts, "a confirmed result is reused; only a missing settlement retries");
      await reopened.stop();
    });
  }
}

for (const named of [false, true]) {
  const kind = named ? "persistent" : "fresh";
  test(`${kind}: wait timeout creates no replacement; cancel and follow up`, { timeout: 20_000, skip: named && process.platform !== "linux" }, async (t) => {
    const { a, launch, held, released, requests } = await fixture(t, { workerTools: ["write"] });
    const caller = launch(a);
    const who = { agent: "worker", ...(named && { instance: "bob" }) };
    const waiting = await caller.call("Wait briefly", "subagent", { ...who, task: "INTERRUPTED CHILD TASK", timeoutMs: 20 });
    assert.ok(waiting.details.runId, text(waiting.content));
    await held.promise;
    const again = await caller.call("Wait again without restarting", "subagent_wait", { runId: waiting.details.runId, timeoutMs: 20 });
    assert.equal(again.details.runId, waiting.details.runId);
    const stopped = await caller.call("Cancel live task", "subagent_wait", { runId: waiting.details.runId, cancel: true });
    assert.equal(stopped.details.status, "cancelled", text(stopped.content));
    await released.promise;
    const next = await caller.call("Inspect after cancel", "subagent", { ...who, task: "INSPECT WITHOUT EDITS" });
    assert.equal(text(next.content), "INSPECTED WITHOUT EDITS");
    assert.deepEqual(requests.map(({ task }) => task), ["INTERRUPTED CHILD TASK", "INSPECT WITHOUT EDITS"]);
    await caller.stop();
  });
  test(`${kind}: tool-enabled stall never retries; a deliberate follow-up still runs`, { timeout: 20_000, skip: named && process.platform !== "linux" }, async (t) => {
    const { a, launch, requests } = await fixture(t, { workerTools: ["write"], generationTimeout: 700 });
    const caller = launch(a);
    const who = { agent: "worker", ...(named && { instance: "bob" }) };
    const stalled = await caller.call("Stall with grants", "subagent", { ...who, task: "STALL CHILD TASK" });
    assert.match(text(stalled.content), /stalled/i);
    assert.notEqual(stalled.details.status, "completed");
    const next = await caller.call("Inspect after stall", "subagent", { ...who, task: "INSPECT WITHOUT EDITS" });
    assert.equal(text(next.content), "INSPECTED WITHOUT EDITS");
    assert.deepEqual(requests.map(({ task }) => task), ["STALL CHILD TASK", "INSPECT WITHOUT EDITS"]);
    await caller.stop();
  });
  for (const path of ["standalone", "agent", "subagent"]) for (const afterTool of [false, true]) {
    test(`${kind} ${path}: primary provider failure ${afterTool ? "after a write does not switch models" : "uses the configured fallback"}`, { timeout: 25_000, skip: named && process.platform !== "linux" }, async (t) => {
      const { a, launch, parentFile, requests } = await fixture(t, { workerTools: ["read", "write", "bash"], fallback: afterTool ? "after-tool" : true });
      const caller = launch(a, parentFile);
      const task = "STANDALONE CHILD TASK";
      const result = path === "standalone"
        ? await caller.call("Try configured fallback", "subagent", { agent: "worker", ...(named && { instance: "bob" }), task })
        : await caller.call("Try configured fallback in a workflow", "workflow_run", { name: `fault-${path}`, args: { named, task } });
      if (afterTool) {
        assert.match(text(result.content), /failed|did not finish.*model/i);
        assert.equal(await readFile(join(a, "before-error.txt"), "utf8"), "write happened\n");
        assert.deepEqual(requests.map(({ model }) => model), ["primary", "primary"]);
      } else {
        assert.match(text(result.content), /STANDALONE CHILD RESULT/);
        assert.deepEqual(requests.map(({ model }) => model), ["primary", "fixture"]);
      }
      await caller.stop();
    });
  }
  for (const path of ["standalone", "agent", "subagent"]) {
    const invoke = (caller, prompt, task, extra) => path === "standalone"
      ? caller.call(prompt, "subagent", { agent: "worker", ...(named && { instance: "bob" }), task })
      : caller.call(prompt, "workflow_run", { name: `fault-${path}`, args: { named, task, requireSuccess: true, ...extra } });
    test(`${kind} ${path}: child SIGKILL during generation fails; repeat the exact same task`, { timeout: 25_000, skip: process.platform !== "linux" }, async (t) => {
      const { a, launch, parentFile, held, released, requests, killChild } = await fixture(t, { workerTools: ["read", "write", "bash"] });
      const caller = launch(a, parentFile);
      const result = invoke(caller, "Start child before killing it", "KILL CHILD ONCE");
      assert.equal(await Promise.race([held.promise.then(() => "held"), result.then((value) => text(value.content))]), "held");
      await killChild();
      const died = await result;
      assert.match(text(died.content), /child (?:exited|connection failed)/i);
      assert.notEqual(died.details.status, "completed");
      await released.promise;
      assert.equal(requests.length, 1, "the killed child was not silently rerun");
      const repeated = await invoke(caller, "Repeat the same task", "KILL CHILD ONCE");
      assert.match(text(repeated.content), /REPEATED TASK SUCCEEDED/);
      assert.deepEqual(requests.map(({ task }) => task), ["KILL CHILD ONCE", "KILL CHILD ONCE"]);
      await caller.stop();
    });
    test(`${kind} ${path}: child SIGKILL while Bash runs reports unknown effects`, { timeout: 25_000, skip: process.platform !== "linux" }, async (t) => {
      const { a, launch, parentFile, requests, killChild } = await fixture(t, { workerTools: ["read", "write", "bash"] });
      const caller = launch(a, parentFile);
      const result = invoke(caller, "Start and interrupt a real Bash tool", "RUN SHELL BEFORE CRASH", { continueOnError: true, requireSuccess: false, next: true });
      const pidFile = join(a, "fixture-shell.pid");
      let shell;
      const cleanup = async () => {
        if (shell > 1 && await readlink(`/proc/${shell}/cwd`).catch(() => "") === a) {
          try { process.kill(shell, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
        }
      };
      t.after(cleanup);
      await waitUntil(async () => {
        shell = Number(await readFile(pidFile, "utf8").catch(() => ""));
        return shell > 1 && await readFile(join(a, "fixture-shell.txt"), "utf8").catch(() => "") === "started\n";
      });
      await killChild();
      const died = await result;
      assert.match(text(died.content), /unknown|exited.*during a tool call/i);
      assert.notEqual(died.details.status, "completed");
      assert.equal(requests.length, 1, "crashing Bash never restarts or switches models");
      assert.equal(await readFile(join(a, "fixture-shell.txt"), "utf8"), "started\n");
      if (path !== "standalone") {
        const { details: { runs: [run] } } = await caller.call("Read the failed workflow status", "list_factorio_workflow_runs");
        const entries = (await readFile(join(runRoot(a, "workflows"), run.runId, "journal.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
        if (path === "subagent") {
          assert.equal(entries.filter(({ kind }) => kind === "activity").length, 1);
          assert.equal(entries.some(({ kind }) => kind === "settled"), false, "an unconfirmed tool call is not a settled failure");
        } else assert.ok(entries.some(({ kind, record }) => kind === "agent" && record.kind === "uncertain"));
      }
      await cleanup();
      await caller.stop();
    });
    for (const fallback of [false, true]) {
      test(`${kind} ${path}: model transport disconnect ${fallback ? "uses configured fallback" : "fails without a fallback"}`, { timeout: 25_000, skip: named && process.platform !== "linux" }, async (t) => {
        const { a, launch, parentFile, requests, unavailableRequests } = await fixture(t, { workerTools: ["read", "write", "bash"], unavailable: true, fallback });
        const caller = launch(a, parentFile);
        const result = await invoke(caller, "Run with disconnected provider", "STANDALONE CHILD TASK");
        assert.ok(unavailableRequests() > 0, "the model connection actually failed at the transport");
        if (fallback) {
          if (!requests.length && path === "standalone") {
            const dir = join(runRoot(a, "subagents"), result.details.historyId);
            for (const file of (await readdir(dir, { recursive: true })).filter((name) => name.endsWith(".jsonl"))) {
              for (const row of (await readFile(join(dir, file), "utf8")).trim().split("\n").map(JSON.parse)) {
                if (row.message?.errorMessage) t.diagnostic(row.message.errorMessage);
              }
            }
          }
          assert.match(text(result.content), /STANDALONE CHILD RESULT/);
          assert.deepEqual(requests.map(({ model }) => model), ["fixture"]);
        } else {
          assert.match(text(result.content), /did not finish.*model/i);
          assert.notEqual(result.details.status, "completed");
          assert.deepEqual(requests, []);
        }
        await caller.stop();
      });
    }
  }
  test(`${kind}: invalid structured output, denied tool and truncated response cannot pass unnoticed`, { timeout: 20_000, skip: named && process.platform !== "linux" }, async (t) => {
    const { a, launch, parentFile } = await fixture(t, { workerTools: ["read", "bash"] });
    const caller = launch(a, parentFile);
    const invalid = await caller.call("Reject prose for a structured task", "workflow_run", { name: "fault-agent", args: { named, task: "INVALID STRUCTURED OUTPUT", structured: true } });
    assert.match(text(invalid.content), /did not finish with a valid standalone structured_output/i);
    const who = { agent: "worker", ...(named && { instance: "bob" }) };
    const denied = await caller.call("Call a tool not granted to the child", "subagent", { ...who, task: "DENIED CHILD WRITE" });
    assert.equal(text(denied.content), "WRITE WAS DENIED");
    await assert.rejects(readFile(join(a, "denied.txt")), { code: "ENOENT" });
    const truncated = await caller.call("Truncate the response", "subagent", { ...who, task: "PROVIDER OUTPUT LIMIT" });
    assert.match(text(truncated.content), /output limit/i);
    assert.notEqual(truncated.details.status, "completed");
    await caller.stop();
  });
}

test("a damaged named transcript is rejected without overwriting it or preventing fresh work", { timeout: 20_000, skip: process.platform !== "linux" }, async (t) => {
  const { a, launch, requests } = await fixture(t);
  const caller = launch(a);
  const who = { agent: "worker", instance: "bob" };
  assert.equal((await caller.call("Create Bob", "subagent", { ...who, task: "STANDALONE CHILD TASK" })).details.status, "completed");
  const path = join(namedDir(a, "bob"), "session.jsonl");
  const damaged = `${await readFile(path, "utf8")}{\"type\":"`;
  await writeFile(path, damaged);
  const result = await caller.call("Use a damaged conversation", "subagent", { ...who, task: "MUST NOT RUN" });
  assert.equal(result.details.status, "failed");
  assert.match(text(result.content), /incomplete|invalid/i);
  assert.equal(await readFile(path, "utf8"), damaged);
  const fresh = await caller.call("Run independent fresh work", "subagent", { agent: "worker", task: "INSPECT WITHOUT EDITS" });
  assert.equal(text(fresh.content), "INSPECTED WITHOUT EDITS");
  assert.deepEqual(requests.map(({ task }) => task), ["STANDALONE CHILD TASK", "INSPECT WITHOUT EDITS"]);
  await caller.stop();
});

test("an interrupted ordinary workflow does not block a new instruction to the same named instance", { timeout: 25_000, skip: process.platform !== "linux" }, async (t) => {
  const { a, launch, held, released, requests } = await fixture(t);
  const workflow = launch(a);
  const interrupted = assert.rejects(workflow.call("Start named workflow child", "workflow_run", { name: "subagent-false", args: { task: "INTERRUPTED CHILD TASK" } }), /SIGKILL/);
  await held.promise;
  await workflow.stop("SIGKILL");
  await Promise.all([interrupted, released.promise]);
  const standalone = launch(a);
  const status = await standalone.call("Find interrupted named run", "list_factorio_workflow_runs");
  const [run] = status.details.runs;
  assert.equal(run.status, "interrupted");
  const followUp = await standalone.call("Give interrupted Bob a different instruction", "subagent", { agent: "worker", instance: "bob", task: "INSPECT WITHOUT EDITS" });
  assert.equal(text(followUp.content), "INSPECTED WITHOUT EDITS");
  assert.deepEqual(requests.map(({ task }) => task), ["INTERRUPTED CHILD TASK", "INSPECT WITHOUT EDITS"]);
  await standalone.stop();
});

test("a new named instance applies fork once", { timeout: 30_000, skip: process.platform !== "linux" }, async (t) => {
  const { a, launch, summaries } = await fixture(t);
  const caller = launch(a);
  const profile = { agent: "worker", instance: "bob", context: "fork" };
  const first = await caller.call("Seed Bob from the caller", "subagent", { ...profile, task: "NAMED SEED" });
  assert.equal(first.details.status, "completed", text(first.content));
  const second = await caller.call("Reuse Bob without reseeding", "subagent", { ...profile, task: "NAMED SEED AGAIN" });
  assert.equal(second.details.status, "completed", text(second.content));
  assert.equal(summaries.length, 1);
  await caller.stop();
});

test("a hard-killed named task stays unconfirmed but another instruction can use its transcript", { timeout: 30_000, skip: process.platform !== "linux" }, async (t) => {
  const { a, launch, held, released, requests } = await fixture(t);
  const bob = { agent: "worker", instance: "bob" };
  const caller = launch(a);
  const interrupted = assert.rejects(caller.call("Start named child", "subagent", { ...bob, task: "INTERRUPTED CHILD TASK" }), /SIGKILL/);
  await held.promise;
  const waiting = launch(a);
  const abandoned = assert.rejects(waiting.call("Queue an abandoned task", "subagent", { ...bob, task: "MUST NOT RUN ABANDONED" }), /SIGKILL/);
  const dir = namedDir(a, "bob");
  await waitUntil(async () => (await readdir(join(dir, "queue"))).filter((name) => name.endsWith(".ticket")).length === 2);
  await waiting.stop("SIGKILL");
  await abandoned;
  await caller.stop("SIGKILL");
  await Promise.all([interrupted, released.promise]);
  const reopened = launch(a);
  const state = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
  historyId(state.pending);
  const continued = await reopened.call("Give Bob a new instruction", "subagent", { ...bob, task: "INSPECT WITHOUT EDITS" });
  assert.equal(text(continued.content), "INSPECTED WITHOUT EDITS");
  const history = await reopened.call("Find interrupted Bob", "subagent_history");
  assert.ok(history.details.runs.some(({ id, instance, status }) => id === state.pending && instance === "bob" && status === "unsettled"));
  await assertChildTranscript(dir, "INTERRUPTED CHILD TASK", undefined, a);
  assert.deepEqual(requests.map(({ task }) => task), ["INTERRUPTED CHILD TASK", "INSPECT WITHOUT EDITS"]);
  assert.deepEqual(await readdir(join(dir, "queue")), [], "dead callers’ tickets did not block the reopened caller");
  await reopened.stop();
});
