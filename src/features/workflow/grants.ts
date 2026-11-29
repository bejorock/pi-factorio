export const supportedPiTools = ["read", "bash", "ls", "find", "grep", "subagent", "workflow_state"] as const;
const supported = new Set<string>([...supportedPiTools, "agent"]);
const defaultGrants = ["read"] as const;

/** Omitted tools preserve the original read grant; [] grants nothing. */
export function resolveWorkflowGrants(tools?: readonly string[]): readonly string[] {
  const requested = tools ?? defaultGrants;
  for (const name of requested) {
    if (!supported.has(name)) throw new Error(`Unsupported workflow tool "${name}". Supported: ${[...supported].join(", ")}.`);
  }
  return requested;
}
