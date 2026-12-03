# Ask

Use `questionnaire` for Factorio Ask in Pi and Moshi:

```json
{
  "questions": [{
    "id": "q1",
    "prompt": "How should we verify the change?",
    "label": "Tests",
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
| `id` | Unique per call, 1–32 ASCII letters, digits, `_` or `-` |
| `prompt` | 240 characters |
| `label` (tab title) | 12 characters |
| `label` (the option and its returned value) | 60 characters |
| `description` (optional one-line summary) | 160 characters |
| `preview` (optional Markdown) | Scrollable in Pi; not included in the Moshi card |

The text limits count Unicode code points. Short fields are rejected if over the limit, not truncated. Use one line for each short field. In the terminal, use ↑/↓ to move through choices, Enter to select, Tab or ←/→ to switch questions, and PgUp/PgDn to scroll a preview. For a batch, choose one option per question, then confirm on **Submit**. Esc discards the whole batch. There is no default answer, free-text field, or multi-select. The tool returns `{ answers: [{ questionIndex, kind: "option", answer }], cancelled }` with zero-based indices. RPC mode falls back to one selection dialog per question; it does not render Markdown or publish Moshi cards. Without UI, no answer is invented.

## Migrate from `ask`

Factorio no longer registers `ask`. Replace it with `questionnaire` in agent `tools` lists, overrides, and Pi tool selections. For old calls (including `tools.ask(…)` in codemode), use `questionnaire` with `label` instead of `header`, `prompt` instead of `question`, and a unique `id` on every question. Keep `questionnaire` active in the calling session. The answer shape, Ask events, and adapter protocol have not changed. Load only one provider of `questionnaire`.

## Moshi

Install or update the [stock Pi hook](https://getmoshi.app/docs/chat-view-pi) with `moshi-hook install --target pi`, then restart Pi. The hook recognizes `questionnaire` and uses the live Pi call ID. Moshi verifies the untouched terminal form before selecting options and submitting it. If Moshi refuses the form (for example, because a batch was partly answered), finish in Pi. Factorio no longer sends its own Moshi notifications or requires an Ask environment flag.

Verified against Moshi 0.4.71's answer endpoint in a real Pi terminal for one question, a batch, and a question with a Pi-only preview.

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

The events are in-process notifications, not a history or approval mechanism. Other loaded extensions can emit on the same bus; these events don't authorize anything. Moshi uses Pi’s regular tool events instead, not these public Factorio events.

## Durable answer adapters (opt-in)

Install a compatible, trusted Pi adapter extension, then open **`/factorio-config` → Ask integrations → Answer adapters**. Choose **Enable** next to the adapter's name. Factorio saves the choice and uses it on the next Ask, including after restarting Pi. To turn it off, choose **Disable** in the same menu. An enabled adapter missing from the current session is marked **not loaded**; ordinary Ask still works. No environment variables or launch flags are needed. Factorio implements the interface but does not bundle an external adapter.

A compatible adapter advertises itself by listening on `factorio:ask:adapters:discover`. Register the listener in the extension factory and reply synchronously with its stable unique ID and a display name. Discovery carries no question data. If two adapters claim the same ID, Factorio does not offer questions to either for that ID. Up to eight adapters can be enabled.

```ts
pi.events.on("factorio:ask:adapters:discover", (data: unknown) => {
  const request = data as { version?: unknown; reply?: (adapter: { id: string; label: string }) => void } | undefined;
  if (request?.version === 1 && typeof request.reply === "function") {
    request.reply({ id: "my-adapter", label: "My Answer Adapter" });
  }
});
```

IDs match `[a-z][a-z0-9_-]{0,31}`. Display names are 1–80 UTF-16 code units without control or formatting characters. In a saved Pi session, enabled, loaded adapters receive an `opened` event with the questions, labels, and descriptions (no Markdown previews). The adapter must obtain a real human answer before submitting. Local input remains available, and the first valid complete submission wins. Unsaved sessions keep ordinary local Ask. Questions with more than 128 options per question or more than 64 KiB of adapter metadata are not sent to adapters.

| Channel suffix after `factorio:ask:adapter:<id>:` | v1 exchange |
| --- | --- |
| `opened` | `{ version: 1, requestId, questions }` |
| `request` | `{ action: "submitAnswer", requestId, submissionId, choices, reply }`, or `{ action: "status", requestId, reply }` |
| `closed` | `{ version: 1, requestId, state }`; no answer or receipt contents |

`choices` is an array of the exact offered labels in question order. Use a fresh UUID v4 `submissionId` for each new submission. On transport failure, retry with the **same** ID and values. `reply` receives `{ status: "accepted", receipt: { version: 1, requestId, submissionId } }` for a new accepted action or an exact retry. Other submission statuses are `invalid` (malformed or not an offered complete answer), `conflict` (the request already accepted a different submission), `closed` (not actionable), and `unavailable` (storage unavailable or durability not confirmed). Status returns `{ state }`, plus the receipt when `accepted`. Other states: `open`, `cancelled`, `failed`, `inactive` (an intent exists but no durable final decision and this Pi does not own the question), `not_found`, and `unavailable`.

There is no network listener or model-facing action. Named channels are routing, **not** isolation from other extensions loaded in the same Pi process. The adapter owns any external transport, human authentication, and delivery. Its failure or a lost event does not undo an accepted answer. Factorio records the intent and final choices in a private `.factorio-interactions` directory beside the saved session, before acknowledging. Only enable this where local persistence of answer labels is appropriate. The directory has a fixed ceiling of 2,048 entries and no automatic pruning; the feature requires an owner-private filesystem with hard links and directory fsync (not supported on Windows). If the store fails, Ask reports an error without returning a guessed or nondurable answer. An accepted receipt does **not** mean the model received it: reopening only reads status, never resurrects the form or restarts the turn.

### RPC clients

Standard `extension_ui_response` remains usable. When durable adapters are enabled, the native `select` frame is immediately followed by an `extension_ui_request` / `setStatus` frame with `statusKey: "factorio:ask:v1:picker"`; its `statusText` is JSON `{ version: 1, requestId, questionIndex }`. Associate it with the preceding select's Pi ID. The batch's completion frame uses `statusKey: "factorio:ask:v1"` and JSON `{ version: 1, requestId, state }`. Dismiss only the matching picker, without sending `abort`. You can recover a missed close by sending an RPC `prompt` for `/factorio-ask-status <requestId>`; the command does not run the model and returns JSON status in `setStatus` with `statusKey: "factorio:ask:v1:status"`. Do not keep a stale picker when the request is no longer open. The RPC status protocol does not expose a general submit command; that action belongs to the enabled adapter.
