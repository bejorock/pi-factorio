# Changelog

## [0.1.0]

- **Ask:** Single questions and short questionnaires with Markdown previews, keyboard navigation, and optional Moshi question cards.
- **Subagents:** Discover configured agents and delegate one task or a bounded batch. Forward only explicitly granted parent tools. Opt-in supervisor questions can pause a child while the parent agent decides.
- **Workflows:** Run saved JavaScript scripts or review and run isolated inline drafts. Fan out to attached agents, collect schema-validated results, and inspect live and past runs with `/workflow-runs`.
- **Recovery:** Opt-in workflow checkpoints can resume eligible interrupted runs. Replay a selected agent or an agent-only phase, or edit a sequential inline run and reuse its confirmed prefix. Standalone subagents can opt into native Pi transcript recording and continue a recorded child with a new task. Unknown tool effects are not retried automatically.
- **Reliability:** Progress-aware model idle detection with a hard per-response cap, native shell watchdogs, one automatic replacement for an eligible tool-free model stall, and bounded child shutdown with explicit unknown outcomes.
- **Parallel relaunch:** Opt-in inline agent groups can reuse confirmed successes and rerun only failed members after approval, then recompute downstream groups in a linked run.

- **Bundled skills:** On-demand usage guides for Ask, Subagents, and Workflows, discoverable as `/skill:factorio-ask`, `/skill:factorio-subagents`, and `/skill:factorio-workflows`.

Factorio does not bundle agent definitions or run workflows in the background. See the [workflow guide](src/features/workflow/README.md) for trust, approval, and recovery requirements.
