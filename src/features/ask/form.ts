import { stripVTControlCharacters } from "node:util";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Key, Markdown, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type MarkdownTheme } from "@earendil-works/pi-tui";
import { inlineRail, panelKeys } from "../../core/panel-style.ts";
import type { Answer, Question } from "./questions.ts";

/** Undefined means cancellation; partial answers never leave the form. */
export async function showForm(
  ui: Pick<ExtensionUIContext, "custom">,
  questions: Question[],
  signal: AbortSignal,
  onFinish?: (answers: Answer[] | undefined) => void,
  native = false,
): Promise<Answer[] | undefined> {
  if (signal.aborted) return;
  let cancel: (() => void) | undefined;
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
          const multi = questions.length > 1;
          const question = questions[tab];
          const caption = multi ? `Ask · ${selected.size}/${questions.length} answered` : "Ask · Choose one";
          const progress = multi ? questions.map((_, i) => selected.has(i) ? "●" : i === tab ? "◉" : "○").join(" ") : "";
          const lines = [native ? theme.fg("accent", "─".repeat(w)) : inlineRail(theme, w, caption.length + 4 <= w ? caption : "Ask", progress)];
          const row = (text: string) => lines.push(...wrapTextWithAnsi(text, w));
          if (multi && native) {
            // Moshi verifies the stock questionnaire's untouched tabs before typing.
            const tabs = questions.map((q, i) => {
              const text = ` ${selected.has(i) ? "■" : "□"} ${q.header} `;
              return i === tab ? theme.bg("selectedBg", theme.fg("text", text)) : theme.fg(selected.has(i) ? "success" : "muted", text);
            });
            const submit = tab === questions.length ? theme.bg("selectedBg", theme.fg("text", " ✓ Submit ")) : theme.fg(canSubmit() ? "success" : "dim", " ✓ Submit ");
            row(` ← ${tabs.join(" ")} ${submit} →`);
            lines.push("");
          } else if (multi) {
            const tabs = [...questions.map((q, i) => ({ label: `${i + 1} ${q.header}${selected.has(i) ? " ✓" : ""}`, ready: selected.has(i) })),
              { label: "Submit", ready: canSubmit() }];
            row(` ${tabs.map(({ label, ready }, i) => i === tab
              ? theme.fg("accent", theme.bold(`[${label}]`))
              : theme.fg(ready ? "success" : "muted", label)).join("   ")}`);
            lines.push("");
          }
          if (!question) {
            row(theme.fg("accent", theme.bold(native ? " Ready to submit" : " Review answers")));
            questions.forEach((q, i) => {
              const answer = selected.get(i);
              row(` ${theme.fg("muted", `${q.header}:`)} ${answer?.answer ?? theme.fg("warning", "(unanswered)")}`);
            });
            if (!canSubmit()) row(theme.fg("warning", " Answer every question before submitting."));
            else if (native) row(theme.fg("success", " Press Enter to submit"));
          } else {
            row(theme.bold(` ${question.question}`));
            lines.push("");
            question.options.forEach((option, i) => {
              // Keep the native terminal/Moshi numbered rows unchanged, including their indentation.
              row(`${i === cursor ? "> " : "  "}${i + 1}. ${option.label}`);
              if (option.description) {
                if (w > 7) {
                  for (const line of wrapTextWithAnsi(option.description, w - 5)) {
                    lines.push(theme.fg("muted", `     ${line}`));
                  }
                } else row(theme.fg("muted", `     ${option.description}`));
              }
            });
            const preview = question.options[cursor].preview;
            if (preview !== previewText) {
              previewText = preview;
              const safe = preview && stripVTControlCharacters(preview).replace(/[\p{Cc}]/gu, (ch) => ch === "\n" || ch === "\r" || ch === "\t" ? ch : "");
              markdown = safe ? new Markdown(safe, 0, 0, markdownTheme) : undefined;
            }
            const rail = w >= 18 ? theme.fg("borderMuted", " │ ") : "";
            const rendered = markdown?.render(w - (rail ? 3 : 0));
            if (rendered?.length) {
              const rows = Math.max(2, Math.min(10, Math.floor(tui.terminal.rows / 3)));
              previewOffset = Math.min(previewOffset, Math.max(0, rendered.length - rows));
              const end = Math.min(rendered.length, previewOffset + rows);
              lines.push("");
              row(`${theme.fg("accent", ` Preview (${previewOffset + 1}–${end}/${rendered.length})`)}${rendered.length > rows ? theme.fg("muted", " · PgUp/PgDn scroll") : ""}`);
              lines.push(...rendered.slice(previewOffset, end).map((line) => rail + line));
            }
          }
          lines.push("");
          const hints = question
            ? ["↑/↓ Move", multi ? "Enter Confirm" : "Enter Select"]
            : canSubmit() ? ["Enter Submit"] : [];
          if (multi) hints.push(w < 58 ? "Tab Switch" : "Tab/←/→ Switch step");
          hints.push("Esc Cancel");
          let hintLine = "";
          if (native) {
            row(theme.fg("dim", multi ? " Tab/←→ navigate • ↑↓ select • Enter confirm • Esc cancel" : " ↑↓ navigate • Enter select • Esc cancel"));
          } else for (const hint of hints) {
            const joined = hintLine ? `${hintLine} · ${hint}` : hint;
            if (hintLine && visibleWidth(joined) + 1 > w) {
              row(" " + panelKeys(theme, hintLine));
              hintLine = hint;
            } else hintLine = joined;
          }
          if (!native) row(" " + panelKeys(theme, hintLine));
          lines.push(native ? theme.fg("accent", "─".repeat(w)) : inlineRail(theme, w));
          return lines.map((line) => truncateToWidth(line, w));
        },
        invalidate() { markdown?.invalidate(); },
      };
    }, { blocked: { kind: "question", message: "Pi has a question" } });
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
  }
}
