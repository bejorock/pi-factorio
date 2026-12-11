import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import activate from "../src/index.ts";
import { HubClient, isHubToken, parseHubAddress } from "../src/features/hub/client.ts";
import { Pairing } from "../src/features/hub/context.ts";
import { createNotesTool } from "../src/features/hub/notes.ts";

const notesPath = "/api/agent/v1/notes";
const todosPath = "/api/agent/v1/todos";
const oldNotesUrl = `/projects/${randomUUID()}/workspaces/${randomUUID()}/sessions/${randomUUID()}/notes`;
const badge = "factorio-hub";
const listNotes = { objects: [], commonPrefixes: [] };
const uuidv4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const etag = (text) => `"${hash(text)}"`;
const latestTodo = (hub, id) => hub.records.get(id);
const send = (res, status, value, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(value)); };
const fail = (res, status, code = "fixture") => send(res, status, { error: { code, message: "fixture error" } });
const route = ({ method, path, url }) => `${method} ${path}${url.search}`;
const contextPath = "/api/agent/v1/context";
const projectId = randomUUID();
const wikiHref = (id) => `/projects/${projectId}/wiki/${id}`;
const handshake = [`GET ${contextPath}`, `GET ${todosPath}`];
const deps = (row) => row?.dependsOnIds ?? (row?.dependsOnId ? [row.dependsOnId] : []);

function checkQuery(url, allowed) {
  const keys = [...url.searchParams.keys()];
  assert.equal(new Set(keys).size, keys.length, "each query argument appears at most once");
  assert.ok(keys.every((key) => allowed.includes(key)), "only v1 query fields may be sent");
}
function linePage(url, text) {
  const offset = Number(url.searchParams.get("offset")), limit = Number(url.searchParams.get("limit"));
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const page = lines.slice(offset - 1, offset - 1 + limit);
  return { offset, lines: page.length, nextOffset: offset + page.length <= lines.length ? offset + page.length : null, text: page.join("") };
}

