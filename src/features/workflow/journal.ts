import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync } from "node:fs";
import { join } from "node:path";
import type { Recording } from "../../core/workspace-storage.ts";
import { appendWorkspaceRecord, readWorkspaceRecords, recentWorkspaceRecords, workflowRecording, workflowRunDirectory } from "./workspace-journal.ts";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ActivityDispatcher, ActivityRequest } from "./engine.ts";
import { displayLine } from "./catalog.ts";
import { inspectionResult, inspectionText, type AgentInspection } from "./agent-inspection.ts";
import { WORKFLOW_JOURNAL_RECORD_BYTES, workflowJson as json } from "./journal-json.ts";
import { claimJournal } from "./journal-lock.ts";
import { PiToolActivityError } from "./pi-tools.ts";
import { WORKFLOW_AGENT_ATTEMPTS, WORKFLOW_AGENT_LIMIT, WORKFLOW_AGENT_RECORD_LIMIT, canRecoverInterruptedAgent, readAgentCheckpoint, type AgentRecord } from "./agent-scheduler.ts";
import { classifyAgentFailure, readAgentView, workflowAgentKey, type WorkflowAgentView } from "./agent-view.ts";
import { parseWorkflow } from "./script.ts";
import { WORKFLOW_STATE_ACTIVITY, hashStateInput, openWorkflowState, type WorkflowState } from "./state.ts";

const entryType = "factorio.workflow.v1";
const maxActivities = 256;
const maxPayloadBytes = 512 * 1024;
const maxAgentPayloadBytes = 8 * 1024 * 1024;
const runIdPattern = /^[a-f0-9-]{36}$/;
const extensionDigestPattern = /^[a-f0-9]{64}$/;
type Session = Pick<ExtensionContext, "sessionManager"> & Partial<Pick<ExtensionContext, "cwd">>;
type Base = { session: string; id: string; at: number; workspace?: true };
type ReplayTarget = { readonly agentKey: string; readonly phase?: never } | { readonly phase: string; readonly agentKey?: never };
type ReplayLink = ReplayTarget & { readonly runId: string };
export type WorkflowRunLink = ReplayLink | { readonly runId: string; readonly edited: true; readonly parallel?: true; readonly agentKey?: never; readonly phase?: never };
const maxPhaseReviewBytes = 128 * 1024;
const validReplayPhase = (phase: unknown): phase is string => typeof phase === "string" && phase.length <= 160 && !!phase.trim()
  && !/[\x00-\x1f\x7f-\x9f\p{Cf}\u2028\u2029]/u.test(phase);
type InlineSnapshot = { readonly source: string; readonly argsJson?: string; readonly cwd: string };
type Data =
  | { kind: "start"; name: string; sourceHash: string; argsHash: string; replayable: boolean; agentReplay?: true; state?: true; replayOf?: WorkflowRunLink; inline?: InlineSnapshot; extensionDigest?: string }
  | { kind: "resume" }
  | { kind: "stop" }
  | { kind: "agent"; record: AgentRecord }
  | { kind: "activity"; sequence: number; name: string; phase?: string; phaseHash?: string; inputHash: string; stateFrontier?: number }
  | { kind: "retry-subagent"; sequence: number; attempt: number }
  | { kind: "uncertain-subagent"; sequence: number }
  | { kind: "settled"; sequence: number; outcome: "completed" | "failed" | "cancelled"; payload?: string }
  | { kind: "end"; status: "completed" | "failed" | "cancelled"; text: string; agents?: readonly WorkflowAgentView[] };
type RecordEntry = Base & Data;
type Start = Base & Extract<Data, { kind: "start" }>;
type StartedActivity = Base & Extract<Data, { kind: "activity" }>;
type Settlement = Base & Extract<Data, { kind: "settled" }>;
type End = Base & Extract<Data, { kind: "end" }>;
interface RecordedRun {
  start: Start;
  activities: Map<number, StartedActivity>;
  settled: Map<number, Settlement>;
  subagentAttempts: Map<number, number>;
  uncertainSubagents: Set<number>;
  agents: (Base & Extract<Data, { kind: "agent" }>)[];
  end?: End;
  stopRequested?: boolean;
  invalid?: boolean;
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
function bytes(text: string): number { return Buffer.byteLength(text, "utf8"); }

function isReplayLink(link: unknown): link is ReplayLink {
  if (!link || typeof link !== "object") return false;
  const { runId, agentKey, phase } = link as Partial<ReplayLink>;
  return typeof runId === "string" && runIdPattern.test(runId) && (phase === undefined
    ? typeof agentKey === "string" && workflowAgentKey.test(agentKey)
    : agentKey === undefined && validReplayPhase(phase));
}

const isEditedLink = (link: unknown): link is Extract<WorkflowRunLink, { edited: true }> => {
  if (!link || typeof link !== "object") return false;
  const { edited, runId, agentKey, phase, parallel } = link as { edited?: unknown; runId?: unknown; agentKey?: unknown; phase?: unknown; parallel?: unknown };
  return edited === true && (parallel === undefined || parallel === true) && typeof runId === "string" && runIdPattern.test(runId) && agentKey === undefined && phase === undefined;
};

function projectRuns(records: Iterable<unknown>, session?: string, runId?: string): Map<string, RecordedRun> {
  const runs = new Map<string, RecordedRun>();
  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    const data = record as RecordEntry;
    if ((session !== undefined && data.session !== session) || (runId !== undefined && data.id !== runId)
      || typeof data.id !== "string" || !runIdPattern.test(data.id)) continue;
    if (data.kind === "start" && !runs.has(data.id)) {
      const invalid = (data.replayOf !== undefined && !isEditedLink(data.replayOf) && !isReplayLink(data.replayOf))
        || (data.extensionDigest !== undefined && (data.replayable !== true || typeof data.extensionDigest !== "string" || !extensionDigestPattern.test(data.extensionDigest)));
      runs.set(data.id, { start: data, activities: new Map(), settled: new Map(), subagentAttempts: new Map(), uncertainSubagents: new Set(), agents: [], invalid });
      continue;
    }
    const run = runs.get(data.id);
    if (!run) continue;
    if (run.end) { run.invalid = true; continue; }
    if (data.kind === "activity" && data.sequence === run.activities.size + 1 && data.sequence <= maxActivities) run.activities.set(data.sequence, data);
    else if (data.kind === "retry-subagent" && data.sequence === run.activities.size && run.activities.get(data.sequence)?.name === "subagent"
      && !run.stopRequested && !run.settled.has(data.sequence) && !run.uncertainSubagents.has(data.sequence)
      && data.attempt === (run.subagentAttempts.get(data.sequence) ?? 1) + 1 && data.attempt <= WORKFLOW_AGENT_ATTEMPTS) {
      run.subagentAttempts.set(data.sequence, data.attempt);
    } else if (data.kind === "uncertain-subagent" && run.activities.get(data.sequence)?.name === "subagent"
      && !run.settled.has(data.sequence) && !run.uncertainSubagents.has(data.sequence)) run.uncertainSubagents.add(data.sequence);
    else if (data.kind === "settled" && run.activities.has(data.sequence) && !run.settled.has(data.sequence)
      && !run.uncertainSubagents.has(data.sequence)) run.settled.set(data.sequence, data);
    else if (data.kind === "agent" && run.agents.length < WORKFLOW_AGENT_RECORD_LIMIT) run.agents.push(data);
    else if (data.kind === "stop" && !run.stopRequested) run.stopRequested = true;
    else if (data.kind === "end") run.end = data;
    else if (data.kind !== "resume" || run.stopRequested) run.invalid = true;
  }
  return runs;
}

