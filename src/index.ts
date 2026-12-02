import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerFactorioConfig } from "./core/settings.ts";
import { registerStatusCommand } from "./core/status.ts";
import { registerUserMessageStyle } from "./features/appearance/user-message.ts";
import { registerAsk } from "./features/ask/index.ts";
import { registerAskIntegration } from "./features/ask/integration.ts";
import { registerSubagents } from "./features/subagents/index.ts";
import { registerWorkflows } from "./features/workflow/index.ts";

export default function piFactorio(pi: ExtensionAPI): void {
  if (process.env.FACTORIO_CHILD_SESSION === "1") return;
  registerStatusCommand(pi);
  registerUserMessageStyle(pi);
  const askIntegration = registerAskIntegration(pi);
  registerFactorioConfig(pi, askIntegration.settingsSection);
  registerAsk(pi, askIntegration);
  registerSubagents(pi);
  registerWorkflows(pi);
}
