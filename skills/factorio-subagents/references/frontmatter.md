# Factorio agent profile reference

Read this before creating or changing a profile. Use `.pi/agents/<filename>.md` for a trusted project or `$PI_CODING_AGENT_DIR/agents/<filename>.md` for a personal profile (`~/.pi/agent/agents/` by default). Only direct regular `.md` files up to 64 KiB are discovered. The frontmatter `name`, not the filename, is the call identifier. Project wins over personal, but a broken project profile with the same valid name blocks fallback to the personal one. Untrusted projects do not load project profiles. Use `list_agents({})` to confirm discovery and check `details.errors`; this does not test startup of models, tools, or extensions.

## Start here

```markdown
---
name: requirements-reviewer
description: Review supplied requirements and return a verdict.
tools: []
extensions: []
defaultContext: fresh
inheritProjectContext: false
allowOverride: false
turnBudget:
  maxTurns: 8
  graceTurns: 1
---
Review the requirements supplied in the task. Return a short verdict and cite the evidence. Do not invent missing context.
```

This example has no tools or ambient extensions. If it needs to read files, change `tools` to `[read]`. If it needs a human decision, add `ask` and ensure Ask is callable in the main Pi session. Don't set access-related fields to guess at a permission policy; tool lists and working directories are not an OS sandbox.

## Every recognized YAML property

Only `name`, `description`, and a nonblank Markdown body are required. Omit unused optional keys rather than inventing values. Unknown keys aren't interpreted as features. There is no profile `permission` setting.

| Property | Accepted value and behavior |
| --- | --- |
| `name` | Required string: 1–64 characters, first ASCII letter/digit/underscore, then those or hyphens. Use it in `agent`; don't assume an example profile exists. |
| `description` | Required nonblank string, up to 500 characters. Explain what the agent is for; `list_agents` shows it. |
| `package` | Optional nonblank label, up to 100 characters. Groups/labels the listing; doesn't install anything. |
| `tools` | Up to 32 distinct exact tool names or MCP selectors; YAML list or comma-separated string. Omitted uses child Pi defaults (normally `read`, `bash`, `edit`, `write`). `[]` or a bare `tools:` means no user tools. An explicit nonempty list replaces the defaults. No wildcard tool names. |
| `model` | Pi model ID or `provider/model-id`, optionally ending in a supported `:thinking` suffix, e.g. `provider/model-id:high`. Used when no `modelCategory` is active. With neither field, Factorio uses Pi's configured default, then the caller's model if Pi has no explicit default. The selector allows 1–200 ASCII characters: initial letter/digit, then letters/digits and `._:/-`. The model and credentials must work in the fresh child Pi environment. |
| `modelCategory` | `high`, `medium`, or `low`. Looks up the model in Factorio's user settings and wins over `model`, including its thinking suffix. An unset or unknown mapped model is a launch error, not permission to use `model` instead. |
| `fallbackModels` | Up to eight ordered model selectors, using the same syntax. Default none. Only eligible recognized model failures before any tool call can switch; configured MCP, discovered or explicitly loaded extensions, or inherited skills disable fallback. The hard child deadline covers all attempts. A per-call `model` or `modelCategory` override disables this list unless the same call also supplies `fallbackModels`. |
| `thinking` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `false`. Omit or set `false` to leave Pi's setting alone. A model selector's thinking suffix takes priority. This is reasoning effort, not a model category. |
| `allowOverride` | YAML boolean, default `true`. `false` rejects any per-call `overrides`, even `{}`; omit the argument to use the profile. |
| `systemPromptMode` | `append` (default) adds the body to Pi's prompt. `replace` substitutes the body for Pi's system prompt; Factorio's runtime instructions and any structured result contract still apply. |
| `defaultContext` | `fresh` or `fork`. Applies when the call omits `context`. Standalone and ordinary workflow agents otherwise default to `fork`. Nested children start fresh; recoverable workflow work and replay require fresh, so override a profile's `fork` explicitly. |
| `inheritProjectContext` | Boolean, default `false` except for an agent named `delegate`. `true` requires a trusted caller project and enables Pi context files; this is separate from sharing a conversation summary. |
| `inheritSkills` | Boolean, default `false`. `true` enables Pi native skill discovery in that child; it is not a per-skill allowlist. |
| `skills` | List or comma-separated skill names. A nonempty list with explicit `tools` requires native `read`. Does not load those files by itself. |
| `skill` | Alias for `skills`; prefer `skills` and use only one. |
| `skillPath` | List or comma-separated values, parsed for compatibility only. Does not read or load files. |
| `defaultReads` | List or comma-separated values, parsed for compatibility only. Does not preload files. |
| `memory` | `{ scope: project\|user, path: "…" }`. Optional UTF-8 file of at most 32 KiB. `project` resolves paths within the child's cwd inside a trusted caller project; `user` resolves within the home directory. Missing or empty content is ignored. Text goes into the child prompt, not a private storage channel; don't add secrets. |
| `extensions` | List or comma-separated local file paths. Omit for Pi personal extension discovery where the mode allows it; `[]` disables that discovery; a nonempty list supplies explicit files instead. |
| `subagentOnlyExtensions` | Additional explicit child extension paths regardless of `extensions`. Code can run at startup even with `tools: []`. |
| `maxSubagentDepth` | Nonnegative safe integer. Inherited depth ceiling defaults to 2 (main → child → grandchild); a child setting can lower but not raise it. `0` or `1` prevents delegation by the first child. `tools: [subagent]` or an explicit list including it is still required. |
| `timeoutMs` | Optional hard child deadline, integer `1`–`2147483647` ms. With no value, there's no profile-wide limit, but startup, model and shell watchdogs still apply. This is not the tool argument `timeoutMs`, which only limits waiting. |
| `turnBudget` | `{ maxTurns: positive integer, graceTurns?: nonnegative integer }`. Default `{ maxTurns: 50, graceTurns: 2 }`; when specifying `maxTurns`, omitted grace is 1. New tool calls are blocked once `maxTurns` have completed, and the child must finalize within its grace allowance. |
| `toolBudget` | `{ hard: positive integer, soft?: positive integer, block?: "*" or nonempty list of exact tool names }`. `soft` must be at most `hard` and sends a wrap-up reminder once. After `hard` calls only matching tools are blocked. Omitted `block` is `[read, grep, find, ls]`; quote `"*"` to block all. No separate tool budget if omitted. |
| `completionGuard` | Boolean, default `false`. `true` appends a completion reminder; it does not validate the quality of the result. |