async function until(predicate, label) {
  for (let end = Date.now() + 5_000; Date.now() < end; ) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

async function mockHub(t) {
  const registrations = new Map(), requests = [], errors = [];
  const projectWiki = new Map(), workspaces = new Map();
  const register = () => {
    const agent = { id: randomUUID(), workspaceRef: randomUUID(), token: randomBytes(32).toString("base64url"), records: new Map(), retired: new Map(), notes: new Map(), receipts: new Map(), session: undefined };
    registrations.set(`Bearer ${agent.token}`, agent);
    workspaces.set(agent.workspaceRef, new Map());
    return agent;
  };
  const primary = register();
  const server = createServer(async (req, res) => {
    try {
      // Local port monitors sometimes probe the root. Hub calls and the redirect target use explicit paths.
      if (req.method === "GET" && req.url === "/" && !req.headers.authorization) return res.writeHead(404).end();
      const url = new URL(req.url, "http://fixture.test");
      const { pathname } = url;
      const bytes = [];
      for await (const chunk of req) bytes.push(chunk);
      const body = Buffer.concat(bytes).toString("utf8");
      const agent = registrations.get(req.headers.authorization);
      const hit = { path: pathname, url, body, method: req.method, headers: req.headers, session: agent?.session };
      requests.push(hit);
      if (!agent) return send(res, 401, { reflected: req.headers.authorization });
      assert.equal(req.headers.cookie, undefined);
      assert.equal(req.headers["content-encoding"], undefined);
      assert.ok(!body.includes(agent.token) && !url.href.includes(agent.token), "only Authorization carries the token");
      if (req.method === "GET") assert.equal(body, "");
      if (await hub.override?.(hit, res)) return;
      const { records, receipts } = agent;
      if (pathname === contextPath && req.method === "GET") {
        checkQuery(url, []);
        const state = agent.session ? "ready" : "onFirstWrite";
        const grant = { state: "ready", read: true, write: true, search: true };
        return send(res, 200, { agentId: agent.id, displayName: "Build agent", todos: { state, read: true, write: true, delete: true,
          ...(agent.session ? { boardHref: `/board?agent=${agent.id}&session=${agent.session}` } : {}), ...agent.todoGrant },
          wiki: { project: { ...grant, href: "/wiki" }, workspace: grant, session: { ...grant, state }, ...agent.wikiGrants },
          destinations: [{ scope: "workspace", name: "Docs", workspaceRef: agent.workspaceRef, href: "/docs-team" }] });
      }
      if (pathname.startsWith(`${todosPath}/`) && ["GET", "DELETE"].includes(req.method)) {
        checkQuery(url, []); assert.equal(body, "");
        const id = pathname.slice(todosPath.length + 1), row = records.get(id);
        if (req.method === "GET") return row ? send(res, 200, row) : fail(res, 404);
        assert.match(req.headers["if-match"], /^"[1-9]\d*"$/);
        const version = Number(JSON.parse(req.headers["if-match"]));
        if (!row && agent.retired.get(id) !== version) return fail(res, 404);
        if (row?.version !== undefined && row.version !== version) return fail(res, 409, "todo_version_conflict");
        if ([...records.values()].some((r) => deps(r).includes(id))) return fail(res, 409, "todo_has_dependents");
        records.delete(id); agent.retired.set(id, version);
        if (hub.loseDeleteResponse) { hub.loseDeleteResponse = false; return res.destroy(); }
        res.writeHead(204); return res.end();
      }
      if (pathname === todosPath && req.method === "GET") {
        checkQuery(url, []);
        return send(res, 200, { todos: [...records.values()] });
      }
      if (pathname.startsWith(`${todosPath}/`) && req.method === "PUT") {
        const id = pathname.slice(todosPath.length + 1);
        const { title, status, description, dependsOnIds = [], expectedVersion, ...rest } = JSON.parse(body);
        assert.deepEqual(rest, {});
        assert.match(id, uuidv4);
        assert.equal(req.headers["content-type"], "application/json");
        assert.ok(title && Buffer.byteLength(title) <= 160 && !/\p{Cc}/u.test(title));
        assert.ok(["todo", "in_progress", "done"].includes(status));
        assert.ok(!url.search);
        const row = records.get(id);
        if (agent.retired.has(id)) return fail(res, 409, "todo_id_retired");
        assert.ok(description == null || description.trim() === description && Buffer.byteLength(description) <= 1000);
        assert.equal(new Set(dependsOnIds).size, dependsOnIds.length); assert.ok(dependsOnIds.length <= 16);
        if (dependsOnIds.some((dep) => !records.has(dep))) return fail(res, 404);
        if (row?.title === title && row.status === status && (row.description ?? null) === (description ?? null) &&
          JSON.stringify(deps(row)) === JSON.stringify(dependsOnIds) && [expectedVersion, expectedVersion + 1].includes(row.version)) return send(res, 200, row);
        if ((row?.version ?? 0) !== expectedVersion) return fail(res, 409, "todo_version_conflict");
        // Treat Todo IDs as project-wide so the fixture also detects collisions across registrations.
        if ([...registrations.values()].some((other) => other !== agent && other.records.has(id))) return fail(res, 409, "todo_version_conflict");
        const record = { id, title, status, version: expectedVersion + 1, ...(description ? { description } : {}),
          ...(dependsOnIds.length === 1 ? { dependsOnId: dependsOnIds[0] } : dependsOnIds.length ? { dependsOnIds } : {}) };
        agent.session ??= randomUUID();
        records.set(id, record);
        if (hub.loseTodoResponse) { hub.loseTodoResponse = false; return res.destroy(); }
        return send(res, row ? 200 : 201, record);
      }
      if (!pathname.startsWith(`${notesPath}/`)) return fail(res, 404);
      const scope = url.searchParams.get("scope"), workspaceRef = url.searchParams.get("workspaceRef");
      const stores = { session: agent.notes, project: projectWiki, workspace: workspaces.get(agent.workspaceRef) };
      const accessible = Object.entries(stores).filter(([s]) => agent.wikiGrants?.[s]?.read !== false)
        .flatMap(([s, store]) => [...store].filter(([k]) => !k.endsWith("/")).map(([key, page]) => ({ scope: s, key, page })));
      const stable = pathname.match(/^\/api\/agent\/v1\/notes\/pages\/([a-f0-9-]+)(?:\/(versions|archive|lines))?$/);
      if (stable) {
        const [, id, op] = stable, found = accessible.find(({ page }) => page.id === id);
        if (!found) return fail(res, 404);
        const { page } = found;
        if (op === "archive") {
          checkQuery(url, []); assert.equal(req.method, "PUT"); assert.equal(req.headers["x-erica-request-id"], undefined);
          if (req.headers["if-match"] !== etag(page.text)) return fail(res, 412);
          const { archived } = JSON.parse(body); assert.equal(typeof archived, "boolean"); page.archived = archived;
          return send(res, 200, { id, archived });
        }
        assert.equal(req.method, "GET");
        if (op === "lines") {
          checkQuery(url, ["offset", "limit"]);
          assert.equal(req.headers["x-erica-expected-entry-id"], undefined);
          const tag = etag(page.text);
          if (req.headers["if-match"] && req.headers["if-match"] !== tag) return fail(res, 412, "precondition_failed");
          return send(res, 200, { key: found.key, scope: found.scope, id, etag: tag, ...linePage(url, page.text) }, { etag: tag });
        }
        const version = url.searchParams.get("version");
        if (op === "versions" && !version) {
          checkQuery(url, ["before"]);
          const before = Number(url.searchParams.get("before") ?? Infinity);
          const versions = page.versions.filter((v) => Number(v.sequence) < before).slice(-50).reverse().map(({ text, ...meta }) => meta);
          return send(res, 200, { versions, nextBefore: Number(versions.at(-1)?.sequence) > 1 ? versions.at(-1).sequence : null });
        }
        checkQuery(url, version ? ["version"] : []);
        const row = version ? page.versions.find((v) => v.versionId === version) : page;
        if (!row) return fail(res, 404);
        res.writeHead(200, { "content-type": "text/markdown", "x-erica-entry-id": id, etag: etag(row.text), ...(version && { "x-erica-version-id": version }) });
        return res.end(row.text);
      }
      if (pathname === `${notesPath}/objects/search`) {
        assert.equal(req.method, "GET");
        const cross = scope === "accessible", q = url.searchParams.get("q");
        checkQuery(url, cross ? ["scope", "q", "cursor", "limit"] : ["scope", "q"]);
        const hits = accessible.filter((r) => (cross || r.scope === scope) && !r.page.archived && r.page.text.includes(q));
        const start = url.searchParams.has("cursor") ? Number(url.searchParams.get("cursor").split("+").at(-1)) : 0;
        const limit = Number(url.searchParams.get("limit") ?? (cross ? 20 : 200));
        const results = hits.slice(start, start + limit).map(({ scope: s, key, page }) => ({
          object: { id: page.id, key, size: Buffer.byteLength(page.text), contentType: "text/markdown", etag: etag(page.text) },
          matchedIn: ["body"], snippet: q, humanHref: page.humanHref ?? wikiHref(page.id),
          ...(cross && { scope: s, key, entryId: page.id, agentHref: `${notesPath}/pages/${page.id}` }) }));
        return send(res, 200, { query: q, totalCount: hits.length, results, diagramTextCoverage: { unavailableCount: 0 },
          ...(cross && { nextCursor: start + limit < hits.length ? `fixture+${start + limit}` : null }) });
      }
      assert.ok(Object.hasOwn(stores, scope), "every by-key request carries an explicit scope");
      if (workspaceRef && (scope !== "workspace" || agent.workspaceRef !== workspaceRef || req.method !== "PUT")) return fail(res, 404);
      const notes = stores[scope];
      if (pathname === `${notesPath}/objects` && req.method === "GET") {
        checkQuery(url, ["scope", "prefix"]);
        return send(res, 200, { ...listNotes, objects: [...notes].filter(([k]) => !k.endsWith("/")).map(([key, row]) => ({ key, id: row.id, size: Buffer.byteLength(row.text), contentType: "text/markdown", etag: etag(row.text) })) });
      }
      const key = url.searchParams.get("key");
      const row = notes.get(key);
      if (req.method === "GET" && ["/object", "/object/lines"].some((suffix) => pathname === notesPath + suffix)) {
        checkQuery(url, pathname.endsWith("/lines") ? ["scope", "key", "offset", "limit"] : ["scope", "key"]);
        if (!row) return fail(res, 404);
        const headers = { etag: etag(row.text), "x-erica-entry-id": row.id };
        if (req.headers["if-match"] && (req.headers["if-match"] !== headers.etag || req.headers["x-erica-expected-entry-id"] !== row.id)) return fail(res, 412);
        if (pathname.endsWith("/object")) { res.writeHead(200, { ...headers, "content-type": "text/markdown" }); return res.end(row.text); }
        return send(res, 200, { key, id: row.id, etag: headers.etag, ...linePage(url, row.text) }, headers);
      }
      if (pathname === `${notesPath}/object` && ["PUT", "PATCH"].includes(req.method)) {
        checkQuery(url, workspaceRef ? ["scope", "key", "workspaceRef"] : ["scope", "key"]);
        const requestId = req.headers["x-erica-request-id"];
        assert.match(requestId, uuidv4);
        const request = [req.method, req.url, body, req.headers["if-match"], req.headers["x-erica-expected-entry-id"], req.headers["if-none-match"]];
        if (receipts.has(requestId)) {
          const prior = receipts.get(requestId);
          assert.deepEqual(request, prior.request);
          return send(res, prior.status, prior.receipt, prior.headers);
        }
        const put = req.method === "PUT", folder = key.endsWith("/"), creating = put && !req.headers["if-match"];
        assert.equal(req.headers["content-type"], put ? folder ? "application/x-directory" : "text/markdown" : "application/json");
        if (creating) {
          assert.equal(req.headers["if-none-match"], "*");
          assert.equal(req.headers["if-match"], undefined);
          assert.equal(req.headers["x-erica-expected-entry-id"], undefined);
          if (row) return fail(res, 412);
        } else {
          assert.equal(req.headers["if-none-match"], undefined);
          if (!row || req.headers["if-match"] !== etag(row.text) || req.headers["x-erica-expected-entry-id"] !== row.id) return fail(res, 412);
        }
        let text = put ? body : row.text;
        if (!put) for (const { oldText, newText } of JSON.parse(body).edits) {
          if (text.split(oldText).length !== 2) return fail(res, 409);
          text = text.replace(oldText, newText);
        }
        const updated = { id: row?.id ?? randomUUID(), text, saves: (row?.saves ?? 0) + 1, versions: [...row?.versions ?? []], archived: false };
        const versionId = randomUUID(), entry = `${notesPath}/pages/${updated.id}`;
        updated.versions.push({ versionId, sequence: String(updated.saves), revision: hash(text), capturedAt: new Date().toISOString(),
          source: "save", savedByLabel: "Build agent", humanHref: `${wikiHref(updated.id)}/versions/${versionId}`, agentHref: `${entry}/versions?version=${versionId}`, text });
        if (scope === "session") agent.session ??= randomUUID();
        notes.set(key, updated);
        const result = { request, status: creating ? 201 : 200, receipt: folder ? { key, id: updated.id } :
          { key, id: updated.id, revision: hash(text), ...(put ? { humanHref: wikiHref(updated.id) } : {}) }, headers: folder ? {} : { etag: etag(text) } };
        receipts.set(requestId, result);
        if (hub.loseNoteResponse) { hub.loseNoteResponse = false; return res.destroy(); }
        return send(res, result.status, result.receipt, result.headers);
      }
      fail(res, 404);
    } catch (error) { errors.push(error); res.destroy(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const hub = { origin, primary, token: primary.token, records: primary.records, notes: primary.notes, register, requests,
    rotate(agent = primary) { registrations.delete(`Bearer ${agent.token}`); agent.token = randomBytes(32).toString("base64url"); registrations.set(`Bearer ${agent.token}`, agent); return agent.token; },
    writes: () => requests.filter(({ method, path }) => method === "PUT" && path.startsWith(`${todosPath}/`)) };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    assert.deepEqual(errors, []);
  });
  return hub;
}

async function piFixture(t, hub, mode = "tui", factorioSettings) {
  const cwd = await mkdtemp(join(tmpdir(), "factorio-hub-pi-"));
  const agentDir = join(cwd, "agent");
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let session;
  t.after(async () => {
    session?.dispose();
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    await rm(cwd, { recursive: true, force: true });
  });
  if (factorioSettings) {
    await mkdir(agentDir);
    await writeFile(join(agentDir, "factorio-settings.json"), JSON.stringify(factorioSettings));
  }
  const settingsManager = SettingsManager.inMemory();
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  const errors = [], notices = [], renders = [], declared = [];
  const statuses = new Map([["unrelated", "Keep this badge"]]);
  let callId = 0;
  let action;
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [activate, (pi) => pi.registerProvider("factorio-hub-fixture", {
      api: "factorio-hub-fixture", apiKey: "fixture", baseUrl: "http://127.0.0.1",
      models: [{ id: "fixture", contextWindow: 16_000, maxTokens: 1_024 }],
      streamSimple(model, context) {
        declared.push(getCurrentTools(context.messages).map(({ name }) => name));
        assert.ok(!JSON.stringify(context).includes(hub.token));
        const invoke = action && context.messages.at(-1).role === "user";
        const stream = createAssistantMessageEventStream();
        const stopReason = invoke ? "toolUse" : "stop";
        stream.push({ type: "done", reason: stopReason, message: {
          role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
          usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason, content: invoke ? [{ type: "toolCall", id: `hub_fixture_${++callId}`, ...action }] : [{ type: "text", text: "Done" }],
        } });
        stream.end();
        return stream;
      },
    })],
  });
  await loader.reload();
  ({ session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: manager }));
  const setModel = () => session.setModel(session.modelRuntime.getModel("factorio-hub-fixture", "fixture"));
  const theme = { fg: (color, text) => `[${color}:${text}]` };
  const ui = { approved: true, token: hub.token, address: hub.origin };
  await session.bindExtensions({ onError: (error) => errors.push(error), mode, uiContext: {
    theme, notify: (message) => notices.push(message), setStatus: (name, text) => statuses.set(name, text),
    input: async () => ui.address, confirm: async () => ui.approved,
    custom(factory) {
      return new Promise((resolve) => {
        const keys = { matches: (data, key) => key === "tui.input.submit" && data === "\r" || key === "tui.select.cancel" && data === "\x1b" };
        const component = factory({ requestRender() {} }, theme, keys, resolve);
        renders.push(...component.render(100));
        component.handleInput(`\x1b[200~${ui.token}\x1b[201~`);
        renders.push(...component.render(100));
        component.handleInput("\r");
      });
    },
  } });
  await setModel();
  t.after(() => assert.deepEqual(errors, []));
  return { session, manager, agentDir, notices, statuses, renders, declared, ui, setModel,
    command: (arg) => session.prompt(`/factorio-hub ${arg}`),
    async invoke(name, args) {
      action = { name, arguments: args };
      try {
        await session.prompt(`Run the fixture ${name} action`);
        return session.messages.findLast(({ role }) => role === "toolResult");
      } finally { action = undefined; }
    },
  };
}
const textOf = (message) => message.content.map(({ text }) => text).join("\n");

