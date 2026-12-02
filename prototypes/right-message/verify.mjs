import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AssistantMessageComponent, UserMessageComponent, initTheme } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import rightMessage from './right-message.mjs';

const clean = lines => lines.map(stripTerminalSequences);

test('native user Markdown in a bounded right-side frame; assistant untouched', () => {
  initTheme('dark');
  const hooks = {};
  let theme = { fg: (_color, text) => text };
  const restore = UserMessageComponent.prototype.render;
  const assistant = AssistantMessageComponent.prototype.render;
  const short = new UserMessageComponent('Can you check the diff?');
  const baseline = short.render(20);
  rightMessage({ on(name, handler) { hooks[name] = handler; } });
  assert.equal(AssistantMessageComponent.prototype.render, assistant);
  assert.deepEqual(short.render(20), baseline);
  hooks.session_start({}, { mode: 'tui', ui: { get theme() { return theme; } } });
  try {
    for (const width of [24, 32, 55, 80, 120, 240]) {
      const card = short.render(width);
      assert.match(card[0], /^\x1b\]133;A\x07 +╭─ You /);
      assert.match(card.at(-1), /^\x1b\]133;B\x07\x1b\]133;C\x07 +╰/);
      assert.ok(card.every(line => visibleWidth(line) === width - 2));
      assert.equal(new Set(clean(card).map(line => line.search(/\S/))).size, 1);
      const words = clean(card).slice(1, -1).map(line => line.trim().slice(1, -1).trim()).join(' ');
      assert.equal(words, 'Can you check the diff?');
      assert.equal(short.render(width), card, 'warm renders reuse their rows');
    }
    assert.deepEqual(short.render(20), baseline);
    const rich = new UserMessageComponent('**Bold** 中文 👩‍💻\n\n1. First\n2. Second\n\n```js\nfunction hello() {\n  return "世界";\n}\n```\n\nA long sentence with enough words to make the native Markdown wrap inside the right-aligned card at narrow widths.');
    for (const width of [38, 90]) {
      const rows = rich.render(width);
      const text = clean(rows).join('\n');
      assert.match(text, /Bold 中文 👩‍💻/);
      assert.match(text, /1\. First/);
      assert.match(text, /│ {5}return "世界";/);
      assert.ok(rows.every(line => visibleWidth(line) === width - 2));
    }
    theme = { fg: (_color, text) => `\x1b[31m${text}\x1b[39m` };
    assert.match(short.render(80)[0], /\x1b\[31m/);
  } finally {
    hooks.session_shutdown();
  }
  assert.equal(UserMessageComponent.prototype.render, restore);
});
