import { WORKFLOW_SUBAGENT } from "./tool-api.ts";

const supported = new Set<string>(["read", "bash", "ls", "find", "grep", WORKFLOW_SUBAGENT, "workflow_state"]);
const defaultGrants = ["read"] as const;

/** Omitted tools preserve the original read grant; [] grants nothing. */
export function resolveWorkflowGrants(tools?: readonly string[]): readonly string[] {
  const requested = tools ?? defaultGrants;
  for (const name of requested) {
    if (!supported.has(name)) throw new Error(`Unsupported workflow tool "${name}". Supported: ${[...supported].join(", ")}.`);
  }
  return requested;
}
