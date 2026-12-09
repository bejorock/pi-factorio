import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type TreeEntry = { id: string; parentId: string | null };
export type BranchStamp = { sessionId: string; branchId: string };

/** Pi keeps the original children first when /tree starts a second path from an entry. */
export function branchSplits(entries: readonly TreeEntry[]): Set<string> {
  const parents = new Set<string | null>(), splits = new Set<string>();
  for (const entry of entries) {
    if (parents.has(entry.parentId)) splits.add(entry.id);
    else parents.add(entry.parentId);
  }
  return splits;
}

export function todoBranchStamp(manager: ExtensionContext["sessionManager"]): BranchStamp | undefined {
  if (typeof manager.getEntries !== "function") return undefined;
  const splits = branchSplits(manager.getEntries());
  return { sessionId: manager.getSessionId(), branchId: manager.getBranch().findLast((entry) => splits.has(entry.id))?.id ?? "root" };
}
