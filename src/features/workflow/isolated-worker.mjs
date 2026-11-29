import { parentPort, workerData } from "node:worker_threads";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";

const { args, entry: sourceEntry, filename, maxBytes, limits, phases: declared, grants, recoverable, sequentialAgentsOnly } = workerData;
const phaseTitles = new Set(declared);
const granted = new Set(grants);
const usage = { read: { calls: 0, pending: 0 }, workflow_state: { calls: 0, pending: 0 }, agent: { calls: 0, pending: 0 }, agent_group: { calls: 0, pending: 0 } };
const cpuMs = 500;
const wasm = await newQuickJSWASMModuleFromVariant(import("@jitl/quickjs-wasmfile-release-sync"));
// This worker is disposable. The parent terminates it after the result, on abort,
// or on timeout, reclaiming the whole WASM instance (including any trapped VM).
const runtime = wasm.newRuntime();
runtime.setMemoryLimit(16 * 1024 * 1024);
runtime.setMaxStackSize(256 * 1024);
let remaining = cpuMs;
let deadline = 0;
let interrupted = false;
let overlap = false;
const entry = (fn) => {
  const start = performance.now();
  deadline = start + remaining;
  try { return fn(); }
  finally { remaining -= performance.now() - start; }
};
runtime.setInterruptHandler(() => interrupted ||= performance.now() >= deadline);
const vm = runtime.newContext();
const pending = new Map();
let nextActivity;
let wake = Promise.withResolvers();
let calls = 0;
let phases = 0;
const fail = () => new Error(interrupted ? "Isolated workflow exceeded its JavaScript time limit." : "Isolated workflow JavaScript failed or exceeded its resource limits.");

parentPort.on("message", (result) => {
  const item = pending.get(result.id);
  if (item) item.reply = result;
  wake.resolve();
});

