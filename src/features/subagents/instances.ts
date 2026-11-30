import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { TOOL_NAME } from "../../core/tool-bridge.ts";
import { asRecord } from "../../core/jsonl.ts";
import { checkDirectory, readPrivateText, syncDirectory, workspaceRunId, workspaceRuns, type Recording } from "../../core/workspace-storage.ts";

export const instanceName = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ticketName = /^\d{16}-[a-f0-9-]{36}\.ticket$/;
const digest = /^[a-f0-9]{64}$/;
const maxTranscriptBytes = 16 * 1024 * 1024;
const flock = process.platform === "linux" ? ["/usr/bin/flock", "/bin/flock"].find(existsSync) : undefined;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

function mkdir(path: string, parent: string) {
  try { mkdirSync(path, { mode: 0o700 }); syncDirectory(parent); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  checkDirectory(path, true);
}

// The descriptor stays open in the caller, not the helper process. Never remove
// the stable publication lock; tickets have unique names and are never reused.
function tryLock(path: string, create = false): number | undefined {
  if (!flock) throw new Error("Named subagent instances require Linux with util-linux flock.");
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK | (create ? constants.O_CREAT : 0), 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.nlink !== 1) throw new Error("Invalid named subagent queue lock.");
    const result = spawnSync(flock, ["-n", "-E", "75", "3"], { stdio: ["ignore", "ignore", "ignore", fd], timeout: 2_000 });
    if (result.status === 0) return fd;
    if (result.status !== 75) throw new Error("Could not lock the named subagent queue safely.");
  } catch (error) { closeSync(fd); throw error; }
  closeSync(fd);
}

type InstanceProfile = { agent: string; cwd: string; profile: string };
type Revision = { id: string; sha256: string };
type State = InstanceProfile & { last?: Revision; pending?: string };

function readState(path: string): State | undefined {
  let raw: string;
  try { raw = readPrivateText(path, 16 * 1024); }
  catch (error) { if (missing(error)) return; throw error; }
  const state = asRecord(JSON.parse(raw));
  const last = asRecord(state?.last);
  if (!state || typeof state.agent !== "string" || typeof state.cwd !== "string"
    || typeof state.profile !== "string" || !digest.test(state.profile)
    || (state.pending !== undefined && (typeof state.pending !== "string" || !workspaceRunId.test(state.pending)))
    || (state.last !== undefined && (typeof last?.id !== "string" || !last.id || typeof last.sha256 !== "string" || !digest.test(last.sha256)))) {
    throw new Error("Invalid named subagent instance state.");
  }
  return state as State;
}

export type InstanceSummary = { instance: string; agent: string; cwd: string };

/** Read index metadata only: do not open transcripts, acquire locks, or create storage. */
export function listSubagentInstances(cwd: string, after = ""): { instances: InstanceSummary[]; nextAfter?: string } {
  if (after !== "" && !instanceName.test(after)) throw new Error("Invalid named subagent instance cursor.");
  let root: string;
  let names: string[];
  try {
    root = join(workspaceRuns(cwd, "subagents"), "instances");
    checkDirectory(root, true);
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && instanceName.test(entry.name) && entry.name > after)
      .map(({ name }) => name).sort();
  } catch (error) {
    if (missing(error)) return { instances: [] };
    throw new Error("Cannot read named subagent instances in this workspace.");
  }
  const instances: InstanceSummary[] = [];
  for (const instance of names) {
    const directory = join(root, instance);
    try {
      checkDirectory(directory, true);
      const state = readState(join(directory, "state.json"));
      if (!state || !TOOL_NAME.test(state.agent) || !state.cwd || state.cwd.length > 4096) continue;
      const session = lstatSync(join(directory, "session.jsonl"));
      const uid = process.getuid?.();
      if (!session.isFile() || session.nlink !== 1 || session.size === 0 ||
          (uid !== undefined && (session.uid !== uid || (session.mode & 0o077) !== 0))) continue;
      if (instances.length === 50) return { instances, nextAfter: instances.at(-1)!.instance };
      instances.push({ instance, agent: state.agent, cwd: state.cwd });
    } catch { /* Skip missing, malformed, or inaccessible instance records. */ }
  }
  return { instances };
}

