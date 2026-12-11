import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { toolCard } from "../../core/tool-cards.ts";
import { childProgressLabel, type ChildProgress } from "../../core/child-progress.ts";
import { Type } from "typebox";
import { asRecord } from "../../core/jsonl.ts";
import { toolError, type ParentTool } from "../../core/tool-bridge.ts";
import type { RunResult } from "./runner.ts";
import { createForkHandoff } from "./context.ts";
import type { ChildSlots } from "./slots.ts";

export const SUPERVISOR_ASK = "ask_supervisor";
export const MAX_CONCURRENCY = 4;
const REPLY = "subagent_reply";
const WAIT = "subagent_wait";
export const supervisorControlTools = [REPLY, WAIT] as const;
const maxQuestion = 2_000;
const maxAnswer = 8_000;
const maxWaitMs = 2_147_483_647; // Largest delay Node accepts without wrapping to 1 ms.
export const waitTimeoutSchema = Type.Optional(Type.Integer({ minimum: 1, maximum: maxWaitMs,
  description: "Optional wait limit in milliseconds, not a child runtime limit. Omit to wait without a deadline. An in-flight parent tool is allowed to finish before detaching.",
}));
export const invalidWaitTimeout = (ms: unknown) => ms !== undefined && (typeof ms !== "number" || !Number.isInteger(ms) || ms < 1 || ms > maxWaitMs);
const runIdSchema = Type.String({ minLength: 1, maxLength: 64, description: "Open batch run ID returned by subagent or subagent_wait. Not a historyId, instance name, or workflow run ID." });
const questionSchema = Type.Object({
  question: Type.String({ minLength: 1, maxLength: maxQuestion, description: "A decision or clarification needed from the parent agent." }),
}, { additionalProperties: false });

type Outcome = Awaited<ReturnType<ParentTool["invoke"]>>;
type Fork = (signal: AbortSignal) => Promise<string | undefined>;
export type CallerDispatch = (name: string, args: unknown, signal: AbortSignal) => Promise<Outcome>;
type Question = { id: string; text: string; answer?: string; deliver: (answer: string) => void; cancel: () => void };
type Notice = { taskIndex: number; questionId: string; question: string; agent: string };
type ReportedResult = RunResult & { agent: string; historyId?: string; instance?: string };
type TurnResult = { questions: Notice[] } | { results: ReportedResult[] } | { waitTimedOut: true } | { waitingFor: string[] };
type BatchTask = {
  agent: string;
  supervised: boolean;
  tools: Array<Omit<ParentTool, "invoke">>;
  historyId?: string;
  instance?: string;
  ready?: () => boolean;
  release?: () => void;
  record?: (result: RunResult) => void;
  launch: (tools: ParentTool[], signal: AbortSignal, dispatch: CallerDispatch, fork?: Fork, onModel?: (model: string) => void, onProgress?: (progress: ChildProgress) => void) => Promise<RunResult>;
};
type Child = BatchTask & { started?: boolean; question?: Question; result?: RunResult; parentWait?: () => void; model?: string; progress?: string };

function textResult<T>(text: string, details: T, isError = false) {
  return { content: [{ type: "text" as const, text }], details, isError };
}

function renderSubagentResults(parallel: boolean, outcomes: ReportedResult[]) {
  const results = outcomes.map(({ agent, status, text, historyId, instance, model }) => ({ agent, status, text: text || "Subagent completed without a text response.", ...(historyId && { historyId }), ...(instance && { instance }), ...(model && { model }) }));
  if (!parallel) {
    const { text, ...details } = results[0];
    return textResult(text, details, details.status !== "completed");
  }
  return {
    content: results.map(({ agent, status, text, instance }, i) => ({ type: "text" as const, text: `${i + 1}. ${agent}${instance ? ` [${instance}]` : ""} (${status})\n${text}` })),
    details: { results },
    isError: results.some(({ status }) => status !== "completed"),
  };
}

// Detachment keeps live children and their slots. Queue new parent tool calls
// until reattached; never dispatch through a returned parent tool context.
export type LiveRun = ReturnType<SubagentBatch["status"]>;

class SubagentBatch {
  readonly id = randomUUID();
  readonly abort = new AbortController();
  readonly done = Promise.withResolvers<void>();
  readonly parallel: boolean;
  private readonly children: Child[];
  private running = 0;
  private queueTimer?: ReturnType<typeof setTimeout>;
  private attach?: { dispatch: CallerDispatch; fork?: Fork; check: () => void; expired: boolean; inFlight: number };

