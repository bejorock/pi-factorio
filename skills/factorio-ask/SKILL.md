---
name: factorio-ask
description: Use Factorio's ask tool when the user needs to choose among concrete options or answer a short questionnaire. Use chat for open-ended answers and normal approval prompts for permission.
---

# Ask the user with Factorio

Use `ask` when you cannot safely choose on the user's behalf and can state useful, distinct choices. Don't ask for information already available or use the questionnaire just to announce what you'll do. If the user needs to explain something in their own words, use chat instead.

Call `ask` with this shape:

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
- Read `details.answers` by zero-based `questionIndex`. Each item has `kind: "option"` and the chosen `answer` (its label). If `details.cancelled` is true, the whole batch was dismissed; do not infer an answer or automatically reopen it. If `ask` is unavailable, use normal chat if the decision is still needed.
- An answer records a choice, not permission to bypass a tool's approval or policy. A delegated child uses `ask` for the human, not for a decision from its caller; the latter is `ask_supervisor`, only if granted.
