import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { todoEvents } from "../src/features/todos/events.ts";
import { registerTodos } from "../src/features/todos/index.ts";
import { applyTodo, EMPTY_TODOS, normalizeTodo, restoreTodos, TODO_ENTRY } from "../src/features/todos/state.ts";
import { registerTodoView } from "../src/features/todos/view.ts";

const mutate = (state, input) => {
  const result = applyTodo(state, input);
  assert.equal(result.kind, "changed");
  return result.state;
};

test("Todo creates atomically and rejects invalid dependency and status transitions", () => {
  let state = mutate(EMPTY_TODOS, { action: "create", subject: "Build parser" });
  assert.throws(() => applyTodo(state, { action: "create", tasks: [{ subject: "First" }, { subject: "Missing", blockedBy: [404] }] }), /does not exist/);
  assert.throws(() => applyTodo(state, { action: "create", tasks: [{ subject: "First" }, { subject: "Second", blockedBy: [2] }] }), /sibling/);
  assert.equal(state.nextId, 2);
  state = mutate(state, normalizeTodo({ action: "create", tasks: '[{"subject":"Check parser","blockedBy":[1,1]},{"subject":"Document parser"}]' }));
  assert.deepEqual(state.tasks.map((t) => [t.id, t.status, t.blockedBy]), [[1, "pending", undefined], [2, "pending", [1]], [3, "pending", undefined]]);
  state = mutate(state, { action: "update", id: 3, addBlockedBy: [2] });
  assert.throws(() => applyTodo(state, { action: "update", id: 1, addBlockedBy: [3] }), /cycle/);
  assert.throws(() => applyTodo(state, { action: "update", id: 1, addBlockedBy: [1] }), /itself/);
  assert.throws(() => applyTodo(state, { action: "update", id: 1 }), /mutable field/);
  assert.throws(() => applyTodo(state, { action: "list", subject: "Wrong action" }), /does not accept/);
  assert.deepEqual(applyTodo(state, { action: "get", id: 1 }).blocks, [2]);
  state = mutate(state, { action: "update", id: 1, status: "in_progress" });
  state = mutate(state, { action: "update", id: 1, status: "completed" });
  assert.equal(applyTodo(state, { action: "update", id: 1, status: "completed" }).kind, "read");
  assert.throws(() => applyTodo(state, { action: "update", id: 1, status: "pending" }), /Illegal transition/);
  state = mutate(state, { action: "delete", id: 1 });
  assert.throws(() => applyTodo(state, { action: "create", subject: "Cannot add", blockedBy: [1] }), /deleted/);
  assert.throws(() => applyTodo(state, { action: "update", id: 1, status: "in_progress" }), /Illegal transition/);
  assert.deepEqual(applyTodo(state, { action: "list" }).tasks.map(({ id }) => id), [2, 3]);
  assert.deepEqual(applyTodo(state, { action: "list", status: "deleted", includeDeleted: true }).tasks.map(({ id }) => id), [1]);
  assert.deepEqual(applyTodo(state, { action: "get", id: 2 }).tasks[0].blockedBy, [1]);
  state = mutate(state, { action: "update", id: 2, removeBlockedBy: [1] });
  assert.equal(state.tasks[1].blockedBy, undefined);
  state = mutate(state, { action: "clear" });
  assert.equal(state.nextId, 1);
  assert.deepEqual(state.tasks, []);
  assert.equal(applyTodo(state, { action: "clear" }).kind, "read");
});

