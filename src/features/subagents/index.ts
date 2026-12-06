import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { matchesKey } from "@earendil-works/pi-tui";
import { toolCard, toolCardRows, type ToolCardRow } from "../../core/tool-cards.ts";
import { asRecord } from "../../core/jsonl.ts";
import { Type, type Static } from "typebox";
import { childOverridesSchema, validateRawChildOverrides } from "../../core/child-overrides.ts";
import { HUMAN_QUESTION_TOOL, TOOL_NAME, toolError } from "../../core/tool-bridge.ts";
import { discoverAgents } from "./agents.ts";
import { createForkHandoff } from "./context.ts";
import { workflowChildStorage } from "../../core/workspace-storage.ts";
import { listSubagentHistory, prepareContinuation, profileIdentity, startSubagentHistory } from "./history.ts";
import { registerSubagentRuns } from "./runs-panel.ts";
import { instanceName, queueInstance, settleInstanceRecording, type InstanceTicket } from "./instances.ts";
import { registerSubagentInventory } from "./inventory.ts";
import { createNestedBudget, runChildTree } from "./nesting.ts";
import { loadChildPreparation } from "./prepare.ts";
import { createRunner, type RunSubagent } from "./runner.ts";
import { invalidWaitTimeout, MAX_CONCURRENCY, registerSubagentBatches, waitTimeoutSchema, type CallerDispatch } from "./supervisor.ts";
const MAX_BATCH_SIZE = 8;
const taskProperties = {
  agent: Type.String({ pattern: TOOL_NAME.source, description: "Exact configured agent profile name from list_agents, not a filename, instance name, or child ID." }),
  task: Type.String({ minLength: 1, maxLength: 32_000, description: "The task's goal, relevant context, constraints, and expected result. Put one-off instructions here; this does not change the agent profile." }),
  cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4_096, description: "Child working directory, absolute or relative to the caller. Native tools run in this directory." })),
  context: Type.Optional(Type.Union([Type.Literal("fresh"), Type.Literal("fork")], {
    description: 'Override the agent’s defaultContext. "fork" summarizes recent parent conversation; "fresh" shares none.'
  })),
  overrides: Type.Optional({ ...childOverridesSchema, description: "Optional settings patch for this task. Omit to use the configured profile; locked profiles reject even an empty object. Use skill or skills, never both." }),
  instance: Type.Optional(Type.String({ pattern: instanceName.source, description: "Optional workspace-local name that saves and reuses one Pi conversation across tasks. Omit for an independent conversation." })),
};
const taskSchema = Type.Object(taskProperties, { additionalProperties: false });
const basicParameters = Type.Object({ agent: taskProperties.agent, task: taskProperties.task }, { additionalProperties: false });
const parameters = Type.Object({
  agent: Type.Optional(taskProperties.agent),
  task: Type.Optional(taskProperties.task),
  cwd: taskProperties.cwd,
  context: taskProperties.context,
  overrides: taskProperties.overrides,
  instance: taskProperties.instance,
  timeoutMs: waitTimeoutSchema,
  continueFrom: Type.Optional(Type.String({ minLength: 36, maxLength: 36, description: "Recorded standalone child ID (historyId from a result or id from subagent_history). Single task only; use the same agent, and omit instance and fork context. Not a workflow run ID or subagent_wait run ID." })),
  attachedOnly: Type.Optional(Type.Boolean({ description: "Require final results in this call; reject wait limits and agents granted ask_supervisor." })),
  tasks: Type.Optional(Type.Array(taskSchema, {
    minItems: 1, maxItems: MAX_BATCH_SIZE, description: `Run up to ${MAX_BATCH_SIZE} standalone tasks instead of supplying any top-level task fields. Each item requires agent and task; omit unused options. At most ${MAX_CONCURRENCY} children run at once.`,
  })),
}, { additionalProperties: false });

type Task = Static<typeof taskSchema>;
type Batch = { parallel: boolean; tasks: Task[] };

