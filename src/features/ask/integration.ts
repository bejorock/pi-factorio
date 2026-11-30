import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { beginInteraction, interactionId, interactionStore, type InteractionReply, type InteractionStatus } from "../../core/interactions.ts";
import { factorioSettingsPath, isAskAdapter, maxEnabledAskAdapters, readAskAdapters, saveAskAdapters, type AskAdapter } from "../../core/settings.ts";
import type { SettingsSection } from "../../core/settings-panel.ts";
import type { Answer, Question } from "./questions.ts";

const version = 1;
const rpcKey = "factorio:ask:v1";
const channel = (adapter: string, event: string) => `factorio:ask:adapter:${adapter}:${event}`;
const discover = "factorio:ask:adapters:discover";
const unavailable = { status: "unavailable" } as const;
const invalid = { status: "invalid" } as const;

function encodeChoices(choices: unknown): string | undefined {
  if (!Array.isArray(choices) || choices.length < 1 || choices.length > 4) return;
  for (const choice of choices) if (typeof choice !== "string" || choice.length < 1 || choice.length > 120 || Array.from(choice).length > 60) return;
  return JSON.stringify(choices);
}

function questionSnapshot(questions: Question[]) {
  // Previews stay local; skip remote delivery rather than clipping actionable choices.
  if (questions.some(({ options }) => options.length > 128)) return;
  const snapshot = questions.map(({ question, header, options }) => Object.freeze({ question, header,
    options: Object.freeze(options.map(({ label, description }) => Object.freeze({ label, description }))),
  }));
  if (Buffer.byteLength(JSON.stringify(snapshot)) <= 65_536) return Object.freeze(snapshot);
}

function storeFor(ctx: ExtensionContext | undefined) {
  const manager = ctx?.sessionManager;
  const file = manager?.getSessionFile();
  return manager && file ? interactionStore(file, manager.getSessionId(), "ask") : undefined;
}

type Decision = ReturnType<typeof beginInteraction<Answer[]>>;
type Live = { id: string; decision: Decision; submit: (submissionId: string, choices: unknown) => InteractionReply; offered: Set<string> };

