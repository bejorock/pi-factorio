import { createHash, randomUUID } from "node:crypto";
import type { AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TObject } from "typebox";
import { snapshotChildExtensions } from "../subagents/extension-snapshot.ts";
import { createRunner, type RunSubagent } from "../subagents/runner.ts";
import { WORKFLOW_STATE_ACTIVITY, type WorkflowState } from "./state.ts";
import { createPiToolDispatcher } from "./pi-tools.ts";
import { WORKFLOW_SUBAGENT } from "./tool-api.ts";
import { createWorkflowAgents, prepareWorkflowAgentReplay, previewEditedAgents, previewParallelRelaunch } from "./agents.ts";
import type { ActivityRequest } from "./engine.ts";
import { displayLine, inspectWorkflow, listSavedWorkflows, registerWorkflowCatalog, type WorkflowSnapshot } from "./catalog.ts";
import { compileIsolatedWorkflow, MAX_DRAFT_BYTES } from "./isolated.ts";
import { inspectAgentReplay, inspectPhaseReplay, openAgentReplayJournal, openEditedJournal, openJournal, openParallelJournal, preflightStateResume, preflightEditedRerun, preflightParallelRelaunch, preflightWorkflowResume, readInlineResume, type JournalRun, type PhaseReplayPlan } from "./journal.ts";
import { toolCard } from "../../core/tool-cards.ts";
import { createWorkflowPause } from "./pause.ts";
import { registerWorkflowRuns } from "./runs-panel.ts";
import { saveWorkflowSource, WORKFLOW_DIRECTORY, WORKFLOW_NAME } from "./saved.ts";
import { registerWorkflowStatus, WORKFLOW_RUN_ID_DESCRIPTION } from "./status.ts";
import { registerWorkflowValidation } from "./validation.ts";

