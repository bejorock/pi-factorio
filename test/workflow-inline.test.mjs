import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { registerWorkflows } from "../src/features/workflow/index.ts";
import { compileIsolatedWorkflow } from "../src/features/workflow/isolated.ts";

const draft = (body, tools = '["read"]') => `export const meta = { name: "Draft", description: "Inline fixture", isolated: true, tools: ${tools} };\n${body}`;
const badDispatch = () => assert.fail("unexpected Pi activity");
const fixture = (t) => {
  const promise = mkdtemp(join(tmpdir(), "factorio-inline-"));
  t.after(async () => rm(await promise, { recursive: true, force: true }));
  return promise;
};

function harness(cwd) {
  const tools = new Map(), events = new Map(), checks = [], prompts = [];
  registerWorkflows({
    registerTool: (tool) => tools.set(tool.name, tool), registerCommand() {},
    on: (name, fn) => events.set(name, [...(events.get(name) ?? []), fn]),
  });
  let session = "session", trusted = true;
  const ctx = {
    cwd, mode: "tui", hasUI: true, isProjectTrusted: () => trusted,
    sessionManager: { getSessionId: () => session },
    executeTool(name, input) {
      checks.push([name, input]);
      return Promise.resolve({ isError: false, result: { content: [{ type: "text", text: "READ RESULT" }] } });
    },
    ui: {
      setWidget() {},
      async select(title, choices) { prompts.push(title); assert.equal(choices[0], "Cancel"); return choices[1]; },
      async custom(factory) {
        let value;
        const view = factory({ terminal: { rows: 80 }, requestRender() {} }, { fg: (_, value) => value },
          { matches: (key, action) => key === action }, (result) => { value = result; });
        view.render(200);
        view.handleInput("tui.select.confirm");
        view.dispose();
        return value;
      },
    },
  };
  const call = (name, args, signal) => tools.get(name).execute(name, args, signal, undefined, ctx);
  return { ctx, checks, prompts, emit: (name) => events.get(name).forEach((fn) => fn({}, ctx)),
    session: (id) => { session = id; }, trust: (value) => { trusted = value; },
    run: (params, signal) => call("workflow_run", params, signal), save: (params) => call("workflow_save", params),
    validate: (params) => call("workflow_validate", params) };
}

test("isolated JavaScript has no host globals or dynamic module access and cannot invoke ungranted tools", async () => {
  const { compiled } = compileIsolatedWorkflow(draft(`
    const host = Function("return [typeof process, typeof require, typeof fetch, typeof WebAssembly, typeof __hostRead]")();
    let imported = true; try { await import("node:fs"); } catch { imported = false; }
    let called = true; try { await activity("bash", {command:"echo nope"}); } catch { called = false; }
    return { host, imported, called, bootstrap: typeof read + ":" + typeof stringify };`));
  const result = await compiled.run(undefined, { dispatch: badDispatch });
  assert.deepEqual(result, { status: "completed", value: {
    host: Array(5).fill("undefined"), imported: false, called: false, bootstrap: "undefined:undefined",
  } });
  for (const source of [draft("return 1", '["bash"]'), draft("return 1").replace("isolated: true", "isolated: false")]) {
    assert.throws(() => compileIsolatedWorkflow(source), /only support read, agent, and workflow_state|isolated: true/);
  }
});

test("recoverable isolated scripts take clock and randomness inputs explicitly", async () => {
  const source = draft(`
    const blocked = [() => Date.now(), () => new Date(), () => Date(), () => new (new Date(0).constructor)(), () => Math.random()]
      .map((f) => { try { f(); return false; } catch { return true; } });
    return { blocked, timestamp: new Date(args.timestamp).toISOString() };`, "[]")
    .replace("isolated: true", "isolated: true, recoverable: true");
  const { compiled } = compileIsolatedWorkflow(source);
  assert.deepEqual(await compiled.run({ timestamp: 0 }, { dispatch: badDispatch }), {
    status: "completed", value: { blocked: Array(5).fill(true), timestamp: "1970-01-01T00:00:00.000Z" },
  });
});

