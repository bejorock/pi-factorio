# Todo events (v1)

This is a same-process Pi extension API, not a network service or an RPC notification. Use `pi.events.on` in the consuming extension. All Todo notices and replies have `version: 1`, `sessionId`, `revision` (an opaque string, or `null` for a branch with no Todo snapshot), and `counts: { pending, in_progress, completed, deleted }`.

| Channel | Additional fields |
| --- | --- |
| `factorio:todo:changed` | `action` (`create`, `update`, `delete`, or `clear`), `previousRevision`, and `taskIds`. Emitted after one successful session append. Reads, no-ops, and errors produce no change notice. |
| `factorio:todo:reset` | `reason` (`session_start`, `session_tree`, or `session_compact`). Emitted on startup/reload and when a tree change or compaction loads a different valid revision. Not a mutation. |
| `factorio:todo:snapshot` | `requestId` and `tasks: [{id, subject, status, activeForm?, blockedBy?}, …]`, including tombstones. Sent in reply to the request below. |

To get current state, subscribe to `factorio:todo:snapshot` first, then emit `factorio:todo:snapshot:request` with `{ version: 1, requestId, sessionId? }`. Use a unique request ID of 1–96 characters (`A–Z`, `a–z`, `0–9`, `_`, `.`, `:`, `-`) and match it on the reply. The optional session ID restricts the read to a known session. No reply means the session is not loaded, not matching, or the latest snapshot could not be read. Subscribe to changes and resets, and fetch a fresh snapshot on either or when reconnecting; events are not queued or replayed. Treat task IDs as local to the snapshot: `clear` and branch changes can reuse them.

Notices do not include subjects or other task content. An explicit snapshot includes subjects and activity labels, which may contain sensitive information. Descriptions, owners, arbitrary metadata, and session file paths are not included in these events. External apps require a separate transport adapter; this API does not accept mutations or grant access outside the loaded Pi process.
