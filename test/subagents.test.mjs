import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { discoverAgents } from "../src/features/subagents/agents.ts";
import { registerSubagents } from "../src/features/subagents/index.ts";

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), "factorio-agents-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, "project");
  const agentDir = join(dir, "config");
  await mkdir(join(cwd, ".pi", "extensions", "pi-factorio", "agents"), { recursive: true });
  await mkdir(join(agentDir, "agents"), { recursive: true });
  const define = (source, file, definition) => writeFile(join(source === "project" ? join(cwd, ".pi", "extensions", "pi-factorio") : agentDir, "agents", `${file}.md`), definition);
  return { cwd, agentDir, define };
}

const definition = (name, description, tools = "[]") => `---\nname: ${name}\ndescription: ${description}\ntools: ${tools}\n---\nReturn a concrete answer.\n`;

test("discovery requires project trust and rejects ambiguous or broad grants", async (t) => {
  const { cwd, agentDir, define } = await project(t);
  await define("user", "reader", definition("reader", "Global reader"));
  await define("project", "reader", definition("reader", "Local reader", "[read, questionnaire]"));
  await define("project", "wild", definition("wild", "Too broad", "'read*'"));
  await define("project", "modifier", definition("modifier", "A CLI modifier", "'-bash'"));
  await define("project", "a", definition("dup", "A"));
  await define("project", "b", definition("dup", "B"));
  const untrusted = await discoverAgents(cwd, false, agentDir);
  assert.deepEqual(untrusted.agents, []);
  assert.deepEqual(untrusted.errors, []);
  const trusted = await discoverAgents(cwd, true, agentDir);
  assert.deepEqual(trusted.agents.map(({ description, tools }) => [description, tools]), [["Local reader", ["read", "questionnaire"]]]);
  assert.match(trusted.errors.join("\n"), /exact names/);
  assert.match(trusted.errors.join("\n"), /Duplicate agent name/);
});

function harness(cwd, run, grants = [], toolOverrides = {}, disabled = []) {
  const tools = new Map();
  const hooks = new Map();
  const commands = new Map();
  const nested = [];
  const parameters = Type.Object({ value: Type.String() });
  registerSubagents({
    on: (name, handler) => hooks.set(name, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command),
    getActiveTools: () => [...tools.keys(), ...grants].filter((name) => !disabled.includes(name)),
    getAllTools: () => [...tools.values(), ...grants.map((name) => ({ name, description: "Arbitrary parent tool", parameters, ...toolOverrides[name] }))],
  }, run);
  const ctx = {
    cwd, isProjectTrusted: () => true, tools: grants.map((name) => ({ name })),
    executeTool: async (...args) => { nested.push(args); return { result: { content: [], details: { normal: true } }, isError: false }; },
  };
  const submit = (input, signal) => tools.get("subagent").execute("run-1", input, signal, undefined, ctx);
  const call = (agent, signal) => submit({ tasks: [{ agent, task: "A task" }] }, signal);
  const control = (name, input, signal, owner = ctx) => tools.get(name).execute(name, input, signal, undefined, owner);
  return { tools, commands, nested, ctx, call, submit, control, reload: () => hooks.get("session_shutdown")() };
}

test("one launcher requires only agent and task per entry and runs a locked profile unchanged", async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "reader", definition("reader", "Read only", "[read]").replace("\ntools:", "\nallowOverride: false\ntools:"));
  const launches = [];
  const h = harness(cwd, async (options) => { launches.push(options); return { status: "completed", text: "RESULT" }; });
  const schema = h.tools.get("subagent").parameters;
  assert.equal(h.tools.has("subagent_run"), false);
  assert.deepEqual(schema.required, ["tasks"]);
  assert.deepEqual(schema.properties.tasks.items.required, ["agent", "task"]);
  assert.equal(schema.additionalProperties, false);
  const result = await h.submit({ tasks: [{ agent: "reader", task: "Read a fixture" }] });
  assert.equal(result.content[0].text, "RESULT");
  assert.deepEqual(launches.map(({ task, localTools }) => [task, localTools]), [["Read a fixture", ["read"]]]);
});

test("direct command runs fresh without a model-issued parent call and cancels via Escape", async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "reader", definition("reader", "Read only"));
  await define("project", "interactive", definition("interactive", "Needs a caller", "[questionnaire]"));
  await define("project", "supervised", definition("supervised", "Needs a supervisor", "[ask_supervisor]"));
  const started = Promise.withResolvers();
  const h = harness(cwd, async ({ task, parentTools, parentContext, signal }) => {
    assert.deepEqual(parentTools, []);
    assert.equal(parentContext, undefined);
    assert.equal(task, "Direct task");
    started.resolve();
    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return { status: "cancelled", text: "Direct task cancelled" };
  });
  let input;
  const notices = [];
  const result = h.commands.get("subagents").handler("", {
    mode: "tui", cwd, hasUI: true, isIdle: () => true, isProjectTrusted: () => true,
    ui: {
      select: async (_title, choices) => { assert.deepEqual(choices, ["reader"]); return "reader"; },
      editor: async () => "Direct task",
      onTerminalInput: (handler) => { input = handler; return () => { input = undefined; }; },
      notify: (text) => notices.push(text), setStatus() {},
    },
  });
  await started.promise;
  assert.deepEqual(input("\u001b"), { consume: true });
  await result;
  assert.equal(input, undefined);
  assert.match(notices.join("\n"), /cancelled/i);
  assert.deepEqual(h.nested, []);
});