// Use only local mock servers; no agent registration or external network.
test("Hub addresses and tokens enforce fixed documented scopes and explicit loopback HTTP", () => {
  assert.deepEqual(parseHubAddress("https://hub.example:3000/"), { origin: "https://hub.example:3000" });
  assert.equal(parseHubAddress("http://127.0.0.1:3000").origin, "http://127.0.0.1:3000");
  for (const url of ["http://hub.example", "http://127.0.0.1", "http://127.1:3000", "https://user:secret@hub.example", "https://hub.example/?anything=1",
    "https://hub.example/#hash", "https://hub.example/../", "https://hub.example//", `https://hub.example${oldNotesUrl}`]) assert.throws(() => parseHubAddress(url));
  assert.ok(isHubToken(randomBytes(32).toString("base64url")));
  assert.ok(!isHubToken("A".repeat(42) + "B"), "nonzero unused base64 bits are not canonical");
  assert.ok(!isHubToken("x".repeat(42) + "="));
});

test("Pi mirrors existing and new Todos, isolates branch ownership and really deletes only selected mirrored Todos", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t);
  const f = await piFixture(t, hub, "tui", { moshiTodoCompatibility: true });
  assert.equal(f.statuses.get(badge), "[dim:Hub: Disconnected]");
  assert.ok(!f.session.getAllTools().some(({ name }) => name === "notes"));
  const todo = async (input) => {
    const result = await f.invoke("task_update", input);
    assert.equal(result.isError, false, textOf(result));
    return result.details;
  };
  await todo({ action: "create", subject: "Existing item", description: "Shared task detail", metadata: { onlyLocal: "private metadata" } });
  const base = f.manager.getLeafId();
  assert.equal(hub.requests.length, 0);
  f.ui.approved = false;
  await f.command("connect");
  assert.equal(hub.requests.length, 0);
  assert.deepEqual(f.renders, []);
  f.ui.approved = true;
  await f.command("connect");
  await until(() => f.statuses.get(badge) === "[success:Hub: Connected]", "successful backfill");
  assert.deepEqual(hub.requests.slice(0, 2).map(route), handshake);
  assert.ok(hub.requests.slice(0, 3).every(({ session }) => session === undefined), "reads don't open a Hub session");
  assert.match(hub.primary.session, uuidv4, "the first real Todo backfill materialized the agent's Hub session");
  assert.ok(f.session.getActiveToolNames().includes("notes"));
  assert.ok(!f.session.getCallableToolNames().includes("notes"));
  assert.ok(!f.session.getAllTools().some(({ name }) => name === "hub_notes"), "no legacy alias is registered");
  assert.match(f.renders.join("\n"), /Hub agent token \(hidden\)/);
  assert.ok(!f.renders.join("\n").includes(hub.token));
  const [item] = hub.records.values();
  assert.deepEqual(item, { id: item.id, title: "Existing item", status: "todo", description: "Shared task detail", version: 1 });
  assert.ok(!hub.writes().some(({ body }) => /private/.test(body)));
  await todo({ action: "update", id: 1, status: "in_progress", subject: "Changed item" });
  await until(() => latestTodo(hub, item.id)?.status === "in_progress", "in-progress update");
  await todo({ action: "create", subject: "Abandoned branch item" });
  await until(() => hub.records.size === 2, "alternate branch item");
  const writeCount = hub.writes().length;
  await f.session.navigateTree(base, { summarize: false });
  const [snap] = (await todo({ action: "list" })).tasks;
  assert.equal(snap.status, "pending");
  assert.equal(hub.writes().length, writeCount, "tree navigation and reads send no writes");
  await todo({ action: "update", id: 1, owner: "local-only owner" });
  assert.equal(hub.writes().length, writeCount, "a local-only change does not fork the remote task");
  await todo({ action: "update", id: 1, description: "Branch-specific description" });
  await until(() => hub.records.size === 3, "copy on first edited inherited task");
  const copy = [...hub.records.values()].find((r) => r.description === "Branch-specific description");
  assert.notEqual(copy.id, item.id);
  await todo({ action: "create", subject: "Current branch item" });
  await until(() => hub.records.size === 4, "distinct branch UUID");
  const current = [...hub.records.values()].find(({ title }) => title === "Current branch item");
  await todo({ action: "delete", id: 2 });
  await until(() => !hub.records.has(current.id), "delete removes the owned row");
  await todo({ action: "clear" });
  await until(() => !hub.records.has(copy.id), "clear removes the copy but not its parent");
  assert.equal(hub.records.get(item.id).status, "in_progress");
  assert.equal(latestTodo(hub, [...hub.records.values()].find(({ title }) => title === "Abandoned branch item").id).status, "todo");
  await todo({ action: "create", subject: `After clear\n${"é".repeat(100)}` });
  await until(() => hub.records.size === 3, "distinct UUID after #1 is reused");
  assert.deepEqual((await todo({ action: "list" })).tasks.map(({ id }) => id), [1]);
  const lastId = [...hub.records.values()].find(({ title }) => title.startsWith("After clear")).id;
  await f.command("disconnect");
  assert.equal(f.statuses.get(badge), "[dim:Hub: Disconnected]");
  assert.ok(!f.session.getActiveToolNames().includes("notes"));
  assert.equal(f.session.getAllTools().find(({ name }) => name === "notes")?.exposure, "hidden");
  const offlineCount = hub.requests.length;
  await todo({ action: "clear" });
  assert.equal(hub.requests.length, offlineCount);
  await f.command("connect");
  await until(() => !hub.records.has(lastId), "reconnect reconciles the offline clear");
  assert.ok(f.session.getActiveToolNames().includes("notes"), "reconnect restores the Notes tool");
  assert.equal(hub.records.get(item.id).title, "Changed item", "clearing an older branch preserves the last mirrored title");
  assert.equal(hub.records.size, 2);
  assert.equal(f.statuses.get("unrelated"), "Keep this badge");
  assert.ok(!JSON.stringify(f.notices).includes(hub.token));
  assert.ok(!(await readFile(f.manager.getSessionFile(), "utf8")).includes(hub.token));
});