Ordinary list fields in this table accept at most 16 items unless a narrower or wider limit is stated. Use YAML booleans and numbers, not quoted substitutes, and YAML arrays for readability.

## Select capabilities deliberately

- **Native Pi tools:** `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, `ls` are child-local when granted. Caller hooks do not govern these calls. `cwd` sets the starting directory rather than limiting what can be accessed.
- **Caller communication:** `ask` goes to the human's main UI and needs a callable caller tool. `ask_supervisor` goes to the immediate calling agent, never to the human. `subagent` enables bounded nesting with child-local `subagent_reply` and `subagent_wait`; don't list those controls as arbitrary forwarded tools.
- **Custom extensions:** Explicit paths identify existing local `.js` or `.ts` files up to 1 MiB. Relative paths are anchored in the profile's `.pi/` or personal config root and cannot escape it; avoid untrusted extension code. List the exact granted custom tool name in `tools`. The child checks it before the task starts. Explicitly loading an extension prevents classifying the child as tool-free for recovery.
- **MCP:** Use `mcp:server/tool` for one tool or `mcp:server` for the selected server's tools. The server must be enabled in personal `mcp.json` or, for a trusted caller project, `.pi/mcp.json`. The child connects only to selected servers. A missing selection fails closed. MCP tools are child-local; no caller proxy or resource tools are provided.
- **Tool-free workflows:** Use `tools: []`, `extensions: []`, and no `subagentOnlyExtensions`, inherited skills or project context. Use `fresh`. Leaving `tools` out is not tool-free. See the [workflow recovery rules](../../factorio-workflows/references/recovery.md) before relying on checkpoint reuse or retry.

## Configure model categories

Run `/factorio-config` in Pi's terminal UI. Pick `high`, `medium`, or `low`, then choose an available Pi model or clear the mapping. This edits `$PI_CODING_AGENT_DIR/factorio-settings.json` (`~/.pi/agent/factorio-settings.json` by default), not Pi's `settings.json`. Use an exact `provider/model-id` for each category. For example:

```json
{
  "modelCategories": {
    "high": "provider/strong-model",
    "medium": "provider/general-model",
    "low": "provider/fast-model"
  }
}
```

The names are labels, not thinking levels. Set `modelCategory: medium` in any number of profiles, then edit the one mapping to change future launches. This applies to standalone, nested and workflow-owned agents. A change in the resolved model also changes the identity used for recorded continuation and workflow recovery.

## Per-call overrides, not YAML properties

Pass `overrides` on one task or on an individual entry of a batch/group. The exact allowed keys are `description`, `package`, `tools`, `model`, `modelCategory`, `fallbackModels`, `thinking`, `systemPromptMode`, `timeoutMs`, `maxSubagentDepth`, `defaultContext`, `inheritProjectContext`, `inheritSkills`, `skill` or `skills`, `skillPath`, `defaultReads`, `memory`, `extensions`, `subagentOnlyExtensions`, `turnBudget`, `toolBudget`, `completionGuard`, and `instructions`. `name` and `allowOverride` cannot be overridden. `description` and `package` remain listing metadata; `skillPath` and `defaultReads` still have no launch effect.

Use the types and limits above, but pass JSON values: real booleans and numbers, `[]` to clear lists, `memory: null` to clear configured memory, and `modelCategory: null` to clear the category for one call. A remaining category wins over `overrides.model`; to select an exact model instead, pass `overrides: { modelCategory: null, model: "provider/model-id" }`. Lists and budget objects replace whole fields; omitted keys keep the profile values. `instructions` must be nonblank, up to 32 KiB UTF-8 with no NUL. It replaces the Markdown body, not the task or runtime instructions. `context` still takes precedence over `defaultContext`. An override model's thinking suffix wins over a separate `thinking` override. If no override suffix is set, `overrides.thinking` takes precedence over the profile. An override of the model or category uses no inherited fallback list; pass `fallbackModels` explicitly on the same call if needed.

```js
subagent({
  agent: "reviewer",
  task: "Review the patch.",
  overrides: { tools: ["read", "grep"], turnBudget: { maxTurns: 8 }, completionGuard: false },
});
```

Overrides do not edit files. Standalone, nested, and trusted host workflow launches still check all resulting grants, paths, and depth. Isolated workflows can remove configured tools and extension entries, but cannot add any, enable new inherited project context or skills, or point memory at a new file. Recovery checks the effective settings. When writing a workflow, run `workflow_validate` and read its diagnostics: literal overrides can produce warnings even on a valid script, forbidden overrides can fail validation, and computed inputs are checked before child launch. Do not silently drop a requested override after a refusal.
