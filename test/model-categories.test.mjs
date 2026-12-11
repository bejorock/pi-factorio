import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getKeybindings } from "@earendil-works/pi-tui";
import piFactorio from "../src/index.ts";
import { readGuidanceMode, readModelCategories, readPermissionsEnabled, readTodoDisplay, readTodoGuidance } from "../src/core/settings.ts";
import { readChildOverrides } from "../src/core/child-overrides.ts";
import { discoverAgents } from "../src/features/subagents/agents.ts";
import { loadChildPreparation } from "../src/features/subagents/prepare.ts";
import { createWorkflowAgents } from "../src/features/workflow/agents.ts";

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), "factorio-model-category-"));
  const cwd = join(home, "project");
  const agentDir = join(home, "config");
  await mkdir(agentDir, { recursive: true });
  const profiles = join(cwd, ".pi", "extensions", "pi-factorio", "agents");
  await mkdir(profiles, { recursive: true });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(home, { recursive: true, force: true });
  });
  const settings = join(agentDir, "factorio-settings.json");
  const define = (name, config = "") => writeFile(join(profiles, `${name}.md`), `---\nname: ${name}\ndescription: Fixture\ntools: []\n${config}---\nFinish.\n`);
  return { cwd, agentDir, settings, define };
}

const pi = { getAllTools: () => [], getActiveTools: () => [] };
const models = ["fast", "smart", "cheap"].map((id) => ({ provider: "fixture", id }));
const registry = { getAvailable: () => models, find: (provider, id) => models.find((entry) => entry.provider === provider && entry.id === id) };

