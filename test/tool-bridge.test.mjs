import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { Type } from "typebox";
import { readJsonl, sendJsonl } from "../src/core/jsonl.ts";
import { BRIDGE_FRAME_BYTES, BRIDGE_VERSION, serveParentTools } from "../src/core/tool-bridge.ts";

const spec = { name: "echo", description: "Echo fixture input", parameters: Type.Object({}) };
const ok = (text) => ({ isError: false, result: { content: [{ type: "text", text }], details: {} } });

function connect(t, invoke) {
  const [parent, child] = duplexPair();
  const lifetime = new AbortController();
  const ready = Promise.withResolvers();
  const failed = Promise.withResolvers();
  const messages = [];
  const listeners = new Map();
  const post = (value) => sendJsonl(child, { version: BRIDGE_VERSION, ...value }, BRIDGE_FRAME_BYTES);
  readJsonl(child, BRIDGE_FRAME_BYTES, (record) => {
    messages.push(record);
    if (record.type === "init") void post({ type: "loaded" });
    if (record.type === "check_startup") void post({ type: "ready" });
    if (record.type === "result") listeners.get(record.id)?.(record.result);
  }, (err) => failed.resolve(err));
  const bridge = serveParentTools(parent, { instructions: "Fixture", parentTools: [{ ...spec, invoke }] }, lifetime.signal, () => bridge.checkStartup(), ready.resolve, failed.resolve);
  t.after(() => { lifetime.abort(); parent.destroy(); child.destroy(); });
  return {
    ready: ready.promise, failed: failed.promise, abort: () => lifetime.abort(), disconnect: () => parent.destroy(), messages,
    write: (record) => child.write(record), post,
    call(id, name, args) {
      const next = Promise.withResolvers();
      listeners.set(id, next.resolve);
      void post({ type: "call", id, name, args });
      return next.promise;
    },
  };
}

test("per-child request IDs stay isolated; unknown tool and replay cannot dispatch", { timeout: 3000 }, async (t) => {
  const left = Promise.withResolvers();
  const right = Promise.withResolvers();
  const calls = [];
  const a = connect(t, ({ value }) => { calls.push(value); return left.promise; });
  const b = connect(t, ({ value }) => { calls.push(value); return right.promise; });
  await Promise.all([a.ready, b.ready]);
  const x = a.call(1, "echo", { value: "a" });
  const y = b.call(1, "echo", { value: "b" });
  right.resolve(ok("reply b"));
  assert.equal((await y).content[0].text, "reply b");
  assert.deepEqual(a.messages.map(({ type }) => type), ["init", "check_startup"]);
  left.resolve(ok("reply a"));
  assert.equal((await x).content[0].text, "reply a");
  assert.equal((await a.call(2, "no_grant", {})).isError, true);
  await a.post({ type: "call", id: 1, name: "echo", args: {} });
  assert.match((await a.failed).message, /Invalid child tool request/);
  assert.deepEqual(calls.sort(), ["a", "b"]);
});

test("channel abort and disconnect cancel active requests; late responses are not sent", { timeout: 3000 }, async (t) => {
  for (const end of ["abort", "disconnect"]) {
    const started = Promise.withResolvers();
    const completed = Promise.withResolvers();
    const connection = connect(t, (_args, signal) => { started.resolve(signal); return completed.promise; });
    await connection.ready;
    void connection.call(1, "echo", {});
    const signal = await started.promise;
    const aborted = new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    connection[end]();
    await aborted;
    completed.resolve(ok("late"));
    await new Promise(setImmediate);
    assert.deepEqual(connection.messages.map(({ type }) => type), ["init", "check_startup"]);
  }
});

test("malformed or oversized frames fail without dispatching", { timeout: 3000 }, async (t) => {
  for (const [bytes, error] of [["not json\n", /JSON/], ["x".repeat(BRIDGE_FRAME_BYTES + 1), /size limit/]]) {
    const c = connect(t, () => assert.fail("unexpected dispatch"));
    await c.ready;
    c.write(bytes);
    assert.match((await c.failed).message, error);
  }
});

test("oversized results fail only that call", { timeout: 3000 }, async (t) => {
  const c = connect(t, async ({ large }) => ok(large ? "x".repeat(BRIDGE_FRAME_BYTES) : "small"));
  await c.ready;
  assert.match((await c.call(1, "echo", { large: true })).content[0].text, /could not be sent/);
  assert.equal((await c.call(2, "echo", {})).content[0].text, "small");
});
