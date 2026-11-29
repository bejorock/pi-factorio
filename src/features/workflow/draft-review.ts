import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";

// Escape terminal directives without hiding their presence or changing approval bytes.
const visibleLine = (line: string) => line.replace(/[\\\x00-\x1f\x7f-\x9f\p{Cf}\u2028\u2029]/gu, (char) =>
  char === "\\" ? "\\\\" : `\\u{${char.codePointAt(0)!.toString(16)}}`);

export function reviewDraft(ctx: ExtensionToolContext, source: string, hash: string, signal: AbortSignal, title = "Review inline workflow source"): Promise<boolean> {
  const lines = source.split("\n").map(visibleLine);
  return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
    let start = 0;
    let page = 1;
    let width = -1;
    let rows: string[] = [];
    let closed = false;
    const finish = (value: boolean) => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", abort);
      done(value);
    };
    const abort = () => finish(false);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) queueMicrotask(abort);
    const max = () => Math.max(0, rows.length - page);
    return {
      capturesViewportInput: true,
      invalidate() {},
      render(columns: number) {
        page = Math.max(1, Math.min(20, tui.terminal.rows - 7));
        if (columns !== width) {
          width = columns;
          // Wrap instead of clipping long lines; no source bytes are omitted.
          const chars = Math.max(1, Math.floor((columns - 8) / 2));
          rows = lines.flatMap((line, index) => {
            const points = Array.from(line);
            const prefix = `${String(index + 1).padStart(5)} `;
            if (!points.length) return [prefix];
            const parts: string[] = [];
            for (let i = 0; i < points.length; i += chars) parts.push((i ? "      " : prefix) + points.slice(i, i + chars).join(""));
            return parts;
          });
        }
        start = Math.min(start, max());
        return [theme.fg("accent", title), `SHA-256 ${hash.slice(0, 16)}…`,
          ...rows.slice(start, start + page), `${start + 1}–${Math.min(rows.length, start + page)}/${rows.length} · ↑↓ / PgUp / PgDn`,
          start === max() ? "Enter Continue · Esc Cancel" : "Scroll to end to continue · Esc Cancel"].map((line) => truncateToWidth(line, columns));
      },
      handleInput(data: string) {
        if (keys.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape)) return finish(false);
        if (keys.matches(data, "tui.select.confirm") && width >= 0 && start === max()) return finish(true);
        const delta = keys.matches(data, "tui.select.up") ? -1 : keys.matches(data, "tui.select.down") ? 1
          : matchesKey(data, Key.pageUp) ? -page : matchesKey(data, Key.pageDown) ? page : 0;
        start = Math.max(0, Math.min(max(), start + delta));
        tui.requestRender();
      },
      dispose() { closed = true; signal.removeEventListener("abort", abort); },
    };
  }, { blocked: { kind: "permission", message: title } });
}