test("only skills is accepted; named skills still require read and inert fields do not read files", async (t) => {
  const { cwd, define } = await project(t);
  const yaml = (name, config, tools = "[]") => definition(name, "Fixture", tools).replace("\n---\nReturn", `\n${config}\n---\nReturn`);
  await define("project", "blocked", yaml("blocked", "skills: [fixture]"));
  await define("project", "legacy", yaml("legacy", "skill: fixture"));
  await define("project", "compatible", yaml("compatible", "skills: []\nskillPath: /not/read\ndefaultReads: /not/read\nmemory: { scope: project, path: missing.md }"));
  await writeFile(join(cwd, "MEMORY.md"), "PROJECT MEMORY SENT TO CHILD");
  await define("project", "memory", yaml("memory", "memory: { scope: project, path: MEMORY.md }"));
  await define("project", "escape", yaml("escape", "memory: { scope: project, path: ../outside.md }"));
  const launches = [];
  const h = harness(cwd, async (options) => { launches.push(options); return { status: "completed", text: "done" }; });
  assert.match((await h.call("blocked")).content[0].text, /does not grant the native read tool/);
  assert.match((await h.control("list_agents", {})).content[0].text, /use "skills"/);
  assert.match((await h.call("legacy")).content[0].text, /No configured subagent named legacy/);
  assert.match((await h.call("escape")).content[0].text, /must stay within its scope/);
  assert.equal((await h.call("compatible")).details.status, "completed");
  assert.equal((await h.call("memory")).details.status, "completed");
  assert.equal(launches.length, 2);
  assert.doesNotMatch(launches[0].instructions, /Agent Memory|not.read/);
  assert.match(launches[1].instructions, /## Agent Memory\n\nPROJECT MEMORY SENT TO CHILD/);
});

test("attached-only calls reject detachment before any member of the batch starts", async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "test-attached", definition("test-attached", "Run to completion"));
  await define("project", "test-supervised", definition("test-supervised", "May pause", "[ask_supervisor]"));
  const launches = [];
  const h = harness(cwd, async ({ task }) => {
    launches.push(task);
    return { status: "completed", text: task };
  });
  const task = { agent: "test-attached", task: "First task" };
  assert.match((await h.submit({ tasks: [task], attachedOnly: true, timeoutMs: 20 })).content[0].text, /cannot set a wait limit/);
  assert.match((await h.submit({ tasks: [task, { agent: "test-supervised", task: "Second task" }], attachedOnly: true })).content[0].text, /granted ask_supervisor.*attached-only/);
  assert.deepEqual(launches, []);
  assert.equal((await h.submit({ tasks: [task], attachedOnly: true })).details.status, "completed");
  assert.deepEqual(launches, [task.task]);
  assert.deepEqual((await h.control("subagent_wait", { status: true })).details, { runs: [] });
});

test("list and run only use the trusted workspace profiles",  async (t) => {
  const { cwd, agentDir, define } = await project(t);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  await define("user", "shared", definition("reviewer", "Personal reviewer", "[ls]"));
  await define("user", "only", definition("personal-helper", "Only in user config"));
  await define("project", "shared", definition("reviewer", "Project reviewer", "[read]"));
  await define("project", "only", definition("project-helper", "Only in the project"));

  const launches = [];
  const h = harness(cwd, async ({ parentTools, localTools }) => {
    assert.deepEqual(parentTools, []);
    launches.push(localTools ?? []);
    return { status: "completed", text: "done" };
  });
  const list = async () => (await h.control("list_agents", {})).details.agents.map(({ name, source }) => `${source}:${name}`);
  const task = { agent: "reviewer", task: "Review a change" };

  for (const name of ["list_agents", "subagent"]) {
    assert.equal(Object.hasOwn(h.tools.get(name).parameters.properties, "agentScope"), false);
  }
  assert.deepEqual(await list(), ["project:project-helper", "project:reviewer"]);
  assert.equal((await h.submit({ tasks: [task] })).isError, false);
  assert.equal((await h.submit({ tasks: [task, { ...task, agent: "personal-helper" }] })).isError, true);
  assert.deepEqual(launches, [["read"]]);

  // An invalid project definition must not silently run a different agent.
  await define("project", "shared", definition("reviewer", "Invalid override", "'read*'"));
  assert.equal((await h.submit({ tasks: [task] })).isError, true);
  assert.equal(launches.length, 1);

  h.ctx.isProjectTrusted = () => false;
  assert.deepEqual(await list(), []);
  assert.equal((await h.submit({ tasks: [{ ...task, agent: "project-helper" }] })).isError, true);
  assert.equal((await h.submit({ tasks: [task] })).isError, true);
  assert.equal(launches.length, 1);
});

test("launch profiles distinguish explicit settings from defaults and keep labels out of the runner", async (t) => {
  const { cwd, agentDir, define } = await project(t);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  await define("project", "profile", `---\nname: profile\ndescription: Profile test\npackage: QA\nmodel: provider/example:high\nthinking: low\nsystemPromptMode: replace\ntimeoutMs: "4500"\ntools: []\n---\nPrivate instructions.\n`);
  await define("project", "append", `---\nname: append\ndescription: Append test\nthinking: "false"\nsystemPromptMode: append\ntools: []\n---\nPrivate instructions.\n`);
  await define("project", "invalid", `---\nname: invalid\ndescription: Invalid profile\ntimeoutMs: -1\n---\nPrivate instructions.\n`);
  const launches = [];
  const h = harness(cwd, async ({ instructions, model, thinking, systemPromptMode, timeoutMs, package: group }) => {
    launches.push({ instructions, model, thinking, systemPromptMode, timeoutMs, group });
    return { status: "completed", text: "done" };
  });
  const list = await h.control("list_agents", {});
  assert.match(list.content[0].text, /Profile test \[QA\].*tools: none/);
  assert.match(list.content[0].text, /timeoutMs must be a positive integer/);
  assert.doesNotMatch(JSON.stringify(list), /Private instructions/);
  assert.equal((await h.call("profile")).details.status, "completed");
  h.ctx.model = { provider: "parent", id: "active" };
  assert.equal((await h.call("append")).details.status, "completed");
  assert.deepEqual(launches, [
    { instructions: "Private instructions.", model: "provider/example", thinking: "high", systemPromptMode: "replace", timeoutMs: 4500, group: undefined },
    { instructions: "Private instructions.", model: "parent/active", thinking: undefined, systemPromptMode: undefined, timeoutMs: undefined, group: undefined },
  ]);
});

