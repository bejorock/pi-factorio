import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { showForm } from "./form.ts";
import { createMoshiCard } from "./moshi.ts";
import { questionnaire, validationError, type Answer, type Question } from "./questions.ts";

type ClosedStatus = "answered" | "cancelled" | "failed";
type DialogResult<T> = { status: "answered"; value: T } | { status: "cancelled" | "unavailable" };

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

export function registerAsk(pi: ExtensionAPI) {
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
        let status: ClosedStatus = "failed";
        try {
          emit("factorio:ask:opened", event);
          const value = signal.aborted ? undefined : await display(signal, event.requestId);
          if (signal.aborted || value === undefined) {
            status = "cancelled";
            result.resolve({ status });
          } else {
            status = "answered";
            result.resolve({ status, value });
          }
        } catch (error) {
          result.reject(error);
        } finally {
          emit("factorio:ask:closed", { ...event, status });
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

  async function ask({ questions }: { questions: Question[] }, ctx: ExtensionContext, callerSignal?: AbortSignal) {
    const failure = (error: string) => {
      const text = error === "no_ui" ? "No interactive UI is available." : `Validation failed: ${error}`;
      return { isError: true, content: [{ type: "text" as const, text }], details: { answers: [], cancelled: false, error } };
    };
    const invalid = validationError(questions);
    if (invalid) return failure(invalid);
    const result = await withDialog(ctx, callerSignal, async (signal, requestId) => {
      if (ctx.mode === "tui") {
        let card: ReturnType<typeof createMoshiCard>;
        try { card = createMoshiCard(ctx, `ask-${requestId}`, questions); } catch { /* terminal still works */ }
        return showForm(ctx.ui, questions, signal, card);
      }
      const answers: Answer[] = [];
      for (const [questionIndex, q] of questions.entries()) {
        const options = q.options.map(({ label }) => label);
        const answer = await selectUntilAborted(ctx.ui, `${q.question} (${questionIndex + 1}/${questions.length})`, options, signal);
        if (signal.aborted || answer === undefined) return;
        if (!options.includes(answer)) throw new Error("The reply was not an offered option.");
        answers.push({ questionIndex, kind: "option", answer });
      }
      return answers;
    });
    if (result.status === "unavailable") return failure("no_ui");
    const answers = result.status === "answered" ? result.value : [];
    const cancelled = result.status === "cancelled";
    const text = cancelled ? "User cancelled the question." : [
      "Questions answered successfully:",
      ...answers.map(({ questionIndex, answer }) => `- ${questions[questionIndex].header}: ${answer}`),
    ].join("\n");
    return { content: [{ type: "text" as const, text }], details: { answers, cancelled } };
  }

  pi.registerTool({
    name: "ask",
    label: "Ask",
    description: "Ask one to four single-choice questions together. Only supplied options are shown; include alternatives where useful. Use chat for open-ended questions. Answers do not authorize tools or bind future actions.",
    promptSnippet: "Ask the user focused single-choice questions, with optional Markdown context",
    parameters: questionnaire,
    execute(_toolCallId, input, signal, _onUpdate, ctx) {
      return ask(input, ctx, signal);
    },
  });
  return ask;
}
