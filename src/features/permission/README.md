# Tool permissions

Factorio can **Allow**, **Ask**, or **Deny** tools that Pi and Factorio already make available. It uses the rule engine from [`@gotgenes/pi-permission-system` 46.1.1](https://github.com/gotgenes/pi-packages/tree/pi-permission-system-v46.1.1/packages/pi-permission-system). You do not need to install both extensions; disable the standalone permission extension to avoid two gates on the same call.

## Get started

1. Open `/factorio-config` → **Permissions** → **Tool permissions**. Choose **On**, then run `/reload`. The switch is off by default and saved per Pi profile as `permissionsEnabled` in `factorio-settings.json`.
2. To customize rules, open `/factorio-permissions` (or **Policy rules** in `/factorio-config`). Choose **User** for your Pi profile or **Project** for this trusted workspace.
3. Select a rule such as `write` and choose **Allow**, **Ask**, or **Deny**. **Inherit** removes that file’s catch-all without changing its named patterns. Use `/factorio-permissions user edit` or `/factorio-permissions project edit` for full JSONC rules.

While enabled, unmatched actions default to **Ask**, even without a policy file. Rules can be edited while off and are reread as policy is used while on. To suspend enforcement, choose **Off** and `/reload`; policy files stay in place and cannot switch enforcement on by themselves. Use `/factorio-permissions:advanced show` to inspect the composed rules and `/factorio-permissions:advanced` for detailed runtime settings.

## Where rules live

| Scope | Policy file | Optional override alongside it |
| --- | --- | --- |
| User | `~/.pi/agent/factorio-permissions.json` | `factorio-permissions.local.json` |
| Project | `<workspace>/.pi/extensions/pi-factorio/permissions/config.json` | `config.local.json` |

If `PI_CODING_AGENT_DIR` is set, the User files live there, beside `factorio-settings.json`. Project rules are read only when Pi trusts the workspace. A matching Project rule wins over a matching User rule in either direction. Per-agent `permission` frontmatter stays under `<Pi agent directory>/agents/` or `<workspace>/.pi/agents/`. Within each scope the order is policy file, local override, then agent rules. Pattern keys are matched in order; the last match wins. A top-level `permission["*"]` is a fallback when no explicit surface rule matches, not a replacement for existing named rules. Independent path, tool, and external-directory checks can each restrict the same action.

For example, a trusted project can allow routine reads, ask for writes, and always deny edits under `generated/`:

```jsonc
{
  "permission": {
    "*": "ask",
    "read": "allow",
    "write": "ask",
    "edit": {
      "*": "ask",
      "generated/**": "deny"
    },
    "questionnaire": "allow"
  }
}
```

The permission engine supports Bash command and path analysis, file and external-directory rules, skill and MCP policy, generic tools, authorizers, session grants, and decision logging. See the [upstream rule reference](https://github.com/gotgenes/pi-packages/blob/pi-permission-system-v46.1.1/packages/pi-permission-system/docs/configuration.md#policy-reference) for matching syntax and the [config reference](https://github.com/gotgenes/pi-packages/blob/pi-permission-system-v46.1.1/packages/pi-permission-system/docs/configuration.md#runtime-knobs) for advanced settings. Existing upstream JSONC rules can be copied to the corresponding Factorio scope; Factorio does not read or migrate the standalone extension's files automatically. The bundled engine retains its [MIT notice](upstream/LICENSE).

## Approve from Pi or Moshi

| Prompt | What approval means |
| --- | --- |
| **Native** (default) | Pi's standard Yes/No confirmation. **Allow** in [Moshi Chat View](https://getmoshi.app/docs/chat-view-pi#approvals) approves just that request. The short title is visible in Moshi; arguments and paths stay in the terminal prompt. |
| **Advanced** | Pi terminal dialog with the upstream session-grant options and an optional denial reason. Use **Approval prompt → Advanced** in the scoped panel or set `"promptStyle": "advanced"`. |

A missing or expired approval does not execute the action. A forwarded approval closes in Pi and Moshi when the subagent stops waiting or is cancelled. Its deadline starts when the subagent requests approval (`forwardingTimeoutMs`, 10 minutes by default), even while the prompt is queued. A late answer does not create a grant. The optional `promptTimeoutMs` can close a visible prompt sooner; it does not extend a forwarded request's deadline.

Use `/factorio-permissions:auto-approve` only if you deliberately want to skip Ask prompts for the current session; it does not override Deny. `--factorio-auto-approve` sets that session option at launch only if enforcement is enabled. If a question or plan card is already pending, approval falls back to the terminal dialog instead of competing for the stock Moshi card. An explicit `"questionnaire": "allow"` lets the model ask a question without first asking for tool permission; the questionnaire still requires your answer and does not approve other tools.

## What is covered

- **Main session:** model-initiated Pi tool calls and skill input covered by the upstream hooks. Tool calls reached through Pi's nested dispatcher get the same check.
- **Factorio subagents and workflow agents:** child-local tools are checked using the caller's trusted Project policy and the child's actual working directory. Ask decisions can be relayed to the caller. Tools run in the caller, including direct workflow tool activities, go through the caller's normal Pi hook. Permission approval does not add to the child's grants or the workflow's `meta.tools` list.

This is not a sandbox. It does not govern shell commands you type yourself, arbitrary code in trusted extensions or non-isolated workflow scripts, or tools executed outside Pi's covered dispatch paths. Use operating-system isolation for a stronger boundary. Rule review logs are local and can contain sensitive metadata; review them before sharing.
