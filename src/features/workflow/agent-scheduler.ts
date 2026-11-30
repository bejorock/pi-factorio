import { WORKFLOW_JOURNAL_RECORD_BYTES, workflowJson } from "./journal-json.ts";
import type { WorkflowPause } from "./pause.ts";

export const WORKFLOW_AGENT_LIMIT = 1_000;
export const WORKFLOW_AGENT_CONCURRENCY = 16;
export const WORKFLOW_AGENT_ATTEMPTS = 6;
export const WORKFLOW_AGENT_RECORD_LIMIT = WORKFLOW_AGENT_LIMIT * WORKFLOW_AGENT_ATTEMPTS * 3;
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const fingerprintPattern = /^[a-f0-9]{64}$/;

export interface AgentSpec {
  readonly key: string;
  /** SHA-256 of the full approved task, inputs, and execution configuration. */
  readonly fingerprint: string;
  readonly replayInput?: string;
  readonly group?: number;
  /** Bounded terminal label, not part of checkpoint identity. */
  readonly phase?: string;
  /** The runner exposes neither native tool grants nor caller endpoints; structured output is only a result submission. */
  readonly toolFree?: true;
}

export type AgentSettlement =
  | { status: "completed"; value: unknown }
  | { status: "failed"; message: string }
  | { status: "cancelled" };
export type AgentOutcome = AgentSettlement | { status: "unknown" };
export type AgentRecord =
  | (AgentSpec & { readonly kind: "start"; readonly attempt: number; readonly recovered?: true })
  | (AgentSpec & { readonly kind: "reuse"; readonly attempt: 1; readonly toolFree: true; readonly payload: string })
  | { readonly kind: "control"; readonly key: string; readonly attempt: number; readonly action: AgentControl }
  | { readonly kind: "settled"; readonly key: string; readonly attempt: number; readonly payload: string }
  | { readonly kind: "uncertain"; readonly key: string; readonly attempt: number };
export type AgentControl = "stop" | "restart";
export type LaunchAgent = (signal: AbortSignal, attempt: number) => AgentOutcome | Promise<AgentOutcome>;

interface SchedulerOptions {
  recorded?: readonly AgentRecord[];
  recoverInterrupted?: boolean;
  /** Synchronous persistence boundary. Return only after the record is durable. */
  commit: (record: AgentRecord) => undefined;
  signal?: AbortSignal;
  beforeNewAgent?: () => void;
  pause?: WorkflowPause;
}

interface Checkpoint {
  fingerprint: string;
  group?: number;
  replayInput?: string;
  toolFree?: true;
  attempt: number;
  action?: AgentControl;
  payload?: string;
  uncertain?: true;
}
export function canRecoverInterruptedAgent({ payload, action, attempt, toolFree, uncertain }: Checkpoint, stateful = false): boolean {
  return !uncertain && payload === undefined && action === undefined && (!stateful || toolFree === true) && attempt < WORKFLOW_AGENT_ATTEMPTS;
}
type Admission = { instance: string; ready(): boolean };
interface Work extends AgentSpec {
  attempt: number;
  admission?: Admission;
  recovered?: true;
  launch: LaunchAgent;
  resolve: (result: AgentOutcome) => void;
  reject: (error: Error) => void;
}
interface Running {
  job: Work;
  controller: AbortController;
  action?: AgentControl;
}
const cancelled = (): AgentSettlement => ({ status: "cancelled" });
const failed = (message: string): AgentSettlement => ({ status: "failed", message });

function encodeOutcome(value: AgentSettlement): string {
  const status = Object.getOwnPropertyDescriptor(value, "status")?.value;
  if (status === "cancelled") return workflowJson(cancelled());
  if (status === "failed") {
    const message = Object.getOwnPropertyDescriptor(value, "message")?.value;
    if (typeof message === "string" && message.trim()) return workflowJson(failed(message.slice(0, 1_024)));
  } else if (status === "completed") {
    const result = Object.getOwnPropertyDescriptor(value, "value");
    if (result && "value" in result && result.value !== undefined) return workflowJson({ status, value: result.value }, true);
  }
  throw new Error("Invalid agent outcome.");
}

