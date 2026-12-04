---
name: factorio-permissions
description: Explain Factorio tool approvals, User and trusted Project rules, and why an approval or denial occurred. Use when a user wants to configure or inspect the permission policy or approve a tool from Moshi.
---

- Factorio tool permissions are off by default. Use `/factorio-config` → **Permissions** → **Tool permissions** to turn enforcement on or off, then `/reload`. Policy files remain in place and don't enable enforcement by themselves. Unmatched actions default to **Ask** when enabled.
- `/factorio-permissions` lets the user choose **User** or **Project** and set catch-all rules. To edit the full JSONC, use `/factorio-permissions user edit` or `/factorio-permissions project edit`.
- User policy: `<Pi agent directory>/factorio-permissions.json` (beside `factorio-settings.json`). Trusted Project policy: `<workspace>/.pi/extensions/pi-factorio/permissions/config.json`. A matching Project rule takes precedence over a matching User rule; the global `"*"` fallback only applies when no explicit rule matches.
- Native approval uses Pi's Allow/Deny dialog and covers only the request shown. The stock Moshi Pi hook supports this in Chat View. Advanced approval is for the Pi terminal and adds session grants and denial reasons. A questionnaire is not a permission approval.
- `/factorio-permissions:advanced` opens runtime controls; `/factorio-permissions:advanced show` inspects rules. `/factorio-permissions:auto-approve` controls session-only auto-approval of Ask decisions, not Deny rules.
- Do not weaken policy, switch prompt style, grant tools, or turn on auto-approval to get around a refusal. Permission rules do not grant tools that an agent or workflow was not already allowed to call, and do not sandbox shell commands or arbitrary code.
