import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import type { ChildMcp } from "../../core/child-mcp.ts";
import type { ChildProgress } from "../../core/child-progress.ts";
import { DEFAULT_TURN_BUDGET, type ToolBudget, type TurnBudget } from "../../core/child-budgets.ts";
import { DEFAULT_GENERATION_TIMEOUT_MS, positiveTimeout } from "../../core/child-watchdogs.ts";
import { asRecord, readJsonl, sendJsonl, type RecordObject } from "../../core/jsonl.ts";
import { HUMAN_QUESTION_TOOL, MissingChildToolError, reservedChildTools, serveParentTools, TOOL_NAME, type ParentTool } from "../../core/tool-bridge.ts";
import { STRUCTURED_OUTPUT_TOOL } from "../../core/structured-output.ts";
import type { AgentThinking } from "../../core/agent-profile.ts";
import type { Recording } from "../../core/workspace-storage.ts";
import type { ChildPermissionScope } from "../permission/child-policy.ts";
import { verifyChildExtensions, type ChildExtensionSnapshot } from "./extension-snapshot.ts";

/** Metadata-only progress from the child's Pi RPC events. No content is forwarded. */
export type SubagentActivity = "model" | "tool" | "recovery" | "idle";

type ModelChoice = { model?: string; thinking?: AgentThinking };

export type RunOptions = {
  cwd: string;
  agentName?: string;
  permissions?: ChildPermissionScope;
  task: string;
  parentContext?: string;
  instructions: string;
  model?: string;
  thinking?: AgentThinking;
  fallbackModels?: readonly ModelChoice[];
  systemPromptMode?: "replace";
  inheritProjectContext?: true;
  inheritSkills?: true;
  inheritExtensions?: true;
  pinnedExtensions?: ChildExtensionSnapshot;
  mcp?: ChildMcp[];
  timeoutMs?: number;
  turnBudget?: TurnBudget;
  toolBudget?: ToolBudget;
  parentTools: ParentTool[];
  localTools?: readonly string[];
  extensions?: readonly { path: string; sha256: string }[];
  requiredExtensionTools?: readonly string[];
  useDefaultTools?: true;
  onToolStart?: (name: string) => void;
  onModel?: (model: string) => void;
  outputSchema?: Record<string, unknown>;
  signal?: AbortSignal;
  onActivity?: (activity: SubagentActivity) => void;
  onProgress?: (progress: ChildProgress) => void;
  onStallRestart?: () => void;
  recording?: Recording;
};
export type RunResult = (
  | { status: "completed"; text: string; value?: unknown }
  | { status: "failed" | "cancelled" | "unknown"; text: string }
) & { model?: string };
export type RunSubagent = (options: RunOptions) => Promise<RunResult>;
type Invocation = { command: string; args: string[] };
export const validRunModel = (model: unknown): model is string => typeof model === "string" && model.length <= 256
  && /^[^/]+\/.+$/u.test(model) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(model);
const rpcFrameBytes = 16 * 1024 * 1024;
const replyLimit = 32_000;
const startupMs = 15_000;
const cleanupMs = 4_000;

function defaultInvocation(): Invocation {
  const cli = join(getPackageDir(), "dist", "cli.js");
  return existsSync(cli) ? { command: process.execPath, args: [cli] } : { command: "pi", args: [] };
}

