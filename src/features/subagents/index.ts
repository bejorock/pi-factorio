import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { childOverridesSchema, validateRawChildOverrides } from "../../core/child-overrides.ts";
import { TOOL_NAME, toolError } from "../../core/tool-bridge.ts";
import { discoverAgents } from "./agents.ts";
import { createForkHandoff } from "./context.ts";
import { listSubagentHistory, prepareContinuation, profileIdentity, startSubagentHistory } from "./history.ts";
import { createNestedBudget, runChildTree } from "./nesting.ts";
import { loadChildPreparation } from "./prepare.ts";
import { createRunner, type RunSubagent } from "./runner.ts";
import { invalidWaitTimeout, MAX_CONCURRENCY, registerSubagentBatches, waitTimeoutSchema } from "./supervisor.ts";
const MAX_BATCH_SIZE = 8;
const taskProperties = {
  agent: Type.String({ pattern: TOOL_NAME.source }),
  task: Type.String({ minLength: 1, maxLength: 32_000, description: "Task and any specific context the child needs." }),
  cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4_096, description: "Child working directory, absolute or relative to the caller. Native tools run in this directory." })),
  context: Type.Optional(Type.Union([Type.Literal("fresh"), Type.Literal("fork")], {
    description: 'Override the agent’s defaultContext. "fork" summarizes recent parent conversation; "fresh" shares none.'
  })),
  overrides: Type.Optional(childOverridesSchema),
};
const taskSchema = Type.Object(taskProperties, { additionalProperties: false });
const parameters = Type.Object({
  agent: Type.Optional(taskProperties.agent),
  task: Type.Optional(taskProperties.task),
  cwd: taskProperties.cwd,
  context: taskProperties.context,
  overrides: taskProperties.overrides,
  timeoutMs: waitTimeoutSchema,
  record: Type.Optional(Type.Boolean({ description: "Keep a private transcript for each top-level child in this saved Pi session. The child prompt and tool results may be retained." })),
  continueFrom: Type.Optional(Type.String({ minLength: 36, maxLength: 36, description: "Recorded child ID to continue with a new task. Must match this session branch and the same agent settings." })),
  attachedOnly: Type.Optional(Type.Boolean({ description: "Require final results in this call; reject wait limits and agents granted ask_supervisor." })),
  tasks: Type.Optional(Type.Array(taskSchema, {
    minItems: 1, maxItems: MAX_BATCH_SIZE, description: `Run up to ${MAX_BATCH_SIZE} standalone tasks instead of supplying agent and task. At most ${MAX_CONCURRENCY} children run at once.`,
  })),
}, { additionalProperties: false });

type Task = Static<typeof taskSchema>;
type Batch = { parallel: boolean; tasks: Task[] };

function readBatch(input: Static<typeof parameters>): Batch | undefined {
  const { agent, task, tasks, cwd, context, overrides } = input;
  const parallel = tasks !== undefined;
  if (parallel && (agent !== undefined || task !== undefined || cwd !== undefined || context !== undefined || overrides !== undefined)) return;
  const items = parallel ? tasks : [{ agent, task, cwd, context, overrides }];
  if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH_SIZE || !items.every((item): item is Task =>
    item && typeof item.agent === "string" && TOOL_NAME.test(item.agent) && typeof item.task === "string" && item.task.length <= 32_000 && !!item.task.trim()
    && (item.cwd === undefined || (typeof item.cwd === "string" && item.cwd.length <= 4_096 && !!item.cwd.trim() && !/[\x00-\x1f\x7f]/.test(item.cwd)))
    && (item.context === undefined || item.context === "fresh" || item.context === "fork"))) return;
  return { parallel, tasks: items };
}

