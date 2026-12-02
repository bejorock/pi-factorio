import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type Palette = Pick<Theme, "fg" | "bg" | "bold">;
type Ink = Pick<Palette, "fg">;

/** Keep ordinary Unicode and terminal key labels readable without a special font. */
export function panelKeys(theme: Ink, help: string): string {
  return help.split(" · ").map((part) => {
    const prefix = /^(?:(?:↑↓|↑\/↓)(?: PgUp\/PgDn)?|←\/→|←|PgUp\/PgDn|Tab(?:\/←\/→)?|Enter|Esc|[rRxptfvT])(?= |$)/.exec(part)?.[0];
    return prefix ? theme.fg("accent", prefix) + theme.fg("muted", part.slice(prefix.length)) : theme.fg("muted", part);
  }).join(theme.fg("dim", " · "));
}

export function panelCursor(theme: Ink, selected: boolean) {
  return theme.fg(selected ? "accent" : "dim", selected ? "›" : "·");
}

export function panelLabel(theme: Ink, label: string, value: string) {
  return `${theme.fg("muted", label)} ${value}`;
}

/** One-line title and secondary metadata, with the title taking priority on narrow panes. */
export function panelLine(width: number, primary: string, meta = ""): string {
  const w = Math.max(0, width);
  const gap = w - visibleWidth(primary) - visibleWidth(meta);
  return meta && gap >= 3 ? primary + " ".repeat(gap) + meta : truncateToWidth(primary, w);
}

/** Four fixed rows; optional padding uses only space left after content. */
export function framedPanel(theme: Palette, width: number, title: string, body: readonly string[], footer: string,
  { context = "Factorio", meta, bodyLimit = body.length }: { context?: string; meta?: string; bodyLimit?: number } = {}): string[] {
  if (width < 4) return [title, ...body, footer].map((value) => truncateToWidth(value, Math.max(0, width)));
  const edge = (s: string) => theme.fg("borderMuted", s);
  const inner = width - 4;
  const content = (s: string) => `${edge("│")}${theme.bg("toolPendingBg", ` ${truncateToWidth(s, inner, "…", true)} `)}${edge("│")}`;
  const name = truncateToWidth(title, Math.max(0, width - 7));
  const remaining = width - 5 - visibleWidth(name);
  const top = name && remaining >= 1
    ? edge("╭─ ") + theme.fg("accent", theme.bold(name)) + edge(` ${"─".repeat(remaining)}╮`)
    : edge(`╭${"─".repeat(width - 2)}╮`);
  const contextLine = panelLine(inner, theme.fg("muted", context), meta && theme.fg("dim", meta));
  const spare = bodyLimit - body.length;
  return [top, content(contextLine), ...(spare >= 1 ? [content("")] : []), ...body.map(content),
    ...(spare >= 2 ? [content("")] : []), content(footer), edge(`╰${"─".repeat(width - 2)}╯`)];
}

/** Inline Ask uses this rail without moving the native numbered option rows. */
export function inlineRail(theme: Ink, width: number, label = "", meta = ""): string {
  const w = Math.max(0, width);
  const edge = (text: string) => theme.fg("borderMuted", text);
  const caption = label && visibleWidth(label) + 4 <= w ? `─ ${label} ` : "";
  const detail = meta && w - visibleWidth(caption) - visibleWidth(meta) >= 5 ? ` ${meta} ─` : "";
  return (caption ? edge("─ ") + theme.fg("accent", label) + " " : "") +
    edge("─".repeat(w - visibleWidth(caption) - visibleWidth(detail))) +
    (detail ? theme.fg("muted", detail.slice(0, -1)) + edge("─") : "");
}
