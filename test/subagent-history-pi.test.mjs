import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

function response(res, delta, reason) {
  res.end(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\ndata: [DONE]\n\n`);
}
function call(res, name, args) {
  response(res, { role: "assistant", tool_calls: [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
}
function text(message) {
  return typeof message.content === "string" ? message.content : message.content.map(({ text }) => text).join("\n");
}

test("real Pi reopens standalone transcripts, blocks interrupted tool work, and continues with a new prompt", { timeout: 60_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-history-pi-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const config = join(cwd, "config");
  await mkdir(config, { recursive: true });
  const profiles = join(cwd, ".pi", "extensions", "pi-factorio", "agents");
  await mkdir(profiles, { recursive: true });
  for (const [name, tools] of [["pure", "[]"], ["effect", "[bash]"]]) {
    await writeFile(join(profiles, `${name}.md`), `---\nname: ${name}\ndescription: History fixture\ntools: ${tools}\nextensions: []\ndefaultContext: fresh\n---\nHISTORY_CHILD\n`);
  }
  const interrupted = Promise.withResolvers();
  const pureInterrupted = Promise.withResolvers();
  const requests = [];
  let resume;
  let unsafe;
  let pureInterruptionId;
  let failure;
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
      let payload = "";
      for await (const data of req) payload += data;
      const { messages } = JSON.parse(payload);
      const last = messages.at(-1);
      const child = text(messages[0]).includes("HISTORY_CHILD");
      res.setHeader("Content-Type", "text/event-stream");
      if (child) {
        requests.push(text(last));
        if (last.role === "tool") {
          assert.match(text(last), /TOOL WAS HERE/);
          res.flushHeaders();
          interrupted.resolve();
        } else if (text(last) === "EFFECTFUL WORK") call(res, "bash", { command: "printf 'TOOL WAS HERE'" });
        else if (text(last) === "PURE INTERRUPTED TASK") {
          res.flushHeaders();
          pureInterrupted.resolve();
        } else if (text(last) === "NEW TASK AFTER INTERRUPTION") {
          assert.ok(messages.some((message) => text(message) === "PURE INTERRUPTED TASK"));
          response(res, { role: "assistant", content: "CONTINUED INTERRUPTED TASK" }, "stop");
        } else if (text(last) === "NEW TASK") {
          assert.ok(messages.some((message) => text(message) === "ORIGINAL TASK"));
          assert.ok(messages.some((message) => text(message) === "ORIGINAL RESULT"));
          response(res, { role: "assistant", content: "CONTINUED RESULT" }, "stop");
        } else {
          assert.equal(text(last), "ORIGINAL TASK");
          response(res, { role: "assistant", content: "ORIGINAL RESULT" }, "stop");
        }
        return;
      }
      if (last.role === "tool") response(res, { role: "assistant", content: "PARENT DONE" }, "stop");
      else if (text(last) === "Record") call(res, "subagent", { tasks: [{ agent: "pure", task: "ORIGINAL TASK" }] });
      else if (text(last) === "Interrupt") call(res, "subagent", { tasks: [{ agent: "effect", task: "EFFECTFUL WORK" }] });
      else if (text(last) === "Interrupt Pure") call(res, "subagent", { tasks: [{ agent: "pure", task: "PURE INTERRUPTED TASK" }] });
      else if (text(last) === "Continue Pure") call(res, "subagent", { tasks: [{ agent: "pure", task: "NEW TASK AFTER INTERRUPTION" }], continueFrom: pureInterruptionId });
      else if (text(last) === "History") call(res, "subagent_history", {});
      else if (text(last) === "Unsafe") call(res, "subagent", { tasks: [{ agent: "effect", task: "DO NOT RUN" }], continueFrom: unsafe });
      else {
        assert.equal(text(last), "Continue");
        call(res, "subagent", { tasks: [{ agent: "pure", task: "NEW TASK" }], continueFrom: resume });
      }
    } catch (error) { failure = error; res.end(); interrupted.resolve(); pureInterrupted.resolve(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await writeFile(join(config, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "fixture", api: "openai-completions", models: [{ id: "fixture", name: "Fixture" }],
  } } }));
  const file = join(cwd, "parent.jsonl");
  const parents = [];
  t.after(() => { for (const parent of parents) parent.kill("SIGKILL"); });
  function launch() {
    const parent = spawn(process.execPath, [resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js"), "--mode", "rpc", "--offline", "--approve",
      "--no-tools", "--tools", "subagent,subagent_history", "--no-extensions", "--no-mcp", "--no-skills", "--no-themes", "--no-context-files",
      "--session", file, "--model", "fixture/fixture", "-e", resolve("src/index.ts")], {
      cwd, env: { ...process.env, PI_CODING_AGENT_DIR: config, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
    });
    parents.push(parent);
    let next;
    let output;
    let exited = false;
    let stderr = "";
    let partial = "";
    parent.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
    parent.stdout.setEncoding("utf8").on("data", (data) => {
      const lines = (partial + data).split("\n");
      partial = lines.pop();
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.type === "tool_execution_end") output = event;
        if (event.type === "agent_settled") next?.resolve(output);
        if (event.type === "response" && event.command === "prompt" && !event.success) next?.reject(new Error(event.error));
      }
    });
    parent.on("close", (code, signal) => {
      exited = true;
      next?.reject(new Error(`Pi exited ${code ?? signal}: ${stderr}`));
    });
    return { parent, prompt(message) {
      if (exited) throw new Error(`Pi already exited: ${stderr}`);
      output = undefined;
      next = Promise.withResolvers();
      parent.stdin.write(`${JSON.stringify({ type: "prompt", message })}\n`);
      return next.promise;
    } };
  }
  const first = launch();
  const recorded = await first.prompt("Record");
  assert.equal(recorded.result.content[0].text, "ORIGINAL RESULT");
  resume = recorded.result.details.historyId;
  assert.match(resume, /^[0-9a-f-]{36}$/);
  const pending = first.prompt("Interrupt").catch(() => {});
  await interrupted.promise;
  assert.equal(first.parent.kill("SIGKILL"), true);
  await pending;
  if (failure) throw failure;
  const second = launch();
  const history = (await second.prompt("History")).result.details.runs;
  assert.deepEqual(history.map(({ status }) => status), ["unsettled", "completed"]);
  unsafe = history[0].id;
  const refused = await second.prompt("Unsafe");
  assert.match(refused.result.content[0].text, /Check its tool effects/);
  const result = (await second.prompt("Continue")).result;
  if (failure) throw failure;
  assert.equal(result.content[0].text, "CONTINUED RESULT");
  assert.notEqual(result.details.historyId, resume);
  assert.deepEqual(requests, ["ORIGINAL TASK", "EFFECTFUL WORK", "TOOL WAS HERE", "NEW TASK"]);
  const secondHistory = (await second.prompt("History")).result.details.runs;
  assert.equal(secondHistory[0].continuationOf, resume);

  const pendingPure = second.prompt("Interrupt Pure").catch(() => {});
  await pureInterrupted.promise;
  assert.equal(second.parent.kill("SIGKILL"), true);
  await pendingPure;
  if (failure) throw failure;
  const third = launch();
  const thirdHistory = (await third.prompt("History")).result.details.runs;
  assert.equal(thirdHistory[0].status, "unsettled");
  pureInterruptionId = thirdHistory[0].id;
  const pureResult = (await third.prompt("Continue Pure")).result;
  if (failure) throw failure;
  assert.equal(pureResult.content[0].text, "CONTINUED INTERRUPTED TASK");
  assert.notEqual(pureResult.details.historyId, pureInterruptionId);
  assert.deepEqual(requests.slice(-2), ["PURE INTERRUPTED TASK", "NEW TASK AFTER INTERRUPTION"]);
});