export function registerSubagents(pi: ExtensionAPI, run: RunSubagent = createRunner()): void {
  const batches = registerSubagentBatches(pi);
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
    description: "List the latest recorded standalone children on this Pi session branch, without displaying their prompts or tool results.",
    parameters: Type.Object({}, { additionalProperties: false }),
    exposure: "model-only",
    async execute(_id, _input, _signal, _update, ctx) {
      const runs = listSubagentHistory(ctx);
      return { content: [{ type: "text", text: runs.map(({ id, agent, status }) => `${id} ${agent}: ${status}`).join("\n") || "No recorded standalone subagents on this session branch." }], details: { runs } };
    },
  });
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Run one named subagent (agent and task) or a parallel batch (tasks). Agents granted ask_supervisor may pause for a reply instead of returning a final result. Only delegate when the user requests it. Use record or continueFrom only when the user requests transcript recording or continuation.",
    parameters,
    prepareArguments(input) {
      validateRawChildOverrides(input);
      return input as Static<typeof parameters>;
    },
    async execute(_id, input, signal, onUpdate, ctx) {
      if (stopped || signal?.aborted) return toolError("Subagent cancelled.");
      if (active) return toolError("Another attached subagent call is already running.");
      if (batches.active) return toolError("A subagent run is still open. Use subagent_wait to find, collect, or cancel it first.");
      const { timeoutMs, attachedOnly, record, continueFrom } = input;
      if (attachedOnly && timeoutMs !== undefined) return toolError("Attached-only subagent calls cannot set a wait limit.");
      if (invalidWaitTimeout(timeoutMs)) return toolError("timeoutMs must be a positive integer within the supported wait range.");
      if (timeoutMs !== undefined && !pi.getActiveTools().includes("subagent_wait")) return toolError("Enable subagent_wait in the parent before setting a wait limit.");
      const batch = readBatch(input);
      if (!batch) return toolError(`Provide agent and a non-blank task, or 1–${MAX_BATCH_SIZE} entries in tasks, not both. Use cwd, context and overrides only on individual tasks.`);
      const persistent = record === true || continueFrom !== undefined;
      if (persistent && attachedOnly) return toolError("Recording is only supported by the standalone subagent tool in the caller session.");
      if (persistent && !ctx.sessionManager?.getSessionFile()) return toolError("Subagent recording requires a saved Pi session.");
      if (continueFrom !== undefined && (batch.parallel || record === false || batch.tasks[0]?.context === "fork")) {
        return toolError("Continue one recorded child with a new task and no new fork context.");
      }
      const abort = new AbortController();
      const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
      const done = Promise.withResolvers<void>();
      active = { abort, done: done.promise };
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
        const profiles = persistent ? prepared.map(({ agent, options, tools, delegation, supervised, toolFree }) => ({
          agent, cwd: options.cwd, profile: profileIdentity(options, tools, delegation, supervised, ctx.cwd),
          pure: toolFree && !options.inheritProjectContext && !delegation && !supervised,
        })) : [];
        if (source && (source.entry.agent !== profiles[0]?.agent || source.entry.profile !== profiles[0]?.profile
          || source.entry.cwd !== profiles[0]?.cwd || source.entry.pure !== profiles[0]?.pure)) {
          return toolError("Subagent settings changed since recording. Start a fresh task rather than continuing the transcript.");
        }
        if (prepared.some(({ fork }) => fork)) {
          try {
            const summary = await createForkHandoff(ctx, combined)();
            for (const { fork, options } of prepared) if (fork && summary) options.parentContext = summary;
          } catch {
            return toolError("Subagent cancelled.");
          }
          if (combined.aborted) return toolError("Subagent cancelled.");
        }
        const agents = prepared.map(({ agent }) => agent);
        onUpdate?.({
          content: [{ type: "text", text: batch.parallel ? `Starting a batch of ${agents.length} subagent tasks (up to ${MAX_CONCURRENCY} at once)…` : `Running ${agents[0]}…` }],
          details: batch.parallel ? { agents, status: "running" } : { agent: agents[0], status: "running" },
        });
        const budget = createNestedBudget(MAX_BATCH_SIZE - prepared.length, MAX_CONCURRENCY);
        const history = profiles.map((profile) => startSubagentHistory(pi, ctx, profile, source));
        return await batches.start(batch.parallel, prepared.map(({ agent, supervised, tools, options, delegation }, index) => ({
          agent, supervised, tools,
          ...(history[index] && { historyId: history[index].id, record: history[index].settle }),
          async launch(parentTools, signal, dispatch) {
            const release = await budget.holdRoot(signal);
            try {
              const recording = history[index]?.recording;
              return await runChildTree(run, { ...options, ...(recording && { recording }) }, parentTools, signal, prepare, delegation, budget, dispatch);
            }
            finally { release(); }
          },
        })), (name, args, signal) => ctx.executeTool(name, args, { signal }), combined, timeoutMs);
      } catch {
        return toolError("Could not prepare or run the subagent.");
      } finally {
        active = undefined;
        done.resolve();
      }
    },
  });
}