function readRuns(ctx: Session): Map<string, RecordedRun> {
  const manager = ctx.sessionManager;
  if (!manager?.getBranch) return new Map();
  const branch = manager.getBranch();
  const ids = new Set(branch.map((entry) => entry.id));
  const runs = projectRuns(branch.flatMap((entry) => entry.type === "custom" && entry.customType === entryType ? [entry.data] : []), manager.getSessionId());
  // A tree rewind must not hide work already attempted on another branch.
  for (const entry of manager.getEntries()) {
    if (ids.has(entry.id) || entry.type !== "custom" || entry.customType !== entryType || !entry.data || typeof entry.data !== "object") continue;
    const data = entry.data as RecordEntry;
    const run = data.session === manager.getSessionId() && runs.get(data.id);
    if (run) run.invalid = true;
    if (data.session === manager.getSessionId() && data.kind === "start" && isReplayLink(data.replayOf)) {
      const original = runs.get(data.replayOf.runId);
      if (original) original.invalid = true;
    }
  }
  return runs;
}

function requireWorkspaceCheckpoint(ctx: Session, start: Start) {
  if (!start.workspace) return;
  if (!ctx.cwd) throw new Error("Workspace required for this workflow checkpoint.");
  const actual = readWorkspaceRecords(workflowRunDirectory(ctx.cwd, start.id, false), true);
  const expected = ctx.sessionManager.getBranch().flatMap((entry) => {
    if (entry.type !== "custom" || entry.customType !== entryType) return [];
    const data = entry.data as RecordEntry | undefined;
    return data?.session === start.session && data.id === start.id ? [data] : [];
  });
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error("The workspace workflow journal and Pi branch disagree. Check the recorded effects; no activity will be rerun.");
  }
}

export interface WorkflowRunSummary {
  readonly id: string;
  readonly name: string;
  readonly directory?: string;
  readonly status: End["status"] | "interrupted" | "invalid journal";
  readonly diagnostic?: string;
  readonly replayOf?: WorkflowRunLink;
  readonly canPickReplayPhase?: boolean;
  readonly agents: readonly WorkflowAgentView[];
  readonly activities: readonly {
    readonly sequence: number;
    readonly name: string;
    readonly phase?: string;
    readonly outcome?: Settlement["outcome"];
  }[];
}

/** Load only the selected historical agent for terminal display, not model status. */
export function inspectRecordedAgent(ctx: Session, runId: string, key: string): AgentInspection | undefined {
  const run = readRuns(ctx).get(runId);
  if (!run || run.invalid || !run.start.replayable || !workflowAgentKey.test(key)) return undefined;
  try {
    const checkpoint = readAgentCheckpoint(run.agents.filter(({ record }) => record?.key === key).map(({ record }) => record)).get(key);
    if (!checkpoint) return undefined;
    const replay = run.start.agentReplay === true && checkpoint.replayInput && JSON.parse(checkpoint.replayInput);
    const prompt = typeof replay?.input?.task === "string" ? inspectionText(replay.input.task) : undefined;
    const outcome = checkpoint.payload && checkpoint.action !== "restart" ? JSON.parse(checkpoint.payload) : undefined;
    return { prompt, result: outcome?.status === "completed" ? inspectionResult(outcome.value) : undefined };
  } catch { return undefined; }
}

type DisplaySettlement = Pick<WorkflowAgentView, "status" | "diagnostic">;
const displaySettlements = new WeakMap<AgentRecord, DisplaySettlement>();
function displaySettlement(record: Extract<AgentRecord, { kind: "settled" }>): DisplaySettlement {
  const cached = displaySettlements.get(record);
  if (cached) return cached;
  let view: DisplaySettlement = { status: "unknown", diagnostic: "unknown" };
  if (typeof record.payload === "string" && bytes(record.payload) <= WORKFLOW_JOURNAL_RECORD_BYTES) {
    try {
      const value: unknown = JSON.parse(record.payload);
      if (value && typeof value === "object" && "status" in value) {
        if (value.status === "completed" || value.status === "cancelled") view = { status: value.status };
        else if (value.status === "failed" && "message" in value && typeof value.message === "string") {
          view = { status: "failed", diagnostic: classifyAgentFailure(value.message) };
        }
      }
    } catch { /* A malformed result is not a confirmed outcome. */ }
  }
  displaySettlements.set(record, view);
  return view;
}

function projectAgents(entries: RecordedRun["agents"], summaries: unknown): WorkflowAgentView[] {
  const agents = new Map<string, WorkflowAgentView>();
  if (Array.isArray(summaries)) {
    for (const row of summaries.slice(0, WORKFLOW_AGENT_LIMIT)) {
      const view = readAgentView(row);
      if (view && !agents.has(view.key)) agents.set(view.key, view);
    }
  }
  const checkpoint = new Map<string, WorkflowAgentView>();
  const restarting = new Set<string>();
  for (const { at, record } of entries) {
    if (!record || typeof record.key !== "string" || !workflowAgentKey.test(record.key) || agents.has(record.key)
      || !Number.isInteger(record.attempt) || record.attempt < 1 || record.attempt > WORKFLOW_AGENT_ATTEMPTS) continue;
    const prior = checkpoint.get(record.key);
    if (record.kind === "reuse" && !prior) {
      checkpoint.set(record.key, readAgentView({ key: record.key, attempt: 1, phase: record.phase, status: "completed", reused: true, finishedAt: at })!);
    } else if (record.kind === "start") {
      if (prior ? record.attempt !== prior.attempt! + 1 || (record.recovered
        ? prior.finishedAt !== undefined || !record.toolFree
        : !restarting.has(record.key) || prior.finishedAt === undefined)
        : record.attempt !== 1 || checkpoint.size >= WORKFLOW_AGENT_LIMIT) continue;
      restarting.delete(record.key);
      checkpoint.set(record.key, readAgentView({ key: record.key, attempt: record.attempt, phase: record.phase ?? prior?.phase, status: "unknown", startedAt: at, diagnostic: "unknown" })!);
    } else if (prior?.attempt === record.attempt && prior.finishedAt === undefined) {
      if (record.kind === "control" && record.action === "restart") restarting.add(record.key);
      if (record.kind === "settled") {
        const { status, diagnostic } = restarting.has(record.key) ? { status: "unknown", diagnostic: "unknown" } : displaySettlement(record);
        checkpoint.set(record.key, readAgentView({ ...prior, status, diagnostic, finishedAt: at })!);
      }
    }
  }
  return [...agents.values(), ...checkpoint.values()].slice(0, WORKFLOW_AGENT_LIMIT);
}

