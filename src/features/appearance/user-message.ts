import { getPackageDir, UserMessageComponent, VERSION } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { Markdown } from "@earendil-works/pi-tui";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const zoneStart = "\x1b]133;A\x07";
const zoneEnd = "\x1b]133;B\x07\x1b]133;C\x07";
const supportedVersions = new Set(["1.6.1", "1.7.0", "1.8.0"]);

type Theme = ExtensionContext["ui"]["theme"];
type NativeMarkdown = Markdown & { constructor: typeof Markdown };
// These fields are private in Pi's Markdown types, so keep this shape local to the adapter.
type MarkdownFields = {
  text: ConstructorParameters<typeof Markdown>[0];
  theme: ConstructorParameters<typeof Markdown>[3];
  defaultTextStyle: NonNullable<ConstructorParameters<typeof Markdown>[4]>;
  options: NonNullable<ConstructorParameters<typeof Markdown>[5]>;
};

type CachedCard = {
  child: NativeMarkdown;
  theme: Theme;
  source: string;
  markdown: Markdown;
  width?: number;
  lines?: string[];
};

function getNativePrototype(): typeof UserMessageComponent.prototype | undefined {
  try {
    const entry = realpathSync(process.argv[1] ?? "").replaceAll("\\", "/");
    if (!entry.endsWith("/dist/bundle/cli.js")) return UserMessageComponent?.prototype;
    // The bundled CLI and the standalone SDK expose distinct copies of this class.
    const requireFromPi = createRequire(join(getPackageDir(), "package.json"));
    const host = requireFromPi("./dist/bundle/index.js") as Partial<{ UserMessageComponent: typeof UserMessageComponent }>;
    return host.UserMessageComponent?.prototype;
  } catch { return undefined; }
}

/** Pi's themes supply colors but not layout. Only wrap the tested native renderer. */
export function registerUserMessageStyle(pi: Pick<ExtensionAPI, "on">): void {
  if (!supportedVersions.has(VERSION)) return;
  let cleanup: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || cleanup) return;
    const prototype = getNativePrototype();
    if (!prototype || !Object.getOwnPropertyDescriptor(prototype, "render")?.writable) return;
    const original = prototype.render;
    if (typeof original !== "function") return;
    let session: { ui: ExtensionContext["ui"]; cache: WeakMap<UserMessageComponent, CachedCard> } | undefined = {
      ui: ctx.ui,
      cache: new WeakMap(),
    };

    function render(this: UserMessageComponent, width: number): readonly string[] {
      const native = original.call(this, width);
      if (!session || width < 24 || !native[0]?.startsWith(zoneStart) || this.children?.length !== 1) return native;
      const last = native.findIndex((line, index) => index > 0 && line.startsWith(zoneEnd));
      if (last < 0) return native;
      const child = this.children[0] as NativeMarkdown;
      const fields = child as unknown as Partial<MarkdownFields>;
      if (child?.constructor?.name !== "Markdown" || typeof fields.text !== "string" ||
          !fields.theme || !fields.defaultTextStyle || !fields.options) return native;

      try {
        const { ui, cache } = session;
        const theme = ui.theme;
        let state = cache.get(this);
        if (!state || state.child !== child || state.theme !== theme || state.source !== fields.text) {
          const { bgColor: _fill, ...textStyle } = fields.defaultTextStyle;
          const markdown = new child.constructor(fields.text, 0, 0, fields.theme, textStyle, fields.options);
          state = { child, source: fields.text, theme, markdown };
          cache.set(this, state);
        }
        if (state.width !== width || !state.lines) {
          const margin = 2;
          const capacity = Math.min(94, Math.floor(width * 0.74), width - margin - 4);
          const body = state.markdown.render(capacity).map((line) => line.trimEnd());
          if (!body.some((line) => stripTerminalSequences(line).trim()) ||
              body.some((line) => /\x1b(?:_G|\]1337;File=)/.test(line))) return native;
          const widths = body.map((line) => visibleWidth(line));
          const content = widths.reduce((max, columns) => Math.max(max, columns), 7);
          if (content > capacity) return native;
          const indent = " ".repeat(width - margin - content - 4);
          const edge = (text: string) => theme.fg("borderMuted", text);
          const top = indent + edge("╭─ ") + theme.fg("accent", "You") + edge(" " + "─".repeat(content - 4) + "╮");
          const bottom = indent + edge("╰" + "─".repeat(content + 2) + "╯");
          const lines = [zoneStart + top, ...body.map((line, index) =>
            indent + edge("│") + " " + line + " ".repeat(content - widths[index] + 1) + edge("│")), zoneEnd + bottom];
          if (lines.some((line) => visibleWidth(line) !== width - margin)) return native;
          state.width = width;
          state.lines = lines;
        }
        // Keep extra rows added by another renderer, e.g. Compact Tools' activity row.
        return last === native.length - 1 ? state.lines : [...state.lines, ...native.slice(last + 1)];
      } catch { return native; }
    }

    prototype.render = render;
    cleanup = () => {
      // A later wrapper may retain this renderer after shutdown.
      session = undefined;
      if (prototype.render === render) prototype.render = original;
    };
  });
  pi.on("session_shutdown", () => { cleanup?.(); cleanup = undefined; });
}