test("modelCategory precedence is shared by standalone, workflow and nested preparation", async (t) => {
  const { cwd, agentDir, settings, define } = await setup(t);
  await writeFile(join(agentDir, "settings.json"), '{"defaultProvider":"fixture","defaultModel":"default"}');
  await writeFile(join(cwd, ".pi", "settings.json"), '{"defaultModel":"project"}');
  await writeFile(settings, '{"modelCategories":{"high":"fixture/smart","medium":"fixture/fast","low":"fixture/cheap"}}');
  await define("default-model");
  await define("explicit", "model: fixture/explicit\n");
  await define("category-only", "modelCategory: medium\n");
  await define("both", "model: fixture/explicit:xhigh\nmodelCategory: high\nthinking: low\n");
  await define("locked", "modelCategory: high\nallowOverride: false\n");
  await define("invalid", "modelCategory: premium\n");
  const discovered = await discoverAgents(cwd, true, agentDir);
  assert.match(discovered.errors.join("\n"), /Invalid modelCategory/);
  assert.equal(discovered.agents.find(({ name }) => name === "both").modelCategory, "high");
  const ctx = { cwd, tools: [], isProjectTrusted: () => true, model: { provider: "fixture", id: "active" }, modelRegistry: registry };
  const signal = new AbortController().signal;
  const prepare = await loadChildPreparation(pi, ctx, signal);
  const choose = async (agent, overrides, caller) => (await prepare({ agent, task: "Task", overrides }, !!caller, 1, "fresh", false, caller)).options;
  assert.equal((await choose("default-model")).model, "fixture/project");
  assert.equal((await choose("explicit")).model, "fixture/explicit");
  assert.equal((await choose("category-only")).model, "fixture/fast");
  assert.equal((await choose("both")).model, "fixture/smart");
  assert.equal((await choose("both")).thinking, "low");
  assert.equal((await choose("both", { model: "fixture/other" })).model, "fixture/smart");
  assert.equal((await choose("both", { modelCategory: null, model: "fixture/other:medium" })).model, "fixture/other");
  assert.equal((await choose("both", { modelCategory: null, model: "fixture/other:medium" })).thinking, "medium");
  assert.equal((await choose("both", { modelCategory: "low" }, { cwd, depth: 1, limit: 2 })).model, "fixture/cheap");
  await assert.rejects(choose("locked", { modelCategory: null }), /allowOverride: false/);
  assert.throws(() => readChildOverrides({ modelCategory: "arbitrary" }), /Invalid overrides/);
  const isolated = await loadChildPreparation(pi, ctx, signal, true);
  assert.equal((await isolated({ agent: "both", task: "Task", overrides: { modelCategory: "low" } }, true, 1)).options.model, "fixture/cheap");
  await writeFile(settings, '{"modelCategories":{"high":"fixture/fast","medium":"fixture/missing"}}');
  assert.equal((await choose("both")).model, "fixture/smart", "one preparation retains its mapping snapshot");
  const next = await loadChildPreparation(pi, ctx, signal);
  assert.equal((await next({ agent: "both", task: "Task" }, true, 1)).options.model, "fixture/fast");
  assert.equal((await next({ agent: "default-model", task: "Task" }, true, 1)).options.model, "fixture/project");
  const untrusted = await loadChildPreparation(pi, { ...ctx, isProjectTrusted: () => false }, signal);
  await assert.rejects(untrusted({ agent: "both", task: "Task" }, true, 1), /No configured subagent named both/);
  await assert.rejects(next({ agent: "category-only", task: "Task" }, true, 1), /not in Pi's model registry/);
  await writeFile(settings, '{}');
  const unmapped = await loadChildPreparation(pi, ctx, signal);
  await assert.rejects(unmapped({ agent: "both", task: "Task" }, true, 1), /No model is configured.*high.*factorio-config/);
});

test("a changed category mapping invalidates a workflow checkpoint instead of reusing its output", async (t) => {
  const { cwd, settings, define } = await setup(t);
  await define("categorized", "modelCategory: high\n");
  const ctx = { cwd, tools: [], isProjectTrusted: () => true, modelRegistry: registry };
  const signal = new AbortController().signal;
  const records = [];
  const request = { name: "subagent", sequence: 1, input: { tasks: [{ key: "review", agent: "categorized", task: "Review" }] } };
  await writeFile(settings, '{"modelCategories":{"high":"fixture/smart"}}');
  const first = createWorkflowAgents(pi, ctx, async ({ model }) => {
    assert.equal(model, "fixture/smart");
    return { status: "completed", text: "done" };
  }, { recoverable: true, recordedAgents: [], commitAgent(record) { records.push(record); } }, signal, true);
  t.after(() => first.close());
  await first.dispatch(request, signal);
  assert.ok(records.some(({ kind }) => kind === "settled"));
  await writeFile(settings, '{"modelCategories":{"high":"fixture/fast"}}');
  const resumed = createWorkflowAgents(pi, ctx, () => assert.fail("unexpected child launch"), {
    recoverable: true, recordedAgents: records,
  }, signal, true);
  t.after(() => resumed.close());
  await assert.rejects(resumed.dispatch(request, signal), /changed since checkpoint/);
});

test("Todo settings accept a larger line budget and validated Pi keys, with independent guidance defaults", async (t) => {
  const { settings } = await setup(t);
  const set = (todoDisplay, todoGuidance) => writeFile(settings, JSON.stringify({ todoDisplay, todoGuidance }));
  await set({ rows: 40, shortcut: " Alt+] " }, { promptSnippet: "Track this work", promptGuidelines: ["One task per change."] });
  assert.deepEqual(await readTodoDisplay(settings), { rows: 40, shortcut: "alt+]" });
  assert.deepEqual(await readTodoGuidance(settings), { promptSnippet: "Track this work", promptGuidelines: ["One task per change."] });
  for (const shortcut of ["ctr+]", "alt+alt+t", "ctrl++t", "ctrl+f13", "\u001b"]) {
    await set({ rows: -1, shortcut }, { promptSnippet: "Still valid", promptGuidelines: [" "] });
    assert.deepEqual(await readTodoDisplay(settings), { rows: 12, shortcut: "ctrl+shift+t" });
    assert.deepEqual(await readTodoGuidance(settings), { promptSnippet: "Still valid" });
  }
});

test("preview mode values fall back to Default without changing permission settings", async (t) => {
  const { settings } = await setup(t);
  for (const guidanceMode of ["standard", "drive", "off"]) {
    await writeFile(settings, JSON.stringify({ guidanceMode, permissionsEnabled: true }));
    assert.equal(await readGuidanceMode(settings), "default");
    assert.equal(await readPermissionsEnabled(settings), true);
  }
});

test("/factorio-config saves, clears and cancels without touching Pi settings", async (t) => {
  const { cwd, agentDir, settings } = await setup(t);
  const piSettings = join(agentDir, "settings.json");
  await writeFile(piSettings, '{"defaultModel":"unchanged"}');
  const commands = new Map();
  let adapterLoaded = false;
  await piFactorio({
    registerCommand: (name, options) => commands.set(name, options), registerTool() {}, registerFlag() {}, on() {},
    events: { emit(name, data) {
      if (name === "factorio:ask:adapters:discover" && adapterLoaded) data.reply({ id: "fixture", label: "Desk Answers" });
    }, on() { return () => {}; } },
  });
  const command = commands.get("factorio-config");
  assert.ok(command);
  assert.ok(!commands.has("factorio-guidance"));
  const completeMode = commands.get("factorio-mode").getArgumentCompletions;
  assert.deepEqual(completeMode("").map(({ value }) => value), ["default", "ultracode"]);
  assert.deepEqual(completeMode("ultra").map(({ value }) => value), ["ultracode"]);
  assert.equal(completeMode("ultracode"), null, "Enter runs an exact mode instead of accepting autocomplete");
  const notices = [];
  const modes = [];
  const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
  const enter = "\r", esc = "\x1b", down = "\x1b[B", up = "\x1b[A";
  const open = async (interact, mode = "tui") => {
    let driving;
    await command.handler("", {
      cwd, hasUI: true, mode, isIdle: () => true, modelRegistry: registry,
      ui: {
        notify: (message) => notices.push(message), theme,
        setStatus: (key, text) => { if (key === "factorio-mode") modes.push(text); },
        custom: (factory, options) => new Promise((resolve, reject) => {
          assert.equal(options.overlayOptions.anchor, "center");
          let rendered;
          const terminal = { rows: 34 };
          const panel = factory({ terminal, requestRender: () => { rendered?.(); rendered = undefined; } }, theme, getKeybindings(), resolve);
          const screen = (rows = 34) => { terminal.rows = rows; return panel.render(100).join("\n"); };
          const keys = (...keys) => keys.forEach((key) => panel.handleInput(key));
          const save = async (search, label) => {
            for (const char of search) keys(char);
            const next = new Promise((resolve) => { rendered = resolve; });
            panel.handleInput(enter);
            await next;
            if (screen().includes("Saving…")) await new Promise((resolve) => { rendered = resolve; });
            assert.match(screen(), new RegExp(`${label} saved`));
          };
          driving = Promise.resolve().then(() => interact({ keys, screen, save }));
          void driving.catch(reject);
        }),
      },
    });
    await driving;
  };
  await open(async ({ keys, screen, save }) => {
    const view = screen();
    assert.match(view, /Factorio settings[\s\S]*│ Ask integrations[^\n]*\n│ › Answer adapters[^\n]*\n│ +│\n│ Model categories/);
    const adapter = view.split("\n").find((line) => line.includes("Answer adapters"));
    const model = view.split("\n").find((line) => line.includes("Not configured"));
    assert.equal(adapter.indexOf("Off"), model.indexOf("Not configured"));
    assert.match(screen(15), /Answer adapters[^\n]*\n│ Model categories/);
    assert.match(screen(), /No compatible adapter loaded/);
    keys(enter);
    assert.doesNotMatch(screen(), /Edit Answer adapters/);
    keys(down, enter);
    assert.match(screen(), /Edit high/);
    keys(esc);
    assert.match(screen(), /Model categories/);
    await assert.rejects(readFile(settings), { code: "ENOENT" });
    keys(enter);
    await save("smart", "high");
    keys(down, enter);
    await save("fast", "medium");
    assert.deepEqual(await readModelCategories(settings), { high: "fixture/smart", medium: "fixture/fast" });
    keys(up, enter);
    await save("clear", "high");
    keys(esc);
  });
  assert.deepEqual(await readModelCategories(settings), { medium: "fixture/fast" });
  adapterLoaded = true;
  await open(async ({ keys, screen, save }) => {
    keys(enter);
    assert.match(screen(), /Enable Desk Answers/);
    assert.match(screen(), /Share question text/);
    keys(esc);
    assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { modelCategories: { medium: "fixture/fast" } });
    keys(enter);
    await save("desk", "Answer adapters");
    keys(esc);
  });
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), {
    modelCategories: { medium: "fixture/fast" }, askAdapters: [{ id: "fixture", label: "Desk Answers" }],
  });
  adapterLoaded = false;
  await open(async ({ keys, screen, save }) => {
    assert.match(screen(), /Desk Answers \(not loaded\)/);
    keys(enter);
    assert.match(screen(), /Disable Desk Answers/);
    await save("disable", "Answer adapters");
    keys(esc);
  });
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { modelCategories: { medium: "fixture/fast" } });
  await open(async ({ keys, screen, save }) => {
    assert.match(screen(), /Todo integrations[^\n]*\n[^\n]*Moshi checklists[^\n]*Off/);
    keys(down, down, down, down, down, down, enter);
    assert.match(screen(), /Store task names and statuses/);
    await save("on", "Moshi checklists");
    keys(esc);
  });
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { modelCategories: { medium: "fixture/fast" }, moshiTodoCompatibility: true });
  await open(async ({ keys, screen, save }) => {
    assert.match(screen(), /Todo integrations[^\n]*\n[^\n]*Moshi checklists[^\n]*On/);
    keys(down, down, down, down, down, down, enter);
    await save("off", "Moshi checklists");
    keys(esc);
  });
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { modelCategories: { medium: "fixture/fast" } });
  await open(async ({ keys, screen, save }) => {
    assert.match(screen(), /Todo display[\s\S]*Widget rows[^\n]*12[\s\S]*Widget shortcut[^\n]*Ctrl\+Shift\+T/);
    keys(down, down, down, down, enter);
    await save("off", "Widget rows");
    keys(down, enter);
    await save("Ctrl+Shift+Y", "Widget shortcut");
    keys(esc);
  });
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { modelCategories: { medium: "fixture/fast" }, todoDisplay: { rows: 0, shortcut: "ctrl+shift+y" } });
  await open(async ({ keys, screen }) => {
    assert.match(screen(), /Widget rows[^\n]*Off[\s\S]*Widget shortcut[^\n]*Ctrl\+Shift\+Y/);
    keys(esc);
  });
  const policy = '{"permission":{"write":"deny"}}\n';
  const userPolicy = join(agentDir, "factorio-permissions.json");
  const projectPolicyDir = join(cwd, ".pi", "extensions", "pi-factorio", "permissions");
  const projectPolicy = join(projectPolicyDir, "config.json");
  await mkdir(projectPolicyDir, { recursive: true });
  await Promise.all([writeFile(userPolicy, policy), writeFile(projectPolicy, policy)]);
  const previous = JSON.parse(await readFile(settings, "utf8"));
  await open(async ({ keys, screen, save }) => {
    keys(up, up);
    assert.match(screen(), /Permissions[^\n]*\n[^\n]*Tool permissions[^\n]*Off[^\n]*\n[^\n]*Policy rules/);
    assert.match(screen(), /Changes apply after \/reload/);
    keys(enter);
    await save("on", "Tool permissions");
    keys(esc);
  });
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { ...previous, permissionsEnabled: true });
  await open(async ({ keys, screen, save }) => {
    keys(up, up);
    assert.match(screen(), /Tool permissions[^\n]*On/);
    keys(enter);
    await save("off", "Tool permissions");
    keys(esc);
  });
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), previous);
  assert.equal(await readFile(userPolicy, "utf8"), policy);
  assert.equal(await readFile(projectPolicy, "utf8"), policy);
  await open(async ({ keys, screen, save }) => {
    keys(up, up, up);
    assert.match(screen(), /Agent[^\n]*\n[^\n]*Mode[^\n]*Default/);
    assert.match(screen(), /next turn/);
    keys(enter);
    await save("ultracode", "Mode");
    keys(esc);
  });
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { ...previous, guidanceMode: "ultracode" });
  await open(async ({ keys, screen, save }) => {
    keys(up, up, up);
    assert.match(screen(), /Mode[^\n]*UltraCode/);
    keys(enter);
    await save("default", "Mode");
    keys(esc);
  });
  assert.deepEqual(modes, ["⚡ UltraCode", undefined]);
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), previous);
  await open(undefined, "rpc");
  assert.match(notices.at(-1), /terminal UI/);
  assert.equal(await readFile(piSettings, "utf8"), '{"defaultModel":"unchanged"}');
  await writeFile(settings, '{"modelCategories":{"medium":"missing-provider"}}');
  await open(undefined);
  assert.match(notices.at(-1), /Invalid Factorio settings/);
  assert.equal(await readFile(settings, "utf8"), '{"modelCategories":{"medium":"missing-provider"}}');
});