/** Read-only projection of recent runs. Inputs, output payloads and hashes stay in the journal. */
export function listWorkflowRuns(ctx: Session): WorkflowRunSummary[] {
  const label = (text: unknown, limit = 100) => typeof text === "string" ? displayLine(text, limit) : "";
  const branch = readRuns(ctx);
  const records = new Map(branch);
  if (ctx.cwd) for (const { id, records: rows } of recentWorkspaceRecords(ctx.cwd, 15)) {
    const run = projectRuns(rows, undefined, id).get(id);
    if (!run) continue;
    // Inspection is workspace-wide; edit, resume and replay remain branch-bound.
    const original = branch.get(id);
    records.set(id, { ...run, invalid: run.invalid || original?.invalid,
      start: original ? run.start : { ...run.start, agentReplay: undefined } });
  }
  return [...records.values()].reverse().sort((a, b) => b.start.at - a.start.at).slice(0, 15).map((run) => {
    const { start, activities, settled, end, invalid, agents, stopRequested } = run;
    const agentViews = projectAgents(agents, end?.agents);
    let interruption: string | undefined;
    if (stopRequested) interruption = "Stop was requested before the run finished.";
    else if (!end && !invalid && (settled.size !== activities.size || agentViews.some(({ status }) => status === "unknown"))) {
      try {
        const unknown = [...readAgentCheckpoint(agents.map(({ record }) => record)).values()].filter(({ payload, action }) => payload === undefined || action === "restart");
        const incomplete = [...activities.values()].filter(({ sequence }) => !settled.has(sequence));
        const agentsCanRetry = unknown.every((checkpoint) => canRecoverInterruptedAgent(checkpoint, start.state));
        const stateCanBeChecked = start.state === true && incomplete.length === 1 && incomplete[0].name === WORKFLOW_STATE_ACTIVITY && agentsCanRetry;
        interruption = stateCanBeChecked ? "Resume must verify the private state checkpoint before doing any work."
          : start.replayable && agentsCanRetry && incomplete.every((activity) => canRetrySubagent(activity, run))
            ? "A resume request can retry interrupted agent work. It may repeat earlier changes."
            : "Outcome unknown. Check the recorded activity or agent’s effects; this run cannot resume.";
      } catch { interruption = "Invalid agent checkpoint. This run cannot resume."; }
    }
    return {
      id: start.id,
      name: label(start.name) || "Unnamed workflow",
      ...(start.workspace && { directory: `.pi/extensions/pi-factorio/runs/workflows/${start.id}/` }),
      status: invalid ? "invalid journal" : end?.status ?? "interrupted",
      diagnostic: label(end?.text, 240) || (!end && !invalid ? interruption : undefined),
      ...(isEditedLink(start.replayOf) && { replayOf: { runId: start.replayOf.runId, edited: true as const, ...(start.replayOf.parallel && { parallel: true as const }) } }),
      ...(isReplayLink(start.replayOf) && { replayOf: start.replayOf.phase === undefined
        ? { runId: start.replayOf.runId, agentKey: start.replayOf.agentKey }
        : { runId: start.replayOf.runId, phase: start.replayOf.phase } }),
      ...(start.agentReplay === true && !invalid && !stopRequested && end?.status === "completed" && agents.length > 0 && { canPickReplayPhase: true }),
      agents: agentViews,
      activities: [...activities.values()].map(({ sequence, name, phase }) => ({
        sequence, name: label(name) || "Activity", phase: label(phase) || undefined, outcome: settled.get(sequence)?.outcome,
      })),
    };
  });
}

export interface JournalRun {
  readonly id: string;
  readonly resumed: boolean;
  readonly recoverable: boolean;
  readonly capturesAgentInputs: boolean;
  readonly recordedAgents: readonly AgentRecord[];
  readonly priorAgentViews: readonly WorkflowAgentView[];
  recording(agentKey?: string): Recording | undefined;
  openState(): Promise<WorkflowState>;
  commitAgent(record: AgentRecord): undefined;
  beforeNewAgent(): void;
  recordStop(): void;
  dispatch(dispatch: ActivityDispatcher, beforeNewActivity?: () => void): ActivityDispatcher;
  failure(): Error | undefined;
  diagnostic(error: unknown): string | undefined;
  finish(status: End["status"], text: string, agents?: readonly WorkflowAgentView[]): void;
  release(): void;
}

/** Resolve a draft only in the original session branch, never from model-supplied source. */
export function readInlineResume(ctx: Session, runId: string, cwd: string, maxSourceBytes: number): InlineSnapshot & { edited?: true; parallelFrom?: string } {
  if (!ctx.sessionManager?.getSessionFile()) throw new Error("Workflow recovery requires a saved Pi session.");
  if (!runIdPattern.test(runId)) throw new Error("Invalid run ID.");
  const run = readRuns(ctx).get(runId);
  if (!run || run.invalid || !run.start.replayable || !run.start.inline) throw new Error("No recoverable inline workflow in this Pi session branch.");
  requireWorkspaceCheckpoint({ ...ctx, cwd }, run.start);
  const { source, argsJson, cwd: originalCwd } = run.start.inline;
  if (originalCwd !== cwd) throw new Error("Resume the inline workflow from its original working directory.");
  if (typeof source !== "string" || bytes(source) > maxSourceBytes || hash(source) !== run.start.sourceHash
    || (argsJson !== undefined && (typeof argsJson !== "string" || bytes(argsJson) > 4096))) {
    throw new Error("Invalid inline workflow snapshot.");
  }
  const args = argsJson === undefined ? undefined : JSON.parse(argsJson);
  if (hash(args === undefined ? "" : json(args)) !== run.start.argsHash) throw new Error("Invalid inline workflow arguments snapshot.");
  const link = run.start.replayOf;
  return { source, argsJson, cwd, ...(isEditedLink(link) && (link.parallel ? { parallelFrom: link.runId } : { edited: true as const })) };
}

