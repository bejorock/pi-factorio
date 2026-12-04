import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import activate from "../src/index.ts";

const script = (body, tools) => `export const meta = { name: "example", description: "Launcher test"${tools === undefined ? "" : `, tools: ${JSON.stringify(tools)}`} };\n${body}\n`;

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-workflow-launcher-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "extensions", "pi-factorio", "workflows");
  await mkdir(dir, { recursive: true });
  const tools = new Map();
  activate({ registerTool: (tool) => tools.set(tool.name, tool), registerCommand() {}, registerFlag() {}, events: { on: () => () => {} }, on() {} });
  const tool = tools.get("workflow_run");
  assert.ok(tool, "Factorio exposes the saved workflow launcher");
  const calls = [];
  const ctx = {
    cwd, hasUI: false, isProjectTrusted: () => true,
    ui: { select: () => assert.fail("workflow must not prompt") },
    async executeTool(name, input, options) {
      calls.push({ name, input, options });
      return { result: { content: [{ type: "text", text: "test read" }] }, isError: false };
    },
  };
  const save = (name, body, tools) => writeFile(join(dir, `${name}.js`), script(body, tools));
  const run = (name, args, options = {}) => tool.execute("launcher-call", { name, args }, options.signal, undefined, { ...ctx, ...options.ctx });
  return { cwd, dir, save, run, calls };
}

test("launches a named saved workflow without UI and passes JSON args via the read grant", async (t) => {
  const h = await fixture(t);
  await h.save("example", `const result = await activity("read", { path: args.path }); return result.content[0].text;`);
  const result = await h.run("example", { path: "README.md" });
  assert.equal(result.details.status, "completed", result.content[0].text);
  assert.match(result.content[0].text, /test read/);
  assert.deepEqual(h.calls.map(({ name, input }) => [name, input]), [["read", { path: "README.md" }]]);
  await h.save("blocked", `await activity("bash", {});`);
  const blocked = await h.run("blocked");
  assert.equal(blocked.details.status, "failed");
  assert.match(blocked.content[0].text, /not granted.*bash/i);
  assert.equal(h.calls.length, 1);
});

test("saved workflow tools are declared and limited to supported names", async (t) => {
  const h = await fixture(t);
  await h.save("explicit", `await activity("bash", { command: "printf ok" }); await activity("ls", { path: "." });`, ["bash", "ls"]);
  assert.equal((await h.run("explicit")).details.status, "completed");
  assert.deepEqual(h.calls.map(({ name }) => name), ["bash", "ls"]);
  await h.save("none", `await activity("read", { path: "README.md" });`, []);
  assert.match((await h.run("none")).content[0].text, /not granted.*read/i);
  await h.save("unsupported", `return 1;`, ["write"]);
  assert.match((await h.run("unsupported")).content[0].text, /Unsupported workflow tool "write"/);
  assert.equal(h.calls.length, 2);
});

test("bounds inputs and passes the original JSON value", async (t) => {
  const h = await fixture(t);
  await h.save("example", `return args;`);
  assert.match((await h.run("example", "x".repeat(2_000))).content[0].text, /too long/i);
  const original = "data\u009b\u202e";
  assert.ok((await h.run("example", original)).content[0].text.endsWith(original));
});

test("untrusted and pre-aborted runs never execute the script", async (t) => {
  const h = await fixture(t);
  await h.save("example", `await activity("read", { path: "no" });`);
  assert.match((await h.run("example", null, { ctx: { isProjectTrusted: () => false } })).content[0].text, /trusted Pi project/);
  assert.equal((await h.run("example", null, { signal: AbortSignal.abort() })).details.status, "cancelled");
  assert.deepEqual(h.calls, []);
});

test("rejects invalid names, symlinks and oversized or invalid files before execution", async (t) => {
  const h = await fixture(t);
  await writeFile(join(h.dir, "broken.js"), "not valid JavaScript!");
  await h.save("large", `return ${JSON.stringify("x".repeat(300_000))};`);
  await writeFile(join(h.cwd, "outside.js"), script(`return "outside";`));
  await symlink(join(h.cwd, "outside.js"), join(h.dir, "link.js"));
  for (const [name, reason] of [
    ["../outside", /workflow name/i], ["outside.js", /workflow name/i], ["missing", /not found/i],
    ["broken", /broken\.js:1:/], ["large", /too large/i], ["link", /symbolic link/i],
  ]) {
    const result = await h.run(name);
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, reason);
  }
  await h.save("example", `return 1;`);
  for (const relative of [".pi/extensions", ".pi/extensions/pi-factorio", ".pi/extensions/pi-factorio/workflows"]) {
    const directory = join(h.cwd, relative);
    const moved = join(h.cwd, "relocated");
    await rename(directory, moved);
    await symlink(moved, directory, "dir");
    assert.match((await h.run("example")).content[0].text, /symbolic link/i, relative);
    await rm(directory);
    await rename(moved, directory);
  }
  assert.deepEqual(h.calls, []);
});
