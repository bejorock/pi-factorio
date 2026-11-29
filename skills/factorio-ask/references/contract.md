# Ask: input, answers, and UI behavior

Use `ask` to get a real human choice; use ordinary chat for free text, multi-select or an open-ended discussion. An answer is not a permission grant and doesn't bypass any subsequent tool approval. Don't ask the model to guess an answer or interpret a cancellation as consent.

```js
ask({ questions: [{
  header: "Coverage",
  question: "Which checks should I run?",
  options: [
    { label: "Focused", description: "Run checks for the changed module" },
    { label: "Full suite", preview: "### Full suite\nRun type checks and all tests." },
    { label: "Skip", description: "Do not run checks now" },
  ],
}] })
```

| Field | Accepted input |
| --- | --- |
| `questions` | Array of 1–4 questions. Question text must be distinct after trimming and ignoring case. |
| `question` | Required nonblank single line, at most 240 Unicode code points. |
| `header` | Required nonblank single line, at most 12 code points, used for tabs and summaries. |
| `options` | Nonempty array. Supply useful alternatives including declining or revising where appropriate; prefer short lists. |
| `label` | Required nonblank single line at most 60 code points, without outer whitespace; unique within a question ignoring case. Returned verbatim. |
| `description` | Optional single-line trade-off up to 160 code points; empty string is allowed. |
| `preview` | Optional multiline Markdown string. Only the Moshi copy is capped at 8 KiB UTF-8 per option, not the terminal preview. Keep it concise and omit secrets. |

No extra properties, defaults, free-text field, notes or multi-select. Single-line limits reject rather than truncate. Separate genuine decisions into questions and give each option a concrete meaning.

- **Answered:** `details: { answers: [{ questionIndex: 0, kind: "option", answer: "Focused" }], cancelled: false }`. Each zero-based index points into the submitted array. Use `details`, not a reconstructed answer from the display text.
- **Dismissed or aborted:** `details: { answers: [], cancelled: true }`; previous selections from the same batch are discarded. Don't automatically reprompt.
- **Invalid or unavailable:** Runtime validation or no interactive UI returns `isError: true` with `details: { answers: [], cancelled: false, error }` (e.g. `no_ui`, `duplicate_question`, `duplicate_option_label`). Pi can reject malformed arguments at schema validation before the tool runs. Handle that as an error too, not a skipped or answered decision.

In terminal Pi use ↑/↓ and Enter, Tab or ←/→ to switch questions, and PgUp/PgDn to scroll Markdown. A batch needs one choice per question, then **Submit**; Esc dismisses only the open dialog. RPC clients with interactive UI get sequential selection prompts without Markdown or Moshi, but still no partial result. Headless Pi can't answer. Dialogs queue in arrival order; shutdown cancels open and queued requests. A child must explicitly be granted `ask` and reach a callable `ask` in the main Pi session. `ask_supervisor` is different; it asks the immediate calling agent. If `pi-workflow` is also installed, load only one provider of `ask`.

## Moshi and extension observers

Moshi is off by default. Set `FACTORIO_MOSHI_ASK=1` **before starting** a Moshi-connected Pi to publish a native question card through the local socket; `MOSHI_SOCKET_PATH` overrides its path. `QuestionAsked` exposes question and option text, bounded previews, and session/terminal IDs. `QuestionResolved` pairs by the same ID and does not send the answer. The socket cannot submit input. Where supported, Moshi uses verified terminal input; phone delivery and answering have not been verified for Factorio. No daemon or failed delivery does not block the terminal form.

Other extensions can observe the Pi event bus: `factorio:ask:opened` carries `{ version: 1, requestId }`, and `factorio:ask:closed` adds `status: "answered" | "cancelled" | "failed"`. No question text or answer travels on these events. IDs pair visible dialogs within the Pi process. Queued-but-never-opened, invalid and no-UI requests don't emit a pair. Events are not a durable log, an authenticated reply channel or permission signals; other extensions can emit them too.
