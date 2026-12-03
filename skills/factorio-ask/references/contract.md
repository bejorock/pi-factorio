# Ask: input, answers, and UI behavior

Use `questionnaire` to get a real human choice; use ordinary chat for free text, multi-select or an open-ended discussion. An answer is not a permission grant and doesn't bypass any subsequent tool approval. Don't ask the model to guess an answer or interpret a cancellation as consent.

```js
questionnaire({ questions: [{
  id: "q1",
  label: "Coverage",
  prompt: "Which checks should I run?",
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
| `id` | Required unique ID within the batch, 1–32 ASCII letters, digits, `_` or `-`. |
| `prompt` | Required nonblank single line, at most 240 Unicode code points. |
| Question `label` | Required nonblank single line, at most 12 code points, used for tabs and summaries. |
| `options` | Nonempty array. Supply useful alternatives including declining or revising where appropriate; prefer short lists. |
| `label` | Required nonblank single line at most 60 code points, without outer whitespace; unique within a question ignoring case. Returned verbatim. |
| `description` | Optional single-line trade-off up to 160 code points; empty string is allowed. |
| `preview` | Optional multiline Markdown string. Only displayed in Pi, not in the Moshi card. Keep it concise and omit secrets. |

No extra properties, defaults, free-text field, notes or multi-select. Single-line limits reject rather than truncate. Separate genuine decisions into questions and give each option a concrete meaning.

- **Answered:** `details: { answers: [{ questionIndex: 0, kind: "option", answer: "Focused" }], cancelled: false }`. Each zero-based index points into the submitted array. Use `details`, not a reconstructed answer from the display text.
- **Dismissed or aborted:** `details: { answers: [], cancelled: true }`; previous selections from the same batch are discarded. Don't automatically reprompt.
- **Invalid or unavailable:** Runtime validation or no interactive UI returns `isError: true` with `details: { answers: [], cancelled: false, error }` (e.g. `no_ui`, `duplicate_question`, `duplicate_option_label`). Pi can reject malformed arguments at schema validation before the tool runs. Handle that as an error too, not a skipped or answered decision.

In terminal Pi use ↑/↓ and Enter, Tab or ←/→ to switch questions, and PgUp/PgDn to scroll Markdown. A batch needs one choice per question, then **Submit**; Esc dismisses only the open dialog. RPC clients with interactive UI get sequential selection prompts without Markdown or Moshi, but still no partial result. Headless Pi can't answer. Dialogs queue in arrival order; shutdown cancels open and queued requests. A child must explicitly be granted `questionnaire` to use the main session's native form. The callable `ask` still accepts the previous `{questions:[{header,question,options}]}` shape for codemode and existing child profiles, but is not recognized by Moshi. `ask_supervisor` asks the immediate calling agent instead. Load only one provider of each tool name.

## Moshi and extension observers

Use an up-to-date Moshi Pi hook (`moshi-hook install --target pi`, then restart Pi). The hook publishes the question and choices with the real Pi tool call ID. Moshi verifies the untouched form before typing choices and submitting. The stock card shows descriptions but not Markdown previews. If Moshi refuses a changed or stale form, finish in the terminal. Factorio has no separate Moshi socket or notification flag.

Other extensions can observe the Pi event bus: `factorio:ask:opened` carries `{ version: 1, requestId }`, and `factorio:ask:closed` adds `status: "answered" | "cancelled" | "failed"`. No question text or answer travels on these events. IDs pair visible dialogs within the Pi process. Queued-but-never-opened, invalid and no-UI requests don't emit a pair. Events are not a durable log, an authenticated reply channel or permission signals; other extensions can emit them too.

## Durable extension adapters

A human can also answer through a separately installed trusted adapter. In Pi, open `/factorio-config` → **Ask integrations** → **Answer adapters** and choose **Enable** next to its name. Factorio remembers the choice; normal Pi startup is unchanged. A missing adapter is marked **not loaded**. Adapter replies only work in saved Pi sessions and are not a model tool. The first complete valid answer wins whether it came from the local UI or an adapter. If Ask returns `error: "answer_storage"`, do not interpret it as an answer or automatically repeat an uncertain submission. An adapter can retry its exact submission ID and choices or query a receipt; a saved receipt does not prove the model received the answer. Do not enable one or publish a question externally without the user's instruction.

- In the adapter factory, listen on `factorio:ask:adapters:discover`. On `{ version: 1, reply }`, call `reply({ id, label })` synchronously. `id` is stable and matches `[a-z][a-z0-9_-]{0,31}`; `label` is a display name of up to 80 UTF-16 code units, without control or formatting characters. The config menu lists loaded compatible adapters by name; duplicate IDs are not enabled for delivery. Discovery does not carry question text.
- Listen on `factorio:ask:adapter:<adapter-id>:opened` for `{ version: 1, requestId, questions }`; questions contain labels and descriptions, not previews. More than 128 options in a question or more than 64 KiB of metadata is not forwarded. The matching `:closed` event reports `{ version: 1, requestId, state }` and no answer.
- Emit on `factorio:ask:adapter:<adapter-id>:request` with `{ action: "submitAnswer", requestId, submissionId, choices, reply }`. Use an exact label per question in order, a UUID v4 submission ID, and a callback `reply(result)`. Results are `accepted` with a receipt `{ version: 1, requestId, submissionId }`, or `invalid`, `conflict`, `closed`, `unavailable`. For status, use `{ action: "status", requestId, reply }`; states are `open`, `accepted` (with receipt), `cancelled`, `failed`, `inactive`, `not_found`, or `unavailable`. These named channels are not a security boundary between loaded Pi extensions.
- Durable RPC clients pair native `select` with the next `setStatus` frame whose `statusKey` is `factorio:ask:v1:picker` (`statusText` JSON with `{ version: 1, requestId, questionIndex }`). `factorio:ask:v1` publishes `{ version: 1, requestId, state }` on close. Dismiss the matching picker, not the agent turn. To recover status, send RPC `prompt` with the `/factorio-ask-status` command and the request ID. It replies via `factorio:ask:v1:status` without a model turn. There is no generic RPC submit command.
- Accepted labels are stored beside the saved Pi session in a private `.factorio-interactions` directory. There is no automatic pruning or crash resumption of the original Ask. Enable only on supported filesystems where persisting those labels is appropriate.
