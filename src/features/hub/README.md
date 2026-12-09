# Connect Pi to a Hub

Pi works without a Hub. Pairing lets people follow your checklist and lets the main agent use the [Hub Wiki](../notes/README.md). It never uploads the conversation or reports presence.

1. In the Hub, have an Owner or Editor create a dedicated registration in **Members → Agents**. No workspace or session ID is needed.
2. Run `/factorio-hub connect` in Pi's terminal. Enter the **Hub address only** (for example `https://hub.example:3000`), confirm what will be shared, and paste the token into the masked prompt. Don't put it in chat, a command, or a settings file.
3. Run `/factorio-hub status` to see the agent's name, stable ID, grants, available destinations and signed-in browser links. The board link appears when the Hub supplies it. These links do not contain the agent token.

Pairing reads `/api/agent/v1/context` and, if permitted, the Todo list. With an empty checklist it creates nothing. The first successful Todo or session Wiki write creates the Hub work session. The server must support the v1 work context and the 1115 Pi integration; Factorio does not enable them or fall back to an older API. Use HTTPS except for an explicitly ported `http://127.0.0.1` development server.

## What happens to Todos?

| Pi action | Hub result |
| --- | --- |
| Connect | Backfill work owned by the current branch. |
| Create or edit | Mirror title, description, status and every prerequisite. Owner, active-form label and metadata stay local. Titles and descriptions are shortened to the Hub's byte limits (160 and 1,000). More than 16 prerequisites pauses that task rather than dropping edges. |
| Complete | Keep the row as **Done**. |
| Delete or Clear | Remove only the explicitly removed, owned rows, conditional on their known versions. Clearing is not a board reset. |
| Switch or fork a branch | Switching views sends no writes. Editing an inherited task makes a separate row. Clearing an inherited reference leaves its parent row alone. |

Pi saves the local change first. An unreachable Hub, a conflict, or a missing grant does not roll it back. If another task still references a prerequisite, remove that edge explicitly or clear the owned dependent too. Factorio never silently completes a dependent.

**Recovery.** The footer shows connection and pending-sync state. Use `/factorio-hub status` for details and `/factorio-hub retry` to retry. For saved Pi sessions, a private journal in the Pi agent directory (`factorio-hub/`) records intended mirror changes before sending them. It contains mirrored task data, not credentials. A retry keeps the original task ID and version; reconnecting does not force a conflicting write. A Clear interrupted halfway resumes the remaining selected deletions. A missing row alone is not a delete confirmation.

**Rotation and isolation.** Rotate the token in the Hub, then disconnect and reconnect with the replacement. The same origin, registration and saved Pi session reuse their existing mapping. Different registrations get separate mappings; use a dedicated registration for each independent work context. Older preview rows can be recognized with their original credential; pair once before rotating it. Historical deletions that the preview represented as Done are not converted into deletes. Factorio never guesses ownership by title.

`/factorio-hub disconnect`, `/reload`, `/new`, resume, fork and quit drop the credential, cancel outstanding requests and remove the Wiki tool. Disconnecting does not revoke the token at the Hub or undo a write already received. Local Todos continue to work. Tokens are kept in memory, never sent to a model or delegated agent.
