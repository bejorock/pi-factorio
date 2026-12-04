import { lstatSync } from "node:fs";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { showSettingsPanel, type SettingsRow } from "../../core/settings-panel.ts";
import type { AskDialogAdmission } from "./upstream/authority/ask-dialog-queue.ts";
import { readForScopedEdit, writeConfigDocument, writeConfigValues, writePermissionCatchAll, type ConfigWriteResult } from "./upstream/config/config-file-writer.ts";
import { loadUnifiedConfig, type ReadonlyUnifiedConfig } from "./upstream/config/config-loader.ts";
import { getGlobalConfigPath, getProjectConfigPath } from "./upstream/config/config-paths.ts";
import type { PermissionState } from "./upstream/config/config-schema.ts";

const starter = '{\n  // Fall back to asking when no more specific rule matches.\n  "permission": {\n    "*": "ask"\n  }\n}\n';
const commonSurfaces = ["*", "read", "write", "edit", "bash", "path", "external_directory", "mcp", "skill", "questionnaire"] as const;
const actions = ["allow", "ask", "deny"] as const;
const labels = { allow: "Allow", ask: "Ask", deny: "Deny" };
const inherit = { label: "Inherit", value: "inherit" };
const enableHint = "Turn on Tool permissions in /factorio-config, then run /reload to enforce these rules.";

type Scope = "user" | "project";