test("isolated loops, self-replenishing jobs, idle promises, oversized output and activity limits terminate", { timeout: 6000 }, async () => {
  for (const [body, message] of [
    ["while (true) {}", /JavaScript time limit/],
    ["const again=()=>Promise.resolve().then(again); void again(); await new Promise(()=>{});", /JavaScript time limit/],
    ["await new Promise(()=>{});", /without any pending/],
    ["return 'x'.repeat(70000);", /exceeds 64 KiB/],
    ["const values = []; for (;;) values.push('x'.repeat(values.length + 10000));", /resource limits|time limit/],
  ]) {
    const { compiled } = compileIsolatedWorkflow(draft(body, "[]"));
    const result = await compiled.run(undefined, { dispatch: badDispatch });
    assert.equal(result.status, "failed");
    assert.match(result.error.message, message);
  }
  let count = 0;
  const { compiled } = compileIsolatedWorkflow(draft('for (let i=0;i<33;i++) await activity("read",{});'));
  const limited = await compiled.run(undefined, { dispatch: () => ++count });
  assert.equal(limited.status, "failed");
  assert.match(limited.error.message, /activity limit/);
  assert.equal(count, 32);
});

test("abort wakes an isolated run pending a Pi tool and drains the host tool", async () => {
  const { compiled } = compileIsolatedWorkflow(draft('return await activity("read", {});'));
  const controller = new AbortController();
  const entered = Promise.withResolvers();
  let drained = false;
  const run = compiled.run(undefined, { signal: controller.signal, dispatch: (_, signal) => new Promise((_, reject) => {
    entered.resolve();
    signal.addEventListener("abort", () => { drained = true; reject(signal.reason); }, { once: true });
  }) });
  await entered.promise;
  controller.abort();
  assert.equal((await run).status, "cancelled");
  assert.ok(drained);
});

test("isolated agent fan-out reaches the agent dispatcher and joins in input order", async () => {
  const { compiled } = compileIsolatedWorkflow(draft(`
    const answers = await Promise.all(args.map((key) => activity("agent", { key, agent: "reviewer", task: key })));
    return answers.map(({ value }) => value);`, '["agent"]'));
  const keys = Array.from({ length: 20 }, (_, i) => `job-${i}`);
  const jobs = new Map();
  const allSubmitted = Promise.withResolvers();
  const result = compiled.run(keys, {
    dispatch: badDispatch,
    dispatchAgent(request) {
      assert.equal(request.name, "agent");
      assert.equal(request.sequence, jobs.size + 1);
      const job = Promise.withResolvers();
      jobs.set(request.input.key, job);
      if (jobs.size === keys.length) allSubmitted.resolve();
      return job.promise;
    },
  });
  await Promise.race([allSubmitted.promise, result.then((outcome) => assert.fail(`Run ended before joining: ${outcome.error}`))]);
  for (const key of [...keys].reverse()) jobs.get(key).resolve({ status: "completed", value: key });
  assert.deepEqual(await result, { status: "completed", value: keys });
});

test("aborting inline fan-out drains all dispatched jobs", async () => {
  const { compiled } = compileIsolatedWorkflow(draft(`return await Promise.all(["a", "b"].map(key => activity("agent", {key, agent: "reviewer", task: key})));`, '["agent"]'));
  const controller = new AbortController();
  const entered = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  let started = 0, drained = 0;
  const run = compiled.run(undefined, {
    signal: controller.signal, dispatch: badDispatch,
    dispatchAgent: (_, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", async () => { await cleanup.promise; drained++; resolve({ status: "cancelled" }); }, { once: true });
      if (++started === 2) entered.resolve();
    }),
  });
  await Promise.race([entered.promise, run.then((outcome) => assert.fail(`Fan-out never started: ${outcome.error}`))]);
  controller.abort();
  assert.equal(drained, 0);
  cleanup.resolve();
  assert.equal((await run).status, "cancelled");
  assert.equal(drained, 2);
});

test("inline source review requires reaching the end and gives explicit separate approval", async (t) => {
  const h = harness(await fixture(t));
  const source = draft('/*\x1b[31m*/\n' + '// more lines\n'.repeat(22) + 'return 42;', "[]");
  const hash = createHash("sha256").update(source).digest("hex");
  let finishReview = false;
  let escaped;
  h.ctx.ui.custom = async (factory) => {
    let value;
    const view = factory({ terminal: { rows: 13 }, requestRender() {} }, { fg: (_, text) => text },
      { matches: (key, action) => key === action }, (result) => { value = result; });
    const first = view.render(180).join("\n");
    assert.doesNotMatch(first, /\x1b/);
    escaped = first.includes('\\u{1b}');
    view.handleInput("tui.select.confirm");
    assert.equal(value, undefined);
    if (finishReview) {
      for (let i = 0; i < 30; i++) view.handleInput("tui.select.down");
      assert.match(view.render(180).join("\n"), /return 42/);
      view.handleInput("tui.select.confirm");
    } else view.handleInput("tui.select.cancel");
    view.dispose();
    return value;
  };
  assert.equal((await h.run({ source })).details.status, "cancelled");
  assert.deepEqual(h.prompts, []);
  finishReview = true;
  assert.match((await h.run({ source })).content[0].text, /42$/);
  assert.ok(escaped);
  assert.match(h.prompts[0], new RegExp(hash));
  assert.match(h.prompts[0], /no|none/);
});