test("per-call overrides replace the model and Markdown body without changing profile settings", async (t) => {
  const { cwd, define } = await project(t);
  const profile = definition("reviewer", "Fixture", "[read]").replace("tools: [read]",
    "tools: [read]\nmodel: provider/default:high\nfallbackModels: [provider/fallback]\nsystemPromptMode: replace\ncompletionGuard: true\nextensions: []");
  await define("project", "reviewer", profile);
  const launches = [];
  const h = harness(cwd, async (options) => { launches.push(options); return { status: "completed", text: "done" }; });
  const overrides = { model: "provider/other", instructions: "Only review correctness." };
  assert.notEqual((await h.submit({ tasks: [{ agent: "reviewer", task: "Original task", overrides }] })).isError, true);
  assert.notEqual((await h.submit({ tasks: [{ agent: "reviewer", task: "Another task" },
    { agent: "reviewer", task: "New task", overrides: { instructions: "Focus on docs." } }] })).isError, true);
  const [changed, original, instructionsOnly] = launches;
  assert.equal(changed.task, "Original task");
  assert.equal(changed.model, "provider/other");
  assert.equal(changed.thinking, "high");
  assert.equal(changed.fallbackModels, undefined);
  assert.equal(changed.systemPromptMode, "replace");
  assert.deepEqual(changed.localTools, ["read"]);
  assert.match(changed.instructions, /^Only review correctness\.\n\n## Completion guard/);
  assert.equal(original.model, "provider/default");
  assert.match(original.instructions, /^Return a concrete answer\./);
  assert.equal(original.fallbackModels[0].model, "provider/fallback");
  assert.match(instructionsOnly.instructions, /^Focus on docs\./);
  assert.equal(instructionsOnly.fallbackModels[0].model, "provider/fallback");
});

test("frontmatter overrides replace effective settings for one batch entry only", async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "reviewer", definition("reviewer", "Fixture", "[read]").replace("tools: [read]", [
    "tools: [read]", "model: provider/original:high", "fallbackModels: [provider/fallback]", "extensions: []", "defaultContext: fresh",
    "systemPromptMode: replace", "completionGuard: true", "turnBudget: { maxTurns: 10, graceTurns: 4 }",
  ].join("\n")));
  const launches = [];
  const h = harness(cwd, async (options) => { launches.push(options); return { status: "completed", text: "done" }; });
  const overrides = {
    model: "provider/replacement", thinking: "low", fallbackModels: ["provider/explicit:off"], tools: "grep,ls",
    systemPromptMode: "append", completionGuard: false, timeoutMs: 1000, turnBudget: { maxTurns: 8 },
    toolBudget: { hard: 3, block: "*" }, extensions: [], subagentOnlyExtensions: [],
  };
  assert.notEqual((await h.submit({ tasks: [{ agent: "reviewer", task: "Override", overrides },
    { agent: "reviewer", task: "Original" }] })).isError, true);
  const [patched, original] = launches;
  assert.equal(patched.model, "provider/replacement");
  assert.equal(patched.thinking, "low");
  assert.deepEqual(patched.fallbackModels, [{ model: "provider/explicit", thinking: "off" }]);
  assert.deepEqual(patched.localTools, ["grep", "ls"]);
  assert.equal(patched.timeoutMs, 1000);
  assert.deepEqual(patched.turnBudget, { maxTurns: 8, graceTurns: 1 });
  assert.deepEqual(patched.toolBudget, { hard: 3, block: "*" });
  assert.equal(patched.systemPromptMode, undefined);
  assert.equal(patched.instructions, "Return a concrete answer.");
  assert.deepEqual(original.localTools, ["read"]);
  assert.equal(original.thinking, "high");
  assert.equal(original.systemPromptMode, "replace");
  assert.deepEqual(original.turnBudget, { maxTurns: 10, graceTurns: 4 });
  assert.match(original.instructions, /Completion guard/);
});

test("a locked agent rejects overrides before any child in the batch starts", async (t) => {
  const { cwd, agentDir, define } = await project(t);
  await define("project", "locked", definition("locked", "Locked fixture").replace("tools:", "allowOverride: false\ntools:"));
  await define("project", "open", definition("open", "Open fixture").replace("tools:", "allowOverride: true\ntools:"));
  await define("project", "invalid", definition("invalid", "Invalid fixture").replace("tools:", "allowOverride: null\ntools:"));
  const { agents, errors } = await discoverAgents(cwd, true, agentDir);
  assert.deepEqual(agents.map(({ name, allowOverride }) => [name, allowOverride]), [["locked", false], ["open", true]]);
  assert.match(errors.join("\n"), /Invalid agent allowOverride/);
  const launches = [];
  const h = harness(cwd, async (options) => { launches.push(options); return { status: "completed", text: "done" }; });
  const locked = { agent: "locked", task: "A task", overrides: {} };
  const rejected = await h.submit({ tasks: [{ agent: "open", task: "Good task" }, locked] });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /locked.*allowOverride: false.*Remove `overrides`/);
  for (const overrides of [null, { instructions: 123 }, { instructions: " " }, { model: "bad value" }, { tools: ["write*"] }, { name: "locked" }, { allowOverride: true }, { configRoot: "/tmp" }, { turnBudget: { maxTurns: "3" } }, { skill: [] }, { skill: [], skills: [] }]) {
    const decline = await h.submit({ tasks: [{ agent: "open", task: "A task", overrides }] });
    assert.equal(decline.isError, true);
    assert.match(decline.content[0].text, /overrides/);
  }
  assert.equal(launches.length, 0);
  assert.notEqual((await h.call("locked")).isError, true);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].task, "A task");
});