test("Pi Notes use the connected scope, keep preconditions, and replay an uncertain write exactly once", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t);
  const f = await piFixture(t, hub);
  await f.command("connect");
  const notes = (args) => f.invoke("notes", args);
  assert.equal((await notes({ action: "list", scope: "project", prefix: "Design + %&/" })).isError, false);
  assert.ok(f.declared.at(-1).includes("notes"), "the model receives the new tool name");
  assert.deepEqual(hub.requests.map(route), [...handshake, `GET ${notesPath}/objects?scope=project&prefix=Design+%2B+%25%26%2F`]);
  assert.equal((await notes({ action: "list", scope: "workspace" })).isError, false);
  assert.equal(route(hub.requests.at(-1)), `GET ${notesPath}/objects?scope=workspace`);
  assert.equal((await notes({ action: "list" })).isError, false);
  assert.equal(route(hub.requests.at(-1)), `GET ${notesPath}/objects?scope=session`);
  assert.equal(hub.primary.session, undefined, "connected and browsing, but no Hub work session yet");
  const was = hub.requests.length;
  for (const scope of ["project", "workspace"]) assert.equal((await notes({ action: "create", scope, key: "test.md", text: "Denied" })).isError, true);
  assert.equal((await notes({ action: "read", key: "../outside.md" })).isError, true);
  assert.equal(hub.requests.length, was);
  const key = "R&D +100%.md", start = "# Test\r\nStatus: draft\n";
  assert.equal((await notes({ action: "create", key, text: start })).isError, false);
  assert.equal(hub.notes.get(key).text, start);
  const hubSession = hub.primary.session;
  assert.match(hubSession, uuidv4, "the first successful Notes write created the agent's session");
  assert.equal((await f.invoke("task_update", { action: "create", subject: "Shares the Notes work session" })).isError, false);
  await until(() => hub.records.size === 1, "Todo reaches the same agent work session");
  assert.equal(hub.writes().at(-1).session, hubSession);
  const first = await notes({ action: "read", key, offset: 1, limit: 1 });
  assert.match(textOf(first), /# Test\r\n$/);
  assert.equal(first.details.nextOffset, 2);
  const { ref } = first.details;
  const second = await notes({ action: "read", ref, offset: first.details.nextOffset, limit: 1 });
  assert.match(textOf(second), /Status: draft\n$/);
  const edits = [{ oldText: "Status: draft", newText: "Status: ready" }];
  const beforeObsolete = hub.requests.length;
  for (const removed of [{ action: "read_whole", key }, { action: "read_page", entryId: ref.entryId },
    { action: "edit", key, entryId: ref.entryId, etag: ref.etag, edits }, { action: "edit", edits }]) {
    assert.equal((await notes(removed)).isError, true);
  }
  assert.equal(hub.requests.length, beforeObsolete, "removed action/argument forms do not dispatch to the Hub");
  const edit = { action: "edit", ref, edits };
  hub.loseNoteResponse = true;
  const uncertain = await notes(edit);
  assert.ok(uncertain.isError);
  const requestId = /requestId ([0-9a-f-]{36})/.exec(textOf(uncertain))?.[1];
  assert.match(requestId, uuidv4);
  const repeat = await notes(edit);
  assert.equal(repeat.isError, true);
  assert.match(textOf(repeat), new RegExp(requestId));
  assert.equal((await notes({ action: "retry", requestId })).isError, false);
  assert.equal(hub.notes.get(key).saves, 2, "replay did not create another version");
  assert.match(textOf(await notes(edit)), /etag changed/i);
  assert.match(textOf(await notes({ action: "read", key })), /Status: ready\n$/);
  assert.equal(route(hub.requests.at(-1)), `GET ${notesPath}/object?scope=session&key=R%26D+%2B100%25.md`);

  const count = hub.requests.length;
  await f.session.reload();
  await f.setModel();
  assert.equal(f.statuses.get(badge), "[dim:Hub: Disconnected]");
  assert.ok(!f.session.getActiveToolNames().includes("notes"));
  assert.ok(!f.session.getAllTools().some(({ name }) => name === "notes"));
  const offline = await f.invoke("task_update", { action: "create", subject: "After reload is local" });
  assert.equal(offline.isError, false);
  assert.equal(hub.requests.length, count);
  assert.ok(!f.declared.at(-1).includes("notes"));
  assert.ok(!(await readFile(f.manager.getSessionFile(), "utf8")).includes(hub.token));
});

