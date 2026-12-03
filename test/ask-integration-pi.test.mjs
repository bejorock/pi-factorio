import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const prefix = "factorio:ask:adapter:fixture:";
function handle(data, res) {
  const messages = data.messages ?? [];
  const afterAsk = messages.at(-1)?.role === "tool";
  if (afterAsk) assert.match(JSON.stringify(messages.at(-1)), /Color: Blue/);
  assert.deepEqual(data.tools.map(({ function: { name } }) => name), ["questionnaire"]);
  const input = { questions: [{ id: "color", label: "Color", prompt: "Choose one color", options: [{ label: "Red" }, { label: "Blue" }] }] };
  const frames = afterAsk
    ? [[{ role: "assistant", content: "AGENT CONTINUED WITH BLUE" }, "stop"]]
    : [[{ role: "assistant", tool_calls: [{ index: 0, id: "ask-fixture", type: "function", function: { name: "questionnaire", arguments: JSON.stringify(input) } }] }, null], [{}, "tool_calls"]];
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const [delta, finish_reason] of frames) res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  res.end("data: [DONE]\n\n");
}

test("real Pi RPC closes the correlated picker, ignores a late native reply, and recovers the lost completion after reopen", { timeout: 16000, skip: process.platform === "win32" }, async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "factorio-ask-rpc-integration-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const config = join(tmp, "config");
  await mkdir(config);
  await writeFile(join(config, "factorio-settings.json"), '{"askAdapters":[{"id":"fixture","label":"Fixture Answers"}]}');
  let fixtureError;
  let requests = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests++;
      handle(JSON.parse(body), res);
    } catch (error) { fixtureError = error; res.writeHead(500).end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await writeFile(join(config, "models.json"), JSON.stringify({ providers: { adapterfixture: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "fixture", models: [{ id: "fixture" }],
  } } }));
  const adapter = join(tmp, "adapter.mjs");
  const submissionId = randomUUID();
  await writeFile(adapter, `
    export default function(pi) {
      pi.events.on('factorio:ask:adapters:discover', ({ version, reply }) => {
        if (version === 1) reply({ id: 'fixture', label: 'Fixture Answers' });
      });
      pi.registerCommand('fixture-submit', { description: 'Simulate a confirmed adapter reply', handler: async (requestId, ctx) => {
        pi.events.emit('${prefix}request', { action: 'submitAnswer', requestId, submissionId: '${submissionId}', choices: ['Blue'],
          reply: (result) => ctx.ui.setStatus('fixture:receipt', JSON.stringify(result)) });
      } });
    }
  `);
  const sessionFile = join(tmp, "saved.jsonl");
  function launch() {
    const child = spawn(process.execPath, [repo("node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
      "--mode", "rpc", "--session", sessionFile, "--offline", "--no-approve", "--no-extensions", "--no-mcp", "--no-context-files",
      "--no-skills", "--no-prompt-templates", "--no-themes", "--no-tools", "--tools", "questionnaire", "--model", "adapterfixture/fixture",
      "-e", repo("src/index.ts"), "-e", adapter], {
      cwd: tmp, env: { ...process.env, PI_CODING_AGENT_DIR: config, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    t.after(() => child.kill("SIGKILL"));
    let stderr = "";
    const records = [], subscribers = new Set();
    const exited = once(child, "close");
    child.stderr.on("data", (data) => { stderr += data; });
    createInterface({ input: child.stdout }).on("line", (line) => {
      const frame = JSON.parse(line);
      records.push(frame);
      for (const fn of subscribers) fn(frame);
    });
    return {
      records,
      send: (data) => child.stdin.write(`${JSON.stringify(data)}\n`),
      wait(predicate) {
        const seen = records.find(predicate);
        if (seen) return Promise.resolve(seen);
        return new Promise((resolve, reject) => {
          const inspect = (value) => { if (predicate(value)) { subscribers.delete(inspect); resolve(value); } };
          subscribers.add(inspect);
          void exited.then(([code]) => { subscribers.delete(inspect); reject(new Error(`Pi exited ${code}: ${stderr}`)); }, reject);
        });
      },
      async stop() { child.stdin.end(); assert.deepEqual(await exited, [0, null], stderr); },
    };
  }
  const status = (key) => (r) => r.type === "extension_ui_request" && r.method === "setStatus" && r.statusKey === key;
  const select = (r) => r.type === "extension_ui_request" && r.method === "select";
  const first = launch();
  first.send({ type: "prompt", id: "start", message: "Start the local Ask fixture" });
  const picker = await first.wait(select);
  const binding = await first.wait(status("factorio:ask:v1:picker"));
  const { requestId, questionIndex } = JSON.parse(binding.statusText);
  assert.equal(questionIndex, 0);
  assert.equal(first.records.indexOf(binding), first.records.indexOf(picker) + 1);
  first.send({ type: "prompt", id: "submit", message: `/fixture-submit ${requestId}` });
  const completion = await first.wait(status("factorio:ask:v1"));
  assert.deepEqual(JSON.parse(completion.statusText), { version: 1, requestId, state: "accepted" });
  first.send({ type: "extension_ui_response", id: picker.id, value: "Red" });
  const settled = await first.wait((r) => r.type === "agent_settled");
  assert.equal(settled.aborted, false);
  if (fixtureError) throw fixtureError;
  assert.equal(requests, 2);
  assert.match(JSON.stringify(first.records), /AGENT CONTINUED WITH BLUE/);
  const accepted = { status: "accepted", receipt: { version: 1, requestId, submissionId } };
  assert.deepEqual(JSON.parse((await first.wait(status("fixture:receipt"))).statusText), accepted);
  await first.stop();

  const reopened = launch();
  reopened.send({ type: "prompt", id: "query", message: `/factorio-ask-status ${requestId}` });
  assert.deepEqual(JSON.parse((await reopened.wait(status("factorio:ask:v1:status"))).statusText), { version: 1, requestId, state: "accepted", receipt: accepted.receipt });
  reopened.send({ type: "prompt", id: "retry", message: `/fixture-submit ${requestId}` });
  assert.deepEqual(JSON.parse((await reopened.wait(status("fixture:receipt"))).statusText), accepted);
  assert.equal(reopened.records.some(select), false);
  assert.equal(requests, 2, "status and retry must not restart the model");
  await reopened.stop();
});