function readBatch(input: Static<typeof parameters>): Batch | undefined {
  const { agent, task, tasks, cwd, context, overrides, instance } = input;
  const parallel = tasks !== undefined;
  if (parallel && (agent !== undefined || task !== undefined || cwd !== undefined || context !== undefined || overrides !== undefined || instance !== undefined)) return;
  const items = parallel ? tasks : [{ agent, task, cwd, context, overrides, instance }];
  if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH_SIZE || !items.every((item): item is Task =>
    item && typeof item.agent === "string" && TOOL_NAME.test(item.agent) && typeof item.task === "string" && item.task.length <= 32_000 && !!item.task.trim()
    && (item.cwd === undefined || (typeof item.cwd === "string" && item.cwd.length <= 4_096 && !!item.cwd.trim() && !/[\x00-\x1f\x7f]/.test(item.cwd)))
    && (item.context === undefined || item.context === "fresh" || item.context === "fork")
    && (item.instance === undefined || (typeof item.instance === "string" && instanceName.test(item.instance))))) return;
  return { parallel, tasks: items };
}

export function registerSubagents(pi: ExtensionAPI, run: RunSubagent = createRunner(), directProgress?: (rows: readonly ToolCardRow[] | undefined) => void): void {
  const batches = registerSubagentBatches(pi);
  registerSubagentRuns(pi, batches.liveStandalone);
  registerSubagentInventory(pi);
  let stopped = false;
  let active: { abort: AbortController; done: Promise<void> } | undefined;
  pi.on("session_shutdown", async () => {
    stopped = true;
    const run = active;
    run?.abort.abort();
    await Promise.all([run?.done, batches.shutdown()]);
  });
  pi.registerTool({
    name: "list_agents",
    label: "List subagents",
    ...toolCard("Subagent profiles"),
    description: "List available standalone subagents and their requested tools. Does not start a subagent.",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_id, _args, _signal, _update, ctx) {
      const { agents, errors } = await discoverAgents(ctx.cwd, ctx.isProjectTrusted());
      const available = agents.map(({ instructions: _instructions, configRoot: _root, ...profile }) => profile);
      const lines = available.map(({ name, description, tools, package: group, allowOverride, modelCategory }) => `${name}: ${description}${group ? ` [${group}]` : ""} (tools: ${tools === undefined ? "Pi defaults" : tools.join(", ") || "none"}${modelCategory ? `; model category: ${modelCategory}` : ""}${allowOverride === false ? "; overrides disabled" : ""})`);
      return {
        content: [{ type: "text", text: [...(lines.length ? lines : ["No subagents configured."]), ...errors].join("\n") }],
        details: { agents: available, errors },
      };
    },
  });
  pi.registerTool({
    name: "subagent_history", label: "Subagent history",
    ...toolCard("Subagent history"),
    description: "List the latest recorded standalone children in this workspace, without displaying their prompts or tool results.",
    parameters: Type.Object({}, { additionalProperties: false }),
    exposure: "model-only",
    async execute(_id, _input, _signal, _update, ctx) {
      const runs = listSubagentHistory(ctx);
      return { content: [{ type: "text", text: runs.map(({ id, agent, status, ...run }) => `${id} ${agent}${"instance" in run && run.instance ? ` [${run.instance}]` : ""}: ${status}`).join("\n") || "No recorded standalone subagents in this workspace." }], details: { runs } };
    },
  });
  async function launch(input: Static<typeof parameters>, signal: AbortSignal | undefined, onUpdate: AgentToolUpdateCallback | undefined,
    ctx: ExtensionContext & Partial<Pick<ExtensionToolContext, "tools">>, dispatch: CallerDispatch) {
      if (stopped || signal?.aborted) return toolError("Subagent cancelled.");
      if (active) return toolError("Another attached subagent call is already running.");
      if (batches.active) return toolError("A subagent run is still open. Use subagent_wait to find, collect, or cancel it first.");
      const { timeoutMs, attachedOnly, continueFrom } = input;
      if (attachedOnly && timeoutMs !== undefined) return toolError("Attached-only subagent calls cannot set a wait limit.");
      if (invalidWaitTimeout(timeoutMs)) return toolError("timeoutMs must be a positive integer within the supported wait range.");
      if (timeoutMs !== undefined && !pi.getActiveTools().includes("subagent_wait")) return toolError("Enable subagent_wait in the parent before setting a wait limit.");
      const batch = readBatch(input);
      if (!batch) return toolError(`Provide agent and a non-blank task, or 1–${MAX_BATCH_SIZE} entries in tasks, not both. Set cwd, context, overrides and instance on individual tasks.`);
      const hasInstances = batch.tasks.some(({ instance }) => instance !== undefined);
      const workflow = workflowChildStorage.getStore();
      if (hasInstances && workflow && !workflow.id) return toolError("Named subagent instances require workspace workflow recording.");
      if (continueFrom !== undefined && (attachedOnly || workflow || batch.parallel || hasInstances || batch.tasks[0]?.context === "fork")) {
        return toolError("Continue one recorded child with a new task, without instance or new fork context.");
      }
      const abort = new AbortController();
      const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
      const done = Promise.withResolvers<void>();
      active = { abort, done: done.promise };
      const tickets: (InstanceTicket | undefined)[] = [];
      let ownedByBatch = false;
      try {
        let source: ReturnType<typeof prepareContinuation> | undefined;
        if (continueFrom !== undefined) {
          try { source = prepareContinuation(ctx, continueFrom); }
          catch (error) { return toolError(error instanceof Error ? error.message : "Could not read subagent history."); }
        }
        const prepare = await loadChildPreparation(pi, ctx, combined);
        const prepared: Awaited<ReturnType<typeof prepare>>[] = [];
        for (const task of batch.tasks) {
          try { prepared.push(await prepare(source ? { ...task, cwd: task.cwd ?? source.entry.cwd, context: "fresh" } : task, attachedOnly === true, prepared.length + 1)); }
          catch (error) { return toolError(combined.aborted ? "Subagent cancelled." : error instanceof Error ? error.message : "Could not prepare the subagent."); }
        }
        const profiles = prepared.map(({ agent, options, tools, delegation, supervised, toolFree }, index) => ({
          agent, cwd: options.cwd, profile: profileIdentity(options, tools, delegation, supervised, ctx.cwd),
          pure: toolFree && !options.inheritProjectContext && !delegation && !supervised,
          instance: batch.tasks[index].instance,
        }));
        const sameName = new Map<string, string>();
        for (const { instance, profile } of profiles) if (instance !== undefined) {
          if (sameName.has(instance) && sameName.get(instance) !== profile) return toolError(`All tasks for instance ${instance} must use the same agent settings and working directory.`);
          sameName.set(instance, profile);
        }
        if (source && (source.entry.agent !== profiles[0]?.agent || source.entry.profile !== profiles[0]?.profile
          || source.entry.cwd !== profiles[0]?.cwd || source.entry.pure !== profiles[0]?.pure)) {
          return toolError("Subagent settings changed since recording. Start a fresh task rather than continuing the transcript.");
        }
        let handoff: ReturnType<typeof createForkHandoff> | undefined;
        if (prepared.some(({ fork }, i) => fork && !profiles[i].instance)) {
          try {
            const summary = await (handoff ??= createForkHandoff(ctx, combined))();
            for (const [index, { fork, options }] of prepared.entries()) if (fork && summary && !profiles[index].instance) options.parentContext = summary;
          } catch {
            return toolError("Subagent cancelled.");
          }
          if (combined.aborted) return toolError("Subagent cancelled.");
        }
        const publish: AgentToolUpdateCallback | undefined = onUpdate || workflow?.onProgress ? (update) => {
          try { workflow?.onProgress?.(toolCardRows(asRecord(update.details)?.tasks)); } catch { /* Presentation is advisory. */ }
          try { onUpdate?.(update); } catch { /* Presentation is advisory. */ }
        } : undefined;
        publish?.({
          content: [{ type: "text", text: batch.parallel ? `Starting a batch of ${prepared.length} subagent tasks (up to ${MAX_CONCURRENCY} at once)…` : `Starting ${prepared[0].agent}…` }],
          details: { status: "running", tasks: profiles.map(({ agent, instance }) => ({ agent, instance, status: "queued" })) },
        });
        const budget = createNestedBudget(MAX_BATCH_SIZE - prepared.length, MAX_CONCURRENCY);
        for (const { instance } of profiles) tickets.push(instance === undefined ? undefined : await queueInstance(ctx.cwd, instance, combined));
        combined.throwIfAborted();
        const history = profiles.map((profile) => workflow
          ? { recording: workflow.recording?.(), id: undefined, settle: undefined }
          : startSubagentHistory(ctx.cwd, profile, source));
        if (history.some(({ recording }) => !recording)) return toolError("Could not allocate workspace storage for the subagent.");
        // The batch owns all tickets from here, including during wait timeouts.
        ownedByBatch = true;
        return await batches.start(batch.parallel, prepared.map(({ agent, supervised, tools, options, delegation, fork }, index) => {
          const item = history[index];
          const ticket = tickets[index];
          let named: ReturnType<InstanceTicket["open"]> | undefined;
          let began = false;
          return {
            agent, supervised, tools, instance: profiles[index].instance,
            historyId: item.id, ready: ticket?.ready, release: ticket?.close,
            record(result) {
              if (workflow && began && result.status !== "unknown") {
                settleInstanceRecording(named!, item.recording!);
              } else {
                const snapshot = began && result.status !== "unknown" ? named!.capture() : undefined;
                item.settle?.(result, snapshot);
                if (began && result.status !== "unknown") named!.commit();
              }
            },
            async launch(parentTools, signal, dispatch, forkForAttachedCaller, onModel, onProgress) {
              let parentContext = options.parentContext;
              if (ticket) {
                try { named = ticket.open(profiles[index]); }
                catch (error) { return { status: "failed", text: error instanceof Error ? error.message : "Could not open the instance." }; }
                if (named.fresh && fork) parentContext = await forkForAttachedCaller?.(signal);
              }
              const release = await budget.holdRoot(signal);
              try {
                signal.throwIfAborted();
                const recording = named ? named.begin((workflow?.id ?? item.id)!, item.recording!) : item.recording;
                began = named !== undefined;
                try {
                  return await runChildTree(run, { ...options, parentContext, recording, onModel, onProgress }, parentTools, signal, prepare, delegation, budget, dispatch);
                } catch (error) {
                  if (!began) throw error;
                  return { status: "unknown", text: "Could not confirm the named subagent’s outcome. Check its transcript and effects before continuing." };
                }
              } finally { release(); }
            },
          };
        }), dispatch, combined, timeoutMs,
        (batchSignal) => (handoff ??= createForkHandoff(ctx, batchSignal))(), publish, workflow ? undefined : ctx.cwd);
      } catch (error) {
        return toolError(combined.aborted ? "Subagent cancelled." : hasInstances && error instanceof Error ? error.message : "Could not prepare or run the subagent.");
      } finally {
        if (!ownedByBatch) for (const ticket of tickets) try { ticket?.close(); } catch { /* Keep closing other tickets. */ }
        active = undefined;
        done.resolve();
      }
  }

  const dispatchFrom = (ctx: ExtensionToolContext): CallerDispatch => (name, args, signal) => ctx.executeTool(name, args, { signal });
  pi.registerTool({
    name: "subagent_run", label: "Run subagent",
    description: "Delegate a focused investigation, implementation task, or review to one configured subagent. Find a matching profile with list_agents. Give the child a clear deliverable in task; its profile stays unchanged.",
    promptSnippet: "Delegate a focused task to one configured subagent",
    promptGuidelines: [
      "Use subagent_run when a focused handoff would save time or improve the result, such as an independent investigation or a fresh review. Give it the goal and constraints, then verify and integrate its result.",
    ],
    parameters: basicParameters,
    ...toolCard("Subagent", ({ agent }) => typeof agent === "string" ? agent : undefined),
    async execute(_id, { agent, task }, signal, onUpdate, ctx) {
      return launch({ agent, task }, signal, onUpdate, ctx, dispatchFrom(ctx));
    },
  });
  pi.registerTool({
    name: "subagent",
    label: "Subagent (advanced)",
    exposure: "codemode",
    description: "Run independent tasks as a parallel batch, or delegate with per-call settings, a named instance, transcript continuation, or launch options. Use subagent_run for one task with the configured profile and no options.",
    parameters,
    ...toolCard("Subagent", ({ agent, tasks }) => Array.isArray(tasks) ? `${tasks.length} tasks` : typeof agent === "string" ? agent : undefined),
    prepareArguments(input) {
      try { validateRawChildOverrides(input); }
      catch (error) { throw new Error(`${error instanceof Error ? error.message : "Invalid overrides."} For a normal launch use subagent_run with only agent and task.`); }
      const raw = input as Static<typeof parameters> | undefined;
      for (const task of [raw, ...(Array.isArray(raw?.tasks) ? raw.tasks : [])]) {
        if (task?.instance !== undefined && (typeof task.instance !== "string" || !instanceName.test(task.instance))) throw new Error("Invalid named subagent instance.");
      }
      return input as Static<typeof parameters>;
    },
    async execute(_id, input, signal, onUpdate, ctx) {
      return launch(input, signal, onUpdate, ctx, dispatchFrom(ctx));
    },
  });
  pi.registerCommand("subagents", {
    description: "Choose a configured subagent and give it a fresh task without a parent model call",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui" || !ctx.hasUI || !ctx.isIdle() || stopped || active || batches.active) {
        ctx.ui.notify("Open /subagents while Pi is idle with no open subagent run.", "warning");
        return;
      }
      const { agents, errors } = await discoverAgents(ctx.cwd, ctx.isProjectTrusted());
      // Commands cannot dispatch caller tools through Pi's regular tool hooks.
      const choices = agents.filter(({ tools }) => !tools?.some((tool) => tool === HUMAN_QUESTION_TOOL || tool === "ask_supervisor"));
      if (!choices.length) {
        ctx.ui.notify(errors.join("\n") || "No profiles available for direct launch. Profiles using Ask or Ask Supervisor require chat delegation.", "warning");
        return;
      }
      const agent = await ctx.ui.select("Run a subagent (fresh context)", choices.map(({ name }) => name));
      if (!agent || !choices.some(({ name }) => name === agent) || stopped) return;
      const task = await ctx.ui.editor(`Task for ${agent}`);
      if (!task?.trim() || !ctx.isIdle() || stopped) return;
      const abort = new AbortController();
      const unsubscribe = ctx.ui.onTerminalInput((data) => {
        if (!matchesKey(data, "escape")) return;
        abort.abort();
        return { consume: true };
      });
      const unavailable: CallerDispatch = async () => ({ result: toolError("Caller tools require chat delegation."), isError: true });
      const progress = (rows: readonly ToolCardRow[] | undefined) => {
        try { directProgress?.(rows); } catch { /* Presentation is advisory. */ }
      };
      try {
        ctx.ui.setStatus("factorio-subagents", `Running ${agent} (Esc to cancel)`);
        progress([]);
        const result = await launch({ agent, task, context: "fresh", attachedOnly: true }, abort.signal, (update) => {
          if (directProgress) progress(toolCardRows(asRecord(update.details)?.tasks));
          const model = update?.details?.tasks?.[0]?.model;
          if (model) ctx.ui.setStatus("factorio-subagents", `Running ${agent} · ${model} (Esc to cancel)`);
        }, ctx, unavailable);
        const text = result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
        ctx.ui.notify(`${agent}: ${text}`, result.isError ? "error" : "info");
      } finally {
        progress(undefined);
        unsubscribe();
        ctx.ui.setStatus("factorio-subagents", undefined);
      }
    },
  });
}
