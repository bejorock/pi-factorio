import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { asRecord } from "../../core/jsonl.ts";
import { toolError, type ParentTool } from "../../core/tool-bridge.ts";
import type { RunResult } from "./runner.ts";
import { createForkHandoff } from "./context.ts";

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
const idSchema = Type.String({ minLength: 1, maxLength: 64 });
const questionSchema = Type.Object({
  question: Type.String({ minLength: 1, maxLength: maxQuestion, description: "A decision or clarification needed from the parent agent." }),
}, { additionalProperties: false });

type Outcome = Awaited<ReturnType<ParentTool["invoke"]>>;
type Fork = (signal: AbortSignal) => Promise<string | undefined>;
export type CallerDispatch = (name: string, args: unknown, signal: AbortSignal) => Promise<Outcome>;
type Question = { id: string; text: string; answer?: string; deliver: (answer: string) => void; cancel: () => void };
type Notice = { taskIndex: number; questionId: string; question: string; agent: string };
type ReportedResult = RunResult & { agent: string; historyId?: string; instance?: string };
type TurnResult = { questions: Notice[] } | { results: ReportedResult[] } | { waitTimedOut: true };
type BatchTask = {
  agent: string;
  supervised: boolean;
  tools: Array<Omit<ParentTool, "invoke">>;
  historyId?: string;
  instance?: string;
  ready?: () => boolean;
  release?: () => void;
  record?: (result: RunResult) => void;
  launch: (tools: ParentTool[], signal: AbortSignal, dispatch: CallerDispatch, fork?: Fork) => Promise<RunResult>;
};
type Child = BatchTask & { started?: boolean; question?: Question; result?: RunResult; parentWait?: () => void };

function textResult<T>(text: string, details: T, isError = false) {
  return { content: [{ type: "text" as const, text }], details, isError };
}

function renderSubagentResults(parallel: boolean, outcomes: ReportedResult[]) {
  const results = outcomes.map(({ agent, status, text, historyId, instance }) => ({ agent, status, text: text || "Subagent completed without a text response.", ...(historyId && { historyId }), ...(instance && { instance }) }));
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
class SubagentBatch {
  readonly id = randomUUID();
  readonly abort = new AbortController();
  readonly done = Promise.withResolvers<void>();
  readonly parallel: boolean;
  private readonly children: Child[];
  private running = 0;
  private queueTimer?: ReturnType<typeof setTimeout>;
  private attach?: { dispatch: CallerDispatch; fork?: Fork; check: () => void; expired: boolean; inFlight: number };

  constructor(parallel: boolean, tasks: BatchTask[]) {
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
        child.started = true;
        this.running++;
        void this.launch(child);
      }
      if (blocked && this.running < MAX_CONCURRENCY) this.queueTimer = setTimeout(() => this.pump(), 100);
    }
    if (this.running === 0 && this.children.every(({ result }) => result)) this.done.resolve();
    this.attach?.check();
  }

  private settle(child: Child, result: RunResult) {
    try { child.record?.(result); }
    catch { result = { status: "unknown", text: "Could not commit the recorded subagent outcome. Check its effects before retrying." }; }
    try { child.release?.(); }
    catch { result = { status: "unknown", text: "Could not release the named subagent queue safely. Check its effects before retrying." }; }
    child.result = result;
  }

  private async launch(child: Child) {
    const signal = this.abort.signal;
    const tools: ParentTool[] = child.tools.map((tool) => ({ ...tool, invoke: (args, toolSignal) =>
      this.dispatch(child, tool.name, args, AbortSignal.any([toolSignal, signal])),
    }));
    if (child.supervised) tools.push({
      name: SUPERVISOR_ASK,
      description: "Ask the parent agent for a necessary decision or clarification and wait for its reply. For ordinary questions to the human, use ask if granted.",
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
        this.dispatch(child, name, args, AbortSignal.any([signal, requestSignal])), fork));
    } catch {
      this.settle(child, signal.aborted ? { status: "cancelled", text: "Subagent cancelled." } : { status: "failed", text: "Could not run the subagent." });
    }
    child.question?.cancel();
    child.parentWait?.();
    if (child.result?.status === "unknown") this.abort.abort();
    this.running--;
    this.pump();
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

  status() {
    const tasks = this.children.map(({ agent, result, question, parentWait, started, instance }, taskIndex) => ({
      agent, taskIndex, ...(instance && { instance }),
      status: result?.status ?? (!started ? "queued" : question ?
        (question.answer === undefined ? "waiting_for_supervisor" : "reply_ready") : parentWait ? "waiting_for_parent_tool" : "running"),
    }));
    return { runId: this.id, attached: this.attached, resultsReady: this.children.every(({ result }) => !!result), tasks };
  }

  async wait(dispatch: CallerDispatch, signal: AbortSignal | undefined, cancel = false, timeoutMs?: number, fork?: Fork): Promise<TurnResult> {
    let wake = Promise.withResolvers<void>();
    const parent: NonNullable<SubagentBatch["attach"]> = { dispatch, fork, check: () => wake.resolve(), expired: false, inFlight: 0 };
    this.attach = parent;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      parent.expired = true;
      parent.check();
    }, timeoutMs);
    const abort = () => this.abort.abort();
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
      for (;;) {
        const turn = this.snapshot();
        if (turn && (parent.inFlight === 0 || this.abort.signal.aborted)) return turn;
        if (parent.expired && parent.inFlight === 0 && !this.abort.signal.aborted) return { waitTimedOut: true };
        await wake.promise;
        wake = Promise.withResolvers<void>();
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(this.queueTimer);
      this.attach = undefined;
      signal?.removeEventListener("abort", abort);
    }
  }
}