test("only supported caller tools use the caller dispatcher", async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "unit", definition("factorio-test-map", "Unit test", "[read, questionnaire]"));
  await define("project", "custom", definition("custom-tool", "Not a caller endpoint", "[echo_local]").replace("tools:", "extensions: []\ntools:"));
  const h = harness(cwd, async ({ parentTools, localTools, signal }) => {
    assert.deepEqual(localTools, ["read"]);
    assert.deepEqual(parentTools.map(({ name }) => name), ["questionnaire"]);
    assert.equal((await parentTools[0].invoke({ value: "hi" }, signal)).result.details.normal, true);
    return { status: "completed", text: "done" };
  }, ["questionnaire", "echo_local"]);
  assert.deepEqual([...h.tools.keys()].sort(), ["list_agents", "list_subagent_instances", "subagent", "subagent_history", "subagent_reply", "subagent_wait"]);
  const { historyId, ...mapResult } = (await h.call("factorio-test-map")).details;
  assert.match(historyId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(mapResult, { agent: "factorio-test-map", status: "completed" });
  assert.match((await h.call("custom-tool")).content[0].text, /Tool echo_local is not available/);
  assert.equal(h.nested.length, 1);
  assert.deepEqual(h.nested[0].slice(0, 2), ["questionnaire", { value: "hi" }]);
  assert.equal(h.nested[0][2].signal.aborted, false);
});

test("legacy Ask grants follow normal tool availability checks", async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "old", definition("old", "Legacy human grant", "[ask]").replace("tools:", "extensions: []\ntools:"));
  await define("project", "plain", definition("plain", "No grant").replace("tools:", "extensions: []\ntools:"));
  let starts = 0;
  const h = harness(cwd, async () => { starts++; return { status: "completed", text: "done" }; }, ["ask", "questionnaire"]);
  for (const task of [{ agent: "old", task: "old profile" }, { agent: "plain", task: "old override", overrides: { tools: ["ask"] } }]) {
    const result = await h.submit({ tasks: [{ agent: "plain", task: "Good sibling" }, task] });
    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.includes(`Tool ask is not available for subagent ${task.agent}.`));
  }
  assert.deepEqual(h.nested, []);
  assert.equal(starts, 0);
  assert.equal((await h.submit({ tasks: [{ agent: "old", task: "Migrate the grant", overrides: { tools: ["questionnaire"] } }] })).isError, false);
  assert.equal(starts, 1);
});

test("single and parallel tasks resolve working directories without changing parent tool dispatch or discovery", async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "unit", definition("directory-agent", "Parent catalog", "[read]"));
  const childDir = join(cwd, "packages", "one");
  await mkdir(join(childDir, ".pi", "extensions", "pi-factorio", "agents"), { recursive: true });
  await writeFile(join(childDir, ".pi", "extensions", "pi-factorio", "agents", "unit.md"), definition("directory-agent", "Do not discover me"));
  const launches = [];
  const h = harness(cwd, async (options) => {
    launches.push(options);
    return { status: "completed", text: "done" };
  });
  const task = { agent: "directory-agent", task: "Read the status" };
  assert.equal((await h.submit({ tasks: [{ ...task, cwd: "packages/one" }] })).isError, false);
  assert.equal((await h.submit({ tasks: [task, { ...task, cwd: childDir }] })).isError, false);
  assert.deepEqual(launches.map(({ cwd }) => cwd), [await realpath(childDir), cwd, await realpath(childDir)]);
  assert.ok(launches.every(({ parentContext }) => parentContext === undefined));
  assert.ok(launches.every(({ localTools, parentTools }) => localTools[0] === "read" && parentTools.length === 0));
  assert.deepEqual(h.nested, []);
});

test("preflight rejects a bad working directory or context before starting any task", async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "unit", definition("directory-agent", "A test agent"));
  await writeFile(join(cwd, "file.txt"), "not a directory");
  await symlink(join(cwd, "missing"), join(cwd, "broken"));
  let launches = 0;
  const h = harness(cwd, async () => { launches++; return { status: "completed", text: "done" }; });
  const task = { agent: "directory-agent", task: "Check the path" };
  for (const invalid of [
    { cwd: "missing" }, { cwd: "file.txt" }, { cwd: "broken" }, { cwd: "   " },
    { cwd: "oops\nnewline" }, { context: "inherit" },
  ]) assert.equal((await h.submit({ tasks: [task, { ...task, ...invalid }] })).isError, true);
  for (const options of [{ cwd }, { context: "fork" }]) {
    assert.equal((await h.submit({ tasks: [task], ...options })).isError, true);
  }
  assert.equal(launches, 0);
});

test("batches overlap, retain input order, and report independent outcomes", { timeout: 2000 }, async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "unit", definition("parallel-agent", "Test a batch"));
  const waiting = new Map([["first", Promise.withResolvers()], ["second", Promise.withResolvers()]]);
  const both = Promise.withResolvers();
  let launched = 0;
  const h = harness(cwd, ({ task }) => {
    if (++launched === 2) both.resolve();
    return waiting.get(task).promise;
  });
  const tasks = [...waiting.keys()].map((task) => ({ agent: "parallel-agent", task }));
  const result = h.submit({ tasks });
  await Promise.race([both.promise, result.then(() => assert.fail("batch did not launch both agents"))]);
  waiting.get("second").resolve({ status: "completed", text: "second result" });
  waiting.get("first").resolve({ status: "failed", text: "first result" });
  const { details, isError } = await result;
  assert.equal(isError, true);
  assert.equal(new Set(details.results.map(({ historyId }) => historyId)).size, 2);
  assert.deepEqual(details.results.map(({ historyId: _id, ...result }) => result), [
    { agent: tasks[0].agent, status: "failed", text: "first result" },
    { agent: tasks[1].agent, status: "completed", text: "second result" },
  ]);
});