test("Notes search results open by stable reference and edits keep their exact preconditions", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t), f = await piFixture(t, hub);
  const call = (args) => f.invoke("notes", args);
  const ok = async (args) => {
    const result = await call(args);
    assert.equal(result.isError, false, textOf(result));
    return result;
  };
  await f.command("connect");
  const key = "Guide/Release draft.md", query = "release window", original = "# Guide\nConfirm the release window.\nStatus: draft\n";
  await ok({ action: "mkdir", key: "Guide/" });
  const draft = (await ok({ action: "create", key, text: original })).details;
  const found = await ok({ action: "search", query, limit: 1 });
  const { results: [hit], nextCursor } = JSON.parse(textOf(found));
  const ref = { scope: "session", key, entryId: draft.id, etag: draft.etag };
  assert.deepEqual(hit, { title: "Release draft.md", ref, snippet: query, matchedIn: ["body"], humanHref: draft.humanHref, handoffLink: draft.handoffLink });
  assert.equal(nextCursor, null);
  assert.equal(found.details.results[0].object.id, ref.entryId, "full metadata remains available in details");
  assert.deepEqual(draft.ref, ref);
  const numRequests = hub.requests.length;
  for (const input of [{ ref, key }, { ref, etag: draft.etag }, { ref: { ...ref, key: "../elsewhere.md" } }]) {
    const rejected = await call({ action: "read", ...input });
    assert.ok(rejected.isError);
    assert.ok(!textOf(rejected).includes(hub.token));
  }
  assert.equal(hub.requests.length, numRequests, "ambiguous or invalid references never dispatch");
  const read = (value) => ok({ action: "read", ref: value });
  const page = await read(hit.ref);
  assert.equal(route(hub.requests.at(-1)), `GET ${notesPath}/pages/${draft.id}`);
  assert.ok(textOf(page).endsWith(original));
  assert.deepEqual(page.details.ref, ref);
  const edits = [{ oldText: "Status: draft", newText: "Status: ready" }];
  const edit = (value) => call({ action: "edit", ref: value, edits });
  const changed = `${original}Another author's change.\n`;
  hub.notes.get(key).text = changed;
  assert.match(textOf(await edit(page.details.ref)), /etag changed/i);
  assert.equal(hub.notes.get(key).text, changed);
  assert.equal(hub.requests.at(-1).headers["if-match"], draft.etag);
  assert.equal(hub.requests.at(-1).headers["x-erica-expected-entry-id"], draft.id);
  const refreshed = await read(hit.ref);
  assert.equal(refreshed.details.ref.etag, etag(changed));
  const saved = await ok({ action: "edit", ref: refreshed.details.ref, edits });
  const updated = changed.replace("Status: draft", "Status: ready");
  assert.equal(hub.notes.get(key).text, updated);
  assert.deepEqual(saved.details.ref, { ...ref, etag: etag(updated) });
  const renamed = "Guide/Renamed draft.md";
  hub.notes.set(renamed, hub.notes.get(key)); hub.notes.delete(key);
  const replacement = (await ok({ action: "create", key, text: updated })).details;
  assert.notEqual(replacement.id, draft.id);
  const oldLocation = await read(hit.ref);
  assert.equal(oldLocation.details.entryId, draft.id, "the old reference reads the renamed note, not the replacement");
  assert.equal(oldLocation.details.etag, replacement.etag, "identical bytes still do not authorize editing another note");
  assert.match(textOf(await edit(oldLocation.details.ref)), /etag changed/i);
  assert.equal(hub.notes.get(key).saves, 1);
  const scoped = await ok({ action: "search", scope: "session", query });
  const relocated = JSON.parse(textOf(scoped)).results.find(({ ref }) => ref.entryId === draft.id);
  assert.equal(relocated.ref.key, renamed);
  await ok({ action: "edit", ref: (await read(relocated.ref)).details.ref, edits: [{ oldText: "Status: ready", newText: "Status: verified" }] });
  assert.equal(hub.notes.get(renamed).text, updated.replace("Status: ready", "Status: verified"));
  assert.equal(hub.notes.get(key).text, updated);
});

test("Pi pages a Notes reference by stable ID and never combines revisions", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t), f = await piFixture(t, hub);
  await f.command("connect");
  const notes = (args) => f.invoke("notes", args);
  const ok = async (args) => {
    const result = await notes(args);
    assert.equal(result.isError, false, textOf(result));
    return result;
  };
  const oldKey = "draft.md", key = "New name.md", original = "Runbook\r\nStep one\r\nStep two\nLast line";
  const draft = (await ok({ action: "create", key: oldKey, text: "Runbook\nOld content" })).details;
  const { ref } = (await ok({ action: "search", query: "Runbook" })).details.results[0];
  const object = hub.notes.get(oldKey);
  object.text = original;
  hub.notes.delete(oldKey); hub.notes.set(key, object);
  const lineRoute = `GET ${notesPath}/pages/${draft.id}/lines`;
  const first = await ok({ action: "read", ref, limit: 2 });
  assert.equal(route(hub.requests.at(-1)), `${lineRoute}?offset=1&limit=2`);
  assert.equal(hub.requests.at(-1).headers["if-match"], undefined);
  assert.ok(textOf(first).endsWith("Runbook\r\nStep one\r\n"));
  assert.deepEqual(first.details, { key, scope: "session", entryId: draft.id, etag: etag(original), offset: 1, lines: 2, nextOffset: 3,
    ref: { key, scope: "session", entryId: draft.id, etag: etag(original) } });
  const second = await ok({ action: "read", ref: first.details.ref, offset: first.details.nextOffset, limit: 2 });
  assert.equal(route(hub.requests.at(-1)), `${lineRoute}?offset=3&limit=2`);
  assert.equal(hub.requests.at(-1).headers["if-match"], first.details.ref.etag);
  assert.equal(second.details.nextOffset, null);
  assert.ok(textOf(second).endsWith("Step two\nLast line"));
  const beforePublish = hub.requests.length;
  assert.match(textOf(await notes({ action: "publish", scope: "project", key: "copy.md", entryId: draft.id, etag: first.details.etag })), /read the whole source/i);
  assert.equal(hub.requests.length, beforePublish, "partial reads cannot witness a full publication");
  object.text = original.replace("Step two", "Another revision");
  const stale = await notes({ action: "read", ref: first.details.ref, offset: first.details.nextOffset });
  assert.equal(stale.isError, true);
  assert.match(textOf(stale), /discard the partial read and restart at line 1/i);
  assert.equal(hub.requests.length, beforePublish + 1, "never fetch new content on a stale continuation");
  const restarted = await ok({ action: "read", ref: first.details.ref, offset: 1, limit: 20 });
  assert.equal(restarted.details.nextOffset, null);
  assert.equal(restarted.details.etag, etag(object.text));
  const shared = (await ok({ action: "publish", scope: "project", key: "copy.md", entryId: draft.id, etag: restarted.details.etag })).details;
  const scoped = await ok({ action: "read", ref: { ...shared.ref, scope: "session", key: "old.md" }, limit: 1 });
  assert.equal(scoped.details.ref.scope, "project", "server-resolved scope replaces stale hints");
  assert.equal(scoped.details.ref.key, "copy.md");
  const beforeDenied = hub.requests.length;
  hub.override = (hit, res) => {
    if (!hit.path.endsWith("/lines")) return;
    fail(res, 404, "not_found");
    return true;
  };
  const unavailable = await notes({ action: "read", ref, limit: 2 });
  assert.equal(unavailable.isError, true);
  assert.equal(hub.requests.length, beforeDenied + 1, "no fallback to body or by-key on a missing or denied route");
});

