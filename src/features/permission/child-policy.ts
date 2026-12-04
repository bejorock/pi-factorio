import { isAbsolute } from "node:path";
import { asRecord } from "../../core/jsonl.ts";

/** Controller-supplied over the private child pipe, never a tool or profile argument. */
export interface ChildPermissionScope {
  project: { cwd: string; trusted: boolean };
  parentSessionId: string;
  agentName: string;
  agentDir: string;
  sessionDir?: string;
}

export function parseChildPermissionScope(value: unknown): ChildPermissionScope | undefined {
  if (value === undefined) return undefined;
  const scope = asRecord(value);
  const project = asRecord(scope?.project);
  if (!scope || !project || typeof project.cwd !== "string" || !isAbsolute(project.cwd) || typeof project.trusted !== "boolean"
    || typeof scope.parentSessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(scope.parentSessionId)
    || typeof scope.agentName !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(scope.agentName)
    || typeof scope.agentDir !== "string" || !isAbsolute(scope.agentDir)
    || (scope.sessionDir !== undefined && (typeof scope.sessionDir !== "string" || !isAbsolute(scope.sessionDir)))) {
    throw new Error("Invalid child permission scope");
  }
  return {
    project: { cwd: project.cwd, trusted: project.trusted },
    parentSessionId: scope.parentSessionId,
    agentName: scope.agentName,
    agentDir: scope.agentDir,
    sessionDir: scope.sessionDir,
  };
}
