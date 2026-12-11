import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { asRecord } from "../../core/jsonl.ts";
import { compileStructuredOutput, OUTPUT_SCHEMA_BYTES, STRUCTURED_VALUE_BYTES } from "../../core/structured-output.ts";
import { TOOL_NAME, type ParentTool } from "../../core/tool-bridge.ts";
import { createForkHandoff } from "../subagents/context.ts";
import type { ChildExtensionSnapshot } from "../subagents/extension-snapshot.ts";
import { profileIdentity } from "../subagents/history.ts";
import { instanceName, queueInstance, settleInstanceRecording, type InstanceTicket } from "../subagents/instances.ts";
import { createNestedBudget, runChildTree } from "../subagents/nesting.ts";
import { loadChildPreparation } from "../subagents/prepare.ts";
import type { RunSubagent, SubagentActivity } from "../subagents/runner.ts";
import type { ChildProgress } from "../../core/child-progress.ts";
import { inspectionResult, inspectionText, type AgentInspection } from "./agent-inspection.ts";
import { createWorkflowAgentScheduler, WORKFLOW_AGENT_CONCURRENCY, WORKFLOW_AGENT_LIMIT, type AgentControl } from "./agent-scheduler.ts";
import { agentPhase, classifyAgentFailure, workflowAgentKey, type WorkflowAgentView } from "./agent-view.ts";
import type { ActivityRequest } from "./engine.ts";
import { workflowJson } from "./journal-json.ts";
import type { JournalRun } from "./journal.ts";
import type { WorkflowPause } from "./pause.ts";
import { createWorkflowStateTool, type WorkflowState } from "./state.ts";
import { withTask, workflowTasks } from "./tool-api.ts";

function readTask(input: unknown) {
  const invalid = () => new Error('Agent activity needs { key, agent, task, instance?, cwd?, context?, overrides?, outputSchema?, state? }; key must be unique and task must not be blank.');
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
  const fields = Object.getOwnPropertyDescriptors(input);
  if (Reflect.ownKeys(fields).some((key) => typeof key !== "string" || !["key", "agent", "task", "instance", "cwd", "context", "overrides", "outputSchema", "state"].includes(key) || !("value" in fields[key]))) throw invalid();
  const { key, agent, task, instance, cwd, context, overrides, outputSchema, state } = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value]));
  if (typeof key !== "string" || !workflowAgentKey.test(key)
      || typeof agent !== "string" || !TOOL_NAME.test(agent)
      || typeof task !== "string" || task.length > 32_000 || !task.trim()
      || (context !== undefined && context !== "fresh" && context !== "fork")
      || (state !== undefined && typeof state !== "boolean")
      || (cwd !== undefined && (typeof cwd !== "string" || cwd.length > 4_096 || !cwd.trim() || /[\x00-\x1f\x7f]/.test(cwd)))) throw invalid();
  if (instance !== undefined && (typeof instance !== "string" || !instanceName.test(instance))) throw new Error("Invalid named subagent instance.");
  let schema: Record<string, unknown> | undefined;
  if (outputSchema !== undefined) {
    if (!asRecord(outputSchema)) throw new Error("outputSchema must be a JSON Schema object.");
    let json: string;
    try { json = workflowJson(outputSchema, true); }
    catch { throw new Error("outputSchema must be bounded plain JSON data."); }
    if (Buffer.byteLength(json) > OUTPUT_SCHEMA_BYTES) throw new Error("outputSchema exceeds 16 KiB.");
    schema = JSON.parse(json) as Record<string, unknown>;
  }
  return { key, agent, task, instance: instance as string | undefined, cwd, context: context as "fresh" | "fork" | undefined, overrides, schema, state: state === true };
}

