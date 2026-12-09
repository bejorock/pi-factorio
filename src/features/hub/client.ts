import { z } from "zod";
import { previewTodoLookup } from "./todo-id.ts";

import { accessibleSchema, contextSchema, entryIdSchema, etagSchema, formatFor, historySchema, hrefSchema, listingSchema, markupTypes, revisionSchema, scopeSchema, searchSchema, sequence, satisfiesTodo, todoIdSchema, todoRowSchema, versionSchema, type HubTodo, type NoteScope, type SearchScope, type TodoWrite } from "./contract.ts";
export { entryIdSchema, etagSchema, satisfiesTodo, type HubTodo, type NoteScope, type TodoWrite } from "./contract.ts";
const v1 = "/api/agent/v1";
const addressError = "Enter the Hub address only (HTTPS or http://127.0.0.1 with an explicit port for testing). Do not include a page path.";
const maxResponseBytes = 1024 * 1024;
const requestTimeoutMs = 8_000;
const todoListSchema = z.object({ todos: z.array(todoRowSchema).max(500) });
const lineNumber = z.number().int().min(1).max(131_073);
const noteLinesSchema = z.object({ key: z.string(), id: entryIdSchema, etag: etagSchema,
  offset: lineNumber, lines: z.number().int().min(0).max(2_000), nextOffset: lineNumber.nullable(), text: z.string(),
});
const wikiLinesSchema = noteLinesSchema.extend({ scope: scopeSchema });
const fileReceipt = z.object({ id: entryIdSchema, key: z.string(), revision: revisionSchema, humanHref: hrefSchema.optional() });
const folderReceipt = z.object({ id: entryIdSchema, key: z.string() });
export type NoteIdentity = { id: string; etag: string };
export type NoteWrite = {
  key: string; requestId: string; scope?: NoteScope; workspaceRef?: string;
} & ({ method: "PUT"; body: string; identity?: NoteIdentity } | { method: "PATCH"; body: string; identity: NoteIdentity });
export type HubAddress = Readonly<{ origin: string }>;

export function parseHubAddress(input: string): HubAddress {
  const raw = input.trim();
  if (raw.length > 1_024 || /[\s\\?#\p{Cc}]/u.test(raw)) throw new Error(addressError);
  const parts = /^(https?):\/\/([^/]+)\/?$/.exec(raw);
  if (!parts || /[@%]/.test(parts[2]) || parts[1] === "http" && !/^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(parts[2])) throw new Error(addressError);
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(addressError); }
  return Object.freeze({ origin: url.origin });
}

export function isHubToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value) && Buffer.from(value, "base64url").toString("base64url") === value;
}

const errorMessages: Readonly<Record<number, string>> = {
  400: "The Hub rejected the request as invalid.",
  401: "The Hub rejected the token. Reconnect with a valid agent token.",
  404: "The Hub resource was not found or this agent lacks the required grant.",
  409: "The Hub reported a conflict or limit. Review the current state before making a new change.",
  412: "The note exists already or its ID or ETag changed. Reread before making a new edit.",
  413: "The Hub's size limit was exceeded. For a long line, use a whole-file read.",
  415: "The Hub rejected the note's media type.",
  422: "The Hub rejected the note's content.",
  428: "The Hub requires a write precondition.",
  503: "The Hub is unavailable.",
};

const contractErrors = new Map<string, string>([
  ["409:agent_workspace_ambiguous", "The Hub agent has more than one assigned workspace. Ask the Hub owner to resolve its assignments."],
  ["409:workspace_scope_limit", "The Hub workspace limit was reached."],
  ["409:agent_resource_grant_limit", "The Hub agent's resource grant limit was reached."],
  ["409:todo_limit_reached", "The Hub project's Todo limit was reached."],
  ["409:todo_version_conflict", "The Hub Todo changed. Review the current state; it was not overwritten."],
  ["409:todo_has_dependents", "The Hub Todo is still a prerequisite. Unlink its dependents before deleting it."],
  ["409:todo_id_retired", "The Hub Todo ID has been retired; it cannot be recreated."],
  ["409:todo_dependency_conflict", "The Hub prerequisite set changed. No prerequisites were overwritten."],
  ["409:todo_dependency_cycle", "The Hub rejected a cyclic prerequisite."],
  ["503:pi_integration_not_enabled", "Hub Pi integration is not enabled (1115). Ask the Hub operator; no fallback was attempted."],
  ["409:edit_conflict", "The Hub note edit could not be applied. Reread the note before editing."],
  ["409:idempotency_conflict", "The Hub Notes request ID was already used for a different operation. Reconcile before making a new change."],
  ["503:agent_work_context_not_enabled", "Hub v1 is not enabled on this server. Ask the Hub operator to enable agent work context (migration 1114)."],
]);

