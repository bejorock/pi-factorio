import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { checkDirectory, childRecording, readPrivateText, recentRunDirectories, syncDirectory, workspaceRunId, workspaceRuns, type Recording } from "../../core/workspace-storage.ts";
import { parseSessionEntries, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { asRecord } from "../../core/jsonl.ts";
import { instanceName } from "./instances.ts";
import { validRunModel, type RunOptions, type RunResult } from "./runner.ts";

const entryType = "factorio.subagent.v1";
const idPattern = workspaceRunId;
const digestPattern = /^[0-9a-f]{64}$/;
const maxTranscriptBytes = 16 * 1024 * 1024;
const attemptLimit = 12;
type Context = Pick<ExtensionContext, "sessionManager"> & Partial<Pick<ExtensionContext, "cwd">>;
type Entry = { id: string; session: string; agent: string; cwd: string; profile: string; pure: boolean; ownerPid: number; continuationOf?: string; instance?: string };
type Result = { status: RunResult["status"]; attempt: number; transcript?: string; model?: string };
export type SubagentHistoryRow = { id: string; agent: string; continuationOf?: string; instance?: string; instanceSession?: string; status: string; model?: string; directory?: string };
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export function profileIdentity({ task: _task, parentContext: _context, ...options }: Omit<RunOptions, "parentTools" | "signal">, tools: unknown, delegation: unknown, supervised: boolean, callerCwd: string) {
  return hash(JSON.stringify({ version: 1, options, tools, delegation, supervised, callerCwd }));
}

function fsync(path: string) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

const secureDirectory = (path: string) => checkDirectory(path, true);

function readBounded(path: string, maxBytes: number) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes || stat.nlink !== 1) throw new Error("Invalid subagent history file.");
    const data = Buffer.allocUnsafe(stat.size + 1);
    let total = 0;
    while (total < data.length) {
      const size = readSync(fd, data, total, data.length - total, null);
      if (!size) break;
      total += size;
    }
    if (total !== stat.size) throw new Error("Subagent history file changed while reading.");
    return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, total));
  } finally { closeSync(fd); }
}

function entries(ctx: Context): Entry[] {
  const mgr = ctx.sessionManager;
  const items: Entry[] = [];
  for (const entry of mgr?.getBranch() ?? []) {
    if (entry.type !== "custom" || entry.customType !== entryType) continue;
    const data = asRecord(entry.data);
    if (!data || data.session !== mgr.getSessionId() || typeof data.id !== "string" || !idPattern.test(data.id)
      || typeof data.agent !== "string" || typeof data.cwd !== "string" || typeof data.profile !== "string"
      || !digestPattern.test(data.profile) || typeof data.pure !== "boolean" || typeof data.ownerPid !== "number"
      || !Number.isInteger(data.ownerPid) || data.ownerPid <= 0 || data.ownerPid > 0x7fffffff
      || (data.continuationOf !== undefined && (typeof data.continuationOf !== "string" || !idPattern.test(data.continuationOf)))) continue;
    items.push(data as Entry);
  }
  return items;
}

function directory(ctx: Context, id: string) {
  const file = ctx.sessionManager?.getSessionFile();
  if (!file) throw new Error("Standalone history requires a saved Pi session.");
  const root = `${file}.factorio-subagents`;
  return { file, root, dir: join(root, id) };
}

const attemptPath = (dir: string, attempt: number) => join(dir, `${attempt}.jsonl`);
function readResult(dir: string): Result | undefined {
  const path = join(dir, "result.json");
  if (!existsSync(path)) return;
  const result = asRecord(JSON.parse(readBounded(path, 1024)));
  if (!result || !["completed", "failed", "cancelled", "unknown"].includes(String(result.status)) || !Number.isInteger(result.attempt)
    || (result.attempt as number) < 0 || (result.attempt as number) > attemptLimit
    || (result.transcript !== undefined && (typeof result.transcript !== "string" || !digestPattern.test(result.transcript)))) {
    throw new Error("Invalid subagent history result.");
  }
  return result as Result;
}

function transcript(path: string, cwd: string, completed: boolean) {
  const original = readBounded(path, maxTranscriptBytes);
  const source = original.endsWith("\n") ? original : original.slice(0, original.lastIndexOf("\n") + 1);
  const records = parseSessionEntries(source);
  if (!records.length || records[0].type !== "session" || records[0].cwd !== cwd
    || records.length !== source.split("\n").length - 1) throw new Error("The recorded Pi transcript is incomplete or invalid.");
  const messages = records.filter((record) => record.type === "message").map((record) => record.message);
  if (!messages.some(({ role }) => role === "user") || (completed && messages.at(-1)?.role !== "assistant")) throw new Error("No usable Pi transcript was recorded.");
  return source;
}

function workspaceEntry(dir: string): Entry {
  checkDirectory(dir, true);
  const data = asRecord(JSON.parse(readPrivateText(join(dir, "intent.json"), 16 * 1024)));
  if (!data || data.id !== basename(dir) || typeof data.agent !== "string" || typeof data.cwd !== "string" || typeof data.profile !== "string"
    || !digestPattern.test(data.profile) || typeof data.pure !== "boolean" || typeof data.ownerPid !== "number"
    || !Number.isInteger(data.ownerPid) || data.ownerPid <= 0 || data.ownerPid > 0x7fffffff
    || (data.instance !== undefined && (typeof data.instance !== "string" || !instanceName.test(data.instance)))) throw new Error("Invalid subagent history intent.");
  return data as Entry;
}