test("eight tasks fill at most four slots and refill in submission order without waiting for a wave", { timeout: 2000 }, async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "unit", definition("parallel-agent", "Test a batch"));
  const tasks = Array.from({ length: 8 }, (_, i) => ({ agent: "parallel-agent", task: `Task ${i + 1}` }));
  const launches = tasks.map(() => Promise.withResolvers());
  const outcomes = tasks.map(() => Promise.withResolvers());
  const started = [];
  let live = 0;
  let peak = 0;
  const h = harness(cwd, async ({ task }) => {
    const i = tasks.findIndex((item) => item.task === task);
    started.push(i);
    peak = Math.max(peak, ++live);
    launches[i].resolve();
    try { return await outcomes[i].promise; }
    finally { live--; }
  });
  assert.equal(h.tools.get("subagent").parameters.properties.tasks.maxItems, 8);
  const batch = h.submit({ tasks });
  const awaitLaunch = (i) => Promise.race([launches[i].promise, batch.then(() => assert.fail(`Task ${i + 1} did not launch`))]);
  await awaitLaunch(3);
  assert.deepEqual(started, [0, 1, 2, 3]);
  outcomes[2].reject(new Error("fixture failure"));
  await awaitLaunch(4);
  assert.deepEqual(started, [0, 1, 2, 3, 4]);
  for (const i of [4, 1, 5, 6, 7, 0, 3]) outcomes[i].resolve({ status: "completed", text: tasks[i].task });
  const result = await batch;
  assert.equal(result.isError, true);
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(peak, 4);
  assert.deepEqual(result.details.results.map(({ status, text }) => [status, text]), tasks.map(({ task }, i) => i === 2
    ? ["failed", "Could not run the subagent."] : ["completed", task]));
});

test("batch validates all tasks before launch and cancelling an active batch reaches every child", { timeout: 2000 }, async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "unit", definition("parallel-agent", "Test a batch"));
  const task = { agent: "parallel-agent", task: "child task" };
  const both = Promise.withResolvers();
  let launched = 0;
  let cancelled = 0;
  const h = harness(cwd, async ({ signal }) => {
    if (++launched === 4) both.resolve();
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    cancelled++;
    return { status: "cancelled", text: "cancelled" };
  });
  const tasks = Array(8).fill(task);
  for (const input of [{ tasks: [] }, { tasks: [...tasks, task] }, { ...task, tasks: [task] },
    { tasks: [...tasks.slice(0, 7), { ...task, agent: "unknown" }] }]) {
    assert.equal((await h.submit(input)).isError, true);
  }
  assert.equal(launched, 0);
  const controller = new AbortController();
  const result = h.submit({ tasks }, controller.signal);
  await Promise.race([both.promise, result.then(() => assert.fail("batch did not fill four slots"))]);
  controller.abort();
  assert.deepEqual((await result).details.results.map(({ status }) => status), Array(8).fill("cancelled"));
  assert.equal(launched, 4);
  assert.equal(cancelled, 4);
});

test("ask_supervisor is an explicit child grant and a reply resumes under the current parent call", { timeout: 2000 }, async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "plain", definition("plain", "No grant"));
  await define("project", "supervised", definition("supervised", "Explicit grant", "[ask_supervisor, questionnaire]"));
  const h = harness(cwd, async ({ parentTools, task, signal }) => {
    if (task === "plain task") {
      assert.deepEqual(parentTools, []);
      return { status: "completed", text: "plain" };
    }
    assert.deepEqual(parentTools.map(({ name }) => name), ["questionnaire", "ask_supervisor"]);
    const [echo, askSupervisor] = parentTools;
    const reply = await askSupervisor.invoke({ question: "Keep the old format?" }, signal);
    if (reply.isError) return { status: "cancelled", text: "cancelled" };
    assert.deepEqual(reply.result.details, { answer: "Keep it" });
    const next = await echo.invoke({ value: "after reply" }, signal);
    return { status: "completed", text: next.result.content[0].text };
  }, ["questionnaire"]);
  assert.equal(h.tools.has("ask_supervisor"), false);
  assert.equal((await h.submit({ tasks: [{ agent: "plain", task: "plain task" }] })).details.status, "completed");
  const starter = new AbortController();
  const { details: notice } = await h.call("supervised", starter.signal);
  assert.equal(notice.status, "waiting_for_supervisor");
  assert.equal(notice.question, "Keep the old format?");
  const { runId, questionId } = notice;
  starter.abort(); // The initial parent call no longer owns this run.
  assert.deepEqual((await h.control("subagent_wait", { runId })).details, notice);
  assert.equal((await h.submit({ tasks: [{ agent: "plain", task: "plain task" }] })).details.status, "completed");
  assert.equal((await h.control("subagent_reply", { runId, questionId: "wrong", answer: "Ignore" })).isError, true);
  assert.equal((await h.control("subagent_reply", { runId, questionId, answer: "Keep it" })).isError, false);
  assert.equal((await h.control("subagent_reply", { runId, questionId, answer: "Duplicate" })).isError, true);
  const owner = { ...h.ctx, executeTool: async (name, args) => ({ result: { content: [{ type: "text", text: `${name}: ${args.value}` }] }, isError: false }) };
  const final = await h.control("subagent_wait", { runId }, undefined, owner);
  const { historyId, ...supervisedResult } = final.details;
  assert.match(historyId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(supervisedResult, { agent: "supervised", status: "completed" });
  assert.equal(final.content[0].text, "questionnaire: after reply");
  assert.deepEqual(h.nested, []);
  assert.equal((await h.control("subagent_wait", { runId })).isError, true);
});

