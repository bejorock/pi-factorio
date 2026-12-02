import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const workspaceRunId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const workspaceRoot = (cwd: string) => join(cwd, ".pi", "extensions", "pi-factorio");

export function syncDirectory(path: string) {
  if (process.platform !== "linux") return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function checkDirectory(path: string, privateMode = false) {
  const stat = lstatSync(path);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && (stat.uid !== uid || (stat.mode & (privateMode ? 0o077 : 0o022)) !== 0))) {
    throw new Error("Factorio storage requires real, owner-controlled directories.");
  }
}

export function workspaceRuns(cwd: string, kind: "subagents" | "workflows", create = false): string {
  let path = resolve(cwd);
  for (const [index, part] of [".pi", "extensions", "pi-factorio", "runs", kind].entries()) {
    const parent = path;
    path = join(parent, part);
    if (create) try { mkdirSync(path, { mode: 0o700 }); syncDirectory(parent); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    checkDirectory(path, index >= 3);
  }
  return path;
}

export function recentRunDirectories(root: string, limit: number): string[] {
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && workspaceRunId.test(entry.name))
    .map(({ name }) => ({ path: join(root, name), at: lstatSync(join(root, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.at - a.at || a.path.localeCompare(b.path)).slice(0, limit).map(({ path }) => path);
}

export type Recording = { attempt(): string; child?(key?: string): Recording; persistent?: true };
export const recordingKey = (key: string) => createHash("sha256").update(key).digest("hex");

// A workflow's explicit Pi subagent activity runs through normal tool dispatch.
// Carry its storage owner privately, not as a model-supplied parameter.
export const workflowChildStorage = new AsyncLocalStorage<{
  id?: string;
  recording?: () => Recording | undefined;
  onProgress?: (rows: readonly import("./tool-cards.ts").ToolCardRow[]) => void;
}>();

export function childRecording(directory: string, source = ""): Recording {
  checkDirectory(directory, true);
  let attempt = 0;
  return { attempt() {
    if (++attempt > 12) throw new Error("Child transcript attempt limit reached.");
    const path = join(directory, `${attempt}.jsonl`);
    writeFileSync(path, source, { mode: 0o600, flag: "wx" });
    syncDirectory(directory);
    return path;
  }, child(key?: string) {
    const path = join(directory, `child-${randomUUID()}${key === undefined ? "" : `--${recordingKey(key)}`}`);
    mkdirSync(path, { mode: 0o700 });
    syncDirectory(directory);
    return childRecording(path);
  } };
}

export function readPrivateText(path: string, maxBytes: number) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    const uid = process.getuid?.();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0))) {
      throw new Error("Invalid Factorio private record.");
    }
    const data = Buffer.allocUnsafe(stat.size + 1);
    let total = 0;
    while (total < data.length) {
      const size = readSync(fd, data, total, data.length - total, null);
      if (!size) break;
      total += size;
    }
    if (total !== stat.size) throw new Error("Factorio record changed while reading.");
    return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, total));
  } finally { closeSync(fd); }
}