test("Todo list and get derive readiness from the full branch without saving new state", async (t) => {
  const h = harness();
  h.event("session_start");
  t.after(() => h.event("session_shutdown"));
  const run = async (args) => {
    const result = await h.run(args);
    assert.ok(!result.isError, result.content[0].text);
    return result;
  };
  await run({ action: "create", tasks: [{ subject: "Build" }, { subject: "Review" }, { subject: "Write docs" }] });
  await run({ action: "create", subject: "Ship", blockedBy: [1, 2] });
  await run({ action: "update", id: 1, status: "completed" });
  await run({ action: "update", id: 2, status: "in_progress", activeForm: "reviewing changes" });
  const count = h.branch.length, events = h.emitted.length;
  const list = await run({ action: "list" });
  assert.match(list.content[0].text, /In progress:\n\[in_progress\] #2 Review \(reviewing changes\)\n\nReady:\n\[pending\] #3 Write docs\n\nBlocked:\n\[pending\] #4 Ship · waiting for #2 Review \(in progress\)/);
  assert.deepEqual(list.details.tasks.map(({ id, status }) => [id, status]), [[1, "completed"], [2, "in_progress"], [3, "pending"], [4, "pending"]]);
  assert.deepEqual(list.details.readiness.map(({ id, state }) => [id, state]), [[1, "completed"], [2, "in_progress"], [3, "ready"], [4, "blocked"]]);
  const blocked = { id: 4, state: "blocked", waitingOn: [{ id: 2, subject: "Review", status: "in_progress" }] };
  assert.deepEqual((await run({ action: "list", status: "pending" })).details.readiness.at(-1), blocked);
  const get = await run({ action: "get", id: 4 });
  assert.deepEqual(get.details.readiness, [blocked]);
  assert.deepEqual(get.details.tasks[0].blockedBy, [1, 2], "declared dependencies remain intact");
  assert.equal(h.branch.length, count);
  assert.equal(h.emitted.length, events);
  await run({ action: "update", id: 2, status: "completed" });
  assert.deepEqual((await run({ action: "get", id: 4 })).details.readiness, [{ id: 4, state: "ready", waitingOn: [] }]);
  await run({ action: "delete", id: 2 });
  const deleted = await run({ action: "list", status: "pending" });
  assert.match(deleted.content[0].text, /Ship · waiting for #2 Review \(deleted; unlink or replace\)/);
  assert.deepEqual(deleted.details.readiness.at(-1).waitingOn, [{ id: 2, subject: "Review", status: "deleted" }]);
  await run({ action: "update", id: 4, removeBlockedBy: [2] });
  assert.deepEqual((await run({ action: "get", id: 4 })).details.readiness[0], { id: 4, state: "ready", waitingOn: [] });
  assert.ok(h.branch.every(({ data }) => data.tasks.every((task) => !Object.hasOwn(task, "readiness"))));
});

test("Todo compact list bounds results while retaining exact group counts and full reads", async (t) => {
  const h = harness();
  h.event("session_start");
  t.after(() => h.event("session_shutdown"));
  const task = (id, status, extra = {}) => ({ id, status, subject: `Task ${id}`, ...extra });
  const tasks = [
    task(1, "pending", { subject: `Prerequisite\n${"é".repeat(20_000)}` }),
    task(2, "deleted", { subject: "Removed prerequisite" }),
    task(3, "in_progress", { activeForm: "hidden active form" }),
    task(4, "pending"), task(5, "pending"), task(6, "pending"),
    task(7, "pending", { blockedBy: [2, 1, 4, 5, 6, 8, 9], description: "Full task description", metadata: { fixture: "full metadata" } }),
    task(8, "completed", { subject: "Hidden finished task" }), task(9, "completed"),
    ...Array.from({ length: 200 }, (_, i) => task(i + 10, "completed")),
    ...Array.from({ length: 7 }, (_, i) => task(i + 210, "pending")),
    ...Array.from({ length: 7 }, (_, i) => task(i + 217, "pending", { blockedBy: [1] })),
  ];
  const data = { version: 1, revision: "11111111-1111-4111-8111-111111111111", nextId: 224, tasks };
  h.branch.push({ type: "custom", customType: TODO_ENTRY, data });
  h.event("session_tree");
  const count = h.branch.length, events = h.emitted.length;
  const compact = await h.run({ action: "list", view: "compact", includeDeleted: true });
  const text = compact.content[0].text, { groups, completed, deleted } = compact.details.compact;
  assert.equal(compact.isError, undefined);
  assert.equal(completed, 202);
  assert.equal(deleted, 1);
  assert.deepEqual(Object.values(groups).map(({ total, rows }) => [total, rows.length]), [[1, 1], [11, 5], [8, 5]]);
  assert.match(text, /In progress \(1\):[\s\S]*Ready \(11\):[\s\S]*… 6 more[\s\S]*Blocked \(8\):/);
  assert.match(text, /Removed prerequisite \(deleted; unlink or replace\)/);
  assert.match(text, /\+2 more/);
  assert.match(text, /Completed: 202 \(not listed\)/);
  assert.match(text, /Deleted: 1 \(not listed\)/);
  assert.doesNotMatch(JSON.stringify(compact), /Hidden finished task|Full task description|full metadata|hidden active form/);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 8 * 1024);
  assert.equal(compact.details.tasks, undefined);
  assert.equal(compact.details.readiness, undefined);
  assert.equal(groups.blocked.rows[0].waitingOnCount, 5);
  assert.deepEqual(groups.blocked.rows[0].waitingOn.map(({ id }) => id), [2, 1, 4]);
  const pending = await h.run({ action: "list", view: "compact", status: "pending" });
  assert.equal(pending.details.compact.completed, 0);
  assert.equal(pending.details.compact.groups.blocked.rows[0].waitingOn[0].status, "deleted", "a hidden prerequisite still blocks");
  const completedOnly = await h.run({ action: "list", view: "compact", status: "completed" });
  assert.match(completedOnly.content[0].text, /No open tasks/);
  assert.equal(completedOnly.details.compact.completed, 202);
  const empty = await h.run({ action: "list", view: "compact", status: "deleted" });
  assert.equal(empty.content[0].text, "No tasks.");
  const full = await h.run({ action: "list", view: "full", includeDeleted: true });
  assert.deepEqual(full, await h.run({ action: "list", includeDeleted: true }), "default structured output is unchanged");
  assert.deepEqual(full.details.tasks, tasks);
  assert.deepEqual((await h.run({ action: "get", id: 7 })).details.tasks[0], tasks[6]);
  assert.match((await h.run({ action: "get", id: 7, view: "compact" })).content[0].text, /get does not accept view/);
  assert.equal(h.branch.length, count);
  assert.equal(h.emitted.length, events);
});

test("Todo normalizes JSON-encoded batch items without accepting malformed batches", () => {
  const items = [{ subject: "Plain" }, '{"subject":"Encoded"}'];
  for (const tasks of [items, JSON.stringify(items)]) {
    const input = normalizeTodo({ action: "create", tasks });
    assert.deepEqual(mutate(EMPTY_TODOS, input).tasks.map(({ subject }) => subject), ["Plain", "Encoded"]);
  }
  assert.equal(typeof items[1], "string");
  for (const tasks of [["broken"], ["null"], ["[]"], ['{"subject":"ok","extra":5}'], ['{"subject":"ok","metadata":{"__proto__":0}}']]) {
    assert.throws(() => normalizeTodo({ action: "create", tasks }));
  }
  const large = JSON.stringify({ subject: "Large", description: "x".repeat(130 * 1024) });
  for (const tasks of [[large], JSON.stringify([large])]) {
    const normalized = normalizeTodo({ action: "create", tasks });
    assert.equal(mutate(EMPTY_TODOS, normalized).tasks[0].description.length, 130 * 1024);
  }
});

test("Todo rejects ambiguous inputs and invalid JSON while preserving metadata", () => {
  const cyclic = {};
  cyclic.self = cyclic;
  for (const args of [
    { action: "create", subject: " ", tasks: [{ subject: "Another" }] },
    { action: "create", tasks: [{ subject: "Batch" }], owner: "extra" },
    { action: "create", tasks: [{ subject: "Good" }, { subject: " " }] },
    { action: "create", subject: "Circular", metadata: cyclic },
    JSON.parse('{"action":"create","subject":"Reserved","metadata":{"__proto__":1}}'),
  ]) assert.throws(() => normalizeTodo(args) && applyTodo(EMPTY_TODOS, args));
  const state = mutate(EMPTY_TODOS, { action: "create", subject: "Metadata", metadata: { remove: 2, keep: 3 } });
  const next = mutate(state, { action: "update", id: 1, metadata: { remove: null, add: [1, 2] } });
  assert.deepEqual(next.tasks[0].metadata, { add: [1, 2], keep: 3 });
  assert.deepEqual(state.tasks[0].metadata, { keep: 3, remove: 2 });
  assert.equal(applyTodo(next, { action: "update", id: 1, metadata: { keep: 3, add: [1, 2] } }).kind, "read");
  const deep = Array.from({ length: 24 }).reduce((value) => ({ value }), "leaf");
  const nestedState = mutate(EMPTY_TODOS, { action: "create", subject: "Deep", metadata: { deep } });
  assert.deepEqual(nestedState.tasks[0].metadata, { deep });
  const entry = (data) => ({ type: "custom", customType: TODO_ENTRY, data });
  assert.equal(restoreTodos([entry(state), entry(next)]).revision, next.revision);
  assert.throws(() => restoreTodos([entry(state), entry({ ...next, nextId: 1 })]), /invalid/);
  assert.throws(() => restoreTodos([entry(state), entry({ ...next, tasks: [{ ...next.tasks[0], blockedBy: [1] }] })]), /invalid/);
  assert.equal(restoreTodos([{ type: "custom", customType: "rpiv-todo-state", data: state }]), EMPTY_TODOS);
});

test("Todo supports batches and snapshots past the old count and byte limits", () => {
  const items = Array.from({ length: 410 }, (_, id) => JSON.stringify({ subject: `Task ${id + 1}`, ...(id === 0 ? { metadata: { note: "m".repeat(3000) } } : {}) }));
  const state = mutate(EMPTY_TODOS, normalizeTodo({ action: "create", tasks: items }));
  assert.equal(state.tasks.length, 410);
  assert.equal(state.tasks[0].metadata.note.length, 3000);
  assert.deepEqual(restoreTodos([{ type: "custom", customType: TODO_ENTRY, data: state }]), state);

  const large = { action: "create", subject: "Large", description: "x".repeat(130 * 1024) };
  let full = state;
  for (let count = 0; count < 4; count++) full = mutate(full, large);
  assert.ok(Buffer.byteLength(JSON.stringify(full)) > 512 * 1024);
  full = mutate(full, { action: "update", id: 414, status: "completed" });
  assert.equal(full.tasks.at(-1).status, "completed");
  assert.deepEqual(restoreTodos([{ type: "custom", customType: TODO_ENTRY, data: full }]), full);
});

test("Todo restores a long dependency chain without recursion and refuses a cycle", () => {
  const tasks = Array.from({ length: 4500 }, (_, i) => ({ id: i + 1, subject: "Plan", status: "pending", ...(i < 4499 ? { blockedBy: [i + 2] } : {}) }));
  const data = { version: 1, revision: "22222222-2222-4222-8222-222222222222", nextId: 4501, tasks };
  assert.equal(restoreTodos([{ type: "custom", customType: TODO_ENTRY, data }]).tasks.length, 4500);
  assert.throws(() => applyTodo(data, { action: "update", id: 4500, addBlockedBy: [1] }), /cycle/);
  tasks.at(-1).blockedBy = [1];
  assert.throws(() => restoreTodos([{ type: "custom", customType: TODO_ENTRY, data }]), /invalid/);
});

function harness(withView = false, display, guidance) {
  const hooks = new Map(), commands = new Map(), emitted = [], bus = new EventEmitter(), widgets = new Map();
  let tool, shortcut, shortcutKey, component, options, failWrite = false, toolsExpanded = false;
  let reply;
  const keyNames = { "tui.select.cancel": "esc", "tui.select.confirm": "enter", "tui.select.up": "up", "tui.select.down": "down" };
  const terminal = { rows: 36 };
  const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text, strikethrough: (text) => text };
  const branch = [];
  const ctx = {
    mode: withView ? "tui" : "rpc", hasUI: withView,
    sessionManager: { getSessionId: () => "session-one", getBranch: () => [...branch] },
    ui: {
      setWidget: (key, value) => widgets.set(key, value?.({ terminal }, theme)),
      getToolsExpanded: () => toolsExpanded,
      custom: (factory, props) => {
        options = props;
        return new Promise((resolve) => { reply = resolve; component = factory({ terminal, requestRender() {} }, theme, { matches: (input, key) => keyNames[key] === input }, resolve); });
      },
    },
  };
  const pi = {
    events: { on: (type, handler) => { bus.on(type, handler); return () => bus.off(type, handler); }, emit: (type, data) => { emitted.push([type, data]); bus.emit(type, data); } },
    on: (name, handler) => hooks.set(name, handler), registerTool: (definition) => { tool = definition; },
    registerCommand: (name, def) => commands.set(name, def), registerShortcut: (key, definition) => { shortcutKey = key; shortcut = definition; },
    appendEntry: (customType, data) => { if (failWrite) throw new Error("fixture write failed"); branch.push({ type: "custom", customType, data }); },
  };
  registerTodos(pi, withView ? registerTodoView(pi, display) : undefined, false, guidance);
  const event = (name) => hooks.get(name)({}, ctx);
  const run = (args, signal) => tool.execute("todo-fixture", args, signal, undefined, ctx);
  return { branch, pi, event, run, emitted, widgets, terminal, tool, fail: () => { failWrite = true; },
    open: () => commands.get("todos").handler("", ctx), shortcut: () => shortcut?.handler(ctx), shortcutKey,
    expandTools: (next) => { toolsExpanded = next; },
    render: (width) => component.render(width), press: (input) => component.handleInput(input), options: () => options, dismiss: () => reply?.() };
}