test("parallel supervisor handoff keeps siblings working and routes reverse-order replies by question ID", { timeout: 2000 }, async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "supervised", definition("supervised", "Explicit grant", "[ask_supervisor, questionnaire]"));
  await define("project", "plain", definition("plain", "No supervisor grant", "[questionnaire]"));
  const firstAsked = Promise.withResolvers();
  const releasePlain = Promise.withResolvers();
  const plainStarted = Promise.withResolvers();
  const received = new Map();
  const h = harness(cwd, async ({ parentTools, task, signal }) => {
    const [echo, askSupervisor] = parentTools;
    if (task === "plain") {
      assert.equal(askSupervisor, undefined);
      await firstAsked.promise;
      plainStarted.resolve();
      await releasePlain.promise;
      const ordinary = await echo.invoke({ value: "plain before pause" }, signal);
      assert.equal(ordinary.isError, false);
      return { status: "completed", text: "plain sibling finished" };
    }
    if (task === "B") await firstAsked.promise;
    const pending = askSupervisor.invoke({ question: `Question ${task}?` }, signal);
    if (task === "A") firstAsked.resolve();
    const reply = await pending;
    received.set(task, reply.result.details.answer);
    const ordinary = await echo.invoke({ value: task }, signal);
    return { status: "completed", text: `${ordinary.result.content[0].text}: ${reply.result.details.answer}` };
  }, ["questionnaire"]);
  const tasks = [{ agent: "supervised", task: "A" }, { agent: "plain", task: "plain" }, { agent: "supervised", task: "B" }];
  let detached = false;
  const start = h.submit({ tasks }).then((value) => { detached = true; return value; });
  await Promise.race([plainStarted.promise, start.then(() => assert.fail("batch detached before its unpaused sibling could continue"))]);
  assert.equal(detached, false);
  releasePlain.resolve();
  const { details: notice } = await start;
  assert.equal(notice.status, "waiting_for_supervisor");
  const { runId, questions } = notice;
  assert.deepEqual(questions.map(({ taskIndex, agent, question }) => ({ taskIndex, agent, question })), [
    { taskIndex: 0, agent: "supervised", question: "Question A?" },
    { taskIndex: 2, agent: "supervised", question: "Question B?" },
  ]);
  const [a, b] = questions;
  assert.notEqual(a.questionId, b.questionId);
  const reply = (questionId, answer, id = runId) => h.control("subagent_reply", { runId: id, questionId, answer });
  assert.equal((await reply(a.questionId, "Wrong run", "stale")).isError, true);
  assert.equal((await reply(b.questionId, "Answer B")).isError, false);
  const owner = { ...h.ctx, executeTool: async (_name, { value }) => ({ result: { content: [{ type: "text", text: `RESUMED ${value}` }] }, isError: false }) };
  const again = await h.control("subagent_wait", { runId }, undefined, owner);
  assert.deepEqual(again.details.questions, [a]);
  assert.deepEqual([...received], [["B", "Answer B"]]);
  assert.equal((await reply(b.questionId, "Stale B")).isError, true);
  assert.equal((await reply(a.questionId, "Answer A")).isError, false);
  const final = await h.control("subagent_wait", { runId }, undefined, owner);
  assert.deepEqual(final.details.results.map(({ status, text }) => [status, text]), [
    ["completed", "RESUMED A: Answer A"], ["completed", "plain sibling finished"], ["completed", "RESUMED B: Answer B"],
  ]);
  assert.equal(h.nested.length, 1);
});

test("four parked children keep their slots, and a reply frees a slot for a queued child", { timeout: 2000 }, async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "supervised", definition("supervised", "Explicit grant", "[ask_supervisor]"));
  const tasks = Array.from({ length: 5 }, (_, i) => ({ agent: "supervised", task: `Task ${i + 1}` }));
  const started = [];
  const h = harness(cwd, async ({ parentTools, task, signal }) => {
    started.push(task);
    const reply = await parentTools[0].invoke({ question: `${task}?` }, signal);
    return { status: reply.isError ? "cancelled" : "completed", text: reply.isError ? task : reply.result.details.answer };
  });
  const { details: notice } = await h.submit({ tasks });
  assert.equal(notice.status, "waiting_for_supervisor");
  assert.deepEqual(started, tasks.slice(0, 4).map(({ task }) => task));
  assert.deepEqual(notice.questions.map(({ taskIndex }) => taskIndex), [0, 1, 2, 3]);
  const { runId, questions } = notice;
  const reply = (questionId, answer) => h.control("subagent_reply", { runId, questionId, answer });
  assert.equal((await reply(questions[2].questionId, "Continue task 3")).isError, false);
  assert.equal(started.length, 4);
  const { details: second } = await h.control("subagent_wait", { runId });
  assert.deepEqual(started, tasks.map(({ task }) => task));
  assert.deepEqual(second.questions.map(({ taskIndex }) => taskIndex), [0, 1, 3, 4]);
  assert.deepEqual(second.questions.slice(0, 2), questions.slice(0, 2));
  assert.equal(second.questions.at(-1).question, "Task 5?");
  for (const { taskIndex, questionId } of second.questions) assert.equal((await reply(questionId, `Continue task ${taskIndex + 1}`)).isError, false);
  const final = await h.control("subagent_wait", { runId });
  assert.equal(final.isError, false);
  assert.deepEqual(final.details.results.map(({ text }) => text), tasks.map(({ task }) => `Continue ${task.toLowerCase()}`));
});

