---
name: factorio-ask
description: Ask the human to choose among concrete options with Factorio's questionnaire, Markdown previews, or native Moshi answering. Covers cancellation, child Ask, and observing question lifecycle events. Use chat for open-ended answers.
---

# Ask the user with Factorio

Use `questionnaire` when you cannot safely choose on the user's behalf and can state useful, distinct choices. Don't ask for information already available or use the questionnaire just to announce what you'll do. If the user needs to explain something in their own words, use chat instead.

Before composing a questionnaire or integrating its UI, read the [complete Ask contract](references/contract.md) for validation, response shapes, queue behavior, Moshi and extension events. Call `questionnaire` with this shape:

```json
{
  "questions": [{
    "id": "q1",
    "label": "Checks",
    "prompt": "How should we verify this change?",
    "options": [
      { "label": "Targeted tests", "description": "Run only the tests for the changed feature." },
      { "label": "Full suite", "preview": "Run the type check and all tests." },
      { "label": "Skip for now" }
    ]
  }]
}
```

- Send 1–4 questions, each with one explicit single-choice option list. There's no default, multi-select, extra notes field, or free-text answer. Offer a meaningful alternative whenever the listed choices might not fit.
- Give every question a unique `id` such as `q1`. Keep the tab `label` (12 characters), `prompt` (240), choice `label` (60), and optional `description` (160) on one line. `preview` (Markdown) is only shown in Pi; put essential distinctions in the descriptions. Choice labels must be distinct within each question.
- Read `details.answers` by zero-based `questionIndex`. Each item has `kind: "option"` and the chosen `answer` (its label). If `details.cancelled` is true, the whole batch was dismissed; do not infer an answer or automatically reopen it. Handle tool errors separately: invalid input is not cancellation, and `details.error: "no_ui"` means nothing was shown. Use normal chat if the decision is still needed.
- An answer records a choice, not permission to bypass a tool's approval or policy. Load only one provider of `questionnaire`. The `ask` callable remains for existing codemode scripts and profiles; it is not recognized by the Moshi bridge.

## UI and delegated questions

- In the terminal, the user can move with ↑/↓, select with Enter, switch questions with Tab or ←/→, and scroll previews with PgUp/PgDn. A batch needs an answer to every question and a final **Submit**. In RPC mode, Pi asks one selection at a time, without Markdown previews or Moshi cards. With no UI, no answer is invented.
- A child with explicit `questionnaire` uses the human's main Pi UI and the same native Moshi contract. Existing `ask` grants still work in Pi. Multiple children queue in arrival order. Esc dismisses only the visible questionnaire; a caller abort or session shutdown cancels its pending work as well. Use child-only `ask_supervisor` for a decision from the immediate calling agent, not a human questionnaire. See the [subagents skill](../factorio-subagents/SKILL.md#finish-or-rejoin-a-run).

## Moshi and extension integration

- **Moshi:** Install or update Moshi's Pi hook (`moshi-hook install --target pi`) and restart Pi. In a Moshi-connected terminal, the stock hook publishes `questionnaire` and Moshi answers through the verified terminal bridge. Factorio needs no environment flag. If the terminal form was already changed, finish in Pi.
- **Other Pi extensions:** Observe `factorio:ask:opened` and `factorio:ask:closed` with `pi.events.on`. Both include only `version: 1` and `requestId`; close adds `status: "answered" | "cancelled" | "failed"`. No question or answer is on this bus, and a queued request emits nothing until shown. These are observation events, not requests or approvals.