type Task = ReturnType<typeof readTask>;
function readGroup(request: ActivityRequest): ActivityRequest[] {
  return workflowTasks(request.input).map((task) => withTask(request, task));
}
type ChildPreparation = Awaited<ReturnType<typeof loadChildPreparation>>;
type PreparationPolicy = { readonly mode: "ordinary" } | { readonly mode: "recoverable"; readonly pinnedExtensions?: ChildExtensionSnapshot };
async function prepareRequest(ctx: ExtensionToolContext, prepare: ChildPreparation, task: Task, request: ActivityRequest, signal: AbortSignal, policy: PreparationPolicy) {
  const ordinary = policy.mode === "ordinary";
  const { options, tools, toolFree, fork, delegation } = await prepare(task, true, request.sequence,
    ordinary ? "fork" : "fresh", ordinary ? true : policy.pinnedExtensions ?? false);
  signal.throwIfAborted();
  if (!ordinary && delegation) throw new Error("Recoverable workflows and replay do not support nested delegation.");
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ version: 1, agent: task.agent, options, tools, ...(delegation && { delegation }), ...(fork && { fork }), ...(task.instance !== undefined && { instance: task.instance }), phase: request.phase, parentCwd: ctx.cwd, outputSchema: task.schema, ...(task.state && { state: true }) })).digest("hex");
  return { options, tools, toolFree: toolFree && !task.state && task.instance === undefined, fork, fingerprint, delegation };
}

type PreparedReplay = ReadonlyMap<ActivityRequest, Awaited<ReturnType<typeof prepareRequest>>>;

function resultValidator(task: Task) {
  const validator = task.schema && compileStructuredOutput(task.schema);
  return validator ? (value: unknown) => {
    if (Buffer.byteLength(workflowJson(value, true)) > STRUCTURED_VALUE_BYTES) throw new Error("Structured output exceeds 48 KiB.");
    validator.validate({ value });
  } : undefined;
}

type EditedIdentity = { readonly key: string; readonly fingerprint: string };
type EditedCheckpoint = EditedIdentity & { readonly payload: string; readonly group?: number };
export interface ParallelAgentPlan {
  readonly checkpoints: readonly EditedCheckpoint[];
  readonly failedGroup: number;
}

function parallelPreparation(options: Awaited<ReturnType<typeof prepareRequest>>, task: Task) {
  if (!options.toolFree || options.fork || options.options.inheritProjectContext || options.options.inheritSkills) {
    throw new Error(`Parallel relaunch requires fresh tool-free agents; ${task.key} does not qualify.`);
  }
  return options;
}

async function prepareGroup(ctx: ExtensionToolContext, prepare: ChildPreparation, request: ActivityRequest,
  previous: readonly EditedCheckpoint[] | undefined, signal: AbortSignal, pinnedExtensions?: ChildExtensionSnapshot) {
  const tasks = [];
  const keys = new Set<string>();
  for (const item of readGroup(request)) {
    const task = readTask(item.input);
    if (keys.has(task.key)) throw new Error(`Workflow agent ${task.key} was already submitted.`);
    keys.add(task.key);
    const prepared = parallelPreparation(await prepareRequest(ctx, prepare, task, item, signal, { mode: "recoverable", pinnedExtensions }), task);
    const validate = resultValidator(task);
    tasks.push({ item, task, prepared, validate });
  }
  const priorByKey = new Map(previous?.map((prior) => [prior.key, prior]));
  if (previous && (tasks.length !== previous.length || tasks.some(({ task, prepared }) =>
      prepared.fingerprint !== priorByKey.get(task.key)?.fingerprint))) {
    throw new Error(`Agent group ${request.sequence} changed since the original run; relaunch refused.`);
  }
  return tasks.map((item) => {
    const prior = priorByKey.get(item.task.key);
    const outcome = prior && JSON.parse(prior.payload);
    const cached = outcome?.status === "completed" ? prior : undefined;
    if (cached) item.validate?.(outcome.value);
    return { ...item, cached, outcome };
  });
}

