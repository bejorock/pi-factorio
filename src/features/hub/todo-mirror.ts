import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TodoState } from "../todos/state.ts";
import { HubError } from "./client.ts";
import { dependsOn, permits, satisfiesTodo, type HubTodo } from "./contract.ts";
import type { Pairing } from "./context.ts";
import { TodoJournal, type Operation } from "./todo-journal.ts";
import { Projection, type Branch, type Intent } from "./todo-projection.ts";

type Manager = ExtensionContext["sessionManager"];
const issue = (text: string) => new HubError(0, false, text);
const stale = () => issue("A Hub Todo changed independently or is no longer accessible. The pending ID and version were kept; no newer revision was overwritten.");

/** The journal is the authority for ownership and expected versions. A board listing is never a list of things to delete. */
export class TodoMirror {
  readonly #pairing: Pairing;
  readonly #manager: Manager;
  readonly #projection: Projection;
  readonly #journal: TodoJournal;
  readonly #remote: Map<string, HubTodo>;
  readonly #changed: () => void;
  #running?: Promise<void>;
  #problem?: string;
  #fatal = false;

  constructor(pairing: Pairing, manager: Manager, rows: readonly HubTodo[], changed: () => void) {
    this.#pairing = pairing; this.#manager = manager; this.#changed = changed;
    this.#remote = new Map(rows.map((r) => [r.id, r]));
    const { origin } = pairing.client, { agentId } = pairing.context;
    const previewLookup = pairing.client.previewLookup();
    this.#journal = new TodoJournal(origin, agentId, manager.getSessionId(), !!manager.getSessionFile());
    const state = this.#journal.state;
    this.#projection = new Projection(origin, agentId, (stable, owner, birth, local, preview) => {
      const known = state.aliases.find((a) => a.stable === stable);
      if (known) return known.existing;
      if (!preview || owner.sessionId !== manager.getSessionId() || this.#remote.has(stable)) return stable;
      const existing = previewLookup(owner.sessionId, birth, local);
      if (!this.#remote.has(existing)) return stable;
      // Proof is the old deterministic UUID in this registration's authenticated listing, never a title match.
      state.aliases.push({ stable, existing });
      return existing;
    });
    pairing.client.signal.addEventListener("abort", () => this.#journal.close(), { once: true });
  }
  get pending(): number { return this.#journal.state.work.length || Number(!!this.#journal.state.pending); }
  get problem(): string | undefined { return this.#problem; }
  #notify() { if (!this.#pairing.client.signal.aborted) { try { this.#changed(); } catch { /* display only */ } } }
  #checkpoint() {
    try { this.#pairing.client.assertPublic(this.#journal.state); this.#journal.save(); }
    catch (e) { this.#fatal = true; throw e instanceof HubError ? e : issue("Could not checkpoint the private Todo journal. No further requests will be sent on this connection."); }
  }
  #offer(changes: Intent[], revisions: string[]) {
    const s = this.#journal.state;
    for (const intent of changes) {
      const i = s.work.findIndex((w) => w.id === intent.id);
      if (i < 0) s.work.push(intent); else s.work[i] = intent;
    }
    s.seen.push(...revisions); if (changes.length || revisions.length) this.#checkpoint();
  }
  seed(branch: Branch, state: TodoState) {
    const manager = this.#manager;
    const { revisions, changes } = this.#projection.replay(branch, manager.getEntries(), manager.getSessionId(), !!manager.getHeader()?.parentSession, new Set(this.#journal.state.seen));
    if (this.#projection.revision !== state.revision) throw issue("Invalid Todo history.");
    // Adopt only surviving preview tasks. An old delete/clear meant Done, and is never replayed as DELETE.
    const s = this.#journal.state;
    for (const { id, target } of changes) {
      if (!target || !s.aliases.some((a) => a.existing === id) || s.acknowledged.some((r) => r.id === id) || s.retired.includes(id)) continue;
      const row = this.#remote.get(id);
      if (row) s.acknowledged.push(row);
    }
    this.#offer(changes, revisions);
  }
  commit(branch: Branch, before: TodoState, after: TodoState) {
    if (this.#pairing.client.signal.aborted || this.#fatal) return;
    try {
      if (this.#projection.revision !== before.revision || !after.origin || !after.revision) this.seed(branch, after);
      else this.#offer(this.#projection.advance(after, after.origin), [after.revision]);
      void this.retry();
    } catch (e) { this.#fatal = true; this.#problem = e instanceof HubError ? e.message : "Could not safely follow this branch's Todo history."; this.#notify(); }
  }

  /** Choose an executable edge of the current graph: create prerequisites first, delete dependents first. */
  #next(): Operation | undefined {
    const s = this.#journal.state;
    let blocked: string | undefined;
    const done: Set<string> = new Set();
    let next: Operation | undefined;
    for (const { id, target } of s.work) {
      const ack = s.acknowledged.find((row) => row.id === id), remote = this.#remote.get(id);
      if (!target) {
        if (!ack) { done.add(id); continue; } // No confirmed owned row; never delete somebody else's work.
        if ([...this.#remote.values()].some((r) => dependsOn(r).includes(id))) { blocked ??= "A Todo still references a task selected for deletion. Remove that prerequisite or clear the dependent too."; continue; }
        next ??= { kind: "delete", id, version: ack.version }; continue;
      }
      if (s.retired.includes(id)) { blocked ??= "This Hub Todo ID is retired. It cannot be recreated."; continue; }
      if (ack && satisfiesTodo(ack, id, { ...target, expectedVersion: ack.version })) { done.add(id); continue; }
      if (remote && !ack) { blocked ??= "The Hub Todo ID is already in use without a local ownership record."; continue; }
      if (target.dependsOnIds.length > 16) { blocked ??= "A Hub Todo supports at most 16 prerequisites. The local checklist was kept without dropping edges."; continue; }
      if (target.dependsOnIds.some((dep) => !this.#remote.has(dep) || this.#reaches(dep, id))) { blocked ??= "A prerequisite is unavailable or its existing edges must be updated first. No dependency was discarded."; continue; }
      if (ack?.version === 2147483647) { blocked ??= "The Hub Todo version limit was reached."; continue; }
      next ??= { kind: "put", id, write: { title: target.title, description: target.description, status: target.status, dependsOnIds: target.dependsOnIds, expectedVersion: ack?.version ?? 0 } };
    }
    if (done.size) { s.work = s.work.filter((w) => !done.has(w.id)); this.#checkpoint(); }
    if (!next && blocked) throw issue(blocked);
    return next;
  }
  #reaches(from: string, target: string) {
    const queue = [from], seen = new Set<string>();
    while (queue.length) { const id = queue.pop()!; if (id === target) return true; if (seen.has(id)) continue;
      seen.add(id); const row = this.#remote.get(id); if (row) queue.push(...dependsOn(row)); }
    return false;
  }
  #grant(op: Operation) {
    const g = this.#pairing.context.todos, verb = op.kind === "delete" ? "delete" : "write";
    if (!permits(g, g.read) || !permits(g, g[verb])) throw issue(`Hub Todo ${verb} is unavailable (${g.state}). Check this agent's grants.`);
  }
  async #recover(op: Operation): Promise<HubTodo | undefined> {
    const { client } = this.#pairing;
    this.#grant(op);
    if (op.kind === "delete") { await client.deleteTodo(op.id, op.version); return; } // Only 204, including exact replay, confirms DELETE.
    let row;
    try { row = await client.getTodo(op.id); } catch (e) { if (!(e instanceof HubError) || e.status !== 404) throw e; }
    if (row && satisfiesTodo(row, op.id, op.write)) return row;
    if ((row?.version ?? 0) !== op.write.expectedVersion) throw stale();
    return client.putTodo(op.id, op.write);
  }
  async #send(op: Operation, recovery: boolean): Promise<HubTodo | undefined> {
    this.#grant(op);
    if (recovery) return this.#recover(op);
    const { client } = this.#pairing;
    try { if (op.kind === "put") return await client.putTodo(op.id, op.write);
      await client.deleteTodo(op.id, op.version);
    } catch (e) { if (!(e instanceof HubError) || !e.uncertain || client.signal.aborted) throw e;
      return this.#recover(op); }
  }
  retry(): Promise<void> {
    if (this.#fatal || this.#pairing.client.signal.aborted) return Promise.resolve();
    return this.#running ??= Promise.resolve().then(async () => {
      const s = this.#journal.state, { signal } = this.#pairing.client;
      try {
        this.#problem = undefined; this.#notify();
        while (!signal.aborted && !this.#fatal) {
          const saved = s.pending, op = saved ?? this.#next(); if (!op) break;
          this.#grant(op);
          if (!saved) { s.pending = op; this.#checkpoint(); } // Before dispatch, even for the first create.
          const row = await this.#send(op, !!saved); if (signal.aborted || this.#fatal) return;
          s.acknowledged = s.acknowledged.filter((r) => r.id !== op.id);
          if (row) { this.#remote.set(row.id, row); s.acknowledged.push(row); }
          else { this.#remote.delete(op.id); s.retired.push(op.id); }
          s.pending = null; this.#checkpoint();
        }
      } catch (e) { if (!signal.aborted) this.#problem = e instanceof HubError ? e.message : "Could not safely mirror the local checklist."; }
      finally { this.#running = undefined; this.#notify(); }
    });
  }
}
