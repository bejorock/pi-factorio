import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { ActivityDispatcher } from "./engine.ts";

type PiToolResult = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>["result"];

/** A finalized tool failure, including the result returned by Pi's hooks. */
export class PiToolActivityError extends Error {
  readonly toolName: string;
  readonly result: PiToolResult;

  constructor(toolName: string, result: PiToolResult) {
    const text = result.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n").trim();
    super(`Pi tool "${toolName}" failed${text ? `: ${text}` : "."}`);
    this.name = "PiToolActivityError";
    this.toolName = toolName;
    this.result = result;
  }
}

/** Use only within the originating Pi tool's execute() call. Grants do not override Pi policy. */
export function createPiToolDispatcher(
  ctx: Pick<ExtensionToolContext, "executeTool">,
  grantedTools: readonly string[],
): ActivityDispatcher {
  const grants = new Set(grantedTools);
  return async ({ name, input }, signal) => {
    signal.throwIfAborted();
    if (!grants.has(name)) throw new Error(`Workflow is not granted Pi tool "${name}".`);
    const { result, isError } = await ctx.executeTool(name, input, { signal });
    signal.throwIfAborted();
    if (isError) throw new PiToolActivityError(name, result);
    return result;
  };
}