export function listSubagentHistory(ctx: Context): SubagentHistoryRow[] {
  const local: SubagentHistoryRow[] = [];
  if (ctx.cwd) try {
    const root = workspaceRuns(ctx.cwd, "subagents");
    for (const dir of recentRunDirectories(root, 20)) try {
      const { id, agent, continuationOf, instance } = workspaceEntry(dir);
      const result = readResult(dir);
      local.push({ id, agent, continuationOf, ...(instance && { instance, instanceSession: `.pi/extensions/pi-factorio/runs/subagents/instances/${instance}/session.jsonl` }),
        status: result?.status ?? "unsettled", ...(validRunModel(result?.model) && { model: result.model }), directory: `.pi/extensions/pi-factorio/runs/subagents/${id}/` });
    } catch { /* Do not use malformed or inaccessible records. */ }
  } catch { /* No usable workspace records. */ }
  const legacy = entries(ctx).slice(-20).reverse().map(({ id, agent, continuationOf }) => {
    try {
      const { root, dir } = directory(ctx, id);
      secureDirectory(root);
      secureDirectory(dir);
      const result = readResult(dir);
      return { id, agent, continuationOf, status: result?.status ?? "unsettled" };
    } catch { return { id, agent, continuationOf, status: "unavailable" }; }
  });
  const known = new Set(local.map(({ id }) => id));
  return [...local, ...legacy.filter(({ id }) => !known.has(id))].slice(0, 20);
}

export function prepareContinuation(ctx: Context, id: string) {
  if (!idPattern.test(id)) throw new Error("Invalid subagent history ID.");
  let entry: Entry | undefined;
  let dir: string | undefined;
  if (ctx.cwd) try {
    dir = join(workspaceRuns(ctx.cwd, "subagents"), id);
    entry = workspaceEntry(dir);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (!entry || !dir) {
    entry = entries(ctx).find((record) => record.id === id);
    if (!entry) throw new Error("No matching recorded subagent in this workspace or on this Pi session branch.");
    const legacy = directory(ctx, id);
    dir = legacy.dir;
    secureDirectory(legacy.root);
    secureDirectory(dir);
  }
  const result = readResult(dir);
  if (result?.status === "unknown" || ((!entry.pure || entry.instance) && result?.status !== "completed")) {
    throw new Error("This subagent did not have a confirmed completion. Check its tool effects before starting new work.");
  }
  if (!result) {
    let ownerExited = false;
    try { process.kill(entry.ownerPid, 0); }
    catch (error) { ownerExited = (error as NodeJS.ErrnoException).code === "ESRCH"; }
    if (!ownerExited) throw new Error("The previous Pi process may still own this transcript. Close it before continuing.");
  }
  let attempt = result?.attempt ?? attemptLimit;
  if (!result) while (attempt > 0 && !existsSync(attemptPath(dir, attempt))) attempt--;
  if (!attempt || (result && !result.transcript)) throw new Error("No usable Pi transcript was recorded.");
  const source = transcript(attemptPath(dir, attempt), entry.cwd, result?.status === "completed");
  if (result && hash(source) !== result.transcript) throw new Error("The recorded Pi transcript changed after settlement.");
  return { entry, source };
}

export function startSubagentHistory(cwd: string,
  record: Pick<Entry, "agent" | "cwd" | "profile" | "pure" | "instance">, continuation?: ReturnType<typeof prepareContinuation>) {
  const id = randomUUID();
  const root = workspaceRuns(cwd, "subagents", true);
  const dir = join(root, id);
  mkdirSync(dir, { mode: 0o700 });
  const entry: Entry = { ...record, id, session: "workspace", ownerPid: process.pid, ...(continuation && { continuationOf: continuation.entry.id }) };
  const intent = join(dir, "intent.json");
  writeFileSync(intent, JSON.stringify(entry), { mode: 0o600, flag: "wx" });
  fsync(intent);
  syncDirectory(dir);
  syncDirectory(root);
  let attempt = 0;
  let settled = false;
  const files = childRecording(dir, continuation?.source);
  return {
    id,
    recording: { ...files, attempt() {
      if (settled) throw new Error("Subagent run already settled.");
      const path = files.attempt();
      attempt++;
      if (continuation) fsync(path);
      return path;
    } } satisfies Recording,
    settle(result: RunResult, snapshot?: string) {
      if (settled) return;
      settled = true;
      if (snapshot !== undefined) {
        if (attempt !== 0 || !entry.instance) throw new Error("Unexpected named subagent snapshot.");
        writeFileSync(attemptPath(dir, ++attempt), snapshot, { mode: 0o600, flag: "wx" });
      }
      let digest: string | undefined;
      if (attempt && result.status !== "unknown") {
        const path = attemptPath(dir, attempt);
        // An early error may leave only the header; retain the outcome but do not
        // advertise that transcript as a continuation source.
        let source: string | undefined;
        try { source = transcript(path, entry.cwd, result.status === "completed"); } catch { /* Not resumable. */ }
        if (source) { fsync(path); digest = hash(source); }
        else if (snapshot !== undefined && result.status === "completed") throw new Error("Named subagent completed without a usable transcript.");
      }
      const path = join(dir, "result.json");
      const temporary = `${path}.tmp`;
      writeFileSync(temporary, JSON.stringify({ status: result.status, attempt, ...(digest && { transcript: digest }),
        ...(validRunModel(result.model) && { model: result.model }) }), { mode: 0o600, flag: "wx" });
      fsync(temporary);
      renameSync(temporary, path);
      if (process.platform === "linux") fsync(dir);
    },
  };
}