  private readonly slots?: ChildSlots;
  private readonly blockers: (run: SubagentBatch) => string[];

  constructor(parallel: boolean, tasks: BatchTask[], slots: ChildSlots | undefined, blockers: (run: SubagentBatch) => string[]) {
    this.slots = slots;
    this.blockers = blockers;
    this.parallel = parallel;
    this.children = tasks.map((task) => ({ ...task }));
    this.abort.signal.addEventListener("abort", () => this.pump(), { once: true });
  }

  private pump() {
    clearTimeout(this.queueTimer);
    if (this.abort.signal.aborted) {
      for (const child of this.children) if (!child.started && !child.result) {
        this.settle(child, { status: "cancelled", text: "Subagent cancelled." });
      }
    } else if (this.attach && !this.attach.expired) {
      let blocked = false;
      for (const child of this.children) {
        if (this.running >= MAX_CONCURRENCY) break;
        if (child.started || child.result) continue;
        try {
          if (child.ready && !child.ready()) { blocked = true; continue; }
        } catch (error) {
          this.settle(child, { status: "failed", text: error instanceof Error ? error.message : "Could not access the instance queue." });
          continue;
        }
        const releaseSlot = this.slots?.tryHold();
        if (this.slots && !releaseSlot) break;
        child.started = true;
        this.running++;
        void this.launch(child, releaseSlot);
      }
      if (blocked && this.running < MAX_CONCURRENCY) this.queueTimer = setTimeout(() => this.pump(), 100);
    }
    if (this.running === 0 && this.children.every(({ result }) => result)) this.done.resolve();
    this.attach?.check();
  }

  private settle(child: Child, result: RunResult) {
    if (child.model) result = { ...result, model: child.model };
    try { child.record?.(result); }
    catch { result = { status: "unknown", text: "Could not commit the recorded subagent outcome. Check its effects before retrying." }; }
    try { child.release?.(); }
    catch { result = { status: "unknown", text: "Could not release the named subagent queue safely. Check its effects before retrying." }; }
    child.result = child.model ? { ...result, model: child.model } : result;
  }

  private async launch(child: Child, releaseSlot?: () => void) {
    const signal = this.abort.signal;
    const tools: ParentTool[] = child.tools.map((tool) => ({ ...tool, invoke: (args, toolSignal) =>
      this.dispatch(child, tool.name, args, AbortSignal.any([toolSignal, signal])),
    }));
    if (child.supervised) tools.push({
      name: SUPERVISOR_ASK,
      description: "Ask the parent agent for a necessary decision or clarification and wait for its reply. For ordinary questions to the human, use questionnaire if granted.",
      parameters: questionSchema,
      invoke: (args, signal) => this.ask(child, args, signal),
    });
    try {
      const parent = this.attach;
      const fork: Fork | undefined = parent?.fork && (async (signal) => {
        parent.inFlight++;
        try { return await parent.fork!(signal); }
        finally { parent.inFlight--; parent.check(); }
      });
      this.settle(child, await child.launch(tools, signal, (name, args, requestSignal) =>
        this.dispatch(child, name, args, AbortSignal.any([signal, requestSignal])), fork, (model) => {
        if (child.result || child.model === model) return;
        child.model = model;
        this.attach?.check();
      }, (progress) => {
        const label = childProgressLabel(progress);
        if (child.result || child.progress === label) return;
        child.progress = label;
        this.attach?.check();
      }));
    } catch {
      this.settle(child, signal.aborted ? { status: "cancelled", text: "Subagent cancelled." } : { status: "failed", text: "Could not run the subagent." });
    }
    child.question?.cancel();
    child.parentWait?.();
    if (child.result?.status === "unknown") this.abort.abort();
    this.running--;
    if (releaseSlot) {
      releaseSlot(); // Notify every attached batch; don't bypass shared admission.
      if (!this.running && this.children.every(({ result }) => result)) this.done.resolve();
      this.wake();
    } else this.pump();
  }

