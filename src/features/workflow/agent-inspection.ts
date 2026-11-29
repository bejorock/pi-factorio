import { displayLine } from "./catalog.ts";

const previewLength = 1_200;
const previewLines = 20;

export interface AgentInspection {
  readonly prompt?: string;
  readonly result?: string;
  readonly tools?: readonly string[];
}

/** Terminal-only preview, bounded before running control-character filters. */
export function inspectionText(text: string): string {
  const input = text.slice(0, previewLength);
  const lines = input.split(/\r?\n/);
  const preview = lines.slice(0, previewLines).map((line) => displayLine(line, previewLength).replace(/\p{Cf}/gu, " ")).join("\n");
  return text.length > input.length || lines.length > previewLines ? `${preview}\n[preview truncated]` : preview;
}

export function inspectionResult(value: unknown): string | undefined {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    return text === undefined ? undefined : inspectionText(text);
  } catch { return undefined; }
}
