import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DEFAULT_GENERATION_TIMEOUT_MS = 300_000;
export const DEFAULT_SHELL_TIMEOUT_SECONDS = 600;

export function positiveTimeout(value: string | undefined, fallback: number, max: number): number {
  const parsed = value === undefined ? NaN : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : fallback;
}

/** Apply a default to Pi's shell implementation, preserving its normal results and cancellation. */
export function registerChildShellWatchdog(pi: ExtensionAPI): void {
  const fallback = positiveTimeout(process.env.FACTORIO_SUBAGENT_SHELL_TIMEOUT_SECONDS, DEFAULT_SHELL_TIMEOUT_SECONDS, 3600);
  pi.on("tool_call", (event) => {
    const { toolName, input } = event;
    if ((toolName !== "bash" && toolName !== "powershell") || input.timeout !== undefined) return;
    if (!pi.getAllTools().some((tool) => tool.name === toolName && tool.sourceInfo.path === `builtin:${toolName}`)) return;
    input.timeout = fallback;
  });
}
