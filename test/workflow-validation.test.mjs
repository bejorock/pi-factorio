import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";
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
  assert.equal(tools.has("workflow_validate_saved"), false);
  const validate = (input, signal) => tool.execute("call", input, signal, undefined, ctx);
  return { validate, dir, tool, trust: (value) => { trusted = value; } };
}

test("workflow_validate compiles a draft with direct tools but never evaluates its body", async (t) => {
  const { validate, dir, tool, trust } = await setup(t);
  assert.equal(tool.exposure, "model-only");
  assert.equal(tool.reachesTools, undefined);
  trust(false); // Caller-supplied source does not read from the workspace.
  const result = await validate({ source: `${header}\nthrow new Error("this body must not run");\nawait tools.bash({ command: "exit 77" });` });
  assert.equal(result.isError, false);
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

const agentHeader = `export const meta = { name: "draft", description: "Review changes", tools: ["subagent"] };`;

async function profile(dir, name, settings) {
  const agents = join(dir, ".pi", "extensions", "pi-factorio", "agents");
  await mkdir(agents, { recursive: true });
  await writeFile(join(agents, `${name}.md`), `---\nname: ${name}\ndescription: Reviewer\n${settings}\n---\nReview changes.\n`);
}

test("workflow_validate lists literal overrides without running code or exposing values", async (t) => {
  const { validate, dir } = await setup(t);
  await profile(dir, "validate-reviewer", "tools: [read]");
  const result = await validate({ source: `${agentHeader}
throw Error("never evaluate");
return tools.subagent({ tasks: [{ key: "review", agent: "validate-reviewer", task: "Review", overrides: { instructions: "PRIVATE VALUE", turnBudget: { maxTurns: 3 } } }] });` });
  assert.equal(result.details.valid, true);
  assert.deepEqual(result.details.diagnostics.map(({ code, severity, line }) => ({ code, severity, line })), [{ code: "override", severity: "warning", line: 3 }]);
  assert.match(result.content[0].text, /validate-reviewer.*instructions.*turnBudget/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE VALUE/);
});

test("workflow_validate rejects literal malformed and forbidden overrides before launch", async (t) => {
  const { validate, dir } = await setup(t);
  await profile(dir, "validate-locked", "allowOverride: false");
  await profile(dir, "validate-open", "tools: [read]");
  const isolated = agentHeader.replace('tools: ["subagent"]', 'tools: ["subagent"], isolated: true');
  const grouped = isolated.replace('isolated: true', 'isolated: true, recoverable: true, parallelRelaunch: true');
  const child = (agent, overrides, key = "review") => `{ key: "${key}", agent: "${agent}", task: "Review", overrides: ${overrides} }`;
  for (const [source, expected] of [
    [`${agentHeader}\nreturn tools.subagent({ tasks: [${child("validate-locked", "{ turnBudget: args.budget }")}] });`, /allowOverride: false/],
    [`${agentHeader}\nreturn tools.subagent({ tasks: [${child("validate-open", '{ turnBudget: { maxTurns: "3" } }')}] });`, /Invalid overrides/],
    [`${agentHeader}\nreturn tools.subagent({ tasks: [${child("validate-open", '{ name: args.name }')}] });`, /unsupported profile field/],
    [`${isolated}\nreturn tools.subagent({ tasks: [${child("validate-open", '{ tools: ["write"], instructions: args.instructions }')}] });`, /only remove configured entries/],
    [`${grouped}\nreturn tools.subagent({ tasks: [${child("validate-open", '{}', 'first')}, ${child("validate-open", '{ tools: ["write"] }')}] });`, /only remove configured entries/],
    [`${agentHeader}\nreturn tools.subagent({ tasks: [${child("validate-locked", "{}")}] });`, /allowOverride: false/],
  ]) {
    const result = await validate({ source });
    assert.equal(result.details.valid, false, result.content[0].text);
    const error = result.details.diagnostics.find(({ severity }) => severity === "error");
    assert.ok(error, result.content[0].text);
    assert.equal(error.line, 2);
    assert.match(error.message, expected);
  }
});

test("workflow_validate defers computed values, spreads and shadowed tool calls", async (t) => {
  const { validate, dir } = await setup(t);
  await profile(dir, "validate-dynamic", "tools: [read]");
  const result = await validate({ source: `${agentHeader}
await tools.subagent({ tasks: [{ key: "dynamic", agent: args.agent, task: "Review", overrides: { tools: args.tools } }] });
return tools.subagent(args.request);` });
  assert.equal(result.details.valid, true);
  assert.equal(result.details.diagnostics.length, 2);
  assert.match(result.details.diagnostics[0].message, /tools.*runtime/);
  assert.match(result.details.diagnostics[1].message, /runtime/);
  const shadowed = await validate({ source: `${agentHeader}
function local(tools) { return tools.subagent({ tasks: [{ key: "local", agent: "validate-dynamic", overrides: { name: "fake" } }] }); }
return local({ subagent: () => null });` });
  assert.equal(shadowed.details.valid, true);
  assert.ok(shadowed.details.diagnostics.every(({ severity }) => severity === "warning"));
  const laterSpread = await validate({ source: `${agentHeader}
return tools.subagent({ tasks: [{ key: "spread", agent: "validate-dynamic", overrides: { tools: ["write"], ...args.overrides } }] });` });
  assert.equal(laterSpread.details.valid, true);
  assert.match(laterSpread.details.diagnostics[0].message, /runtime/);
});

test("workflow_validate bounds bytes and rejects ambiguous input or cancellation", async (t) => {
  const { validate, tool } = await setup(t);
  assert.match((await validate({ source: `${header}\n//${"é".repeat(131_072)}` })).content[0].text, /256 KiB/);
  for (const input of [{ name: "draft", source: header }, {}, { source: header, unknown: true }]) {
    const result = await validate(input);
    assert.equal(result.details.valid, false);
    assert.equal(result.details.diagnostics[0].code, "input");
    assert.match(result.content[0].text, /exactly one/);
  }
  assert.equal(Value.Check(tool.parameters, { source: header, unknown: true }), false);
  assert.equal((await validate({ source: header }, AbortSignal.abort())).details.diagnostics[0].code, "cancelled");
});