test("Notes provides copy-ready Wiki links that survive rename and mirror in existing Todo descriptions", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t), f = await piFixture(t, hub);
  await f.command("connect");
  const invoke = async (tool, args) => {
    const result = await f.invoke(tool, args);
    assert.equal(result.isError, false, textOf(result));
    return result;
  };
  const query = "Handoff evidence", key = "migration.md";
  const { id, handoffLink, humanHref } = (await invoke("notes", { action: "create", key, text: `# ${query}\n\nSchema diff verified.` })).details;
  const href = wikiHref(id);
  assert.equal(handoffLink, `[Open handoff note](${href})`);
  assert.equal(humanHref, `${hub.origin}${href}`);
  const previous = "Run the integration tests next.";
  const todo = (args) => invoke("task_update", args);
  await todo({ action: "create", subject: "Verify the migration", description: previous });
  const { description } = (await todo({ action: "get", id: 1 })).details.tasks[0];
  assert.equal(description, previous);
  const linked = `${handoffLink}\n\n${description}`;
  await todo({ action: "update", id: 1, description: linked });
  await until(() => [...hub.records.values()][0]?.description === linked, "exact Markdown in the mirrored description");
  assert.equal((await todo({ action: "get", id: 1 })).details.tasks[0].description, linked);
  const page = hub.notes.get(key);
  hub.notes.delete(key); hub.notes.set("Renamed migration.md", page);
  const search = () => invoke("notes", { action: "search", query });
  const result = await search();
  assert.equal(JSON.parse(textOf(result)).results[0].handoffLink, handoffLink);
  assert.equal(result.details.results[0].ref.key, "Renamed migration.md");
  const { versions } = (await invoke("notes", { action: "history", entryId: id })).details;
  assert.equal(versions[0].handoffLink, `[Open saved note version](${href}/versions/${versions[0].versionId})`);
  for (const nonCanonical of [`${href}?tracking=1`, `${href}#heading`, `${href}/versions/${randomUUID()}`, wikiHref(randomUUID()), `/wiki/${id}`]) {
    page.humanHref = nonCanonical;
    const hit = (await search()).details.results[0];
    assert.equal(hit.humanHref, `${hub.origin}${nonCanonical}`);
    assert.equal(hit.handoffLink, undefined, "only canonical links to the matching Wiki identity become Todo links");
  }
  assert(hub.requests.every(({ path }) => path.startsWith("/api/agent/v1/")), "browser destinations are never fetched with the agent token");
});

test("Notes refuses a reference containing the credential without echoing it or making a request", async (t) => {
  // Direct test: don't insert a credential into the fake model's tool-call history to exercise the pure guard.
  const hub = await mockHub(t);
  const client = new HubClient(parseHubAddress(hub.origin), hub.token, () => {});
  t.after(() => client.close());
  const pairing = new Pairing(client, await client.context());
  const result = await createNotesTool(pairing, "test-session").execute("fixture", {
    action: "read", ref: { scope: "session", key: `${hub.token}.md`, entryId: randomUUID(), etag: etag("") },
  }, undefined, undefined, { sessionManager: { getSessionId: () => "test-session" } });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /token cannot be used as request data/i);
  assert.ok(!JSON.stringify(result).includes(hub.token));
  assert.deepEqual(hub.requests.map(route), [handshake[0]]);
});

test("paired Wiki publishes one reviewed revision, preserves history, and isolates a second registration", { timeout: 30_000 }, async (t) => {
  const hub = await mockHub(t), f = await piFixture(t, hub);
  const call = (p) => f.invoke("notes", p);
  const ok = async (p) => { const result = await call(p); assert.equal(result.isError, false, textOf(result)); return result; };
  const rejected = async (p, why) => { const result = await call(p); assert.equal(result.isError, true); assert.match(textOf(result), why); };
  await f.command("connect"); await f.command("status");
  const pairing = f.notices.at(-1);
  assert.ok(pairing.includes(hub.primary.id) && pairing.includes(hub.primary.workspaceRef));
  assert.ok(!pairing.includes("/board?") && !hub.primary.session);
  const draft = (await ok({ action: "create", key: "runbook.md", text: "Runbook: first version\r\n" })).details;
  const secret = (await ok({ action: "create", key: "private.md", text: "Runbook: private draft" })).details;
  await f.command("status"); assert.ok(f.notices.at(-1).includes(`${hub.origin}/board?agent=${hub.primary.id}&session=${hub.primary.session}`));
  const publish = { action: "publish", scope: "project", key: "runbook.md", entryId: draft.id, etag: draft.etag };
  await rejected(publish, /Read the whole source/);
  const reviewed = (await ok({ action: "read", key: "runbook.md" })).details;
  const copy = (await ok(publish)).details;
  assert.notEqual(copy.id, draft.id); assert.equal(copy.humanHref, `${hub.origin}${wikiHref(copy.id)}`);
  await rejected(publish, /exists already|ETag changed/i);
  await ok({ action: "edit", ref: reviewed.ref, edits: [{ oldText: "first", newText: "second" }] });
  await rejected(publish, /source changed/i);
  const current = (await ok({ action: "read", entryId: draft.id })).details;
  const versions = (await ok({ action: "history", entryId: draft.id })).details;
  assert.deepEqual(versions.versions.map((v) => v.sequence), ["2", "1"]);
  assert.ok(versions.versions.every((v) => v.savedByLabel && v.humanHref === `${hub.origin}${wikiHref(draft.id)}/versions/${v.versionId}`));
  const older = (await ok({ action: "history", entryId: draft.id, before: "2" })).details.versions;
  assert.deepEqual(older.map((v) => v.versionId), [versions.versions[1].versionId]);
  const versionId = older[0].versionId;
  const beforeInvalidRead = hub.requests.length;
  await rejected({ action: "read", entryId: draft.id, versionId, limit: 1 }, /omit offset and limit/);
  assert.equal(hub.requests.length, beforeInvalidRead);
  const savedVersion = await ok({ action: "read", ref: reviewed.ref, versionId });
  assert.ok(textOf(savedVersion).endsWith("first version\r\n"));
  assert.equal(savedVersion.details.versionId, versionId);
  assert.equal(savedVersion.details.ref, undefined, "a historical read does not return a mutable current reference");
  const named = { ...publish, scope: "workspace", workspaceRef: hub.primary.workspaceRef, versionId };
  await rejected({ ...named, workspaceRef: randomUUID() }, /granted named workspace/);
  assert.equal((await ok({ action: "mkdir", scope: "workspace", workspaceRef: named.workspaceRef, key: "Guides/" })).details.key, "Guides/");
  const versionCopy = (await ok({ ...named, key: "Guides/runbook.md" })).details;
  assert.equal(versionCopy.etag, draft.etag); assert.notEqual(versionCopy.id, copy.id);
  const replace = { ...publish, etag: current.etag, destEntryId: copy.id, destEtag: copy.etag };
  await rejected(replace, /distinct destination/); await ok({ action: "read", entryId: copy.id });
  const saved = (await ok(replace)).details; assert.equal(saved.id, copy.id); assert.equal(saved.etag, current.etag);
  await rejected({ action: "archive", entryId: copy.id, etag: copy.etag, archived: true }, /etag changed/i);
  let cursor; const visible = new Set();
  do {
    const page = (await ok({ action: "search", query: "Runbook", limit: 1, ...(cursor && { cursor }) })).details;
    assert.equal(page.results.length, 1); assert.ok(!visible.has(page.results[0].entryId));
    visible.add(page.results[0].entryId); cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(visible, new Set([copy.id, versionCopy.id, draft.id, secret.id]));
  const scoped = (await ok({ action: "search", scope: "project", query: "Runbook" })).details;
  assert.deepEqual(scoped.results.map((hit) => hit.object.id), [copy.id]);
  const sharedRef = scoped.results[0].ref;
  assert.equal(sharedRef.scope, "project");
  assert.ok(textOf(await ok({ action: "read", ref: sharedRef })).endsWith("second version\r\n"));
  const beforeEdit = hub.requests.length;
  await rejected({ action: "edit", ref: sharedRef, edits: [{ oldText: "second", newText: "third" }] }, /Only session drafts/);
  assert.equal(hub.requests.length, beforeEdit);
  await ok({ action: "archive", entryId: copy.id, etag: saved.etag, archived: true });
  assert.equal((await ok({ action: "search", scope: "project", query: "Runbook" })).details.results.length, 0);
  assert.ok(textOf(await ok({ action: "read", entryId: copy.id })).endsWith("second version\r\n"));
  await ok({ action: "archive", entryId: copy.id, etag: saved.etag, archived: false });
  await f.command("disconnect"); const other = hub.register(); f.ui.token = other.token; await f.command("connect");
  const hits = (await ok({ action: "search", query: "Runbook" })).details;
  assert.equal(hits.totalCount, 1); assert.deepEqual(hits.results.map((v) => [v.entryId, v.scope, v.humanHref]), [[copy.id, "project", saved.humanHref]]);
  for (const entryId of [secret.id, draft.id, versionCopy.id]) await rejected({ action: "read", entryId }, /not found|grant/i);
  assert.equal(other.session, undefined, "pairing, searching and reading never create a work session");
  assert(hub.requests.every(({ path }) => path.startsWith("/api/agent/v1/")), "browser links never receive authenticated requests");
});

test("uncertain or failed Todo sync leaves local state and reconciles the same ID and version", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t);
  const f = await piFixture(t, hub);
  await f.command("connect");
  hub.loseTodoResponse = true;
  const local = await f.invoke("task_update", { action: "create", subject: "Commits despite lost response" });
  assert.equal(local.isError, false);
  await until(() => hub.records.size === 1 && f.statuses.get(badge) === "[success:Hub: Connected]", "reconciled lost Todo response");
  assert.equal(hub.writes().length, 1);
  const [row] = hub.records.values();
  hub.override = (hit, res) => { if (hit.path.startsWith(todosPath)) { fail(res, 503); return true; } };
  assert.equal((await f.invoke("task_update", { action: "update", id: 1, status: "in_progress" })).isError, false);
  await until(() => f.statuses.get(badge) === "[warning:Hub: Sync issue]", "unavailable amber state");
  assert.equal(hub.records.get(row.id).status, "todo");
  const pendingPut = hub.writes().at(-1);
  hub.override = undefined;
  await f.command("retry");
  await until(() => hub.records.get(row.id).status === "in_progress", "retried pending operation");
  assert.equal(hub.writes().at(-1).path, pendingPut.path);
  assert.equal(hub.writes().at(-1).body, pendingPut.body);
  await until(() => f.statuses.get(badge) === "[success:Hub: Connected]", "recovered green state");
  const remote = hub.records.get(row.id);
  hub.records.set(row.id, { ...remote, title: "Elsewhere", version: remote.version + 1 });
  assert.equal((await f.invoke("task_update", { action: "delete", id: 1 })).isError, false);
  await until(() => f.statuses.get(badge) === "[warning:Hub: Sync issue]", "conflict amber state");
  assert.equal(hub.records.get(row.id).title, "Elsewhere");
  assert.equal(hub.requests.at(-1).method, "DELETE");
  assert.equal(hub.requests.at(-1).headers["if-match"], `"${remote.version}"`);
  await f.command("disconnect"); await f.command("connect");
  await until(() => f.statuses.get(badge) === "[warning:Hub: Sync issue]", "reconnection did not silently rebase the stale delete");
  assert.equal(hub.records.get(row.id).title, "Elsewhere");
  assert.equal(hub.requests.at(-1).headers["if-match"], `"${remote.version}"`);
});

