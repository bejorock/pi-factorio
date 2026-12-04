# Changelog

## Unreleased

- **Permissions:** Tool policy based on `@gotgenes/pi-permission-system` 46.1.1, off by default. Enable it in `/factorio-config` and reload. Manage User and trusted Project rules in `/factorio-permissions`, approve individual requests through Pi's native dialog or Moshi, and use the terminal's Advanced prompt for session grants. Factorio delegates inherit the caller's policy without gaining tools.

## [0.3.2]

- **Documentation:** Rewrote the README with npm installation instructions, examples for questionnaires, Todo lists, subagents, and workflows, and optional Moshi and Herdr setup.

## [0.3.1]

- **License:** Pi Factorio is now licensed under the [MIT License](LICENSE).

## [0.3.0]

- **Breaking — Ask:** `questionnaire` is now the only tool for human questions in Pi and Moshi. Replace `ask` in grants and calls; see the [migration guide](src/features/ask/README.md#migrate-from-ask). `ask_supervisor` and the Ask adapter API are unchanged.

## [0.2.1]

- Re-release of the Herdr integration without code changes.

## [0.2.0]

- **Herdr:** See Pi's current activity, Factorio workflow and subagent progress, and human-input blockers on Herdr’s existing Pi row. Optional sidebar tokens show activity and Todo counts. The official Herdr Pi integration still owns lifecycle and session restore; Factorio reports no prompts or results.

## [0.1.0]

- **Ask:** Single questions and short questionnaires with Markdown previews, keyboard navigation, and native answering through Moshi's Pi hook.
- **Todo:** Batch creation, dependencies, session-branch persistence, an editor widget, and the `/todos` browser. Optional Moshi checklists and same-session events let other apps or extensions display progress.
- **Subagents:** Discover workspace agent profiles, delegate one task or a batch, and continue named conversations. Children run granted tools locally and can ask the parent or user through explicit grants. Browse runs and transcripts with `/subagent-runs`.
- **Workflows:** Run saved JavaScript scripts or isolated inline drafts. Fan out to attached agents, collect schema-validated results, and inspect and control runs with `/workflow-runs`.
- **Recovery:** Opt-in workflow checkpoints can resume eligible interrupted runs. Replay a selected agent or an agent-only phase, edit a sequential inline run and reuse its confirmed prefix, or relaunch failed members of an eligible parallel group. Standalone child transcripts are saved to the workspace and can be continued. Unknown tool effects are not retried automatically.
- **Reliability:** Progress-aware model idle detection, native shell watchdogs, one automatic replacement for an eligible tool-free model stall, and explicit unknown outcomes when cleanup cannot be confirmed.
- **Bundled skills:** On-demand guides for Ask, Todo, Subagents, and Workflows, discoverable with `/skill:factorio-ask`, `/skill:factorio-todos`, `/skill:factorio-subagents`, and `/skill:factorio-workflows`.

Factorio does not bundle agent definitions or run workflows in the background. See the [workflow guide](src/features/workflow/README.md) for trust and recovery requirements.