test("Todo events follow committed branch state, privacy and lifecycle", async () => {
  const h = harness();
  h.event("session_start");
  assert.deepEqual(h.emitted[0][1], { version: 1, sessionId: "session-one", revision: null, counts: { pending: 0, in_progress: 0, completed: 0, deleted: 0 }, reason: "session_start" });
  let observedBranch;
  h.pi.events.on(todoEvents.changed, () => { observedBranch = h.branch.at(-1).data.revision; });
  const create = await h.run({ action: "create", subject: "Public title", activeForm: "recording", description: "PRIVATE DESCRIPTION", owner: "PRIVATE OWNER", metadata: { path: "PRIVATE PATH" } });
  const first = create.details.revision;
  assert.equal(observedBranch, first);
  assert.deepEqual(h.emitted[1][1].taskIds, [1]);
  assert.equal(h.emitted[1][1].previousRevision, null);
  const result = await h.run({ action: "create", subject: "Other", blockedBy: [1] });
  assert.equal(h.emitted[2][1].previousRevision, first);
  assert.notEqual(result.details.revision, first);
  const before = h.emitted.length;
  assert.equal((await h.run({ action: "create", subject: "Invalid", blockedBy: [999] })).isError, true);
  await h.run({ action: "list" });
  await h.run({ action: "update", id: 1, status: "pending" });
  assert.equal(h.emitted.length, before);
  h.pi.events.emit(todoEvents.request, { version: 1, requestId: "snap", sessionId: "wrong" });
  assert.equal(h.emitted.length, before + 1);
  h.pi.events.emit(todoEvents.request, { version: 1, requestId: "snap" });
  const snap = h.emitted.at(-1)[1];
  assert.equal(h.emitted.at(-1)[0], todoEvents.snapshot);
  assert.deepEqual(snap.tasks[1].blockedBy, [1]);
  assert.equal(snap.requestId, "snap");
  assert.throws(() => snap.tasks[1].blockedBy.push(4), TypeError);
  assert.doesNotMatch(JSON.stringify(h.emitted), /PRIVATE/);
  h.branch.pop();
  h.event("session_tree");
  assert.equal(h.emitted.at(-1)[1].revision, first);
  assert.equal(h.emitted.at(-1)[1].reason, "session_tree");
  h.fail();
  assert.equal((await h.run({ action: "delete", id: 1 })).isError, true);
  assert.equal(h.emitted.at(-1)[0], todoEvents.reset);
  await assert.rejects(h.run({ action: "delete", id: 1 }, AbortSignal.abort()));
  h.event("session_shutdown");
  h.pi.events.emit(todoEvents.request, { version: 1, requestId: "closed" });
  assert.equal(h.emitted.at(-1)[0], todoEvents.request);
});

