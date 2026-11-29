import { Worker } from "node:worker_threads";
import { parse } from "acorn";
import { WORKFLOW_AGENT_LIMIT } from "./agent-scheduler.ts";
import { workflowJson, WORKFLOW_JOURNAL_RECORD_BYTES as maxBytes } from "./journal-json.ts";
import { parseWorkflow, wrapWorkflow } from "./script.ts";

export const MAX_DRAFT_BYTES = 16 * 1024;
const limits = Object.freeze({ read: { calls: 32, pending: 8 }, workflow_state: { calls: 256, pending: 1 }, agent: { calls: WORKFLOW_AGENT_LIMIT, pending: WORKFLOW_AGENT_LIMIT },
  agent_group: { calls: WORKFLOW_AGENT_LIMIT, pending: 1 } });
type IsolatedActivity = keyof typeof limits;
const wallMs = 15_000;

type WorkerMessage =
  | { type: "phase"; title: string }
  | { type: "activity"; name: IsolatedActivity; id: number; json: string }
  | { type: "completed"; json: string }
  | { type: "failed"; error: string };

export function compileIsolatedWorkflow(source: string, filename = "workflow-draft.js", sequentialAgentsOnly = false) {
  if (!source.isWellFormed()) throw new Error("Isolated workflow source must be valid Unicode.");
  if (Buffer.byteLength(source) > MAX_DRAFT_BYTES) throw new Error("Isolated workflow source exceeds 16 KiB.");
  const { meta, body } = parseWorkflow(source, filename);
  if (!meta.isolated) throw new Error("Inline drafts must declare isolated: true in meta.");
  const entry = `(async (args, activity, phase${meta.tools?.includes("workflow_state") ? ", state" : ""}) => { "use strict";\n${body}\n})`;
  try { parse(entry, { ecmaVersion: "latest", sourceType: "script", locations: true }); }
  catch (error) {
    if (error instanceof SyntaxError && "loc" in error) {
      const { line, column } = error.loc as { line: number; column: number };
      throw new SyntaxError(`${filename}:${Math.max(1, line - 1)}:${column + 1}: ${error.message}`, { cause: error });
    }
    throw error;
  }
  const grants = Object.freeze([...(meta.tools ?? ["read"])]);
  if (grants.some((tool) => tool !== "agent" && tool !== "read" && tool !== "workflow_state")) throw new Error("Isolated workflows only support read, agent, and workflow_state activities.");
  if (sequentialAgentsOnly && (!meta.recoverable || grants.length !== 1 || grants[0] !== "agent")) {
    throw new Error('Edited reruns require recoverable: true and only the "agent" grant.');
  }
  const runtimeGrants = meta.parallelRelaunch ? ["agent_group"] : grants;
  const compiled = wrapWorkflow(meta, async (args, activity, phase, signal) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./isolated-worker.mjs", import.meta.url), {
      // The guest has only QuickJS globals. The hosting worker also does not need
      // Pi's environment, Node preloads, or access to an ExtensionToolContext.
      env: {}, execArgv: [], stderr: true, stdout: true,
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 },
      workerData: { args: args === undefined ? "null" : workflowJson(args, true), entry, filename,
        phases: meta.phases, grants: runtimeGrants, maxBytes, limits, recoverable: meta.recoverable === true, sequentialAgentsOnly },
    });
    let live = true;
    let calls = 0;
    let phases = 0;
    const byActivity = { read: { calls: 0, pending: 0 }, workflow_state: { calls: 0, pending: 0 }, agent: { calls: 0, pending: 0 }, agent_group: { calls: 0, pending: 0 } };
    const terminal = Promise.withResolvers<unknown>();
    const fail = (error: unknown) => { live = false; terminal.reject(error); };
    const abort = () => fail(signal.reason);
    // Child execution can legitimately take minutes. Budget non-agent wait time
    // cumulatively; don't let a series of agent calls reset the clock.
    let remaining = wallMs;
    let clockStarted = 0;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const startClock = () => {
      clockStarted = performance.now();
      timeout = setTimeout(() => fail(new Error("Isolated workflow exceeded its 15-second wall-clock budget outside agent execution.")), remaining);
    };
    const pauseClock = () => {
      clearTimeout(timeout);
      remaining -= performance.now() - clockStarted;
      if (remaining <= 0) throw new Error("Isolated workflow exceeded its 15-second wall-clock budget outside agent execution.");
    };
    startClock();
    worker.on("error", () => fail(new Error("Isolated workflow worker failed.")));
    worker.on("exit", () => { if (live) fail(new Error("Isolated workflow worker exited without a result.")); });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const decode = (json: string) => {
      if (typeof json !== "string" || Buffer.byteLength(json) > maxBytes) throw new Error("Invalid bounded JSON from the isolated workflow.");
      return JSON.parse(json) as unknown;
    };
    worker.on("message", (msg: WorkerMessage) => {
      if (!live || signal.aborted) return;
      try {
        switch (msg.type) {
          case "phase":
            if (++phases > 128) throw new Error("Isolated workflow phase limit reached.");
            phase(msg.title);
            return;
          case "activity": {
            if (!Object.hasOwn(limits, msg.name) || !runtimeGrants.includes(msg.name) || msg.id !== ++calls) {
              throw new Error("Invalid or ungranted isolated workflow activity.");
            }
            if (sequentialAgentsOnly && byActivity.agent.pending) {
              throw new Error("Edited reruns must await each agent before starting another.");
            }
            const limit = limits[msg.name];
            const usage = byActivity[msg.name];
            if (++usage.calls > limit.calls || usage.pending >= limit.pending) throw new Error("Isolated workflow activity limit reached.");
            const input = decode(msg.json);
            if ((msg.name === "agent" || msg.name === "agent_group") && usage.pending === 0) pauseClock();
            usage.pending++;
            const reply = (result: { json: string } | { error: string }) => {
              usage.pending--;
              if (!live) return;
              if ((msg.name === "agent" || msg.name === "agent_group") && usage.pending === 0) startClock();
              worker.postMessage({ id: msg.id, ...result });
            };
            void activity(msg.name, input).then((value) => {
              let json: string;
              try { json = workflowJson(value); }
              catch { reply({ error: "Pi activity output is not bounded JSON." }); return; }
              reply({ json });
            }, (error: unknown) => reply({ error: error instanceof Error ? error.message.slice(0, 400) : "Pi activity failed." })).catch(fail);
            return;
          }
          case "completed": {
            if (Object.values(byActivity).some(({ pending }) => pending)) throw new Error("Workflow returned with pending activities; await them before returning.");
            const value = decode(msg.json);
            live = false;
            terminal.resolve(value);
            return;
          }
          case "failed": fail(new Error(msg.error)); return;
          default: throw new Error("Invalid isolated workflow worker message.");
        }
      } catch (error) { fail(error); }
    });
    try { return await terminal.promise; }
    finally {
      live = false;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      await worker.terminate();
    }
  });
  return { compiled, grants };
}