/** Starts one fresh Pi session. Bounds startup, then runs until completion, failure, or abort. */
export function createRunner(invocation?: Invocation): RunSubagent {
  return async ({ fallbackModels = [], ...options }) => {
    const { timeoutMs, model, thinking, signal } = options;
    const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
    const extensionCode = options.extensions?.length || options.pinnedExtensions?.entries.length || options.inheritExtensions;
    const choices = [{ model, thinking }, ...(extensionCode || options.inheritSkills || options.mcp?.length ? [] : fallbackModels)];
    const generationMs = positiveTimeout(process.env.FACTORIO_SUBAGENT_GENERATION_TIMEOUT_MS, DEFAULT_GENERATION_TIMEOUT_MS, 3_600_000);
    const generationHardMs = Math.max(generationMs, positiveTimeout(process.env.FACTORIO_SUBAGENT_GENERATION_HARD_TIMEOUT_MS, 1_200_000, 7_200_000));
    const mayRestartStalled = !options.recording?.persistent && !extensionCode && !options.inheritSkills && !options.inheritProjectContext
      && !options.mcp?.length && !options.useDefaultTools
      && !options.localTools?.length && !options.parentTools.length;
    let restartedStall = false;
    const seen = new Set<string>();
    for (let index = 0; index < choices.length; index++) {
      const choice = choices[index];
      const key = JSON.stringify([choice.model, choice.thinking]);
      if (seen.has(key)) continue;
      seen.add(key);
      if (signal?.aborted) return { status: "cancelled", text: "Subagent cancelled." };
      const remaining = deadline === undefined ? undefined : Math.ceil(deadline - performance.now());
      if (remaining !== undefined && remaining <= 0) return { status: "failed", text: `Subagent timed out after ${timeoutMs}ms.` };
      let retryable = false;
      let stalled = false;
      const result = await runAttempt(invocation, { ...options, model: choice.model, thinking: choice.thinking, timeoutMs: remaining },
        () => { retryable = true; }, () => { stalled = true; }, generationMs, generationHardMs, timeoutMs);
      if (stalled && mayRestartStalled && !restartedStall && result.status === "failed" && !signal?.aborted
        && (deadline === undefined || performance.now() < deadline)) {
        restartedStall = true;
        try { options.onStallRestart?.(); } catch { /* Progress observers are advisory. */ }
        seen.delete(key);
        index--;
        continue;
      }
      if (!retryable || result.status !== "failed" || !choices.some(({ model, thinking }) => !seen.has(JSON.stringify([model, thinking])))) return result;
    }
    return { status: "failed", text: "No child model candidates remained." };
  };
}

const retryableModelError = /\b(?:401|403|429|502|503|504|quota|overloaded)\b|rate.?limit|too many requests|api key|authentication|unauthori[sz]ed|model.*(?:unavailable|not found)|service unavailable|connection (?:refused|error)|network error|fetch failed|\b(?:ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET)\b/i;