test("Moshi compatibility is a display-only saved-session projection of the same Todo state", async () => {
  const tools = new Map();
  const rows = [];
  let saved = false;
  let failProjection = false;
  let failTodo = false;
  const pi = {
    on() {}, registerTool: (tool) => tools.set(tool.name, tool),
    appendEntry(customType, data) {
      if (customType === "pi-tasks:event" ? failProjection : failTodo) throw new Error("fixture write failure");
      rows.push({ type: "custom", customType, data });
    },
  };
  const ctx = { sessionManager: { getSessionId: () => "fixture", getBranch: () => rows, getSessionFile: () => saved ? "/fixture.jsonl" : undefined } };
  registerTodos(pi, undefined, true);
  const run = (name, args) => tools.get(name).execute("fixture", args, undefined, undefined, ctx);
  const projections = () => rows.filter(({ customType }) => customType === "pi-tasks:event").map(({ data }) => data);
  const steps = () => projections().at(-1).state.tasks["factorio-todo"].planSteps;
  assert.equal(tools.get("todo").exposure, "codemode");
  assert.equal(tools.get("task_update").exposure, "model-only");
  assert.equal(tools.get("todo").parameters, tools.get("task_update").parameters);
  await run("task_update", { action: "create", subject: "Check fixture", description: "PRIVATE DESCRIPTION", owner: "PRIVATE OWNER", metadata: { secret: "PRIVATE DATA" } });
  assert.equal(projections().length, 0);
  saved = true;
  await run("task_update", { action: "list" });
  assert.deepEqual(steps(), [{ id: "factorio-todo:s1", text: "Check fixture", status: "pending" }]);
  await run("todo", { action: "update", id: 1, status: "in_progress", activeForm: "PRIVATE ACTIVITY" });
  assert.equal(steps()[0].status, "active");
  await run("task_update", { action: "update", id: 1, status: "completed" });
  assert.equal(steps()[0].status, "done");
  assert.doesNotMatch(JSON.stringify(projections()), /PRIVATE/);
  const before = projections().length;
  failTodo = true;
  assert.equal((await run("task_update", { action: "delete", id: 1 })).isError, true);
  assert.equal(projections().length, before);
  failTodo = false;
  failProjection = true;
  assert.notEqual((await run("task_update", { action: "create", subject: "Still saved" })).isError, true);
  assert.equal(projections().length, before);
  assert.equal(restoreTodos(rows).tasks.length, 2);
  failProjection = false;
  await run("task_update", { action: "delete", id: 1 });
  assert.deepEqual(steps().map(({ text }) => text), ["Still saved"]);
  await run("task_update", { action: "clear" });
  assert.deepEqual(steps(), []);
  assert.equal(restoreTodos(rows).tasks.length, 0);
});

