import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { workflowChildStorage } from "../../core/workspace-storage.ts";
import type { ActivityDispatcher } from "./engine.ts";
import { createPiToolDispatcher } from "./pi-tools.ts";

/** Reuse the registered Pi tools, including Factorio's standalone subagent tool. */
export function createWorkflowDispatcher(ctx: Pick<ExtensionToolContext, "executeTool">, grants: readonly string[],
  owner: NonNullable<ReturnType<typeof workflowChildStorage.getStore>>): ActivityDispatcher {
  const dispatch = createPiToolDispatcher(ctx, grants);
  if (!grants.includes("subagent")) return dispatch;
  return (request, signal) => {
    if (request.name !== "subagent") return dispatch(request, signal);
    signal.throwIfAborted();
    const { input } = request;
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("Subagent activity requires an object with agent and task, or tasks.");
    }
    return workflowChildStorage.run(owner, () => dispatch({ ...request, input: { ...input, attachedOnly: true } }, signal));
  };
}
