import { Type } from "typebox";
import { childOverridesSchema } from "../../core/child-overrides.ts";
import { asRecord } from "../../core/jsonl.ts";
import type { Recording } from "../../core/workspace-storage.ts";
import { TOOL_NAME, toolError, type ParentTool } from "../../core/tool-bridge.ts";
import { DELEGATE_TOOL, type ChildCaller, type loadChildPreparation } from "./prepare.ts";
import type { RunOptions, RunSubagent } from "./runner.ts";
import { createSubagentBatches, type CallerDispatch } from "./supervisor.ts";

export const NESTED_TOOL_NAMES = [DELEGATE_TOOL, "subagent_reply", "subagent_wait"] as const;
const taskSchema = Type.Object({
  agent: Type.String({ pattern: TOOL_NAME.source }),
  task: Type.String({ minLength: 1, maxLength: 32_000, description: "Delegated task and any context needed by the child." }),
  cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4_096 })),
  context: Type.Optional(Type.Literal("fresh")),
  overrides: Type.Optional(childOverridesSchema),
}, { additionalProperties: false });

export function createNestedBudget(maxChildren: number, maxLive: number, admit?: () => boolean) {
  let started = 0;
  let live = 0;
  const available = new Set<() => void>();
  const hold = () => {
    live++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      live--;
      for (const notify of [...available]) notify();
    };
  };
  return {
    claim() {
      // No waiting for a slot occupied by an ancestor that is waiting on us.
      if (live >= maxLive) throw new Error("Subagent tree concurrency limit reached.");
      if (started >= maxChildren || (admit && !admit())) throw new Error("Subagent tree launch limit reached.");
      started++;
      return hold();
    },
    async holdRoot(signal: AbortSignal) {
      while (live >= maxLive) {
        signal.throwIfAborted();
        const { promise, resolve } = Promise.withResolvers<void>();
        available.add(resolve);
        const wake = () => resolve();
        signal.addEventListener("abort", wake, { once: true });
        try { await promise; }
        finally { available.delete(resolve); signal.removeEventListener("abort", wake); }
      }
      signal.throwIfAborted();
      return hold();
    },
  };
}

export function createNestedCaller(
  run: RunSubagent, prepare: Awaited<ReturnType<typeof loadChildPreparation>>,
  caller: ChildCaller, dispatch: CallerDispatch, budget: ReturnType<typeof createNestedBudget>,
  lifetime: AbortSignal, allowAmbientExtensions: boolean, waitForAdmission?: (signal: AbortSignal) => Promise<void>, recording?: Recording,
) {
  const batches = createSubagentBatches();
  const outcome = <T extends { isError?: boolean }>(result: T) => ({ result, isError: result.isError === true });
  const failure = (message: string) => outcome(toolError(message));
  const { name: replyName, description: replyDescription, parameters: replyParameters } = batches.reply;
  const { name: waitName, description: waitDescription, parameters: waitParameters } = batches.wait;
  let launching = false;
  const tools: ParentTool[] = [{
    name: DELEGATE_TOOL,
    description: "Delegate one task to a configured subagent. If it asks for a decision, answer using subagent_reply and rejoin using subagent_wait. Keep any needed context in the task. Do not delegate unless the user requested it.",
    parameters: taskSchema,
    async invoke(input, signal) {
      const args = asRecord(input);
      if (!args || Object.keys(args).some((key) => !["agent", "task", "cwd", "context", "overrides"].includes(key))) return failure("Invalid nested subagent task.");
      const { agent, task, cwd, context, overrides } = args;
      if (typeof agent !== "string" || !TOOL_NAME.test(agent) || typeof task !== "string" || !task.trim() || task.length > 32_000
        || (context !== undefined && context !== "fresh")
        || (cwd !== undefined && (typeof cwd !== "string" || cwd.length > 4_096 || !cwd.trim() || /[\x00-\x1f\x7f]/.test(cwd)))) return failure("Invalid nested subagent task.");
      const combined = AbortSignal.any([lifetime, signal]);
      if (combined.aborted) return failure("Nested subagent cancelled.");
      if (launching || batches.active) return failure("A nested subagent is already open; collect or cancel it first.");
      launching = true;
      try {
        const prepared = await prepare({ agent, task, cwd, context, overrides }, false, 1, "fresh", allowAmbientExtensions, caller);
        await waitForAdmission?.(combined);
        combined.throwIfAborted();
        const release = budget.claim();
        let launched = false;
        try {
          return outcome(await batches.start(false, [{ ...prepared, launch: async (parentTools, childSignal) => {
            launched = true;
            const held = AbortSignal.any([lifetime, childSignal]);
            try {
              return await runChildTree(run, { ...prepared.options, recording: recording?.child?.() }, parentTools, held, prepare, prepared.delegation, budget, dispatch,
                allowAmbientExtensions, waitForAdmission);
            } finally { release(); }
          } }], dispatch, combined));
        } finally { if (!launched) release(); }
      } catch (error) {
        return failure(combined.aborted ? "Nested subagent cancelled." : error instanceof Error ? error.message : "Could not prepare nested subagent.");
      } finally { launching = false; }
    },
  }, {
    name: replyName, description: replyDescription, parameters: replyParameters,
    async invoke(args, signal) { return outcome(await batches.reply.invoke(args, AbortSignal.any([lifetime, signal]))); },
  }, {
    name: waitName, description: "Rejoin your nested subagent, deliver replies, or cancel it. No timed detachment.", parameters: waitParameters,
    async invoke(args, signal) { return outcome(await batches.wait.invoke(args, AbortSignal.any([lifetime, signal]), dispatch, true)); },
  }];
  return { tools, shutdown: batches.shutdown };
}

export async function runChildTree(
  run: RunSubagent, options: Omit<RunOptions, "parentTools" | "signal">, parentTools: ParentTool[], signal: AbortSignal,
  prepare: Awaited<ReturnType<typeof loadChildPreparation>>, delegation: { depth: number; limit: number } | undefined,
  budget: ReturnType<typeof createNestedBudget>, dispatch: CallerDispatch, allowAmbientExtensions = true,
  waitForAdmission?: (signal: AbortSignal) => Promise<void>,
) {
  if (!delegation) return run({ ...options, parentTools, signal });
  const lifetime = new AbortController();
  const combined = AbortSignal.any([signal, lifetime.signal]);
  const nested = createNestedCaller(run, prepare, { cwd: options.cwd, model: options.model, ...delegation }, dispatch,
    budget, combined, allowAmbientExtensions, waitForAdmission, options.recording);
  try { return await run({ ...options, parentTools: [...parentTools, ...nested.tools], signal: combined }); }
  finally { lifetime.abort(); await nested.shutdown(); }
}
