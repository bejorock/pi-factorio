import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { HUMAN_QUESTION_TOOL } from "../../core/tool-bridge.ts";
import type { AskDialogAdmission } from "../permission/upstream/authority/ask-dialog-queue.ts";
import { showForm } from "./form.ts";
import { registerAskIntegration } from "./integration.ts";
import { questionnaireSchema, validationError, type Answer, type Question, type QuestionnaireInput } from "./questions.ts";

type ClosedStatus = "answered" | "cancelled" | "failed";
type DialogResult<T> = { status: "answered"; value: T } | { status: "cancelled" | "unavailable" | "storage_error" };
class AnswerStorageError extends Error {}

async function selectUntilAborted(
  ui: Pick<ExtensionUIContext, "select">,
  question: string,
  options: string[],
  signal: AbortSignal,
): Promise<string | undefined> {
  if (signal.aborted) return undefined;
  const cancelled = Promise.withResolvers<undefined>();
  const onAbort = () => cancelled.resolve(undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([cancelled.promise, ui.select(question, options, { signal })]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function registerAsk(pi: ExtensionAPI, integration = registerAskIntegration(pi), dialogs?: AskDialogAdmission) {
  const session = new AbortController();
  const waiting = new Set<() => void>();
  let active: Promise<void> | undefined;

  pi.on("session_shutdown", async () => {
    session.abort();
    await active;
  });

  function showNext() {
    if (active || session.signal.aborted) return;
    const next = waiting.values().next().value;
    next?.();
  }

  function emit(channel: string, event: object) {
    try { pi.events.emit(channel, Object.freeze(event)); } catch { /* observers do not own the reply */ }
  }

  async function withDialog<T>(
    ctx: { hasUI: boolean },
    callerSignal: AbortSignal | undefined,
    display: (signal: AbortSignal, requestId: string) => Promise<T | undefined>,
  ): Promise<DialogResult<T>> {
    const signal = callerSignal ? AbortSignal.any([callerSignal, session.signal]) : session.signal;
    if (signal.aborted) return { status: "cancelled" };
    if (!ctx.hasUI) return { status: "unavailable" };

    const result = Promise.withResolvers<DialogResult<T>>();
    const cancelWhileWaiting = () => {
      waiting.delete(start);
      result.resolve({ status: "cancelled" });
    };
    const start = () => {
      waiting.delete(start);
      signal.removeEventListener("abort", cancelWhileWaiting);
      // A shared abort can reach the active form before reaching a waiting signal.
      if (signal.aborted || session.signal.aborted || callerSignal?.aborted) {
        result.resolve({ status: "cancelled" });
        return showNext();
      }
      const finished = Promise.withResolvers<void>();
      active = finished.promise;
      const event = { version: 1, requestId: randomUUID() } as const;
      void (async () => {
        const present = async () => {
          if (signal.aborted) return undefined;
          let status: ClosedStatus = "failed";
          emit("factorio:ask:opened", event);
          try {
            const value = signal.aborted ? undefined : await display(signal, event.requestId);
            status = value === undefined ? "cancelled" : "answered";
            return value;
          } finally {
            emit("factorio:ask:closed", { ...event, status });
          }
        };
        try {
          const value = await (dialogs ? dialogs.run(present, () => undefined, { signal, presentImmediately: true }) : present());
          result.resolve(value === undefined ? { status: "cancelled" } : { status: "answered", value });
        } catch (error) {
          if (error instanceof AnswerStorageError) result.resolve({ status: "storage_error" });
          else result.reject(error);
        } finally {
          active = undefined;
          finished.resolve();
          showNext();
        }
      })();
    };
    waiting.add(start);
    signal.addEventListener("abort", cancelWhileWaiting, { once: true });
    showNext();
    return result.promise;
  }

  async function ask({ questions: entries }: QuestionnaireInput, ctx: ExtensionContext, callerSignal?: AbortSignal) {
    const failure = (error: string) => {
      const text = error === "no_ui" ? "No interactive UI is available."
        : error === "answer_storage" ? "The Ask answer could not be durably confirmed. No answer was returned."
          : `Validation failed: ${error === "duplicate_id" ? "question IDs must be unique within a questionnaire." : error}`;
      return { isError: true, content: [{ type: "text" as const, text }], details: { answers: [], cancelled: false, error } };
    };
    const invalid = validationError(entries);
    if (invalid) return failure(invalid);
    const questions: Question[] = entries.map(({ label, prompt, options }) => ({ header: label, question: prompt, options }));
    const result = await withDialog(ctx, callerSignal, async (signal, requestId) => {
      const dismiss = new AbortController();
      let request: ReturnType<NonNullable<typeof integration>["begin"]>;
      try { request = integration?.begin(requestId, questions, ctx, signal, () => dismiss.abort()); }
      catch { throw new AnswerStorageError(); }
      const uiSignal = request ? AbortSignal.any([signal, dismiss.signal]) : signal;
      let failure = true;
      try {
        let answers: Answer[] | undefined;
        if (ctx.mode === "tui") {
          const form = showForm(ctx.ui, questions, uiSignal, request?.local);
          request?.publish();
          answers = await form;
        } else {
          const selection = (async () => {
            const partial: Answer[] = [];
            for (const [questionIndex, q] of questions.entries()) {
              const options = q.options.map(({ label }) => label);
              const title = `${q.question} (${questionIndex + 1}/${questions.length})`;
              const pending = selectUntilAborted(ctx.ui, title, options, uiSignal);
              request?.picker(questionIndex);
              const answer = await pending;
              if (uiSignal.aborted || answer === undefined) return;
              if (!options.includes(answer)) throw new Error("The reply was not an offered option.");
              partial.push({ questionIndex, kind: "option", answer });
            }
            return partial;
          })();
          request?.publish();
          answers = await selection;
          request?.local(answers);
        }
        failure = false;
        if (!request) return signal.aborted ? undefined : answers;
        if (request.decision.state === "unavailable") throw new AnswerStorageError();
        return request.decision.value;
      } finally { request?.close(failure); }
    });
    if (result.status === "unavailable") return failure("no_ui");
    if (result.status === "storage_error") return failure("answer_storage");
    const answers = result.status === "answered" ? result.value : [];
    const cancelled = result.status === "cancelled";
    const text = cancelled ? "User cancelled the question." : [
      "Questions answered successfully:",
      ...answers.map(({ questionIndex, answer }) => `- ${questions[questionIndex].header}: ${answer}`),
    ].join("\n");
    return { content: [{ type: "text" as const, text }], details: { answers, cancelled } };
  }

  pi.registerTool({
    name: HUMAN_QUESTION_TOOL,
    label: "Ask",
    description: "Ask one to four single-choice questions together. Only supplied options are shown; include alternatives where useful. Use chat for open-ended questions. Answers do not authorize tools or bind future actions. Give each question a unique id, a short tab label, a prompt, and explicit options.",
    promptSnippet: "Ask the user focused single-choice questions via questionnaire, with optional Markdown context in Pi",
    parameters: questionnaireSchema,
    executionMode: "sequential",
    execute(_toolCallId, input, signal, _onUpdate, ctx) {
      return ask(input, ctx, signal);
    },
  });
  return ask;
}