async function run() {
  const initArgs = vm.newString(args);
  vm.setProp(vm.global, "__input", initArgs);
  initArgs.dispose();
  const hostActivity = vm.newFunction("hostActivity", (name, json) => {
    const tool = vm.typeof(name) === "string" && vm.getString(name);
    if (!tool || !granted.has(tool)) throw new Error("Isolated activity is not granted.");
    if (vm.typeof(json) !== "string") throw new Error("Activity input must be JSON.");
    const raw = vm.getString(json);
    if (Buffer.byteLength(raw) > maxBytes) throw new Error("Activity input exceeds 64 KiB.");
    const count = usage[tool];
    if ((sequentialAgentsOnly || tool === "agent_group") && count.pending) {
      overlap = true;
      throw new Error(tool === "agent_group" ? "Await each agent group before starting another." : "Edited reruns must await each agent before starting another.");
    }
    if (count.calls >= limits[tool].calls || count.pending >= limits[tool].pending) throw new Error("Isolated workflow activity limit reached.");
    count.calls++;
    count.pending++;
    const id = ++calls;
    const promise = vm.newPromise();
    pending.set(id, { promise, tool });
    const message = { type: "activity", name: tool, id, json: raw };
    if (sequentialAgentsOnly || tool === "agent_group") nextActivity = message;
    else parentPort.postMessage(message);
    return promise.handle;
  });
  const hostPhase = vm.newFunction("hostPhase", (name) => {
    if (vm.typeof(name) !== "string") throw new Error("Phase title must be a string.");
    const title = vm.getString(name);
    if (!phaseTitles.has(title)) throw new Error("Undeclared phase.");
    if (Buffer.byteLength(title) > maxBytes || ++phases > 128) throw new Error("Isolated workflow phase limit reached.");
    parentPort.postMessage({ type: "phase", title });
  });
  vm.setProp(vm.global, "__hostActivity", hostActivity);
  vm.setProp(vm.global, "__hostPhase", hostPhase);
  hostActivity.dispose(); hostPhase.dispose();
  // Evaluate the guest function outside the bootstrap's lexical scope.
  const deterministic = recoverable ? `(() => {
    const unavailable = () => { throw new Error("Pass timestamps and random seeds as args in recoverable workflows."); };
    Math.random = unavailable;
    Date.now = unavailable;
    const explicitDate = new Proxy(Date, {
      apply: unavailable,
      construct(target, values, receiver) {
        if (!values.length) return unavailable();
        return Reflect.construct(target, values, receiver);
      },
    });
    Date.prototype.constructor = explicitDate;
    globalThis.Date = explicitDate;
  })();` : "";
  const code = `${deterministic}((entry) => {
    const dispatch = __hostActivity, phase = __hostPhase, stringify = JSON.stringify, parse = JSON.parse, GuestError = Error;
    const args = parse(__input);
    delete globalThis.__hostActivity; delete globalThis.__hostPhase; delete globalThis.__input;
    const activity = async (name, input) => {
      const json = stringify(input);
      if (typeof name !== "string" || name.length > 64 || typeof json !== "string" || json.length > ${maxBytes}) throw new GuestError("Invalid activity input.");
      let result;
      try { result = await dispatch(name, json); }
      catch (error) { throw new GuestError(typeof error === "string" ? error : error?.message ?? "Pi activity failed."); }
      return parse(result);
    };
    const state = Object.freeze({
      get: key => activity("workflow_state", { op: "get", key }),
      set: (key, value, { expectedRevision } = {}) => activity("workflow_state", { op: "set", key, value, expectedRevision }),
      delete: (key, { expectedRevision } = {}) => activity("workflow_state", { op: "delete", key, expectedRevision }),
      list: (options = {}) => activity("workflow_state", { ...options, op: "list" }),
    });
    return entry(args, activity, phase, state).then(value => stringify(value ?? null), error => {
      throw typeof error === "string" ? error : typeof error?.message === "string" ? error.message.slice(0, 400) : "Isolated workflow failed.";
    });
  })(${sourceEntry})`;
  const evaluation = entry(() => vm.evalCode(code, filename, { type: "global" }));
  if (evaluation.error) { evaluation.error.dispose(); throw fail(); }
  for (;;) {
    for (const [id, { promise, reply, tool }] of pending) {
      if (!reply) continue;
      entry(() => {
        const data = vm.newString("json" in reply ? reply.json : reply.error);
        try { if ("json" in reply) promise.resolve(data); else promise.reject(data); }
        finally { data.dispose(); }
      });
      promise.dispose();
      pending.delete(id);
      usage[tool].pending--;
    }
    // Bound not just the cost of one job but of a self-replenishing microtask queue.
    let ran;
    do {
      if (remaining <= 0) { interrupted = true; throw fail(); }
      const jobs = entry(() => runtime.executePendingJobs(64));
      if (jobs.error) { jobs.error.dispose(); throw fail(); }
      ran = jobs.value;
    } while (ran === 64);
    if (overlap) throw new Error(granted.has("agent_group") ? "Await each agent group before starting another." : "Edited reruns must await each agent before starting another.");
    if (interrupted || remaining <= 0) { interrupted = true; throw fail(); }
    const state = vm.getPromiseState(evaluation.value);
    if (state.type === "rejected") {
      throw new Error(vm.typeof(state.error) === "string" ? vm.getString(state.error).slice(0, 400) : fail().message);
    }
    if (state.type === "fulfilled") {
      if (pending.size) throw new Error("Workflow returned with pending activities; await them before returning.");
      if (vm.typeof(state.value) !== "string") throw fail();
      const json = vm.getString(state.value);
      if (Buffer.byteLength(json) > maxBytes) throw new Error("Isolated workflow result exceeds 64 KiB.");
      return json;
    }
    if (!pending.size) throw new Error("Isolated workflow is waiting without any pending Pi activity.");
    // Once this guest turn has yielded without overlapping or abandoning a call,
    // the pending request can cross into the host.
    if (nextActivity) { parentPort.postMessage(nextActivity); nextActivity = undefined; }
    if (![...pending.values()].some(({ reply }) => reply)) {
      wake = Promise.withResolvers();
      await wake.promise;
    }
  }
}

try { parentPort.postMessage({ type: "completed", json: await run() }); }
catch (error) {
  parentPort.postMessage({ type: "failed", error: error instanceof Error ? error.message.slice(0, 400) : "Isolated workflow failed." });
}
