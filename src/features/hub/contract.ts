import { z } from "zod";

export const entryIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
export const todoIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const etagSchema = z.string().regex(/^"sha256:[0-9a-f]{64}"$/);
export const revisionSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const versionSchema = z.number().int().min(1).max(2_147_483_647);
export const todoStatusSchema = z.enum(["todo", "in_progress", "done"]);
export const scopes = ["session", "workspace", "project"] as const;
export type NoteScope = typeof scopes[number];
export type SearchScope = NoteScope | "accessible";
export const scopeSchema = z.enum(scopes);
export const markupTypes = ["text/markdown", "application/vnd.jgraph.mxfile"] as const;
export const formatFor = (key: string) => key.endsWith(".md") ? markupTypes[0] : markupTypes[1];
const label = z.string().min(1).max(512).refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s));
// Links are display data, never an authenticated request target. Reject network-path references,
// backslashes, control characters and normalization tricks before resolving against the paired origin.
export const hrefSchema = z.string().min(1).max(4096).refine((s) => {
  if (!s.startsWith("/") || s.startsWith("//") || /[\\\s\p{Cc}\p{Cf}]/u.test(s)) return false;
  try { const u = new URL(s, "https://hub.invalid"); return u.origin === "https://hub.invalid" && u.pathname === s.split(/[?#]/, 1)[0]; }
  catch { return false; }
});
const state = z.enum(["ready", "onFirstWrite", "denied", "ambiguous"]);
const wikiAccess = z.object({ state, read: z.boolean(), search: z.boolean(), write: z.boolean(), href: hrefSchema.optional() });
export const contextSchema = z.object({ agentId: entryIdSchema, displayName: label,
  todos: z.object({ state, read: z.boolean(), write: z.boolean(), delete: z.boolean(), boardHref: hrefSchema.optional() }),
  wiki: z.object({ session: wikiAccess, workspace: wikiAccess, project: wikiAccess }),
  destinations: z.array(z.object({ scope: z.literal("workspace"), workspaceRef: entryIdSchema, name: label, href: hrefSchema })),
});
export type HubContext = z.infer<typeof contextSchema>;
export function permits(grant: { state: string }, op: boolean) { return op && (grant.state === "ready" || grant.state === "onFirstWrite"); }
export const todoRowSchema = z.object({ id: todoIdSchema, title: z.string(), status: todoStatusSchema, version: versionSchema,
  description: z.string().optional(), dependsOnId: todoIdSchema.optional(), dependsOnIds: z.array(todoIdSchema).min(2).max(16).optional(), blocked: z.boolean().optional(),
}).refine((r) => !(r.dependsOnId && r.dependsOnIds) && new Set(r.dependsOnIds).size === (r.dependsOnIds?.length ?? 0));
export type HubTodo = z.infer<typeof todoRowSchema>;
export type TodoWrite = Pick<HubTodo, "title" | "status"> & { expectedVersion: number; description?: string | null; dependsOnIds?: string[] };
export function dependsOn(row: HubTodo): string[] { return row.dependsOnIds ?? (row.dependsOnId ? [row.dependsOnId] : []); }
export function sameSet(a: readonly string[], b: readonly string[]) { return a.length === b.length && a.every((id) => b.includes(id)); }
export function satisfiesTodo(row: HubTodo | undefined, id: string, write: TodoWrite): boolean {
  return !!row && row.id === id && row.status === write.status && row.title === write.title &&
    (write.description === undefined || (row.description ?? null) === write.description) &&
    (write.dependsOnIds === undefined || sameSet(dependsOn(row), write.dependsOnIds)) &&
    (row.version === write.expectedVersion || row.version === write.expectedVersion + 1);
}
export const pageObject = z.object({ key: z.string(), id: entryIdSchema, size: z.number().int().min(0), contentType: z.string(), etag: etagSchema });
export const listingSchema = z.object({ objects: z.array(pageObject).max(200), commonPrefixes: z.array(z.object({ prefix: z.string(), id: entryIdSchema })).max(200) });
const hit = z.object({ object: pageObject, matchedIn: z.array(z.enum(["body", "name", "attributes"])).min(1).max(3), snippet: z.string().nullable(), humanHref: hrefSchema });
const accessibleHit = hit.extend({ scope: scopeSchema, key: z.string(), entryId: entryIdSchema, agentHref: hrefSchema })
  .refine((r) => r.entryId === r.object.id && r.key === r.object.key);
const searchBase = z.object({ query: z.string(), totalCount: z.number().int().nonnegative(), diagramTextCoverage: z.object({ unavailableCount: z.number().int().nonnegative() }) });
export const searchSchema = searchBase.extend({ results: z.array(hit).max(200) });
export const accessibleSchema = searchBase.extend({ results: z.array(accessibleHit).max(100), nextCursor: z.string().min(1).max(8192).nullable() });
export const sequence = z.string().regex(/^[1-9][0-9]{0,18}$/);
export const historySchema = z.object({ nextBefore: sequence.nullable(), versions: z.array(z.object({ versionId: entryIdSchema, sequence, revision: revisionSchema,
  capturedAt: z.string(), savedByLabel: z.string().nullable(), source: z.enum(["save", "baseline"]), humanHref: hrefSchema, agentHref: hrefSchema })).max(50) });
