import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { getKeybindings } from "@earendil-works/pi-tui";
import { registerPermissionConfig } from "../src/features/permission/config-panel.ts";
import { AskDialogQueue } from "../src/features/permission/upstream/authority/ask-dialog-queue.ts";
import { loadUnifiedConfig } from "../src/features/permission/upstream/config/config-loader.ts";

const enter = "\r", esc = "\x1b", down = "\x1b[B";

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "factorio-permission-panel-"));
  const cwd = join(root, "project"), agentDir = join(root, "profile");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const user = join(agentDir, "factorio-permissions.json");
  const project = join(cwd, ".pi", "extensions", "pi-factorio", "permissions", "config.json");
  const write = async (path, text) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, text); };
  const notices = [], scopes = [], commands = new Map();
  const policyRules = registerPermissionConfig({ registerCommand: (name, command) => commands.set(name, command), on() {} },
    new AskDialogQueue(), () => false, (surface) => surface === "read" ? { action: "ask", origin: "project" } : undefined);
  const command = commands.get("factorio-permissions");
  assert.equal(policyRules({}).label, "Policy rules");

  async function open({ args = "", trusted = true, choose, interact, editor, idle = true } = {}) {
    let drive;
    await command.handler(args, { cwd, mode: "tui", hasUI: true, isIdle: () => idle, isProjectTrusted: () => trusted,
      ui: {
        notify: (message) => notices.push(message),
        select: async (title, choices) => { assert.equal(title, "Save permissions in…"); scopes.push(choices); return choose; },
        editor: editor ?? (() => assert.fail("Unexpected editor")),
        custom: (factory) => new Promise((resolve, reject) => {
          assert.ok(interact, "Unexpected settings panel");
          let nextRender;
          const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
          const panel = factory({ terminal: { rows: 40 }, requestRender: () => nextRender?.() }, theme, getKeybindings(), resolve);
          const screen = () => panel.render(152).join("\n");
          const keys = (...keys) => keys.forEach((key) => panel.handleInput(key));
          const save = async (choice, row) => {
            keys(enter, ...choice);
            assert.match(screen(), new RegExp(`Edit ${row}`));
            const finished = new Promise((done) => {
              nextRender = () => { if (screen().includes(`${row} saved.`)) done(); };
            });
            keys(enter);
            await finished;
            nextRender = undefined;
          };
          drive = Promise.resolve().then(() => interact({ screen, keys, save }));
          void drive.catch(reject);
        }),
      } });
    await drive;
  }
  return { user, project, settings: join(agentDir, "factorio-settings.json"), open, notices, scopes, write };
}

test("scoped settings edit only the chosen file and preserve named rule order", { timeout: 8_000 }, async (t) => {
  const { user, project, settings, open, write, scopes } = await setup(t);
  const userText = '{"permission":{"write":"allow"}}\n';
  const settingsText = '{"moshiTodoCompatibility":true}\n';
  await write(settings, settingsText);
  const projectText = '{\n  // Keep these exceptions in order.\n  "permission": {\n    "read": {\n      "notes/**": "allow", // Keep this comment.\n      "notes/private.txt": "deny"\n    }\n  }\n}\n';
  await write(user, userText);
  await write(project, projectText);
  await open({ choose: "Project", interact: async ({ keys, screen, save }) => {
    assert.match(screen(), /Project policy/);
    assert.match(screen(), /Turn on Tool permissions in \/factorio-config, then run \/reload/);
    keys(down, down, down);
    assert.match(screen(), /Effective base: Ask \(project\)/);
    await save("deny", "read");
    const text = await readFile(project, "utf8");
    assert.match(text, /\/\/ Keep these exceptions in order\./);
    assert.match(text, /\/\/ Keep this comment\./);
    const read = loadUnifiedConfig(project).config.permission.read;
    assert.deepEqual(Object.entries(read), [["*", "deny"], ["notes/**", "allow"], ["notes/private.txt", "deny"]]);
    await save("inherit", "read");
    assert.deepEqual(Object.entries(loadUnifiedConfig(project).config.permission.read), [["notes/**", "allow"], ["notes/private.txt", "deny"]]);
    keys(esc);
  } });
  assert.deepEqual(scopes, [["User", "Project"]]);
  assert.equal(await readFile(user, "utf8"), userText);
  const before = await readFile(project, "utf8");
  await open({ choose: "User", interact: async ({ keys, screen, save }) => {
    assert.match(screen(), /User policy/);
    keys(down);
    await save("advanced", "Approval prompt");
    keys(esc);
  } });
  assert.deepEqual(loadUnifiedConfig(user).config, { permission: { write: "allow" }, promptStyle: "advanced" });
  assert.equal(await readFile(project, "utf8"), before);
  assert.equal(await readFile(settings, "utf8"), settingsText);
});