test("Todo widget and centered browser keep visibility separate from stored tasks", async (t) => {
  const h = harness(true);
  t.after(() => { h.dismiss(); h.event("session_shutdown"); });
  h.event("session_start");
  await h.run({ action: "create", tasks: [{ subject: "A pending item" }, { subject: "Active item", description: "Detail line", owner: "Reviewer" }, { subject: "Old item" }] });
  await h.run({ action: "update", id: 2, status: "in_progress", activeForm: "checking live" });
  const widget = () => h.widgets.get("factorio.todos").render(64);
  assert.match(widget()[1], /Active item.*checking live/);
  h.shortcut();
  assert.equal(widget().length, 1);
  h.shortcut();
  await h.run({ action: "update", id: 2, status: "completed" });
  assert.ok(widget().some((line) => line.includes("✓ #2")));
  await h.run({ action: "delete", id: 3 });
  const browser = h.open();
  assert.equal(h.options().overlayOptions.anchor, "center");
  assert.doesNotMatch(h.render(64).join("\n"), /Old item/);
  h.press("d");
  assert.match(h.render(64).join("\n"), /Old item/);
  h.press("down");
  h.press("enter");
  assert.match(h.render(64).join("\n"), /Detail line/);
  h.terminal.rows = 15;
  assert.ok(h.render(22).every((line) => visibleWidth(line) <= 22));
  h.press("esc");
  h.press("esc");
  await browser;
  assert.equal(restoreTodos(h.branch).tasks.length, 3);
});

