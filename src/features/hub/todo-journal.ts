import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { checkDirectory, readPrivateText, syncDirectory } from "../../core/workspace-storage.ts";
import { claimJournal } from "../workflow/journal-lock.ts";
import { entryIdSchema, todoIdSchema, todoRowSchema, todoStatusSchema, versionSchema } from "./contract.ts";
import { HubError } from "./client.ts";

// Only fields that may be sent to the paired Hub go into this private journal.
const target = z.object({ title: z.string(), description: z.string().nullable(), status: todoStatusSchema, dependsOnIds: z.array(todoIdSchema) });
const intent = z.object({ id: todoIdSchema, branch: z.string(), birth: entryIdSchema, localId: z.number().int().positive(), target: target.nullable() });
const operation = z.discriminatedUnion("kind", [z.object({ kind: z.literal("put"), id: todoIdSchema, write: target.extend({ expectedVersion: z.number().int().min(0).max(2147483646) }) }),
  z.object({ kind: z.literal("delete"), id: todoIdSchema, version: versionSchema })]);
const schema = z.object({ format: z.literal(1), origin: z.string(), agentId: entryIdSchema, session: z.string(), seen: z.array(entryIdSchema),
  work: z.array(intent), acknowledged: z.array(todoRowSchema), retired: z.array(todoIdSchema), pending: operation.nullable(),
  // Pre-1115 previews derived IDs from a credential. Only persist proved aliases, never the old namespace or bearer.
  aliases: z.array(z.object({ stable: todoIdSchema, existing: todoIdSchema })).default([]) });
export type MirrorState = z.output<typeof schema>;
export type Operation = z.output<typeof operation>;
const limit = 16 * 1024 * 1024;

/** The writer lease covers recovery as well as new requests. Rename+fsync publishes one complete checkpoint. */
export class TodoJournal {
  state: MirrorState;
  #file?: string;
  #dir?: string;
  #release?: () => void;
  #closed = false;
  constructor(origin: string, agentId: string, session: string, persistent: boolean) {
    this.state = { format: 1, origin, agentId, session, seen: [], work: [], acknowledged: [], retired: [], pending: null, aliases: [] };
    if (!persistent) return;
    const dir = this.#dir = join(getAgentDir(), "factorio-hub");
    mkdirSync(dir, { recursive: true, mode: 0o700 }); checkDirectory(dir, true);
    const hash = createHash("sha256").update(JSON.stringify([origin, agentId, session])).digest("hex");
    const file = this.#file = join(dir, `${hash}.json`);
    try { this.#release = claimJournal(file); }
    catch { throw new HubError(0, false, "The private Hub Todo journal is locked or unavailable. Close any other copy of this Pi session before pairing."); }
    try {
      const stored = schema.parse(JSON.parse(readPrivateText(file, limit)));
      if (stored.origin !== origin || stored.agentId !== agentId || stored.session !== session) throw new Error();
      this.state = stored;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") { this.close(); throw new HubError(0, false, "The Hub Todo journal is invalid. No pending change was sent."); }
    }
  }
  save(): void {
    if (this.#closed) throw new Error("Closed Hub journal");
    if (!this.#file) return;
    const text = JSON.stringify(this.state);
    if (Buffer.byteLength(text) > limit) throw new HubError(0, false, "The private Hub Todo journal is full. No new change was sent.");
    const temp = `${this.#file}.${randomUUID()}.tmp`;
    const fd = openSync(temp, "wx", 0o600);
    try {
      try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, this.#file); syncDirectory(this.#dir!);
    } finally { try { unlinkSync(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
  }
  close(): void { this.#closed = true; this.#release?.(); this.#release = undefined; }
}
