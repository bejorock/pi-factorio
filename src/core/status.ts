import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function registerStatusCommand(pi: ExtensionAPI): void {
  pi.registerCommand("factorio-status", {
    description: "Check that Pi Factorio is loaded",
    handler: async (_args, ctx) => {
      ctx.ui.notify("Pi Factorio is loaded.", "info");
    },
  });
}
