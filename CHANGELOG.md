# Changelog

## [0.6.0]

- **Agent task and Notes reads:** Todo list groups ready and blocked work and names unfinished prerequisites. Use `view: "compact"` for a bounded summary without changing full list results. Notes search returns references for stable-ID reads and revision-checked draft edits. On an updated Hub, page through a note by that reference without mixing revisions. Notes results also supply Markdown handoff links that can be copied into Todo descriptions.
- **Hub pairing:** Use `/factorio-hub connect` with a Hub v1 address and a dedicated agent token. Pair by stable registration ID and inspect grants and browser links. Todos mirror descriptions, status and prerequisites; complete keeps a Done row, while delete and clear remove only owned tasks. Interrupted sync retains the original ID and version across reconnection or token rotation. While paired, `notes` supports scoped search, stable page reads, explicit publication, saved revisions and archive. Disconnected Todos work as before.

## [0.5.0]

- **Breaking — Workflow launch:** Use `workflow_run` for new runs. Pass `name` for a saved script or `source` for an isolated inline script. `workflow_run_inline` was removed; update callers and name-based tool settings or permission rules. Recovery tools are unchanged.
- **Agent mode:** Use `/factorio-mode default|ultracode` or the settings panel. Default keeps Pi's normal prompt with Factorio's usual tool tips and skills, and shows no badge. Opt-in UltraCode guides Pi to carry approved implementation through to verification, delegate when helpful, apply SOLID, and pause for consequential decisions. It shows a colored terminal badge without changing permissions or thinking effort.

## [0.4.0]

- **Tool permissions:** Off by default. Turn them on in `/factorio-config` → **Permissions** → **Tool permissions**, then run `/reload`. Use `/factorio-permissions` to set Allow, Ask, or Deny rules. Matching trusted Project rules take precedence over User rules. The engine is based on `@gotgenes/pi-permission-system` 46.1.1.
- **Approvals in Pi and Moshi:** Approve individual requests in Pi or Moshi, or use the Advanced terminal prompt for session grants. Subagents and workflows follow the caller’s policy without gaining tools. Expired or cancelled forwarded requests clear their approval prompts and cannot be approved late.
- **User-message card:** Restore the right-aligned card on Pi 1.8.0 without changing the selected color palette.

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
