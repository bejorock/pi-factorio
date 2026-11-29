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
  registerWorkflows({
    on: (event, fn) => hooks.set(event, [...(hooks.get(event) ?? []), fn]),
    registerCommand: (_name, def) => { command = def; },
    registerTool: (def) => { if (def.name === "workflow_run") tool = def; },
    getActiveTools: () => ["workflow_run"],
    sendUserMessage: (text) => { prompt = text; },
  });
  const emit = (name, event) => hooks.get(name).map((fn) => fn(event, ctx));
  let approved = 0;
  const ctx = {
    cwd, hasUI: true, model: {}, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
    ui: {
      notify: (text) => assert.fail(text),
      input: async () => '{"label":"PRIVATE"}',
      select: async (title, options) => {
        if (title.startsWith("Run saved")) { approved++; return options[1]; }
        assert.match(title, /2 invalid/);
        assert.deepEqual(options, ["Cancel", "example [no tools] — Example choice"]);
        return options[1];
      },
    },
  };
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
  assert.equal((await run({ name: "example", args: "model override" })).isError, true);
  assert.match((await run()).content[0].text, /PRIVATE/);
  assert.equal((await run()).isError, true);
  emit("agent_settled", {});
  await pick();
  await save("throw Error('replacement ran');");
  assert.match((await run()).content[0].text, /changed since selection/);
  assert.equal(approved, 1);
});