function writeState(directory: string, path: string, state: State) {
  const temp = join(directory, `.state-${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(state)); fsyncSync(fd); }
  finally { closeSync(fd); }
  renameSync(temp, path);
  syncDirectory(directory);
}

function readRevision(path: string, cwd: string) {
  const text = readPrivateText(path, maxTranscriptBytes);
  if (!text) return undefined;
  const records = parseSessionEntries(text);
  const header = records[0];
  if (!text.endsWith("\n") || records.length !== text.split("\n").length - 1 || header?.type !== "session" || header.cwd !== cwd || !header.id) {
    throw new Error("The named subagent’s Pi transcript is incomplete or invalid.");
  }
  return { text, revision: { id: header.id, sha256: hash(text) } };
}

export type InstanceTicket = { ready(): boolean; open(profile: InstanceProfile): InstanceSession; close(): void };
export type InstanceSession = {
  fresh: boolean;
  begin(historyId: string, children: Recording): Recording;
  capture(): string | undefined;
  commit(): void;
};

/** Save the per-task snapshot under its run owner before advancing the live instance. */
export function settleInstanceRecording(instance: InstanceSession, recording: Recording): void {
  const source = instance.capture();
  if (source !== undefined) {
    const path = recording.attempt();
    const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { writeFileSync(fd, source); fsyncSync(fd); }
    finally { closeSync(fd); }
  }
  instance.commit();
}

export async function queueInstance(cwd: string, name: string, signal: AbortSignal): Promise<InstanceTicket> {
  if (!instanceName.test(name)) throw new Error("Invalid named subagent instance.");
  signal.throwIfAborted();
  const root = workspaceRuns(cwd, "subagents", true);
  const instances = join(root, "instances");
  mkdir(instances, root);
  const directory = join(instances, name);
  mkdir(directory, instances);
  const queue = join(directory, "queue");
  mkdir(queue, directory);
  const list = () => readdirSync(queue).filter((file) => ticketName.test(file)).sort();
  const guard = join(directory, "queue.lock");
  let gate: number | undefined;
  while ((gate = tryLock(guard, true)) === undefined) await delay(50, undefined, { signal });
  let file: string, path: string, fd: number;
  try {
    const newest = list().at(-1);
    const sequence = BigInt(newest?.slice(0, 16) ?? "0") + 1n;
    if (sequence > 9_999_999_999_999_999n) throw new Error("Named subagent queue is full.");
    const nonce = randomUUID();
    file = `${sequence.toString().padStart(16, "0")}-${nonce}.ticket`;
    path = join(queue, file);
    // Publish only once the liveness lock is held, so a waiting caller never
    // mistakes a ticket in the middle of creation for an abandoned ticket.
    const temp = join(queue, `.${nonce}.tmp`);
    const lock = tryLock(temp, true);
    if (lock === undefined) throw new Error("Could not create named subagent ticket.");
    fd = lock;
    try { renameSync(temp, path); }
    catch (error) { closeSync(fd); throw error; }
  } finally { closeSync(gate); }
  let closed = false;
  let admitted = false;
  return {
    ready() {
      if (closed) return false;
      for (const head of list()) {
        if (head === file) return admitted = true;
        const other = join(queue, head);
        let abandoned: number | undefined;
        try { abandoned = tryLock(other); }
        catch (error) { if (missing(error)) continue; throw error; }
        if (abandoned === undefined) return false;
        try { unlinkSync(other); }
        catch (error) { if (!missing(error)) throw error; }
        finally { closeSync(abandoned); }
      }
      throw new Error("The named subagent’s queue ticket disappeared.");
    },
    open(profile) {
      if (!admitted || closed) throw new Error("Named subagent has not reached the front of the queue.");
      const statePath = join(directory, "state.json");
      const session = join(directory, "session.jsonl");
      const prior = readState(statePath);
      if (prior && (prior.agent !== profile.agent || prior.cwd !== profile.cwd || prior.profile !== profile.profile)) {
        throw new Error(`Instance ${name} is bound to different agent settings or a different working directory. Use the original settings or another name.`);
      }
      let existing: ReturnType<typeof readRevision>;
      try { existing = readRevision(session, profile.cwd); }
      catch (error) { if (!missing(error)) throw error; }
      // A deliberate new task may continue a structurally valid interrupted
      // transcript. Do not mistake that for confirming the old task's result.
      if (prior?.last && existing?.revision.id !== prior.last.id ||
          !prior?.pending && existing?.revision.sha256 !== prior?.last?.sha256) {
        throw new Error(`Instance ${name}’s Pi transcript has changed since its last recorded task.`);
      }
      let pending: string | undefined;
      let attempted = false;
      let captured: ReturnType<typeof readRevision>;
      return {
        fresh: !existing,
        begin(historyId, children) {
          if (pending) throw new Error("Named subagent task already started.");
          writeState(directory, statePath, { ...profile, last: prior?.last, pending: historyId });
          pending = historyId;
          // The runner may select a configured fallback after a clean failure
          // before tools run. Reopen the same Pi session for that candidate.
          return { persistent: true, child: children.child, attempt() {
            attempted = true;
            if (!lstatSync(session, { throwIfNoEntry: false })) {
              writeFileSync(session, "", { mode: 0o600, flag: "wx" });
              syncDirectory(directory);
            }
            return session;
          } };
        },
        capture() {
          if (!attempted) return;
          captured = readRevision(session, profile.cwd);
          if (existing && captured?.revision.id !== existing.revision.id) throw new Error("Pi did not preserve the named subagent session ID.");
          if (captured) {
            const file = openSync(session, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            try { fsyncSync(file); } finally { closeSync(file); }
          }
          return captured?.text;
        },
        commit() {
          if (!pending) throw new Error("Named subagent task was not started.");
          writeState(directory, statePath, { ...profile, last: captured?.revision ?? prior?.last });
        },
      };
    },
    close() {
      if (closed) return;
      closed = true;
      try { unlinkSync(path); } catch (error) { if (!missing(error)) throw error; }
      finally { closeSync(fd); }
    },
  };
}
