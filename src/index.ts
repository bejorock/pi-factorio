import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultTodoDisplay, readMoshiTodoCompatibility, readTodoDisplay, readTodoGuidance, registerFactorioConfig } from "./core/settings.ts";
import { registerStatusCommand } from "./core/status.ts";
import { registerUserMessageStyle } from "./features/appearance/user-message.ts";
import { registerAsk } from "./features/ask/index.ts";
import { registerAskIntegration } from "./features/ask/integration.ts";
import { registerHerdr } from "./features/herdr/index.ts";
import { registerSubagents } from "./features/subagents/index.ts";
import { countTodos } from "./features/todos/events.ts";
import { registerTodos } from "./features/todos/index.ts";
import { registerTodoView } from "./features/todos/view.ts";
import { registerWorkflows } from "./features/workflow/index.ts";

export default async function piFactorio(pi: ExtensionAPI): Promise<void> {
  if (process.env.FACTORIO_CHILD_SESSION === "1") return;
  registerStatusCommand(pi);
  registerUserMessageStyle(pi);
  const askIntegration = registerAskIntegration(pi);
  registerFactorioConfig(pi, askIntegration.settingsSection);
  registerAsk(pi, askIntegration);
  const herdr = registerHerdr(pi);
  registerSubagents(pi, undefined, herdr?.directSubagent);
  registerWorkflows(pi);
  const [display, moshiTodo, todoGuidance] = await Promise.all([
    readTodoDisplay().catch(() => defaultTodoDisplay), readMoshiTodoCompatibility().catch(() => false), readTodoGuidance().catch(() => ({})),
  ]);
  const observeTodos = registerTodoView(pi, display);
  registerTodos(pi, herdr ? (view, reason, ctx) => {
    if (ctx.mode === "tui" && reason !== "agent_start") herdr.todos(view && !view.error ? countTodos(view.state.tasks) : undefined);
    observeTodos(view, reason, ctx);
  } : observeTodos, moshiTodo, todoGuidance);
}