test("Todo widget supports host expansion, heading mouse action and turn-based completion visibility", async (t) => {
  const h = harness(true, { rows: 3, shortcut: "ctrl+shift+y" });
  t.after(() => h.event("session_shutdown"));
  h.event("session_start");
  assert.equal(h.shortcutKey, "ctrl+shift+y");
  const widget = () => h.widgets.get("factorio.todos");
  await h.run({ action: "create", tasks: Array.from({ length: 9 }, (_, n) => ({ subject: `Task ${n + 1}` })) });
  const text = (w = 64) => widget()?.render(w).join("\n");
  assert.match(text(), /\+8 more \(8 pending\)/);
  assert.doesNotMatch(text(), /Task 9/);
  h.expandTools(true);
  assert.match(text(), /Task 9/);
  assert.doesNotMatch(text(), /more/);
  assert.equal(widget().handleMouse({ type: "click", button: "left", y: 1 }), undefined);
  assert.equal(widget().handleMouse({ type: "click", button: "left", y: 0, shift: true }), undefined);
  assert.equal(widget().handleMouse({ type: "click", button: "left", y: 0 }).handled, true);
  assert.match(text(), /Ctrl\+Shift\+Y/);
  assert.doesNotMatch(text(), /Task 9/);
  h.shortcut();
  assert.match(text(), /Task 9/);
  await h.run({ action: "update", id: 1, status: "completed" });
  assert.match(text(), /✓ #1 Task 1\b/);
  h.event("agent_start");
  assert.doesNotMatch(text(), /✓ #1 Task 1\b/);
  h.terminal.rows = 10;
  assert.ok(widget().render(20).every((line) => visibleWidth(line) <= 20));
  const hidden = harness(true, { rows: 0, shortcut: "off" });
  hidden.event("session_start");
  await hidden.run({ action: "create", subject: "Still browsable" });
  assert.equal(hidden.shortcutKey, undefined);
  assert.equal(hidden.widgets.get("factorio.todos"), undefined);
  const browser = hidden.open();
  assert.match(hidden.render(64).join("\n"), /Still browsable/);
  hidden.press("esc");
  await browser;
  hidden.event("session_shutdown");
});

test("Todo uses custom model guidance and displays the bound key exactly", async (t) => {
  const guidance = { promptSnippet: "Track the current task", promptGuidelines: ["Another custom note."] };
  const h = harness(true, { rows: 16, shortcut: "super+alt+f5" }, guidance);
  t.after(() => h.event("session_shutdown"));
  assert.equal(h.tool.promptSnippet, guidance.promptSnippet);
  assert.deepEqual(h.tool.promptGuidelines, guidance.promptGuidelines);
  h.event("session_start");
  await h.run({ action: "create", subject: "Configured" });
  assert.equal(h.shortcutKey, "super+alt+f5");
  h.shortcut();
  assert.match(h.widgets.get("factorio.todos").render(72).join("\n"), /Super\+Alt\+F5/);
});

test("Todo compact overflow drops completed work first and names hidden statuses and dependencies", async (t) => {
  const h = harness(true, { rows: 4, shortcut: "off" });
  t.after(() => h.event("session_shutdown"));
  h.event("session_start");
  await h.run({ action: "create", subject: "Prerequisite" });
  await h.run({ action: "create", subject: "Dependent", blockedBy: [1] });
  await h.run({ action: "create", tasks: [{ subject: "Extra pending" }, { subject: "Finished work" }] });
  await h.run({ action: "update", id: 4, status: "completed" });
  const text = () => h.widgets.get("factorio.todos").render(72).join("\n");
  assert.match(text(), /Dependent · Blocked by #1/);
  assert.match(text(), /\+2 more \(1 completed, 1 pending\)/);
  assert.doesNotMatch(text(), /Finished work/);
  h.expandTools(true);
  assert.match(text(), /Finished work/);
  h.event("agent_start");
  assert.doesNotMatch(text(), /Finished work/);
  h.event("session_start");
  assert.match(text(), /Finished work/);
});

test("Todo browser filters blocked work and inspects dependencies without changing persisted state", async (t) => {
  const h = harness(true);
  t.after(() => { h.dismiss(); h.event("session_shutdown"); });
  h.event("session_start");
  await h.run({ action: "create", subject: "Prerequisite" });
  await h.run({ action: "create", subject: "Dependent", blockedBy: [1] });
  await h.run({ action: "create", subject: "Completed item" });
  await h.run({ action: "update", id: 3, status: "completed" });
  const count = h.branch.length;
  const browser = h.open();
  const text = () => h.render(64).join("\n");
  assert.match(text(), /Dependent · Blocked/);
  h.press("enter");
  assert.match(text(), /Needed by · #2/);
  h.press("esc");
  h.press("f");
  assert.doesNotMatch(text(), /Completed item/);
  h.press("f");
  assert.doesNotMatch(text(), /Prerequisite/);
  assert.match(text(), /Dependent · Blocked/);
  h.press("enter");
  assert.match(text(), /Depends on · #1 \(open\)/);
  h.press("esc");
  h.press("f");
  assert.match(text(), /Completed item/);
  h.press("esc");
  await browser;
  assert.equal(h.branch.length, count);

  await h.run({ action: "delete", id: 1 });
  assert.match(h.widgets.get("factorio.todos").render(72).join("\n"), /Dependent · Blocked by #1 \(deleted\)/);
  const afterDelete = h.open();
  h.press("f"); h.press("f");
  assert.match(text(), /Dependent · Blocked/);
  h.press("enter");
  assert.match(text(), /Depends on · #1 \(deleted\)/);
  h.press("esc"); h.press("esc");
  await afterDelete;
  assert.equal(h.branch.length, count + 1, "only the explicit delete changed the checklist");
});
