import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { framedPanel, panelCursor, panelKeys } from "../../core/panel-style.ts";
import { statusStyle, type ToolCardRow } from "../../core/tool-cards.ts";
import { childProgressLabel, type ChildProgress } from "../../core/child-progress.ts";
import { browserOverlay, panelBodyRows } from "../../core/panel-layout.ts";
import { listChildTranscripts } from "../../core/transcript.ts";
import { showTranscript } from "../../core/transcript-panel.ts";
import { recordingKey } from "../../core/workspace-storage.ts";
import type { SubagentActivity } from "../subagents/runner.ts";
import type { AgentInspection } from "./agent-inspection.ts";
import type { AgentControl } from "./agent-scheduler.ts";
import { agentDiagnostic, agentElapsed, workflowAgentStatuses, type WorkflowAgentStatus, type WorkflowAgentView } from "./agent-view.ts";
import { displayLine } from "./catalog.ts";
import { inspectRecordedAgent, listReplayPhases, listWorkflowRuns, type WorkflowRunSummary } from "./journal.ts";
import type { WorkflowProgress } from "./script.ts";
import { workflowRunDirectory } from "./workspace-journal.ts";

interface RunView extends Omit<WorkflowRunSummary, "status"> {
  readonly status: WorkflowRunSummary["status"] | "running" | "paused" | "stopping";
  readonly phases?: WorkflowProgress["phases"];
}

interface RunControls {
  state(): "running" | "paused" | "stopping";
  togglePause?: () => void;
  stop(): void;
  canControl(key: string, attempt: number, action: AgentControl): boolean;
  control(key: string, attempt: number, action: AgentControl): boolean;
}
const stallMs = 5 * 60 * 1_000;
type AgentActivity = { kind: Exclude<SubagentActivity, "idle">; at: number };
type ActiveRun = {
  id: string; name: string; replayOf?: WorkflowRunSummary["replayOf"]; progress?: WorkflowProgress;
  agents: Map<string, WorkflowAgentView>; activity: Map<string, AgentActivity>;
  inspection: Map<string, AgentInspection>; controls?: RunControls;
};
const quiet = (activity: AgentActivity | undefined, now: number) => activity?.kind === "model" && now - activity.at >= stallMs;
const isLive = (run: RunView) => ["running", "paused", "stopping"].includes(run.status);
type OpenPanel = { close?: () => void; refresh?: () => void };

function agentSummary(agents: readonly WorkflowAgentView[]): string {
  const counts = new Map<string, number>();
  for (const { status } of agents) counts.set(status, (counts.get(status) ?? 0) + 1);
  const summary = workflowAgentStatuses.flatMap((status) => counts.has(status) ? [`${counts.get(status)} ${status}`] : []);
  return `${agents.length} ${agents.length === 1 ? "agent" : "agents"} · ${summary.join(" · ")}`;
}

function details(run: RunView, stalled: number): string[] {
  const lines = [`${run.name} — ${run.status}`, `Run ID: ${run.id}`];
  if (run.replayOf) lines.push("edited" in run.replayOf ? (run.replayOf.parallel ? "Parallel relaunch" : "Edited rerun") : run.replayOf.phase === undefined ? `Agent replay: ${run.replayOf.agentKey}` : `Phase replay: ${displayLine(run.replayOf.phase)}`, `Original run: ${run.replayOf.runId}`);
  if (run.phases?.length) {
    const active = run.phases.find(({ status }) => status === "active");
    if (active) lines.push(`Current phase: ${displayLine(active.title)}`);
  }
  if (run.agents.length) lines.push(agentSummary(run.agents));
  if (stalled) lines.push(`Possible stall: ${stalled} ${stalled === 1 ? "agent has" : "agents have"} shown no model activity for at least 5 minutes.`);
  if (run.diagnostic) lines.push(run.diagnostic);
  if (!isLive(run) && run.status !== "interrupted" && run.activities.some(({ outcome }) => !outcome)) {
    lines.push("Some activity outcomes are unknown. Check their effects before rerunning.");
  }
  lines.push("", "Activities (newest first)");
  if (!run.activities.length) lines.push("  No recorded activities.");
  for (const { sequence, name, phase, outcome } of [...run.activities].reverse()) {
    lines.push(`  #${sequence} ${name} — ${outcome ?? (isLive(run) ? "running" : "outcome unknown")}${phase ? ` · ${phase}` : ""}`);
  }
  if (run.phases?.length) {
    lines.push("", "Phases");
    for (const { title, status } of run.phases) lines.push(`  ${displayLine(title)} — ${status}`);
  }
  return lines;
}

