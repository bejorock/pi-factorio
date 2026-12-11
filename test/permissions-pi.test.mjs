import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

const tool = (name, args) => ({ name, args });
const target = "write-fixture.txt";
const allowed = "AUTHORIZED WRITE";
const rules = (permission, extra = {}) => JSON.stringify({ permission, ...extra });
const userRules = rules({ "*": "deny", write: { "*": "allow", [target]: "deny" }, read: "allow" });
const projectPermission = {
  write: { "*": "ask", "never.txt": "deny" }, read: { "*": "allow", "blocked.txt": "deny" },
  subagent: "allow", workflow_run: "allow", questionnaire: "allow",
};
const projectRules = rules(projectPermission, { permissionReviewLog: true, promptTimeoutMs: 2500 });
const forwardedTitle = "Permission Required (Subagent): write";
const closedNotice = `Fixture dialog closed: ${forwardedTitle}`;
const projectPolicyDir = (cwd) => join(cwd, ".pi", "extensions", "pi-factorio", "permissions");
const profileMarker = "NATIVE_PERMISSION_CHILD";

async function start(t, { trusted = true, user = userRules, project = projectRules, userLocal, projectLocal, replies = [],
  settings = { permissionsEnabled: true }, autoApprove = false, reloadable = false } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-permissions-pi-"));
  let server;
  let stopPi;
  t.after(async () => {
    // Pi's shutdown hooks can still write permission logs into this directory.
    try {
      await stopPi?.();
    } finally {
      server?.close();
      server?.closeAllConnections();
      await rm(cwd, { recursive: true, force: true });
    }
  });
  const config = join(cwd, "config");
  const inner = join(cwd, "inner");
  await Promise.all([mkdir(config), mkdir(inner), mkdir(join(cwd, "sessions"))]);
  async function put(path, text) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, text); }
  const settingsPath = join(config, "factorio-settings.json");
  if (settings !== null) await put(settingsPath, JSON.stringify(settings));
  if (user !== null) await put(join(config, "factorio-permissions.json"), user);
  if (userLocal !== undefined) await put(join(config, "factorio-permissions.local.json"), userLocal);
  if (project !== null) await put(join(projectPolicyDir(cwd), "config.json"), project);
  if (projectLocal !== undefined) await put(join(projectPolicyDir(cwd), "config.local.json"), projectLocal);
  // Only this root is trusted. A child's cwd cannot choose an independent policy.
  await put(join(projectPolicyDir(inner), "config.json"), rules({ write: "allow", read: "allow" }));
  await put(join(cwd, "blocked.txt"), "BLOCKED FILE CONTENT");
  await put(join(cwd, "readable.txt"), "WORKFLOW READ OK");
  const files = join(cwd, ".pi", "extensions", "pi-factorio");
  for (const name of ["worker", "reader"]) {
    const grant = name === "worker" ? "write" : "read";
    await put(join(files, "agents", `${name}.md`), `---\nname: ${name}\ndescription: Permission integration fixture\nmodel: permissionfixture/fixture\ntools: [${grant}]\nextensions: []\ndefaultContext: fresh\n---\n${profileMarker} ${name}\n`);
  }
  await put(join(files, "workflows", "review.js"), `export const meta = { name: "review", description: "Check direct tool and child policies", tools: ["read", "subagent"] };
const good = await tools.read({ path: "readable.txt" });
let blocked;
try { await tools.read({ path: "blocked.txt" }); } catch (error) { blocked = error.message; }
const [child] = await tools.subagent({ tasks: [{ key: "leaf", agent: "worker", task: "CHILD WRITE", cwd: "inner" }] });
return [good.content[0].text, blocked, child.value ?? child.message].join(" | ");`);
  const requests = [];
  let failure;
  server = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(404).end(); return; }
    try {
      assert.equal(req.url, "/v1/chat/completions");
      let raw = "";
      for await (const part of req) raw += part;
      const { messages, tools } = JSON.parse(raw);
      const text = (m) => typeof m.content === "string" ? m.content : m.content?.map(({ text }) => text).join("\n");
      const child = text(messages[0]).includes(profileMarker);
      const job = text(messages.findLast(({ role }) => role === "user"));
      const last = messages.at(-1);
      const names = tools?.map(({ function: { name } }) => name) ?? [];
      if (child) assert.deepEqual(names, job === "CHILD WRITE" ? ["write"] : ["read"]);
      const ultraCode = messages.some((message) => message.role === "system" && text(message)?.includes("<factorio_working_guidance>"));
      if (child) assert.equal(ultraCode, false, "parent mode does not change the child profile's prompt");
      requests.push({ child, job, role: last.role, names, ultraCode, ...(last.role === "tool" && { result: text(last) }) });
      let next;
      if (last.role !== "tool") {
        if (job === "ROOT WRITE" || job === "CHILD WRITE") next = tool("write", { path: target, content: allowed });
        else if (job === "ROOT DENY") next = tool("write", { path: "never.txt", content: "MUST NOT WRITE" });
        else if (job === "DO CHILD") next = tool("subagent", { tasks: [{ agent: "worker", task: "CHILD WRITE", cwd: "inner" }] });
        else if (job === "WORKFLOW") next = tool("workflow_run", { name: "review" });
        else if (job !== "CHECK LOADOUT") throw new Error(`Unexpected fixture task ${job}`);
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      function chunk(delta, stop = null) {
        res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason: stop }] })}\n\n`);
      }
      if (next) {
        assert.ok(names.includes(next.name), `Model can call ${next.name}; available: ${names}`);
        chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: next.name, arguments: JSON.stringify(next.args) } }] });
        chunk({}, "tool_calls");
      } else chunk({ role: "assistant", content: child ? `CHILD RESULT: ${text(last)}` : "Root done" }, "stop");
      res.end("data: [DONE]\n\n");
    } catch (error) { failure = error; res.end(); }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const provider = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "fixture-only", models: [{ id: "fixture" }] };
  await put(join(config, "models.json"), JSON.stringify({ providers: { permissionfixture: provider } }));
  const processEnv = { ...process.env, PI_CODING_AGENT_DIR: config, PI_CODING_AGENT_SESSION_DIR: join(cwd, "sessions"), NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" };
  delete processEnv.FACTORIO_CHILD_SESSION;
  const fixtureExtension = join(cwd, "fixture-observer.mjs");
  await put(fixtureExtension, `export default (pi) => {
    pi.on("ui_prompt_end", (event, ctx) => {
      if (event.kind === "confirm") ctx.ui.notify("Fixture dialog closed: " + event.title, "info");
    });
    ${reloadable ? 'pi.registerCommand("fixture-reload", { async handler(_args, ctx) { await ctx.reload(); } });' : ""}
  };`);
  const parent = spawn(process.execPath, [resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
    "--mode", "rpc", "--offline", trusted ? "--approve" : "--no-approve", "--no-extensions", "--no-skills", "--no-themes",
    "--no-mcp", "--no-context-files", "--no-prompt-templates", "--no-tools", "--tools", "write,read,subagent,workflow_run,questionnaire",
    "--model", "permissionfixture/fixture", "-e", resolve("src/index.ts"), "-e", fixtureExtension,
    ...(autoApprove ? ["--factorio-auto-approve"] : [])], { cwd, env: processEnv, stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(parent, "close");
  stopPi = async () => { parent.stdin.end(); parent.kill(); await closed; };
  let stderr = "";
  let sequence = 0;
  let waiting;
  const prompts = [];
  const transcript = [];
  const events = new EventEmitter();
  const send = (data) => parent.stdin.write(JSON.stringify(data) + "\n");
  parent.stderr.on("data", (chunk) => { stderr += chunk; });
  createInterface({ input: parent.stdout }).on("line", (line) => {
    try {
      const row = JSON.parse(line);
      transcript.push(row);
      events.emit("row");
      if (row.type === "extension_ui_request") {
        if (row.method === "notify") return;
        if (row.method === "setStatus" || row.method === "setWidget") return;
        prompts.push(row);
        const replyTo = (data) => send({ type: "extension_ui_response", id: row.id, ...data });
        if (row.method === "select" && row.options?.includes("Run workflow")) replyTo({ value: "Run workflow" });
        else if (row.method === "confirm" && replies.length) {
          const reply = replies.shift();
          if (typeof reply === "boolean") replyTo({ confirmed: reply });
        } else throw new Error(`Unexpected permission fixture dialog ${JSON.stringify(row)}`);
      }
      if (row.type === "agent_settled" && !waiting?.command) waiting?.resolve();
      if (row.type === "response" && row.command === "prompt" && waiting?.id === row.id) {
        if (!row.success) waiting.reject(new Error(row.error));
        else if (waiting.command && row.data?.disposition === "handled") waiting.resolve();
      }
    } catch (error) { failure = error; waiting?.reject(error); }
  });
  void closed.then(() => waiting?.reject(new Error(`Pi exited: ${stderr}`)));
  async function prompt(message, command = false) {
    const offset = requests.length;
    const rowOffset = transcript.length;
    const current = { ...Promise.withResolvers(), command, id: `prompt_${++sequence}` };
    waiting = current;
    const expiry = setTimeout(() => current.reject(new Error(`Pi did not finish ${message}. stderr: ${stderr}\n${JSON.stringify(transcript.slice(rowOffset).slice(-8))}`)), 20_000);
    try {
      send({ type: "prompt", id: current.id, message });
      await current.promise;
      if (failure) throw failure;
      if (command) assert.deepEqual(transcript.slice(rowOffset).filter(({ type }) => type === "extension_error"), []);
      return requests.slice(offset).filter(({ role }) => role === "tool");
    } finally { clearTimeout(expiry); waiting = undefined; }
  }
  async function waitForRow(match, timeoutMs = 8000) {
    const signal = AbortSignal.timeout(timeoutMs);
    let row;
    while (!(row = transcript.find(match))) await once(events, "row", { signal });
    return row;
  }
  const review = async () => (await readFile(join(config, "extensions", "pi-factorio-permissions", "logs", "pi-factorio-permissions-permission-review.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  return { cwd, inner, prompts, transcript, requests, settingsPath, prompt, review, send, waitForRow, reload: () => prompt("/fixture-reload", true) };
}

test("UltraCode preserves native approvals and trusted Project permission precedence", { timeout: 30_000 }, async (t) => {
  const pi = await start(t, { replies: [false, true] });
  await pi.prompt("/factorio-mode ultracode", true);
  const denied = await pi.prompt("ROOT WRITE");
  assert.equal(pi.requests[0]?.ultraCode, true);
  assert.match(denied[0].result, /denied/i);
  await assert.rejects(readFile(join(pi.cwd, target)), { code: "ENOENT" });
  const allowedTurn = await pi.prompt("ROOT WRITE");
  assert.match(allowedTurn[0].result, /successfully wrote/i);
  assert.equal(await readFile(join(pi.cwd, target), "utf8"), allowed);
  const refused = await pi.prompt("ROOT DENY");
  assert.match(refused[0].result, /denied/i);
  await assert.rejects(readFile(join(pi.cwd, "never.txt")), { code: "ENOENT" });
  assert.deepEqual(pi.prompts.map(({ method, title }) => [method, title]), Array(2).fill(["confirm", "Permission Required: write"]));
  assert.ok(pi.prompts.every(({ title, message }) => !title.includes(target) && message.includes(target)));
});

test("untrusted Project policy cannot change User policy", { timeout: 30_000 }, async (t) => {
  const untrusted = await start(t, { trusted: false });
  const [denied] = await untrusted.prompt("ROOT WRITE");
  assert.match(denied.result, /denied/i);
  assert.deepEqual(untrusted.prompts, []);
  await assert.rejects(readFile(join(untrusted.cwd, target)), { code: "ENOENT" });
});

test("permission files and the auto-approve flag do not enable enforcement by default", { timeout: 30_000 }, async (t) => {
  const pi = await start(t, { settings: null, autoApprove: true });
  assert.match((await pi.prompt("ROOT DENY"))[0].result, /successfully wrote/i);
  assert.equal(await readFile(join(pi.cwd, "never.txt"), "utf8"), "MUST NOT WRITE");
  const [child] = await pi.prompt("DO CHILD");
  assert.equal(child.child, true);
  assert.match(child.result, /successfully wrote/i);
  assert.equal(await readFile(join(pi.inner, target), "utf8"), allowed);
  assert.deepEqual(pi.prompts, []);
});

test("an enabled profile applies the default Ask without a policy file", { timeout: 25_000 }, async (t) => {
  const pi = await start(t, { user: null, project: null, replies: [false] });
  assert.match((await pi.prompt("ROOT WRITE"))[0].result, /denied/i);
  assert.deepEqual(pi.prompts.map(({ title }) => title), ["Permission Required: write"]);
  await assert.rejects(readFile(join(pi.cwd, target)), { code: "ENOENT" });
});

test("reload applies the saved switch and restores a tool hidden by policy when turned off", { timeout: 35_000 }, async (t) => {
  const pi = await start(t, { user: rules({ "*": "allow", write: "deny" }), project: null, settings: {}, reloadable: true });
  const tools = async () => { await pi.prompt("CHECK LOADOUT"); return pi.requests.at(-1).names; };
  assert.ok((await tools()).includes("write"));
  await writeFile(pi.settingsPath, '{"permissionsEnabled":true}');
  assert.ok((await tools()).includes("write"), "changes are not applied during a running session");
  await pi.reload();
  assert.ok(!(await tools()).includes("write"), "a tool-wide denial hides write");
  await writeFile(pi.settingsPath, '{"permissionsEnabled":false}');
  assert.ok(!(await tools()).includes("write"), "the gate remains active until reload");
  await pi.reload();
  assert.match((await pi.prompt("ROOT WRITE"))[0].result, /successfully wrote/i);
  assert.equal(await readFile(join(pi.cwd, target), "utf8"), allowed);
});

test("a malformed permissions switch reports an error without silently allowing tools", { timeout: 25_000 }, async (t) => {
  const pi = await start(t, { settings: { permissionsEnabled: "true" } });
  assert.match((await pi.prompt("ROOT WRITE"))[0].result, /Factorio permissions did not start/);
  assert.ok(pi.transcript.some(({ type, event, error }) => type === "extension_error" && event === "session_start" && error.includes("Expected permissionsEnabled to be a boolean.")));
  await assert.rejects(readFile(join(pi.cwd, target)), { code: "ENOENT" });
});

test("enabled standalone local policies are loaded and only trusted Project overrides win", { timeout: 35_000 }, async (t) => {
  // Named rules exercise dispatch; a tool-wide deny can hide the tool before dispatch.
  const denyTarget = rules({ write: { "*": "allow", [target]: "deny" } });
  const allowTarget = rules({ write: { [target]: "allow" } });
  const localOnly = { user: null, project: null, userLocal: denyTarget, projectLocal: allowTarget };
  const untrusted = await start(t, { ...localOnly, trusted: false });
  assert.match((await untrusted.prompt("ROOT WRITE"))[0].result, /denied/i);
  await assert.rejects(readFile(join(untrusted.cwd, target)), { code: "ENOENT" });

  const trusted = await start(t, localOnly);
  assert.match((await trusted.prompt("ROOT WRITE"))[0].result, /successfully wrote/i);
  assert.equal(await readFile(join(trusted.cwd, target), "utf8"), allowed);

  const projectOnly = await start(t, { user: null, project: null, projectLocal: denyTarget });
  assert.match((await projectOnly.prompt("ROOT WRITE"))[0].result, /denied/i);
  await assert.rejects(readFile(join(projectOnly.cwd, target)), { code: "ENOENT" });
  assert.deepEqual([...untrusted.prompts, ...trusted.prompts, ...projectOnly.prompts], []);
});

test("real child and workflow approvals use root Project rules and child cwd in UltraCode", { timeout: 45_000 }, async (t) => {
  const pi = await start(t, { replies: [false, true], settings: { permissionsEnabled: true, guidanceMode: "ultracode" } });
  const [child, root] = await pi.prompt("DO CHILD");
  assert.equal(child.child, true);
  assert.match(child.result, /denied/i);
  assert.match(root.result, /CHILD RESULT:.*denied/is);
  await assert.rejects(readFile(join(pi.inner, target)), { code: "ENOENT" });
  const [leaf, summary] = await pi.prompt("WORKFLOW");
  assert.equal(leaf.child, true);
  assert.ok(pi.requests.filter(({ child }) => !child).every(({ ultraCode }) => ultraCode));
  assert.match(leaf.result, /successfully wrote/i);
  assert.match(summary.result, /WORKFLOW READ OK/);
  assert.match(summary.result, /denied/i);
  assert.doesNotMatch(summary.result, /BLOCKED FILE CONTENT/);
  assert.match(summary.result, /CHILD RESULT:.*successfully wrote/is);
  assert.equal(await readFile(join(pi.inner, target), "utf8"), allowed);
  await assert.rejects(readFile(join(pi.cwd, target)), { code: "ENOENT" });
  assert.deepEqual(pi.prompts.filter(({ method }) => method === "confirm").map(({ title }) => title), Array(2).fill("Permission Required (Subagent): write"));
});

async function staleReply(pi, id, reason) {
  pi.send({ type: "extension_ui_response", id, confirmed: true });
  pi.send({ type: "get_state", id: "processed-late-answer" });
  await pi.waitForRow(({ id, type }) => id === "processed-late-answer" && type === "response");
  const logs = await pi.review();
  assert.ok(logs.some(({ event, reason: detail }) => event === "forwarded_permission.abandoned" && reason.test(detail)), JSON.stringify(logs));
  assert.ok(!logs.some(({ event }) => ["permission_request.approved", "forwarded_permission.approved", "forwarded_permission.session_recorded"].includes(event)), JSON.stringify(logs));
  await assert.rejects(readFile(join(pi.inner, target)), { code: "ENOENT" });
}

test("a workflow approval expires at the child deadline and clears the caller's native prompt", { timeout: 30_000 }, async (t) => {
  const pi = await start(t, { replies: [undefined, true], project: rules(projectPermission, {
    permissionReviewLog: true, forwardingTimeoutMs: 3000,
  }) });
  const turn = pi.prompt("WORKFLOW");
  const confirmation = await pi.waitForRow(({ method, title }) => method === "confirm" && title === forwardedTitle);
  await pi.waitForRow(({ method, message }) => method === "notify" && message === closedNotice);
  const [child, root] = await turn;
  assert.equal(child.child, true);
  assert.match(child.result, /did not answer within 3s/);
  assert.match(root.result, /did not answer within 3s/);
  await staleReply(pi, confirmation.id, /expired|stopped waiting/);
  // The same UI and inbox can still serve a new, unrelated request.
  assert.match((await pi.prompt("DO CHILD"))[0].result, /successfully wrote/i);
  assert.equal(await readFile(join(pi.inner, target), "utf8"), allowed);
});

test("cancelling a subagent clears its open confirmation without waiting for the deadline", { timeout: 30_000 }, async (t) => {
  const pi = await start(t, { replies: [undefined], project: rules(projectPermission, {
    permissionReviewLog: true, forwardingTimeoutMs: 600_000,
  }) });
  const turn = pi.prompt("DO CHILD");
  const confirmation = await pi.waitForRow(({ method, title }) => method === "confirm" && title === forwardedTitle);
  pi.send({ type: "abort", id: "cancel-active-child" });
  await pi.waitForRow(({ method, message }) => method === "notify" && message === closedNotice, 5000);
  const abortResult = await pi.waitForRow(({ id, type }) => id === "cancel-active-child" && type === "response");
  assert.equal(abortResult.success, true);
  assert.deepEqual(await turn, [], "neither Pi resumes a provider turn after cancellation");
  await staleReply(pi, confirmation.id, /stopped waiting/);
});

test("an unanswered native confirmation never applies the change", { timeout: 20_000 }, async (t) => {
  const pi = await start(t, { replies: [undefined], project: rules({ write: "ask" }, { promptTimeoutMs: 250 }) });
  const [result] = await pi.prompt("ROOT WRITE");
  assert.match(result.result, /permission|denied|timed out/i);
  await assert.rejects(readFile(join(pi.cwd, target)), { code: "ENOENT" });
  assert.equal(pi.prompts.length, 1);
});
