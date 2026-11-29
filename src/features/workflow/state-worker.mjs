import { constants, closeSync, openSync, fsyncSync, fstatSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

const { directory, path, create, identity } = workerData;
let db;
let created = false;
let ready = false;
const privateFile = (info) => info.isFile() && info.nlink === 1 && (info.mode & 0o077) === 0 && info.uid === process.getuid?.();
try {
  if (create) {
    try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || dir.uid !== process.getuid?.()) throw new Error();
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | (create ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
  created = create;
  try { if (!privateFile(fstatSync(fd))) throw new Error(); } finally { closeSync(fd); }
  try { if (!privateFile(lstatSync(`${path}-journal`))) throw new Error(); } catch (error) { if (error.code !== "ENOENT") throw error; }
  db = new DatabaseSync(path, { timeout: 1500, allowExtension: false });
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA max_page_count=4096;");
  if (create) {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE meta (identity TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, operations INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE TABLE kv (key TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL) STRICT;
      CREATE TABLE receipt (id TEXT PRIMARY KEY NOT NULL, hash TEXT NOT NULL, result TEXT NOT NULL) STRICT;
      PRAGMA user_version=1;`);
    db.prepare("INSERT INTO meta(identity) VALUES (?)").run(identity);
    db.exec("COMMIT");
    for (const folder of [directory, dirname(directory)]) {
      const descriptor = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
    }
  } else if (db.prepare("PRAGMA user_version").get()?.user_version !== 1 || db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok"
    || db.prepare("SELECT identity FROM meta").get()?.identity !== identity) throw new Error();
  ready = true;
  parentPort.postMessage({ ready: true });
} catch {
  try { db?.close(); } catch { /* retain original failure */ }
  if (created) try { unlinkSync(path); } catch { /* fail closed */ }
  parentPort.postMessage({ ready: false });
  parentPort.close();
}

if (ready) {
  const receipt = db.prepare("SELECT hash, result FROM receipt WHERE id=?");
  const get = db.prepare("SELECT value, revision FROM kv WHERE key=?");
  const version = () => db.prepare("UPDATE meta SET revision=revision+1 RETURNING revision").get().revision;
  const committed = db.prepare("SELECT operations FROM meta");
  function run(id, hash, input, lookup, frontier) {
    db.exec(lookup ? "BEGIN" : "BEGIN IMMEDIATE");
    try {
      const saved = receipt.get(id);
      if (saved && saved.hash !== hash) throw new Error("Workflow state replay input changed.");
      let result = saved?.result;
      if (result === undefined && !lookup) {
        const count = committed.get().operations;
        if (frontier !== undefined && count !== frontier) throw new Error("Workflow state changed after the recorded intent.");
        if (count >= 4096) throw new Error("Workflow state operation limit reached.");
        const row = input.op !== "list" && get.get(input.key);
        const revision = row?.revision ?? null;
        let output;
        if (input.op === "get") output = row ? { found: true, revision, value: JSON.parse(row.value) } : { found: false };
        else if (input.op === "list") {
          const keys = db.prepare("SELECT key, revision FROM kv WHERE key>? AND substr(key,1,length(?))=? ORDER BY key LIMIT ?")
            .all(input.after ?? "", input.prefix, input.prefix, input.limit + 1);
          const more = keys.length > input.limit;
          if (more) keys.pop();
          output = { keys, next: more ? keys.at(-1).key : null };
        } else if (input.expectedRevision !== undefined && input.expectedRevision !== revision) output = { ok: false, revision };
        else if (input.op === "delete") {
          if (row) { version(); db.prepare("DELETE FROM kv WHERE key=?").run(input.key); }
          output = { ok: true, deleted: Boolean(row) };
        } else {
          if (!row && db.prepare("SELECT count(*) AS n FROM kv").get().n >= 256) throw new Error("Workflow state key limit reached.");
          const next = version();
          db.prepare("INSERT INTO kv VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET revision=excluded.revision,value=excluded.value")
            .run(input.key, next, JSON.stringify(input.value));
          output = { ok: true, revision: next };
        }
        result = JSON.stringify(output);
        db.prepare("INSERT INTO receipt VALUES (?,?,?)").run(id, hash, result);
        db.exec("UPDATE meta SET operations=operations+1");
      }
      db.exec("COMMIT");
      return result === undefined ? { found: false } : { found: true, value: JSON.parse(result) };
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* SQLite may already have rolled back. */ }
      throw error;
    }
  }
  parentPort.on("message", ({ serial, id, hash, input, lookup, frontier, position }) => {
    try { parentPort.postMessage({ serial, result: position ? { found: true, value: committed.get().operations } : run(id, hash, input, lookup, frontier) }); }
    catch (error) {
      const message = ["Workflow state replay input changed.", "Workflow state changed after the recorded intent.", "Workflow state operation limit reached.", "Workflow state key limit reached."].includes(error.message)
        ? error.message : "Workflow state transaction failed; no success was confirmed.";
      parentPort.postMessage({ serial, error: message });
    }
  });
}
