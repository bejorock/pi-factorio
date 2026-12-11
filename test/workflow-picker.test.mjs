import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerWorkflows } from "../src/features/workflow/index.ts";

test("picker discovers safe scripts, binds args and source, and cannot launch twice", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-picker-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "extensions", "pi-factorio", "workflows");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "example.js");
  const save = (body) => writeFile(file, `export const meta={name:"example",description:"Example\\nchoice",tools:[]}; ${body}`);
  await save("return args;");
  await writeFile(join(dir, "broken.js"), "not valid");
  await symlink(file, join(dir, "link.js"));
  const oldDirectory = join(cwd, ".pi", "workflows");
  await mkdir(oldDirectory);
  await writeFile(join(oldDirectory, "old.js"), `export const meta = { name: "old", description: "Old location", tools: [] }; return 1;`);
  const hooks = new Map();
  let command, tool, prompt;
  const tools = new Map();
  registerWorkflows({
    on: (event, fn) => hooks.set(event, [...(hooks.get(event) ?? []), fn]),
    registerCommand: (_name, def) => { command = def; },
    registerTool: (def) => { tools.set(def.name, def); if (def.name === "workflow_run") tool = def; },
    getActiveTools: () => ["workflow_run"],
    sendUserMessage: (text) => { prompt = text; },
  });
  const emit = (name, event) => hooks.get(name).map((fn) => fn(event, ctx));
  let selections = 0;
  const ctx = {
    cwd, hasUI: true, model: {}, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
    ui: {
      notify: (text) => assert.fail(text),
      input: async () => '{"label":"PRIVATE"}',
      select: async (title, options) => {
        selections++;
        assert.match(title, /2 invalid/);
        assert.deepEqual(options, ["Cancel", "example [no tools] — Example choice"]);
        return options[1];
      },
    },
  };
  const catalog = tools.get("list_factorio_workflows");
  const list = (overrides = {}) => catalog.execute("catalog", {}, undefined, undefined, { ...ctx, ...overrides });
  const result = await list();
  assert.deepEqual(result.details, { workflows: [{ name: "example", description: "Example choice", mode: "host", tools: [] }], skipped: 2 });
  assert.match(result.content[0].text, /workflow_validate\(\{name\}\).*workflow_run/);
  assert.doesNotMatch(result.content[0].text, /return args|old\.js/);
  assert.match((await list({ isProjectTrusted: () => false })).content[0].text, /trusted/);
  assert.match((await list({ cwd: oldDirectory })).content[0].text, /No runnable saved Factorio workflows/);
  const required = {
    workflow_resume: ["runId"], workflow_relaunch: ["runId"], workflow_edit_rerun: ["runId"], workflow_replay: ["runId"],
  };
  for (const [name, keys] of Object.entries(required)) {
    const { parameters } = tools.get(name);
    assert.deepEqual(parameters.required, keys);
    assert.equal(parameters.additionalProperties, false);
  }
  assert.deepEqual(Object.keys(tool.parameters.properties), ["name", "source", "args"]);
  assert.equal(tool.parameters.required, undefined);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.ok(!tools.has("workflow_run_inline"), "saved and inline sources use the same launcher without an alias");
  assert.ok(!tools.has("workflow_validate_saved"), "saved and inline sources use the same validator without an alias");
  assert.deepEqual(Object.keys(tools.get("workflow_validate").parameters.properties).sort(), ["name", "source"]);
  assert.ok(!tools.has("workflow_status"), "do not shadow the legacy extension's workflow history tool");
  const pick = async () => {
    await command.handler("", ctx);
    assert.match(prompt, /workflow_run.*example/);
    assert.doesNotMatch(prompt, /PRIVATE/);
    emit("before_agent_start", { messageType: "user", prompt });
  };
  const run = (params = { name: "example" }) => tool.execute("picker", params, undefined, undefined, ctx);
  await pick();
  assert.ok(emit("tool_call", { toolName: "bash" })[0].block);
  assert.equal(emit("tool_call", { toolName: "bash", parentToolCallId: "picker" })[0], undefined);
  assert.equal((await run({ name: "other" })).isError, true);
  const source = 'export const meta = { name: "inline", description: "Not selected", isolated: true, tools: [] }; return "UNSELECTED";';
  assert.match((await run({ source })).content[0].text, /picker only permits one launch of the selected workflow/);
  assert.match((await run({ name: "example", source })).content[0].text, /exactly one of name.*or source/);
  assert.equal((await run({ name: "example", args: "model override" })).isError, true);
  assert.match((await run()).content[0].text, /PRIVATE/);
  assert.equal((await run()).isError, true);
  emit("agent_settled", {});
  await pick();
  await save("throw Error('replacement ran');");
  assert.match((await run()).content[0].text, /changed since selection/);
  assert.equal(selections, 2, "only the two workflow selections should prompt");
});
