import { resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readPermissionsEnabled } from "../../core/settings.ts";
import { HUMAN_QUESTION_TOOL } from "../../core/tool-bridge.ts";
import type { RunSubagent } from "../subagents/runner.ts";
import { registerPermissionConfig } from "./config-panel.ts";
import registerEngine from "./upstream/index.ts";
import { AskDialogQueue } from "./upstream/authority/ask-dialog-queue.ts";
import { expandHomePath } from "./upstream/path/expand-home.ts";

// Stock Moshi does not announce a native Pi confirm while its question or
// plan card is pending. Keep the real permission gate, but use the advanced
// terminal prompt instead of offering a phone approval that cannot be answered.
const moshiQuestionTools = new Set([HUMAN_QUESTION_TOOL, "ask_user_question", "question", "plan_mode_question", "ask_user"]);

export function registerPermissions(pi: ExtensionAPI) {
  const dialogs = new AskDialogQueue();
  const agentDir = resolve(getAgentDir());
  const sessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  const forwardingRoot = sessionDir ? resolve(expandHomePath(sessionDir)) : undefined;
  let parent: ExtensionContext | undefined;
  const pendingQuestions = new Set<string>();
  let pendingPlan = false;
  function resetPrompts() { pendingQuestions.clear(); pendingPlan = false; }
  pi.on("session_start", resetPrompts);
  pi.on("before_agent_start", resetPrompts);
  pi.on("agent_start", resetPrompts);
  pi.on("tool_execution_start", ({ toolCallId, toolName }) => {
    if (moshiQuestionTools.has(toolName)) pendingQuestions.add(toolCallId);
  });
  pi.on("tool_execution_end", ({ toolCallId, toolName, isError }) => {
    pendingQuestions.delete(toolCallId);
    if (toolName === "plan_mode_complete" && !isError) pendingPlan = true;
  });
  pi.on("session_shutdown", () => { parent = undefined; resetPrompts(); });

  const engine = registerEngine(pi, {
    dialogs,
    shouldActivate: () => readPermissionsEnabled(),
    onStarted(ctx) { parent = ctx; },
    useNativeConfirm: () => pendingQuestions.size === 0 && !pendingPlan,
  });
  const policyRules = registerPermissionConfig(pi, dialogs, engine.ready, engine.catchAll);

  function protectDelegates(run: RunSubagent): RunSubagent {
    return (options) => {
      if (!engine.active()) return run(options);
      const ctx = parent;
      if (!ctx || !engine.ready() || !options.agentName) {
        return Promise.resolve({ status: "failed", text: "Factorio permissions are unavailable for this subagent. It was not launched." });
      }
      return run({ ...options, permissions: {
        parentSessionId: ctx.sessionManager.getSessionId(),
        agentName: options.agentName,
        project: { cwd: ctx.cwd, trusted: ctx.isProjectTrusted() },
        agentDir,
        sessionDir: forwardingRoot,
      } });
    };
  }

  return { dialogs, policyRules, protectDelegates };
}
