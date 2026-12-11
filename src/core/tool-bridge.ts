import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Duplex } from "node:stream";
import { asRecord, readJsonl, sendJsonl, type RecordObject } from "./jsonl.ts";
import type { TSchema } from "typebox";
import type { ChildMcp } from "./child-mcp.ts";
import type { ToolBudget, TurnBudget } from "./child-budgets.ts";
import type { ChildPermissionScope } from "../features/permission/child-policy.ts";

export const BRIDGE_VERSION = 1;
export const BRIDGE_FD = 3;
export const BRIDGE_FRAME_BYTES = 512 * 1024;
export const TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
export const BRIDGE_MAX_CALLS = 64;

export class MissingChildToolError extends Error {
  constructor(name: string) { super(`The child did not activate the configured tool ${name}.`); }
}

export const HUMAN_QUESTION_TOOL = "questionnaire";
export const reservedChildTools = ["subagent", "subagent_wait", "subagent_reply", "list_agents", "structured_output", "workflow_run", "workflow_resume", "workflow_edit_rerun", "workflow_relaunch", "workflow_save", "factorio_workflow_status", "list_factorio_workflows", "list_factorio_workflow_runs", "workflow_validate", "workflow_replay", "workflow_state"];

export type ToolSpec = { name: string; description: string; parameters: TSchema };
export type ParentTool = ToolSpec & {
  invoke: (args: unknown, signal: AbortSignal) => Promise<Pick<Awaited<ReturnType<ExtensionToolContext["executeTool"]>>, "result" | "isError">>;
};

export function toolError(text: string) {
  return { content: [{ type: "text" as const, text }], details: {}, isError: true };
}

export function serveParentTools(
  pipe: Duplex,
  config: { instructions: string; turnBudget?: TurnBudget; toolBudget?: ToolBudget; mcp?: ChildMcp[]; systemPromptMode?: "replace"; requiredExtensionTools?: readonly string[]; parentTools: ParentTool[]; outputSchema?: Record<string, unknown>; permissions?: ChildPermissionScope },
  signal: AbortSignal,
  onLoaded: () => void,
  onReady: () => void,
  fail: (error: Error) => void,
) {
  const tools = new Map(config.parentTools.map((tool) => [tool.name, tool]));
  const send = (value: RecordObject) => sendJsonl(pipe, value, BRIDGE_FRAME_BYTES);
  let current: { id: number; controller: AbortController } | undefined;
  const pending = new Set<Promise<void>>();
  let lastId = 0;
  let loaded = false;
  let checking = false;
  let started = false;
  pipe.on("close", () => {
    current?.controller.abort();
    if (!signal.aborted) fail(new Error("Child tool channel closed"));
  });
  readJsonl(pipe, BRIDGE_FRAME_BYTES, (record) => {
    if (signal.aborted) return;
    if (record.version !== BRIDGE_VERSION) throw new Error("Unsupported child tool protocol");
    if (record.type === "loaded" && !loaded) {
      loaded = true;
      onLoaded();
      return;
    }
    if (record.type === "ready" && checking && !started) {
      if (config.permissions && record.permissionsReady !== true) { fail(new MissingChildToolError("Factorio permissions")); return; }
      started = true;
      onReady();
      return;
    }
    if (record.type === "permissions_unavailable" && !started && config.permissions) {
      fail(new MissingChildToolError("Factorio permissions")); return;
    }
    if (record.type === "missing_mcp_tool" && !started && config.mcp?.some(({ entry, tools }) => (
      tools === null ? record.name === entry.name : tools.some((name) => record.name === `${entry.name}/${name}`)
    ))) {
      fail(new MissingChildToolError(`mcp:${record.name}`));
      return;
    }
    if (record.type === "missing_extension_tool" && !started && typeof record.name === "string" && config.requiredExtensionTools?.includes(record.name)) {
      fail(new MissingChildToolError(record.name));
      return;
    }
    if (record.type === "cancel" && started && record.id === lastId && lastId > 0) {
      current?.controller.abort(); // The result may already be on its way.
      return;
    }
    if (!started || record.type !== "call" || typeof record.id !== "number"
      || !Number.isSafeInteger(record.id) || record.id <= lastId || record.id > BRIDGE_MAX_CALLS
      || typeof record.name !== "string" || !asRecord(record.args) || current) {
      throw new Error("Invalid child tool request");
    }
    const id = lastId = record.id;
    const tool = tools.get(record.name);
    const controller = new AbortController();
    current = { id, controller };
    const combined = AbortSignal.any([signal, controller.signal]);
    const call = (async () => {
      let result;
      try {
        if (!tool) result = toolError("This tool is not permitted for the subagent.");
        else {
          const outcome = await tool.invoke(record.args, combined);
          const { content, details, structuredContent } = outcome.result;
          result = { content, details, structuredContent, isError: outcome.isError };
        }
      } catch {
        result = toolError("Parent tool dispatch failed.");
      }
      if (signal.aborted) return;
      if (combined.aborted) result = toolError("Parent tool was cancelled.");
      current = undefined;
      const response = { version: BRIDGE_VERSION, type: "result", id, result };
      try { await send(response); }
      catch {
        if (!signal.aborted) await send({ ...response, result: toolError("Parent tool result could not be sent.") });
      }
    })().catch((error: Error) => { if (!signal.aborted) fail(error); });
    pending.add(call);
    void call.finally(() => pending.delete(call)).catch(() => {});
  }, fail);
  void send({
    version: BRIDGE_VERSION, type: "init", instructions: config.instructions, systemPromptMode: config.systemPromptMode, outputSchema: config.outputSchema,
    requiredExtensionTools: config.requiredExtensionTools, mcp: config.mcp, turnBudget: config.turnBudget, toolBudget: config.toolBudget,
    permissions: config.permissions,
    tools: config.parentTools.map(({ name, description, parameters }) => ({ name, description, parameters })),
  }).catch(fail);
  return {
    checkStartup() {
      if (signal.aborted || !loaded || checking) return;
      checking = true;
      void send({ version: BRIDGE_VERSION, type: "check_startup" }).catch(fail);
    },
    async drain() { await Promise.allSettled(pending); },
  };
}