test("creating the starter policy is explicit; busy and untrusted commands do not write", { timeout: 8_000 }, async (t) => {
  const { user, project, settings, open, notices, scopes } = await setup(t);
  await open({ trusted: false });
  assert.deepEqual(scopes, [["User"]]);
  await open({ args: "project edit", trusted: false });
  assert.match(notices.at(-1), /trusted project/);
  await open({ args: "user edit", idle: false });
  assert.match(notices.at(-1), /idle/);
  await assert.rejects(readFile(project), { code: "ENOENT" });
  await assert.rejects(readFile(user), { code: "ENOENT" });
  await open({ args: "user", interact: async ({ keys, screen, save }) => {
    assert.match(screen(), /Not configured/);
    await save("create", "Policy file");
    assert.match(screen(), /Configured/);
    keys(esc);
  } });
  assert.deepEqual(loadUnifiedConfig(user).config, { permission: { "*": "ask" } });
  await assert.rejects(readFile(project), { code: "ENOENT" });
  await assert.rejects(readFile(settings), { code: "ENOENT" });
});

test("full scoped editor validates JSONC, can repair it, and refuses stale drafts", async (t) => {
  const { project, open, notices, write } = await setup(t);
  const original = '{"permission":{"read":"ask"}}\n';
  const invalid = '{"permission":{"read":"invalid"}}';
  await write(project, original);
  await open({ args: "project edit", editor: async (title, text) => {
    assert.equal(title, "Project permission rules");
    assert.equal(text, original);
    return invalid;
  } });
  assert.equal(await readFile(project, "utf8"), original);
  assert.match(notices.at(-1), /read|invalid/i);
  const external = '{"permission":{"read":"deny"}}\n';
  await open({ args: "project edit", editor: async () => {
    await write(project, external);
    return '{"permission":{"read":"allow"}}\n';
  } });
  assert.match(notices.at(-1), /changed while the editor was open/);
  assert.equal(await readFile(project, "utf8"), external);
  await write(project, invalid);
  const repaired = '{\n  // Repaired in the scoped editor.\n  "permission": {"read": "ask"}\n}\n';
  await open({ args: "project edit", editor: async (_title, text) => { assert.equal(text, invalid); return repaired; } });
  assert.equal(await readFile(project, "utf8"), repaired);
  assert.match(notices.at(-1), /Turn on Tool permissions in \/factorio-config, then run \/reload/);
});

test("dialog admission yields, serializes, and immediately drops a cancelled waiter", async () => {
  const dialogs = new AskDialogQueue();
  const first = Promise.withResolvers();
  const order = [];
  const active = dialogs.run(() => { order.push("permission"); return first.promise; }, () => "released");
  assert.deepEqual(order, []);
  const cancelled = new AbortController();
  const abandoned = dialogs.run(async () => { assert.fail("Cancelled dialog was presented"); }, () => "cancelled", { signal: cancelled.signal });
  const next = dialogs.run(async () => { order.push("questionnaire"); return "answered"; }, () => "released", { presentImmediately: true });
  assert.deepEqual(order, [], "an immediate questionnaire still waits behind a permission dialog");
  cancelled.abort();
  assert.equal(await abandoned, "cancelled");
  assert.deepEqual(order, ["permission"]);
  first.resolve("allowed");
  assert.equal(await active, "allowed");
  assert.equal(await next, "answered");
  assert.deepEqual(order, ["permission", "questionnaire"]);
});
