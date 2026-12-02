import type { ExtensionCommandContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type browserOverlay, panelBodyRows, panelOverlay } from "./panel-layout.ts";
import { framedPanel, panelCursor, panelKeys } from "./panel-style.ts";
import { safeTerminalText } from "./tool-cards.ts";
import { readTranscript, type TranscriptFile, type TranscriptMessage } from "./transcript.ts";

/** Opens above the browser, preserving its selection on return. */
export function showTranscript(ctx: ExtensionCommandContext, title: string, find: () => TranscriptFile[], signal: AbortSignal,
  browser: ReturnType<typeof browserOverlay>) {
  if (signal.aborted) return Promise.resolve();
  return ctx.ui.custom<void>((tui, theme, keys, done) => {
    const close = () => done();
    signal.addEventListener("abort", close, { once: true });
    let files: TranscriptFile[] = [];
    let selected = 0;
    let file: TranscriptFile | undefined;
    let messages: TranscriptMessage[] = [];
    let unavailable = false;
    let cache: { width: number; lines: string[] } | undefined;
    let offset = 0;
    let page = 1;
    let lastOffset = 0;
    function load() {
      if (!file) return;
      cache = undefined;
      try { messages = readTranscript(file); unavailable = false; }
      catch { messages = []; unavailable = true; }
    }
    function refresh() {
      try { files = ctx.isProjectTrusted() ? find() : []; }
      catch { files = []; }
      selected = Math.min(selected, Math.max(0, files.length - 1));
      if (file) {
        const current = files.find(({ path }) => path === file!.path);
        if (!current) { file = undefined; offset = 0; }
        else { file = current; load(); }
      }
    }
    refresh();
    const choose = () => { file = files[selected]; offset = 0; load(); };
    if (files.length === 1) choose();
    const quality = { User: "accent", Assistant: "success", "Tool call": "warning", "Tool result": "muted" } as const;
    const messageLines = (width: number, currentTheme: Theme) => {
      if (cache?.width === width) return cache.lines;
      const rail = width >= 18 ? currentTheme.fg("borderMuted", "│ ") : "";
      const lines = messages.flatMap(({ role, text }) => [currentTheme.fg(quality[role], `┈ ${currentTheme.bold(role)}`),
        ...text.split(/\r?\n/).flatMap((line) => wrapTextWithAnsi(safeTerminalText(line), width - (rail ? 2 : 0)).map((part) => rail + part)), ""]);
      lines.pop(); // Separate messages, but leave the footer spacing to the frame.
      cache = { width, lines };
      return lines;
    };
    return {
      capturesViewportInput: true,
      render(width: number) {
        page = panelBodyRows(tui.terminal.rows);
        const heading = file ? `Transcript · ${safeTerminalText(file.label)}` : `Transcripts · ${safeTerminalText(title)}`;
        const context = "Child conversation · Read only";
        if (!file) {
          const first = Math.max(0, Math.min(selected - Math.floor(page / 2), files.length - page));
          const lines = files.slice(first, first + page).map(({ label }, i) => `${panelCursor(theme, i + first === selected)} ${safeTerminalText(label)}`);
          const help = lines.length ? (width < 54 ? "Enter Open · R Refresh · Esc Back" : "↑↓ Move · Enter Open · R Refresh · Esc Back") : "R Refresh · Esc Back";
          return framedPanel(theme, width, heading, lines.length ? lines : ["No recorded child messages are available yet."], panelKeys(theme, help), {
            context, meta: lines.length ? `${selected + 1}/${files.length}` : undefined, bodyLimit: page,
          });
        }
        const lines = messageLines(Math.max(1, width - 4), theme);
        lastOffset = Math.max(0, lines.length - page);
        offset = Math.min(offset, lastOffset);
        const body = lines.slice(offset, offset + page);
        const position = lines.length > page ? `${offset + 1}–${offset + body.length}/${lines.length}` : undefined;
        const help = width < 54 ? "↑↓ Scroll · R Refresh · Esc Back" : "↑↓ PgUp/PgDn Scroll · R Refresh · Esc Back";
        return framedPanel(theme, width, heading, body.length ? body : [unavailable ? "Transcript unavailable or still being written. Press R to retry." : "No visible messages recorded yet."],
          panelKeys(theme, help), { context, meta: position, bodyLimit: page });
      },
      invalidate() { cache = undefined; },
      handleInput(data: string) {
        if (matchesKey(data, Key.escape) || keys.matches(data, "tui.select.cancel") || matchesKey(data, Key.left)) {
          if (!file || files.length <= 1) { done(); return; }
          file = undefined; messages = []; cache = undefined;
        } else if (data.toLowerCase() === "r") refresh();
        else if (!file && (keys.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter))) choose();
        else {
          const delta = direction(keys, data, page);
          if (file && matchesKey(data, Key.home)) offset = 0;
          else if (file && matchesKey(data, Key.end)) offset = lastOffset;
          else if (!delta) return;
          else if (file) offset = Math.max(0, Math.min(lastOffset, offset + delta));
          else selected = Math.max(0, Math.min(Math.max(0, files.length - 1), selected + delta));
        }
        tui.requestRender();
      },
      dispose() { signal.removeEventListener("abort", close); files = []; messages = []; cache = undefined; },
    };
  }, { ...panelOverlay, onHandle: browser.cover }).finally(() => {
    if (!signal.aborted) browser.restore();
  });
}

function direction(keys: KeybindingsManager, data: string, page: number) {
  if (keys.matches(data, "tui.select.up") || matchesKey(data, Key.up)) return -1;
  if (keys.matches(data, "tui.select.down") || matchesKey(data, Key.down)) return 1;
  if (matchesKey(data, Key.pageUp)) return -page;
  if (matchesKey(data, Key.pageDown)) return page;
  return 0;
}