test("cancelling a paused batch releases every child and rejects stale replies", { timeout: 2000 }, async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "supervised", definition("supervised", "Explicit grant", "[ask_supervisor]"));
  for (const reload of [false, true]) {
    const cancelled = [];
    const h = harness(cwd, async ({ parentTools, task, signal }) => {
      const response = await parentTools[0].invoke({ question: `Question ${task}?` }, signal);
      assert.ok(response.isError && signal.aborted);
      cancelled.push(task);
      return { status: "cancelled", text: task };
    });
    const tasks = ["A", "B", "C", "D", "E", "F"].map((task) => ({ agent: "supervised", task }));
    const { details: { runId, questions } } = await h.submit({ tasks });
    assert.equal(questions.length, 4);
    assert.equal((await h.control("subagent_reply", { runId, questionId: questions[1].questionId, answer: "Do not deliver" })).isError, false);
    if (reload) await h.reload();
    else assert.deepEqual((await h.control("subagent_wait", { runId, cancel: true })).details.results.map(({ status }) => status), Array(6).fill("cancelled"));
    assert.deepEqual(cancelled.sort(), ["A", "B", "C", "D"]);
    assert.equal((await h.control("subagent_reply", { runId, questionId: questions[0].questionId, answer: "Stale" })).isError, true);
  }
});

test("cancel and session shutdown clean up a detached supervisor question", { timeout: 2000 }, async (t) => {
  const { cwd, define } = await project(t);
  await define("project", "supervised", definition("supervised", "Explicit grant", "[ask_supervisor]"));
  for (const reload of [false, true]) {
    let cancelled = 0;
    const h = harness(cwd, async ({ parentTools, signal }) => {
      const reply = await parentTools[0].invoke({ question: "What should I do?" }, signal);
      assert.equal(reply.isError, true);
      assert.equal(signal.aborted, true);
      cancelled++;
      return { status: "cancelled", text: "cancelled" };
    });
    const { details: { runId, questionId } } = await h.call("supervised");
    if (reload) await h.reload();
    else assert.equal((await h.control("subagent_wait", { runId, cancel: true })).details.status, "cancelled");
    assert.equal(cancelled, 1);
    assert.equal((await h.control("subagent_reply", { runId, questionId, answer: "Stale" })).isError, true);
  }
});

test("supervision requires the parent controls, which cannot themselves be granted to a child", async (t) => {
  const { cwd, define } = await project(t);
  for (const tool of ["ask_supervisor", "subagent_reply", "subagent_wait"]) {
    await define("project", tool, definition(tool, "Check preflight", `[${tool}]`));
  }
  let launched = 0;
  const run = async () => { launched++; return { status: "completed", text: "unexpected" }; };
  const h = harness(cwd, run, ["subagent_reply", "subagent_wait"], {}, ["subagent_wait"]);
  assert.match((await h.call("ask_supervisor")).content[0].text, /Enable subagent_reply and subagent_wait/);
  assert.match((await h.call("subagent_reply")).content[0].text, /not available/);
  assert.match((await h.call("subagent_wait")).content[0].text, /not available/);
  assert.equal(launched, 0);
});

test("wait limits leave the same child alive and retain detached results until collected", { timeout: 5_000 }, async (t) => {
  const { cwd, define } = await project(t);
  const agent = "long-run-agent";
  await define("project", agent, definition(agent, "Long-running agent"));
  const complete = Promise.withResolvers();
  let childSignal;
  const h = harness(cwd, async ({ signal }) => {
    assert.equal(childSignal, undefined, "must not relaunch");
    childSignal = signal;
    await complete.promise;
    return { status: "completed", text: "finished later" };
  });
  t.after(() => complete.resolve());
  const wait = (params) => h.control("subagent_wait", params);
  const started = await h.submit({ tasks: [{ agent, task: "Long task" }], timeoutMs: 5 });
  const { runId } = started.details;
  assert.equal(started.isError, false);
  assert.equal(started.details.status, "wait_timed_out");
  assert.equal(childSignal.aborted, false);
  const { historyId } = started.details.tasks[0];
  assert.ok(historyId);
  assert.deepEqual((await wait({ status: true })).details, { runs: [{ runId, attached: false, resultsReady: false, tasks: [{ agent, taskIndex: 0, status: "running", historyId }] }] });
  assert.deepEqual((await wait({ runId, timeoutMs: 5 })).details, started.details);
  assert.equal(childSignal.aborted, false);
  assert.equal((await wait({ runId, status: true })).details.runs.length, 1, "a timed-out wait does not overwrite an open run");
  assert.equal((await wait({ status: true, cancel: true })).isError, true);
  assert.equal((await wait({ runId: "not-this-run", status: true })).isError, true);
  complete.resolve();
  await new Promise(setImmediate);
  const ready = (await wait({ runId, status: true })).details.runs[0];
  assert.equal(ready.resultsReady, true);
  assert.equal(ready.tasks[0].status, "completed");
  assert.equal((await wait({ runId })).content[0].text, "finished later");
  assert.deepEqual((await wait({ status: true })).details, { runs: [] });
});

test("a wait limit does not interrupt a parent tool that is already running", { timeout: 5_000 }, async (t) => {
  const { cwd, define } = await project(t);
  const agent = "long-tool-agent";
  await define("project", agent, definition(agent, "Uses a caller tool", "[questionnaire]"));
  const started = Promise.withResolvers();
  const toolDone = Promise.withResolvers();
  const childDone = Promise.withResolvers();
  t.after(() => { toolDone.resolve(); childDone.resolve(); });
  const h = harness(cwd, async ({ parentTools, signal }) => {
    const reply = await parentTools[0].invoke({ value: "do not interrupt" }, signal);
    assert.equal(reply.result.details.retained, true);
    await childDone.promise;
    return { status: "completed", text: "finished later" };
  }, ["questionnaire"]);
  let nestedSignal;
  h.ctx.executeTool = async (_, _args, { signal }) => {
    nestedSignal = signal;
    started.resolve();
    await toolDone.promise;
    return { result: { content: [], details: { retained: true } }, isError: false };
  };
  const run = h.submit({ tasks: [{ agent, task: "Wait for the parent" }], timeoutMs: 5 });
  let returned = false;
  void run.then(() => { returned = true; });
  await started.promise;
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(returned, false);
  assert.equal(nestedSignal.aborted, false);
  toolDone.resolve();
  const { details } = await run;
  assert.equal(details.status, "wait_timed_out");
  childDone.resolve();
  assert.equal((await h.control("subagent_wait", { runId: details.runId })).content[0].text, "finished later");
});

