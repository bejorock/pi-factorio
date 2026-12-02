import { lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { asRecord } from "./jsonl.ts";
import { checkDirectory, readPrivateText } from "./workspace-storage.ts";

export const childTranscriptDirectory = /^child-[0-9a-f-]{36}(?:--([0-9a-f]{64}))?$/;
const attemptFilename = /^(?:[1-9]|1[0-2])\.jsonl$/;
const maxFiles = 4096;
const maxBytes = 16 * 1024 * 1024;
const maxMessages = 160;
const maxText = 32_768;

export type TranscriptFile = { label: string; path: string; directories: readonly string[] };
export type TranscriptMessage = { role: "User" | "Assistant" | "Tool call" | "Tool result"; text: string };

/** List only Factorio-owned numeric attempt files; never follow directory symlinks. */
export function listChildTranscripts(root: string, options: { agentKeys?: ReadonlyMap<string, string>; agent?: string } = {}): TranscriptFile[] {
  const files: (TranscriptFile & { order: number })[] = [];
  let remaining = maxFiles;
  let unlabelled = 0;
  function visit(directories: string[], label: string, depth: number) {
    if (!remaining) return;
    const directory = directories.at(-1)!;
    checkDirectory(directory, true);
    const stream = opendirSync(directory);
    try {
      for (let item; remaining && (item = stream.readSync());) {
        remaining--;
        const path = join(directory, item.name);
        if (item.isFile() && attemptFilename.test(item.name) && (depth > 0 || options.agentKeys === undefined)) {
          const info = lstatSync(path, { throwIfNoEntry: false });
          if (!info?.isFile() || !info.size) continue;
          files.push({ path, directories, order: info.mtimeMs, label: `${label ? `${label} · ` : ""}Session ${item.name.split(".")[0]}` });
          continue;
        }
        const match = childTranscriptDirectory.exec(item.name);
        if (!item.isDirectory() || depth >= 2 || !match) continue;
        const agent = depth === 0 && match[1] ? options.agentKeys?.get(match[1]) : undefined;
        if (depth === 0 && options.agent !== undefined && agent !== options.agent) continue;
        const childLabel = depth === 0 ? agent ?? `Child ${++unlabelled}` : `${label} · Nested ${item.name.slice(6, 14)}`;
        try { visit([...directories, path], childLabel, depth + 1); } catch { /* Inaccessible or removed child. */ }
      }
    } finally { stream.closeSync(); }
  }
  visit([root], "", 0);
  return files.sort((a, b) => b.order - a.order || a.path.localeCompare(b.path));
}

/** Local-only view of the last recorded branch. Never executes or continues a session. */
export function readTranscript(file: TranscriptFile): TranscriptMessage[] {
  for (const dir of file.directories) checkDirectory(dir, true);
  const input = readPrivateText(file.path, maxBytes);
  // An active or interrupted child may leave an incomplete final line.
  const lines = input.slice(0, input.lastIndexOf("\n") + 1).split("\n");
  const header = asRecord(JSON.parse(lines[0] || "null"));
  if (header?.type !== "session") return [];
  const byId = new Map<string, Record<string, unknown>>();
  let last: string | undefined;
  for (let index = 1; index < lines.length - 1; index++) {
    const row = asRecord(JSON.parse(lines[index]));
    if (typeof row?.id !== "string" || byId.has(row.id)) return [];
    byId.set(last = row.id, row);
  }
  const recent: TranscriptMessage[] = [];
  const seen = new Set<string>();
  let remaining = maxText;
  function add(role: TranscriptMessage["role"], content: unknown) {
    if (typeof content !== "string" || !content || !remaining || recent.length >= maxMessages) return;
    const limit = Math.min(2_048, remaining);
    const text = content.length > limit ? `${content.slice(0, limit)}…` : content;
    remaining -= Math.min(limit, content.length);
    recent.push({ role, text });
  }
  for (let id = last; id && !seen.has(id) && remaining && recent.length < maxMessages;) {
    seen.add(id);
    const row = byId.get(id);
    if (!row) break;
    const message = row.type === "message" ? asRecord(row.message) : undefined;
    const role = message?.role === "assistant" ? "Assistant" : message?.role === "user" ? "User" : message?.role === "toolResult" ? "Tool result" : undefined;
    if (role && message) {
      if (typeof message.content === "string") add(role, message.content);
      else if (Array.isArray(message.content)) for (let i = message.content.length - 1; i >= 0; i--) {
        if (!remaining || recent.length >= maxMessages) break;
        const block = asRecord(message.content[i]);
        if (block?.type === "text") add(role, block.text);
        else if (role === "Assistant" && block?.type === "toolCall") add("Tool call", block.name);
      }
      if (role === "Tool result") add("Tool result", message.toolName);
    }
    id = typeof row.parentId === "string" ? row.parentId : undefined;
  }
  return recent.reverse();
}