export function readAgentCheckpoint(entries: readonly AgentRecord[]): Map<string, Checkpoint> {
  const invalid = () => new Error("Invalid agent checkpoint.");
  const items = new Map<string, Checkpoint>();
  if (entries.length > WORKFLOW_AGENT_RECORD_LIMIT) throw invalid();
  for (const record of entries) {
    if (!record || typeof record.key !== "string" || !keyPattern.test(record.key)
        || !Number.isInteger(record.attempt) || record.attempt < 1 || record.attempt > WORKFLOW_AGENT_ATTEMPTS) throw invalid();
    if ((record.kind === "start" || record.kind === "reuse") && record.group !== undefined &&
      (!Number.isSafeInteger(record.group) || record.group < 1 || record.group > WORKFLOW_AGENT_LIMIT || record.toolFree !== true)) throw invalid();
    const previous = items.get(record.key);
    if (record.kind === "reuse") {
      if (previous || record.attempt !== 1 || record.toolFree !== true || record.replayInput !== undefined
        || typeof record.fingerprint !== "string" || !fingerprintPattern.test(record.fingerprint)
        || typeof record.payload !== "string" || Buffer.byteLength(record.payload) > WORKFLOW_JOURNAL_RECORD_BYTES
        || items.size >= WORKFLOW_AGENT_LIMIT) throw invalid();
      try {
        const outcome = JSON.parse(record.payload);
        if (outcome.status !== "completed" || encodeOutcome(outcome) !== record.payload) throw invalid();
      } catch { throw invalid(); }
      items.set(record.key, { fingerprint: record.fingerprint, attempt: 1, group: record.group, toolFree: true, payload: record.payload });
    } else if (record.kind === "start") {
      if (typeof record.fingerprint !== "string" || !fingerprintPattern.test(record.fingerprint)
        || (record.replayInput !== undefined && (typeof record.replayInput !== "string" || Buffer.byteLength(record.replayInput) > WORKFLOW_JOURNAL_RECORD_BYTES))) throw invalid();
      if ((record.toolFree !== undefined && record.toolFree !== true) || (record.recovered !== undefined && record.recovered !== true)) throw invalid();
      if (previous ? record.attempt !== previous.attempt + 1 || record.replayInput !== undefined || previous.fingerprint !== record.fingerprint
        || previous.group !== record.group || (previous.toolFree !== undefined && previous.toolFree !== record.toolFree)
        || (record.recovered ? !canRecoverInterruptedAgent(previous) || previous.toolFree !== record.toolFree
          : previous.action !== "restart" || previous.payload === undefined)
        : record.attempt !== 1 || record.recovered || items.size >= WORKFLOW_AGENT_LIMIT) throw invalid();
      items.set(record.key, { fingerprint: record.fingerprint, attempt: record.attempt, group: record.group, toolFree: record.toolFree,
        replayInput: previous?.replayInput ?? record.replayInput });
    } else {
      if (!previous || record.attempt !== previous.attempt || previous.payload !== undefined || previous.uncertain) throw invalid();
      if (record.kind === "control") {
        if (previous.action || (record.action !== "stop" && (record.action !== "restart" || record.attempt === WORKFLOW_AGENT_ATTEMPTS))) throw invalid();
        previous.action = record.action;
      } else if (record.kind === "settled") {
        if (typeof record.payload !== "string" || Buffer.byteLength(record.payload) > WORKFLOW_JOURNAL_RECORD_BYTES) throw invalid();
        try {
          const outcome = JSON.parse(record.payload);
          if (encodeOutcome(outcome) !== record.payload || (previous.action && outcome.status !== "cancelled")) throw invalid();
        } catch { throw invalid(); }
        previous.payload = record.payload;
      } else if (record.kind === "uncertain") previous.uncertain = true;
      else throw invalid();
    }
  }
  return items;
}