function inspectEditedSource(ctx: Session, runId: string, cwd: string, maxSourceBytes: number) {
  const snapshot = readInlineResume(ctx, runId, cwd, maxSourceBytes);
  const run = readRuns(ctx).get(runId)!;
  if (parseWorkflow(snapshot.source).meta.parallelRelaunch) throw new Error("Use relaunchFromId for a failed parallel workflow.");
  if (run.stopRequested || (run.end?.status !== "completed" && run.end?.status !== "failed")) {
    throw new Error("Edited reruns require a finished inline run that was not stopped.");
  }
  if (run.activities.size) throw new Error("Edited reruns do not support recorded direct Pi activities.");
  const entries = run.agents.map(({ record }) => record);
  const agents = readAgentCheckpoint(entries);
  if (!agents.size) throw new Error("The original run has no confirmed agent outcomes.");
  let pending: string | undefined;
  let payloadBytes = 0;
  for (const record of entries) {
    if (record.kind === "start" || record.kind === "reuse") {
      if (record.toolFree !== true) throw new Error("The original run contains an agent with tool grants or unverified tool access.");
      if (pending || record.attempt !== 1) throw new Error("Edited reruns require a sequential original run without restarted agents.");
      if (record.kind === "start") { pending = record.key; continue; }
    } else {
      if (record.kind !== "settled" || pending !== record.key) throw new Error("Edited reruns require a sequential original run without agent controls.");
      pending = undefined;
    }
    payloadBytes += bytes(record.payload);
    if (payloadBytes > maxAgentPayloadBytes) throw new Error("Workflow agent checkpoint exceeds its journal limit.");
  }
  if (pending) throw new Error("An original agent outcome is unknown. Edited rerun refused.");
  const checkpoints = [...agents].map(([key, { fingerprint, payload }]) => Object.freeze({ key, fingerprint, payload: payload! }));
  return Object.freeze({ runId, snapshot: Object.freeze(snapshot), checkpoints: Object.freeze(checkpoints), sessionId: ctx.sessionManager.getSessionId(),
    extensionDigest: run.start.extensionDigest });
}

export function preflightEditedRerun(ctx: Session, runId: string, cwd: string, maxSourceBytes: number) {
  const file = ctx.sessionManager?.getSessionFile();
  if (!file) throw new Error("Edited reruns require a saved Pi session.");
  const release = claimJournal(file);
  try {
    requireCurrentDisk(ctx.sessionManager, file);
    return Object.freeze({ ...inspectEditedSource(ctx, runId, cwd, maxSourceBytes), leafId: ctx.sessionManager.getLeafId() });
  } finally { release(); }
}

export type EditedRerunSource = ReturnType<typeof preflightEditedRerun>;

export function openEditedJournal(pi: Pick<ExtensionAPI, "appendEntry">, ctx: Session, base: EditedRerunSource,
  name: string, inline: InlineSnapshot, maxSourceBytes: number): JournalRun {
  const manager = ctx.sessionManager;
  const file = manager?.getSessionFile();
  if (!file) throw new Error("Edited reruns require a saved Pi session.");
  const release = claimJournal(file);
  try {
    requireCurrentDisk(manager, file);
    const current = inspectEditedSource(ctx, base.runId, inline.cwd, maxSourceBytes);
    if (inline.argsJson !== current.snapshot.argsJson || (base.leafId && !manager.getBranch().some(({ id }) => id === base.leafId))
      || JSON.stringify({ ...current, leafId: base.leafId }) !== JSON.stringify(base)) throw new Error("The original run or session branch changed after edited rerun review.");
    return createJournal(pi, ctx, manager, name, hash(inline.source), hash(inline.argsJson === undefined ? "" : json(JSON.parse(inline.argsJson))),
      true, undefined, release, false, { runId: base.runId, edited: true }, [], inline, false, current.extensionDigest);
  } catch (error) { release(); throw error; }
}

function inspectParallelSource(ctx: Session, runId: string, cwd: string, maxSourceBytes: number) {
  const snapshot = readInlineResume(ctx, runId, cwd, maxSourceBytes);
  const run = readRuns(ctx).get(runId)!;
  if (!parseWorkflow(snapshot.source).meta.parallelRelaunch || run.stopRequested || run.end?.status !== "failed" || run.activities.size) {
    throw new Error("Parallel relaunch requires a failed inline run that opted in, with no direct Pi activities or explicit stop.");
  }
  const records = run.agents.map(({ record }) => record);
  const agents = readAgentCheckpoint(records);
  if (records.some(({ kind }) => kind === "control" || kind === "uncertain")) throw new Error("An original agent was controlled or has an unknown outcome. Relaunch refused.");
  const groups = new Map<number, boolean>();
  let size = 0;
  const checkpoints = [...agents].map(([key, { fingerprint, payload, group, toolFree }]) => {
    if (!payload || !group || toolFree !== true) throw new Error("An original agent has unverified tools, group, or outcome. Relaunch refused.");
    if ((size += bytes(payload)) > maxAgentPayloadBytes) throw new Error("Workflow agent checkpoint exceeds its journal limit.");
    const { status } = JSON.parse(payload);
    if (status !== "completed" && status !== "failed") throw new Error("An original agent was cancelled. Relaunch refused.");
    groups.set(group, !!groups.get(group) || status === "failed");
    return Object.freeze({ key, fingerprint, payload, group });
  });
  const ordered = [...groups].sort(([a], [b]) => a - b);
  const failedGroup = ordered.length;
  if (!failedGroup || ordered.some(([group, failed], i) => group !== i + 1 || failed !== (group === failedGroup))) {
    throw new Error("No confirmed failed agent group to relaunch.");
  }
  return Object.freeze({ runId, sessionId: ctx.sessionManager.getSessionId(), snapshot: Object.freeze(snapshot),
    extensionDigest: run.start.extensionDigest, plan: Object.freeze({ checkpoints: Object.freeze(checkpoints), failedGroup }) });
}

export function preflightParallelRelaunch(ctx: Session, runId: string, cwd: string, maxSourceBytes: number) {
  const manager = ctx.sessionManager;
  const file = manager?.getSessionFile();
  if (!file) throw new Error("Parallel relaunch requires a saved Pi session.");
  const release = claimJournal(file);
  try {
    requireCurrentDisk(manager, file);
    return Object.freeze({ ...inspectParallelSource(ctx, runId, cwd, maxSourceBytes), leafId: manager.getLeafId() });
  } finally { release(); }
}

type ParallelRelaunchSource = ReturnType<typeof preflightParallelRelaunch>;
export function openParallelJournal(pi: Pick<ExtensionAPI, "appendEntry">, ctx: Session, base: ParallelRelaunchSource,
  name: string, inline: InlineSnapshot, maxSourceBytes: number): JournalRun {
  const manager = ctx.sessionManager;
  const file = manager?.getSessionFile();
  if (!file) throw new Error("Parallel relaunch requires a saved Pi session.");
  const release = claimJournal(file);
  try {
    requireCurrentDisk(manager, file);
    const current = inspectParallelSource(ctx, base.runId, inline.cwd, maxSourceBytes);
    if (inline.source !== current.snapshot.source || inline.argsJson !== current.snapshot.argsJson
      || (base.leafId && !manager.getBranch().some(({ id }) => id === base.leafId))
      || JSON.stringify({ ...current, leafId: base.leafId }) !== JSON.stringify(base)) throw new Error("The original run or session branch changed after relaunch review.");
    return createJournal(pi, ctx, manager, name, hash(inline.source), hash(inline.argsJson === undefined ? "" : json(JSON.parse(inline.argsJson))),
      true, undefined, release, false, { runId: base.runId, edited: true, parallel: true }, [], inline, false, current.extensionDigest);
  } catch (error) { release(); throw error; }
}

