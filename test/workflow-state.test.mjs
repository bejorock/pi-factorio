import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { hashStateInput, openWorkflowState } from "../src/features/workflow/state.ts";

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "factorio-workflow-state-"));
  const opened = [];
  t.after(async () => {
    for (const state of opened) await state.close();
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, "session.jsonl"), id = randomUUID();
  const open = async (create, run = id) => {
    const state = await openWorkflowState(file, "session-1", run, create);
    opened.push(state);
    return state;
  };
  return { open, file, id };
}

test("isolates runs, distinguishes null, bounds keys and values, and revokes closed handles", async (t) => {
  const { open } = await setup(t);
  await assert.rejects(open(false), /Missing or invalid state/);
  const state = await open(true);
  await assert.rejects(open(true), /Could not open/);
  const other = await open(true, randomUUID());
  assert.deepEqual(await state.execute("write", { op: "set", key: "job/null", value: null }), { ok: true, revision: 1 });
  assert.deepEqual(await state.execute("get", { op: "get", key: "job/null" }), { found: true, value: null, revision: 1 });
  assert.deepEqual(await other.execute("get", { op: "get", key: "job/null" }), { found: false });
  await assert.rejects(state.execute("long", { op: "get", key: "x".repeat(129) }), /Invalid workflow state key/);
  await assert.rejects(state.execute("oversize", { op: "set", key: "x", value: "x".repeat(16385) }), /16 KiB/);
  await state.close();
  await assert.rejects(state.execute("after-close", { op: "get", key: "job/null" }), /closed/);
});

test("serializes writes and replays exact reads, conflicts, and cursor results after later mutations", async (t) => {
  const { open } = await setup(t);
  const state = await open(true);
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) => state.execute(`key/${index}`, { op: "set", key: `item/${index}`, value: index })));
  assert.ok(results.every((result) => result.ok));
  const cas = { op: "set", key: "a", value: "first", expectedRevision: null };
  const [winner, loser] = await Promise.all([state.execute("first", cas), state.execute("second", cas)]);
  assert.equal(winner.ok, true);
  assert.deepEqual(loser, { ok: false, revision: winner.revision });
  const get = { op: "get", key: "a" };
  const original = await state.execute("read", get);
  assert.deepEqual(await state.execute("delete", { op: "delete", key: "a" }), { ok: true, deleted: true });
  const next = await state.execute("recreated", { ...cas, value: "later" });
  assert.ok(next.revision > winner.revision);
  assert.deepEqual(await state.lookup("read", hashStateInput(get)), { found: true, value: original });
  assert.deepEqual(await state.execute("second", cas), loser);
  assert.deepEqual(await state.lookup("not-issued", hashStateInput(get)), { found: false });
  await assert.rejects(state.execute("first", { ...cas, value: "changed" }), /replay input changed/);
  const page = await state.execute("page-one", { op: "list", prefix: "item/", limit: 2 });
  assert.deepEqual(page.keys.map(({ key }) => key), ["item/0", "item/1"]);
  const later = await state.execute("page-two", { op: "list", prefix: "item/", after: page.next, limit: 2 });
  assert.equal(later.keys[0].key, "item/10");
});

test("an interrupted intent can commit only at its unchanged receipt frontier", async (t) => {
  const { open } = await setup(t);
  const state = await open(true);
  const input = { op: "set", key: "later", value: "value" };
  const before = await state.position();
  await state.execute("agent/a/1/1", { op: "get", key: "later" });
  await assert.rejects(state.execute("script/1", input, undefined, before), /changed after the recorded intent/);
  assert.deepEqual(await state.lookup("script/1", hashStateInput(input)), { found: false });
  const current = await state.position();
  assert.deepEqual(await state.execute("script/1", input, undefined, current), { ok: true, revision: 1 });
  assert.equal(await state.position(), current + 1);
  assert.deepEqual(await state.execute("script/1", input, undefined, current), { ok: true, revision: 1 });
  assert.equal(await state.position(), current + 1);
});