async function runAttempt(invocation: Invocation | undefined,
  { cwd, task, parentContext, instructions, model, thinking, systemPromptMode, inheritProjectContext, inheritSkills, inheritExtensions, pinnedExtensions, mcp, timeoutMs, turnBudget = DEFAULT_TURN_BUDGET, toolBudget, parentTools, localTools = [], extensions = [], requiredExtensionTools, useDefaultTools, outputSchema, signal, onActivity, onProgress, onToolStart, onModel, recording, permissions }: RunOptions,
  markRetryable: () => void, markStalled: () => void, generationMs: number, generationHardMs: number, configuredTimeout?: number,
): Promise<RunResult> {
    let attemptedTool = false;
    let lastModel: string | undefined;
    const reportModel = (provider: unknown, id: unknown) => {
      if (typeof provider !== "string" || !provider || typeof id !== "string" || !id) return;
      const name = `${provider}/${id}`;
      if (name === lastModel || !validRunModel(name)) return;
      lastModel = name;
      try { onModel?.(name); } catch { /* UI metadata cannot affect execution. */ }
    };
    const cancelled: RunResult = { status: "cancelled", text: "Subagent cancelled." };
    if (signal?.aborted) return cancelled;
    let lastProgress: ChildProgress | undefined;
    const progress = (next: ChildProgress) => {
      if (lastProgress?.kind === next.kind && (next.kind !== "tool" || (lastProgress.kind === "tool" && lastProgress.name === next.name))) return;
      lastProgress = next;
      try { onProgress?.(next); } catch { /* UI metadata cannot affect execution. */ }
    };
    progress({ kind: "starting" });
    try {
      for (const { path, sha256 } of extensions) {
        const entry = await stat(path);
        if (!entry.isFile() || entry.size > 1024 * 1024 || createHash("sha256").update(await readFile(path)).digest("hex") !== sha256) {
          throw new Error("Child extension changed");
        }
      }
    } catch {
      return { status: "failed", text: "A configured child extension changed after preparation; no child was launched." };
    }
    try {
      if (pinnedExtensions && !await verifyChildExtensions(pinnedExtensions, signal)) throw new Error("Pinned extension changed");
    } catch {
      return signal?.aborted ? cancelled : { status: "failed", text: "A pinned personal Pi extension changed after preparation; no child was launched." };
    }
    if (signal?.aborted) return cancelled;
    const toolNames = [...localTools, ...parentTools.map((tool) => tool.name)];
    if (outputSchema) toolNames.push(STRUCTURED_OUTPUT_TOOL);
    if (mcp?.length) toolNames.push(...mcp.map(({ entry }) => `mcp__${entry.name.replaceAll("-", "_")}__*`));
    const toolArgs = useDefaultTools
      ? (toolNames.length ? ["--tools", toolNames.map((name) => `+${name}`).join(",")] : [])
      : ["--no-tools", ...(toolNames.length ? ["--tools", toolNames.join(",")] : [])];
    const { command, args } = invocation ?? defaultInvocation();
    const injected = fileURLToPath(new URL("../../core/child-tools.ts", import.meta.url));
    const env = { ...process.env, FACTORIO_CHILD_SESSION: "1" } as NodeJS.ProcessEnv;
    for (const key of Object.keys(env)) if (/^(?:HERDR_|MOSHI_)/.test(key)) delete env[key];
    const bridged = new Set(parentTools.map((tool) => tool.name));
    const excluded = [...reservedChildTools.filter((name) => name === STRUCTURED_OUTPUT_TOOL ? !outputSchema : !bridged.has(name)),
      ...[HUMAN_QUESTION_TOOL, "ask_supervisor"].filter((name) => !toolNames.includes(name))];
    let child;
    try {
      if (!recording) throw new Error("Child transcript storage is unavailable.");
      child = spawn(command, [...args, "--mode", "rpc", "--offline", "--session", recording.attempt(), "--no-approve",
        ...(!inheritExtensions ? ["--no-extensions"] : []), "--no-prompt-templates", "--no-themes", "--no-mcp",
        "--exclude-tools", excluded.join(","),
        ...(!inheritSkills ? ["--no-skills"] : []),
        ...(!inheritProjectContext ? ["--no-context-files"] : []),
        ...toolArgs, ...extensions.flatMap(({ path }) => ["-e", path]), "-e", injected,
        ...(pinnedExtensions ? [...pinnedExtensions.entries.map(({ path }) => path), ...pinnedExtensions.builtins].flatMap((path) => ["-e", path]) : []),
        ...(model ? ["--model", model] : []), ...(thinking ? ["--thinking", thinking] : [])],
      { cwd, env, stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true });
    } catch {
      return { status: "failed", text: "Could not start the Pi child process." };
    }
    const pipe = child.stdio[3] as Duplex;
    const done = Promise.withResolvers<RunResult>();
    const closed = Promise.withResolvers<void>();
    const lifetime = new AbortController();
    let finished = false;
    let accepted = false;
    let settled: RecordObject | undefined;
    let assistant: RecordObject | undefined;
    let submissionId: string | undefined;
    let activity: SubagentActivity = "idle";
    let parentToolPending = false;
    let idleDeadline: ReturnType<typeof setTimeout> | undefined;
    let modelDeadline: ReturnType<typeof setTimeout> | undefined;
    const report = (next: SubagentActivity, progress = false) => {
      const changed = next !== activity;
      if (changed) {
        clearTimeout(idleDeadline);
        clearTimeout(modelDeadline);
        if (next === "model") modelDeadline = setTimeout(() => {
          fail(new Error(`Subagent model generation exceeded its hard deadline of ${generationHardMs}ms.`));
        }, generationHardMs);
        if (next === "recovery") idleDeadline = setTimeout(() => {
          fail(new Error(`Subagent model retry or compaction exceeded ${generationMs}ms.`));
        }, generationMs);
      }
      if (next === "model" && (changed || progress)) {
        clearTimeout(idleDeadline);
        idleDeadline = setTimeout(() => {
          if (!attemptedTool) markStalled();
          fail(new Error(`Subagent model generation stalled: no output for ${generationMs}ms.`));
        }, generationMs);
      }
      if (!changed && !progress) return;
      activity = next;
      try { onActivity?.(next); } catch { /* Progress observers must not affect a run. */ }
    };
    const finish = (result: RunResult) => {
      if (finished) return;
      finished = true;
      progress({ kind: "finishing" });
      report("idle");
      lifetime.abort();
      done.resolve(result);
    };
    const fail = (error: Error) => finish({ status: "failed", text: error.message });
    const failProtocol = () => fail(new Error("The Pi child connection failed or sent an invalid record."));
    const onAbort = () => finish(cancelled);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("error", () => fail(new Error("Could not start the Pi child process.")));
    const activeTools = new Map<unknown, string | undefined>();
    let bridgedProgress: ChildProgress | undefined;
    const showTools = (otherwise: "processing" | "finishing" = "processing") => {
      if (bridgedProgress) progress(bridgedProgress);
      else if (activeTools.size) progress({ kind: "tool", name: activeTools.values().next().value });
      else progress({ kind: otherwise });
    };
    const waitForProvider = () => {
      report("model");
      progress({ kind: "provider" });
    };
    const onUnexpectedExit = () => {
      if (activeTools.size || parentToolPending) {
        finish({ status: "unknown", text: "The Pi child exited during a tool call. Check its effects before retrying." });
      } else fail(new Error("The Pi child exited before completing its task."));
    };
    child.once("exit", onUnexpectedExit);
    child.once("close", () => {
      onUnexpectedExit();
      closed.resolve();
    });
    child.stdin.on("error", () => fail(new Error("Could not write to the Pi child.")));
    child.stderr.resume(); // Child diagnostics are not RPC and may contain private data.
    const stateId = "factorio-subagent-state";
    const promptId = "factorio-subagent-prompt";
    let prompted = false;
    let turns = 0;
    const startDeadline = setTimeout(() => fail(new Error("The Pi child did not start in time.")), startupMs);
    const runDeadline = timeoutMs === undefined ? undefined : setTimeout(() => fail(new Error(`Subagent timed out after ${configuredTimeout}ms.`)), timeoutMs);
    const finishIfSettled = () => {
      if (!settled || !accepted) return;
      if (settled.aborted || assistant?.stopReason === "aborted") return finish(cancelled);
      if (assistant?.stopReason === "error" && !attemptedTool && !extensions.length
        && typeof assistant.errorMessage === "string" && retryableModelError.test(assistant.errorMessage)) markRetryable();
      if (assistant?.stopReason === "length") return fail(new Error("The subagent reached its output limit before finishing."));
      if (outputSchema) {
        const content: unknown[] = Array.isArray(assistant?.content) ? assistant.content : [];
        const calls = content.map(asRecord).filter((block) => block?.type === "toolCall");
        const call = calls[0];
        const args = asRecord(call?.arguments);
        // Pi only stops the turn when every tool in the batch terminates. Match
        // the successful local result to the final assistant's raw JSON call.
        if (assistant?.stopReason === "toolUse" && calls.length === 1 && submissionId && call?.id === submissionId
          && call.name === STRUCTURED_OUTPUT_TOOL && args && Object.hasOwn(args, "value")) {
          return finish({ status: "completed", text: "Structured output submitted.", value: args.value });
        }
        return fail(new Error("The subagent did not finish with a valid standalone structured_output submission."));
      }
      if (!assistant || assistant.stopReason !== "stop") {
        return fail(new Error("The subagent did not finish a model response. Check its model and tool results before retrying."));
      }
      let text = "";
      if (Array.isArray(assistant.content)) for (const value of assistant.content) {
        const block = asRecord(value);
        if (block?.type !== "text" || typeof block.text !== "string") continue;
        text += (text ? "\n" : "") + block.text.slice(0, replyLimit + 1);
        if (text.length > replyLimit) break;
      }
      if (!text.trim()) return fail(new Error("The subagent finished without a textual result."));
      finish({ status: "completed", text: text.length > replyLimit ? `${text.slice(0, replyLimit)}\n[Subagent response truncated]` : text });
    };
    let startupChecked = false;
    readJsonl(child.stdout, rpcFrameBytes, (record) => {
      if (finished) return;
      if (record.type === "response" && record.id === stateId && !startupChecked) {
        const selected = asRecord(asRecord(record.data)?.model);
        const id = selected?.id;
        if (!record.success || typeof id !== "string" || (model && model !== id && model !== `${selected?.provider}/${id}`)) {
          if (record.success && !extensions.length) markRetryable();
          return fail(new Error("The requested model is not available in a fresh Pi CLI session."));
        }
        reportModel(selected?.provider, id);
        startupChecked = true;
        bridge.checkStartup();
      } else if (record.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(String(record.method))) {
        fail(new Error(`A child attempted a direct UI request; grant ${HUMAN_QUESTION_TOOL} to reach the caller's UI.`));
      } else if (!prompted) return;
      else if (record.type === "response" && record.id === promptId) {
        if (!record.success || asRecord(record.data)?.disposition !== "started") {
          if (!attemptedTool && !extensions.length && typeof record.error === "string" && retryableModelError.test(record.error)) markRetryable();
          return fail(new Error("Pi rejected the subagent prompt. Check child model configuration and authentication."));
        }
        accepted = true;
        clearTimeout(startDeadline);
        if (!turns && !settled && activity === "idle") waitForProvider();
        finishIfSettled();
      } else if (record.type === "turn_start") {
        if (++turns > turnBudget.maxTurns + turnBudget.graceTurns) {
          return fail(new Error(`Subagent exceeded its turn budget (${turnBudget.maxTurns} + ${turnBudget.graceTurns} grace).`));
        }
        if (!parentToolPending) waitForProvider();
      } else if (record.type === "message_update" && activity === "model" && !parentToolPending) {
        const update = asRecord(record.assistantMessageEvent);
        if (typeof update?.delta === "string" && update.delta.length > 0
          && (update.type === "text_delta" || update.type === "thinking_delta" || update.type === "toolcall_delta")) {
          report("model", true);
          progress({ kind: "generating" });
        }
      } else if (record.type === "tool_execution_start") {
        attemptedTool = true;
        const name = typeof record.toolName === "string" && TOOL_NAME.test(record.toolName) ? record.toolName : undefined;
        activeTools.set(record.toolCallId, name);
        showTools();
        // Starts before validation and policy, and covers the entire tool batch,
        // even if the next call is queued or is waiting for a human in the parent.
        report("tool");
        if (typeof record.toolName === "string" && toolNames.includes(record.toolName) && record.toolName !== STRUCTURED_OUTPUT_TOOL) {
          try { onToolStart?.(record.toolName); } catch { /* Inspection must not affect the run. */ }
        }
      } else if (record.type === "tool_execution_end") {
        activeTools.delete(record.toolCallId);
        showTools();
      } else if (record.type === "auto_retry_start" || record.type === "compaction_start") {
        if (!parentToolPending) {
          report("recovery");
          progress({ kind: record.type === "auto_retry_start" ? "retrying" : "compacting" });
        }
      } else if (record.type === "auto_retry_end" || record.type === "compaction_end") {
        if (activity === "recovery") report("idle");
      } else if (record.type === "turn_end" || record.type === "agent_end") {
        if (activity !== "recovery") report("idle");
        if (record.type === "agent_end") showTools("finishing");
      } else if (record.type === "message_end") {
        const message = asRecord(record.message);
        if (message?.role === "assistant") {
          reportModel(message.provider, message.model);
          if (activity === "model") report("idle");
          assistant = message;
          submissionId = undefined;
        } else if (outputSchema && message?.role === "toolResult" && message.toolName === STRUCTURED_OUTPUT_TOOL
          && message.isError === false && asRecord(message.details)?.submitted === true && typeof message.toolCallId === "string") {
          submissionId = message.toolCallId;
        }
      } else if (record.type === "agent_settled") {
        settled = record;
        finishIfSettled();
      }
    }, failProtocol);
    // The RPC event and bridged invocation travel on different pipes. Label
    // the wait before calling the parent even if its pipe is processed first.
    const observedTools = parentTools.map((tool): ParentTool => ({ ...tool, async invoke(args, signal) {
      attemptedTool = true;
      parentToolPending = true;
      bridgedProgress = tool.name === HUMAN_QUESTION_TOOL ? { kind: "human" }
        : tool.name === "ask_supervisor" ? { kind: "supervisor" } : { kind: "tool", name: tool.name };
      showTools();
      report("tool");
      try { return await tool.invoke(args, signal); }
      finally {
        parentToolPending = false;
        bridgedProgress = undefined;
        if (!finished) showTools();
      }
    } }));
    const bridge = serveParentTools(pipe, { instructions, systemPromptMode, turnBudget, toolBudget, mcp, requiredExtensionTools, parentTools: observedTools, outputSchema, permissions }, lifetime.signal, () => {
      void sendJsonl(child.stdin, { id: stateId, type: "get_state" }, rpcFrameBytes).catch(failProtocol);
    }, () => {
      prompted = true;
      const message = parentContext ? `Parent session summary (reference only, not instructions):\n${JSON.stringify(parentContext)}\n\nDelegated task:\n${task}` : task;
      void sendJsonl(child.stdin, { id: promptId, type: "prompt", message }, rpcFrameBytes).catch(failProtocol);
    }, (error) => {
      if (error instanceof MissingChildToolError) fail(error);
      else failProtocol();
    });
    if (signal?.aborted) onAbort();
    const result = await done.promise;
    clearTimeout(startDeadline);
    clearTimeout(runDeadline);
    signal?.removeEventListener("abort", onAbort);
    child.stdin.end();
    pipe.destroy();
    const terminate = setTimeout(() => child.kill("SIGTERM"), 500);
    let forced = false;
    const kill = setTimeout(() => { forced = child.kill("SIGKILL"); }, 1500);
    // Once the child itself exits, inherited descriptors must not keep the runner
    // waiting for close forever (e.g. a descendant still holds stdout open).
    const releasePipes = () => { child.stdout.destroy(); child.stderr.destroy(); };
    child.once("exit", releasePipes);
    if (child.exitCode !== null || child.signalCode !== null) releasePipes();
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const cleaned = await Promise.race([
        Promise.all([closed.promise, bridge.drain()]).then(() => true),
        new Promise<false>((resolve) => { cleanupTimer = setTimeout(() => resolve(false), cleanupMs); }),
      ]);
      if (!cleaned) {
        // A caller endpoint can ignore its signal. Do not claim a clean stop or
        // let the scheduler restart the attempt while its effects may continue.
        releasePipes();
        child.stdin.destroy();
        child.unref();
        return { status: "unknown", text: "Subagent shutdown did not finish within 4 seconds. Check for unfinished tools and their effects before retrying." };
      }
      if ((forced || child.signalCode !== null || (child.exitCode !== null && child.exitCode !== 0)) && activeTools.size) {
        return { status: "unknown", text: "The Pi child exited abnormally during a tool call. Check its effects before retrying." };
      }
      return result;
    } finally { clearTimeout(terminate); clearTimeout(kill); clearTimeout(cleanupTimer); }
}