/** Check recovery without appending a journal record. Approval never substitutes for the locked recheck. */
function resumeSnapshot({ interrupted, previous }: ReturnType<typeof inspectResume>) {
  return Object.freeze({ interrupted: Object.freeze(interrupted), extensionDigest: previous.start.extensionDigest });
}

export function preflightWorkflowResume(ctx: Session, name: string, source: string, args: unknown, replayable: boolean, resumeId: string, agentReplay: boolean, inline?: InlineSnapshot) {
  const file = ctx.sessionManager?.getSessionFile();
  if (!file) throw new Error("Workflow recovery requires a saved Pi session.");
  const release = claimJournal(file);
  try { return resumeSnapshot(inspectResume(ctx, file, name, hash(source), hash(args === undefined ? "" : json(args)), replayable, resumeId, agentReplay, inline)); }
  finally { release(); }
}

export async function preflightStateResume(ctx: Session, name: string, source: string, args: unknown, id: string, inline: InlineSnapshot | undefined, signal: AbortSignal) {
  const manager = ctx.sessionManager;
  const file = manager?.getSessionFile();
  if (!file) throw new Error("Workflow state requires a saved Pi session.");
  const release = claimJournal(file);
  try {
    const recovery = inspectResume(ctx, file, name, hash(source), hash(args === undefined ? "" : json(args)), true, id, false, inline, true);
    const { previous } = recovery;
    const store = await openWorkflowState(file, manager.getSessionId(), id, false,
      previous.start.workspace && ctx.cwd ? workflowRunDirectory(ctx.cwd, id, false) : undefined);
    try { await verifyStateCheckpoints(previous, store, signal); }
    finally { await store.close(); }
    return resumeSnapshot(recovery);
  } finally { release(); }
}

async function verifyStateCheckpoints(previous: RecordedRun, state: WorkflowState, signal?: AbortSignal) {
  for (const [sequence, activity] of previous.activities) {
    if (activity.name !== WORKFLOW_STATE_ACTIVITY) continue;
    if ((await state.lookup(`script/${sequence}`, activity.inputHash, signal)).found) continue;
    if (previous.settled.has(sequence) || sequence !== previous.activities.size || !Number.isSafeInteger(activity.stateFrontier)
      || await state.position(signal) !== activity.stateFrontier) {
      throw new Error(`No durable receipt for workflow state #${sequence}. It will not be rerun.`);
    }
  }
}

/** Keep journal entries in the current Pi branch, never in the model's context. */
export function openJournal(
  pi: Pick<ExtensionAPI, "appendEntry">, ctx: Session, name: string, source: string, args: unknown, replayable: boolean, resumeId?: string, agentReplay = false,
  expectedInterrupted: readonly string[] = [], inline?: InlineSnapshot, state = false, extensionDigest?: string,
): JournalRun | undefined {
  const manager = ctx.sessionManager;
  if (!manager?.getSessionId || typeof pi.appendEntry !== "function") {
    if (replayable || resumeId) throw new Error("Workflow recovery requires a Pi session journal.");
    return;
  }
  const sessionFile = manager.getSessionFile?.();
  if ((replayable || resumeId) && !sessionFile) throw new Error("Recoverable workflows require a saved Pi session.");
  const release = (replayable || resumeId) && sessionFile ? claimJournal(sessionFile) : () => {};
  try { return createJournal(pi, ctx, manager, name, hash(source), hash(args === undefined ? "" : json(args)), replayable, resumeId, release, agentReplay, undefined, expectedInterrupted, inline, state, extensionDigest); }
  catch (error) { release(); throw error; }
}

function requireCurrentDisk(manager: Session["sessionManager"], sessionFile: string) {
  const disk = SessionManager.open(sessionFile);
  const localEntries = manager.getEntries();
  const diskEntries = disk.getEntries();
  if (disk.getSessionId() !== manager.getSessionId() || localEntries.length !== diskEntries.length || localEntries.some((entry, i) => entry.id !== diskEntries[i]?.id)) {
    throw new Error("The Pi session changed on disk. Close other copies and reopen this session before recovery.");
  }
}

function inspectReplaySource(ctx: Session, runId: string) {
  const manager = ctx.sessionManager;
  if (!manager?.getSessionFile()) throw new Error("Agent replay requires a saved Pi session.");
  if (typeof runId !== "string" || !runIdPattern.test(runId)) throw new Error("Invalid run ID.");
  const runs = readRuns(ctx);
  const previous = runs.get(runId);
  if (!previous || previous.invalid) throw new Error("No valid workflow run matches this Pi session branch.");
  requireWorkspaceCheckpoint(ctx, previous.start);
  const { start } = previous;
  if (start.agentReplay !== true || !start.replayable || start.replayOf) throw new Error("This run did not opt into agent replay.");
  if (previous.stopRequested) throw new Error("An explicitly stopped run cannot be replayed.");
  if ([...previous.activities.keys()].some((sequence) => !previous.settled.has(sequence))) throw new Error("A prior Pi activity has an unknown outcome. Check its effects before any replay.");
  const agents = readAgentCheckpoint(previous.agents.map(({ record }) => record));
  if ([...agents.values()].some(({ payload, action }) => payload === undefined || action === "restart")) {
    throw new Error("A prior agent attempt has an unknown outcome. Check its effects before any replay.");
  }
  if ([...runs.values()].some(({ start: next, end, invalid, agents }) => next.replayOf?.runId === runId && (!end || invalid
    || [...readAgentCheckpoint(agents.map(({ record }) => record)).values()].some(({ payload, action }) => payload === undefined || action === "restart")))) {
    throw new Error("A linked replay has an unknown outcome. Check its effects before any further replay.");
  }
  return { previous, agents, identity: { sessionId: manager.getSessionId(), leafId: manager.getLeafId(), runId,
    name: start.name, sourceHash: start.sourceHash, argsHash: start.argsHash, extensionDigest: start.extensionDigest } };
}

function readReplayInput(input: string, key: string): { phase?: string; sequence: number } {
  const data = JSON.parse(input);
  if (json(data) !== input || data?.input?.key !== key || !Number.isSafeInteger(data.sequence) || data.sequence < 1
      || (data.phase !== undefined && typeof data.phase !== "string")) throw new Error("Invalid recorded agent input.");
  return data;
}