/** Inspect the current branch and control only the attached run owned by this launcher. */
export function registerWorkflowRuns(pi: ExtensionAPI, replayPhase?: (ctx: ExtensionCommandContext, runId: string, phase: string) => void) {
  let active: ActiveRun | undefined;
  let latest: Pick<ActiveRun, "id" | "inspection"> | undefined;
  let panel: OpenPanel | undefined;
  let stopped = false;
  pi.on("session_shutdown", () => {
    stopped = true;
    active = undefined;
    latest = undefined;
    panel?.close?.();
  });
  pi.registerCommand("workflow-runs", {
    description: "Inspect and control the attached workflow and view recent workflow runs in this workspace",
    async handler(_args, ctx) {
      if (stopped || panel) return;
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        if (ctx.hasUI) ctx.ui.notify("/workflow-runs requires the Pi terminal UI.", "info");
        return;
      }
      const state: OpenPanel = {};
      panel = state;
      try {
        const browser = browserOverlay();
        const replay = await ctx.ui.custom<{ runId: string; phases: string[] } | undefined>((tui, theme, keys, done) => {
          state.close = () => done(undefined);
          const lifetime = new AbortController();
          let runs: RunView[] = [];
          let selectedId = active?.id;
          let detailId = active?.id;
          let agentList = false;
          let selectedAgent: string | undefined;
          let agentFilter: WorkflowAgentStatus | undefined;
          let agentDetail = false;
          let showInspection = false;
          let recordedPreview: { runId: string; key: string; leaf: string | null; value?: AgentInspection } | undefined;
          let offset = 0;
          let page = 1;
          let lastIndex = 0;
          let notice: string | undefined;
          const selectedRun = () => runs.find(({ id }) => id === detailId);
          const currentAgents = () => selectedRun()?.agents ?? [];
          const agentGroups = () => {
            const groups = new Map<string | undefined, WorkflowAgentView[]>();
            for (const row of currentAgents()) {
              if (agentFilter && row.status !== agentFilter) continue;
              const group = groups.get(row.phase);
              if (group) group.push(row);
              else groups.set(row.phase, [row]);
            }
            return groups;
          };
          const visibleAgents = () => [...agentGroups().values()].flat();
          const syncAgentSelection = () => {
            if (!agentList || agentDetail) return; // Live settlements must not close an open detail.
            const rows = visibleAgents();
            if (!rows.some(({ key }) => key === selectedAgent)) selectedAgent = rows[0]?.key;
          };
          const inspect = (runId: string, key: string) => {
            if (active?.id === runId) return active.inspection.get(key);
            if (selectedRun()?.status === "invalid journal") return undefined;
            const cached = latest?.id === runId ? latest.inspection.get(key) : undefined;
            if (cached) return cached;
            const leaf = ctx.sessionManager.getLeafId();
            if (!recordedPreview || recordedPreview.runId !== runId || recordedPreview.key !== key || recordedPreview.leaf !== leaf) {
              recordedPreview = { runId, key, leaf, value: inspectRecordedAgent(ctx, runId, key) };
            }
            return recordedPreview.value;
          };
          const controls = () => active?.id === (detailId ?? selectedId) && active?.controls?.state() !== "stopping" ? active?.controls : undefined;
          const agentTarget = () => agentList ? currentAgents().find(({ key }) => key === selectedAgent) : undefined;
          let timer: ReturnType<typeof setInterval> | undefined;
          function updateClock() {
            const ticking = active && detailId === active.id && (
              (agentList && currentAgents().some(({ status }) => ["running", "stopping", "restarting"].includes(status)))
              || [...active.activity.values()].some(({ kind }) => kind === "model")
            );
            if (ticking && !timer) { timer = setInterval(() => tui.requestRender(), 1_000); timer.unref(); }
            if (!ticking && timer) { clearInterval(timer); timer = undefined; }
          }
          state.refresh = () => {
            runs = listWorkflowRuns(ctx);
            if (active) {
              const { id, name, progress, agents } = active;
              const saved = runs.find((run) => run.id === id);
              const rows = [...agents.values(), ...(saved?.agents.filter(({ key }) => !agents.has(key)) ?? [])];
              runs = [{ id, name, status: active.controls?.state() ?? "running", replayOf: active.replayOf, phases: progress?.phases, agents: rows, activities: saved?.activities ?? [] },
                ...runs.filter((run) => run.id !== id)];
            }
            selectedId = runs.find(({ id }) => id === selectedId)?.id ?? runs[0]?.id;
            if (detailId && !selectedRun()) { detailId = undefined; agentList = false; agentDetail = false; showInspection = false; offset = 0; }
            if (agentDetail && !currentAgents().some(({ key }) => key === selectedAgent)) {
              agentDetail = false;
              showInspection = false;
            }
            syncAgentSelection();
            updateClock();
            tui.requestRender();
          };
          if (stopped) state.close();
          else state.refresh();
          return {
            capturesViewportInput: true,
            invalidate() {},
            render(width: number): string[] {
              const inner = Math.max(1, width - 4);
              const bodyLimit = panelBodyRows(tui.terminal.rows);
              page = panelBodyRows(tui.terminal.rows, 2);
              const run = selectedRun();
              const rows = run?.agents ?? [];
              const agent = agentDetail ? rows.find(({ key }) => key === selectedAgent) : undefined;
              let selected = Math.max(0, runs.findIndex(({ id }) => id === selectedId));
              const sectionNames = new Set(["Activities (newest first)", "Phases", "Task prompt", "Recent tool calls (names only)", "Result preview"]);
              const wrap = (lines: string[]) => lines.flatMap((line) => line
                ? wrapTextWithAnsi(sectionNames.has(line) ? theme.fg("accent", theme.bold(line)) : line, inner) : [""]);
              const now = Date.now();
              const monotonic = performance.now();
              const liveActivity = run && run.id === active?.id && run.status !== "stopping" ? active?.activity : undefined;
              const activity = agent && liveActivity?.get(agent.key);
              const diagnostic = agent && agentDiagnostic(agent);
              const hint = quiet(activity, monotonic) ? "Possible stall: no model activity for at least 5 minutes. No work was stopped or retried."
                : activity?.kind === "tool" ? "Waiting on a tool or approval."
                : activity?.kind === "recovery" ? "Waiting for Pi retry or context compaction."
                : undefined;
              const agentRow = (row: WorkflowAgentView) => {
                const elapsed = ` · ${agentElapsed(row, now)}`;
                const warning = quiet(liveActivity?.get(row.key), monotonic);
                const label = warning ? "possible stall" : row.status;
                const showElapsed = inner >= 36;
                const keyWidth = Math.max(2, inner - 5 - label.length - (showElapsed ? elapsed.length : 0));
                const active = row.key === selectedAgent;
                const key = truncateToWidth(row.key, keyWidth);
                return `${panelCursor(theme, active)} ${active ? theme.bold(key) : key} — ${theme.fg(warning ? "warning" : statusStyle(row.status)[1], label)}${showElapsed ? theme.fg("dim", elapsed) : ""}`;
              };
              const groupedRows: string[] = [];
              if (agentList && !agent) {
                const groups = agentGroups();
                selected = 0;
                // Separate phase groups only when the entire list still fits.
                const agentCount = [...groups.values()].reduce((count, group) => count + group.length, 0);
                const spaced = groups.size > 1 && agentCount + groups.size * 2 - 1 <= page;
                for (const [phase, group] of groups) {
                  if (spaced && groupedRows.length) groupedRows.push("");
                  if (phase || groups.size > 1) groupedRows.push(theme.fg("muted", `┈ ${truncateToWidth(phase ?? "No phase", Math.max(1, inner - String(group.length).length - 5))} (${group.length})`));
                  for (const row of group) {
                    if (row.key === selectedAgent) selected = groupedRows.length;
                    groupedRows.push(agentRow(row));
                  }
                }
              }
              const preview = showInspection && run && agent ? inspect(run.id, agent.key) : undefined;
              const inspectionLines = showInspection ? ["", "Task prompt", ...(preview?.prompt?.split("\n") ?? ["  Not available."]),
                "", "Recent tool calls (names only)", ...(preview?.tools?.length ? preview.tools.map((name) => `  ${name}`) : ["  None recorded."]),
                "", "Result preview", ...(preview?.result?.split("\n") ?? ["  Not available."])] : [];
              const body = agent
                ? wrap([`Agent: ${agent.key}`, ...(agent.phase ? [`Phase: ${agent.phase}`] : []), `Status: ${agent.status}${agent.reused ? " (reused checkpoint)" : ""}`, ...(agent.attempt === undefined ? [] : [`Attempt: ${agent.attempt}${agent.stallRestarted ? " (child replaced once after idle stall)" : ""}`]), `Elapsed: ${agentElapsed(agent, now)}`, ...(hint ? ["", hint] : []), ...(diagnostic ? ["", diagnostic] : []), ...inspectionLines])
                : agentList ? groupedRows.length ? groupedRows : ["No agents match this filter."]
                : run ? wrap(details(run, liveActivity ? [...liveActivity.values()].filter((value) => quiet(value, monotonic)).length : 0))
                : runs.length ? runs.map(({ id, name, status }) => `${panelCursor(theme, id === selectedId)} ${theme.fg(statusStyle(status)[1], status)} — ${id === selectedId ? theme.bold(name) : name}`)
                  : ["No workflow runs in this workspace."];
              lastIndex = Math.max(0, body.length - page);
              offset = Math.max(0, Math.min(offset, lastIndex));
              if (!run || (agentList && !agent)) offset = Math.max(0, Math.min(lastIndex, Math.max(selected - page + 1, Math.min(selected, offset))));
              const visible = body.slice(offset, offset + page);
              const compact = inner < 45;
              const heading = agent ? "Workflow agent details" : agentList ? `Workflow agents · ${agentFilter ?? "all"}` : run ? (compact ? "Workflow run details" : "Workflow runs · Run details") : "Workflow runs";
              const footer = compact
                ? (agent ? `v ${showInspection ? "Hide" : "Preview"} · ← Agents · Esc` : agentList ? "f Filter · Enter Inspect · ← Run" : run
                  ? `${rows.length ? "Enter Agents · " : "↑↓ Scroll · "}← List · Esc` : "Enter Inspect · Esc")
                : (agent ? `↑↓ Scroll · v ${showInspection ? "Hide preview" : "Preview"} · ← Agents` : agentList ? "f Filter · ↑↓ Move · Enter Inspect · ← Run" : run
                  ? `↑/↓ PgUp/PgDn Scroll${rows.length ? " · Enter Agents" : ""} · ← List` : "↑↓ Move · Enter Inspect") + " · Esc Close";
              const position = body.length > page ? `${offset + 1}–${offset + visible.length}/${body.length}` : undefined;
              const control = controls();
              const target = agentTarget();
              const shortcuts = control && (agentList
                ? target?.attempt === undefined ? [] : [
                  ...(control.canControl(target.key, target.attempt, "stop") ? ["x Stop agent"] : []),
                  ...(control.canControl(target.key, target.attempt, "restart") ? ["r Restart agent"] : []),
                ]
                : [...(control.togglePause ? [control.state() === "paused" ? "p Resume run" : "p Pause run"] : []), "x Stop run"]);
              const replayHint = !agentList && run?.canPickReplayPhase && replayPhase ? "R Replay phase" : undefined;
              const help = shortcuts?.length ? [...shortcuts, ...(agentList && !agent ? ["f Filter"] : [])].join(" · ")
                : replayHint ?? (body.length ? footer : "Esc Close");
              const canViewTranscript = run && (!agentList || agent) && ctx.isProjectTrusted?.();
              return framedPanel(theme, width, heading, [
                ...((replayHint || shortcuts?.length) && !compact ? [panelKeys(theme, footer)] : []), ...visible,
                ...(canViewTranscript ? [panelKeys(theme, agent ? "T Agent transcript" : "T Child transcripts")] : []),
              ], notice ? theme.fg("warning", notice) : panelKeys(theme, help), {
                context: agent ? "Workflow / Run / Agent" : agentList ? "Workflow / Run / Agents" : run ? "Workflow / Run" : "This workspace",
                meta: position ?? (!run ? `${runs.length} ${runs.length === 1 ? "run" : "runs"}` : undefined),
                bodyLimit: position === undefined ? bodyLimit : undefined,
              });
            },
            handleInput(data: string) {
              const escape = keys.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape);
              const enter = keys.matches(data, "tui.select.confirm");
              notice = undefined;
              if (escape) { state.close?.(); return; }
              const run = selectedRun();
              if (data.toLowerCase() === "t" && run && (!agentList || agentDetail) && ctx.isProjectTrusted?.()) {
                const agent = agentDetail ? selectedAgent : undefined;
                const agentKeys = new Map(run.agents.map(({ key }) => [recordingKey(key), key]));
                void showTranscript(ctx, agent ?? run.name,
                  () => listChildTranscripts(workflowRunDirectory(ctx.cwd, run.id, false), { agentKeys, agent }), lifetime.signal, browser).catch(() => {});
                return;
              }
              if (data === "R" && !agentList && run?.canPickReplayPhase && replayPhase) {
                try {
                  const phases = listReplayPhases(ctx, run.id);
                  if (phases.length) { done({ runId: run.id, phases }); return; }
                  notice = "No agent-only phase is eligible for replay.";
                } catch (error) { notice = displayLine(error instanceof Error ? error.message : "Phase replay is unavailable.", 160); }
                tui.requestRender();
                return;
              }
              const control = controls();
              const target = agentTarget();
              if (control && active && data === "p" && !agentList && control.togglePause) {
                control.togglePause();
                return;
              }
              if (control && active && (data === "x" || data === "r")) {
                const action = data === "r" ? "restart" : "stop";
                if (!agentList && action === "stop") control.stop();
                else if (target?.attempt !== undefined && control.canControl(target.key, target.attempt, action)) {
                  if (!control.control(target.key, target.attempt, action)) notice = "The agent attempt is no longer available.";
                }
                tui.requestRender();
                return;
              }
              const up = keys.matches(data, "tui.select.up");
              const down = keys.matches(data, "tui.select.down");
              const pageUp = matchesKey(data, Key.pageUp);
              const pageDown = matchesKey(data, Key.pageDown);
              const delta = up ? -1 : down ? 1 : pageUp ? -page : pageDown ? page : 0;
              const left = matchesKey(data, Key.left);
              const rows = currentAgents();
              if (agentDetail) {
                if (data === "v") { showInspection = !showInspection; offset = 0; }
                else if (left) { agentDetail = false; showInspection = false; recordedPreview = undefined; offset = 0; syncAgentSelection(); }
                else offset = Math.max(0, Math.min(lastIndex, offset + delta));
              } else if (agentList) {
                if (left) { agentList = false; agentFilter = undefined; offset = 0; }
                else if (enter && selectedAgent) { agentDetail = true; offset = 0; }
                else if (data === "f") {
                  const statuses = new Set(rows.map(({ status }) => status));
                  const index = agentFilter ? workflowAgentStatuses.indexOf(agentFilter) : -1;
                  agentFilter = workflowAgentStatuses.slice(index + 1).find((status) => statuses.has(status));
                  offset = 0;
                  syncAgentSelection();
                } else if (delta) {
                  const visible = visibleAgents();
                  const index = visible.findIndex(({ key }) => key === selectedAgent);
                  selectedAgent = visible[Math.max(0, Math.min(visible.length - 1, index + delta))]?.key;
                }
              } else if (detailId) {
                if (left) { detailId = undefined; offset = 0; }
                else if (enter && rows.length) { agentList = true; agentFilter = undefined; syncAgentSelection(); offset = 0; }
                else offset = Math.max(0, Math.min(lastIndex, offset + delta));
              } else if (enter) {
                detailId = selectedId; offset = 0;
              } else if (runs.length && delta) {
                const index = runs.findIndex(({ id }) => id === selectedId);
                selectedId = runs[Math.max(0, Math.min(runs.length - 1, index + delta))]?.id;
              }
              updateClock();
              tui.requestRender();
            },
            dispose() { state.refresh = undefined; clearInterval(timer); lifetime.abort(); },
          };
        }, browser.options);
        if (replay && !stopped) {
          const labels = replay.phases.map((phase, i) => `${i + 1}. ${displayLine(phase, 160)}`);
          const choice = await ctx.ui.select("Choose an agent-only phase to replay", ["Cancel", ...labels]);
          const selected = labels.indexOf(choice ?? "");
          if (selected >= 0 && !stopped) replayPhase?.(ctx, replay.runId, replay.phases[selected]);
        }
      } catch (error) {
        if (!stopped) ctx.ui.notify(displayLine(error instanceof Error ? error.message : "Could not open workflow runs.", 160), "error");
      } finally {
        if (panel === state) panel = undefined;
      }
    },
  });
  let refreshQueued = false;
  function scheduleRefresh() {
    if (!panel || refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      try { panel?.refresh?.(); }
      catch { panel?.close?.(); } // A view failure must not affect workflow execution.
    });
  }
  return {
    begin(name: string, id: string = randomUUID(), previous: readonly WorkflowAgentView[] = [], replayOf?: WorkflowRunSummary["replayOf"], update?: () => void) {
      const run: ActiveRun = { id, name: displayLine(name), replayOf, agents: new Map(previous.map((view) => [view.key, view])), activity: new Map(), inspection: new Map() };
      latest = undefined;
      active = run;
      const started = performance.now();
      // Ephemeral card metadata only; never enters the run journal or inspector history.
      const agentProgress = new Map<string, string>();
      const direct = new Map<number, { rows: readonly ToolCardRow[]; delegated?: true }>();
      const refresh = () => { if (active === run) { scheduleRefresh(); update?.(); } };
      refresh();
      return {
        progress(snapshot: WorkflowProgress) { run.progress = snapshot; refresh(); },
        controls(value: RunControls) { run.controls = value; refresh(); },
        agent(view: WorkflowAgentView) {
          const prior = run.agents.get(view.key);
          if (view.status === "queued" && prior) return; // A replay check does not relaunch the child.
          if (view.status !== "running" || prior?.attempt !== view.attempt) {
            run.activity.delete(view.key);
            agentProgress.delete(view.key);
          }
          if (view.status === "running" && prior?.attempt !== view.attempt) {
            run.inspection.set(view.key, { prompt: run.inspection.get(view.key)?.prompt });
          }
          const reuseTiming = prior?.status === view.status && (view.reused || view.status === "unknown");
          run.agents.set(view.key, reuseTiming ? { ...prior, ...(view.reused && { reused: true }) } : view);
          refresh();
        },
        agentProgress(key: string, attempt: number, progress: ChildProgress) {
          const row = run.agents.get(key);
          if (active !== run || row?.attempt !== attempt || row.status !== "running") return;
          const label = childProgressLabel(progress);
          if (agentProgress.get(key) === label) return;
          agentProgress.set(key, label);
          refresh();
        },
        activityStarted(sequence: number, name: string) {
          direct.set(sequence, { rows: [{ label: name, status: "running", progress: "Running tool" }] });
          refresh();
        },
        activityEnded(sequence: number) { if (direct.delete(sequence)) refresh(); },
        subagentProgress(sequence: number, rows: readonly ToolCardRow[]) {
          if (!direct.has(sequence) || !rows.length) return;
          direct.set(sequence, { rows, delegated: true });
          refresh();
        },
        agentActivity(key: string, attempt: number, kind: SubagentActivity) {
          const row = run.agents.get(key);
          if (active !== run || row?.attempt !== attempt || row.status !== "running") return;
          const prior = run.activity.get(key);
          const now = performance.now();
          if (kind === "idle") run.activity.delete(key);
          else run.activity.set(key, { kind, at: now });
          // Streaming deltas reset the clock but only a change in the view needs a render.
          if (prior?.kind !== (kind === "idle" ? undefined : kind) || quiet(prior, now)) refresh();
        },
        agentInspection(key: string, attempt: number | undefined, patch: AgentInspection) {
          const row = run.agents.get(key);
          if (active !== run || !row) return;
          if (patch.tools !== undefined && (row.status !== "running" || row.attempt !== attempt)) return;
          if (patch.result !== undefined && (row.status !== "completed" || (attempt !== undefined && row.attempt !== attempt))) return;
          run.inspection.set(key, { ...run.inspection.get(key), ...patch });
          refresh();
        },
        agentSummaries() { return [...run.agents.values()]; },
        card(status?: string) {
          const agents = [...run.agents.values()];
          const phases = run.progress?.phases ?? [];
          const running = agents.filter((agent) => agent.status === "running").map(({ key }) => ({ label: key, status: "running", progress: agentProgress.get(key) ?? "Starting" }));
          const activities = [...direct.values()];
          const rows: ToolCardRow[] = [...running, ...activities.flatMap(({ rows }) => rows),
            ...agents.filter((agent) => agent.status !== "running").map(({ key, status }) => ({ label: key, status })),
          ];
          // Direct Pi tools and phase rows are not child agents. Include only real delegated work in the live rollup.
          const children = status === undefined ? [...running, ...activities.flatMap(({ delegated, rows }) => delegated ? rows.filter(({ status }) => status === "running") : [])] : [];
          return { title: run.name, runId: id, status: status ?? run.controls?.state() ?? "running", elapsedMs: performance.now() - started,
            phase: phases.find((phase) => phase.status === "active")?.title,
            counts: agents.length ? agentSummary(agents) : undefined,
            ...(children.length && { runningChildren: { count: children.length, ...(children.length === 1 && { progress: children[0].progress }) } }),
            rows: rows.length ? rows : phases.map(({ title, status }) => ({ label: title, status })) };
        },
        refresh,
        finish() {
          if (active !== run) return;
          latest = { id: run.id, inspection: run.inspection };
          active = undefined;
          scheduleRefresh();
        },
      };
    },
  };
}
