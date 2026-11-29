import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";

export const WORKFLOW_NAME = "^[a-z0-9][a-z0-9_-]{0,63}$";
const validName = new RegExp(WORKFLOW_NAME);
export const MAX_SOURCE_BYTES = 256 * 1024;
const directoryParts = [".pi", "extensions", "pi-factorio", "workflows"] as const;
export const WORKFLOW_DIRECTORY = directoryParts.join("/");

export function workflowDirectories(root: string): string[] {
  return directoryParts.map((_, index) => join(root, ...directoryParts.slice(0, index + 1)));
}

export async function checkWorkflowDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) {
    throw new Error("Saved workflow directories must be real directories, not symbolic links.");
  }
}

export function workflowPath(name: string): string {
  if (typeof name !== "string" || !validName.test(name)) {
    throw new Error("Invalid workflow name: use 1–64 lowercase letters, digits, hyphens or underscores, starting with a letter or digit.");
  }
  return `${WORKFLOW_DIRECTORY}/${name}.js`;
}

/** Read a bounded, regular file snapshot without following symlink entries. */
export async function readSavedWorkflow(cwd: string, name: string): Promise<{ path: string; source: string }> {
  const relativePath = workflowPath(name);
  try {
    const root = await realpath(cwd);
    const directories = workflowDirectories(root);
    for (const directory of directories) await checkWorkflowDirectory(directory);
    const dir = directories.at(-1)!;
    const path = join(dir, `${name}.js`);
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) throw new Error("Saved workflows cannot be symbolic links.");
    if (!entry.isFile()) throw new Error("Saved workflow must be a regular file.");

    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino || await realpath(dir) !== dir) {
        throw new Error("Saved workflow location changed while opening it.");
      }
      if (opened.size > MAX_SOURCE_BYTES) throw new Error("Saved workflow is too large (256 KiB maximum).");
      const buffer = Buffer.alloc(MAX_SOURCE_BYTES + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > MAX_SOURCE_BYTES) throw new Error("Saved workflow is too large (256 KiB maximum).");
      const final = await file.stat();
      if (final.size !== size || final.mtimeMs !== opened.mtimeMs || final.ctimeMs !== opened.ctimeMs) {
        throw new Error("Saved workflow changed while reading it. Try again after reviewing the file.");
      }
      return { path: relativePath, source: new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)) };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(`Saved workflow not found: ${relativePath}.`);
    }
    throw error;
  }
}

/** Publish complete bytes atomically and never replace an existing file or link. */
export async function saveWorkflowSource(cwd: string, name: string, source: string, signal: AbortSignal): Promise<string> {
  const relativePath = workflowPath(name);
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) throw new Error("Saved workflow is too large (256 KiB maximum).");
  signal.throwIfAborted();
  const root = await realpath(cwd);
  const directories = workflowDirectories(root);
  const dir = directories.at(-1)!;
  for (const path of directories) {
    signal.throwIfAborted();
    try { await mkdir(path); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
    await checkWorkflowDirectory(path);
  }
  const temp = join(dir, `.draft-${randomUUID()}.tmp`);
  signal.throwIfAborted();
  const file = await open(temp, "wx", 0o600);
  try {
    try { await file.writeFile(source, "utf8"); await file.sync(); }
    finally { await file.close(); }
    for (const directory of directories) await checkWorkflowDirectory(directory);
    signal.throwIfAborted();
    try { await link(temp, join(dir, `${name}.js`)); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new Error(`Workflow already exists: ${relativePath}. Nothing was overwritten.`);
      throw error;
    }
    return relativePath;
  } finally { await unlink(temp).catch(() => {}); }
}
