import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { registerWorkflows } from "../src/features/workflow/index.ts";

const header = `export const meta = { name: "draft", description: "Review changes", phases: ["Review"], tools: ["bash"] };`;

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "factorio-validate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tools = new Map();
  registerWorkflows({ registerTool: (tool) => tools.set(tool.name, tool), registerCommand() {}, on() {} });
  const tool = tools.get("workflow_validate");
  assert.ok(tool, "workflow_validate is registered in the main session");
  let trusted = true;
  const ctx = {
    cwd: dir,
    isProjectTrusted: () => trusted,
    executeTool: () => assert.fail("validation dispatched a Pi tool"),
    get ui() { assert.fail("validation requested UI"); },
  };
  const validate = (input, signal) => tool.execute("call", input, signal, undefined, ctx);
  return { validate, dir, tool, trust: (value) => { trusted = value; } };
}

test("workflow_validate compiles a draft with direct tools but never evaluates its body", async (t) => {
  const { validate, dir, tool, trust } = await setup(t);
  assert.equal(tool.exposure, "model-only");
  assert.equal(tool.reachesTools, undefined);
  trust(false); // Caller-supplied source does not read from the workspace.
  const result = await validate({ source: `${header}\nthrow new Error("this body must not run");\nawait activity("bash", { command: "exit 77" });` });
  assert.equal(result.isError, undefined);
  assert.equal(result.details.valid, true);
  assert.equal(result.details.mode, "static");
  assert.equal(result.details.path, "inline-workflow.js");
  assert.deepEqual(result.details.grants, ["bash"]);
  assert.deepEqual(result.details.meta.phases, ["Review"]);
  assert.match(result.content[0].text, /not executed/i);
  assert.deepEqual(await readdir(dir), []);
});

test("workflow_validate reports actionable syntax, metadata, and grant errors", async (t) => {
  const { validate } = await setup(t);
  const syntax = await validate({ source: `${header}\nreturn (` });
  assert.equal(syntax.details.valid, false);
  assert.equal(syntax.details.diagnostics[0].code, "compile");
  assert.equal(syntax.details.diagnostics[0].line, 2);
  assert.ok(syntax.details.diagnostics[0].column > 0);
  for (const [source, name, code] of [
    [`export const meta = { name: "draft", description: getName() };`, /Description|Workflow description/i, "compile"],
    [header.replace('"bash"', '"apply_patch"'), /apply_patch/, "grants"],
    [`${header}\nconst args = 2;`, /args/, "compile"],
  ]) {
    const invalid = await validate({ source });
    assert.equal(invalid.details.valid, false);
    assert.equal(invalid.details.diagnostics[0].code, code);
    assert.match(invalid.details.diagnostics[0].message, name);
  }
});

test("workflow_validate reads only trusted, bounded saved workflow snapshots", async (t) => {
  const { validate, dir, trust } = await setup(t);
  const path = join(dir, ".pi", "extensions", "pi-factorio", "workflows");
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "draft.js"), `${header}\nreturn 1;`);
  await symlink("draft.js", join(path, "alias.js"));
  const result = await validate({ name: "draft" });
  assert.equal(result.details.valid, true);
  assert.equal(result.details.path, ".pi/extensions/pi-factorio/workflows/draft.js");
  assert.match((await validate({ name: "alias" })).content[0].text, /symbolic link/i);
  trust(false);
  assert.match((await validate({ name: "draft" })).content[0].text, /trusted/i);
  assert.equal((await validate({ name: "../draft" })).details.valid, false);
});

test("workflow_validate bounds bytes and rejects ambiguous input or cancellation", async (t) => {
  const { validate } = await setup(t);
  assert.match((await validate({ source: `${header}\n//${"é".repeat(131_072)}` })).content[0].text, /256 KiB/);
  assert.equal((await validate({ name: "draft", source: header })).details.diagnostics[0].code, "input");
  assert.equal((await validate({})).details.diagnostics[0].code, "input");
  assert.equal((await validate({ source: header, unknown: true })).details.diagnostics[0].code, "input");
  assert.equal((await validate({ source: header }, AbortSignal.abort())).details.diagnostics[0].code, "cancelled");
});