test("missing, public, and corrupt state files are not silently recreated", async (t) => {
  const { open, file } = await setup(t);
  const state = await open(true);
  await state.close();
  const dir = join(file, "..", ".factorio-workflow-state");
  const [name] = await readdir(dir);
  const db = join(dir, name);
  await chmod(db, 0o644);
  await assert.rejects(open(false), /Missing or invalid state/);
  await chmod(db, 0o600);
  await writeFile(db, "invalid SQLite file");
  await assert.rejects(open(false), /Missing or invalid state/);
  await rm(db);
  await assert.rejects(open(false), /Missing or invalid state/);
  assert.deepEqual(await readdir(dir), []);
});

test("killing a run inside a blocked SQLite commit leaves neither a partial value nor its receipt", { timeout: 10_000 }, async (t) => {
  const { open, file, id } = await setup(t);
  const state = await open(true);
  const initial = await state.execute("before", { op: "set", key: "done", value: "before" });
  await state.close();
  const input = { op: "set", key: "done", value: "after" };
  const script = `import { openWorkflowState } from ${JSON.stringify(new URL("../src/features/workflow/state.ts", import.meta.url).href)};
    const store = await openWorkflowState(${JSON.stringify(file)}, 'session-1', ${JSON.stringify(id)}, false);
    process.stdout.write('ready\\n');
    await new Promise(resolve => process.stdin.once('data', resolve));
    await store.execute('script/1', ${JSON.stringify(input)});
    process.stdout.write('committed\\n');`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill("SIGKILL"));
  const exited = once(child, "exit");
  assert.match(String(await Promise.race([once(child.stdout, "data"), exited])), /ready/);
  const directory = join(file, "..", ".factorio-workflow-state");
  const [name] = await readdir(directory);
  const path = join(directory, name);
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    reader.exec("BEGIN");
    assert.equal(reader.prepare("SELECT value FROM kv").get().value, '"before"');
    // The shared reader lock allows the journal write, but prevents COMMIT.
    child.stdin.end("go\n");
    const deadline = performance.now() + 1_000;
    let journal;
    do {
      journal = await stat(`${path}-journal`).catch(() => undefined);
      if (!journal?.size) await sleep(5);
    } while (!journal?.size && performance.now() < deadline);
    assert.ok(journal?.size, "the child reached its transaction before being killed");
    assert.equal(child.kill("SIGKILL"), true);
    assert.deepEqual(await exited, [null, "SIGKILL"]);
  } finally { reader.close(); }
  const reopened = await open(false);
  assert.deepEqual(await reopened.lookup("script/1", hashStateInput(input)), { found: false });
  assert.deepEqual(await reopened.execute("after", { op: "get", key: "done" }), { found: true, revision: initial.revision, value: "before" });
});

test("a real killed process preserves a committed operation without requiring the original reply", async (t) => {
  const { open, file, id } = await setup(t);
  // Exercise the real SQLite worker and kill its owner immediately after the
  // worker confirmed commit but before an external workflow journal can settle.
  const script = `import { openWorkflowState } from ${JSON.stringify(new URL("../src/features/workflow/state.ts", import.meta.url).href)};
    const state = await openWorkflowState(${JSON.stringify(file)}, 'session-1', ${JSON.stringify(id)}, true);
    await state.execute('workflow/1', { op: 'set', key: 'done', value: 7 });
    process.stdout.write('committed\\n');`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => child.kill("SIGKILL"));
  const exited = once(child, "exit");
  const committed = once(child.stdout, "data");
  assert.match(String(await Promise.race([committed, exited])), /committed/);
  child.kill("SIGKILL");
  await exited;
  const state = await open(false);
  assert.deepEqual(await state.lookup("workflow/1", hashStateInput({ op: "set", key: "done", value: 7 })), { found: true, value: { ok: true, revision: 1 } });
  assert.deepEqual(await state.lookup("workflow/2", hashStateInput({ op: "set", key: "never", value: 9 })), { found: false });
  assert.deepEqual(await state.execute("read", { op: "get", key: "done" }), { found: true, revision: 1, value: 7 });
});
