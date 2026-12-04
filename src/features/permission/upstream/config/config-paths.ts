import { basename, dirname, join } from "node:path";

const EXTENSION_ID = "pi-factorio-permissions";
const USER_CONFIG_FILENAME = "factorio-permissions.json";

export const DEBUG_LOG_FILENAME = `${EXTENSION_ID}-debug.jsonl`;
export const REVIEW_LOG_FILENAME = `${EXTENSION_ID}-permission-review.jsonl`;

export function getGlobalConfigPath(agentDir: string): string {
  return join(agentDir, USER_CONFIG_FILENAME);
}

export function getGlobalLocalConfigPath(agentDir: string): string {
  return getLocalConfigPathBeside(getGlobalConfigPath(agentDir));
}

export function getGlobalLogsDir(agentDir: string): string {
  return join(agentDir, "extensions", EXTENSION_ID, "logs");
}

export function getProjectConfigPath(cwd: string): string {
  return join(cwd, ".pi", "extensions", "pi-factorio", "permissions", "config.json");
}

export function getProjectLocalConfigPath(cwd: string): string {
  return getLocalConfigPathBeside(getProjectConfigPath(cwd));
}

/** Each scope's machine-local override lives beside its main policy file. */
export function getLocalConfigPathBeside(configPath: string): string {
  const filename = basename(configPath) === USER_CONFIG_FILENAME ? "factorio-permissions.local.json" : "config.local.json";
  return join(dirname(configPath), filename);
}

/**
 * Directory holding project-scoped custom agent definition files.
 *
 * `<cwd>/.pi/agents` is a Pi platform convention, also encoded by
 * `@gotgenes/pi-subagents`' `loadCustomAgents` (`config/custom-agents.ts`).
 * The two packages encode it independently — pi-permission-system has no
 * dependency on pi-subagents (ADR-0002) — so this is this package's
 * authoritative copy.
 */
export function getProjectAgentsDir(cwd: string): string {
  return join(cwd, ".pi", "agents");
}

export function getLegacyGlobalPolicyPath(agentDir: string): string {
  return join(agentDir, "pi-permissions.jsonc");
}

export function getLegacyProjectPolicyPath(cwd: string): string {
  return join(cwd, ".pi", "agent", "pi-permissions.jsonc");
}