/** No effects during preview. Stop at the failed group; later inputs require its new results. */
export async function previewParallelRelaunch(pi: ExtensionAPI, ctx: ExtensionToolContext,
  workflow: import("./script.ts").CompiledWorkflow, input: unknown, plan: ParallelAgentPlan, signal: AbortSignal, pinnedExtensions?: ChildExtensionSnapshot,
): Promise<void> {
  const prepare = await loadChildPreparation(pi, ctx, signal, true);
  const boundary = new AbortController();
  let reached = false;
  let invalid: unknown;
  const seen = new Set<string>();
  await workflow.run(input, {
    signal: AbortSignal.any([signal, boundary.signal]),
    dispatch: () => { throw new Error("Parallel relaunch does not dispatch direct Pi activities."); },
    async dispatchAgent(request, activitySignal) {
      try {
        const previous = plan.checkpoints.filter(({ group }) => group === request.sequence);
        const tasks = await prepareGroup(ctx, prepare, request, previous, activitySignal, pinnedExtensions);
        for (const { task } of tasks) {
          if (seen.has(task.key)) throw new Error(`Workflow agent ${task.key} was already submitted.`);
          seen.add(task.key);
        }
        if (request.sequence < plan.failedGroup) return tasks.map(({ outcome }) => outcome);
        reached = request.sequence === plan.failedGroup;
      } catch (error) { invalid ??= error; }
      boundary.abort();
      throw boundary.signal.reason;
    },
  });
  signal.throwIfAborted();
  if (invalid) throw invalid;
  if (!reached) throw new Error("The workflow did not reach the recorded failed group during preview.");
}
export interface EditedAgentPlan {
  readonly prefix: readonly EditedCheckpoint[];
  readonly next?: EditedIdentity;
}

/** Execute just the deterministic prefix in the isolated worker; never dispatch tools or start children. */
export async function previewEditedAgents(pi: ExtensionAPI, ctx: ExtensionToolContext,
  workflow: import("./script.ts").CompiledWorkflow, input: unknown, previous: readonly EditedCheckpoint[], signal: AbortSignal, pinnedExtensions?: ChildExtensionSnapshot,
): Promise<EditedAgentPlan> {
  const preparation = await loadChildPreparation(pi, ctx, signal, true);
  const boundary = new AbortController();
  const prefix: EditedCheckpoint[] = [];
  const keys = new Set<string>();
  let next: EditedIdentity | undefined;
  let invalid: unknown;
  const result = await workflow.run(input, {
    signal: AbortSignal.any([signal, boundary.signal]),
    dispatch: () => { throw new Error("Edited reruns do not dispatch direct Pi activities."); },
    dispatchAgent: async (request, activitySignal) => {
      try {
        const item = withTask(request, workflowTasks(request.input, 1)[0]);
        const task = readTask(item.input);
        if (keys.has(task.key)) throw new Error(`Workflow agent ${task.key} was already submitted.`);
        keys.add(task.key);
        const { toolFree, fork, options, fingerprint } = await prepareRequest(ctx, preparation, task, item, activitySignal, { mode: "recoverable", pinnedExtensions });
        if (fork || options.inheritProjectContext || options.inheritSkills) throw new Error("Edited reruns require fresh agent context without inherited project files or skills.");
        if (!toolFree) throw new Error(`Edited reruns require tool-free agents; ${task.key} has tool grants.`);
        const validate = resultValidator(task);
        const prior = previous[prefix.length];
        const outcome = prior && JSON.parse(prior.payload);
        if (prior?.key === task.key && prior.fingerprint === fingerprint && outcome.status === "completed") {
          validate?.(outcome.value);
          prefix.push(prior);
          return [outcome];
        }
        next = Object.freeze({ key: task.key, fingerprint });
      } catch (error) { invalid = error; }
      // Abort rather than returning a fabricated outcome the guest could branch on.
      boundary.abort();
      throw boundary.signal.reason;
    },
  });
  signal.throwIfAborted();
  if (invalid) throw invalid;
  if (!next && result.status !== "completed") throw result.status === "failed" ? result.error : new Error("Edited rerun preview was interrupted.");
  return Object.freeze({ prefix: Object.freeze(prefix), next });
}

