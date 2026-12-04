import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, Key, matchesKey, SelectList, truncateToWidth, type Focusable } from "@earendil-works/pi-tui";
import { panelBodyRows, panelOverlay } from "./panel-layout.ts";
import { framedPanel, panelKeys } from "./panel-style.ts";
import { safeTerminalText } from "./tool-cards.ts";

export interface SettingsSection {
  title: string;
  rows: readonly SettingsRow[];
}

export type SettingsRow = {
  label: string;
  value(): string;
  help: string | (() => string);
} & ({ open(): Promise<void> } | {
  choices(): readonly { label: string; value: string; description?: string }[];
  save(value: string): Promise<void>;
});

export async function showSettingsPanel(ctx: ExtensionContext, path: string, sections: readonly SettingsSection[], installClose: (close: () => void) => void,
  options: { title?: string; scope?: string; notice?: string } = {}) {
  let openNext: (() => Promise<void>) | undefined;
  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    const rows = sections.flatMap(({ rows }) => rows);
    let selected = 0;
    let editor: { input: Input; list: SelectList; filter: () => void } | undefined;
    let saving = false;
    let closed = false;
    let focused = false;
    const defaultNotice = options.notice ?? "Changes are saved immediately.";
    let notice = defaultNotice;
    let error = false;
    const render = () => { if (!closed) tui.requestRender(); };
    const finish = () => { if (!closed) { closed = true; done(); } };
    installClose(finish);
    const back = () => { editor = undefined; render(); };
    function edit(row: SettingsRow) {
      if ("open" in row) { openNext = row.open; finish(); return; }
      const items = [...row.choices()];
      if (!items.length) return;
      const input = new Input();
      input.focused = focused;
      const save = ({ value }: { value: string }) => {
        if (saving || closed) return;
        saving = true;
        notice = "Saving…";
        error = false;
        render();
        void row.save(value).then(() => {
          notice = `${row.label} saved.`;
          editor = undefined;
        }, (reason: unknown) => {
          notice = reason instanceof Error ? reason.message : "Could not save this setting.";
          error = true;
        }).finally(() => { saving = false; render(); });
      };
      const pick = (query: string) => {
        const matches = items.filter(({ label }) => label.toLowerCase().includes(query.toLowerCase().trim()));
        const list = new SelectList(matches, Math.max(1, Math.min(8, panelBodyRows(tui.terminal.rows) - 5)), {
          selectedPrefix: (text) => theme.fg("accent", text), selectedText: (text) => theme.fg("accent", text),
          description: (text) => theme.fg("muted", text), scrollInfo: (text) => theme.fg("dim", text),
          noMatch: () => theme.fg("warning", "  No matching choices"),
        });
        if (!query) list.setSelectedIndex(Math.max(0, matches.findIndex(({ label }) => label === row.value())));
        list.onSelect = save;
        list.onCancel = back;
        return list;
      };
      editor = { input, list: pick(""), filter: () => { if (editor) editor.list = pick(input.getValue()); } };
      notice = "Choose a value to save it.";
      error = false;
      render();
    }
    return {
      capturesViewportInput: true,
      get focused() { return focused; },
      set focused(value: boolean) { focused = value; if (editor) editor.input.focused = value; },
      render(width: number) {
        const row = rows[selected];
        const lines: string[] = [];
        const capacity = panelBodyRows(tui.terminal.rows);
        const inner = Math.max(1, width - 4);
        if (editor) lines.push(theme.fg("accent", theme.bold(`Edit ${row.label}`)), ...editor.input.render(inner), ...editor.list.render(inner));
        else {
          let index = 0, position = 0;
          const items: string[] = [];
          const page = Math.max(1, capacity - 2);
          const spaced = rows.length + sections.length * 2 - 1 <= page;
          const labelWidth = Math.min(19, Math.max(1, Math.floor(inner * 0.5)));
          for (const section of sections) {
            if (spaced && items.length) items.push("");
            items.push(theme.bold(section.title));
            for (const item of section.rows) {
              const active = index++ === selected;
              if (active) position = items.length;
              const label = truncateToWidth(item.label, labelWidth, "…", true);
              const line = `${active ? "› " : "  "}${label}  ${safeTerminalText(item.value())}`;
              items.push(active ? theme.fg("accent", line) : line);
            }
          }
          const start = Math.max(0, Math.min(position - Math.floor(page / 2), items.length - page));
          lines.push(...items.slice(start, start + page), theme.fg("muted", safeTerminalText(typeof row.help === "function" ? row.help() : row.help)));
        }
        const help = editor ? (inner < 48 ? "Enter Save · Esc Back" : "Type to filter · ↑↓ Move · Enter Save · Esc Back") : "↑↓ Move · Enter Edit · Esc Close";
        return framedPanel(theme, width, options.title ?? "Factorio settings",
          [...lines.slice(0, Math.max(0, capacity - 1)), theme.fg(error ? "error" : "dim", safeTerminalText(notice))], panelKeys(theme, help), {
            context: `${options.scope ?? "User settings"} · ${safeTerminalText(path)}`,
          });
      },
      invalidate() { editor?.input.invalidate(); editor?.list.invalidate(); },
      handleInput(data: string) {
        if (saving || closed) return;
        const cancel = keys.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape);
        const confirm = keys.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter);
        const up = keys.matches(data, "tui.select.up");
        const down = keys.matches(data, "tui.select.down");
        if (editor) {
          if (cancel) { notice = defaultNotice; error = false; back(); return; }
          if (confirm) {
            const item = editor.list.getSelectedItem();
            if (item) editor.list.onSelect?.(item);
          } else if (up || down || matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown)) editor.list.handleInput(data);
          else { editor.input.handleInput(data); editor.filter(); }
          render();
        } else if (cancel) finish();
        else if (confirm || matchesKey(data, Key.right)) edit(rows[selected]);
        else if (up || down) { selected = (selected + (up ? -1 : 1) + rows.length) % rows.length; render(); }
      },
    } satisfies Focusable & import("@earendil-works/pi-tui").Component;
  }, panelOverlay);
  await openNext?.();
}