export function inspectAgentReplay(ctx: Session, runId: string, key: string) {
  if (!isReplayLink({ runId, agentKey: key })) throw new Error("Invalid run ID or agent key.");
  const { agents, identity } = inspectReplaySource(ctx, runId);
  const selected = agents.get(key);
  if (!selected?.payload || !selected.replayInput || JSON.parse(selected.payload).status === "cancelled") {
    throw new Error("No confirmed completed or failed attempt with a recorded input matches that agent key.");
  }
  readReplayInput(selected.replayInput, key);
  return Object.freeze({ ...identity, key, fingerprint: selected.fingerprint, input: selected.replayInput });
}

function inspectPhaseReplaySource(ctx: Session, runId: string) {
  const { previous, agents, identity } = inspectReplaySource(ctx, runId);
  if (previous.end?.status !== "completed") throw new Error("Phase replay requires a completed workflow run.");
  const activities = [...previous.activities.values()];
  if (activities.some(({ phase, phaseHash }) => phase !== undefined && !phaseHash)) {
    throw new Error("Could not verify the phase of a recorded Pi activity.");
  }
  const mixedPhases = new Set(activities.flatMap(({ phaseHash }) => phaseHash === undefined ? [] : [phaseHash]));
  const groups = new Map<string, { key: string; fingerprint: string; input: string; sequence: number; cancelled: boolean }[]>();
  const sequences = new Set<number>();
  for (const [key, value] of agents) {
    if (!value.replayInput) throw new Error("Phase replay requires a recorded input for every original agent.");
    const { phase, sequence } = readReplayInput(value.replayInput, key);
    if (sequences.has(sequence)) throw new Error("Duplicate recorded agent sequence.");
    sequences.add(sequence);
    if (!validReplayPhase(phase)) continue;
    const group = groups.get(phase) ?? [];
    group.push({ key, fingerprint: value.fingerprint, input: value.replayInput, sequence, cancelled: JSON.parse(value.payload!).status === "cancelled" });
    groups.set(phase, group);
  }
  const problem = (phase: string) => {
    const group = groups.get(phase);
    if (!group?.length) return "No recorded workflow agents match that phase.";
    if (mixedPhases.has(hash(phase))) return "Phase replay is only for agent-only phases; this phase ran a direct Pi activity.";
    if (group.some(({ cancelled }) => cancelled)) return "This phase includes a cancelled agent and cannot be replayed.";
    if (group.reduce((total, item) => total + bytes(item.input), 0) > maxPhaseReviewBytes) return "Recorded phase inputs exceed the 128 KiB review limit.";
  };
  return { identity, groups, problem };
}

export function listReplayPhases(ctx: Session, runId: string): string[] {
  const { groups, problem } = inspectPhaseReplaySource(ctx, runId);
  return [...groups.keys()].filter((phase) => !problem(phase));
}

export function inspectPhaseReplay(ctx: Session, runId: string, phase: string) {
  if (!isReplayLink({ runId, phase })) throw new Error("Invalid run ID or phase title.");
  const { identity, groups, problem } = inspectPhaseReplaySource(ctx, runId);
  const issue = problem(phase);
  if (issue) throw new Error(issue);
  const agents = groups.get(phase)!.sort((a, b) => a.sequence - b.sequence)
    .map(({ key, fingerprint, input }) => Object.freeze({ key, fingerprint, input }));
  return Object.freeze({ ...identity, phase, agents: Object.freeze(agents) });
}

export type AgentReplayPlan = ReturnType<typeof inspectAgentReplay>;
export type PhaseReplayPlan = ReturnType<typeof inspectPhaseReplay>;

export function openAgentReplayJournal(pi: Pick<ExtensionAPI, "appendEntry">, ctx: Session, plan: AgentReplayPlan | PhaseReplayPlan, source: string): JournalRun {
  const manager = ctx.sessionManager;
  const file = manager?.getSessionFile();
  if (!file) throw new Error("Agent replay requires a saved Pi session.");
  if (hash(source) !== plan.sourceHash) throw new Error("Workflow source changed since the original run; replay refused.");
  const release = claimJournal(file);
  try {
    requireCurrentDisk(manager, file);
    const current = "key" in plan ? inspectAgentReplay(ctx, plan.runId, plan.key) : inspectPhaseReplay(ctx, plan.runId, plan.phase);
    // A whole-phase plan can exceed the per-record JSON limit; compare the bounded in-memory snapshot.
    if (JSON.stringify(current) !== JSON.stringify(plan)) throw new Error("The session changed after replay review.");
    const replayOf: ReplayLink = "key" in plan ? { runId: plan.runId, agentKey: plan.key } : { runId: plan.runId, phase: plan.phase };
    return createJournal(pi, ctx, manager, plan.name, plan.sourceHash, plan.argsHash, true, undefined, release, false, replayOf, [], undefined, false, current.extensionDigest);
  } catch (error) { release(); throw error; }
}

function canRetrySubagent(activity: StartedActivity, run: RecordedRun): boolean {
  return !run.start.state && activity.name === "subagent" && activity.sequence === run.activities.size && !run.uncertainSubagents.has(activity.sequence)
    && (run.subagentAttempts.get(activity.sequence) ?? 1) < WORKFLOW_AGENT_ATTEMPTS;
}