test("detachment keeps queued tasks dormant and makes a later supervisor question available", { timeout: 5_000 }, async (t) => {
  const { cwd, define } = await project(t);
  const agent = "detached-supervised-agent";
  await define("project", agent, definition(agent, "Can ask the supervisor", "[ask_supervisor]"));
  const continueChild = Promise.withResolvers();
  const asked = Promise.withResolvers();
  const launched = [];
  const h = harness(cwd, async ({ task, parentTools, signal }) => {
    launched.push(task);
    await continueChild.promise;
    if (task === "task 0") {
      const answer = parentTools[0].invoke({ question: "What should I keep?" }, signal);
      asked.resolve();
      assert.equal((await answer).result.content[0].text, "Keep the API");
    }
    return { status: "completed", text: task };
  });
  t.after(() => { continueChild.resolve(); return h.reload(); });
  const tasks = Array.from({ length: 5 }, (_, i) => ({ agent, task: `task ${i}` }));
  const { details: { runId } } = await h.submit({ tasks, timeoutMs: 5 });
  assert.deepEqual(launched, tasks.slice(0, 4).map(({ task }) => task));
  continueChild.resolve();
  await asked.promise;
  await new Promise(setImmediate);
  const state = await h.control("subagent_wait", { runId, status: true });
  assert.deepEqual(state.details.runs[0].tasks.map(({ status }) => status), ["waiting_for_supervisor", "completed", "completed", "completed", "queued"]);
  assert.equal(launched.length, 4);
  const notice = await h.control("subagent_wait", { runId });
  assert.equal(notice.details.status, "waiting_for_supervisor");
  assert.equal(launched.length, 5);
  const [{ questionId, question }] = notice.details.questions;
  assert.equal(question, "What should I keep?");
  assert.equal((await h.control("subagent_reply", { runId, questionId, answer: "Keep the API" })).isError, false);
  const final = await h.control("subagent_wait", { runId });
  assert.deepEqual(final.details.results.map(({ text }) => text), tasks.map(({ task }) => task));
});

test("invalid wait limits and unavailable rejoin controls fail before launch", async (t) => {
  const { cwd, define } = await project(t);
  const agent = "wait-limit-agent";
  await define("project", agent, definition(agent, "Wait limit validation"));
  let starts = 0;
  const run = async () => { starts++; return { status: "completed", text: "done" }; };
  const h = harness(cwd, run);
  for (const timeoutMs of [0, -1, 1.5, Infinity, 2_147_483_648]) {
    assert.match((await h.submit({ tasks: [{ agent, task: "Do not start" }], timeoutMs })).content[0].text, /positive integer/);
    assert.match((await h.control("subagent_wait", { timeoutMs })).content[0].text, /positive integer/);
  }
  const limited = harness(cwd, run, [], {}, ["subagent_wait"]);
  assert.match((await limited.submit({ tasks: [{ agent, task: "Do not start" }], timeoutMs: 10 })).content[0].text, /Enable subagent_wait/);
  assert.equal(starts, 0);
});

test("detached parent-tool requests are cancelled on explicit cancel or shutdown", { timeout: 5_000 }, async (t) => {
  const { cwd, define } = await project(t);
  const agent = "detached-tool-agent";
  await define("project", agent, definition(agent, "Uses a caller tool", "[questionnaire]"));
  for (const shutdown of [false, true]) {
    const request = Promise.withResolvers();
    const toolQueued = Promise.withResolvers();
    const h = harness(cwd, async ({ parentTools, signal }) => {
      await request.promise;
      const pending = parentTools[0].invoke({ value: "do not dispatch" }, signal);
      toolQueued.resolve();
      const reply = await pending;
      assert.equal(reply.isError, true);
      assert.equal(signal.aborted, true);
      return { status: "cancelled", text: "cancelled" };
    }, ["questionnaire"]);
    const { details: { runId } } = await h.submit({ tasks: [{ agent, task: "Pause at tool call" }], timeoutMs: 5 });
    request.resolve();
    await toolQueued.promise;
    assert.equal((await h.control("subagent_wait", { runId, status: true })).details.runs[0].tasks[0].status, "waiting_for_parent_tool");
    if (shutdown) await h.reload();
    else assert.equal((await h.control("subagent_wait", { runId, cancel: true })).details.status, "cancelled");
    assert.deepEqual(h.nested, []);
    assert.deepEqual((await h.control("subagent_wait", { status: true })).details, { runs: [] });
  }
});

test("unavailable and arbitrary dispatch grants fail before launch; shutdown owns the active run", async (t) => {
  const { cwd, define } = await project(t);
  for (const [agent, tool] of [["test-missing", "questionnaire"], ["test-meta", "dispatch_other"]]) {
    await define("project", agent, definition(agent, "Denied", `[${tool}]`).replace("tools:", "extensions: []\ntools:"));
  }
  await define("project", "wait", definition("factorio-test-wait", "Wait"));
  const started = Promise.withResolvers();
  let runs = 0;
  const h = harness(cwd, async ({ signal }) => {
    runs++;
    started.resolve();
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return { status: "cancelled", text: "cancelled" };
  }, ["subagent", "dispatch_other"], { dispatch_other: { reachesTools: () => "all" } });
  for (const name of ["test-missing", "test-meta"]) assert.match((await h.call(name)).content[0].text, /not available/);
  assert.equal(runs, 0);
  const pending = h.call("factorio-test-wait");
  await started.promise;
  assert.equal((await h.control("subagent_wait", { status: true })).details.runs.length, 1);
  await h.reload();
  assert.equal((await pending).details.status, "cancelled");
  assert.match((await h.call("factorio-test-wait")).content[0].text, /cancelled/);
  assert.equal(runs, 1);
});
