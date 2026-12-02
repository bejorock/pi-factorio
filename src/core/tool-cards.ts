import { stripVTControlCharacters } from "node:util";
import type { Theme, ThemeColor, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { asRecord } from "./jsonl.ts";

type Result = { content: readonly { type: string; text?: string }[]; details?: unknown; isError?: boolean };
export type ToolCardRow = { label: string; status: string; model?: string; progress?: string };
type Card = { rows?: readonly ToolCardRow[]; runId?: string; phase?: string; elapsedMs?: number; status?: string; title?: string; counts?: string };
export const safeTerminalText = (value: string) => stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
const clean = safeTerminalText;
const field = (value: unknown) => typeof value === "string" ? clean(value.slice(0, 240)) : undefined;
const records = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.flatMap((item) => {
  const record = asRecord(item);
  return record ? [record] : [];
}) : [];
export function statusStyle(status: string): [string, ThemeColor] {
  if (["completed", "visited", "valid", "saved", "ready"].includes(status)) return ["✓", "success"];
  if (["failed", "invalid"].includes(status)) return ["×", "error"];
  if (["running", "active", "available"].includes(status)) return ["●", "accent"];
  if (["waiting_for_supervisor", "waiting_for_parent_tool", "unknown", "interrupted", "paused", "wait_timed_out"].includes(status)) return ["!", "warning"];
  return ["○", "muted"];
}
export function toolCardRows(value: unknown): ToolCardRow[] {
  return records(value).flatMap((record) => {
    const label = field(record.key ?? record.name ?? record.instance ?? record.agent ?? record.label);
    return label ? [{ label: label + (record.instance && record.instance !== label ? ` [${field(record.instance) ?? ""}]` : record.instance && record.agent ? ` · ${field(record.agent) ?? ""}` : ""),
      status: field(record.status) ?? "available", model: field(record.model), progress: field(record.progress) }] : [];
  });
}
function project(details: unknown): Card {
  const d = asRecord(details) ?? {};
  if (asRecord(d.card)) return d.card as Card;
  const run = asRecord(d.run);
  const agent = asRecord(d.agent);
  const many = toolCardRows(d.results ?? d.tasks ?? d.runs ?? d.firstAgents ?? d.agents ?? d.instances ?? d.workflows);
  const statuses = toolCardRows(d.results).map(({ status }) => status);
  const counts = asRecord(run?.agents);
  return {
    rows: many.length ? many : agent ? toolCardRows([agent]) : typeof d.agent === "string" && d.status ? toolCardRows([d]) : [],
    runId: field(d.runId ?? run?.runId), title: field(run?.name), status: field(d.status ?? run?.status)
      ?? (d.valid === true ? "valid" : d.valid === false ? "invalid" : statuses.includes("unknown") ? "unknown" : undefined),
    counts: counts && Object.entries(counts).filter(([, count]) => typeof count === "number").map(([status, count]) => `${count} ${field(status)}`).join(" · "),
  };
}
const resultText = (result: Result) => result.content.flatMap(({ type, text }) => type === "text" && typeof text === "string" ? [text] : []).join("\n");
const clipped = (rows: string[], limit: number) => rows.length > limit ? [...rows.slice(0, limit), `… ${rows.length - limit} more lines`] : rows;

/** Terminal-only: model/RPC tool content and details are not rewritten. */
export function toolCard(label: string, describe?: (args: Record<string, unknown>) => string | undefined, report?: (details: unknown) => string | undefined) {
  return {
    renderCall(input: unknown, theme: Theme) {
      const subtitle = field(describe?.(asRecord(input) ?? {}));
      const title = theme.fg("toolTitle", theme.bold(label)) + (subtitle ? theme.fg("muted", ` · ${subtitle}`) : "");
      return { render: (width: number) => width > 0 ? [truncateToWidth(title, width)] : [], invalidate() {} };
    },
    renderResult(result: Result, options: ToolRenderResultOptions, theme: Theme, ctx?: { isError: boolean }) {
      const card = project(result.details);
      const isError = ctx?.isError ?? result.isError ?? false;
      const reported = card.status ?? (options.isPartial ? "running" : "completed");
      const status = isError && !["invalid", "unknown", "cancelled", "interrupted"].includes(reported) ? "failed" : reported;
      const [icon, color] = statusStyle(status);
      const text = report?.(result.details) ?? resultText(result);
      const entries = card.rows ?? [];
      const mustShow = isError || status === "waiting_for_supervisor" || status === "wait_timed_out";
      const showBody = !options.isPartial && (options.expanded || mustShow || entries.length === 0);
      const statusLabel = status.replaceAll("_", " ");
      return {
        invalidate() {},
        render(width: number) {
          if (width < 1) return [];
          const header = [card.title && clean(card.title), statusLabel.charAt(0).toUpperCase() + statusLabel.slice(1), card.elapsedMs === undefined ? undefined : `${Math.floor(card.elapsedMs / 1000)}s`].filter(Boolean).join(" · ");
          const lines = [theme.fg(color, `${icon} ${header}`)];
          if (card.phase) lines.push(theme.fg("borderMuted", "│ ") + theme.fg("muted", `Phase · ${clean(card.phase)}`));
          if (card.counts) lines.push(theme.fg("muted", clean(card.counts)));
          for (const row of entries.slice(0, options.expanded ? 16 : 5)) {
            const [mark, tint] = statusStyle(row.status);
            const label = options.isPartial && row.status === "running" && row.progress ? field(row.progress) : undefined;
            lines.push(`${theme.fg(tint, mark)} ${clean(row.label)} ${theme.fg("dim", `· ${label ?? clean(row.status).replaceAll("_", " ")}${row.model ? ` · ${clean(row.model)}` : ""}`)}`);
          }
          if (entries.length > (options.expanded ? 16 : 5)) lines.push(theme.fg("dim", `… ${entries.length - (options.expanded ? 16 : 5)} more`));
          if (options.expanded && card.runId) lines.push(theme.fg("dim", `Run ID: ${clean(card.runId)}`));
          const bounded = lines.map((value) => truncateToWidth(value, width));
          if (showBody && text) {
            const gutter = width >= 16 ? theme.fg("borderMuted", "│ ") : "";
            const bodyWidth = gutter ? width - 2 : width;
            const body = text.slice(0, 16_384).split(/\r?\n/).flatMap((value) => wrapTextWithAnsi(clean(value), bodyWidth));
            bounded.push(...clipped(body, options.expanded ? 40 : mustShow ? 5 : 3).map((value) => gutter + truncateToWidth(value, bodyWidth)));
          }
          if (!options.expanded && !options.isPartial && text) bounded.push(truncateToWidth(theme.fg("dim", "Expand for the full report"), width));
          return bounded;
        },
      };
    },
  };
}