function inspectResume(ctx: Session, file: string, name: string, sourceHash: string, argsHash: string, replayable: boolean, resumeId: string, agentReplay: boolean, inline?: InlineSnapshot, state = false) {
  requireCurrentDisk(ctx.sessionManager, file);
  const runs = readRuns(ctx);
  const previous = runs.get(resumeId);
  if (!previous) throw new Error("No matching workflow run in this Pi session branch.");
  requireWorkspaceCheckpoint(ctx, previous.start);
  if (previous.stopRequested) throw new Error("An explicitly stopped workflow cannot resume.");
  if (Boolean(previous.start.state) !== state) throw new Error("Workflow state settings changed; cannot safely resume.");
  if (Boolean(previous.start.agentReplay) !== agentReplay) throw new Error("Workflow agent replay settings changed; cannot safely resume.");
  if (isReplayLink(previous.start.replayOf) || [...runs.values()].some(({ start }) => isReplayLink(start.replayOf) && start.replayOf.runId === previous.start.id)) {
    throw new Error("A workflow with a linked agent replay cannot resume as a full run.");
  }
  if (previous.end || previous.invalid) throw new Error("Only an interrupted run with a valid journal can resume.");
  if (!replayable || !previous.start.replayable) throw new Error("This workflow did not opt in to recovery.");
  const recordedInline = previous.start.inline;
  if (Boolean(recordedInline) !== Boolean(inline) || (inline && (recordedInline?.source !== inline.source
    || recordedInline.argsJson !== inline.argsJson || recordedInline.cwd !== inline.cwd))) {
    throw new Error("Workflow inline snapshot changed; cannot safely resume.");
  }
  if (previous.start.name !== name || previous.start.sourceHash !== sourceHash || previous.start.argsHash !== argsHash) {
    throw new Error("Workflow source or arguments changed; cannot safely resume.");
  }
  const interrupted: string[] = [];
  let payloadBytes = 0;
  for (const [sequence, activity] of previous.activities) {
    const result = previous.settled.get(sequence);
    const description = `${displayLine(activity.name)} #${sequence}`;
    if (state && activity.name === WORKFLOW_STATE_ACTIVITY) {
      if (result && (result.outcome !== "completed" || result.payload !== undefined)) throw new Error(`No replayable state checkpoint for ${description}.`);
      continue; // The private state store must confirm the receipt before replay.
    }
    if (!result) {
      if (!canRetrySubagent(activity, previous)) {
        throw new Error(`Outcome unknown for ${description}. Check its effects; it will not be rerun.`);
      }
      interrupted.push(description);
      continue;
    }
    if (result.outcome !== "completed" || typeof result.payload !== "string") throw new Error(`No replayable success for ${description}. It will not be rerun.`);
    payloadBytes += bytes(result.payload);
    if (payloadBytes > maxPayloadBytes || bytes(result.payload) > WORKFLOW_JOURNAL_RECORD_BYTES) throw new Error("Workflow activity checkpoint exceeds its journal limit.");
    try { JSON.parse(result.payload); }
    catch { throw new Error(`Invalid checkpoint for ${description}. Check its effects; it will not be rerun.`); }
  }
  const recordedAgents = previous.agents.map(({ record }) => record);
  let agentPayloadBytes = 0;
  for (const record of recordedAgents) {
    if ((record?.kind === "settled" || record?.kind === "reuse") && typeof record.payload === "string") agentPayloadBytes += bytes(record.payload);
    if (record?.kind === "start" && typeof record.replayInput === "string") agentPayloadBytes += bytes(record.replayInput);
  }
  if (agentPayloadBytes > maxAgentPayloadBytes) throw new Error("Workflow agent checkpoint exceeds its journal limit.");
  for (const [key, checkpoint] of readAgentCheckpoint(recordedAgents)) {
    if (canRecoverInterruptedAgent(checkpoint, state)) interrupted.push(key);
    else if (checkpoint.payload === undefined || checkpoint.action === "restart") {
      throw new Error(`Outcome is unknown for workflow agent ${key}. Check its effects; it will not be rerun.`);
    }
  }
  return { previous, recordedAgents, payloadBytes, agentPayloadBytes, interrupted };
}

function createJournal(
  pi: Pick<ExtensionAPI, "appendEntry">, ctx: Session, manager: Session["sessionManager"], name: string, sourceHash: string,
  argsHash: string, replayable: boolean, resumeId: string | undefined, release: () => void, agentReplay: boolean, replayOf?: WorkflowRunLink,
  expectedInterrupted: readonly string[] = [], inline?: InlineSnapshot, stateEnabled = false, extensionDigest?: string,
): JournalRun {
  const id = resumeId ?? randomUUID();
  const workspaceBacked = !resumeId || readRuns(ctx).get(resumeId)?.start.workspace;
  const directory = ctx.cwd && workspaceBacked ? workflowRunDirectory(ctx.cwd, id, !resumeId) : undefined;
  // Different copies of the Pi file can refer to the same workspace run.
  const unlockWorkspace = directory && replayable ? claimJournal(join(directory, "journal.jsonl")) : undefined;
  const releaseAll = () => { try { unlockWorkspace?.(); } finally { release(); } };
  try {
    return buildJournal(pi, ctx, manager, id, directory, name, sourceHash, argsHash, replayable, resumeId, releaseAll, agentReplay, replayOf, expectedInterrupted, inline, stateEnabled, extensionDigest);
  } catch (error) {
    unlockWorkspace?.();
    throw error;
  }
}

