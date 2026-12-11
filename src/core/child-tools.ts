import { Socket } from "node:net";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DEFAULT_TURN_BUDGET, parseToolBudget, parseTurnBudget, registerChildBudgets, type ToolBudget, type TurnBudget } from "./child-budgets.ts";
import { registerChildMcp, type ChildMcp } from "./child-mcp.ts";
import { registerChildShellWatchdog } from "./child-watchdogs.ts";
import { validateRawChildOverrides } from "./child-overrides.ts";
import { parseChildPermissionScope, type ChildPermissionScope } from "../features/permission/child-policy.ts";
import { asRecord, readJsonl, sendJsonl } from "./jsonl.ts";
import { compileStructuredOutput, STRUCTURED_OUTPUT_TOOL, STRUCTURED_VALUE_BYTES } from "./structured-output.ts";
import { BRIDGE_FD, BRIDGE_FRAME_BYTES, BRIDGE_MAX_CALLS, BRIDGE_VERSION, TOOL_NAME, toolError, type ToolSpec } from "./tool-bridge.ts";

type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;

// Loaded only by the child CLI. No Ask, workflow, or subagent registration here.
export default async function childTools(pi: ExtensionAPI): Promise<void> {
  const pipe = new Socket({ fd: BRIDGE_FD, readable: true, writable: true });
  const parentConnection = new AbortController();
  // Keep the pipe referenced during startup; the parent closes it when the run ends.
  const init = Promise.withResolvers<{ instructions: string; turnBudget: TurnBudget; toolBudget?: ToolBudget; mcp?: ChildMcp[]; replacePrompt: boolean; requiredExtensionTools: string[]; tools: ToolSpec[]; outputSchema?: Record<string, unknown>; permissions?: ChildPermissionScope }>();
  let initialized = false;
  let checkStartup: (() => Promise<void>) | undefined;
  let closed = false;
  let abortRun: (() => void) | undefined;
  let nextId = 0;
  let current: { id: number; complete: (result: ToolResult) => void } | undefined;
  const send = (record: Record<string, unknown>) => sendJsonl(pipe, { version: BRIDGE_VERSION, ...record }, BRIDGE_FRAME_BYTES);
  const fail = (error: Error) => {
    if (closed) return;
    closed = true;
    // Stop the model before withdrawing approvals or waking a tool parked on
    // this pipe, so the tool's failure cannot start another provider turn.
    abortRun?.();
    parentConnection.abort();
    init.reject(error);
    current?.complete(toolError("Parent tool connection closed."));
    pipe.destroy();
  };
  const disconnected = () => fail(new Error("Parent tool channel closed"));
  pipe.once("end", disconnected);
  pipe.once("close", disconnected);
  readJsonl(pipe, BRIDGE_FRAME_BYTES, (record) => {
    if (record.version !== BRIDGE_VERSION) throw new Error("Unsupported parent tool protocol");
    if (record.type === "init" && !initialized && typeof record.instructions === "string" && Array.isArray(record.tools)) {
      const names = new Set<string>();
      const tools = record.tools.map((value: unknown) => {
        const spec = asRecord(value);
        if (!spec || typeof spec.name !== "string" || !TOOL_NAME.test(spec.name) || names.has(spec.name)
          || typeof spec.description !== "string" || !asRecord(spec.parameters)) throw new Error("Invalid parent tool definition");
        names.add(spec.name);
        return { name: spec.name, description: spec.description, parameters: spec.parameters as ToolSpec["parameters"] };
      });
      const outputSchema = asRecord(record.outputSchema);
      if (record.outputSchema !== undefined && (!outputSchema || names.has(STRUCTURED_OUTPUT_TOOL))) throw new Error("Invalid child output schema");
      if (record.systemPromptMode !== undefined && record.systemPromptMode !== "replace") throw new Error("Invalid child system prompt mode");
      const requiredExtensionTools = record.requiredExtensionTools ?? [];
      if (!Array.isArray(requiredExtensionTools) || requiredExtensionTools.length > 32
        || !requiredExtensionTools.every((name): name is string => typeof name === "string" && TOOL_NAME.test(name))) throw new Error("Invalid child extension tool list");
      const mcp = record.mcp;
      if (mcp !== undefined && (!Array.isArray(mcp) || !mcp.length || mcp.length > 32)) throw new Error("Invalid child MCP configuration");
      initialized = true;
      init.resolve({ instructions: record.instructions, turnBudget: parseTurnBudget(record.turnBudget) ?? DEFAULT_TURN_BUDGET,
        toolBudget: parseToolBudget(record.toolBudget), mcp: mcp as ChildMcp[] | undefined, replacePrompt: record.systemPromptMode === "replace", requiredExtensionTools, tools, outputSchema, permissions: parseChildPermissionScope(record.permissions) });
      return;
    }
    if (record.type === "check_startup" && checkStartup) {
      const check = checkStartup;
      checkStartup = undefined;
      void check().catch(fail);
      return;
    }
    if (record.type !== "result" || !current || record.id !== current.id) throw new Error("Invalid parent tool response");
    const result = asRecord(record.result);
    if (!result || !Array.isArray(result.content) || typeof result.isError !== "boolean") throw new Error("Invalid parent tool result");
    current.complete({
      content: result.content as ToolResult["content"], details: result.details,
      structuredContent: result.structuredContent as ToolResult["structuredContent"], isError: result.isError,
    });
  }, fail);
  const { instructions, turnBudget, toolBudget, mcp, replacePrompt, requiredExtensionTools, tools, outputSchema, permissions } = await init.promise;
  let permissionEngine: { ready(): boolean } | undefined;
  if (permissions) {
    try {
      const { default: registerEngine } = await import("../features/permission/upstream/index.ts");
      permissionEngine = registerEngine(pi, { shouldActivate: () => true, child: permissions, childConnectionSignal: parentConnection.signal });
    } catch {
      await send({ type: "permissions_unavailable" });
      return;
    }
  }
  registerChildBudgets(pi, turnBudget, toolBudget);
  registerChildShellWatchdog(pi);
  const contract = outputSchema && compileStructuredOutput(outputSchema);
  let submitted = false;
  pi.on("before_agent_start", (event, ctx) => {
    abortRun = ctx.abort;
    if (closed) abortRun();
    return { systemPrompt: `${replacePrompt ? "" : `${event.systemPrompt}\n\n`}${instructions}\n\n## Turn budget\nWrap up by ${turnBudget.maxTurns} completed assistant turns. After that, tools are blocked and you have ${turnBudget.graceTurns} additional turns to finalize.${contract
      ? "\n\nFinish by calling structured_output({ value: ... }) on its own with the required final result. Prose is not a result. If validation fails, correct the submission instead of repeating earlier work."
      : ""}` };
  });
  pi.on("session_shutdown", () => { abortRun = undefined; });
  if (contract) pi.registerTool({
    name: STRUCTURED_OUTPUT_TOOL,
    description: "Submit the final result matching the required schema. Call this tool alone after completing the task.",
    label: "Structured Output",
    parameters: contract.parameters,
    executionMode: "sequential",
    // Pi normally coerces tool inputs to their schemas. Check the original value
    // first so numeric strings, dropped nulls, and coerced arrays are not accepted.
    prepareArguments(args) {
      contract.validate(args);
      if (Buffer.byteLength(JSON.stringify((args as { value: unknown }).value)) > STRUCTURED_VALUE_BYTES) throw new Error("Structured output exceeds 48 KiB.");
      return args;
    },
    async execute(_id, _args, signal) {
      if (signal?.aborted || submitted) return toolError("Structured output is cancelled or already submitted.");
      submitted = true;
      return { content: [{ type: "text", text: "Structured output submitted." }], details: { submitted: true }, terminate: true };
    },
  });
  for (const spec of tools) {
    pi.registerTool({
      ...spec,
      label: spec.name,
      executionMode: "sequential",
      ...(spec.name === "subagent" && { prepareArguments(args: unknown) {
        validateRawChildOverrides(args);
        return args as Record<string, unknown>;
      } }),
      async execute(_id, args, signal) {
        if (closed || signal?.aborted || submitted) return toolError("Parent tool connection unavailable, cancelled, or final output already submitted.");
        if (current || nextId >= BRIDGE_MAX_CALLS) return toolError("Parent tool call limit reached.");
        const id = ++nextId;
        const result = Promise.withResolvers<ToolResult>();
        // Keep the slot until the parent acknowledges cancellation; don't let replies cross calls.
        const abort = () => { void send({ type: "cancel", id }).catch(fail); };
        current = { id, complete(value) {
          current = undefined;
          signal?.removeEventListener("abort", abort);
          result.resolve(value);
        } };
        try {
          await send({ type: "call", id, name: spec.name, args });
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
          return await result.promise;
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
          return await result.promise;
        } finally {
          signal?.removeEventListener("abort", abort);
        }
      },
    });
  }
  const checkMcp = mcp && await registerChildMcp(pi, mcp);
  // The parent requests this only after a Pi RPC response. At that point all
  // awaited startup hooks (including resources_discover) have finished. Some
  // extensions also register tools asynchronously after their hook returns.
  checkStartup = async () => {
    if (permissions && !permissionEngine?.ready()) return send({ type: "permissions_unavailable" });
    const missingMcp = await checkMcp?.();
    if (missingMcp) return send({ type: "missing_mcp_tool", name: missingMcp });
    if (requiredExtensionTools.length) {
      const deadline = performance.now() + 2_000;
      for (;;) {
        if (closed) return;
        const active = new Set(pi.getActiveTools());
        const missing = requiredExtensionTools.find((name) => !active.has(name));
        if (!missing) break;
        if (performance.now() >= deadline) return send({ type: "missing_extension_tool", name: missing });
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    await send({ type: "ready", permissionsReady: permissionEngine?.ready() });
  };
  await send({ type: "loaded" });
}
