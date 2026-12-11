import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { framedPanel, panelCursor, panelKeys, panelLabel } from "../../core/panel-style.ts";
import { safeTerminalText, statusStyle } from "../../core/tool-cards.ts";
import { browserOverlay, panelBodyRows } from "../../core/panel-layout.ts";
import { listChildTranscripts } from "../../core/transcript.ts";
import { showTranscript } from "../../core/transcript-panel.ts";
import { workspaceRunId, workspaceRuns } from "../../core/workspace-storage.ts";
import { listSubagentHistory } from "./history.ts";

import type { LiveRun } from "./supervisor.ts";

/** Standalone runs only. Viewing a transcript is explicit and cannot dispatch work. */
export function registerSubagentRuns(pi: ExtensionAPI, liveRuns: (cwd: string) => readonly LiveRun[]) {
  let close: (() => void) | undefined;
  let opening = false;
  let stopped = false;
  pi.on("session_shutdown", () => { stopped = true; close?.(); });
  pi.registerCommand("subagent-runs", {
    description: "Inspect live standalone subagent tasks and recent workspace history",
    async handler(_args, ctx) {
      if (stopped || opening) return;
      if (!ctx.hasUI || ctx.mode !== "tui") {
        if (ctx.hasUI) ctx.ui.notify("/subagent-runs requires the Pi terminal UI.", "info");
        return;
      }
      if (!ctx.isProjectTrusted()) {
        ctx.ui.notify("A trusted project is required to inspect subagent runs.", "warning");
        return;
      }
      opening = true;
      try {
        const browser = browserOverlay();
        await ctx.ui.custom<void>((tui, theme, keys, done) => {
          close = () => done();
          const lifetime = new AbortController();
          let live = liveRuns(ctx.cwd);
          let history = listSubagentHistory(ctx);
          const rows = () => {
            const openIds = new Set(live.flatMap(({ tasks }) => tasks.map(({ historyId }) => historyId)));
            return [
              ...live.flatMap(({ tasks, runId, resultsReady, attached }) => tasks.map(({ historyId, taskIndex, ...row }) => ({
                ...row, key: historyId ?? `${runId}:${taskIndex}`, historyId, runId, resultsReady, attached, live: true as const,
              }))),
              ...history.filter(({ id }) => !openIds.has(id)).map(({ id, ...row }) => ({ ...row, key: id, historyId: id, live: false as const })),
            ];
          };
          let selected = rows()[0]?.key;
          let detail = false;
          const current = () => { const all = rows(); return all.find(({ key }) => key === selected) ?? all[0]; };
          const timer = setInterval(() => {
            const next = liveRuns(ctx.cwd);
            if (JSON.stringify(next) === JSON.stringify(live)) return;
            if (next.length !== live.length || next.some(({ runId }, i) => live[i]?.runId !== runId)) history = listSubagentHistory(ctx);
            live = next;
            tui.requestRender();
          }, 250);
          timer.unref();
          return {
            capturesViewportInput: true,
            render(width) {
              const all = rows();
              const index = Math.max(0, all.findIndex(({ key }) => key === selected));
              const row = all[index];
              const heading = detail ? "Subagent runs · Details" : "Subagent runs";
              const footer = panelKeys(theme, detail ? (width < 42 ? "T Transcript · Esc Back" : "T Transcript · R Refresh · Esc Back")
                : width < 43 ? "Enter Details · Esc Close" : width < 70 ? "Enter Details · R Refresh · Esc Close"
                  : "↑↓ Move · Enter Details · T Transcript · R Refresh · Esc Close");
              const page = panelBodyRows(tui.terminal.rows);
              const chrome = { context: "Standalone · This workspace", meta: row ? `${index + 1}/${all.length}` : undefined, bodyLimit: page };
              if (!row) return framedPanel(theme, width, heading, ["No standalone subagent runs in this workspace."], panelKeys(theme, "R Refresh · Esc Close"), chrome);
              const coloredStatus = ({ status }: { status: string }) => {
                const [mark, color] = statusStyle(status);
                return theme.fg(color, `${mark} ${status.replaceAll("_", " ")}`);
              };
              const text = (value: string) => safeTerminalText(value.slice(0, 384));
              if (detail) {
                const label = (name: string, value: string) => panelLabel(theme, name, value);
                const body = [theme.bold(text(row.agent)), label("Status:", coloredStatus(row)), label("Model:", text(row.model ?? "Not recorded"))];
                if (row.instance) body.push(label("Instance:", text(row.instance)));
                if (row.live) body.push(label("Open batch:", `${text(row.runId)} · ${row.resultsReady ? "results ready" : row.attached ? "attached" : "detached"}`));
                if (row.historyId) body.push(label("History ID:", text(row.historyId)));
                if (!row.live && row.continuationOf) body.push(label("Continued from:", text(row.continuationOf)));
                const lines = body.flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 4)));
                return framedPanel(theme, width, heading, lines.slice(0, page), footer, chrome);
              }
              const start = Math.max(0, Math.min(index - Math.floor(page / 2), all.length - page));
              const body = all.slice(start, start + page).map((item, i) => {
                const active = start + i === index;
                const name = text(item.agent) + (item.instance ? ` [${text(item.instance)}]` : "");
                return `${panelCursor(theme, active)} ${item.live ? theme.fg("accent", "[Open] ") : ""}${active ? theme.bold(name) : name} · ${coloredStatus(item)}${item.model ? theme.fg("muted", ` · ${text(item.model)}`) : ""}`;
              });
              return framedPanel(theme, width, heading, body, footer, chrome);
            },
            handleInput(data) {
              if (keys?.matches(data, "tui.select.cancel") || matchesKey(data, "escape") || (detail && matchesKey(data, "left"))) {
                if (detail) detail = false;
                else return done();
              } else if (data.toLowerCase() === "r") {
                history = listSubagentHistory(ctx);
              } else if (data.toLowerCase() === "t") {
                const row = current();
                const id = row?.historyId;
                if (row && id && workspaceRunId.test(id)) void showTranscript(ctx, row.agent,
                  () => listChildTranscripts(join(workspaceRuns(ctx.cwd, "subagents"), id))
                    .map((file) => ({ ...file, label: `${row.agent} · ${file.label}` })), lifetime.signal, browser).catch(() => {});
                return;
              } else if (!detail) {
                const all = rows();
                if (!all.length) return;
                const index = Math.max(0, all.findIndex(({ key }) => key === selected));
                if (keys?.matches(data, "tui.select.up") || matchesKey(data, "up")) selected = all[Math.max(0, index - 1)].key;
                else if (keys?.matches(data, "tui.select.down") || matchesKey(data, "down")) selected = all[Math.min(all.length - 1, index + 1)].key;
                else if (keys?.matches(data, "tui.select.confirm") || matchesKey(data, "return")) { selected = all[index].key; detail = true; }
                else return;
              } else return;
              tui.requestRender();
            },
            invalidate() {},
            dispose() { clearInterval(timer); lifetime.abort(); },
          };
        }, browser.options);
      } finally { opening = false; close = undefined; }
    },
  });
}
