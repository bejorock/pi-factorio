import { getPackageDir, UserMessageComponent, VERSION } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { realpathSync } from 'node:fs';

const zoneStart = '\x1b]133;A\x07';
const zoneEnd = '\x1b]133;B\x07\x1b]133;C\x07';

// Pi 1.7.0 has a public Markdown transformer, but not a layout hook for
// built-in user messages. This optional preview decorates that one component.
export default function rightMessage(pi) {
  if (VERSION !== '1.7.0') return;
  let prototype;
  try {
    // The managed Pi CLI uses a bundled copy of the components; the SDK can use
    // the unbundled exports. Resolve the actual CLI path, not the jiti copy.
    const entry = realpathSync(process.argv[1] ?? '').replaceAll('\\', '/');
    const native = createRequire(join(getPackageDir(), 'package.json'));
    prototype = (entry.endsWith('/dist/bundle/cli.js')
      ? native('./dist/bundle/index.js').UserMessageComponent
      : UserMessageComponent).prototype;
  } catch { return; }
  const original = prototype.render;
  if (!Object.hasOwn(prototype, 'render') || typeof original !== 'function') return;

  let ui;
  const cache = new WeakMap();
  function render(width) {
    const child = this.children?.length === 1 ? this.children[0] : undefined;
    if (!ui || width < 24 || child?.constructor?.name !== 'Markdown' || !child.options || !child.theme ||
        typeof child.text !== 'string' || !child.defaultTextStyle) return original.call(this, width);

    try {
      const theme = ui.theme;
      let state = cache.get(this);
      if (!state || state.child !== child || state.theme !== theme || state.source !== child.text) {
        const { bgColor: _fill, ...textStyle } = child.defaultTextStyle;
        const markdown = new child.constructor(child.text, 0, 0, child.theme, textStyle, child.options);
        state = { child, source: child.text, theme, markdown };
        cache.set(this, state);
      }
      if (state.width === width && state.lines) return state.lines;
      const margin = 2;
      // Short prompts hug the message; longer prompts wrap at a readable width.
      const capacity = Math.min(94, Math.floor(width * 0.74), width - margin - 4);
      const body = state.markdown.render(capacity).map(line => line.trimEnd());
      if (!body.length || body.some(line => /\x1b(?:_G|\]1337;File=)/.test(line))) return original.call(this, width);
      const widths = body.map(line => visibleWidth(line));
      const content = widths.reduce((max, columns) => Math.max(max, columns), 7);
      if (content > capacity || !body.some(line => stripTerminalSequences(line).trim())) return original.call(this, width);
      const indent = ' '.repeat(width - margin - content - 4);
      const edge = text => theme.fg('borderMuted', text);
      const top = indent + edge('╭─ ') + theme.fg('accent', 'You') + edge(' ' + '─'.repeat(content - 4) + '╮');
      const bottom = indent + edge('╰' + '─'.repeat(content + 2) + '╯');
      const lines = [zoneStart + top, ...body.map((line, index) =>
        indent + edge('│') + ' ' + line + ' '.repeat(content - widths[index] + 1) + edge('│')),
      zoneEnd + bottom];
      if (lines.some(line => visibleWidth(line) !== width - margin)) return original.call(this, width);
      state.width = width;
      state.lines = lines;
      return lines;
    } catch {
      return original.call(this, width);
    }
  }

  if (Object.hasOwn(prototype, 'render')) prototype.render = render;
  pi.on('session_start', (_event, ctx) => { if (ctx.mode === 'tui') ui = ctx.ui; });
  pi.on('session_shutdown', () => {
    ui = undefined;
    if (prototype.render === render) prototype.render = original;
  });
}
