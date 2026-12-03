import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { registerAsk } from "../src/features/ask/index.ts";
import { registerAskIntegration } from "../src/features/ask/integration.ts";

const questions = [
  { id: "color", label: "Color", prompt: "Which color?", options: [{ label: "Red", description: "Warm color", preview: "Private preview" }, { label: "Blue" }] },
  { id: "copy", label: "Copy", prompt: "Keep a copy?", options: [{ label: "Yes" }, { label: "No" }] },
];
const prefix = "factorio:ask:adapter:fixture:";
const receipt = (requestId, submissionId) => ({ version: 1, requestId, submissionId });
const decision = (choices) => ({ cancelled: false, answers: choices.map((answer, questionIndex) => ({ questionIndex, kind: "option", answer })) });
const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text, italic: (text) => text, underline: (text) => text, strikethrough: (text) => text };

async function harness(t, file, { mode = "tui", enabled = true, loaded = true, duplicate = false, sessionId = "fixture" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "factorio-ask-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = join(root, "factorio-settings.json");
  const adapter = { id: "fixture", label: "Fixture Answers" };
  if (enabled) await writeFile(settings, JSON.stringify({ askAdapters: [adapter] }));
  const events = new EventEmitter();
  const hooks = new Map();
  const commands = new Map();
  const records = [];
  const selectors = [];
  const history = [];
  const ui = {
    custom(factory) {
      const result = Promise.withResolvers();
      ui.form = factory({ terminal: { rows: 30 }, requestRender() {} }, theme, {}, result.resolve);
      return result.promise;
    },
    select(title, options, { signal }) {
      const pending = Promise.withResolvers();
      selectors.push({ title, options, signal, ...pending });
      return pending.promise; // Intentionally ignores its own abort signal.
    },
    setStatus(key, data) { history.push([key, JSON.parse(data)]); },
  };
  const ctx = { mode, hasUI: true, ui, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => file } };
  for (const name of ["opened", "closed"]) {
    events.on(`factorio:ask:${name}`, (data) => records.push([name, data]));
    events.on(`${prefix}${name}`, (data) => records.push([`adapter:${name}`, data]));
  }
  const pi = {
    events: { emit: (name, data) => events.emit(name, data), on: (name, cb) => { events.on(name, cb); return () => events.off(name, cb); } },
    on: (name, handler) => hooks.set(name, [...(hooks.get(name) ?? []), handler]),
    registerTool() {}, registerCommand: (name, command) => commands.set(name, command),
  };
  const integration = registerAskIntegration(pi, () => settings);
  const ask = registerAsk(pi, integration);
  if (loaded) events.on("factorio:ask:adapters:discover", ({ reply }) => reply(adapter));
  if (duplicate) events.on("factorio:ask:adapters:discover", ({ reply }) => reply({ ...adapter, label: "Duplicate" }));
  for (const handler of hooks.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
  const request = (input, adapter = "fixture") => {
    let result;
    events.emit(`factorio:ask:adapter:${adapter}:request`, { ...input, reply: (value) => { result = value; } });
    return result;
  };
  return {
    ask: (q = questions, signal) => ask({ questions: q }, ctx, signal), events, records, selectors, history, ui, ctx, commands,
    settingsSection: () => integration.settingsSection(settings, () => true),
    status: (requestId) => request({ action: "status", requestId }),
    submit: (requestId, submissionId, choices, adapter) => request({ action: "submitAnswer", requestId, submissionId, choices }, adapter),
    press: (...keys) => keys.forEach((key) => ui.form.handleInput(key)),
    requestId: () => records.filter(([name]) => name === "opened").at(-1)[1].requestId,
    shutdown: async () => { for (const handler of hooks.get("session_shutdown") ?? []) await handler({}, ctx); },
  };
}

async function saved(t) {
  const root = await mkdtemp(join(tmpdir(), "factorio-ask-actions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, "session.jsonl");
}

test("opt-in adapter accepts a full batch once, recovers the receipt, and doesn't publish answers or previews", async (t) => {
  const file = await saved(t);
  const h = await harness(t, file);
  const turn = new AbortController();
  const run = h.ask(questions, turn.signal);
  const id = h.requestId(), nonce = randomUUID();
  assert.deepEqual(h.records[0], ["opened", { version: 1, requestId: id }]);
  assert.deepEqual(h.records[1], ["adapter:opened", { version: 1, requestId: id, questions: [
    { header: "Color", question: "Which color?", options: [{ label: "Red", description: "Warm color" }, { label: "Blue", description: undefined }] },
    { header: "Copy", question: "Keep a copy?", options: [{ label: "Yes", description: undefined }, { label: "No", description: undefined }] },
  ] }]);
  assert.equal(h.submit(id, nonce, ["Blue", "No"], "not-configured"), undefined);
  assert.equal(h.submit(id, nonce, ["Blue"]).status, "invalid");
  assert.equal(h.submit(id, nonce, ["Purple", "No"]).status, "invalid");
  assert.equal(h.submit(randomUUID(), nonce, ["Blue", "No"]).status, "closed");
  assert.equal(h.status(id).state, "open");
  const accepted = { status: "accepted", receipt: receipt(id, nonce) };
  // A failed reply callback must not lose the decision; a retry gets the same receipt.
  h.events.emit(`${prefix}request`, { action: "submitAnswer", requestId: id, submissionId: nonce, choices: ["Blue", "No"], reply() { throw new Error("lost reply"); } });
  assert.deepEqual(h.submit(id, nonce, ["Blue", "No"]), accepted);
  assert.equal(h.submit(id, nonce, ["Red", "No"]).status, "conflict");
  assert.equal(h.submit(id, randomUUID(), ["Blue", "No"]).status, "conflict");
  h.press("\r", "\r", "\r");
  assert.deepEqual((await run).details, decision(["Blue", "No"]));
  assert.equal(turn.signal.aborted, false);
  assert.deepEqual(h.records.at(-1), ["closed", { version: 1, requestId: id, status: "answered" }]);
  assert.deepEqual(Object.keys(h.records.find(([name]) => name === "adapter:closed")[1]).sort(), ["requestId", "state", "version"]);
  assert.equal((await stat(`${file}.factorio-interactions/${id}.closed.json`)).mode & 0o777, 0o600);
  await h.shutdown();
  const reopened = await harness(t, file);
  assert.deepEqual(reopened.status(id), { state: "accepted", receipt: receipt(id, nonce) });
  assert.deepEqual(reopened.submit(id, nonce, ["Blue", "No"]), accepted);
  const other = await harness(t, file, { sessionId: "different" });
  assert.equal(other.status(id).state, "unavailable");
  assert.equal(other.submit(id, nonce, ["Blue", "No"]).status, "unavailable");
});

test("terminal accept and Escape each win before a same-tick adapter reply; new Ask uses a new ID", async (t) => {
  const h = await harness(t, await saved(t));
  const local = h.ask([questions[0]]);
  const first = h.requestId();
  h.press("\r");
  assert.equal(h.submit(first, randomUUID(), ["Blue"]).status, "conflict");
  assert.deepEqual((await local).details, decision(["Red"]));
  assert.equal(h.status(first).state, "accepted");
  const cancel = h.ask([questions[0]]);
  const second = h.requestId();
  assert.notEqual(first, second);
  h.press("\x1b");
  assert.equal(h.submit(second, randomUUID(), ["Blue"]).status, "closed");
  assert.deepEqual((await cancel).details, { cancelled: true, answers: [] });
  assert.equal(h.status(second).state, "cancelled");
});

test("an adapter can answer on the offer callback, even before the form promise settles", async (t) => {
  const h = await harness(t, await saved(t));
  let result;
  h.events.on(`${prefix}opened`, ({ requestId }) => {
    result = h.submit(requestId, randomUUID(), ["Blue"]);
  });
  assert.deepEqual((await h.ask([questions[0]])).details, decision(["Blue"]));
  assert.equal(result.status, "accepted");
  assert.deepEqual(h.records.map(([name]) => name), ["opened", "adapter:opened", "adapter:closed", "closed"]);
});

test("storage failure never returns an accepted answer or falls back to nondurable submit", async (t) => {
  const file = await saved(t);
  const h = await harness(t, file);
  const pending = h.ask([questions[0]]);
  const id = h.requestId();
  // A non-file at the exact terminal record path simulates a commit failure.
  await mkdir(`${file}.factorio-interactions/${id}.closed.json`);
  assert.equal(h.submit(id, randomUUID(), ["Blue"]).status, "unavailable");
  const result = await pending;
  assert.equal(result.isError, true);
  assert.deepEqual(result.details, { answers: [], cancelled: false, error: "answer_storage" });
  assert.equal(h.status(id).state, "unavailable");
  assert.equal(h.records.at(-1)[1].status, "failed");
});

test("disabled and ephemeral sessions retain local Ask without exposing an adapter", async (t) => {
  for (const h of await Promise.all([harness(t, await saved(t), { enabled: false }), harness(t, undefined),
    harness(t, await saved(t), { loaded: false }), harness(t, await saved(t), { duplicate: true })])) {
    const result = h.ask([questions[0]]);
    assert.deepEqual(h.records.map(([name]) => name), ["opened"]);
    assert.notEqual(h.submit(h.requestId(), randomUUID(), ["Blue"])?.status, "accepted");
    h.press("\r");
    assert.deepEqual((await result).details, decision(["Red"]));
  }
});

test("enabling and disabling in settings changes the next Ask without restarting Pi", async (t) => {
  const h = await harness(t, await saved(t), { enabled: false });
  const [row] = (await h.settingsSection()).rows;
  assert.equal(row.value(), "Off");
  await row.save(row.choices()[0].value);
  assert.equal(row.value(), "Fixture Answers");
  const enabled = h.ask([questions[0]]);
  assert.equal(h.submit(h.requestId(), randomUUID(), ["Blue"]).status, "accepted");
  assert.deepEqual((await enabled).details, decision(["Blue"]));
  await row.save(row.choices()[0].value);
  const disabled = h.ask([questions[0]]);
  assert.equal(h.records.at(-1)[0], "opened");
  assert.equal(h.submit(h.requestId(), randomUUID(), ["Blue"]), undefined);
  h.press("\r");
  assert.deepEqual((await disabled).details, decision(["Red"]));
});

test("RPC picker close is separate from turn abort, and a lost completion can be queried", async (t) => {
  const h = await harness(t, await saved(t), { mode: "rpc" });
  const turn = new AbortController();
  const pending = h.ask(questions, turn.signal);
  const requestId = h.requestId();
  h.selectors[0].resolve("Red");
  await new Promise(setImmediate);
  assert.equal(h.selectors.length, 2);
  assert.deepEqual(h.history.map(([, data]) => data), [0, 1].map((questionIndex) => ({ version: 1, requestId, questionIndex })));
  const submissionId = randomUUID();
  assert.equal(h.submit(requestId, submissionId, ["Blue", "No"]).status, "accepted");
  assert.equal(h.selectors[1].signal.aborted, true);
  assert.equal(turn.signal.aborted, false);
  h.selectors[1].resolve("Yes");
  assert.deepEqual((await pending).details, decision(["Blue", "No"]));
  assert.deepEqual(h.history.pop(), ["factorio:ask:v1", { version: 1, requestId, state: "accepted" }]);
  await h.commands.get("factorio-ask-status").handler(requestId, h.ctx);
  assert.deepEqual(h.history.pop(), ["factorio:ask:v1:status", { version: 1, requestId, state: "accepted", receipt: receipt(requestId, submissionId) }]);
});
