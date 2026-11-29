# Ask

Use `ask` for the questionnaire format migrated from `pi-workflow`:

```json
{
  "questions": [{
    "question": "How should we verify the change?",
    "header": "Tests",
    "options": [
      { "label": "Quick check", "description": "Run the targeted tests first" },
      { "label": "Full check", "preview": "### Full check\nRun the type check and the whole test suite." },
      { "label": "Neither" }
    ]
  }]
}
```

| Field | Limit |
| --- | --- |
| `questions` | 1–4 per call |
| `question` | 240 characters |
| `header` (tab title) | 12 characters |
| `label` (the option and its returned value) | 60 characters |
| `description` (optional one-line summary) | 160 characters |
| `preview` (optional Markdown) | Scrollable in the terminal; the Moshi copy is capped at 8 KiB UTF-8 per option |

The text limits count Unicode code points. Short fields are rejected if over the limit, not truncated. Use one line for each short field. In the terminal, use ↑/↓ to move through choices, Enter to select, Tab or ←/→ to switch questions, and PgUp/PgDn to scroll a preview. For a batch, choose one option per question, then confirm on **Submit**. Esc discards the whole batch. There is no default answer, free-text field, or multi-select. The tool returns `{ answers: [{ questionIndex, kind: "option", answer }], cancelled }` with zero-based indices. RPC mode falls back to one selection dialog per question; it does not render Markdown or publish Moshi cards. Without UI, no answer is invented.

If you also load `pi-workflow`, enable only one provider of the tool named `ask`.

## Moshi (opt-in)

Start your Moshi-connected Pi session with `FACTORIO_MOSHI_ASK=1` in its environment. The native `ask` form sends a `QuestionAsked` message to the **local** Moshi socket after the form renders, then a `QuestionResolved` message with the same ID when it closes. The open message includes the question, option text, and previews, plus session and terminal identifiers used by Moshi. The close message does not include your answer. Enable this only if you want that question content to be visible in Moshi. If the daemon is missing or unreachable, you can still answer in Pi. `MOSHI_SOCKET_PATH` can override the socket path.

Factorio does not accept answers on the socket. Moshi's native answering path, where supported, uses verified input into the open terminal form. The message format and lifecycle are tested against a local socket; phone delivery, clearing, and answering are **not yet verified for Factorio**.

## Events for other Pi extensions

Subscribe on Pi's existing event bus. Payloads are versioned and contain only:

| Channel | Payload |
| --- | --- |
| `factorio:ask:opened` | `{ version: 1, requestId: string }` |
| `factorio:ask:closed` | `{ version: 1, requestId: string, status: "answered" \| "cancelled" \| "failed" }` |

```ts
pi.events.on("factorio:ask:opened", (event) => {
  // Observe activity only. No question text, options, or answer is sent here.
});
```

Each visible dialog gets a fresh, opaque ID and exactly one closing event in a normally running Pi process. If a dialog is already open, new requests wait in arrival order. A queued request emits nothing until it is shown; aborting it while it waits removes it without opening a dialog. Esc dismisses only the visible dialog. Invalid input, no UI, and already-aborted calls do not open a question. Shutdown (including reload) cancels visible and queued requests; late replies are ignored. Pi itself may require the active model run to end before it can reload.

The events are in-process notifications, not a history or approval mechanism. Other loaded extensions can emit on the same bus; these events don't authorize anything. The opt-in Moshi adapter is separate and does not add content to these public events.