test("no token is sent to a redirect or exposed in returned data; 401 drops the Pi binding", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t);
  const target = await mockHub(t);
  const f = await piFixture(t, hub);
  const redirect = `${target.origin}/redirect-${randomUUID()}`;
  hub.override = (_hit, res) => { send(res, 307, {}, { location: redirect }); return true; };
  await f.command("connect");
  assert.equal(f.statuses.get(badge), "[dim:Hub: Disconnected]");
  assert.deepEqual(target.requests.map(({ method, path }) => ({ method, path })), []);
  assert.ok(!f.session.getActiveToolNames().includes("notes"));
  hub.override = undefined;
  await f.command("connect");
  hub.override = (hit, res) => {
    if (hit.path !== `${notesPath}/objects`) return;
    const data = JSON.stringify({ ...listNotes, objects: [{ key: `${hub.token}.md`, id: randomUUID(), etag: etag(""), size: 0, contentType: "text/markdown" }] });
    const escaped = `\\u${hub.token.charCodeAt(0).toString(16).padStart(4, "0")}${hub.token.slice(1)}`;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(data.replace(hub.token, escaped));
    return true;
  };
  const reflected = await f.invoke("notes", { action: "list" });
  assert.equal(reflected.isError, true);
  assert.ok(!textOf(reflected).includes(hub.token));
  assert.equal(f.statuses.get(badge), "[success:Hub: Connected]");
  hub.override = (_hit, res) => { send(res, 401, { reflected: hub.token }); return true; };
  const read = await f.invoke("notes", { action: "list" });
  assert.equal(read.isError, true);
  assert.equal(f.statuses.get(badge), "[dim:Hub: Disconnected]");
  assert.ok(!f.session.getActiveToolNames().includes("notes"));
  assert.ok(!textOf(read).includes(hub.token));
  const count = hub.requests.length;
  assert.equal((await f.invoke("task_update", { action: "create", subject: "Offline after rejected credentials" })).isError, false);
  const client = new HubClient(parseHubAddress(hub.origin), hub.token, () => {});
  client.close();
  await assert.rejects(client.listTodos(), /cancelled/);
  assert.equal(hub.requests.length, count);
});

test("pairing reports old or disabled deployments without retrying another API or writing", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t);
  const f = await piFixture(t, hub);
  assert.equal((await f.invoke("task_update", { action: "create", subject: "Keeps working without v1" })).isError, false);
  const probe = await fetch(hub.origin);
  assert.equal(probe.status, 404);
  await probe.text();
  assert.deepEqual(hub.requests, [], "an unrelated localhost probe is not a Hub request");
  for (const [status, code, diagnostic] of [[404, "not_found", /Could not verify Hub v1/],
    [503, "agent_work_context_not_enabled", /migration 1114/]]) {
    const before = hub.requests.length;
    hub.override = (_hit, res) => { send(res, status, { error: { code, message: hub.token } }); return true; };
    await f.command("connect");
    assert.deepEqual(hub.requests.slice(before).map(route), [handshake[0]], "no fallback scope or API");
    assert.match(f.notices.at(-1), diagnostic);
    assert.ok(!f.notices.at(-1).includes(hub.token));
    assert.ok(!f.session.getActiveToolNames().includes("notes"));
    assert.equal(f.statuses.get(badge), "[dim:Hub: Disconnected]");
  }
  assert.equal(hub.primary.session, undefined);
  assert.equal(hub.records.size, 0);
  assert.equal((await f.invoke("task_update", { action: "list" })).details.tasks.length, 1);
});

test("ambiguous workspace assignment does not create a session, and the local Todo survives", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t);
  const f = await piFixture(t, hub);
  await f.command("connect");
  assert.deepEqual(hub.requests.map(route), handshake);
  hub.override = (hit, res) => {
    if (hit.method !== "PUT") return;
    fail(res, 409, "agent_workspace_ambiguous");
    return true;
  };
  assert.equal((await f.invoke("task_update", { action: "create", subject: "Waiting for an unambiguous workspace" })).isError, false);
  await until(() => f.statuses.get(badge) === "[warning:Hub: Sync issue]", "visible assignment issue");
  assert.match(f.notices.at(-1), /more than one assigned workspace/);
  assert.equal(hub.primary.session, undefined);
  const original = hub.writes()[0];
  assert.equal(hub.requests.length, handshake.length + 1, "does not guess a scope after denial");
  hub.override = undefined;
  await f.command("retry");
  await until(() => f.statuses.get(badge) === "[success:Hub: Connected]", "successful retry of a known pending write");
  assert.match(hub.primary.session, uuidv4);
  assert.equal(hub.records.size, 1);
  assert.equal(route(hub.writes().at(-1)), route(original));
  assert.equal(hub.writes().at(-1).body, original.body);
});

