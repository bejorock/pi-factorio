import type { Readable, Writable } from "node:stream";

export type RecordObject = Record<string, unknown>;
export function asRecord(value: unknown): RecordObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordObject : undefined;
}

// RPC and the private tool channel both use LF, not Unicode line boundaries.
export function readJsonl(
  stream: Readable, maxBytes: number, receive: (record: RecordObject) => void, fail: (error: Error) => void,
): void {
  let parts: Buffer[] = [];
  let size = 0;
  let failed = false;
  function invalid(error: unknown) {
    if (failed) return;
    failed = true;
    parts = [];
    fail(error instanceof Error ? error : new Error(String(error)));
  }
  stream.on("error", invalid);
  stream.on("end", () => { if (size && !failed) invalid(new Error("Incomplete JSONL frame")); });
  stream.on("data", (chunk: Buffer) => {
    if (failed) return;
    try {
      for (let start = 0; start < chunk.length;) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        size += part.length;
        if (size > maxBytes) throw new Error("JSONL frame exceeds size limit");
        parts.push(part);
        if (end < 0) break;
        const value = asRecord(JSON.parse(Buffer.concat(parts, size).toString("utf8")));
        parts = [];
        size = 0;
        if (!value) throw new Error("Expected a JSON object frame");
        receive(value);
        start = end + 1;
      }
    } catch (error) { invalid(error); }
  });
}

export async function sendJsonl(stream: Writable, value: RecordObject, maxBytes: number): Promise<void> {
  const line = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(line) - 1 > maxBytes) throw new Error("JSONL frame exceeds size limit");
  return new Promise((resolve, reject) => stream.write(line, (error) => error ? reject(error) : resolve()));
}