const MAX_RESULT_CHARS = 8_192;
const MAX_ARGS_CHARS = 1_024;
const limit = (text: string) => text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}\n[Output truncated]`;

async function workflowExtensions(cwd: string, signal: AbortSignal, previous?: { readonly extensionDigest?: string }) {
  // Legacy runs did not inherit personal extensions. Do not change their setup.
  if (previous && previous.extensionDigest === undefined) return;
  const snapshot = await snapshotChildExtensions(cwd, signal);
  if (previous && previous.extensionDigest !== snapshot.digest) {
    throw new Error("Pi’s personal extension selection changed since the original run. Restore the original extensions before retrying recovery.");
  }
  return snapshot;
}

function output(status: "completed" | "failed" | "cancelled", text: string) {
  return { content: [{ type: "text" as const, text: limit(text) }], details: { status }, isError: status === "failed" };
}

function withRunId(result: ReturnType<typeof output>, id?: string) {
  if (!id) return result;
  const text = result.content[0].text;
  const newline = text.indexOf("\n");
  const at = newline < 0 ? text.length : newline;
  return { ...result, content: [{ type: "text" as const, text: `${text.slice(0, at)} Run ID: ${id} (factorio_workflow_status).${text.slice(at)}` }] };
}

function progressPublisher(getLive: () => { card(): { title: string; status: string; phase?: string } } | undefined, update?: AgentToolUpdateCallback) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  return {
    refresh() {
      if (closed || !update || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        const card = getLive()?.card();
        if (!card) return;
        try { update({ content: [{ type: "text", text: `${card.title}: ${card.status}${card.phase ? ` · ${card.phase}` : ""}` }], details: { card } }); }
        catch { /* Rendering progress must not change the workflow outcome. */ }
      }, 100);
      timer.unref();
    },
    close() { closed = true; clearTimeout(timer); },
  };
}

function displayValue(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return `\n${value}`;
  try {
    return `\n${JSON.stringify(value, null, 2) ?? "[Result is not JSON-serializable]"}`;
  } catch {
    return "\n[Result is not JSON-serializable]";
  }
}

export function registerWorkflows(pi: ExtensionAPI, runAgent: RunSubagent = createRunner()): void {
  registerWorkflowCatalog(pi);
  registerWorkflowValidation(pi);
  const runs = registerWorkflowRuns(pi, (ctx, runId, phase) => {
    if (stopped || running || picking || handoff || phaseHandoff || !ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Wait until Pi is idle before selecting phase replay.");
    if (!ctx.isProjectTrusted() || !ctx.model || !pi.getActiveTools().includes("workflow_replay")) {
      throw new Error("Phase replay requires project trust, a selected model and the workflow_replay tool.");
    }
    const plan = inspectPhaseReplay(ctx, runId, phase);
    const prompt = `Replay my selected Factorio phase by calling workflow_replay with exactly {"runId":${JSON.stringify(runId)}}. Do not call any other tools.`;
    phaseHandoff = { plan, cwd: ctx.cwd, prompt, started: false, used: false };
    handoffTimer = setTimeout(clearHandoff, 15_000);
    handoffTimer.unref();
    try { pi.sendUserMessage(prompt); }
    catch (error) { clearHandoff(); throw error; }
  });
  let picking = false;
  let stopped = false;
  let running: AbortController | undefined;
  let draft: { id: string; cwd: string; session: string; source: string } | undefined;
  let draftLifetime: AbortController | undefined;
  registerWorkflowStatus(pi, (cwd, session) => draft?.cwd === cwd && draft.session === session ? draft.id : undefined);
  const clearDraft = () => { draft = undefined; };
  const resetDraftScope = () => { clearDraft(); draftLifetime?.abort(); };
  pi.on("session_before_switch", resetDraftScope);
  pi.on("session_before_fork", resetDraftScope);
  pi.on("session_before_tree", resetDraftScope);
  let handoff: { cwd: string; snapshot: WorkflowSnapshot; args: unknown; prompt: string; started: boolean; used: boolean } | undefined;
  let phaseHandoff: { plan: PhaseReplayPlan; cwd: string; prompt: string; started: boolean; used: boolean } | undefined;
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;
  const clearHandoff = () => {
    clearTimeout(handoffTimer);
    handoffTimer = undefined;
    handoff = undefined;
    phaseHandoff = undefined;
  };
  pi.on("before_agent_start", (event) => {
    const selected = handoff ?? phaseHandoff;
    if (!selected) return;
    if (event.messageType !== "user" || event.prompt !== selected.prompt) clearHandoff();
    else { selected.started = true; clearTimeout(handoffTimer); }
  });
  pi.on("tool_call", (event) => {
    const expected = handoff?.started ? "workflow_run" : phaseHandoff?.started ? "workflow_replay" : undefined;
    if (expected && !event.parentToolCallId && event.toolName !== expected) {
      return { block: true, reason: `The workflow picker only requested ${expected}.` };
    }
  });
  pi.on("agent_settled", clearHandoff);
  pi.on("session_shutdown", () => { stopped = true; clearHandoff(); clearDraft(); running?.abort(); });
  pi.registerCommand("workflows", {
    description: "Find and run a saved Factorio workflow",
    async handler(_args, ctx) {
      if (!ctx.hasUI || stopped) return;
      if (!ctx.isProjectTrusted()) { ctx.ui.notify("Saved workflows require a trusted Pi project.", "warning"); return; }
      if (!ctx.isIdle() || ctx.hasPendingMessages() || picking || handoff || phaseHandoff) {
        ctx.ui.notify("Wait for the current Pi turn to finish before launching a workflow.", "warning");
        return;
      }
      picking = true;
      try {
        const { workflows, skipped } = await listSavedWorkflows(ctx.cwd);
        if (stopped) return;
        if (!workflows.length) {
          ctx.ui.notify(skipped ? `${skipped} invalid workflow file(s) in ${WORKFLOW_DIRECTORY}.` : `No saved workflows in ${WORKFLOW_DIRECTORY}.`, "info");
          return;
        }
        const choices = workflows.map(({ name, compiled, grants }) =>
          `${name} [${grants.join(", ") || "no tools"}] — ${displayLine(compiled.meta.description)}`);
        const selected = await ctx.ui.select(`Saved workflows${skipped ? ` (${skipped} invalid skipped)` : ""}`, ["Cancel", ...choices]);
        const snapshot = workflows[choices.indexOf(selected ?? "")];
        if (!snapshot || stopped) return;
        const raw = await ctx.ui.input("Workflow arguments (JSON; leave empty for none)");
        if (raw === undefined || stopped) return;
        if (raw.length > MAX_ARGS_CHARS) throw new Error("Workflow arguments are too long.");
        const args: unknown = raw.trim() ? JSON.parse(raw) : undefined;
        if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Pi is busy; pick the workflow again when idle.");
        if (!ctx.model || !pi.getActiveTools().includes("workflow_run")) throw new Error("Select a Pi model and enable workflow_run before launching.");
        const prompt = `Run my selected Factorio workflow by calling workflow_run with exactly {"name":${JSON.stringify(snapshot.name)}}. Do not call any other tools.`;
        handoff = { cwd: ctx.cwd, snapshot, args, prompt, started: false, used: false };
        handoffTimer = setTimeout(clearHandoff, 15_000);
        handoffTimer.unref();
        // Commands lack executeTool. Preserve Pi's nested tool lifecycle and keep the
        // user-entered args and project-authored text out of the handoff prompt.
        pi.sendUserMessage(prompt);
      } catch (error) {
        clearHandoff();
        if (!stopped) ctx.ui.notify(`Cannot launch workflow: ${error instanceof Error ? error.message : String(error)}`, "error");
      } finally {
        picking = false;
      }
    },
  });
  type RunInput = { name?: string; source?: string; args?: unknown; resumeId?: string; editFromId?: string; relaunchFromId?: string };
  async function executeRun({ name: savedName, source: inlineSource, args, resumeId, editFromId, relaunchFromId }: RunInput, signal: AbortSignal | undefined, onUpdate: AgentToolUpdateCallback | undefined, ctx: ExtensionToolContext) {
      const cancelled = () => output("cancelled", "Workflow cancelled.");
      if (signal?.aborted || stopped) return cancelled();
      if (running || phaseHandoff) return output("failed", "Another workflow is active in this Pi session.");
      const inlineResume = resumeId !== undefined && savedName === undefined && inlineSource === undefined;
      if (editFromId !== undefined && (savedName !== undefined || args !== undefined || resumeId !== undefined || handoff || picking)) {
        return output("failed", "Edited reruns only accept runId and optional source; the original args are kept.");
      }
      if (relaunchFromId !== undefined && (savedName !== undefined || inlineSource !== undefined || args !== undefined || resumeId !== undefined || editFromId !== undefined || handoff || picking)) {
        return output("failed", "Parallel relaunch accepts only runId; the original source and args are kept.");
      }
      if (editFromId === undefined && relaunchFromId === undefined && !inlineResume && (savedName === undefined) === (inlineSource === undefined)) {
        return output("failed", "Use workflow_run with exactly one of name (saved script) or source (isolated inline script).");
      }
      if ((inlineResume && args !== undefined) || (inlineSource !== undefined && resumeId !== undefined)) {
        return output("failed", "Resume an inline workflow with only runId; source and args come from the recorded session snapshot.");
      }
      const inline = inlineSource !== undefined || inlineResume || editFromId !== undefined || relaunchFromId !== undefined;
      if (!inline && !ctx.isProjectTrusted()) return output("failed", "Saved workflows require a trusted Pi project.");
      if (editFromId !== undefined && inlineSource === undefined && (!ctx.hasUI || ctx.mode !== "tui")) {
        return output("failed", "Pass replacement source when the Pi terminal editor is unavailable.");
      }
      const lifetime = running = new AbortController();
      if (inline) draftLifetime = lifetime;
      let journal: JournalRun | undefined;
      let state: WorkflowState | undefined;
      let agents: ReturnType<typeof createWorkflowAgents> | undefined;
      let live: ReturnType<typeof runs.begin> | undefined;
      const publisher = progressPublisher(() => live, onUpdate);
      let final: ReturnType<typeof output> | undefined;
      let failureLocation: string | undefined;
      let stopRecordFailed = false;
      let completedDraft: typeof draft;
      // Honor both the Pi tool call signal and session shutdown.
      const runSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      try {
        const selected = handoff;
        if (selected && (!selected.started || selected.cwd !== ctx.cwd || selected.snapshot.name !== savedName || selected.used || args !== undefined || resumeId !== undefined)) {
          return output("failed", "The picker only permits one launch of the selected workflow, without model-supplied args.");
        }
        if (selected) selected.used = true;
        const recordedInline = inlineResume ? readInlineResume(ctx, resumeId!, ctx.cwd, MAX_DRAFT_BYTES) : undefined;
        const editBase = editFromId === undefined ? undefined : preflightEditedRerun(ctx, editFromId, ctx.cwd, MAX_DRAFT_BYTES);
        const parallelBase = relaunchFromId === undefined ? undefined : preflightParallelRelaunch(ctx, relaunchFromId, ctx.cwd, MAX_DRAFT_BYTES);
        const editing = recordedInline?.edited === true || !!editBase;
        if (editBase) compileIsolatedWorkflow(editBase.snapshot.source, "workflow-original.js", true);
        const supplied = selected ? selected.args : args;
        const inherited = recordedInline ?? editBase?.snapshot ?? parallelBase?.snapshot;
        const jsonArgs = inherited ? inherited.argsJson : supplied === undefined ? undefined : JSON.stringify(supplied);
        if (supplied !== undefined && jsonArgs === undefined) return output("failed", "Workflow args must be JSON.");
        if (jsonArgs !== undefined && jsonArgs.length > MAX_ARGS_CHARS) return output("failed", `Workflow args are too long (${MAX_ARGS_CHARS} characters maximum).`);
        const input: unknown = jsonArgs === undefined ? undefined : JSON.parse(jsonArgs);
        const draftSource = recordedInline?.source ?? parallelBase?.snapshot.source ?? inlineSource ?? (editBase ? await ctx.ui.editor("Edit inline workflow", editBase.snapshot.source) : undefined);
        if ((editBase && draftSource === undefined) || runSignal.aborted) return cancelled();
        const { source, compiled: workflow, grants } = draftSource !== undefined
          ? { source: draftSource, ...compileIsolatedWorkflow(draftSource, undefined, editing) }
          : await inspectWorkflow(ctx.cwd, savedName!);
        const name = savedName ?? displayLine(workflow.meta.name);
        const isolated = workflow.meta.isolated === true;
        const grouped = workflow.meta.parallelRelaunch === true;
        const usesState = grants.includes(WORKFLOW_STATE_ACTIVITY);
        if (usesState && !ctx.sessionManager?.getSessionFile()) return output("failed", "Workflow state requires a saved Pi session.");
        if (grouped && (!inline || editing)) return output("failed", "Parallel relaunch is only supported in recoverable inline workflows, not saved or edited reruns.");
        if (runSignal.aborted) return cancelled();
        if (selected && selected.snapshot.source !== source) return output("failed", "Saved workflow changed since selection. Review it and pick it again.");
        const inlineSnapshot = inline && workflow.meta.recoverable ? { source, argsJson: jsonArgs, cwd: ctx.cwd } : undefined;
        if (workflow.meta.recoverable && !ctx.sessionManager?.getSessionFile()) return output("failed", "Recoverable workflows require a saved Pi session.");
        const resume = resumeId === undefined ? undefined
          : usesState ? await preflightStateResume(ctx, name, source, input, resumeId, inlineSnapshot, runSignal)
          : preflightWorkflowResume(ctx, name, source, input, workflow.meta.recoverable === true, resumeId, workflow.meta.agentReplay === true, inlineSnapshot);
        const previous = resume ?? editBase ?? parallelBase;
        const pinnedExtensions = previous || (workflow.meta.recoverable && grants.includes(WORKFLOW_SUBAGENT))
          ? await workflowExtensions(ctx.cwd, runSignal, previous) : undefined;
        const editedPlan = editBase ? await previewEditedAgents(pi, ctx, workflow, input, editBase.checkpoints, runSignal, pinnedExtensions) : undefined;
        const parallelPlan = parallelBase?.plan ?? (recordedInline?.parallelFrom
          ? preflightParallelRelaunch(ctx, recordedInline.parallelFrom, ctx.cwd, MAX_DRAFT_BYTES).plan : undefined);
        if (parallelPlan) await previewParallelRelaunch(pi, ctx, workflow, input, parallelPlan, runSignal, pinnedExtensions);
        if (runSignal.aborted) return cancelled();
        if (inline) clearDraft();
        const session = ctx.sessionManager?.getSessionId();
        journal = parallelBase ? openParallelJournal(pi, ctx, parallelBase, name, inlineSnapshot!, MAX_DRAFT_BYTES)
          : editBase ? openEditedJournal(pi, ctx, editBase, name, inlineSnapshot!, MAX_DRAFT_BYTES)
          : openJournal(pi, ctx, name, source, input, workflow.meta.recoverable === true, resumeId, workflow.meta.agentReplay === true,
            resume?.interrupted, inlineSnapshot, usesState, pinnedExtensions?.digest);
        if (usesState) state = await journal!.openState();
        runSignal.throwIfAborted();
        const replayOf = parallelBase ? { runId: parallelBase.runId, edited: true as const, parallel: true as const }
          : editBase && { runId: editBase.runId, edited: true as const };
        live = runs.begin(name, journal?.id, journal?.priorAgentViews, replayOf, publisher.refresh);
        // Isolated drafts do not support pausing yet.
        const pause = isolated ? undefined : createWorkflowPause();
        agents = createWorkflowAgents(pi, ctx, runAgent, journal, runSignal, grants.includes(WORKFLOW_SUBAGENT), live.agent, pause, undefined, live.agentActivity, live.agentInspection,
          editing ? { toolFree: true, plan: editedPlan } : undefined, grouped ? { plan: parallelPlan } : undefined, isolated, state, live.agentProgress, pinnedExtensions);
        const activeView = live;
        const controlledAgents = agents;
        live.controls({
          state: () => runSignal.aborted ? "stopping" : pause?.paused ? "paused" : "running",
          ...(pause && { togglePause: () => { pause.toggle(); activeView.refresh(); } }),
          stop: () => {
            try { journal?.recordStop(); }
            catch { stopRecordFailed = true; }
            lifetime.abort();
            activeView.refresh();
          },
          canControl: controlledAgents.canControl,
          control: controlledAgents.control,
        });
        const dispatch = createPiToolDispatcher(ctx, grants.filter((grant) => grant !== WORKFLOW_SUBAGENT && grant !== WORKFLOW_STATE_ACTIVITY));
        const dispatchActivity = journal?.dispatch(dispatch, () => {
          const error = agents?.failure();
          if (error) throw error;
        }) ?? dispatch;
        const result = await workflow.run(input, {
          dispatch: async (request, activitySignal) => {
            while (pause?.paused) await pause.wait(activitySignal);
            activitySignal.throwIfAborted();
            live?.activityStarted(request.sequence, request.name);
            try { return await dispatchActivity(request, activitySignal); }
            finally { live?.activityEnded(request.sequence); }
          },
          dispatchAgent: agents.dispatch,
          signal: runSignal,
          onProgress: (snapshot) => live?.progress(snapshot),
        });
        const journalFailure = journal?.failure() ?? agents.failure();
        if (journalFailure && result.status !== "cancelled") throw journalFailure;
        if (result.status === "cancelled") final = cancelled();
        else if (result.status === "failed") throw result.error;
        else {
          if (inline && session && isolated && !grouped) completedDraft = { id: randomUUID(), cwd: ctx.cwd, session, source };
          final = output("completed", `Workflow ${name} completed.${completedDraft ? `\nDraft ID (workflow_save only): ${completedDraft.id}. No workflow file was saved.` : ""}${displayValue(result.value)}`);
        }
      } catch (error) {
        failureLocation = journal?.diagnostic(error);
        final = runSignal.aborted ? cancelled() : output("failed", `Workflow failed${failureLocation ? ` at ${failureLocation}` : ""}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        await agents?.close();
        await state?.close();
        if (stopRecordFailed) final = output("failed", "Workflow stopped, but the stop request could not be recorded. Check the run journal and its effects before relaunching.");
        if (journal) {
          try {
            if (final && !stopped) {
              journal.finish(final.details.status, final.details.status === "failed" && failureLocation ? `Activity ${failureLocation} failed.` : "", live?.agentSummaries());
            }
          } catch {
            final = output("failed", `Could not persist the final outcome for workflow run ${journal.id}. Check its effects before restarting.`);
          } finally {
            try { journal.release(); }
            catch { final = output("failed", `Could not release the session workflow lock for run ${journal.id}. Check its effects before restarting.`); }
          }
        }
        if (running === lifetime) running = undefined;
        if (draftLifetime === lifetime) draftLifetime = undefined;
        publisher.close();
        live?.finish();
      }
      if (final?.details.status === "completed" && completedDraft && !stopped && !runSignal.aborted) draft = completedDraft;
      return { ...withRunId(final!, journal?.id), details: { ...final!.details,
        ...(live && { card: live.card(final!.details.status) }),
        ...(journal && { runId: journal.id, resumed: journal.resumed }),
        ...(journal && editFromId && { replayOf: { runId: editFromId, edited: true } }),
        ...(journal && relaunchFromId && { replayOf: { runId: relaunchFromId, edited: true, parallel: true } }),
        ...(completedDraft && draft === completedDraft && { draftId: completedDraft.id }),
      } };
  }

  function registerRun<P extends TObject>(name: string, label: string, description: string, parameters: P, input: (args: Static<P>) => RunInput,
    prompt?: Pick<ToolDefinition<P>, "promptSnippet" | "promptGuidelines">,
  ) {
    const definition: ToolDefinition<P> = {
      name, label, description, parameters, ...prompt,
      exposure: "model-only", executionMode: "sequential", reachesTools: () => "all",
      ...toolCard(label, ({ name }) => typeof name === "string" ? name : undefined),
      execute: (_id, args, signal, onUpdate, ctx) => Object.keys(args).some((key) => !Object.hasOwn(parameters.properties, key))
        ? Promise.resolve(output("failed", `Unexpected argument for ${name}. Use only the fields declared by this tool.`))
        : executeRun(input(args), signal, onUpdate, ctx),
    };
    pi.registerTool(definition);
  }
  const name = Type.String({ pattern: WORKFLOW_NAME, description: "Exact saved filename stem from list_factorio_workflows; no path or .js extension." });
  const source = Type.String({ minLength: 1, maxLength: MAX_DRAFT_BYTES, description: "Exact isolated JavaScript including export const meta. Not a filename, path, or run ID." });
  const args = Type.Optional(Type.Unknown({ description: "JSON workflow input. Omit if the script needs no arguments." }));
  const runId = Type.String({ pattern: "^[a-f0-9-]{36}$", description: WORKFLOW_RUN_ID_DESCRIPTION });
  const exact = { additionalProperties: false };
  registerRun("workflow_run", "Run workflow", "Start a new Factorio workflow. Pass exactly one of name (a saved script from list_factorio_workflows) or source (inline JavaScript with isolated: true in its exported meta). Use workflow_resume to continue a recorded run.", Type.Object({ name: Type.Optional(name), source: Type.Optional(source), args }, exact), (input) => input, {
    promptSnippet: "Run a saved Factorio workflow by name or an isolated workflow from inline source",
    promptGuidelines: [
      "Use workflow_run when a script helps coordinate work or combine results. In scripts call declared tools as tools.<name>(input). Validate with workflow_validate using name or source, then check run status and results.",
    ],
  });
  registerRun("workflow_resume", "Resume workflow", "Continue an eligible interrupted Factorio workflow using its recorded checkpoints. For inline runs pass only runId. For saved runs pass runId, the original name, and the original args if any. Retrying an interrupted agent can repeat its effects.", Type.Object({ runId, name: Type.Optional(name), args }, exact), ({ runId, name, args }) => ({ resumeId: runId, name, args }));
  registerRun("workflow_edit_rerun", "Edit and rerun workflow", "Edit and rerun an eligible finished sequential tool-free recoverable inline workflow. Use runId and optional replacement source. Without source this opens Pi's terminal editor. Original args are kept.", Type.Object({ runId, source: Type.Optional(source) }, exact), ({ runId, source }) => ({ editFromId: runId, source }));
  registerRun("workflow_relaunch", "Relaunch failed workflow group", "Relaunch an eligible failed parallelRelaunch inline workflow by runId. Reuses recorded source and args, preserves confirmed sibling results, and recomputes downstream groups.", Type.Object({ runId }, exact), ({ runId }) => ({ relaunchFromId: runId }));

  async function replaySelected(
    runId: string, target: { key: string } | { phase?: string }, signal: AbortSignal | undefined, ctx: ExtensionToolContext, onUpdate?: AgentToolUpdateCallback,
  ) {
    const single = "key" in target;
    const kind = single ? "agent" : "phase";
    const cancelled = () => output("cancelled", `${single ? "Agent" : "Phase"} replay cancelled.`);
    if (stopped || signal?.aborted) return cancelled();
    if (running || handoff || picking || (single && phaseHandoff)) return output("failed", "Wait until the current workflow is finished.");
    if (!ctx.isProjectTrusted()) return output("failed", "Replay requires a trusted project.");
    const lifetime = running = new AbortController();
    const replaySignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    let journal: JournalRun | undefined;
    let live: ReturnType<typeof runs.begin> | undefined;
    const publisher = progressPublisher(() => live, onUpdate);
    let agents: ReturnType<typeof createWorkflowAgents> | undefined;
    let replayOf: Parameters<typeof runs.begin>[3];
    let final: ReturnType<typeof output>;
    try {
      const selected = phaseHandoff;
      if (selected && (single || !selected.started || selected.used || selected.cwd !== ctx.cwd || runId !== selected.plan.runId || target.phase !== undefined)) {
        throw new Error("The phase picker only permits one replay of the selected phase, without model-supplied overrides.");
      }
      if (selected) selected.used = true;
      if (!single && !selected && target.phase === undefined) throw new Error("Supply the exact phase title, or select a phase in /workflow-runs.");
      const plan = single ? inspectAgentReplay(ctx, runId, target.key) : inspectPhaseReplay(ctx, runId, selected?.plan.phase ?? target.phase!);
      if (selected && ((selected.plan.leafId && !ctx.sessionManager.getBranch().some(({ id }) => id === selected.plan.leafId))
        || JSON.stringify({ ...selected.plan, leafId: plan.leafId }) !== JSON.stringify(plan))) {
        throw new Error("The selected phase or session branch changed before replay.");
      }
      const snapshot = await inspectWorkflow(ctx.cwd, plan.name);
      if (!snapshot.compiled.meta.agentReplay || createHash("sha256").update(snapshot.source).digest("hex") !== plan.sourceHash) {
        throw new Error("Workflow source changed since the original run; replay refused.");
      }
      if ("phase" in plan && !snapshot.compiled.meta.phases.includes(plan.phase)) throw new Error("The saved workflow does not declare that phase.");
      const entries = ("agents" in plan ? plan.agents : [plan]).map(({ key, fingerprint, input }) => ({
        key, fingerprint, request: { name: WORKFLOW_SUBAGENT, ...JSON.parse(input) } as ActivityRequest,
      }));
      const label = "key" in plan ? plan.key : displayLine(plan.phase, 160);
      replaySignal.throwIfAborted();
      const pinnedExtensions = await workflowExtensions(ctx.cwd, replaySignal, plan);
      const prepared = await prepareWorkflowAgentReplay(pi, ctx, entries, replaySignal, pinnedExtensions);
      if (!ctx.isProjectTrusted() || (await inspectWorkflow(ctx.cwd, plan.name)).source !== snapshot.source) throw new Error("Project trust or workflow source changed during replay preflight.");
      replaySignal.throwIfAborted();
      journal = openAgentReplayJournal(pi, ctx, plan, snapshot.source);
      replayOf = "key" in plan ? { runId, agentKey: plan.key } : { runId, phase: plan.phase };
      live = runs.begin(plan.name, journal.id, [], replayOf, publisher.refresh);
      const activeView = live;
      live.controls({
        state: () => replaySignal.aborted ? "stopping" : "running",
        stop: () => { lifetime.abort(); activeView.refresh(); },
        canControl: () => false,
        control: () => false,
      });
      agents = createWorkflowAgents(pi, ctx, runAgent, journal, replaySignal, true, live.agent, undefined, prepared, live.agentActivity, live.agentInspection,
        undefined, undefined, false, undefined, live.agentProgress);
      const outcomes: Awaited<ReturnType<typeof agents.replay>>[] = [];
      for (const { request } of entries) {
        if (replaySignal.aborted || journal.failure() || agents.failure()) break;
        const outcome = await agents.replay(request, replaySignal);
        outcomes.push(outcome);
        if (outcome.status === "unknown" || outcome.status === "cancelled") break;
      }
      const failure = journal.failure() ?? agents.failure();
      if (replaySignal.aborted || outcomes.at(-1)?.status === "cancelled") final = cancelled();
      else if (failure) throw failure;
      else if (single) {
        const outcome = outcomes[0];
        if (!outcome) throw new Error("No replay attempt was recorded.");
        if (outcome.status === "completed") final = output("completed", `Replayed agent ${label}.${displayValue(outcome.value)}`);
        else final = output("failed", outcome.status === "failed" ? `Agent replay failed: ${outcome.message}` : "Agent replay outcome is unknown.");
      } else {
        const rows = entries.map(({ key }, i) => ({ key, ...(outcomes[i] ?? { status: "not started" }) }));
        const completed = rows.filter(({ status }) => status === "completed").length;
        final = output(completed === rows.length ? "completed" : "failed", `Replayed phase ${label}: ${completed}/${rows.length} agents completed.${displayValue(rows)}`);
      }
    } catch (error) {
      final = replaySignal.aborted ? cancelled() : output("failed", `Cannot replay ${kind}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await agents?.close();
      if (journal) {
        try { if (!stopped) journal.finish(final!.details.status, "", live?.agentSummaries()); }
        catch { final = output("failed", "Could not persist the replay outcome. Check the effects before retrying."); }
        finally {
          try { journal.release(); }
          catch { final = output("failed", "Could not release the replay journal lock."); }
        }
      }
      if (running === lifetime) running = undefined;
      publisher.close();
      live?.finish();
    }
    return { ...withRunId(final!, journal?.id), details: { ...final!.details, ...(live && { card: live.card(final!.details.status) }), ...(journal && { runId: journal.id, replayOf }) } };
  }
  pi.registerTool({
    name: "workflow_replay",
    label: "Replay workflow target",
    description: "Replay a single recorded agent by key or an agent-only phase by exact title. Use an opted-in run in this Pi session. Replay can repeat effects without running the script or downstream work. Omit the target only after choosing it in /workflow-runs.",
    parameters: Type.Object({
      runId,
      key: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$", description: "Exact recorded agent key from factorio_workflow_status, not a profile name." })),
      phase: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "Exact agent-only phase title from a completed run, not a number or agent key." })),
    }, exact),
    exposure: "model-only",
    executionMode: "sequential",
    reachesTools: () => "all",
    ...toolCard("Replay workflow target", ({ key, phase }) => typeof key === "string" ? key : typeof phase === "string" ? phase : undefined),
    async execute(_id, { runId, key, phase }, signal, onUpdate, ctx) {
      if ((key !== undefined && phase !== undefined) || (key === undefined && phase === undefined && !phaseHandoff)) {
        return output("failed", "Pass exactly one replay target: key (one agent) or phase (an agent-only phase).");
      }
      return replaySelected(runId, key !== undefined ? { key } : { phase }, signal, ctx, onUpdate);
    },
  });
  pi.registerTool({
    name: "workflow_save",
    label: "Save inline workflow",
    description: "Save the exact source of this session's last completed inline workflow for reuse. The saved script stays isolated; args and results are not saved. Never overwrites an existing file.",
    parameters: Type.Object({
      draftId: Type.String({ pattern: "^[a-f0-9-]{36}$", description: "Draft ID labeled workflow_save only in the last completed inline workflow output in this Pi session. Never pass its Run ID." }),
      name: Type.String({ pattern: WORKFLOW_NAME, description: "New saved workflow filename stem, without directories or .js. An existing workflow cannot be overwritten." }),
    }, { additionalProperties: false }),
    exposure: "model-only",
    executionMode: "sequential",
    ...toolCard("Save workflow", ({ name }) => typeof name === "string" ? name : undefined),
    async execute(_id, { draftId, name }, signal, _onUpdate, ctx) {
      const cancelled = () => output("cancelled", "Workflow save cancelled.");
      if (stopped || signal?.aborted) return cancelled();
      if (!ctx.isProjectTrusted()) return output("failed", "Saving a draft requires a trusted Pi project.");
      if (running || handoff || phaseHandoff) return output("failed", "Wait until the current workflow is finished.");
      const selected = draft;
      if (!selected || selected.id !== draftId || selected.cwd !== ctx.cwd || selected.session !== ctx.sessionManager.getSessionId()) {
        return output("failed", "No matching completed draft in this Pi session. Use the Draft ID (workflow_save only) from the last completed inline workflow, not its Run ID.");
      }
      if (!new RegExp(WORKFLOW_NAME).test(name)) return output("failed", "Invalid workflow filename.");
      const lifetime = running = draftLifetime = new AbortController();
      const saveSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      try {
        if (saveSignal.aborted || draft !== selected) return cancelled();
        const path = await saveWorkflowSource(ctx.cwd, name, selected.source, saveSignal);
        clearDraft();
        return output("completed", `Workflow saved to ${path}.`);
      } catch (error) {
        return saveSignal.aborted ? cancelled() : output("failed", `Cannot save workflow: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (running === lifetime) running = undefined;
        if (draftLifetime === lifetime) draftLifetime = undefined;
      }
    },
  });
}
