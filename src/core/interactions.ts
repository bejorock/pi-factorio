import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const version = 1;
const maxRecordBytes = 8_192;
const maxRequests = 1_024;
const noFollow = constants.O_NOFOLLOW ?? 0;
export const interactionId = (value: unknown): value is string => typeof value === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

export type InteractionReceipt = Readonly<{ version: 1; requestId: string; submissionId: string }>;
export type InteractionReply = { status: "accepted"; receipt: InteractionReceipt }
  | { status: "invalid" | "conflict" | "closed" | "unavailable" };
export type InteractionStatus = { state: "accepted"; receipt: InteractionReceipt }
  | { state: "open" | "inactive" | "cancelled" | "failed" | "not_found" | "unavailable" };

type Terminal = { state: "accepted"; submissionId: string; digest: string; value: unknown } | { state: "cancelled" | "failed" };
const owner = (stat: { uid: number; mode: number }) => stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
const code = (error: unknown, name: string) => (error as NodeJS.ErrnoException)?.code === name;
const digest = (json: string) => createHash("sha256").update(json).digest("hex");
const receipt = (requestId: string, submissionId: string): InteractionReceipt => Object.freeze({ version, requestId, submissionId });

/** Immutable intent and terminal records. No process may adopt an intent as a live request. */
export function interactionStore(sessionFile: string, sessionId: string, kind: string) {
  const directory = `${sessionFile}.factorio-interactions`;
  const syncDirectory = (path: string) => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | noFollow);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  };
  function directoryExists(create: boolean): boolean {
    if (create) {
      try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (!code(error, "EEXIST")) throw error; }
    }
    let info;
    try { info = lstatSync(directory); } catch (error) { if (code(error, "ENOENT") && !create) return false; throw error; }
    if (!info.isDirectory() || !owner(info)) throw new Error("Invalid interaction directory");
    if (create) syncDirectory(dirname(directory));
    return true;
  }
  const filename = (id: string, suffix: string) => join(directory, `${id}.${suffix}.json`);
  function write(id: string, suffix: string, record: object) {
    if (!interactionId(id)) throw new Error("Invalid interaction ID");
    const json = JSON.stringify({ version, sessionId, kind, requestId: id, ...record });
    if (Buffer.byteLength(json) > maxRecordBytes) throw new Error("Interaction record limit reached");
    const temp = join(directory, `.${randomUUID()}.tmp`);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
    try {
      try { writeFileSync(fd, json); fsyncSync(fd); } finally { closeSync(fd); }
      linkSync(temp, filename(id, suffix));
    } finally {
      try { unlinkSync(temp); } catch { /* abandoned private files are never read as receipts */ }
    }
    syncDirectory(directory);
  }
  function read(id: string, suffix: string): Record<string, unknown> | undefined {
    let fd;
    try { fd = openSync(filename(id, suffix), constants.O_RDONLY | constants.O_NONBLOCK | noFollow); }
    catch (error) { if (code(error, "ENOENT")) return undefined; throw error; }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || !owner(info) || info.size > maxRecordBytes) throw new Error("Invalid interaction record");
      // Bound the read even if a non-cooperating writer changes the file.
      const bytes = Buffer.alloc(maxRecordBytes + 1);
      let used = 0;
      while (used < bytes.length) {
        const count = readSync(fd, bytes, used, bytes.length - used, null);
        if (!count) break;
        used += count;
      }
      if (used > maxRecordBytes) throw new Error("Invalid interaction record size");
      const record = JSON.parse(bytes.toString("utf8", 0, used));
      if (record?.version !== version || record.sessionId !== sessionId || record.kind !== kind || record.requestId !== id) throw new Error("Invalid interaction record");
      return record;
    } finally { closeSync(fd); }
  }
  function inspect(id: string): Terminal | "inactive" | "not_found" {
    if (!interactionId(id) || !directoryExists(false)) return "not_found";
    const intent = read(id, "open");
    if (!intent) return "not_found";
    if (intent.state !== "open") throw new Error("Invalid interaction intent");
    const terminal = read(id, "closed");
    if (!terminal) return "inactive";
    // A different process can see a link before its writer syncs the directory.
    syncDirectory(directory);
    if (terminal.state === "cancelled" || terminal.state === "failed") return { state: terminal.state };
    if (terminal.state === "accepted" && interactionId(terminal.submissionId) && typeof terminal.digest === "string"
      && terminal.digest === digest(JSON.stringify(terminal.value))) {
      return { state: "accepted", submissionId: terminal.submissionId, digest: terminal.digest, value: terminal.value };
    }
    throw new Error("Invalid interaction receipt");
  }
  return {
    begin(id: string) {
      if (!interactionId(id)) throw new Error("Invalid interaction ID");
      directoryExists(true);
      const dir = opendirSync(directory);
      try {
        let count = 0, intents = 0;
        for (let entry; (entry = dir.readSync());) {
          if (++count >= maxRequests * 2 || (entry.name.endsWith(".open.json") && ++intents >= maxRequests)) {
            throw new Error("Interaction directory limit reached");
          }
        }
      } finally { dir.closeSync(); }
      write(id, "open", { state: "open" });
    },
    finish(id: string, terminal: Terminal) {
      if (!directoryExists(false) || !interactionId(id) || read(id, "open")?.state !== "open") throw new Error("Missing interaction intent");
      write(id, "closed", terminal);
    },
    status(id: string): InteractionStatus {
      try {
        const record = inspect(id);
        if (typeof record === "string") return { state: record };
        return record.state === "accepted" ? { state: "accepted", receipt: receipt(id, record.submissionId) } : { state: record.state };
      } catch { return { state: "unavailable" }; }
    },
    retry(id: string, submissionId: string, json: string): InteractionReply {
      try {
        const record = inspect(id);
        if (typeof record === "string" || record.state !== "accepted") return { status: "closed" };
        if (record.submissionId !== submissionId || record.digest !== digest(json)) return { status: "conflict" };
        return { status: "accepted", receipt: receipt(id, submissionId) };
      } catch { return { status: "unavailable" }; }
    },
  };
}

/** Validation and presentation belong to the tool; durability and first-writer semantics do not. */
export function beginInteraction<T>(store: ReturnType<typeof interactionStore>, id: string) {
  store.begin(id);
  let state: "open" | "accepted" | "cancelled" | "failed" | "unavailable" = "open";
  let value: T | undefined;
  return {
    get state() { return state; },
    get value() { return value; },
    submit(submissionId: string, json: string, next: T): InteractionReply {
      if (!interactionId(submissionId)) return { status: "invalid" };
      if (state === "unavailable") return { status: "unavailable" };
      if (state !== "open") return store.retry(id, submissionId, json);
      try {
        store.finish(id, { state: "accepted", submissionId, digest: digest(json), value: JSON.parse(json) });
        value = next;
        state = "accepted";
        return { status: "accepted", receipt: receipt(id, submissionId) };
      } catch {
        // Never overwrite a possibly committed decision, or report success before it is durable.
        state = "unavailable";
        return { status: "unavailable" };
      }
    },
    close(next: "cancelled" | "failed") {
      if (state !== "open") return;
      try { store.finish(id, { state: next }); state = next; }
      catch { state = "unavailable"; }
    },
  };
}