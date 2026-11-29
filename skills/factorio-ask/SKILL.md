---
name: factorio-ask
description: Ask the human to choose among concrete options with Factorio's questionnaire, Markdown previews, or opt-in Moshi cards. Covers cancellation, child Ask, and observing question lifecycle events. Use chat for open-ended answers.
---

# Ask the user with Factorio

Use `ask` when you cannot safely choose on the user's behalf and can state useful, distinct choices. Don't ask for information already available or use the questionnaire just to announce what you'll do. If the user needs to explain something in their own words, use chat instead.

Before composing a questionnaire or integrating its UI, read the [complete Ask contract](references/contract.md) for validation, response shapes, queue behavior, Moshi and extension events. Call `ask` with this shape:

```json
{
  "questions": [{
    "header": "Checks",
    "question": "How should we verify this change?",
    "options": [
      { "label": "Targeted tests", "description": "Run only the tests for the changed feature." },
      { "label": "Full suite", "preview": "Run the type check and all tests." },
      { "label": "Skip for now" }
    ]
  }]
}
```

- Send 1–4 questions, each with one explicit single-choice option list. There's no default, multi-select, extra notes field, or free-text answer. Offer a meaningful alternative whenever the listed choices might not fit.
- Keep `header` (12 characters), `question` (240), `label` (60), and optional `description` (160) on one line. Put longer context in `preview` (Markdown); essential distinctions should also be visible without it. Option labels must be distinct within a question.
- Read `details.answers` by zero-based `questionIndex`. Each item has `kind: "option"` and the chosen `answer` (its label). If `details.cancelled` is true, the whole batch was dismissed; do not infer an answer or automatically reopen it. Handle tool errors separately: invalid input is not cancellation, and `details.error: "no_ui"` means nothing was shown. Use normal chat if the decision is still needed.
- An answer records a choice, not permission to bypass a tool's approval or policy. If both Factorio and pi-workflow are installed, enable only one provider of `ask`.

## UI and delegated questions

- In the terminal, the user can move with ↑/↓, select with Enter, switch questions with Tab or ←/→, and scroll previews with PgUp/PgDn. A batch needs an answer to every question and a final **Submit**. In RPC mode, Pi asks one selection at a time, without Markdown previews or Moshi cards. With no UI, no answer is invented.
- A child with explicit `ask` uses the human's main Pi UI. Multiple children queue in arrival order. Esc dismisses only the visible questionnaire; a caller abort or session shutdown cancels its pending work as well. Use child-only `ask_supervisor` for a decision from the immediate calling agent, not a human questionnaire. See the [subagents skill](../factorio-subagents/SKILL.md#finish-or-rejoin-a-run).

## Moshi and extension integration

- **Moshi cards:** Start a Moshi-connected Pi terminal with `FACTORIO_MOSHI_ASK=1`; `MOSHI_SOCKET_PATH` optionally selects the local socket. The visible form emits `QuestionAsked` and `QuestionResolved` with the same ID. The open message includes question content and previews (up to 8 KiB UTF-8 per option); the close message does not include answers. Factorio does not accept replies on the socket. Use the terminal if the daemon is absent; phone answering is not verified for Factorio.
- **Other Pi extensions:** Observe `factorio:ask:opened` and `factorio:ask:closed` with `pi.events.on`. Both include only `version: 1` and `requestId`; close adds `status: "answered" | "cancelled" | "failed"`. No question or answer is on this bus, and a queued request emits nothing until shown. These are observation events, not requests or approvals.