/** Never surface transport errors, HTTP bodies, URLs or header values in errors. */
export class HubError extends Error {
  readonly status: number;
  readonly uncertain: boolean;

  constructor(status: number = 0, uncertain = false, message?: string) {
    super(message ?? errorMessages[status] ?? (status === 0 ? "The Hub could not be reached." : `The Hub returned HTTP ${status}.`));
    this.status = status;
    this.uncertain = uncertain;
  }
}

async function boundedBody(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new HubError(0, true, "The Hub response exceeded the size limit.");
      parts.push(value);
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts, bytes));
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function mediaType(headers: Headers): string | undefined {
  return headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
}

async function readContractError(response: Response): Promise<string | undefined> {
  if (mediaType(response.headers) !== "application/json" || ![409, 503].includes(response.status)) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  try {
    const code: unknown = JSON.parse(await boundedBody(response, 16 * 1024))?.error?.code;
    if (typeof code === "string" && code.length <= 64) return contractErrors.get(`${response.status}:${code}`);
  } catch { /* proxies and older servers may not return a v1 error */ }
}

/** Typed, fixed routes only. Credentials are private to this disposable binding. */
export class HubClient {
  #token: string | undefined;
  #lifetime = new AbortController();
  #address: HubAddress;
  #onUnauthorized: () => void;

  constructor(address: HubAddress, token: string, onUnauthorized: () => void) {
    if (!isHubToken(token)) throw new Error("Expected a Hub agent token (43 base64url characters).");
    this.#token = token;
    this.#address = address;
    this.#onUnauthorized = onUnauthorized;
  }

