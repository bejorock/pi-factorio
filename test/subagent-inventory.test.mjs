import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { workspaceRuns } from "../src/core/workspace-storage.ts";
import { registerSubagentInventory } from "../src/features/subagents/inventory.ts";

async function project(t) {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-inventory-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const root = () => join(workspaceRuns(cwd, "subagents", true), "instances");
  const seed = async (instance, { session = "PRIVATE TRANSCRIPT", agent = "worker", bound = cwd, corrupt = false } = {}) => {
    const dir = join(root(), instance);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, "state.json"), corrupt ? "{" : JSON.stringify({ agent, cwd: bound, profile: "a".repeat(64) }), { mode: 0o600 });
    if (session !== null) await writeFile(join(dir, "session.jsonl"), session, { mode: 0o600 });
    return dir;
  };
  let tool, command;
  registerSubagentInventory({ registerTool: (x) => tool = x, registerCommand: (name, x) => {
    assert.equal(name, "subagent-instances"); command = x;
  } });
  const call = (args = {}, trusted = true, signal, path = cwd) => tool.execute("id", args, signal, undefined, { cwd: path, isProjectTrusted: () => trusted });
  return { cwd, root, seed, call, command, tool };
}

test("inventory is workspace-scoped and reads only metadata for saved sessions", async (t) => {
  const { cwd, root, seed, call, tool } = await project(t);
  assert.equal(tool.name, "list_subagent_instances");
  assert.equal(tool.exposure, "model-only");
  assert.deepEqual((await call()).details, { instances: [] });
  assert.deepEqual(await readdir(cwd), []);
  const alpha = await seed("alpha");
  await seed("bravo", { agent: "reviewer", bound: join(cwd, "different") });
  await seed("empty", { session: "" });
  await seed("incomplete", { session: null });
  await seed("invalid", { corrupt: true });
  await symlink(alpha, join(root(), "alias"), "dir");
  await symlink(join(alpha, "session.jsonl"), join(await seed("linked-session", { session: null }), "session.jsonl"));
  const result = await call();
  assert.deepEqual(result.details.instances, [
    { instance: "alpha", agent: "worker", cwd },
    { instance: "bravo", agent: "reviewer", cwd: join(cwd, "different") },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE TRANSCRIPT|session\.jsonl|a{64}/);
  assert.equal(await readFile(join(alpha, "session.jsonl"), "utf8"), "PRIVATE TRANSCRIPT");
  assert.deepEqual(await readdir(alpha), ["session.jsonl", "state.json"]);
  assert.deepEqual((await call({}, true, undefined, join(cwd, "different"))).details, { instances: [] });
  assert.equal((await call({}, false)).isError, true);
  await assert.rejects(call({}, true, AbortSignal.abort()), { name: "AbortError" });
});

test("command and tool use the same pages and selecting a row only displays it", async (t) => {
  const { cwd, seed, call, command } = await project(t);
  for (let n = 0; n < 51; n++) await seed(`agent-${String(n).padStart(2, "0")}`);
  const first = await call();
  assert.equal(first.details.instances.length, 50);
  assert.equal(first.details.nextAfter, "agent-49");
  const second = await call({ after: first.details.nextAfter });
  assert.deepEqual(second.details, { instances: [{ instance: "agent-50", agent: "worker", cwd }] });
  const pages = [], notices = [];
  await command.handler("", { cwd, hasUI: true, isProjectTrusted: () => true, ui: {
    select: async (_title, options) => { pages.push(options); return pages.length === 1 ? "Next page…" : options[0]; },
    notify: (...args) => notices.push(args),
  } });
  assert.deepEqual(pages[0].slice(0, 50), first.content[0].text.split("\n").slice(0, 50));
  assert.deepEqual(pages[1], [`agent-50 · worker · ${cwd}`, "Close"]);
  assert.deepEqual(notices, [[`agent-50 · worker · ${cwd}`, "info"]]);
  await seed("agent-50", { session: '{"type":"session"}\n{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"NAMED CONVERSATION"}}\n' });
  let panel;
  const live = command.handler("", { cwd, mode: "tui", hasUI: true, isProjectTrusted: () => true, ui: {
    notify: (...args) => assert.fail(args.join(" ")),
    custom: (factory, options) => new Promise((done) => {
      assert.equal(options.overlay, true);
      assert.equal(options.overlayOptions.anchor, "center");
      const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
      const previous = panel;
      const next = factory({ terminal: { rows: 35 }, requestRender() {} }, theme, {
        matches: (input, binding) => ({ confirm: "\r", cancel: "\x1b" })[binding.split(".").at(-1)] === input,
      }, () => { next.dispose?.(); if (panel === next) panel = previous; done(); });
      panel = next;
    }),
  } });
  const screen = (width = 72) => panel.render(width).join("\n");
  assert.match(screen(), /Named subagents · Page 1[\s\S]*agent-00/);
  panel.handleInput("\x1b[C");
  assert.match(screen(), /Named subagents · Page 2[\s\S]*agent-50/);
  panel.handleInput("\r");
  assert.match(screen(), /Details[\s\S]*Profile · worker/);
  // A long TMPDIR wraps the directory at the normal test width.
  assert.ok(screen(Math.max(72, visibleWidth(`Directory · ${cwd}`) + 4)).includes(cwd));
  assert.doesNotMatch(screen(), /NAMED CONVERSATION/);
  panel.handleInput("t");
  assert.match(screen(), /Transcript · agent-50[\s\S]*NAMED CONVERSATION/);
  panel.handleInput("\x1b");
  assert.match(screen(), /Details[\s\S]*Profile · worker/);
  panel.handleInput("\x1b[D");
  panel.handleInput("\x1b[D");
  assert.match(screen(), /Page 1/);
  panel.handleInput("\x1b");
  await live;
  await command.handler("", { cwd, hasUI: true, isProjectTrusted: () => false, ui: {
    select: () => assert.fail("untrusted inventory must not open"),
    notify: (text, level) => { assert.match(text, /trusted workspace/); assert.equal(level, "warning"); },
  } });
});