  private async dispatch(child: Child, name: string, args: unknown, signal: AbortSignal): Promise<Outcome> {
    while (!child.result && !child.question && !signal.aborted) {
      const parent = this.attach;
      if (parent && !parent.expired) {
        parent.inFlight++;
        try { return await parent.dispatch(name, args, signal); }
        finally { parent.inFlight--; parent.check(); }
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      const wake = () => resolve();
      child.parentWait = wake;
      signal.addEventListener("abort", wake, { once: true });
      try { await promise; }
      finally {
        signal.removeEventListener("abort", wake);
        child.parentWait = undefined;
      }
    }
    return { result: toolError("Parent tool was cancelled or the subagent already finished."), isError: true };
  }

  private async ask(child: Child, args: unknown, signal: AbortSignal): Promise<Outcome> {
    const text = asRecord(args)?.question;
    const fail = (message: string): Outcome => ({ result: toolError(message), isError: true });
    if (typeof text !== "string" || !text.trim() || text.length > maxQuestion) return fail("Provide a non-blank supervisor question of at most 2000 characters.");
    if (child.question || child.result || signal.aborted || this.abort.signal.aborted) return fail("Cannot accept a supervisor question from this child.");
    const response = Promise.withResolvers<Outcome>();
    const question: Question = {
      id: randomUUID(), text: text.trim(),
      deliver: (answer) => response.resolve({ result: textResult(answer, { answer }), isError: false }),
      cancel: () => {
        if (child.question === question) child.question = undefined;
        response.resolve(fail("Supervisor question cancelled."));
        this.attach?.check();
      },
    };
    const combined = AbortSignal.any([signal, this.abort.signal]);
    combined.addEventListener("abort", question.cancel, { once: true });
    child.question = question;
    this.attach?.check();
    try { return await response.promise; }
    finally { combined.removeEventListener("abort", question.cancel); }
  }

  private snapshot(): TurnResult | undefined {
    if (this.children.every(({ result }) => result)) {
      return { results: this.children.map(({ agent, result, historyId, instance }) => ({ agent, ...result!, ...(historyId && { historyId }), ...(instance && { instance }) })) };
    }
    if (this.abort.signal.aborted || !this.children.every(({ started, result, question }) => !started || result || (question && question.answer === undefined))) return;
    const questions = this.children.flatMap(({ agent, question }, taskIndex) => question ? [{ taskIndex, agent, questionId: question.id, question: question.text }] : []);
    return questions.length ? { questions } : undefined;
  }

  reply(id: string, answer: unknown) {
    if (this.abort.signal.aborted || typeof answer !== "string" || !answer.trim() || answer.length > maxAnswer) return false;
    const question = this.children.find(({ question }) => question?.id === id)?.question;
    if (!question || question.answer !== undefined) return false;
    question.answer = answer.trim();
    return true;
  }

  get attached() { return this.attach !== undefined; }
  get holdsWorkers() { return this.running > 0; }
  wake() { this.attach?.check(); }

  status(forCard = false) {
    const tasks = this.children.map(({ agent, result, question, parentWait, started, instance, model, historyId, progress }, taskIndex) => ({
      agent, taskIndex, ...(instance && { instance }), ...(model && { model }), ...(historyId && { historyId }),
      status: result?.status ?? (!started ? "queued" : question ?
        (question.answer === undefined ? "waiting_for_supervisor" : "reply_ready") : parentWait ? "waiting_for_parent_tool" : "running"),
      ...(forCard && !result && started && !question && !parentWait && { progress: progress ?? "Starting" }),
    }));
    return { runId: this.id, attached: this.attached, resultsReady: this.children.every(({ result }) => !!result), tasks };
  }

  async wait(dispatch: CallerDispatch, signal: AbortSignal | undefined, cancel = false, timeoutMs?: number, fork?: Fork, update?: AgentToolUpdateCallback): Promise<TurnResult> {
    let wake = Promise.withResolvers<void>();
    const parent: NonNullable<SubagentBatch["attach"]> = { dispatch, fork, check: () => wake.resolve(), expired: false, inFlight: 0 };
    this.attach = parent;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      parent.expired = true;
      parent.check();
    }, timeoutMs);
    const abort = () => this.abort.abort();
    const unsubscribe = this.slots?.subscribe(() => this.pump());
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (cancel || signal?.aborted) abort();
      if (!this.abort.signal.aborted) for (const child of this.children) {
        if (child.question?.answer !== undefined) {
          const { answer, deliver } = child.question;
          child.question = undefined;
          deliver(answer);
        }
      }
      this.pump();
      for (const child of this.children) child.parentWait?.();
      let previous = "";
      for (;;) {
        if (update) {
          const { tasks } = this.status(true);
          const version = JSON.stringify(tasks);
          if (version !== previous) {
            previous = version;
            try { update({ content: [{ type: "text", text: "Subagent tasks in progress." }], details: { status: "running", runId: this.id, tasks } }); }
            catch { /* The UI cannot affect execution. */ }
          }
        }
        const turn = this.snapshot();
        if (turn && (parent.inFlight === 0 || this.abort.signal.aborted)) return turn;
        if (parent.expired && parent.inFlight === 0 && !this.abort.signal.aborted) return { waitTimedOut: true };
        // A sibling parked for a supervisor reply can hold the last slot or a named instance.
        // Pi delivers sibling results together, so don't keep this turn waiting for that reply.
        if (!this.running && !this.abort.signal.aborted) {
          const waitingFor = this.blockers(this);
          if (waitingFor.length) return { waitingFor };
        }
        await wake.promise;
        wake = Promise.withResolvers<void>();
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(this.queueTimer);
      unsubscribe?.();
      this.attach = undefined;
      signal?.removeEventListener("abort", abort);
    }
  }
}

