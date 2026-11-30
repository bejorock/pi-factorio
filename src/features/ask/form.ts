import { stripVTControlCharacters } from "node:util";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Key, Markdown, matchesKey, truncateToWidth, wrapTextWithAnsi, type MarkdownTheme } from "@earendil-works/pi-tui";
import type { Answer, Question } from "./questions.ts";

type Card = { open(): void; close(): Promise<void> };

/** Undefined means cancellation; partial answers never leave the form. */
export async function showForm(
  ui: Pick<ExtensionUIContext, "custom">,
  questions: Question[],
  signal: AbortSignal,
  card?: Card,
  onFinish?: (answers: Answer[] | undefined) => void,
): Promise<Answer[] | undefined> {
  if (signal.aborted) return;
  let cancel: (() => void) | undefined;
  let publish: ReturnType<typeof setTimeout> | undefined;
  try {
    return await ui.custom<Answer[] | undefined>((tui, theme, _kb, done) => {
      let tab = 0;
      let cursor = 0;
      let previewOffset = 0;
      let finished = false;
      const selected = new Map<number, Answer>();
      const canSubmit = () => selected.size === questions.length;
      const finish = (answers?: Answer[]) => {
        if (finished) return;
        finished = true;
        onFinish?.(answers);
        done(answers);
      };
      const go = (index: number) => {
        tab = index;
        cursor = previewOffset = 0;
        tui.requestRender();
      };
      cancel = () => finish();
      signal.addEventListener("abort", cancel, { once: true });
      // If the factory itself was deferred, let Pi mount it before calling done.
      if (signal.aborted) queueMicrotask(cancel);
      const mdColor = (color: Parameters<typeof theme.fg>[0]) => (text: string) => theme.fg(color, text);
      const markdownTheme: MarkdownTheme = {
        heading: mdColor("mdHeading"), link: mdColor("mdLink"), linkUrl: mdColor("mdLinkUrl"),
        code: mdColor("mdCode"), codeBlock: mdColor("mdCodeBlock"), codeBlockBorder: mdColor("mdCodeBlockBorder"),
        quote: mdColor("mdQuote"), quoteBorder: mdColor("mdQuoteBorder"), hr: mdColor("mdHr"), listBullet: mdColor("mdListBullet"),
        bold: (text) => theme.bold(text), italic: (text) => theme.italic(text),
        underline: (text) => theme.underline(text), strikethrough: (text) => theme.strikethrough(text),
      };
      let previewText: string | undefined;
      let markdown: Markdown | undefined;
      return {
        // Keep Page Up/Down in the preview instead of scrolling Pi's transcript.
        capturesViewportInput: true,
        handleInput(key: string) {
          if (finished) return;
          if (matchesKey(key, Key.escape)) return finish();
          const tabCount = questions.length + 1;
          if (questions.length > 1) {
            if (matchesKey(key, Key.tab) || matchesKey(key, Key.right)) return go((tab + 1) % tabCount);
            if (matchesKey(key, Key.shift("tab")) || matchesKey(key, Key.left)) return go((tab + tabCount - 1) % tabCount);
          }
          if (tab === questions.length) {
            if (matchesKey(key, Key.enter) && canSubmit()) finish(questions.map((_, i) => selected.get(i)!));
            return;
          }
          const choices = questions[tab].options;
          if (matchesKey(key, Key.enter)) {
            const answer: Answer = { questionIndex: tab, kind: "option", answer: choices[cursor].label };
            selected.set(tab, answer);
            if (questions.length === 1) return finish([answer]);
            return go(tab + 1);
          }
          if (matchesKey(key, Key.up) || matchesKey(key, Key.down)) {
            cursor = Math.max(0, Math.min(choices.length - 1, cursor + (matchesKey(key, Key.up) ? -1 : 1)));
            previewOffset = 0;
          } else if (matchesKey(key, Key.pageUp)) previewOffset = Math.max(0, previewOffset - 5);
          else if (matchesKey(key, Key.pageDown)) previewOffset += 5;
          else return;
          tui.requestRender();
        },
        render(width: number) {
          const w = Math.max(1, width);
          const border = theme.fg("accent", "─".repeat(w));
          const lines = [border];
          const row = (text: string) => lines.push(...wrapTextWithAnsi(text, w));
          if (questions.length > 1) {
            row(` ← ${questions.map((q, i) => `${selected.has(i) ? "■" : "□"} ${q.header}${i === tab ? " •" : ""}`).join("   ")}   ✓ Submit →`);
            lines.push("");
          }
          const question = questions[tab];
          if (!question) {
            row(theme.fg("accent", " Ready to submit"));
            questions.forEach((q, i) => row(` ${q.header}: ${selected.get(i)?.answer ?? "(unanswered)"}`));
            row(canSubmit() ? " Press Enter to submit" : " Answer every question before submitting.");
          } else {
            row(` ${question.question}`);
            lines.push("");
            question.options.forEach((option, i) => {
              row(`${i === cursor ? "> " : "  "}${i + 1}. ${option.label}`);
              if (option.description) row(`     ${option.description}`);
            });
            const preview = question.options[cursor].preview;
            if (preview !== previewText) {
              previewText = preview;
              const safe = preview && stripVTControlCharacters(preview).replace(/[\p{Cc}]/gu, (ch) => ch === "\n" || ch === "\r" || ch === "\t" ? ch : "");
              markdown = safe ? new Markdown(safe, 0, 0, markdownTheme) : undefined;
            }
            const rendered = markdown?.render(w);
            if (rendered?.length) {
              const rows = Math.max(2, Math.min(10, Math.floor(tui.terminal.rows / 3)));
              previewOffset = Math.min(previewOffset, Math.max(0, rendered.length - rows));
              const end = Math.min(rendered.length, previewOffset + rows);
              lines.push("");
              row(theme.fg("muted", ` Preview (${previewOffset + 1}–${end}/${rendered.length}) · PgUp/PgDn`));
              lines.push(...rendered.slice(previewOffset, end));
            }
          }
          lines.push("");
          row(questions.length > 1 ? " Tab/←→ navigate • ↑↓ select • Enter confirm • Esc cancel" : " ↑↓ navigate • Enter select • Esc cancel");
          lines.push(border);
          const rendered = lines.map((line) => truncateToWidth(line, w));
          if (card && !publish && !finished) publish = setTimeout(() => { if (!finished) card.open(); }, 100);
          return rendered;
        },
        invalidate() { markdown?.invalidate(); },
      };
    }, { blocked: { kind: "question", message: "Pi has a question" } });
  } finally {
    if (publish) clearTimeout(publish);
    if (cancel) signal.removeEventListener("abort", cancel);
    await card?.close();
  }
}
