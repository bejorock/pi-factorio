import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowProgress } from "./script.ts";

const widgetId = "factorio.workflow.progress";
const maxRows = 8;
const statusLabels: Record<WorkflowProgress["status"], string> = {
  running: "Running", completed: "Completed", failed: "Failed", cancelled: "Cancelled",
};
const markers = { pending: "·", active: "›", visited: "✓", skipped: "–" } as const;

function singleLine(text: string): string {
  return Array.from(stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, " ")).slice(0, 100).join("");
}

function lines(name: string, { status, phases }: WorkflowProgress): string[] {
  const active = phases.findIndex(({ status }) => status === "active");
  const start = Math.min(Math.max(0, active - maxRows + 1), Math.max(0, phases.length - maxRows));
  const header = `Workflow ${name} — ${statusLabels[status]}`;
  const rows = phases.slice(start, start + maxRows).map(({ title, status }) => `  ${markers[status]} ${singleLine(title)}`);
  return [header, ...(start ? [`  … ${start} earlier`] : []), ...rows,
    ...(start + maxRows < phases.length ? [`  … ${phases.length - start - maxRows} more`] : [])];
}

/** One terminal-only panel per Pi session. A settled run stays visible until the next turn starts. */
export function registerWorkflowProgress(pi: ExtensionAPI) {
  let owner: symbol | undefined;
  let stopped = false;
  const clear = (_event: unknown, ctx: ExtensionContext) => {
    if (!owner) return;
    owner = undefined;
    if (ctx.mode === "tui") ctx.ui.setWidget(widgetId, undefined);
  };
  pi.on("agent_start", clear);
  pi.on("session_shutdown", (event, ctx) => {
    stopped = true;
    clear(event, ctx);
  });
  return (ctx: ExtensionContext, name: string) => {
    if (ctx.mode !== "tui" || stopped) return;
    const run = owner = Symbol();
    return (snapshot: WorkflowProgress) => {
      if (owner === run) ctx.ui.setWidget(widgetId, lines(name, snapshot));
    };
  };
}