  /** Internal migration lookup, never used to allocate an ID or make a request. */
  previewLookup() {
    if (!this.#token) throw new HubError(0, false, "Hub disconnected.");
    return previewTodoLookup(this.origin, this.#token);
  }
  get signal(): AbortSignal { return this.#lifetime.signal; }
  get origin(): string { return this.#address.origin; }
  browserLink(path: string): string { return new URL(hrefSchema.parse(path), this.origin).href; }
  assertPublic(data: unknown): void {
    if (this.#token && JSON.stringify(data)?.includes(this.#token)) throw new HubError(0, false, "The Hub token cannot be used as request data.");
  }
  close(): void { this.#token = undefined; this.#lifetime.abort(); }

  async #request<T>(path: string, options: {
    signal?: AbortSignal; method?: "GET" | "PUT" | "PATCH" | "DELETE"; query?: URLSearchParams; body?: string;
    headers?: Record<string, string>; accept?: string | readonly string[]; statuses: readonly number[]; limit?: number;
    decode: (text: string, headers: Headers) => T;
  }): Promise<T> {
    const { method = "GET", query, body, statuses, decode, signal: caller } = options;
    const signal = AbortSignal.any([this.signal, ...(caller ? [caller] : []), AbortSignal.timeout(requestTimeoutMs)]);
    const cancelled = () => new HubError(0, false, "The Hub request was cancelled.");
    const token = this.#token;
    if (!token || signal.aborted) throw cancelled();
    const url = new URL(path, this.#address.origin);
    if (url.origin !== this.#address.origin) throw new HubError(0, false, "Invalid Hub request target.");
    if (query) url.search = query.toString();
    if (body?.includes(token) || url.search.includes(token)) throw new HubError(0, false, "The Hub token cannot be used as request data.");
    try {
      const accepts = typeof options.accept === "string" ? [options.accept] : options.accept ?? ["application/json"];
      const response = await fetch(url, { method, signal, body, redirect: "error", credentials: "omit", cache: "no-store",
        headers: { Accept: accepts.join(", "), ...options.headers, Authorization: `Bearer ${token}` },
      });
      if (!statuses.includes(response.status)) {
        if (response.status === 401 && !this.signal.aborted && !caller?.aborted) this.#onUnauthorized();
        const message = await readContractError(response);
        if ((this.signal.aborted || caller?.aborted) && response.status !== 401) throw cancelled();
        const uncertain = response.status === 408 || response.status === 429 || response.status >= 500 && !message;
        throw new HubError(response.status, uncertain, message);
      }
      if (response.status !== 204 && !accepts.includes(mediaType(response.headers) ?? "")) {
        void response.body?.cancel().catch(() => {});
        throw new HubError(0, true, "The Hub returned an unexpected content type.");
      }
      const text = await boundedBody(response, options.limit ?? maxResponseBytes);
      if (this.signal.aborted || caller?.aborted) throw cancelled();
      if (signal.aborted) throw new HubError(0, true);
      try {
        if (text.includes(token)) throw new Error();
        const result = decode(text, response.headers);
        // It may have been escaped in a JSON string on the wire.
        if (JSON.stringify(result)?.includes(token)) throw new Error();
        return result;
      } catch { throw new HubError(0, true, "The Hub returned an invalid response."); }
    } catch (error) {
      if (error instanceof HubError) throw error;
      if (this.signal.aborted || caller?.aborted) throw cancelled();
      throw new HubError(0, true);
    }
  }

  context(signal?: AbortSignal) {
    return this.#request(`${v1}/context`, { signal, statuses: [200], decode: (text) => contextSchema.parse(JSON.parse(text)) });
  }

  getTodo(id: string, signal?: AbortSignal) {
    return this.#request(`${v1}/todos/${todoIdSchema.parse(id)}`, { signal, statuses: [200], decode(text) {
      const row = todoRowSchema.parse(JSON.parse(text)); if (row.id !== id) throw new Error(); return row;
    } });
  }

  deleteTodo(id: string, version: number, signal?: AbortSignal) {
    return this.#request(`${v1}/todos/${todoIdSchema.parse(id)}`, { signal, method: "DELETE", statuses: [204],
      headers: { "If-Match": `"${versionSchema.parse(version)}"` }, decode() {} });
  }

  async listTodos(signal?: AbortSignal): Promise<HubTodo[]> {
    return this.#request(`${v1}/todos`, { signal, statuses: [200], decode(text) {
      const { todos } = todoListSchema.parse(JSON.parse(text));
      if (new Set(todos.map(({ id }) => id)).size !== todos.length) throw new Error();
      return todos;
    } });
  }

  async putTodo(id: string, write: TodoWrite, signal?: AbortSignal): Promise<HubTodo> {
    return this.#request(`${v1}/todos/${todoIdSchema.parse(id)}`, {
      method: "PUT", signal, body: JSON.stringify(write), headers: { "Content-Type": "application/json" }, statuses: [200, 201],
      decode(text) {
        const row = todoRowSchema.parse(JSON.parse(text));
        if (!satisfiesTodo(row, id, write)) throw new Error();
        return row;
      },
    });
  }

  listNotes(scope: NoteScope, prefix?: string, signal?: AbortSignal) {
    return this.#request(`${v1}/notes/objects`, { signal, statuses: [200],
      query: new URLSearchParams({ scope, ...(prefix ? { prefix } : {}) }), decode: (text) => listingSchema.parse(JSON.parse(text)),
    });
  }

  readNoteLines(scope: NoteScope, key: string, offset: number, limit: number, identity?: NoteIdentity, signal?: AbortSignal) {
    return this.#request(`${v1}/notes/object/lines`, {
      query: new URLSearchParams({ scope, key, offset: String(offset), limit: String(limit) }), headers: identity && conditional(identity), signal, statuses: [200],
      decode(text, headers) {
        const page = noteLinesSchema.parse(JSON.parse(text));
        if (page.key !== key || (identity && page.id !== identity.id)) throw new Error();
        return checkedLinePage(page, headers, offset, limit, identity?.etag);
      },
    });
  }

  readPageLines(id: string, offset: number, limit: number, tag?: string, signal?: AbortSignal) {
    return this.#request(`${v1}/notes/pages/${entryIdSchema.parse(id)}/lines`, {
      query: new URLSearchParams({ offset: String(offset), limit: String(limit) }),
      headers: tag === undefined ? undefined : { "If-Match": etagSchema.parse(tag) }, signal, statuses: [200],
      decode(text, headers) {
        const page = wikiLinesSchema.parse(JSON.parse(text));
        if (page.id !== id) throw new Error();
        return checkedLinePage(page, headers, offset, limit, tag);
      },
    });
  }

  readWholeNote(scope: NoteScope, key: string, signal?: AbortSignal) {
    return this.#request(`${v1}/notes/object`, {
      query: new URLSearchParams({ scope, key }), signal, statuses: [200], limit: 131_072,
      accept: key.endsWith(".md") ? "text/markdown" : "application/vnd.jgraph.mxfile",
      decode(text, headers) {
        return { key, text, etag: etagSchema.parse(headers.get("etag")), id: entryIdSchema.parse(headers.get("x-erica-entry-id")) };
      },
    });
  }

  search(scope: SearchScope, q: string, limit?: number, cursor?: string, signal?: AbortSignal) {
    return this.#request(`${v1}/notes/objects/search`, { signal, statuses: [200],
      query: new URLSearchParams({ scope, q, ...(limit === undefined ? {} : { limit: String(limit) }), ...(cursor ? { cursor } : {}) }),
      decode(text) { const result = (scope === "accessible" ? accessibleSchema : searchSchema).parse(JSON.parse(text));
        if (result.query !== q || scope === "accessible" && result.results.length > (limit ?? 20)) throw new Error(); return result; } });
  }

  readPage(id: string, version?: string, signal?: AbortSignal) {
    const path = `${v1}/notes/pages/${entryIdSchema.parse(id)}`;
    return this.#request(version ? `${path}/versions` : path, { signal, statuses: [200],
      query: version ? new URLSearchParams({ version: entryIdSchema.parse(version) }) : undefined, accept: markupTypes, limit: 131_072,
      decode(text, headers) { if (headers.get("x-erica-entry-id") !== id || version && headers.get("x-erica-version-id") !== version) throw new Error();
        return { id, etag: etagSchema.parse(headers.get("etag")), contentType: mediaType(headers)!, text, version }; } });
  }

  versions(id: string, before?: string, signal?: AbortSignal) {
    return this.#request(`${v1}/notes/pages/${entryIdSchema.parse(id)}/versions`, { signal, statuses: [200],
      query: before ? new URLSearchParams({ before: sequence.parse(before) }) : undefined, decode: (text) => historySchema.parse(JSON.parse(text)) });
  }

  archive(id: string, tag: string, archived: boolean, signal?: AbortSignal) {
    return this.#request(`${v1}/notes/pages/${entryIdSchema.parse(id)}/archive`, { method: "PUT", signal, statuses: [200],
      headers: { "If-Match": etagSchema.parse(tag), "Content-Type": "application/json" }, body: JSON.stringify({ archived }),
      decode: (text) => z.object({ id: z.literal(id), archived: z.literal(archived) }).parse(JSON.parse(text)) });
  }

  writeNote(write: NoteWrite, signal?: AbortSignal) {
    const folder = write.key.endsWith("/");
    const headers: Record<string, string> = { "Content-Type": write.method === "PATCH" ? "application/json" : folder ? "application/x-directory" : formatFor(write.key),
      ...(write.identity ? conditional(write.identity) : { "If-None-Match": "*" }) };
    return this.#request(`${v1}/notes/object`, {
      method: write.method, query: new URLSearchParams({ scope: write.scope ?? "session", key: write.key, ...(write.workspaceRef ? { workspaceRef: entryIdSchema.parse(write.workspaceRef) } : {}) }), body: write.body,
      headers: { ...headers, "X-Erica-Request-Id": write.requestId },
      signal, statuses: write.method === "PUT" ? [200, 201] : [200],
      decode(text, responseHeaders) {
        if (folder) { const row = folderReceipt.parse(JSON.parse(text)); if (row.key !== write.key) throw new Error(); return { ...row, requestId: write.requestId }; }
        const row = fileReceipt.parse(JSON.parse(text));
        const etag = etagSchema.parse(responseHeaders.get("etag"));
        if (row.key !== write.key || `"${row.revision}"` !== etag || write.identity && row.id !== write.identity.id || write.method === "PUT" && !row.humanHref) throw new Error();
        return { ...row, etag, requestId: write.requestId };
      },
    });
  }
}

function checkedLinePage<T extends z.output<typeof noteLinesSchema>>(page: T, headers: Headers, offset: number, limit: number, tag?: string): T {
  if (page.offset !== offset || page.lines > limit || page.etag !== headers.get("etag") || (tag !== undefined && page.etag !== tag) ||
      (page.nextOffset !== null && (page.lines === 0 || page.nextOffset !== offset + page.lines)) || Buffer.byteLength(page.text) > 51_200) throw new Error();
  return page;
}

function conditional({ id, etag }: NoteIdentity): Record<string, string> {
  return { "If-Match": etag, "X-Erica-Expected-Entry-Id": id };
}