export function createSubagentBatches(slots?: ChildSlots) {
  const open = new Map<string, { run: SubagentBatch; cwd?: string }>();
  const blockers = (owner: SubagentBatch) => [...open.values()].flatMap(({ run }) =>
    run !== owner && !run.attached && run.holdsWorkers ? [run.id] : []);
  const render = (run: SubagentBatch, turn: TurnResult) => {
    for (const { run: sibling } of open.values()) if (sibling !== run) sibling.wake();
    if ("results" in turn) {
      open.delete(run.id);
      return renderSubagentResults(run.parallel, turn.results);
    }
    if ("waitingFor" in turn) {
      const { tasks } = run.status();
      return textResult(`Subagent run ${run.id} is queued. Rejoin or cancel the open runs holding workers first: ${turn.waitingFor.join(", ")}. Then call ${WAIT} with runId ${run.id}; don't resubmit its tasks.`,
        { status: "waiting_for_admission" as const, runId: run.id, waitingFor: turn.waitingFor, tasks });
    }
    if ("waitTimedOut" in turn) {
      const { tasks } = run.status();
      return textResult(`Wait limit reached; subagent run ${run.id} was not cancelled. Call ${WAIT} with that runId to rejoin or collect results.`,
        { status: "wait_timed_out" as const, runId: run.id, tasks });
    }
    const pending = { status: "waiting_for_supervisor" as const, runId: run.id, tasks: run.status().tasks };
    const instructions = `Then call ${WAIT} with runId ${run.id} to resume.`;
    if (!run.parallel) {
      const { agent, question, questionId } = turn.questions[0];
      return textResult(`${agent} asks: ${question}\nReply with ${REPLY} using runId ${run.id} and questionId ${questionId}, then call ${WAIT} with that runId to resume.`, { ...pending, questionId, question, agent });
    }
    const lines = turn.questions.map(({ taskIndex, agent, question, questionId }) => `Task ${taskIndex + 1} (${agent}) asks: ${question}\nquestionId: ${questionId}`);
    return textResult(`Reply with ${REPLY} using runId ${run.id} and a questionId below. ${instructions}\n\n${lines.join("\n\n")}`, { ...pending, questions: turn.questions });
  };
  const reply = {
    name: REPLY,
    label: "Reply to subagent",
    description: "Reply to a pending subagent supervisor question by run ID and question ID. Then call subagent_wait to deliver recorded replies.",
    parameters: Type.Object({
      runId: runIdSchema,
      questionId: Type.String({ minLength: 1, maxLength: 64, description: "Exact questionId shown next to the pending supervisor question in that run." }),
      answer: Type.String({ minLength: 1, maxLength: maxAnswer, description: "Reply to that question. Call subagent_wait afterward to deliver it." }),
    }, { additionalProperties: false }),
    async invoke(args: unknown, signal?: AbortSignal) {
      const { runId, questionId, answer } = asRecord(args) ?? {};
      const run = typeof runId === "string" ? open.get(runId)?.run : undefined;
      if (signal?.aborted || !run || run.attached || typeof questionId !== "string" || !run.reply(questionId, answer)) {
        return toolError("No matching unanswered supervisor question, or the answer is invalid.");
      }
      return textResult(`Reply recorded. Call ${WAIT} with runId ${runId} to resume.`, { runId, questionId, status: "ready" });
    },
  };
  const wait = {
    name: WAIT,
    label: "Wait for subagent",
    description: "Rejoin a subagent run by ID, deliver recorded replies, and collect questions or results. Request status without rejoining, or cancel the run explicitly. timeoutMs only limits how long to wait.",
    parameters: Type.Object({
      runId: Type.Optional(runIdSchema),
      cancel: Type.Optional(Type.Boolean({ description: "Set true to cancel the specified run. Requires runId; do not combine with status or timeoutMs." })),
      status: Type.Optional(Type.Boolean({ description: "Set true to inspect without rejoining, with or without runId. Do not combine with cancel or timeoutMs." })),
      timeoutMs: waitTimeoutSchema,
    }, { additionalProperties: false }),
    async invoke(args: unknown, signal: AbortSignal | undefined, dispatch: CallerDispatch, attachedOnly = false, fork?: Fork, update?: AgentToolUpdateCallback) {
      const { runId, cancel, status, timeoutMs } = asRecord(args) ?? {};
      const run = typeof runId === "string" ? open.get(runId)?.run : undefined;
      if ((cancel !== undefined && typeof cancel !== "boolean") || (status !== undefined && typeof status !== "boolean")) return toolError("Invalid wait options.");
      if (attachedOnly && timeoutMs !== undefined) return toolError("Nested waits do not support a time limit.");
      if (signal?.aborted) return toolError("Subagent wait call was cancelled.");
      if (invalidWaitTimeout(timeoutMs)) return toolError("timeoutMs must be a positive integer within the supported wait range.");
      if (status) {
        if (cancel || timeoutMs !== undefined) return toolError("Status is read-only; do not combine it with cancel or timeoutMs.");
        if (runId !== undefined && !run) return toolError("No matching subagent run.");
        const runs = run ? [run.status()] : [...open.values()].map(({ run }) => run.status());
        const lines = runs.map(({ runId, attached, resultsReady, tasks }) =>
          `${runId} (${resultsReady ? "results ready" : attached ? "attached" : "detached"})\n${tasks.map(({ taskIndex, agent, status }) => `${taskIndex + 1}. ${agent}: ${status}`).join("\n")}`);
        return textResult(lines.join("\n") || "No open subagent runs.", { runs });
      }
      if (cancel && timeoutMs !== undefined) return toolError("Do not combine cancel and timeoutMs.");
      if (!run || run.id !== runId) return toolError("No matching subagent run. Provide a runId or use status: true to find it.");
      if (run.attached) return toolError("This subagent run already has a parent call waiting for it.");
      return render(run, await run.wait(dispatch, signal, cancel, timeoutMs as number | undefined, fork, update));
    },
  };
  return {
    reply, wait,
    get active() { return open.size > 0; },
    liveStandalone(cwd: string) { return [...open.values()].filter((item) => item.cwd === cwd).map(({ run }) => run.status()); },
    async start(parallel: boolean, tasks: BatchTask[], dispatch: CallerDispatch, signal: AbortSignal, timeoutMs?: number, fork?: Fork, update?: AgentToolUpdateCallback, standaloneCwd?: string) {
      const run = new SubagentBatch(parallel, tasks, slots, blockers);
      open.set(run.id, { run, cwd: standaloneCwd });
      return render(run, await run.wait(dispatch, signal, false, timeoutMs, fork, update));
    },
    async shutdown() {
      const runs = [...open.values()];
      open.clear();
      for (const { run } of runs) run.abort.abort();
      await Promise.all(runs.map(({ run }) => run.done.promise));
    },
  };
}

export function registerSubagentBatches(pi: ExtensionAPI, slots: ChildSlots) {
  const batches = createSubagentBatches(slots);
  const { invoke: reply, ...replyTool } = batches.reply;
  const { invoke: wait, ...waitTool } = batches.wait;
  pi.registerTool({ ...replyTool, ...toolCard("Reply to subagent"), async execute(_id, args, signal) { return reply(args, signal); } });
  pi.registerTool({ ...waitTool, ...toolCard("Subagent run", ({ status, cancel }) => status ? "Status" : cancel ? "Cancel" : "Wait"), async execute(_id, args, signal, update, ctx) {
    let handoff: ReturnType<typeof createForkHandoff> | undefined;
    return wait(args, signal, (name, input, requestSignal) => ctx.executeTool(name, input, { signal: requestSignal }), false,
      (batchSignal) => (handoff ??= createForkHandoff(ctx, batchSignal))(), update);
  } });
  return batches;
}
