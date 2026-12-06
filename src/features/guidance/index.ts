import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { factorioSettingsPath, guidanceModeLabels, guidanceModes, isGuidanceMode, readGuidanceMode, saveGuidanceMode, type GuidanceMode } from "../../core/settings.ts";

const section = "factorio_working_guidance";
const statusKey = "factorio-mode";
const usage = "/factorio-mode [default|ultracode]";
const ultraCodeBrief = [
  "Drive approved work to a verified finish. Break it into checkable steps and keep implementing, debugging, and fixing failures through every agreed phase. Don't stop at a plan or a partial result. When blocked on a routine step, inspect the evidence and try a different approach.",
  "Take initiative in the designated dev environment: run builds and tests, restart known services, exercise known endpoints, and deploy to designated dev targets when in scope. Don't ask again for routine steps in an approved plan.",
  "Favor subagents and workflows when parallel work, repeatable steps, or independent review would help. Verify and integrate their results yourself.",
  "Apply SOLID pragmatically: separate responsibilities, encapsulate changes behind small interfaces, reuse proven code, and keep coupling low. Avoid speculative abstractions. Verify behavior through its normal entry point before calling it done.",
  "Pause for unresolved decisions the user owns: consequential architecture, specifications, library or dependency choices, business processes, or scope changes. Bring evidence, options, and a recommendation. Respect plan-only requests, stop requests, and existing permission checks. If blocked, report what's verified and what remains.",
].map((rule) => `- ${rule}`).join("\n");

export function showFactorioMode(ctx: ExtensionContext, mode: GuidanceMode): void {
  if (ctx.mode !== "tui" || !ctx.hasUI) return;
  const { ui } = ctx;
  if (typeof ui.setStatus !== "function") return;
  if (mode === "default") {
    ui.setStatus(statusKey, undefined);
  } else {
    const { theme } = ui;
    const label = guidanceModeLabels.ultracode;
    ui.setStatus(statusKey, theme ? `${theme.fg("warning", "⚡")} ${theme.bold(theme.fg("accent", label))}` : `⚡ ${label}`);
  }
}

function loadMode(): Promise<GuidanceMode> {
  return readGuidanceMode().catch(() => "default" as const);
}

export function registerFactorioGuidance(pi: ExtensionAPI): void {
  pi.registerCommand("factorio-mode", {
    description: "Show or set Factorio's agent mode for this Pi profile",
    getArgumentCompletions(prefix) {
      const input = prefix.trim().toLowerCase();
      if (isGuidanceMode(input)) return null; // Enter should run a complete command, not accept its own suggestion.
      return guidanceModes.filter((mode) => mode.startsWith(input)).map((mode) => ({ value: mode, label: mode }));
    },
    async handler(args, ctx) {
      const mode = args.trim().toLowerCase();
      try {
        const path = factorioSettingsPath();
        if (!mode) {
          const current = await readGuidanceMode(path);
          showFactorioMode(ctx, current);
          return ctx.ui.notify(`Factorio mode: ${guidanceModeLabels[current]}. Usage: ${usage}`, "info");
        }
        if (!isGuidanceMode(mode)) return ctx.ui.notify(`Usage: ${usage}`, "warning");
        if (!ctx.isIdle()) return ctx.ui.notify("Wait until Pi is idle before changing mode.", "warning");
        await saveGuidanceMode(path, mode);
        showFactorioMode(ctx, mode);
        ctx.ui.notify(`Factorio mode: ${guidanceModeLabels[mode]}. Applies from the next turn.`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : "Could not read or save the agent mode.", "error");
      }
    },
  });
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode === "tui" && ctx.hasUI) showFactorioMode(ctx, await loadMode());
  });
  pi.on("before_agent_start", async ({ systemPromptOptions }, ctx) => {
    const mode = await loadMode();
    showFactorioMode(ctx, mode);
    if (mode === "ultracode" && !systemPromptOptions.customPrompt && systemPromptOptions.forceSystemPrompt === undefined) {
      systemPromptOptions.sections[section] = ultraCodeBrief;
    } else {
      delete systemPromptOptions.sections[section];
    }
  });
}
