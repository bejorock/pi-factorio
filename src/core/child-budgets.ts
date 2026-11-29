import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { asRecord } from "./jsonl.ts";

export type TurnBudget = { maxTurns: number; graceTurns: number };
export type ToolBudget = { hard: number; soft?: number; block: "*" | string[] };
export const DEFAULT_TURN_BUDGET: TurnBudget = { maxTurns: 50, graceTurns: 2 };

const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function parseTurnBudget(value: unknown): TurnBudget | undefined {
  if (value === undefined) return;
  const data = asRecord(value);
  const maxTurns = data?.maxTurns;
  const graceTurns = data?.graceTurns ?? 1;
  if (!positive(maxTurns) || typeof graceTurns !== "number" || !Number.isSafeInteger(graceTurns) || graceTurns < 0
    || !Number.isSafeInteger(maxTurns + graceTurns)) throw new Error("Invalid turnBudget: expected positive maxTurns and nonnegative graceTurns.");
  return { maxTurns, graceTurns };
}

export function parseToolBudget(value: unknown): ToolBudget | undefined {
  if (value === undefined) return;
  const data = asRecord(value);
  const hard = data?.hard;
  const soft = data?.soft;
  const block = data?.block === undefined ? ["read", "grep", "find", "ls"] : data.block;
  if (!positive(hard) || (soft !== undefined && (!positive(soft) || soft > hard))
    || (block !== "*" && (!Array.isArray(block) || !block.length || !block.every((entry) => typeof entry === "string" && entry.trim())))) {
    throw new Error('Invalid toolBudget: expected positive hard, optional soft <= hard, and block "*" or a nonempty array of names.');
  }
  return { hard, ...(soft !== undefined && { soft }), block: block === "*" ? block : [...new Set(block.map((name: string) => name.trim()))] };
}

export function registerChildBudgets(pi: ExtensionAPI, turns: TurnBudget, tools?: ToolBudget): void {
  let completedTurns = 0;
  let toolCount = 0;
  pi.on("turn_end", (event) => { completedTurns = event.turnIndex + 1; });
  pi.on("tool_call", (event) => {
    if (completedTurns >= turns.maxTurns) {
      return { block: true, reason: `Turn budget reached after ${completedTurns} turns. No further tool calls are allowed; finalize now.` };
    }
    if (!tools) return;
    toolCount++;
    if (toolCount === tools.soft) {
      try { pi.sendUserMessage(`Tool budget soft limit reached (${toolCount}/${tools.hard}). Wrap up with your current context.`, { deliverAs: "steer" }); }
      catch { /* Advisory only; hard enforcement below is independent. */ }
    }
    if (toolCount > tools.hard && (tools.block === "*" || tools.block.includes(event.toolName))) {
      return { block: true, reason: `Tool budget hard limit reached (${tools.hard}); ${event.toolName} is blocked. Finalize from your current context.` };
    }
  });
}