/** Connect only explicitly opted-in, trusted, in-process extensions. No model tool is registered. */
export function registerAskIntegration(pi: ExtensionAPI, settingsPath = factorioSettingsPath) {
  const off = new Map<string, () => void>();
  let ctx: ExtensionContext | undefined;
  let configuredAdapters: readonly AskAdapter[] = [];
  let live: Live | undefined;
  let stopped = false;
  const emit = (name: string, value: object) => {
    try { pi.events.emit(name, Object.freeze(value)); } catch { /* one adapter cannot affect Ask */ }
  };
  const rpc = (context: ExtensionContext, key: string, data: object) => {
    if (context.mode === "rpc") try { context.ui.setStatus(key, JSON.stringify({ version, ...data })); } catch { /* status is queryable */ }
  };
  const status = (id: string): InteractionStatus => {
    if (live?.id === id && live.decision.state === "open") return { state: "open" };
    if (live?.id === id && live.decision.state === "unavailable") return { state: "unavailable" };
    return storeFor(ctx)?.status(id) ?? { state: "unavailable" };
  };
  function collectAdapters(): Map<string, AskAdapter | null> {
    const found = new Map<string, AskAdapter | null>();
    let collecting = true;
    if (!pi.events) return found;
    emit(discover, { version, reply(adapter: unknown) {
      if (!collecting || !isAskAdapter(adapter)) return;
      const { id, label } = adapter;
      if (found.has(id)) found.set(id, null); // Ambiguous IDs never receive questions.
      else if (found.size < 64) found.set(id, { id, label });
    } });
    collecting = false;
    return found;
  }
  function receive(id: string, request: unknown) {
    if (stopped || !request || typeof request !== "object") return;
    const { action, requestId, submissionId, choices, reply } = request as Record<string, unknown>;
    if (typeof reply !== "function") return;
    let result: InteractionStatus | InteractionReply;
    if (action === "status") result = interactionId(requestId) ? status(requestId) : { state: "not_found" };
    else if (action === "submitAnswer") {
      if (!interactionId(requestId) || !interactionId(submissionId)) result = invalid;
      else if (live?.id === requestId && live.decision.state === "open") {
        result = live.offered.has(id) ? live.submit(submissionId, choices) : { status: "closed" };
      }
      else {
        const json = encodeChoices(choices);
        result = json === undefined ? invalid : storeFor(ctx)?.retry(requestId, submissionId, json) ?? unavailable;
      }
    } else result = invalid;
    try { void Promise.resolve(reply(Object.freeze(result))).catch(() => {}); }
    catch { /* the adapter can retry with the same submission ID */ }
  }
  function activate(enabled: readonly AskAdapter[], available: Map<string, AskAdapter | null>) {
    const ids = enabled.map(({ id }) => id).filter((id) => available.get(id));
    for (const [id, unsubscribe] of off) if (!ids.includes(id)) { unsubscribe(); off.delete(id); }
    for (const id of ids) if (!off.has(id)) off.set(id, pi.events.on(channel(id, "request"), (request) => receive(id, request)));
    return ids;
  }
  pi.on("session_start", async (_event, context) => {
    ctx = context;
    configuredAdapters = await readAskAdapters(settingsPath()).catch(() => []);
    if (!stopped && configuredAdapters.length) activate(configuredAdapters, collectAdapters());
  });
  pi.registerCommand("factorio-ask-status", {
    description: "Query an opted-in Factorio Ask request (RPC clients)",
    handler: async (args, context) => {
      if (context.mode !== "rpc") return;
      const requestId = args.trim();
      if (!interactionId(requestId)) return;
      ctx = context;
      rpc(context, `${rpcKey}:status`, { requestId, ...status(requestId) });
    },
  });
  pi.on("session_shutdown", () => {
    stopped = true;
    for (const unsubscribe of off.values()) unsubscribe();
    off.clear();
    ctx = undefined;
  });
  return {
    async settingsSection(path: string, canSave: () => boolean): Promise<SettingsSection> {
      let enabled = await readAskAdapters(path);
      let available = collectAdapters();
      const configured = (id: string) => enabled.some((entry) => entry.id === id);
      const labelOf = (adapter: AskAdapter) => {
        const labels = new Map([...enabled, ...[...available.values()].filter((entry) => entry !== null)].map(({ id, label }) => [id, label]));
        return [...labels.values()].filter((label) => label.toLowerCase() === adapter.label.toLowerCase()).length > 1
          ? `${adapter.label} (${adapter.id})` : adapter.label;
      };
      const disconnected = () => enabled.filter(({ id }) => !available.get(id)).map(({ label }) => label);
      return { title: "Ask integrations", rows: [{
        label: "Answer adapters",
        value: () => {
          const active = enabled.filter(({ id }) => available.get(id)).map((entry) => available.get(entry.id)!.label);
          const missing = disconnected();
          return [...active, ...missing.map((label) => `${label} (not loaded)`)].join(", ") || "Off";
        },
        help: () => enabled.length || [...available.values()].some(Boolean)
          ? "Enabled adapters receive question text in saved sessions. Changes apply to the next Ask."
          : "No compatible adapter loaded. Install a trusted Ask adapter to enable it here.",
        choices: () => [
          ...[...available.values()].filter((entry) => entry !== null).filter((entry) => !configured(entry.id) && enabled.length < maxEnabledAskAdapters)
            .sort((a, b) => a.label.localeCompare(b.label)).map((entry) => ({ value: entry.id, label: `Enable ${labelOf(entry)}`, description: "Share question text and allow human replies" })),
          ...enabled.map((entry) => ({ value: entry.id, label: `Disable ${labelOf(available.get(entry.id) ?? entry)}`,
            description: available.get(entry.id) ? "Loaded" : "Not loaded or adapter ID is ambiguous" })),
        ],
        async save(id) {
          if (stopped || !canSave()) throw new Error("Pi is busy or closing; no settings were changed.");
          const removing = configured(id);
          const current = collectAdapters();
          const adapter = current.get(id);
          let next: AskAdapter[];
          if (removing) next = enabled.filter((entry) => entry.id !== id);
          else {
            if (!adapter || adapter.label !== available.get(id)?.label || enabled.length >= maxEnabledAskAdapters) {
              throw new Error("This adapter changed or is no longer loaded. Reopen /factorio-config.");
            }
            next = [...enabled, adapter];
          }
          await saveAskAdapters(path, next, enabled);
          enabled = next;
          available = current;
          configuredAdapters = enabled;
          if (!stopped) activate(enabled, available);
        },
      }] };
    },
    begin(requestId: string, questions: Question[], context: ExtensionContext, signal: AbortSignal, dismiss: () => void) {
      ctx = context;
      if (stopped || signal.aborted || !configuredAdapters.length) return;
      const store = storeFor(context);
      if (!store) return;
      const adapters = activate(configuredAdapters, collectAdapters());
      if (!adapters.length || stopped || signal.aborted) return;
      const decision = beginInteraction<Answer[]>(store, requestId);
      const snapshot = questionSnapshot(questions);
      function submit(submissionId: string, choices: unknown): InteractionReply {
        const json = encodeChoices(choices);
        if (json === undefined || !Array.isArray(choices)) return invalid;
        if (decision.state !== "open") return decision.submit(submissionId, json, []);
        if (signal.aborted) { decision.close("cancelled"); return { status: "closed" }; }
        if (questions.length !== choices.length || questions.some((q, i) => !q.options.some(({ label }) => label === choices[i]))) return invalid;
        const result = decision.submit(submissionId, json, choices.map((answer, questionIndex) => ({ questionIndex, kind: "option", answer })));
        if (result.status === "accepted" || result.status === "unavailable") dismiss();
        return result;
      }
      const item = { id: requestId, decision, submit, offered: new Set<string>() };
      live = item;
      const cancel = () => decision.close("cancelled");
      signal.addEventListener("abort", cancel, { once: true });
      return {
        decision,
        local(answers: Answer[] | undefined) {
          if (!answers) cancel();
          else submit(randomUUID(), answers.map(({ answer }) => answer));
        },
        picker(questionIndex: number) {
          if (decision.state === "open" && !signal.aborted) rpc(context, `${rpcKey}:picker`, { requestId, questionIndex });
        },
        publish() {
          if (decision.state !== "open") return;
          if (snapshot) for (const id of adapters) {
            if (decision.state !== "open") break;
            item.offered.add(id);
            emit(channel(id, "opened"), { version, requestId, questions: snapshot });
          }
        },
        close(failure: boolean) {
          decision.close(failure ? "failed" : "cancelled");
          signal.removeEventListener("abort", cancel);
          if (live === item) live = undefined;
          const state = decision.state;
          rpc(context, rpcKey, { requestId, state });
          for (const id of item.offered) emit(channel(id, "closed"), { version, requestId, state });
        },
      };
    },
  };
}
