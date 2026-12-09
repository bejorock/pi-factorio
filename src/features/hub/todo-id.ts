import { createHash } from "node:crypto";
import type { BranchStamp } from "../todos/branch.ts";

function hash(parts: readonly unknown[]) { return createHash("sha256").update(JSON.stringify(parts)).digest(); }
function uuid(parts: readonly unknown[]): string {
  const bytes = hash(parts).subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const s = bytes.toString("hex");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

export function stableTodoId(origin: string, agent: string, owner: BranchStamp, birth: string, local: number): string {
  return uuid(["pi-factorio.todo.1115", origin, agent, owner.sessionId, owner.branchId, birth, local]);
}

/** For recognizing an existing preview row only. New records never use the token or its digest. */
export function previewTodoLookup(origin: string, token: string) {
  const namespace = hash(["factorio.hub.agent.v1", origin, token]).toString("hex");
  return (session: string, birth: string, local: number) => uuid(["pi-factorio.hub.todo.v1", namespace, session, birth, local]);
}