export function createSubagentBatches() {
  let current: SubagentBatch | undefined;
  const render = (run: SubagentBatch, turn: TurnResult) => {
    if ("results" in turn) {
      if (current === run) current = undefined;
      return renderSubagentResults(run.parallel, turn.results);
    }
    if ("waitTimedOut" in turn) {
      return textResult(`Wait limit reached; subagent run ${run.id} was not cancelled. Call ${WAIT} with that runId to rejoin or collect results.`,
        { status: "wait_timed_out" as const, runId: run.id });
    }
    const pending = { status: "waiting_for_supervisor" as const, runId: run.id };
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
    parameters: Type.Object({ runId: idSchema, questionId: idSchema, answer: Type.String({ minLength: 1, maxLength: maxAnswer }) }, { additionalProperties: false }),
    async invoke(args: unknown, signal?: AbortSignal) {
      const { runId, questionId, answer } = asRecord(args) ?? {};
      if (signal?.aborted || !current || current.id !== runId || current.attached || typeof questionId !== "string" || !current.reply(questionId, answer)) {
        return toolError("No matching unanswered supervisor question, or the answer is invalid.");
      }
      return textResult(`Reply recorded. Call ${WAIT} with runId ${runId} to resume.`, { runId, questionId, status: "ready" });
    },
  };
  const wait = {
    name: WAIT,
    label: "Wait for subagent",
    description: "Rejoin a subagent run by ID, deliver recorded replies, and collect questions or results. Request status without rejoining, or cancel the run explicitly. timeoutMs only limits how long to wait.",
    parameters: Type.Object({ runId: Type.Optional(idSchema), cancel: Type.Optional(Type.Boolean()), status: Type.Optional(Type.Boolean()), timeoutMs: waitTimeoutSchema }, { additionalProperties: false }),
    async invoke(args: unknown, signal: AbortSignal | undefined, dispatch: CallerDispatch, attachedOnly = false, fork?: Fork) {
      const { runId, cancel, status, timeoutMs } = asRecord(args) ?? {};
      const run = current;
      if ((cancel !== undefined && typeof cancel !== "boolean") || (status !== undefined && typeof status !== "boolean")) return toolError("Invalid wait options.");
      if (attachedOnly && timeoutMs !== undefined) return toolError("Nested waits do not support a time limit.");
      if (signal?.aborted) return toolError("Subagent wait call was cancelled.");
      if (invalidWaitTimeout(timeoutMs)) return toolError("timeoutMs must be a positive integer within the supported wait range.");
      if (status) {
        if (cancel || timeoutMs !== undefined) return toolError("Status is read-only; do not combine it with cancel or timeoutMs.");
        if (runId !== undefined && run?.id !== runId) return toolError("No matching subagent run.");
        const runs = run ? [run.status()] : [];
        const lines = runs.map(({ runId, attached, resultsReady, tasks }) =>
          `${runId} (${resultsReady ? "results ready" : attached ? "attached" : "detached"})\n${tasks.map(({ taskIndex, agent, status }) => `${taskIndex + 1}. ${agent}: ${status}`).join("\n")}`);
        return textResult(lines.join("\n") || "No open subagent runs.", { runs });
      }
      if (cancel && timeoutMs !== undefined) return toolError("Do not combine cancel and timeoutMs.");
      if (!run || run.id !== runId) return toolError("No matching subagent run. Provide a runId or use status: true to find it.");
      if (run.attached) return toolError("This subagent run already has a parent call waiting for it.");
      return render(run, await run.wait(dispatch, signal, cancel, timeoutMs as number | undefined, fork));
    },
  };
  return {
    reply, wait,
    get active() { return current !== undefined; },
    async start(parallel: boolean, tasks: BatchTask[], dispatch: CallerDispatch, signal: AbortSignal, timeoutMs?: number, fork?: Fork) {
      const run = current = new SubagentBatch(parallel, tasks);
      return render(run, await run.wait(dispatch, signal, false, timeoutMs, fork));
    },
    async shutdown() {
      const run = current;
      current = undefined;
      run?.abort.abort();
      await run?.done.promise;
    },
  };
}

export function registerSubagentBatches(pi: ExtensionAPI) {
  const batches = createSubagentBatches();
  const { invoke: reply, ...replyTool } = batches.reply;
  const { invoke: wait, ...waitTool } = batches.wait;
  pi.registerTool({ ...replyTool, async execute(_id, args, signal) { return reply(args, signal); } });
  pi.registerTool({ ...waitTool, async execute(_id, args, signal, _update, ctx) {
    let handoff: ReturnType<typeof createForkHandoff> | undefined;
    return wait(args, signal, (name, input, requestSignal) => ctx.executeTool(name, input, { signal: requestSignal }), false,
      (batchSignal) => (handoff ??= createForkHandoff(ctx, batchSignal))());
  } });
  return batches;
}
