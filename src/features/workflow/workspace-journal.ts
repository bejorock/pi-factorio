import { appendFileSync, closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { checkDirectory, childRecording, readPrivateText, recentRunDirectories, syncDirectory, workspaceRunId, workspaceRuns } from "../../core/workspace-storage.ts";

const maxJournalBytes = 32 * 1024 * 1024;

export function workflowRunDirectory(cwd: string, id: string, create: boolean): string {
  if (!workspaceRunId.test(id)) throw new Error("Invalid workflow run ID.");
  const root = workspaceRuns(cwd, "workflows", create);
  const directory = join(root, id);
  if (create) {
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, "journal.jsonl"), "", { mode: 0o600, flag: "wx" });
    syncDirectory(directory);
    syncDirectory(root);
  }
  checkDirectory(directory, true);
  return directory;
}

export function workflowRecording(directory: string, key?: string) {
  return childRecording(directory).child!(key);
}

export function appendWorkspaceRecord(directory: string, entry: object) {
  const path = join(directory, "journal.jsonl");
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    const line = `${JSON.stringify(entry)}\n`;
    const uid = process.getuid?.();
    if (!stat.isFile() || stat.nlink !== 1 || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0))) {
      throw new Error("Invalid private workflow journal.");
    }
    if (stat.size + Buffer.byteLength(line) > maxJournalBytes) throw new Error("Workflow journal size limit reached.");
    appendFileSync(fd, line);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export function readWorkspaceRecords(directory: string, strict = false): unknown[] {
  const source = readPrivateText(join(directory, "journal.jsonl"), maxJournalBytes);
  if (strict && source && !source.endsWith("\n")) throw new Error("The workspace workflow journal has an incomplete record.");
  const complete = source.slice(0, source.lastIndexOf("\n") + 1);
  return complete.split("\n").slice(0, -1).map((line) => JSON.parse(line));
}

export function recentWorkspaceRecords(cwd: string, limit: number): { id: string; records: unknown[] }[] {
  try {
    return recentRunDirectories(workspaceRuns(cwd, "workflows"), limit).flatMap((directory) => {
      try {
        checkDirectory(directory, true);
        return [{ id: basename(directory), records: readWorkspaceRecords(directory) }];
      } catch { return []; }
    });
  } catch { return []; }
}
