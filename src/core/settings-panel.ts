import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, Key, matchesKey, SelectList, truncateToWidth, type Focusable } from "@earendil-works/pi-tui";

export interface SettingsSection {
  title: string;
  rows: readonly SettingsRow[];
}

export interface SettingsRow {
  label: string;
  value(): string;
  help: string | (() => string);
  choices(): readonly { label: string; value: string; description?: string }[];
  save(value: string): Promise<void>;
}

export function showSettingsPanel(ctx: ExtensionContext, path: string, sections: readonly SettingsSection[], installClose: (close: () => void) => void) {
  return ctx.ui.custom<void>((tui, theme, keys, done) => {
    const rows = sections.flatMap(({ rows }) => rows);
    let selected = 0;
    let editor: { input: Input; list: SelectList; filter: () => void } | undefined;
    let saving = false;
    let closed = false;
    let focused = false;
    let notice = "Changes are saved immediately.";
    let error = false;
    const render = () => { if (!closed) tui.requestRender(); };
    const finish = () => { if (!closed) { closed = true; done(); } };
    installClose(finish);
    const back = () => { editor = undefined; render(); };
    function edit(row: SettingsRow) {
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
        const list = new SelectList(matches, 8, {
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
        const lines = [theme.fg("accent", theme.bold("Factorio settings")), theme.fg("dim", `User settings · ${path}`), ""];
        if (editor) {
          lines.push(theme.bold(`Edit ${row.label}`), ...editor.input.render(width), ...editor.list.render(width), "",
            theme.fg("dim", "Type to filter · ↑↓ move · Enter save · Esc back"));
        } else {
          let index = 0;
          for (const section of sections) {
            lines.push(theme.bold(section.title));
            for (const item of section.rows) {
              const line = `${index === selected ? "> " : "  "}${item.label.padEnd(19)}  ${item.value()}`;
              lines.push(index++ === selected ? theme.fg("accent", line) : line);
            }
            lines.push("");
          }
          lines.push(theme.fg("muted", typeof row.help === "function" ? row.help() : row.help), theme.fg("dim", "↑↓ move · Enter edit · Esc close"));
        }
        lines.push(theme.fg(error ? "error" : "dim", notice));
        return lines.map((line) => truncateToWidth(line, width));
      },
      invalidate() { editor?.input.invalidate(); editor?.list.invalidate(); },
      handleInput(data: string) {
        if (saving || closed) return;
        const cancel = keys.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape);
        const confirm = keys.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter);
        const up = keys.matches(data, "tui.select.up");
        const down = keys.matches(data, "tui.select.down");
        if (editor) {
          if (cancel) { notice = "Changes are saved immediately."; error = false; back(); return; }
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
  });
}