/** Check every approved replay request before allowing any child to start. */
export async function prepareWorkflowAgentReplay(
  pi: ExtensionAPI, ctx: ExtensionToolContext,
  requests: readonly { request: ActivityRequest; key: string; fingerprint: string }[], signal: AbortSignal, pinnedExtensions?: ChildExtensionSnapshot,
): Promise<PreparedReplay> {
  const prepare = await loadChildPreparation(pi, ctx, signal);
  const prepared = new Map();
  for (const { request, key, fingerprint } of requests) {
    const task = readTask(request.input);
    if (task.instance) throw new Error("Selective replay cannot use a named subagent instance.");
    if (task.schema) compileStructuredOutput(task.schema);
    const result = await prepareRequest(ctx, prepare, task, request, signal, { mode: "recoverable", pinnedExtensions });
    if (result.fork || result.options.inheritProjectContext || result.options.inheritSkills) throw new Error('Workflow replay requires context: "fresh" without inherited project files or skills.');
    if (result.fingerprint !== fingerprint || task.key !== key) throw new Error(`Agent definition, model, directory or tool grants changed for ${key}; replay refused.`);
    prepared.set(request, result);
  }
  return prepared;
}

/** One attached queue per workflow. Only caller-session requests reach the nested dispatcher. */
export function createWorkflowAgents(
  pi: ExtensionAPI, ctx: ExtensionToolContext, run: RunSubagent, journal: JournalRun | undefined, signal: AbortSignal, allowed: boolean,
  observe?: (view: WorkflowAgentView) => void, pause?: WorkflowPause, replay?: PreparedReplay,
  onActivity?: (key: string, attempt: number, activity: SubagentActivity) => void,
  onInspection?: (key: string, attempt: number | undefined, patch: AgentInspection) => void,
  edited?: { readonly toolFree: true; readonly plan?: EditedAgentPlan },
  parallel?: { readonly plan?: ParallelAgentPlan },
  isolated = false, state?: WorkflowState,
  onProgress?: (key: string, attempt: number, progress: ChildProgress) => void,
  pinnedExtensions?: ChildExtensionSnapshot,
) {
  const policy: PreparationPolicy = journal?.recoverable || replay || edited
    ? { mode: "recoverable", pinnedExtensions } : { mode: "ordinary" };
  const inspect = (key: string, attempt: number | undefined, patch: AgentInspection) => {
    try { onInspection?.(key, attempt, patch); } catch { /* Inspection is advisory. */ }
  };
  const report = (view: WorkflowAgentView) => {
    try { observe?.(view); } catch { /* Inspection must not change workflow execution. */ }
  };
  let preparation: ReturnType<typeof loadChildPreparation> | undefined;
  const forkHandoff = createForkHandoff(ctx, signal);
  if (!allowed && journal?.recordedAgents.length) throw new Error("Workflow agent checkpoint has no matching grant.");
  const scheduler = createWorkflowAgentScheduler({
    recorded: journal?.recordedAgents,
    recoverInterrupted: journal?.resumed,
    commit: (record) => journal?.commitAgent(record),
    beforeNewAgent: journal?.beforeNewAgent,
    signal,
    pause,
  });
  const attempts = new Map<string, { attempt: number; startedAt: number; phase?: string }>();
  let preparationOrder: Promise<unknown> = Promise.resolve();
  const submitted = new Set<string>();
  let taskSequence = 0;
  let nestedLaunches = 0;
  const nestedBudget = createNestedBudget(WORKFLOW_AGENT_LIMIT, WORKFLOW_AGENT_CONCURRENCY, () => {
    if (submitted.size + nestedLaunches >= WORKFLOW_AGENT_LIMIT) return false;
    nestedLaunches++;
    return true;
  });
  let activityLifetime: AbortSignal | undefined;
  let editPosition = 0;
  let editFailure: unknown;
  const stop = () => { void scheduler.close(); };
  const recordedKeys = parallel ? new Set(journal?.recordedAgents.map(({ key }) => key)) : undefined;
  let groupFailure: unknown;
  let reachedFailedGroup = false;
  async function dispatchOne(request: ActivityRequest, activitySignal: AbortSignal,
    group?: number, approved?: Awaited<ReturnType<typeof prepareRequest>>, cached?: EditedCheckpoint) {
      activitySignal.throwIfAborted();
      if (!allowed) throw new Error('Declare "subagent" in meta.tools before running workflow agents.');
      const task = readTask(request.input);
      if (task.instance !== undefined) {
        if (replay || edited || parallel) throw new Error("Named subagent instances are not supported in selective replay, edited reruns or agent groups.");
        if (!journal?.id) throw new Error("Named subagent instances require workspace workflow recording.");
      }
      if (task.state && !state) throw new Error('Agent state access requires the workflow_state grant.');
      const validate = resultValidator(task);
      const replayInput = journal?.capturesAgentInputs ? workflowJson({ input: request.input, phase: request.phase, sequence: request.sequence }) : undefined;
      if (submitted.has(task.key)) throw new Error(`Workflow agent ${task.key} was already submitted.`);
      if (submitted.size + nestedLaunches >= WORKFLOW_AGENT_LIMIT) throw new Error(`Workflow agent run limit (${WORKFLOW_AGENT_LIMIT}) reached.`);
      submitted.add(task.key);
      const phase = agentPhase(request.phase);
      report({ key: task.key, status: "queued", phase });
      if (onInspection) inspect(task.key, undefined, { prompt: inspectionText(task.task) });
      let startedAt: number | undefined;
      let attempt: number | undefined;
      let stallRestarted: true | undefined;
      let admitted = false;
      let ticket: InstanceTicket | undefined;
      if (!activityLifetime) {
        activityLifetime = activitySignal;
        activityLifetime.addEventListener("abort", stop, { once: true });
      }
      // Serialize only discovery/preparation so admission order does not depend on filesystem timing.
      const prepared = preparationOrder.then(async () => {
        activitySignal.throwIfAborted();
        const snapshot = approved ?? replay?.get(request);
        if (replay && !snapshot) throw new Error("Replay request was not approved.");
        const { options, tools, toolFree, fork, fingerprint, delegation } = snapshot ?? await prepareRequest(ctx,
          await (preparation ??= loadChildPreparation(pi, ctx, signal, isolated)), task, request, activitySignal, policy);
        if ((fork || options.inheritProjectContext || options.inheritSkills) && policy.mode === "recoverable") {
          throw new Error('Recoverable workflow agents require context: "fresh" without inherited project files or skills.');
        }
        if (edited) {
          try {
            if (editFailure) throw editFailure;
            if (!toolFree) throw new Error(`Edited reruns require tool-free agents; ${task.key} has tool grants.`);
            if (edited.plan) {
              const { prefix, next } = edited.plan;
              const cached = prefix[editPosition];
              const expected = cached ?? (editPosition === prefix.length ? next : undefined);
              if ((expected && (expected.key !== task.key || expected.fingerprint !== fingerprint)) || (!expected && !next)) {
                throw new Error("The edited workflow diverged from its approved preview; no further agents were launched.");
              }
              editPosition++;
              if (cached) {
                const outcome = JSON.parse(cached.payload);
                validate?.(outcome.value);
                journal!.commitAgent({ kind: "reuse", key: task.key, fingerprint, attempt: 1, toolFree: true, phase, payload: cached.payload });
                return { outcome };
              }
            }
          } catch (error) { editFailure = error; throw error; }
        }
        if (cached) {
          const outcome = JSON.parse(cached.payload);
          validate?.(outcome.value);
          journal!.commitAgent({ kind: "reuse", key: task.key, fingerprint, attempt: 1, group, toolFree: true, phase, payload: cached.payload });
          return { outcome };
        }
        if (task.instance !== undefined) ticket = await queueInstance(ctx.cwd, task.instance, activitySignal);
        admitted = true;
        const outcome = scheduler.submit({ key: task.key, fingerprint, replayInput, phase, group, ...(toolFree && { toolFree: true }) }, async (attemptSignal, number) => {
          const combined = AbortSignal.any([activitySignal, attemptSignal]);
          if (combined.aborted) return { status: "cancelled" };
          let named: ReturnType<InstanceTicket["open"]> | undefined;
          if (ticket) {
            try { named = ticket.open({ agent: task.agent, cwd: options.cwd, profile: profileIdentity(options, tools, delegation, false, ctx.cwd) }); }
            catch (error) { return { status: "failed", message: error instanceof Error ? error.message : "Could not open the named subagent instance." }; }
          }
          const release = await nestedBudget.holdRoot(combined);
          try {
            if (pause?.paused) await pause.wait(combined);
            startedAt = Date.now();
            attempt = number;
            stallRestarted = undefined;
            attempts.set(task.key, { attempt, startedAt, phase });
            report({ key: task.key, status: "running", attempt, startedAt, phase });
            const recentTools: string[] = [];
            inspect(task.key, number, { tools: [] });
            const dispatch = (name: string, args: unknown, nestedSignal: AbortSignal) => ctx.executeTool(name, args, { signal: nestedSignal });
            const parentTools: ParentTool[] = tools.map((tool) => ({ ...tool, invoke: (args: unknown, nestedSignal: AbortSignal) => dispatch(tool.name, args, nestedSignal) }));
            if (task.state && state) parentTools.push(createWorkflowStateTool(state, task.key, number, combined));
            const parentContext = fork && (!named || named.fresh) ? await forkHandoff() : undefined;
            if (combined.aborted) return { status: "cancelled" };
            const recording = journal?.recording?.(task.key);
            if (named && !recording) return { status: "failed", message: "Could not allocate workspace recording for the named subagent instance." };
            const childOptions = { ...options, recording: named ? named.begin(journal!.id, recording!) : recording, ...(parentContext && { parentContext }), ...(task.schema && { outputSchema: task.schema }),
              ...(onInspection && { onToolStart(name: string) {
                if (combined.aborted) return;
                recentTools.push(name);
                if (recentTools.length > 8) recentTools.shift();
                inspect(task.key, number, { tools: [...recentTools] });
              } }),
              onStallRestart() {
                if (combined.aborted) return;
                stallRestarted = true;
                report({ key: task.key, status: "running", attempt: number, startedAt, phase, stallRestarted });
              },
              ...(onProgress && { onProgress(progress: ChildProgress) {
                if (!combined.aborted) {
                  try { onProgress(task.key, number, progress); } catch { /* Progress is advisory. */ }
                }
              } }),
              ...(onActivity && { onActivity(activity: SubagentActivity) {
                if (!combined.aborted) {
                  try { onActivity(task.key, number, activity); } catch { /* Inspection is advisory. */ }
                }
              } }),
            };
            let result;
            try {
              result = delegation
                ? await runChildTree(run, childOptions, parentTools, combined, await preparation!, delegation, nestedBudget, dispatch,
                  true, pause && ((signal) => pause.wait(signal)))
                : await run({ ...childOptions, parentTools, signal: combined });
              if (named && result.status !== "unknown") settleInstanceRecording(named, recording!);
            } catch (error) {
              if (named) return { status: "unknown" };
              throw error;
            }
            if (result.status === "completed") {
              if (!validate) return { status: "completed", value: result.text };
              try { validate(result.value); }
              catch (error) { return { status: "failed", message: error instanceof Error ? error.message : "Invalid structured output." }; }
              return { status: "completed", value: result.value };
            }
            if (result.status === "cancelled" || result.status === "unknown") return { status: result.status };
            return { status: "failed", message: result.text };
          } finally { release(); }
        }, validate, ticket && { instance: task.instance!, ready: ticket.ready });
        void outcome.catch(() => {});
        return { outcome };
      });
      preparationOrder = prepared.catch(() => {});
      try {
        const outcome = await (await prepared).outcome;
        report({ key: task.key, status: outcome.status, attempt, startedAt, phase, stallRestarted, finishedAt: Date.now(),
          ...(startedAt === undefined && (!ticket || journal?.recordedAgents.some(({ key }) => key === task.key))
            && ["completed", "failed"].includes(outcome.status) && { reused: true }),
          ...(outcome.status === "failed" && { diagnostic: classifyAgentFailure(outcome.message) }),
          ...(outcome.status === "unknown" && { diagnostic: "unknown" }),
        });
        if (onInspection && outcome.status === "completed") inspect(task.key, attempt, { result: inspectionResult(outcome.value) });
        return outcome;
      } catch (error) {
        if (edited) editFailure ??= error;
        const status = startedAt !== undefined ? "unknown" : activitySignal.aborted ? "cancelled" : "failed";
        report({ key: task.key, status, attempt, startedAt, phase, stallRestarted, finishedAt: Date.now(),
          ...(status !== "cancelled" && { diagnostic: status === "unknown" ? "unknown" : admitted ? "scheduling" : "preparation" }),
        });
        throw error;
      } finally {
        attempts.delete(task.key);
        ticket?.close();
      }
  }
  return {
    canControl: (key: string, attempt: number, action: AgentControl) => !parallel && (!state || action !== "restart") && scheduler.canControl(key, attempt, action),
    control(key: string, attempt: number, action: AgentControl) {
      if (parallel || (state && action === "restart") || !scheduler.control(key, attempt, action)) return false;
      report({ key, status: action === "stop" ? "stopping" : "restarting", ...attempts.get(key) });
      return true;
    },
    replay: dispatchOne,
    async dispatch(request: ActivityRequest, activitySignal: AbortSignal) {
      if (!parallel) {
        const items = workflowTasks(request.input, edited ? 1 : undefined);
        const keys = new Set<string>();
        for (const input of items) {
          const { key } = readTask(input);
          if (submitted.has(key) || keys.has(key)) throw new Error(`Workflow agent ${key} was already submitted.`);
          keys.add(key);
        }
        if (submitted.size + nestedLaunches + keys.size > WORKFLOW_AGENT_LIMIT) {
          throw new Error(`Workflow agent run limit (${WORKFLOW_AGENT_LIMIT}) reached.`);
        }
        const settled = await Promise.allSettled(items.map((input) => dispatchOne(withTask(request, input, ++taskSequence), activitySignal)));
        return settled.map((result) => {
          if (result.status === "rejected") throw result.reason;
          return result.value;
        });
      }
      if (groupFailure) throw groupFailure;
      try {
        if (!allowed || !journal?.recoverable) throw new Error("Parallel relaunch requires a recoverable agent-only workflow.");
        const plan = parallel.plan;
        const previous = plan && request.sequence <= plan.failedGroup
          ? plan.checkpoints.filter(({ group }) => group === request.sequence) : undefined;
        const prepared = await prepareGroup(ctx, await (preparation ??= loadChildPreparation(pi, ctx, signal, true)), request, previous, activitySignal, pinnedExtensions);
        if (prepared.some(({ task }) => submitted.has(task.key)) || submitted.size + prepared.length > WORKFLOW_AGENT_LIMIT) {
          throw new Error("Agent group contains an already submitted key or exceeds the workflow agent limit.");
        }
        if (plan && request.sequence === plan.failedGroup) reachedFailedGroup = true;
        const launch = (entry: typeof prepared[number]) => dispatchOne(entry.item, activitySignal, request.sequence, entry.prepared,
          recordedKeys!.has(entry.task.key) ? undefined : entry.cached);
        const calls = new Map<typeof prepared[number], ReturnType<typeof launch>>();
        for (const entry of prepared) if (recordedKeys!.has(entry.task.key)) calls.set(entry, launch(entry));
        const settled = await Promise.allSettled(prepared.map((entry) => calls.get(entry) ?? launch(entry)));
        const outcomes = settled.map((result) => {
          if (result.status === "rejected") throw result.reason;
          return result.value;
        });
        if (outcomes.some(({ status }) => status !== "completed")) {
          throw new Error(`Agent group ${request.sequence} did not complete. Inspect its agents in /workflow-runs.`);
        }
        return outcomes;
      } catch (error) { groupFailure = error; throw error; }
    },
    failure() {
      if (groupFailure) return groupFailure;
      if (parallel?.plan && !reachedFailedGroup) return new Error("The relaunch ended before matching its approved preview.");
      if (editFailure) return editFailure;
      if (edited?.plan && editPosition < edited.plan.prefix.length + Number(!!edited.plan.next)) {
        return new Error("The edited workflow ended before matching its approved preview.");
      }
      return scheduler.failure();
    },
    async close() {
      activityLifetime?.removeEventListener("abort", stop);
      await scheduler.close();
    },
  };
}
