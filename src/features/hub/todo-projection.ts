import { stableTodoId } from "./todo-id.ts";
import { branchSplits, type BranchStamp, type TreeEntry } from "../todos/branch.ts";
import { parseTodoSnapshot, TODO_ENTRY, type TodoState, type TodoTask } from "../todos/state.ts";
import { sameSet, type TodoWrite } from "./contract.ts";

export type Desired = Required<Omit<TodoWrite, "expectedVersion">>;
export type Intent = { id: string; branch: string; birth: string; localId: number; target: Desired | null };
export type Branch = readonly (TreeEntry & { type: string; customType?: string; data?: unknown })[];
type Item = { task: TodoTask; id: string; birth: string; owner: BranchStamp };
type ResolveId = (stable: string, owner: BranchStamp, birth: string, local: number, preview: boolean) => string;
const sameOwner = (a: BranchStamp, b: BranchStamp) => a.sessionId === b.sessionId && a.branchId === b.branchId;
const statuses = { pending: "todo", in_progress: "in_progress", completed: "done", deleted: "done" } as const;

function fit(text: string, max: number, multiline = false) {
  const normalized = text.toWellFormed().replace(/\p{Cc}/gu, (c) => multiline && c === "\n" ? c : " ").trim();
  if (Buffer.byteLength(normalized) <= max) return normalized;
  let out = "", size = 0;
  for (const c of normalized) { size += Buffer.byteLength(c); if (size > max - 3) break; out += c; }
  return `${out.trimEnd()}…`;
}
function sameTask(a: TodoTask, b: TodoTask) {
  return a.subject === b.subject && a.description === b.description && a.status === b.status &&
    a.blockedBy?.length === b.blockedBy?.length && (a.blockedBy ?? []).every((id) => b.blockedBy?.includes(id));
}
export function equalTarget(a: Desired | null, b: Desired | null) {
  return a === null || b === null ? a === b : a.title === b.title && a.status === b.status && a.description === b.description && sameSet(a.dependsOnIds, b.dependsOnIds);
}

/** Replay only explicit mutations. A restored view, inherited reference or absent remote row is never a delete instruction. */
export class Projection {
  readonly origin: string; readonly agent: string;
  #items = new Map<number, Item>();
  revision: string | null = null;
  readonly #resolveId: ResolveId;
  constructor(origin: string, agent: string, resolveId: ResolveId) {
    this.origin = origin; this.agent = agent; this.#resolveId = resolveId;
  }

  advance(state: TodoState, writer: BranchStamp): Intent[] {
    if (!state.revision || state.revision === this.revision) return [];
    const previous = this.#items, next = new Map<number, Item>();
    for (const task of state.tasks) {
      const old = previous.get(task.id);
      if (!old || task.status !== "deleted" && !sameOwner(writer, old.owner) && !sameTask(task, old.task)) {
        const stable = stableTodoId(this.origin, this.agent, writer, state.revision, task.id);
        const id = this.#resolveId(stable, writer, state.revision, task.id, !old && !state.origin);
        next.set(task.id, { task, birth: state.revision, owner: writer, id });
      } else next.set(task.id, { ...old, task });
    }
    const intent = (item: Item, map: Map<number, Item>, deleted = false): Intent => ({ id: item.id, branch: item.owner.branchId, birth: item.birth, localId: item.task.id,
      target: deleted || item.task.status === "deleted" ? null : { title: fit(item.task.subject, 160) || "Untitled Todo", status: statuses[item.task.status],
        description: fit(item.task.description ?? "", 1000, true) || null, dependsOnIds: (item.task.blockedBy ?? []).map((id) => map.get(id)!.id) } });
    const changed: Intent[] = [];
    for (const [id, item] of next) {
      if (!sameOwner(item.owner, writer)) continue;
      const old = previous.get(id), value = intent(item, next);
      if (!old || old.id !== item.id || !equalTarget(intent(old, previous).target, value.target)) changed.push(value);
    }
    // The only valid transition that drops local IDs is the explicit clear snapshot.
    if (!state.tasks.length && state.nextId === 1) for (const item of previous.values()) if (sameOwner(writer, item.owner)) changed.push(intent(item, previous, true));
    this.#items = next; this.revision = state.revision;
    return changed;
  }

  replay(branch: Branch, entries: readonly TreeEntry[], session: string, isFork: boolean, seen: ReadonlySet<string>) {
    this.#items.clear(); this.revision = null;
    const splits = branchSplits(entries), tip = branch.findLast((e) => splits.has(e.id))?.id ?? "root";
    const revisions: string[] = [], changes = new Map<string, Intent>();
    let branchId = "root";
    for (const e of branch) {
      if (splits.has(e.id)) branchId = e.id;
      if (e.type !== "custom" || e.customType !== TODO_ENTRY) continue;
      const state = parseTodoSnapshot(e.data); if (!state?.revision) throw new Error("Invalid Todo history.");
      // Old unstamped snapshots copied into a fork cannot be claimed by the new session.
      const writer = state.origin ?? { sessionId: isFork ? "inherited" : session, branchId };
      const delta = this.advance(state, writer);
      if (writer.sessionId !== session || writer.branchId !== tip || seen.has(state.revision)) continue;
      revisions.push(state.revision);
      for (const change of delta) changes.set(change.id, change);
    }
    return { revisions, changes: [...changes.values()] };
  }
}