function buildJournal(
  pi: Pick<ExtensionAPI, "appendEntry">, ctx: Session, manager: Session["sessionManager"], id: string, directory: string | undefined,
  name: string, sourceHash: string, argsHash: string, replayable: boolean, resumeId: string | undefined, release: () => void,
  agentReplay: boolean, replayOf: WorkflowRunLink | undefined, expectedInterrupted: readonly string[], inline: InlineSnapshot | undefined, stateEnabled: boolean, extensionDigest: string | undefined,
): JournalRun {
  const sessionId = manager.getSessionId();
  const sessionFile = manager.getSessionFile?.();
  const recovery = resumeId && sessionFile ? inspectResume(ctx, sessionFile, name, sourceHash, argsHash, replayable, resumeId, agentReplay, inline, stateEnabled) : undefined;
  if (recovery && JSON.stringify(recovery.interrupted) !== JSON.stringify(expectedInterrupted)) {
    throw new Error("The interrupted agents changed during resume preflight.");
  }
  const previous = recovery?.previous;
  if (previous && previous.start.extensionDigest !== extensionDigest) throw new Error("Pi’s personal extension selection changed during resume preflight.");
  const recordedAgents = recovery?.recordedAgents ?? [];
  let agentPayloadBytes = recovery?.agentPayloadBytes ?? 0;
  let childDirectory = directory;
  const append = (data: Data) => {
    const record = { session: sessionId, id, at: Date.now(), ...data };
    if (directory) appendWorkspaceRecord(directory, record);
    // Pi's branch records remain the authority for replay, not workspace-wide status.
    if (!directory || replayable) pi.appendEntry(entryType, record);
    if (replayable && sessionFile) {
      const fd = openSync(sessionFile, "r+");
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
  };
  append(previous ? { kind: "resume" } : { kind: "start", name, sourceHash, argsHash, replayable,
    ...(extensionDigest !== undefined && { extensionDigest }), ...(agentReplay && { agentReplay: true }), ...(replayOf && { replayOf }),
    ...(inline && { inline }), ...(stateEnabled && { state: true }), ...(directory && { workspace: true }) });
  let state: WorkflowState | undefined;
  let openingState: Promise<WorkflowState> | undefined;
  let lastFailure: { error: unknown; location: string } | undefined;
  let active = 0;
  let replayed = 0;
  let fatal: Error | undefined;
  let payloadBytes = recovery?.payloadBytes ?? 0;
  const fail = (error: string | Error): never => { fatal ??= typeof error === "string" ? new Error(error) : error; throw fatal; };
  const describe = (request: ActivityRequest) => `${displayLine(request.name)} #${request.sequence}${request.phase ? ` in phase ${displayLine(request.phase)}` : ""}`;
  return {
    id, resumed: Boolean(previous), recoverable: replayable, capturesAgentInputs: agentReplay, release, recordedAgents, priorAgentViews: previous ? projectAgents(previous.agents, undefined) : [],
    recording: (agentKey) => {
      // Legacy interrupted journals still put new children in the workspace.
      childDirectory ??= ctx.cwd && workflowRunDirectory(ctx.cwd, id, true);
      return childDirectory ? workflowRecording(childDirectory, agentKey) : undefined;
    },
    openState() {
      if (!stateEnabled || !sessionFile || !replayable) return Promise.reject(new Error("Workflow state requires opt-in recovery in a saved Pi session."));
      return openingState ??= (async () => {
        const store = await openWorkflowState(sessionFile, sessionId, id, !previous, directory);
        try {
          if (previous) await verifyStateCheckpoints(previous, store);
          return state = store;
        } catch (error) { await store.close(); throw error; }
      })();
    },
    commitAgent(record) {
      if (fatal) throw fatal;
      if (!replayable) {
        // Keep outcome status but do not copy successful outputs into the audit journal.
        if (directory && record.kind !== "reuse") append({ kind: "agent", record: record.kind === "settled"
          ? { ...record, payload: JSON.stringify({ status: JSON.parse(record.payload).status }) } : record });
        return;
      }
      const size = record.kind === "settled" || record.kind === "reuse" ? bytes(record.payload) : record.kind === "start" && record.replayInput ? bytes(record.replayInput) : 0;
      if (agentPayloadBytes + size > maxAgentPayloadBytes) fail("Workflow agent journal reached its 8 MiB data limit.");
      append({ kind: "agent", record });
      agentPayloadBytes += size;
    },
    recordStop() { append({ kind: "stop" }); },
    beforeNewAgent() {
      if (fatal) throw fatal;
      if (previous && replayed !== previous.activities.size) fail("Match all recorded Pi activities before launching a new workflow agent.");
    },
    dispatch: (dispatch, beforeNewActivity) => async (request, signal) => {
      if (fatal) throw fatal;
      signal.throwIfAborted();
      if (request.sequence > maxActivities) fail(`Workflow exceeded its ${maxActivities}-activity journal limit.`);
      const name = request.name;
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) fail("Invalid workflow activity name.");
      if (replayable && active) fail("Recoverable workflows must await each activity before starting another.");
      const isState = name === WORKFLOW_STATE_ACTIVITY;
      if (isState && !state) throw new Error('Declare "workflow_state" in meta.tools before using run state.');
      const inputHash = replayable ? (() => {
        if (isState) return hashStateInput(request.input);
        try { return hash(request.input === undefined ? "" : json(request.input)); }
        catch { return fail(`Cannot record input to ${describe(request)}. No activity was dispatched.`); }
      })() : "";
      const phaseAtStart = request.phase === undefined ? undefined : displayLine(request.phase) || undefined;
      const phaseHash = replayable && request.phase !== undefined ? hash(request.phase) : undefined;
      const recorded = previous ? previous.activities.get(request.sequence) : undefined;
      const result = recorded && previous?.settled.get(request.sequence);
      if (recorded && (recorded.name !== name || recorded.inputHash !== inputHash || recorded.phaseHash !== phaseHash)) {
        fail(`Recovery diverged at ${describe(request)}. No new activity was dispatched.`);
      }
      const retrying = recorded !== undefined && name === "subagent" && result === undefined;
      if (recorded && !retrying) {
        active++;
        try {
          // Keep the same overlap guard during replay as during a live dispatch.
          await Promise.resolve();
          if (fatal) throw fatal;
          signal.throwIfAborted();
          let value: unknown;
          if (isState) {
            const operation = `script/${request.sequence}`;
            try {
              const receipt = await state!.lookup(operation, inputHash, signal);
              if (!receipt.found && (result || recorded.stateFrontier === undefined)) return fail(`No durable receipt for ${describe(request)}.`);
              value = receipt.found ? receipt.value : await state!.execute(operation, request.input, signal, recorded.stateFrontier);
              if (!result) append({ kind: "settled", sequence: request.sequence, outcome: "completed" });
            } catch (error) {
              if (signal.aborted) throw error;
              return fail(error instanceof Error ? error : `Could not recover ${describe(request)}.`);
            }
          } else value = JSON.parse(result!.payload!);
          replayed++;
          return value;
        } finally { active--; }
      }
      if (previous && replayed !== previous.activities.size - (retrying ? 1 : 0)) fail(`Recovery did not match the whole recorded activity prefix before ${describe(request)}.`);
      beforeNewActivity?.();
      const sequence = request.sequence;
      active++;
      try {
        const stateFrontier = isState ? await state!.position(signal) : undefined;
        if (fatal) throw fatal;
        signal.throwIfAborted();
        if (retrying && previous) {
          if (!canRetrySubagent(recorded, previous)) {
            return fail(`No approved retry for ${describe(request)}.`);
          }
          append({ kind: "retry-subagent", sequence, attempt: (previous.subagentAttempts.get(sequence) ?? 1) + 1 });
          replayed++;
        } else append({ kind: "activity", sequence, name, ...(phaseAtStart && { phase: phaseAtStart }), ...(phaseHash && { phaseHash }), inputHash, ...(stateFrontier !== undefined && { stateFrontier }) });
      } catch (error) {
        active--;
        if (signal.aborted) throw error;
        return fail(`Could not journal the start of ${describe(request)}. No activity was dispatched.`);
      }
      const settle = (outcome: Settlement["outcome"], value: unknown) => {
        let payload: string | undefined;
        if (replayable && !isState && outcome === "completed") try {
          const encoded = json(value);
          if (payloadBytes + bytes(encoded) <= maxPayloadBytes) { payload = encoded; payloadBytes += bytes(encoded); }
        } catch { /* preserve live result, but reject future replay */ }
        try { append({ kind: "settled", sequence, outcome, ...(payload !== undefined && { payload }) }); }
        catch { fail(`Could not journal the result of ${describe(request)}. Check its effects before restarting.`); }
      };
      try {
        let value: unknown;
        try { value = isState ? await state!.execute(`script/${sequence}`, request.input, signal) : await dispatch(request, signal); }
        catch (error) {
          lastFailure = { error, location: describe(request) };
          if (isState && !signal.aborted) return fail(error instanceof Error ? error : `Could not confirm ${describe(request)}.`);
          if (name === "subagent" && error instanceof PiToolActivityError) {
            const details = error.result.details as { status?: unknown; results?: { status?: unknown }[] } | undefined;
            if (details?.status === "unknown" || (Array.isArray(details?.results) && details.results.some((entry) => entry?.status === "unknown"))) {
              try { append({ kind: "uncertain-subagent", sequence }); }
              catch { return fail(`Could not journal the unknown outcome of ${describe(request)}. Check its effects before restarting.`); }
              return fail(`Outcome unknown for ${describe(request)}. Check its effects before retrying.`);
            }
          }
          settle(signal.aborted ? "cancelled" : "failed", null);
          throw error;
        }
        settle(signal.aborted ? "cancelled" : "completed", value);
        return value;
      } finally { active--; }
    },
    failure: () => fatal ?? (previous && replayed !== previous.activities.size ? new Error("Workflow ended before matching all recorded activities.") : undefined),
    diagnostic: (error) => lastFailure && Object.is(lastFailure.error, error) ? lastFailure.location : undefined,
    finish: (status, text, agents) => append({ kind: "end", status, text: displayLine(text, 512), ...(agents?.length && { agents }) }),
  };
}
