# Notes (`notes`)

[Pair the current Pi session](../hub/README.md) to give the main agent `notes`. There is no local Wiki database, background indexing, or Wiki access when disconnected. Requested page contents and search snippets can appear in Pi's transcript.

| Action | Use |
| --- | --- |
| `context` | Show the paired agent, current grants, named workspace destinations and human links. |
| `search` | Find accessible, unarchived pages by `query`. Each hit has a title, snippet, human link, and ready-to-use `ref` with the scope. Continue with the same query and `nextCursor` as `cursor` until it is null. Scope-specific searches take no cursor or limit. |
| `list` | Browse one folder level by scope; omit `prefix` for root. |
| `read`, `read_whole` | `read` with a search `ref` opens by stable ID. Add `limit` or `offset` to read a range of lines. By-key reading and whole-file reads are still available. |
| `read_page` | Read by stable `entryId`, optionally at a saved `versionId`. Use this for a renamed page or a named workspace copy. |
| `history` | List up to 50 real revisions with saver, time and link. Pass `nextBefore` as `before` for the next page. A baseline may have no known saver. |
| `create`, `edit` | Create a session Markdown draft or edit exact text in it. For `edit`, supply `edits: [{oldText, newText}]` and either the `ref` from a read or the same `key`, `entryId` and `etag` directly. |
| `mkdir` | Create one folder marker. Use a key ending in `/`; create missing parents in order. |
| `publish` | Copy one reviewed revision to an explicit `project` or `workspace` destination. For a named workspace pass its `workspaceRef` from `context`. |
| `archive` | Set `archived: true` or `false` with the page ID and current ETag. This changes search visibility, not access, contents or history. |
| `retry` | Replay an uncertain object write on the same connection using its returned `requestId`, not a new write. If disconnected, inspect the destination before deciding what to do. |

**Search → read → edit:** Call `notes` with `{"action":"search","query":"deploy"}`, then pass a result's `ref` unchanged to `{"action":"read","ref": …}`. For a long note, add `"limit":20`. For the next page use the returned `ref` and `nextOffset` as `offset`; the read stays on the same revision. Start again at line 1 if the note changed. This also works after a rename: the line response returns the current key and scope. Use the **read** result’s `ref` for `edit`. Don't combine `ref` with a separate key, scope, ID, or ETag. By-key paging still accepts the returned `entryId` and `etag` to keep the read on the same revision.

**Link a Todo to a note:** Copy `handoffLink` from a search result, a create or publish receipt, or a saved history entry. Put it on its own line near the start of the Todo’s `description` and keep the existing details underneath. The Hub opens the current note or the linked saved version using the reader’s own access. To reopen a Todo’s note in Pi, use `read_page` with the Wiki permalink’s `entryId` and, for a version link, its `versionId`.

Publishing copies exact bytes, not a folder, linked pages or a whole session. First read the whole source (or its saved version) and pass its `entryId` and `etag`. A new destination is create-only. To replace a copy, also read that destination and supply its own `destEntryId` and `destEtag`. On a conflict reread the changed page. Published copies do not track future draft edits. The returned human link uses normal Hub sign-in.