/** Internal run-local scheduler. The host owns session identity and the durable commit implementation. */
export function createWorkflowAgentScheduler({ recorded = [], recoverInterrupted = false, commit, signal, beforeNewAgent, pause }: SchedulerOptions) {
  const previous = readAgentCheckpoint(recorded);
  const unknown = ({ payload, action }: Checkpoint) => payload === undefined || action === "restart";
  const recovering = new Set([...previous].filter(([, checkpoint]) => recoverInterrupted && canRecoverInterruptedAgent(checkpoint)).map(([key]) => key));
  const uncertain = [...previous].some(([key, checkpoint]) => unknown(checkpoint) && !recovering.has(key));
  const submitted = new Set<string>();
  const abort = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  const queue: Work[] = [];
  const drained = Promise.withResolvers<void>();
  let unmatched = previous.size;
  let newAgents = 0;
  const running = new Map<string, Running>();
  let fatal: Error | undefined;
  let queueTimer: ReturnType<typeof setTimeout> | undefined;

  function flushCancelled() {
    clearTimeout(queueTimer);
    for (const job of queue.splice(0)) {
      if (fatal) job.reject(fatal);
      else job.resolve(cancelled());
    }
    if (!running.size) drained.resolve();
  }
  lifetime.addEventListener("abort", flushCancelled, { once: true });
  if (lifetime.aborted) flushCancelled();

  function stopOnError(message: string) {
    fatal ??= new Error(message);
    abort.abort();
    return fatal;
  }

  const persist = (record: AgentRecord, what: string): void => {
    try {
      if (commit(record) !== undefined) throw new Error("Invalid synchronous journal adapter.");
    } catch { throw stopOnError(`Could not commit agent ${what} to the journal.`); }
  };

  async function execute(job: Work): Promise<void> {
    const { key, fingerprint, attempt } = job;
    const current: Running = { job, controller: new AbortController() };
    running.set(key, current);
    const attemptSignal = AbortSignal.any([lifetime, current.controller.signal]);
    try {
      persist({ kind: "start", key, fingerprint, attempt, ...(job.phase && { phase: job.phase }), ...(job.group !== undefined && { group: job.group }), ...(attempt === 1 && job.replayInput !== undefined && { replayInput: job.replayInput }),
        ...(job.toolFree && { toolFree: job.toolFree }), ...(job.recovered && { recovered: job.recovered }) }, "start");
      delete job.recovered;
      let outcome: AgentOutcome;
      try { outcome = attemptSignal.aborted ? cancelled() : await job.launch(attemptSignal, attempt); }
      catch { outcome = failed("Agent attempt raised an error."); }
      if (outcome.status === "unknown") {
        persist({ kind: "uncertain", key, attempt }, "unknown outcome");
        throw stopOnError(`Outcome unknown for workflow agent ${key}. Check its effects before retrying.`);
      }
      if (fatal) throw fatal;
      if (attemptSignal.aborted) outcome = cancelled();
      let payload: string;
      try { payload = encodeOutcome(outcome); }
      catch { payload = encodeOutcome(failed("Agent result is not valid bounded JSON.")); }
      persist({ kind: "settled", key, attempt, payload }, "result");
      if (current.action === "restart" && !lifetime.aborted) {
        job.attempt++;
        queue.unshift(job);
      } else {
        recovering.delete(key);
        job.resolve(JSON.parse(payload) as AgentSettlement);
      }
    } catch (error) {
      job.reject(error instanceof Error ? error : new Error("Agent scheduling failed."));
    } finally {
      running.delete(key);
      if (lifetime.aborted) flushCancelled();
      else pump();
    }
  }

  let pumping = false;
  function pump() {
    if (pumping) return;
    clearTimeout(queueTimer);
    pumping = true;
    try {
      const checked = new Set([...running.values()].flatMap(({ job }) => job.admission ? [job.admission.instance] : []));
      let blocked = false;
      for (let i = 0; !lifetime.aborted && !pause?.paused && running.size < WORKFLOW_AGENT_CONCURRENCY && i < queue.length;) {
        const job = queue[i]!;
        if (recovering.size && !recovering.has(job.key)) { i++; continue; }
        try {
          if (job.admission) {
            const { instance, ready } = job.admission;
            if (checked.has(instance)) { i++; continue; }
            checked.add(instance);
            if (!ready()) { blocked = true; i++; continue; }
          }
        } catch (error) {
          queue.splice(i, 1);
          blocked = true;
          job.reject(error instanceof Error ? error : new Error("Could not access the named subagent queue."));
          continue;
        }
        queue.splice(i, 1);
        void execute(job);
      }
      if (blocked && !lifetime.aborted && !pause?.paused && running.size < WORKFLOW_AGENT_CONCURRENCY) queueTimer = setTimeout(pump, 100);
    } finally { pumping = false; }
  }
  const unsubscribe = pause?.onChange(pump);
  function canControl(key: string, attempt: number, action: AgentControl): boolean {
    const current = running.get(key);
    return !lifetime.aborted && !!current && current.job.attempt === attempt && !current.action
      && (action === "stop" || (action === "restart" && attempt < WORKFLOW_AGENT_ATTEMPTS));
  }

  return {
    canControl,
    control(key: string, attempt: number, action: AgentControl): boolean {
      if (!canControl(key, attempt, action)) return false;
      const current = running.get(key)!;
      try { persist({ kind: "control", key, attempt, action }, "control"); }
      catch { return false; } // A failed durable control aborts the scheduler, never restarts a child.
      current.action = action;
      current.controller.abort();
      return true;
    },
    async submit({ key, fingerprint, replayInput, toolFree, phase, group }: AgentSpec, launch: LaunchAgent,
      validateReplay?: (value: unknown) => void, admission?: Admission): Promise<AgentOutcome> {
      if (fatal) throw fatal;
      if (lifetime.aborted) return cancelled();
      if (typeof key !== "string" || !keyPattern.test(key) || typeof fingerprint !== "string" || !fingerprintPattern.test(fingerprint)) throw new Error("Invalid workflow agent key or fingerprint.");
      if (submitted.has(key)) throw new Error(`Workflow agent ${key} was already submitted.`);
      const prior = previous.get(key);
      if (prior) {
        if (prior.fingerprint !== fingerprint || prior.group !== group) throw stopOnError(`Workflow agent ${key} changed since checkpoint.`);
        if (!uncertain && recovering.has(key)) {
          if (toolFree !== prior.toolFree) throw stopOnError(`Workflow agent ${key} changed its tool grants since checkpoint.`);
          submitted.add(key);
          unmatched--;
          const { promise, resolve, reject } = Promise.withResolvers<AgentOutcome>();
          queue.push({ key, fingerprint, toolFree, phase, group, admission, recovered: true, attempt: prior.attempt + 1, launch, resolve, reject });
          pump();
          return promise;
        }
        const outcome: AgentOutcome = unknown(prior) ? { status: "unknown" } : JSON.parse(prior.payload!) as AgentSettlement;
        if (outcome.status === "completed" && validateReplay) {
          try { validateReplay(outcome.value); }
          catch { throw stopOnError(`Workflow agent ${key} has invalid structured output in its checkpoint.`); }
        }
        submitted.add(key);
        unmatched--;
        return outcome;
      }
      if (uncertain) throw new Error("Cannot schedule new work while a prior agent outcome is unknown.");
      if (unmatched) throw new Error("Match all recorded agents before scheduling new work.");
      if (previous.size + newAgents === WORKFLOW_AGENT_LIMIT) throw new Error(`Workflow agent run limit (${WORKFLOW_AGENT_LIMIT}) reached.`);
      beforeNewAgent?.();
      submitted.add(key);
      newAgents++;
      const { promise, resolve, reject } = Promise.withResolvers<AgentOutcome>();
      queue.push({ key, fingerprint, replayInput, toolFree, phase, group, admission, attempt: 1, launch, resolve, reject });
      pump();
      return promise;
    },
    /** A host must check this before committing successful workflow completion. */
    failure(): Error | undefined {
      return fatal ?? (uncertain ? new Error("At least one recorded agent outcome is unknown.")
        : unmatched ? new Error("The workflow did not match all recorded agents.")
        : recovering.size ? new Error("An interrupted agent has not settled after relaunch.") : undefined);
    },
    /** Close admission and wait until all started attempts have settled and cleaned up. */
    async close(): Promise<void> { unsubscribe?.(); abort.abort(); await drained.promise; },
  };
}