test("completed drafts save exact bytes only after separate approval, never overwrite and rerun in isolation", async (t) => {
  const cwd = await fixture(t);
  const h = harness(cwd);
  const source = draft('return (await activity("read", {path: args.path})).content[0].text + ":" + typeof process;');
  assert.equal((await h.validate({ source })).details.valid, true);
  const run = await h.run({ source, args: { path: "secret-argument" } });
  assert.match(run.content[0].text, /READ RESULT:undefined/);
  const { draftId } = run.details;
  assert.ok(draftId);
  assert.deepEqual(await readdir(cwd), []);
  const req = { draftId, name: "example" };
  const select = h.ctx.ui.select;
  h.ctx.ui.select = async () => "Cancel";
  assert.equal((await h.save(req)).details.status, "cancelled");
  assert.deepEqual(await readdir(cwd), []);
  h.ctx.ui.select = select;
  const dir = join(cwd, ".pi", "extensions", "pi-factorio", "workflows");
  await mkdir(dir, { recursive: true });
  const target = join(dir, "example.js");
  await writeFile(target, "existing");
  assert.match((await h.save(req)).content[0].text, /Nothing was overwritten/);
  assert.equal(await readFile(target, "utf8"), "existing");
  await rm(target);
  assert.equal((await h.save(req)).details.status, "completed");
  assert.equal(await readFile(target, "utf8"), source);
  assert.deepEqual(await readdir(dir), ["example.js"]);
  assert.equal((await h.save({ ...req, name: "second" })).isError, true);
  assert.equal((await h.validate({ name: "example" })).details.valid, true);
  assert.match((await h.run({ name: "example", args: { path: "fixture.txt" } })).content[0].text, /READ RESULT:undefined/);
  assert.deepEqual(h.checks, [["read", { path: "secret-argument" }], ["read", { path: "fixture.txt" }]]);
});

test("saving into a fresh project creates only the new workflow directory chain", async (t) => {
  const cwd = await fixture(t);
  const h = harness(cwd);
  const source = draft("return 42;", "[]");
  const { draftId } = (await h.run({ source })).details;
  assert.equal((await h.save({ draftId, name: "example" })).details.status, "completed");
  assert.deepEqual(await readdir(join(cwd, ".pi")), ["extensions"]);
  assert.equal(await readFile(join(cwd, ".pi/extensions/pi-factorio/workflows/example.js"), "utf8"), source);
  assert.match(h.prompts.at(-1), /\.pi\/extensions\/pi-factorio\/workflows\/example\.js/);
});

test("inline launch and save enforce modes, trust, exact IDs, branch lifetime and real directories", async (t) => {
  const cwd = await fixture(t), outside = await fixture(t);
  const h = harness(cwd);
  const source = draft("return 42", "[]");
  h.ctx.mode = "rpc";
  assert.match((await h.run({ source })).content[0].text, /require source review/);
  h.ctx.mode = "tui";
  assert.equal((await h.run({ source, name: "other" })).isError, true);
  assert.equal((await h.run({ source, resumeId: "x" })).isError, true);
  const { draftId } = (await h.run({ source })).details;
  const params = { draftId, name: "example" };
  assert.equal((await h.save({ ...params, draftId: "wrong" })).isError, true);
  h.session("different");
  assert.equal((await h.save(params)).isError, true);
  h.session("session");
  h.trust(false);
  assert.match((await h.save(params)).content[0].text, /trusted/);
  h.trust(true);
  await symlink(outside, join(cwd, ".pi"));
  assert.match((await h.save(params)).content[0].text, /not symbolic links/);
  assert.deepEqual(await readdir(outside), []);
  h.emit("session_before_tree");
  assert.match((await h.save(params)).content[0].text, /No matching/);
});