test("an independent registration at the same Hub does not reuse another agent's Todo IDs", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t);
  const f = await piFixture(t, hub);
  await f.invoke("task_update", { action: "create", subject: "Same checklist, different registration" });
  await f.command("connect");
  await until(() => f.statuses.get(badge) === "[success:Hub: Connected]", "first agent's checklist");
  await f.command("disconnect");
  const originalId = [...hub.records.keys()][0];
  f.ui.token = hub.rotate();
  await f.command("connect");
  await until(() => f.statuses.get(badge) === "[success:Hub: Connected]", "same registration after rotation");
  assert.deepEqual([...hub.records.keys()], [originalId]);
  assert.equal(hub.writes().length, 1, "rotation does not duplicate or republish");
  await f.command("disconnect");
  const other = hub.register();
  f.ui.token = other.token;
  await f.command("connect");
  await until(() => f.statuses.get(badge) === "[success:Hub: Connected]", "second agent's checklist");
  assert.equal(other.records.size, 1);
  assert.notEqual(other.session, hub.primary.session);
  assert.notEqual([...other.records.keys()][0], [...hub.records.keys()][0]);
  assert.ok(!(await readFile(f.manager.getSessionFile(), "utf8")).includes(other.token));
});

test("clear persists selected deletes, retries the exact version after rotation, and leaves unrelated Done rows", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t), f = await piFixture(t, hub);
  const todo = async (args) => { const v = await f.invoke("task_update", args); assert.equal(v.isError, false, textOf(v)); };
  const independent = { id: randomUUID(), title: "Other work", status: "done", version: 7 };
  hub.records.set(independent.id, independent);
  await todo({ action: "create", tasks: [{ subject: "Build" }, { subject: "Check" }] });
  await todo({ action: "create", subject: "Ship", description: "Run both checks", blockedBy: [1, 2] });
  await f.command("connect");
  await until(() => hub.records.size === 4 && f.statuses.get(badge) === "[success:Hub: Connected]", "dependencies backfilled in order");
  const byTitle = (s) => [...hub.records.values()].find((r) => r.title === s);
  const build = byTitle("Build"), check = byTitle("Check"), ship = byTitle("Ship");
  assert.deepEqual(new Set(deps(ship)), new Set([build.id, check.id]));
  await todo({ action: "update", id: 1, status: "completed" });
  await until(() => hub.records.get(build.id)?.status === "done", "complete retains its row");
  await todo({ action: "delete", id: 2 });
  await until(() => f.statuses.get(badge) === "[warning:Hub: Sync issue]", "a referenced prerequisite cannot be deleted");
  assert.equal(hub.records.get(ship.id).status, "todo");
  let deny = false;
  hub.override = (hit, res) => {
    if (hit.method !== "DELETE") return;
    if (deny) { fail(res, 503); return true; }
    assert.equal(hit.path, `${todosPath}/${ship.id}`, "dependent deleted first");
    deny = true; hub.loseDeleteResponse = true;
  };
  await todo({ action: "clear" });
  await until(() => !hub.records.has(ship.id) && f.statuses.get(badge) === "[warning:Hub: Sync issue]", "lost delete receipt retained");
  await f.command("disconnect");
  const dir = join(f.agentDir, "factorio-hub"), files = (await readdir(dir)).filter((n) => n.endsWith(".json"));
  assert.equal(files.length, 1);
  const file = join(dir, files[0]), disk = await readFile(file, "utf8");
  assert.ok(!disk.includes(hub.token)); assert.equal((await stat(file)).mode & 0o077, 0);
  assert.deepEqual(JSON.parse(disk).pending, { kind: "delete", id: ship.id, version: 1 });
  hub.override = undefined; f.ui.token = hub.rotate();
  const before = hub.requests.length;
  await f.command("connect");
  await until(() => hub.records.size === 1 && f.statuses.get(badge) === "[success:Hub: Connected]", "recovered clear under new token");
  assert.deepEqual([...hub.records.values()], [independent]);
  const deletes = hub.requests.slice(before).filter((r) => r.method === "DELETE");
  assert.deepEqual(deletes.map((r) => [r.path, r.headers["if-match"]]).sort(), [[ship.id, 1], [build.id, 2], [check.id, 1]].map(([id, v]) => [`${todosPath}/${id}`, `"${v}"`]).sort());
  assert.equal(deletes[0].path, `${todosPath}/${ship.id}`);
  assert.equal(JSON.parse(await readFile(file, "utf8")).pending, null);
});

test("preview rows are recognized by credential and birth once; old deletions stay Done", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t), f = await piFixture(t, hub);
  const birth = randomUUID(), session = f.manager.getSessionId();
  const namespace = createHash("sha256").update(JSON.stringify(["factorio.hub.agent.v1", hub.origin, hub.token])).digest("hex");
  function previewId(local) {
    const buf = createHash("sha256").update(JSON.stringify(["pi-factorio.hub.todo.v1", namespace, session, birth, local])).digest();
    buf[6] = (buf[6] & 15) | 64; buf[8] = (buf[8] & 63) | 128;
    return buf.subarray(0, 16).toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  }
  const tasks = [1, 2].map((id) => ({ id, subject: "Same title", status: "pending", description: "Now shared" }));
  f.manager.appendCustomEntry("factorio.todo.v1", { version: 1, nextId: 3, revision: birth, tasks });
  f.manager.appendCustomEntry("factorio.todo.v1", { version: 1, nextId: 3, revision: randomUUID(), tasks: [tasks[0], { ...tasks[1], status: "deleted" }] });
  for (const local of [1, 2]) hub.records.set(previewId(local), { id: previewId(local), title: "Same title", status: local === 1 ? "todo" : "done", version: 3 });
  await f.command("connect");
  await until(() => f.statuses.get(badge) === "[success:Hub: Connected]", "adopt preview checklist");
  assert.equal(hub.records.size, 2); assert.equal(hub.records.get(previewId(1)).description, "Now shared");
  assert.equal(hub.records.get(previewId(2)).version, 3); assert.equal(hub.records.get(previewId(2)).status, "done");
  await f.command("disconnect"); f.ui.token = hub.rotate(); await f.command("connect");
  assert.equal((await f.invoke("task_update", { action: "clear" })).isError, false);
  await until(() => hub.records.size === 1, "only adopted, live row cleared after rotation");
  assert.deepEqual([...hub.records.keys()], [previewId(2)]);
});

test("RPC cannot collect a Hub token or activate Notes", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t);
  const rpc = await piFixture(t, hub, "rpc");
  await rpc.command("connect");
  assert.deepEqual(rpc.renders, []);
  assert.match(rpc.notices.at(-1), /terminal UI/);
  assert.deepEqual(hub.requests, []);
  assert.ok(!rpc.session.getActiveToolNames().includes("notes"));
});

test("disconnect aborts an in-flight mirror write and never dispatches queued writes", { timeout: 20_000 }, async (t) => {
  const hub = await mockHub(t);
  const f = await piFixture(t, hub);
  await f.command("connect");
  const started = Promise.withResolvers(), closed = Promise.withResolvers(), release = Promise.withResolvers(), settled = Promise.withResolvers();
  t.after(() => release.resolve());
  hub.override = async (hit, res) => {
    if (hit.method !== "PUT") return;
    res.once("close", closed.resolve);
    started.resolve();
    await release.promise;
    send(res, 503, {});
    settled.resolve();
    return true;
  };
  assert.equal((await f.invoke("task_update", { action: "create", tasks: [{ subject: "First" }, { subject: "Queued" }] })).isError, false);
  await started.promise;
  assert.match(f.statuses.get(badge), /Syncing 2/);
  await f.command("disconnect");
  await closed.promise;
  release.resolve();
  await settled.promise;
  assert.equal(hub.writes().length, 1);
  assert.equal(f.statuses.get(badge), "[dim:Hub: Disconnected]");
  const local = await f.invoke("task_update", { action: "list" });
  assert.equal(local.details.tasks.length, 2);
  assert.equal(hub.writes().length, 1);
  assert.ok(!f.declared.at(-1).includes("notes"));
});
