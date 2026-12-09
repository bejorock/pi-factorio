import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { isHubToken } from "./client.ts";

const pasteStart = "\x1b[200~", pasteEnd = "\x1b[201~";

/** A local TUI component, not an RPC input dialog, chat message or command argument. */
export function promptHubToken(ctx: ExtensionContext, signal: AbortSignal): Promise<string | undefined> {
  if (ctx.mode !== "tui" || !ctx.hasUI || signal.aborted) return Promise.resolve(undefined);
  return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
    let value = "", invalid = false, closed = false;
    const dispose = () => {
      closed = true;
      value = "";
      signal.removeEventListener("abort", cancel);
    };
    const finish = (token?: string) => {
      if (closed) return;
      dispose();
      done(token);
    };
    const cancel = () => finish();
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) queueMicrotask(cancel);
    return {
      render(width) {
        return [theme.fg("accent", "Hub agent token (hidden)"),
          invalid ? theme.fg("error", "Expected the 43-character agent token. Paste it again.")
            : value ? `> ${"•".repeat(value.length)}` : "> Paste or type the token here",
          theme.fg("dim", "Enter to connect · Esc to cancel · Ctrl+U to clear"),
        ].map((line) => truncateToWidth(line, width));
      },
      invalidate() {},
      dispose,
      handleInput(data) {
        if (closed) return;
        if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) return cancel();
        if (keys.matches(data, "tui.input.submit") || data === "\n") {
          if (isHubToken(value)) return finish(value);
          invalid = true;
        } else if (matchesKey(data, "ctrl+u")) {
          value = ""; invalid = false;
        } else if (keys.matches(data, "tui.editor.deleteCharBackward")) {
          value = value.slice(0, -1); invalid = false;
        } else {
          const paste = data.startsWith(pasteStart) && data.endsWith(pasteEnd);
          const input = paste ? data.slice(pasteStart.length, -pasteEnd.length).trim() : decodeKittyPrintable(data) ?? data;
          if (/^[A-Za-z0-9_-]{1,43}$/.test(input) && (paste || value.length + input.length <= 43)) {
            value = paste ? input : value + input;
            invalid = false;
          } else if (paste) { value = ""; invalid = true; }
        }
        tui.requestRender();
      },
    };
  });
}