function hasPermissionConfig(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    // Do not offer to create a policy where an existing file may be unreadable.
    return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

function permissionCatchAll(config: ReadonlyUnifiedConfig, surface: string) {
  const rule = config.permission?.[surface];
  return typeof rule === "object" ? rule["*"] : rule;
}

function permissionLabel(value: ReturnType<typeof permissionCatchAll>) {
  return value === undefined ? "Inherit" : typeof value === "object" ? "Deny (with reason)" : labels[value];
}

function requireWritten(result: ConfigWriteResult, path: string): void {
  if (result.kind === "refused") throw new Error(`${path}: ${result.issues.join(" ")}`);
  if (result.kind === "failed") throw new Error(`${path}: ${result.message}`);
}

export function registerPermissionConfig(pi: ExtensionAPI, dialogs: AskDialogAdmission, active: () => boolean,
  effective: (surface: string) => { action: PermissionState; origin?: string } | undefined): (ctx: ExtensionContext) => SettingsRow {
  let lifecycle = new AbortController();
  let opening = false;
  let close: (() => void) | undefined;
  pi.on("session_start", () => { lifecycle = new AbortController(); });
  pi.on("session_shutdown", () => { lifecycle.abort(); close?.(); });
  pi.registerCommand("factorio-permissions", {
    description: "Configure Factorio permissions in User or trusted Project scope",
    handler: open,
  });
  return (ctx) => ({
    label: "Policy rules", value: () => "Edit",
    help: "Edit User or trusted Project rules without changing whether enforcement is on.",
    open: () => open("", ctx),
  });

  async function open(args: string, ctx: ExtensionContext) {
      const words = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length > 2 || (words[0] && words[0] !== "user" && words[0] !== "project") || (words[1] && words[1] !== "edit")) {
        return ctx.ui.notify("Usage: /factorio-permissions [user|project] [edit]", "warning");
      }
      if (!ctx.hasUI || ctx.mode !== "tui") return ctx.ui.notify("Open /factorio-permissions in Pi's terminal UI.", "info");
      const signal = lifecycle.signal;
      if (signal.aborted || opening || !ctx.isIdle()) return ctx.ui.notify("Wait until Pi is idle before opening permission settings.", "warning");
      opening = true;
      try {
        await dialogs.run(async () => {
          if (signal.aborted || !ctx.isIdle()) return;
          const selected = words[0] ?? await ctx.ui.select("Save permissions in…", ctx.isProjectTrusted() ? ["User", "Project"] : ["User"], { signal });
          const scope = selected?.toLowerCase();
          if (scope !== "user" && scope !== "project") return;
          await openScope(scope, ctx, words[1] === "edit", signal);
        }, () => undefined, { signal });
      } catch (error) {
        if (!signal.aborted) ctx.ui.notify(error instanceof Error ? error.message : "Could not open permission settings.", "error");
      } finally { opening = false; close = undefined; }
  }

  async function openScope(scope: Scope, ctx: ExtensionContext, editFull: boolean, signal: AbortSignal) {
    function checkSave() {
      if (signal.aborted || !ctx.isIdle()) throw new Error("Pi is busy or closing; no permission settings were changed.");
      if (scope === "project" && !ctx.isProjectTrusted()) throw new Error("Project permissions require a trusted project.");
    }
    checkSave();
    const path = scope === "user" ? getGlobalConfigPath(getAgentDir()) : getProjectConfigPath(ctx.cwd);
    const name = scope === "user" ? "User" : "Project";
    if (editFull) {
      const snapshot = readForScopedEdit(path);
      if (snapshot.issue) requireWritten(snapshot.issue, path);
      const result = await ctx.ui.editor(`${name} permission rules`, snapshot.text ?? starter);
      if (result === undefined || result === snapshot.text) return;
      checkSave();
      requireWritten(writeConfigDocument(path, result, snapshot.text), path);
      ctx.ui.notify(active() ? "Permission configuration saved." : `Permission configuration saved. ${enableHint}`, "info");
      return;
    }
    let { config, issues } = loadUnifiedConfig(path);
    if (issues.length) ctx.ui.notify(`${path}: ${issues.join(" ")} Use /factorio-permissions ${scope} edit to repair it.`, "warning");
    const save = (write: () => ConfigWriteResult) => {
      checkSave();
      requireWritten(write(), path);
      ({ config, issues } = loadUnifiedConfig(path));
    };
    const quick: SettingsRow[] = commonSurfaces.map((surface) => ({
      label: surface === "*" ? "Default action" : surface,
      value: () => permissionLabel(permissionCatchAll(config, surface)),
      help: () => {
        const rule = effective(surface);
        const hint = "Named patterns can override this base action; Inherit removes only this file's catch-all.";
        return rule ? `Effective base: ${labels[rule.action]} (${rule.origin ?? "default"}). ${hint}` : hint;
      },
      choices: () => [inherit, ...actions.map((action) => ({ label: labels[action], value: action }))],
      async save(value) { save(() => writePermissionCatchAll(path, surface, value === "inherit" ? undefined : value as PermissionState)); },
    }));
    await showSettingsPanel(ctx, path, [{ title: `${name} approval settings`, rows: [{
      label: "Policy file",
      value: () => issues.length ? "Invalid" : hasPermissionConfig(path) ? "Configured" : "Not configured",
      help: `Create a file to save rules. Use /factorio-permissions ${scope} edit for matching rules and advanced settings.`,
      choices: () => hasPermissionConfig(path) ? [] : [{ value: "create", label: "Create policy (default Ask)" }],
      async save() { save(() => writeConfigDocument(path, starter, undefined)); },
    }, {
      label: "Approval prompt",
      value: () => config.promptStyle === "native" ? "Native" : config.promptStyle === "advanced" ? "Advanced" : "Inherit",
      help: "Native: Allow/Deny in Moshi. Advanced: terminal session approvals and denial reasons. Default is Native.",
      choices: () => [inherit, { value: "native", label: "Native" }, { value: "advanced", label: "Advanced" }],
      async save(value) { save(() => value === "inherit" && config.promptStyle === undefined
        ? { kind: "written" } : writeConfigValues(path, { promptStyle: value === "inherit" ? undefined : value })); },
    }] }, { title: "Catch-all rules in this file", rows: quick }], (dismiss) => { close = dismiss; }, {
      title: "Factorio permissions", scope: `${name} policy`,
      notice: active() ? "Changes are saved immediately." : enableHint,
    });
  }
}
