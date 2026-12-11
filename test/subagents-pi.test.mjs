import assert from "node:assert/strict";

function stripHistory({ historyId, model, ...result }) {
  assert.match(historyId, /^[a-f0-9-]{36}$/);
  return result;
}
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

function chunk(res, delta, stop = null) {
  res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason: stop }] })}\n\n`);
}
function textOf(message) {
  return typeof message.content === "string" ? message.content : message.content.map(({ text }) => text).join("\n");
}
function answer(res, text) {
  chunk(res, { role: "assistant", content: text }, "stop");
}
function toolDelta(name, args, id = `call_${name}`) {
  return { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
}
function call(res, name, args, id) {
  if (name === "subagent" && !args.tasks) {
    const { timeoutMs, ...task } = args;
    args = { ...(timeoutMs !== undefined && { timeoutMs }), tasks: [task] };
  }
  chunk(res, toolDelta(name, args, id));
  chunk(res, {}, "tool_calls");
}

const scenarios = [
  { name: "real Pi declares only the task-array subagent tool and runs a locked profile", basic: true },
  { name: "real parent and child Pi: native read and caller questionnaire", checkProgress: true },
  { name: "real parallel Pi children queue Ask and get only their own reply in input order", parallel: true },
  { name: "real Pi exposes ask_supervisor only to the granted child and resumes it under wait", supervised: true },
  { name: "real parallel Pi children receive supervisor replies in reverse order without crossing answers", supervised: true, parallel: true },
  { name: "real Pi cancels four parked children and skips two queued tasks", supervised: true, parallel: true, cancel: true },
  { name: "real Pi completes eight tasks, sharing one summary only with opted-in children", forkCwd: true },
  { name: "real Pi starts fresh when a fork summary fails", forkCwd: true, forkFailure: true },
  { name: "real Pi detaches without cancelling the child and rejoins its queued tool", timedWait: true },
  { name: "real Pi treats a truncated child response as a failure without retrying it", truncated: true },
  { name: "real Pi denies locked overrides and uses per-call model, instructions, tools, and budget", callOverrides: true },
  { name: "real Pi routes model categories ahead of explicit models and uses Pi defaults otherwise", modelCategory: true },
  { name: "real Pi uses the next configured model when the primary is unavailable", fallbackModel: true },
  { name: "real Pi does not try a fallback model after a child tool ran", fallbackModel: true, afterTool: true },
  { name: "real nested Pi routes supervisor to its immediate caller and Ask to the root", nesting: true },
  { name: "real Pi connects only selected child MCP servers and calls their granted tools", childMcp: true },
  { name: "real Pi waits for a late personal tool and suppresses discovery for an empty extension list", ambientExtensions: true },
  { name: "real Pi loads explicit extensions only in the child and rejects missing custom tools", childExtensions: true },
  { name: "real Pi distinguishes omitted, empty, null and explicit child tools", toolDefaults: true },
  { name: "real Pi enforces child tool and turn budgets", budgets: true },
  { name: "real Pi replaces the system prompt and cleans up a child whose profile deadline expires", deadlineMs: 4_000 },
  { name: "real Pi generation watchdog replaces a stalled tool-free child once", watchdog: "retry" },
  { name: "real Pi accepts slow generations that keep streaming", watchdog: "stream" },
  { name: "real Pi still bounds a continuously streaming generation", watchdog: "hard" },
  { name: "real Pi generation watchdog does not repeat a child after Bash ran", watchdog: "after-shell" },
  { name: "real Pi cancellation returns unknown when a caller tool ignores abort", watchdog: "uncooperative" },
  { name: "real Pi applies a default native Bash timeout as a normal tool error", watchdog: "shell" },
];

for (const scenario of scenarios) test(scenario.name, { timeout: 25_000 }, async (t) => {
  const { parallel, supervised, cancel, forkCwd, forkFailure, timedWait, truncated, toolDefaults, deadlineMs, childExtensions, ambientExtensions, nesting, childMcp, fallbackModel, afterTool, budgets, watchdog, callOverrides, modelCategory, basic } = scenario;
  const closedDeadlineRequest = Promise.withResolvers();
  const toolCases = { fixture: ["grep", "ls"], empty: [], bare: [], listed: ["read"] };
  const releaseChild = Promise.withResolvers();
  // The card snapshots the latest state, so adjacent child RPC events may
  // appear as one update. Hold each short stage until the parent shows it.
  const progressGates = scenario.checkProgress ? new Map([
    ["Waiting for provider", Promise.withResolvers()],
    ["Generating response", Promise.withResolvers()],
    ["Running tool: read", Promise.withResolvers()],
  ]) : undefined;
  let readProgressRequests = 0;
  let statusChecks = 0;
  const supervisedBatch = supervised && parallel;
  let nestedIds;
  let supervisorRunId;
  let supervisorQuestionId;
  const questionIds = [];
  const resumed = [];
  const firstTask = "CHILD PRIVATE TASK";
  const secondTask = "SECOND CHILD PRIVATE TASK";
  const thirdTask = "FRESH CHILD TASK";
  const forkTasks = [
    { task: firstTask, cwd: "packages/example" },
    { task: secondTask, context: "fork" },
    { task: thirdTask, context: "fresh" },
    ...Array.from({ length: 5 }, (_, i) => ({ task: `ADDITIONAL TASK ${i + 1}`, context: i % 2 ? "fresh" : "fork" })),
  ].map((task) => ({ agent: "fixture", ...task }));
  const parallelTasks = (cancel ? [firstTask, secondTask, ...Array.from({ length: 4 }, (_, i) => `SUPERVISED TASK ${i + 3}`)] : [firstTask, secondTask]);
  const forkSummary = "GOAL: Review the fixture. DECISION: Keep the existing API.";
  let summaries = 0;
  const asks = {
    [firstTask]: { id: "first", label: "First", prompt: "First parallel question?", options: [{ label: "First-only" }] },
    [secondTask]: { id: "second", label: "Second", prompt: "Second parallel question?", options: [{ label: "Second-only" }] },
  };
  const fixture = await mkdtemp(join(tmpdir(), "factorio-subagents-pi-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const agentDir = childExtensions ? await mkdtemp(join(tmpdir(), "factorio-child-config-")) : join(fixture, "config");
  if (childExtensions) t.after(() => rm(agentDir, { recursive: true, force: true }));
  const childCwd = join(fixture, "packages", "example");
  if (forkCwd) {
    await mkdir(childCwd, { recursive: true });
    await writeFile(join(childCwd, "fixture.txt"), "CHILD DIRECTORY");
    await writeFile(join(childCwd, "AGENTS.md"), "CHILD PROJECT CONTEXT MARKER");
    await writeFile(join(childCwd, "MEMORY.md"), "CHILD PROFILE MEMORY MARKER");
    await writeFile(join(fixture, "MEMORY.md"), "ROOT PROFILE MEMORY MARKER");
    await mkdir(join(agentDir, "skills", "profile-fixture"), { recursive: true });
    await writeFile(join(agentDir, "skills", "profile-fixture", "SKILL.md"), "---\nname: profile-fixture\ndescription: PROFILE SKILL MARKER\n---\nSkill contents.\n");
  }
  await writeFile(join(fixture, "fixture.txt"), "ROOT DIRECTORY");
  await mkdir(agentDir, { recursive: true });
  const profileRoot = join(fixture, ".pi", "extensions", "pi-factorio");
  await mkdir(join(profileRoot, "agents"), { recursive: true });
  const capture = [];
  const firstDialog = Promise.withResolvers();
  let scriptError;
  const server = createServer(async (req, res) => {
    if (progressGates && req.method === "GET" && req.url === "/fixture/read-progress") {
      readProgressRequests++;
      await progressGates.get("Running tool: read").promise;
      if (!res.destroyed) res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    try {
      let input = "";
      for await (const chunk of req) input += chunk;
      const { messages, tools, model } = JSON.parse(input);
      const names = (tools ?? []).map(({ function: { name } }) => name).sort();
      assert.ok(!names.includes("ask"), "Factorio must not expose a legacy Ask alias");
      const last = messages.at(-1);
      const system = textOf(messages[0]);
      const child = system.includes("FACTORIO_CHILD_INSTRUCTIONS");
      const summarizing = system.includes("You are a context summarization assistant");
      capture.push({ child, names, last });
      if (callOverrides && child && model === "missing") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
        return;
      }
      if (fallbackModel && child && model === "primary" && (!afterTool || last.role === "tool")) {
        if (afterTool) assert.match(textOf(last), /ROOT DIRECTORY/);
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (basic) {
        if (!child) {
          const launcher = tools.find(({ function: { name } }) => name === "subagent").function.parameters;
          assert.deepEqual(Object.keys(launcher.properties), ["timeoutMs", "continueFrom", "attachedOnly", "tasks"]);
          assert.deepEqual(launcher.required, ["tasks"]);
          assert.equal(launcher.additionalProperties, false);
          assert.deepEqual(launcher.properties.tasks.items.required, ["agent", "task"]);
          if (last.role === "tool") {
            assert.equal(textOf(last), "READ FIXTURE");
            answer(res, "PARENT FINISHED");
          } else call(res, "subagent", { tasks: [{ agent: "fixture", task: firstTask }] });
        } else if (last.role !== "tool") {
          assert.deepEqual(names, ["read"]);
          assert.equal(textOf(last), firstTask);
          call(res, "read", { path: "fixture.txt" });
        } else {
          assert.match(textOf(last), /ROOT DIRECTORY/);
          answer(res, "READ FIXTURE");
        }
      } else if (nesting) {
        if (!child) {
          assert.ok(!names.includes("ask_supervisor"));
          if (last.role === "tool") {
            assert.match(textOf(last), /CALLER COMPLETED/);
            assert.doesNotMatch(textOf(last), /Choose a supervisor route/);
            answer(res, "PARENT FINISHED");
          } else call(res, "subagent", { agent: "fixture", task: firstTask });
        } else if (system.includes("GRANDCHILD")) {
          assert.deepEqual(names, ["ask_supervisor", "questionnaire", "read"]);
          if (last.role !== "tool") call(res, "ask_supervisor", { question: "Choose a supervisor route?" });
          else if (textOf(last) === "FROM IMMEDIATE CALLER") call(res, "questionnaire", { questions: [{ id: "nested", label: "Nested", prompt: "Ask the human?", options: [{ label: "FROM ROOT TUI" }] }] });
          else if (textOf(last).includes("FROM ROOT TUI")) call(res, "read", { path: "fixture.txt" });
          else {
            assert.match(textOf(last), /ROOT DIRECTORY/);
            answer(res, "GRANDCHILD COMPLETED");
          }
        } else {
          assert.deepEqual(names, ["subagent", "subagent_reply", "subagent_wait"]);
          if (last.role !== "tool") call(res, "subagent", { agent: "grandchild", task: "Grandchild task" }, "call_grandchild");
          else if (textOf(last).includes("Choose a supervisor route?")) {
            const [, runId, questionId] = textOf(last).match(/using runId ([\w-]+) and questionId ([\w-]+),/);
            nestedIds = { runId, questionId };
            call(res, "subagent_reply", { ...nestedIds, answer: "FROM IMMEDIATE CALLER" });
          } else if (textOf(last).startsWith("Reply recorded")) call(res, "subagent_wait", { runId: nestedIds.runId });
          else {
            assert.match(textOf(last), /GRANDCHILD COMPLETED/);
            answer(res, "CALLER COMPLETED");
          }
        }
      } else if (callOverrides) {
        if (child) {
          assert.equal(textOf(last), firstTask);
          assert.match(system, /## Turn budget/);
          if (model === "override") {
            assert.deepEqual(names, ["read"]);
            assert.match(system, /^FACTORIO_CHILD_INSTRUCTIONS REPLACEMENT\n\n## Turn budget/);
            assert.match(system, /Wrap up by 4 completed assistant turns/);
            answer(res, "OVERRIDDEN CHILD");
          } else {
            assert.equal(model, "fixture");
            assert.deepEqual(names, []);
            assert.match(system, /^FACTORIO_CHILD_INSTRUCTIONS ORIGINAL\n\n## Turn budget/);
            answer(res, "PROFILE CHILD");
          }
        } else if (last.role !== "tool") {
          call(res, "subagent", { agent: "locked", task: firstTask, overrides: null }, "invalid-override");
        } else if (textOf(last).includes("overrides must be an object")) {
          call(res, "subagent", { agent: "locked", task: firstTask, overrides: { instructions: "NO LAUNCH" } }, "locked-override");
        } else if (textOf(last).includes("allowOverride: false")) {
          assert.equal(capture.filter(({ child }) => child).length, 0);
          call(res, "subagent", { agent: "fixture", task: firstTask, overrides: { model: "factoriofixture/missing" } }, "missing-model");
        } else if (/rejected the subagent prompt|did not finish a model response/.test(textOf(last))) {
          assert.equal(capture.filter(({ child }) => child).length, 1);
          call(res, "subagent", { agent: "fixture", task: firstTask, overrides: { model: "factoriofixture/override", instructions: "FACTORIO_CHILD_INSTRUCTIONS REPLACEMENT", tools: ["read"], turnBudget: { maxTurns: 4, graceTurns: 0 } } }, "valid-override");
        } else if (textOf(last) === "OVERRIDDEN CHILD") {
          call(res, "subagent", { agent: "locked", task: firstTask }, "locked-default");
        } else {
          assert.equal(textOf(last), "PROFILE CHILD");
          answer(res, "PARENT FINISHED");
        }
      } else if (modelCategory) {
        if (child) {
          answer(res, `CHILD MODEL ${model}`);
        } else if (last.role !== "tool") {
          call(res, "subagent", { tasks: [
            { agent: "both", task: firstTask }, { agent: "defaulted", task: firstTask },
            { agent: "both", task: firstTask, overrides: { modelCategory: null } },
          ] });
        } else answer(res, "PARENT FINISHED");
      } else if (fallbackModel) {
        if (child && afterTool) {
          assert.equal(model, "primary");
          call(res, "read", { path: "fixture.txt" });
        } else if (child) answer(res, "FALLBACK CHILD COMPLETE");
        else if (last.role !== "tool") call(res, "subagent", { agent: "fixture", task: firstTask });
        else answer(res, "PARENT FINISHED");
      } else if (childMcp) {
        if (child) {
          assert.deepEqual(names, ["mcp__selected__fixture"]);
          if (last.role === "tool") {
            assert.match(textOf(last), /MCP CHILD RESULT/);
            answer(res, "MCP CHILD COMPLETE");
          } else call(res, "mcp__selected__fixture", {});
        } else if (last.role !== "tool") {
          assert.ok(!names.some((name) => name.startsWith("mcp__")));
          call(res, "subagent", { tasks: [
            { agent: "fixture", task: firstTask }, { agent: "missing", task: secondTask },
          ] });
        } else answer(res, "PARENT FINISHED");
      } else if (ambientExtensions) {
        if (child) {
          if (textOf(last) === secondTask) {
            assert.deepEqual(names, ["grep"]);
            answer(res, "NO AMBIENT CODE");
          } else if (last.role === "tool") {
            assert.equal(textOf(last), "AMBIENT CHILD RESULT");
            answer(res, "AMBIENT CHILD COMPLETE");
          } else {
            assert.deepEqual(names, ["grep", "local_fixture"]);
            call(res, "local_fixture", {});
          }
        } else if (last.role !== "tool") call(res, "subagent", { tasks: [
          { agent: "fixture", task: firstTask }, { agent: "empty", task: secondTask },
        ] });
        else answer(res, "PARENT FINISHED");
      } else if (childExtensions) {
        if (child) {
          assert.deepEqual(names, ["local_fixture"]);
          if (last.role === "tool") {
            assert.equal(textOf(last), "CHILD EXTENSION RESULT");
            answer(res, "CHILD EXTENSION COMPLETE");
          } else call(res, "local_fixture", {});
        } else {
          assert.ok(!names.includes("local_fixture"));
          if (last.role !== "tool") call(res, "subagent", { tasks: [
            { agent: "fixture", task: firstTask }, { agent: "missing", task: secondTask },
          ] });
          else answer(res, "PARENT FINISHED");
        }
      } else if (budgets) {
        if (!child && last.role !== "tool") call(res, "subagent", { tasks: [
          { agent: "fixture", task: firstTask }, { agent: "turns", task: secondTask },
        ] });
        else if (!child) answer(res, "PARENT FINISHED");
        else {
          assert.match(system, /Completion guard/);
          const user = textOf(messages.find((message) => message.role === "user"));
          const previous = messages.filter((message) => message.role === "tool");
          if (user === firstTask && previous.length === 2) {
            assert.match(textOf(previous[0]), /ROOT DIRECTORY/);
            assert.match(textOf(previous[1]), /Tool budget hard limit reached/);
            answer(res, "BUDGET WRAP-UP");
          } else {
            if (user === secondTask && previous.length === 1) assert.match(textOf(previous[0]), /ROOT DIRECTORY/);
            call(res, "read", { path: "fixture.txt" }, `read_${previous.length}`);
          }
        }
      } else if (watchdog) {
        if (!child) {
          if (last.role !== "tool") call(res, "subagent", { agent: "fixture", task: firstTask });
          else answer(res, "PARENT FINISHED");
        } else if (watchdog === "retry" && capture.filter((request) => request.child).length === 2) {
          answer(res, "AFTER STALL");
        } else if (watchdog === "stream" || watchdog === "hard") {
          for (let i = 0; i < 7 && !res.destroyed; i++) {
            chunk(res, { role: "assistant", content: "PROGRESS " });
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          if (!res.destroyed) answer(res, "STREAM FINISHED");
        } else if (watchdog === "uncooperative") {
          call(res, "questionnaire", { questions: [{ id: "hold", label: "Hold", prompt: "Hold caller?", options: [{ label: "Yes" }] }] });
        } else if (watchdog !== "retry" && last.role !== "tool") {
          call(res, "bash", { command: watchdog === "shell" ? "sleep 10" : "printf 'SHELL EXECUTED'" });
        } else if (watchdog === "shell") {
          assert.match(textOf(last), /Command timed out after 1 seconds/);
          answer(res, "AFTER SHELL TIMEOUT");
        } else {
          if (watchdog === "after-shell") assert.match(textOf(last), /SHELL EXECUTED/);
          res.on("close", closedDeadlineRequest.resolve);
          res.flushHeaders();
          return;
        }
      } else if (deadlineMs) {
        if (child) {
          assert.match(system, /^FACTORIO_CHILD_INSTRUCTIONS\n\n## Turn budget/);
          assert.deepEqual(names, []);
          res.on("close", closedDeadlineRequest.resolve);
          res.flushHeaders();
          return;
        }
        if (last.role !== "tool") call(res, "subagent", { agent: "fixture", task: firstTask });
        else answer(res, "PARENT FINISHED");
      } else if (toolDefaults) {
        if (child) {
          const agent = textOf(last);
          assert.ok(Object.hasOwn(toolCases, agent));
          assert.deepEqual(names, toolCases[agent]);
          answer(res, `COMPLETE ${agent}`);
        } else if (last.role !== "tool") {
          call(res, "subagent", { tasks: Object.keys(toolCases).map((agent) => ({ agent, task: agent })) });
        } else answer(res, "PARENT FINISHED");
      } else if (truncated) {
        if (child) chunk(res, { role: "assistant", content: "PARTIAL ONLY" }, "length");
        else if (last.role !== "tool") call(res, "subagent", { agent: "fixture", task: firstTask });
        else answer(res, "PARENT FINISHED");
      } else if (timedWait) {
        if (child) {
          assert.deepEqual(names, ["questionnaire"]);
          if (last.role !== "tool") {
            assert.equal(textOf(last), firstTask);
            await releaseChild.promise;
            if (res.destroyed) return;
            call(res, "questionnaire", { questions: [{ id: "wait", label: "Wait", prompt: "Rejoined?", options: [{ label: "after detached wait" }] }] });
          } else {
            assert.equal(textOf(last), "Questions answered successfully:\n- Wait: after detached wait");
            answer(res, "SAME CHILD COMPLETE");
          }
        } else if (last.role !== "tool") {
          call(res, "subagent", { agent: "fixture", task: firstTask, timeoutMs: 10 });
        } else if (last.tool_call_id === "call_subagent") {
          [, supervisorRunId] = textOf(last).match(/Wait limit reached; subagent run ([\w-]+) was not cancelled/);
          call(res, "subagent_wait", { runId: supervisorRunId, timeoutMs: 10 }, "wait_short");
        } else if (last.tool_call_id === "wait_short") {
          assert.match(textOf(last), new RegExp(`Wait limit reached; subagent run ${supervisorRunId} was not cancelled`));
          releaseChild.resolve();
          call(res, "subagent_wait", { status: true }, `status_${++statusChecks}`);
        } else if (last.tool_call_id.startsWith("status_")) {
          assert.ok(textOf(last).includes(`${supervisorRunId} (detached)`));
          if (textOf(last).includes("waiting_for_parent_tool")) call(res, "subagent_wait", { runId: supervisorRunId }, "rejoin");
          else {
            assert.match(textOf(last), /fixture: running/);
            assert.ok(statusChecks < 40, "child did not reach its tool call while detached");
            await new Promise((resolve) => setTimeout(resolve, 150));
            call(res, "subagent_wait", { status: true }, `status_${++statusChecks}`);
          }
        } else answer(res, `PARENT COMPLETE ${textOf(last)}`);
      } else if (forkCwd) {
        if (summarizing) {
          summaries++;
          assert.deepEqual(names, []);
          assert.match(textOf(last), /PARENT PRIVATE TASK/);
          assert.doesNotMatch(textOf(last), /tool-only-marker/);
          assert.doesNotMatch(textOf(last), /FACTORIO_CHILD_INSTRUCTIONS/);
          if (forkFailure) chunk(res, { role: "assistant", content: "partial" }, "length");
          else answer(res, forkSummary);
        } else if (!child) {
          if (last.role !== "tool") call(res, "fixture_echo", { value: "tool-only-marker" });
          else if (last.tool_call_id === "call_fixture_echo") call(res, "subagent", { tasks: forkTasks });
          else answer(res, `PARENT COMPLETE ${textOf(last)}`);
        } else {
          const prompt = textOf(messages.find(({ role }) => role === "user"));
          assert.doesNotMatch(prompt, /PARENT PRIVATE TASK|tool-only-marker|\.jsonl/);
          const task = prompt.split("\n").at(-1);
          assert.deepEqual(names, ["read"]);
          assert.match(system, /PROFILE SKILL MARKER/);
          if (task === firstTask) {
            assert.ok(system.includes(childCwd), system);
            assert.match(system, /CHILD PROJECT CONTEXT MARKER/);
            assert.match(system, /CHILD PROFILE MEMORY MARKER/);
            assert.doesNotMatch(system, /ROOT PROFILE MEMORY MARKER/);
          } else {
            assert.ok(system.includes(fixture));
            assert.ok(!system.includes(childCwd));
            assert.match(system, /ROOT PROFILE MEMORY MARKER/);
            assert.doesNotMatch(system, /CHILD PROFILE MEMORY MARKER/);
          }
          assert.equal(prompt.includes(forkSummary), !forkFailure && (forkTasks.find((item) => item.task === task).context ?? "fork") === "fork");
          if (last.role !== "tool") call(res, "read", { path: "fixture.txt" });
          else {
            assert.match(textOf(last), new RegExp(task === firstTask ? "CHILD DIRECTORY" : "ROOT DIRECTORY"));
            answer(res, `COMPLETE ${task}`);
          }
        }
      } else if (!child) {
        assert.ok(!names.includes("ask_supervisor"));
        if (last.role !== "tool") {
          call(res, "subagent", parallel ? { tasks: parallelTasks.map((task) => ({ agent: "fixture", task })) } : { agent: "fixture", task: firstTask });
        } else if (supervisedBatch) {
          const text = textOf(last);
          switch (last.tool_call_id) {
            case "call_subagent": {
              [, supervisorRunId] = text.match(/using runId ([\w-]+)/);
              for (const taskIndex of cancel ? [1, 2, 3, 4] : [1, 2]) {
                const question = new RegExp(`Task ${taskIndex} \\(fixture\\) asks: Question ${taskIndex}\\?\\nquestionId: ([\\w-]+)`);
                questionIds.push(text.match(question)[1]);
              }
              assert.notEqual(questionIds[0], questionIds[1]);
              if (cancel) call(res, "subagent_wait", { runId: supervisorRunId, cancel: true });
              else call(res, "subagent_reply", { runId: supervisorRunId, questionId: questionIds[1], answer: "Answer two" }, "reply_two");
              break;
            }
            case "reply_two":
              call(res, "subagent_wait", { runId: supervisorRunId }, "wait_two");
              break;
            case "wait_two":
              assert.match(text, /Question 1\?/);
              assert.doesNotMatch(text, /Question 2\?/);
              assert.deepEqual(resumed, [2]);
              call(res, "subagent_reply", { runId: supervisorRunId, questionId: questionIds[0], answer: "Answer one" }, "reply_one");
              break;
            case "reply_one":
              call(res, "subagent_wait", { runId: supervisorRunId }, "wait_one");
              break;
            default: answer(res, `PARENT COMPLETE ${text}`);
          }
        } else if (supervised && last.tool_call_id === "call_subagent") {
          const notice = textOf(last);
          assert.match(notice, /Keep the same format\?/);
          [, supervisorRunId, supervisorQuestionId] = notice.match(/using runId ([\w-]+) and questionId ([\w-]+)/);
          call(res, "subagent_reply", { runId: supervisorRunId, questionId: supervisorQuestionId, answer: "Keep it" });
        } else if (supervised && last.tool_call_id === "call_subagent_reply") {
          assert.match(textOf(last), /Reply recorded/);
          call(res, "subagent_wait", { runId: supervisorRunId });
        } else answer(res, `PARENT COMPLETE ${textOf(last)}`);
      } else {
        assert.deepEqual(names, supervised ? ["ask_supervisor", "questionnaire"] : ["questionnaire", "read"]);
        assert.equal(messages.some((msg) => JSON.stringify(msg.content).includes("PARENT PRIVATE TASK")), false);
        const previous = messages.filter((message) => message.role === "tool");
        if (supervised) {
          const taskIndex = parallelTasks.indexOf(textOf(messages.find(({ role }) => role === "user"))) + 1;
          assert.ok(taskIndex > 0);
          if (cancel) assert.ok(taskIndex <= 4, "a queued child started before cancellation");
          const expected = supervisedBatch ? `Answer ${taskIndex === 1 ? "one" : "two"}` : "Keep it";
          const value = supervisedBatch ? `task ${taskIndex} after supervisor reply` : "after supervisor reply";
          if (!previous.length) call(res, "ask_supervisor", { question: supervisedBatch ? `Question ${taskIndex}?` : "Keep the same format?" });
          else if (previous.length === 1) {
            assert.equal(cancel, undefined, "cancelled child unexpectedly resumed");
            assert.equal(textOf(last), expected);
            resumed.push(taskIndex);
            call(res, "questionnaire", { questions: [{ id: "supervisor", label: "Supervisor", prompt: "Supervisor reply received?", options: [{ label: value }] }] });
          } else {
            assert.equal(textOf(last), `Questions answered successfully:\n- Supervisor: ${value}`);
            answer(res, supervisedBatch ? `CHILD ${taskIndex} RESUMED WITH ${expected}` : "CHILD RESUMED WITH KEEP IT");
          }
        } else if (parallel) {
          const task = textOf(messages.find((message) => message.role === "user"));
          const question = asks[task];
          assert.ok(question);
          const other = asks[task === firstTask ? secondTask : firstTask];
          assert.ok(!JSON.stringify(messages).includes(other.prompt));
          if (!previous.length) {
            if (task === secondTask) await firstDialog.promise;
            if (res.destroyed) return;
            call(res, "questionnaire", { questions: [question] });
          } else if (task === firstTask) {
            assert.match(textOf(last), /cancelled/i);
            assert.doesNotMatch(textOf(last), /Second-only/);
            answer(res, "FIRST DISMISSED");
          } else {
            assert.match(textOf(last), /Second-only/);
            assert.doesNotMatch(textOf(last), /First-only/);
            answer(res, "SECOND ANSWERED");
          }
        } else if (previous.length === 0) {
          assert.equal(textOf(last), firstTask);
          if (progressGates) {
            await progressGates.get("Waiting for provider").promise;
            if (res.destroyed) return;
            chunk(res, toolDelta("read", { path: "fixture.txt" }));
            await progressGates.get("Generating response").promise;
            if (res.destroyed) return;
            chunk(res, {}, "tool_calls");
          } else call(res, "read", { path: "fixture.txt" });
        } else if (previous.length === 1) {
          assert.match(textOf(last), /ROOT DIRECTORY/);
          call(res, "questionnaire", { questions: [
            { id: "q1", label: "First", prompt: "First child question?", options: [{ label: "Alpha" }, { label: "Beta" }] },
            { id: "q2", label: "Second", prompt: "Second child question?", options: [{ label: "Gamma" }, { label: "Delta" }] },
          ] });
        } else {
          assert.match(textOf(last), /Beta/);
          assert.match(textOf(last), /Gamma/);
          answer(res, "CHILD COMPLETE Beta Gamma");
        }
      }
      res.end("data: [DONE]\n\n");
    } catch (error) {
      scriptError = error;
      res.destroy();
    }
  }).listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    firstDialog.resolve();
    releaseChild.resolve();
    if (progressGates) for (const gate of progressGates.values()) gate.resolve();
  });
  await once(server, "listening");
  const fixtureOrigin = `http://127.0.0.1:${server.address().port}`;
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { factoriofixture: {
    baseUrl: `${fixtureOrigin}/v1`, api: "openai-completions", apiKey: "fixture-only", models: [{ id: "fixture" }, ...(fallbackModel ? [{ id: "primary" }] : []), ...(callOverrides ? [{ id: "override" }, { id: "missing" }] : []), ...(modelCategory ? [{ id: "tier" }, { id: "configured-default" }, { id: "pinned" }] : [])],
  } } }));
  const mcpMarker = join(fixture, "mcp-started");
  if (nesting) {
    await writeFile(join(profileRoot, "agents", "fixture.md"), `---\nname: fixture\ndescription: Immediate caller\ntools: [subagent]\nmaxSubagentDepth: 2\ndefaultContext: fresh\nextensions: []\n---\nFACTORIO_CHILD_INSTRUCTIONS\n`);
    await writeFile(join(profileRoot, "agents", "grandchild.md"), `---\nname: grandchild\ndescription: Leaf child\ntools: [subagent, ask_supervisor, questionnaire, read]\nextensions: []\n---\nFACTORIO_CHILD_INSTRUCTIONS GRANDCHILD\n`);
  } else if (childMcp) {
    const serverPath = join(fixture, "mcp.mjs");
    await writeFile(serverPath, `import { createInterface } from "node:readline";
      import { appendFileSync } from "node:fs";
      appendFileSync(${JSON.stringify(mcpMarker)}, process.argv[2] + "\\n");
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        const result = method === 'initialize' ? { protocolVersion: params.protocolVersion,
          capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : method === 'tools/list' ? { tools: ['fixture', 'not_granted'].map((name) => ({ name, inputSchema: { type: 'object' } })) }
          : method === 'tools/call' && params.name === 'fixture' ? { content: [{ type: 'text', text: 'MCP CHILD RESULT' }] } : {};
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      }`);
    const serverConfig = (name) => ({ command: process.execPath, args: [serverPath, name] });
    await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { selected: serverConfig("selected"), ignored: serverConfig("ignored") } }));
    for (const [agent, tool] of Object.entries({ fixture: "fixture", missing: "not_offered" })) {
      await writeFile(join(profileRoot, "agents", `${agent}.md`), `---\nname: ${agent}\ndescription: MCP fixture\ndefaultContext: fresh\nextensions: []\ntools: [mcp:selected/${tool}]\n---\nFACTORIO_CHILD_INSTRUCTIONS\n`);
    }
  } else if (ambientExtensions) {
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["grep", "subagent", "questionnaire", "local_fixture"] }));
    await mkdir(join(agentDir, "extensions"));
    await writeFile(join(agentDir, "extensions", "ambient.ts"), `export default (pi) => {
      const register = (name) => pi.registerTool({
        name, label: name, description: "Personal fixture", parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "AMBIENT CHILD RESULT" }], details: {} }; },
      });
      register("subagent");
      register("questionnaire");
      pi.on("session_start", () => { setTimeout(() => register("local_fixture"), 150); });
    };`);
    for (const [agent, config] of Object.entries({ fixture: "tools: [grep, local_fixture]\n", empty: "extensions: []\n" })) {
      await writeFile(join(profileRoot, "agents", `${agent}.md`), `---\nname: ${agent}\ndescription: Ambient fixture\ndefaultContext: fresh\n${config}---\nFACTORIO_CHILD_INSTRUCTIONS\n`);
    }
  } else if (childExtensions) {
    const extensions = join(profileRoot, "fixtures");
    await mkdir(extensions);
    await writeFile(join(extensions, "local.ts"), `export default (pi) => {
      pi.registerTool({ name: "local_fixture", label: "Child fixture", description: "Returns a fixture result",
        parameters: { type: "object", properties: {} }, async execute() {
          return { content: [{ type: "text", text: "CHILD EXTENSION RESULT" }], details: {} };
        } });
      pi.registerTool({ name: "not_granted", label: "Hidden fixture", description: "Not granted",
        parameters: { type: "object", properties: {} }, async execute() { throw new Error("unexpected"); } });
    };`);
    for (const [agent, tool] of Object.entries({ fixture: "local_fixture", missing: "missing_fixture" })) {
      await writeFile(join(profileRoot, "agents", `${agent}.md`), `---\nname: ${agent}\ndescription: Extension fixture\nextensions: []\nsubagentOnlyExtensions: [fixtures/local.ts]\ntools: [${tool}]\n---\nFACTORIO_CHILD_INSTRUCTIONS\n`);
    }
  } else if (toolDefaults) {
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["grep", "ls"] }));
    for (const [agent, tools] of Object.entries({ fixture: "", empty: "tools: []\n", bare: "tools:\n", listed: "tools: [read]\n" })) {
      await writeFile(join(profileRoot, "agents", `${agent}.md`), `---\nname: ${agent}\ndescription: Real Pi fixture\n${tools}---\nFACTORIO_CHILD_INSTRUCTIONS\n`);
    }
  } else if (callOverrides) {
    for (const agent of ["fixture", "locked"]) {
      await writeFile(join(profileRoot, "agents", `${agent}.md`), `---\nname: ${agent}\ndescription: Override fixture\ntools: []\nextensions: []\nsystemPromptMode: replace\ndefaultContext: fresh\nmodel: factoriofixture/fixture\nfallbackModels: [factoriofixture/fixture]\n${agent === "locked" ? "allowOverride: false\n" : ""}---\nFACTORIO_CHILD_INSTRUCTIONS ORIGINAL\n`);
    }
  } else if (modelCategory) {
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "factoriofixture", defaultModel: "configured-default" }));
    await writeFile(join(agentDir, "factorio-settings.json"), JSON.stringify({ modelCategories: { high: "factoriofixture/tier" } }));
    for (const [name, settings] of [["both", "model: factoriofixture/pinned\nmodelCategory: high\n"], ["defaulted", ""]]) {
      await writeFile(join(profileRoot, "agents", `${name}.md`), `---\nname: ${name}\ndescription: Category fixture\nextensions: []\ntools: []\ndefaultContext: fresh\n${settings}---\nFACTORIO_CHILD_INSTRUCTIONS\n`);
    }
  } else if (fallbackModel) {
    await writeFile(join(profileRoot, "agents", "fixture.md"), `---\nname: fixture\ndescription: Fallback fixture\nextensions: []\ntools: ${afterTool ? "[read]" : "[]"}\nmodel: factoriofixture/primary\nfallbackModels: [factoriofixture/fixture]\n---\nFACTORIO_CHILD_INSTRUCTIONS\n`);
  } else if (budgets) {
    for (const [agent, config] of Object.entries({ fixture: 'toolBudget: { hard: 1, block: "*" }', turns: 'turnBudget: { maxTurns: 1, graceTurns: 1 }' })) {
      await writeFile(join(profileRoot, "agents", `${agent}.md`), `---\nname: ${agent}\ndescription: Budget fixture\ntools: [read]\ndefaultContext: fresh\ncompletionGuard: true\n${config}\n---\nFACTORIO_CHILD_INSTRUCTIONS\n`);
    }
  } else if (watchdog) {
    const tools = ["retry", "stream", "hard"].includes(watchdog) ? "[]" : watchdog === "uncooperative" ? "[questionnaire]" : "[bash]";
    await writeFile(join(profileRoot, "agents", "fixture.md"), `---\nname: fixture\ndescription: Watchdog fixture\nextensions: []\ntools: ${tools}\n${watchdog === "uncooperative" ? "timeoutMs: 3500\n" : ""}defaultContext: fresh\n---\nFACTORIO_CHILD_INSTRUCTIONS\n`);
  } else if (basic) {
    await writeFile(join(profileRoot, "agents", "fixture.md"), "---\nname: fixture\ndescription: Locked reader\ntools: [read]\nallowOverride: false\nextensions: []\ndefaultContext: fresh\n---\nFACTORIO_CHILD_INSTRUCTIONS\n");
  } else if (deadlineMs) {
    await writeFile(join(profileRoot, "agents", "fixture.md"), `---\nname: fixture\ndescription: Profile fixture\ntools: []\nsystemPromptMode: replace\ntimeoutMs: ${deadlineMs}\n---\nFACTORIO_CHILD_INSTRUCTIONS\n`);
  } else if (progressGates) {
    // Pause before executing the native tool, without replacing its implementation.
    await writeFile(join(profileRoot, "progress-fixture.ts"), `export default function (pi) {
      pi.on("tool_call", async ({ toolName }) => {
        if (toolName !== "read") return;
        const response = await fetch(${JSON.stringify(`${fixtureOrigin}/fixture/read-progress`)});
        if (!response.ok) throw new Error("Could not observe the native read stage");
      });
    };`);
    await writeFile(join(profileRoot, "agents", "fixture.md"), "---\nname: fixture\ndescription: Real Pi progress fixture\ntools: [questionnaire, read]\nextensions: []\nsubagentOnlyExtensions: [progress-fixture.ts]\ndefaultContext: fresh\n---\nFACTORIO_CHILD_INSTRUCTIONS\n");
  } else {
    await writeFile(join(profileRoot, "agents", "fixture.md"), `---\nname: fixture\ndescription: Real Pi fixture\ntools: ${timedWait ? "questionnaire" : supervised ? "ask_supervisor, questionnaire" : forkCwd ? "read" : "questionnaire, read"}\ndefaultContext: ${forkCwd ? "fork" : "fresh"}\n${forkCwd ? "inheritProjectContext: true\ninheritSkills: 'true'\nskills: [profile-fixture]\nmemory: { scope: project, path: MEMORY.md }\n" : ""}---\nFACTORIO_CHILD_INSTRUCTIONS\n`);
  }
  const helper = join(fixture, "parent.ts");
  await writeFile(helper, `export default function (pi) {
    pi.registerTool({ name: 'fixture_echo', label: 'Echo', description: 'Echo a value',
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
      async execute(_id, { value }, _signal, _update, ctx) { return { content: [{ type: 'text', text: 'ECHO:' + (value === 'verify-parent-cwd' ? ctx.cwd : value) }], details: {} }; },
    });
    pi.on('tool_call', async (event) => {
      ${watchdog === "uncooperative" ? "if (event.toolName === 'questionnaire') await new Promise(() => {});" : ""}
      if (event.toolName === 'read') return { block: true, reason: 'The parent read must not run for a child' };
    });
  }`);
  const parent = spawn(process.execPath, [resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
    "--mode", "rpc", "--no-session", "--offline", "--approve", "--no-extensions", "--no-mcp", "--no-context-files",
    "--no-skills", "--no-prompt-templates", "--no-themes",
    "--no-tools", "--tools", basic ? "subagent" : supervised || timedWait
      ? "subagent,subagent_reply,subagent_wait,questionnaire" : "subagent,questionnaire,fixture_echo,read",
    "--model", "factoriofixture/fixture", "-e", resolve("src/index.ts"), "-e", helper], {
    cwd: fixture, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1",
      ...(watchdog && { FACTORIO_SUBAGENT_GENERATION_TIMEOUT_MS: "700", ...(watchdog === "hard" && { FACTORIO_SUBAGENT_GENERATION_HARD_TIMEOUT_MS: "1200" }), FACTORIO_SUBAGENT_SHELL_TIMEOUT_SECONDS: "1" }) }, stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { parent.stdin.end(); parent.kill(); });
  const records = [];
  let stderr = "";
  parent.stderr.on("data", (data) => { stderr += data; });
  const send = (message) => parent.stdin.write(`${JSON.stringify(message)}\n`);
  let seen = 0;
  let started = 0;
  let visible;
  const settled = Promise.withResolvers();
  function answerVisible() {
    // Hold the first prompt until both children have called the parent. If children ran
    // serially, the first would never get a response and this test would time out.
    if (!visible || started < 2) return;
    const { id, options } = visible;
    visible = undefined;
    send({ type: "extension_ui_response", id, ...(options[0] === "First-only" ? { cancelled: true } : { value: "Second-only" }) });
  }
  parent.on("close", (code) => settled.reject(new Error(`Parent exited (${code}): ${stderr}`)));
  let buffer = "";
  parent.stdout.setEncoding("utf8").on("data", (data) => {
    buffer += data;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      const record = JSON.parse(line);
      records.push(record);
      if (progressGates && record.type === "tool_execution_update" && record.toolName === "subagent") {
        progressGates.get(record.partialResult?.details?.tasks?.[0]?.progress)?.resolve();
      }
      if (parallel && !supervised && record.type === "tool_execution_start" && record.toolName === "questionnaire" && record.parentToolCallId === "call_subagent") {
        started++;
        answerVisible();
      }
      if (record.type === "extension_ui_request" && record.method === "select") {
        if (parallel && !supervised) {
          if (visible || record.options[0] !== ["First-only", "Second-only"][seen]) {
            settled.reject(new Error("Parallel dialogs overlapped or opened out of order."));
            return;
          }
          if (seen++ === 0) firstDialog.resolve();
          visible = record;
          answerVisible();
        } else send({ type: "extension_ui_response", id: record.id, value: supervised || timedWait || nesting ? record.options[0] : ["Beta", "Gamma"][seen++] });
      }
      if (record.type === "agent_settled") settled.resolve();
      if (record.type === "response" && record.command === "prompt" && !record.success) settled.reject(new Error(record.error));
    }
  });
  send({ type: "prompt", id: "test-run", message: "PARENT PRIVATE TASK" });
  await settled.promise;
  if (scriptError) throw scriptError;
  assert.equal(seen, basic || supervised || forkCwd || timedWait || truncated || toolDefaults || childExtensions || ambientExtensions || nesting || childMcp || fallbackModel || callOverrides || modelCategory || deadlineMs || budgets || watchdog ? 0 : 2, JSON.stringify({ stderr, capture, outcomes: records.filter((r) => r.type === "tool_execution_end") }));
  const outcomes = records.filter((record) => record.type === "tool_execution_end");
  if (progressGates) {
    assert.equal(readProgressRequests, 1, "the child held its native read open for a progress update");
    const updates = records.filter(({ type, toolName }) => type === "tool_execution_update" && toolName === "subagent");
    const labels = updates.flatMap(({ partialResult }) => partialResult?.details?.tasks?.map(({ progress }) => progress) ?? []);
    let previous = -1;
    for (const label of ["Starting", "Waiting for provider", "Generating response", "Running tool: read", "Waiting for human"]) {
      const index = labels.indexOf(label, previous + 1);
      assert.ok(index > previous, `Expected ${label} after ${previous} in ${JSON.stringify(labels)}`);
      previous = index;
    }
    assert.doesNotMatch(JSON.stringify(updates.map(({ partialResult }) => partialResult)), /CHILD PRIVATE TASK|fixture\.txt|ROOT DIRECTORY|First child question|Second child question/);
    assert.equal(outcomes.find(({ toolName }) => toolName === "subagent").result.details.progress, undefined);
  }
  if (supervised && !parallel) {
    assert.ok(records.some(({ type, toolName, partialResult }) => type === "tool_execution_update" && toolName === "subagent"
      && partialResult?.details?.tasks?.[0]?.status === "waiting_for_supervisor"));
  }
  if (basic) {
    assert.deepEqual(outcomes.map(({ toolName, isError }) => [toolName, isError]), [["subagent", false]]);
    assert.equal(outcomes[0].result.content[0].text, "READ FIXTURE");
    assert.equal(outcomes[0].result.details.model, "factoriofixture/fixture");
    assert.ok(records.some((record) => record.type === "tool_execution_update" && record.partialResult?.details.tasks?.[0]?.model === "factoriofixture/fixture"), "live card receives the confirmed model");
  } else if (nesting) {
    assert.equal(outcomes.find(({ toolName }) => toolName === "subagent").result.content[0].text, "CALLER COMPLETED");
    assert.deepEqual(outcomes.map(({ toolName }) => toolName), ["questionnaire", "subagent"]);
    assert.equal(records.filter((record) => record.method === "select").length, 1);
  } else if (callOverrides) {
    assert.deepEqual(outcomes.map(({ toolCallId, isError }) => [toolCallId, isError]), [
      ["invalid-override", true], ["locked-override", true], ["missing-model", true], ["valid-override", false], ["locked-default", false],
    ]);
    assert.match(outcomes[1].result.content[0].text, /locked.*allowOverride: false.*Remove `overrides`/);
    assert.equal(capture.filter(({ child }) => child).length, 3);
  } else if (modelCategory) {
    const outer = outcomes.find(({ toolName }) => toolName === "subagent");
    assert.equal(outer.isError, false);
    assert.deepEqual(outer.result.details.results.map(({ text, model }) => [text, model]), ["tier", "configured-default", "pinned"].map((id) => [`CHILD MODEL ${id}`, `factoriofixture/${id}`]));
  } else if (fallbackModel) {
    const outer = outcomes.find(({ toolName }) => toolName === "subagent");
    if (afterTool) {
      assert.equal(outer.isError, true);
      assert.match(outer.result.content[0].text, /did not finish a model response/);
    } else {
      assert.match(outer.result.content[0].text, /FALLBACK CHILD COMPLETE/);
      assert.equal(outer.result.details.model, "factoriofixture/fixture", "show the fallback that actually ran");
      assert.equal(capture.filter(({ child }) => child).length, 2);
    }
  } else if (childMcp) {
    const outer = outcomes.find(({ toolName }) => toolName === "subagent");
    assert.equal(outer.result.details.results[0].text, "MCP CHILD COMPLETE");
    assert.match(outer.result.details.results[1].text, /configured tool mcp:selected\/not_offered/);
    assert.deepEqual((await readFile(mcpMarker, "utf8")).trim().split("\n"), ["selected", "selected"]);
  } else if (ambientExtensions) {
    const outer = outcomes.find(({ toolName }) => toolName === "subagent");
    assert.deepEqual(outer.result.details.results?.map(({ text }) => text), ["AMBIENT CHILD COMPLETE", "NO AMBIENT CODE"], JSON.stringify(outer.result));
  } else if (childExtensions) {
    const outer = outcomes.find(({ toolName }) => toolName === "subagent");
    assert.match(outer.result.content[0].text, /CHILD EXTENSION COMPLETE/);
    assert.match(outer.result.details.results[1].text, /did not activate the configured tool missing_fixture/);
    assert.equal(capture.filter(({ child }) => child).length, 2);
  } else if (budgets) {
    const [{ result }] = outcomes.filter(({ toolName }) => toolName === "subagent");
    assert.equal(result.details.results[0].text, "BUDGET WRAP-UP");
    assert.match(result.details.results[1].text, /exceeded its turn budget/);
  } else if (watchdog) {
    const outer = outcomes.find(({ toolName }) => toolName === "subagent");
    assert.equal(capture.filter(({ child }) => child).length, ["uncooperative", "stream", "hard"].includes(watchdog) ? 1 : 2);
    if (watchdog === "stream") {
      assert.equal(outer.isError, false);
      assert.match(outer.result.content[0].text, /STREAM FINISHED/);
    } else if (watchdog === "hard") {
      assert.equal(outer.isError, true);
      assert.match(outer.result.content[0].text, /hard deadline of 1200ms/);
    } else if (watchdog === "uncooperative") {
      assert.equal(outer.result.details.status, "unknown");
      assert.match(outer.result.content[0].text, /shutdown did not finish/);
    } else if (watchdog === "after-shell") {
      assert.equal(outer.isError, true);
      assert.match(outer.result.content[0].text, /model generation stalled.*700ms/);
    } else {
      assert.equal(outer.isError, false);
      assert.equal(outer.result.content[0].text, watchdog === "retry" ? "AFTER STALL" : "AFTER SHELL TIMEOUT");
    }
    if (watchdog === "retry" || watchdog === "after-shell") await closedDeadlineRequest.promise;
  } else if (deadlineMs) {
    const outer = outcomes.find(({ toolName }) => toolName === "subagent");
    assert.equal(outer.isError, true);
    assert.match(outer.result.content[0].text, /timed out after 4000ms/);
    assert.equal(capture.filter(({ child }) => child).length, 1);
    await closedDeadlineRequest.promise;
  } else if (toolDefaults) {
    const outer = outcomes.find(({ toolName }) => toolName === "subagent");
    assert.equal(outer.isError, false);
    assert.deepEqual(outer.result.details.results.map(stripHistory), Object.keys(toolCases).map((agent) => ({ agent, status: "completed", text: `COMPLETE ${agent}` })));
  } else if (truncated) {
    const outer = outcomes.find(({ toolName }) => toolName === "subagent");
    assert.equal(outer.isError, true);
    assert.equal(outer.result.details.status, "failed");
    assert.match(outer.result.content[0].text, /output limit before finishing/);
    assert.doesNotMatch(outer.result.content[0].text, /PARTIAL ONLY/);
    assert.equal(capture.filter(({ child }) => child).length, 1);
  } else if (timedWait) {
    for (const toolCallId of ["call_subagent", "wait_short"]) {
      const event = outcomes.find((record) => record.toolCallId === toolCallId);
      assert.equal(event.isError, false);
      assert.equal(event.result.details.runId, supervisorRunId);
      assert.equal(event.result.details.status, "wait_timed_out");
      assert.equal(event.result.details.tasks[0].agent, "fixture");
    }
    const nested = outcomes.filter(({ toolName }) => toolName === "questionnaire");
    assert.equal(nested.length, 1);
    assert.equal(nested[0].parentToolCallId, "rejoin");
    const final = outcomes.find(({ toolCallId }) => toolCallId === "rejoin");
    assert.equal(final.isError, false);
    assert.equal(final.result.content[0].text, "SAME CHILD COMPLETE");
    assert.equal(capture.filter(({ child }) => child).length, 2, "one original request and one with the tool reply");
  } else if (forkCwd) {
    const outer = outcomes.find(({ toolName }) => toolName === "subagent");
    assert.equal(outer.isError, false, JSON.stringify(outer.result));
    assert.equal(summaries, 1);
    assert.deepEqual(outer.result.details.results.map(stripHistory), forkTasks.map(({ agent, task }) => ({
      agent, status: "completed", text: `COMPLETE ${task}`,
    })));
    assert.equal(outcomes.filter(({ parentToolCallId }) => parentToolCallId === "call_subagent").length, 0);
  } else if (supervisedBatch) {
    const { tasks: progress, ...notice } = outcomes.find(({ toolName }) => toolName === "subagent").result.details;
    for (const task of progress) assert.equal(task.model, task.status === "queued" ? undefined : "factoriofixture/fixture");
    assert.deepEqual(notice, { status: "waiting_for_supervisor", runId: supervisorRunId, questions: questionIds.map((questionId, taskIndex) => ({
      taskIndex, agent: "fixture", questionId, question: `Question ${taskIndex + 1}?`,
    })) });
    assert.ok(!outcomes.some(({ toolName }) => toolName === "ask_supervisor"));
    const waits = outcomes.filter(({ toolName }) => toolName === "subagent_wait");
    const final = waits.at(-1);
    if (cancel) {
      assert.deepEqual(resumed, []);
      assert.equal(final.isError, true);
      assert.deepEqual(final.result.details.results.map(({ status }) => status), parallelTasks.map(() => "cancelled"));
    } else {
      assert.deepEqual(resumed, [2, 1]);
      assert.deepEqual(waits[0].result.details.questions, [notice.questions[0]]);
      assert.deepEqual(outcomes.filter(({ toolName }) => toolName === "questionnaire").map(({ parentToolCallId }) => parentToolCallId), ["wait_two", "wait_one"]);
      assert.deepEqual(final.result.details.results.map(stripHistory), [
        { agent: "fixture", status: "completed", text: "CHILD 1 RESUMED WITH Answer one" },
        { agent: "fixture", status: "completed", text: "CHILD 2 RESUMED WITH Answer two" },
      ]);
    }
  } else if (supervised) {
    const { tasks: progress, ...notice } = outcomes.find(({ toolName }) => toolName === "subagent").result.details;
    assert.equal(progress[0].model, "factoriofixture/fixture");
    assert.deepEqual(notice, {
      status: "waiting_for_supervisor", runId: supervisorRunId, questionId: supervisorQuestionId, question: "Keep the same format?", agent: "fixture",
    });
    assert.ok(outcomes.some(({ toolName, parentToolCallId, isError }) => toolName === "questionnaire" && parentToolCallId === "call_subagent_wait" && !isError));
    assert.ok(!outcomes.some(({ toolName }) => toolName === "ask_supervisor"));
    assert.deepEqual(stripHistory(outcomes.find(({ toolName }) => toolName === "subagent_wait").result.details), { agent: "fixture", status: "completed" });
    assert.match(textOf(capture.at(-1).last), /CHILD RESUMED WITH KEEP IT/);
  } else if (parallel) {
    assert.equal(started, 2);
    assert.equal(outcomes.filter((outcome) => outcome.toolName === "questionnaire" && outcome.parentToolCallId === "call_subagent").length, 2);
    const outer = outcomes.find((outcome) => outcome.toolName === "subagent");
    assert.equal(outer.isError, false);
    assert.deepEqual(outer.result.details.results.map(stripHistory), [
      { agent: "fixture", status: "completed", text: "FIRST DISMISSED" },
      { agent: "fixture", status: "completed", text: "SECOND ANSWERED" },
    ]);
    assert.match(textOf(capture.at(-1).last), /FIRST DISMISSED[\s\S]*SECOND ANSWERED/);
  } else {
    assert.deepEqual(outcomes.filter(({ parentToolCallId }) => parentToolCallId === "call_subagent").map(({ toolName }) => toolName), ["questionnaire"]);
    assert.ok(outcomes.some((outcome) => outcome.toolName === "subagent" && !outcome.isError && outcome.result.details.status === "completed"));
    assert.match(textOf(capture.at(-1).last), /CHILD COMPLETE Beta Gamma/);
  }
});
