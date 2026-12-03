import { createConnection } from "node:net";
import { posix } from "node:path";
import { asRecord, readJsonl } from "../../core/jsonl.ts";

const source = "pi-factorio:activity";
const ttl = 60_000;
const empty = { activity: null, todo: null, labels: {} } as const;
export type HerdrPresentation = {
  activity: string | null;
  todo: string | null;
  labels: Partial<Record<"working" | "blocked" | "idle" | "done", string>>;
};
export type HerdrTarget = { endpoint: string; paneId: string };

export function findHerdrTarget(env: NodeJS.ProcessEnv, platform = process.platform): HerdrTarget | undefined {
  const { HERDR_ENV, HERDR_SOCKET_PATH: path, HERDR_PANE_ID: paneId, FACTORIO_CHILD_SESSION } = env;
  if (HERDR_ENV !== "1" || FACTORIO_CHILD_SESSION === "1" || !path || path.includes("\0") || !paneId?.trim() || /[\s\p{Cc}]/u.test(paneId)) return;
  if (platform !== "win32" && !posix.isAbsolute(path)) return;
  const endpoint = platform !== "win32" || path.startsWith("\\\\.\\pipe\\") ? path : `\\\\.\\pipe\\${path}`;
  return { endpoint, paneId };
}

// The source is stable across reloads, not one Herdr sequence slot per session.
let sequence = 0;
function send({ endpoint, paneId }: HerdrTarget, { activity, todo, labels }: HerdrPresentation): Promise<void> {
  const seq = sequence = Math.max(sequence + 1, Date.now() * 1_000);
  const id = `${source}:${seq}`;
  const line = JSON.stringify({ id, method: "pane.report_metadata", params: {
    pane_id: paneId, source, seq, agent: "pi", applies_to_source: "herdr:pi", ttl_ms: ttl,
    ...(Object.keys(labels).length ? { state_labels: labels } : { clear_state_labels: true }),
    tokens: { factorio_activity: activity, factorio_todo: todo },
  } }) + "\n";
  return new Promise<void>((resolve) => {
    let socket: ReturnType<typeof createConnection>;
    try { socket = createConnection(endpoint); }
    catch { resolve(); return; }
    const finish = () => { clearTimeout(timeout); socket.destroy(); resolve(); };
    const timeout = setTimeout(finish, 500);
    // Errors (including an old server rejecting metadata) are advisory. No Pi work waits on this.
    readJsonl(socket, 8_192, (reply) => {
      if (reply.id === id && (asRecord(reply.result) || asRecord(reply.error))) finish();
    }, finish);
    socket.once("close", finish);
    socket.once("connect", () => socket.write(line));
  });
}

export function createHerdrReporter(target: HerdrTarget) {
  let closed = false;
  let current: HerdrPresentation = empty;
  let key: string | undefined;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let flight: Promise<void> | undefined;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (flight || !pending) return;
    pending = false;
    flight = send(target, current).finally(() => {
      flight = undefined;
      if (!closed && pending) queue();
    });
  }
  function queue() {
    pending = true;
    // At most one request in flight and one latest presentation waiting to send.
    if (!timer && !flight) {
      timer = setTimeout(flush, 100);
      timer.unref();
    }
  }
  function keepAlive() {
    if (closed || !current.activity && !current.todo) return;
    refresh = setTimeout(() => { queue(); keepAlive(); }, ttl / 2);
    refresh.unref();
  }
  return {
    publish(next: HerdrPresentation) {
      if (closed) return;
      const nextKey = JSON.stringify(next);
      if (key === nextKey) return;
      key = nextKey;
      current = next;
      clearTimeout(refresh);
      queue();
      keepAlive();
    },
    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      clearTimeout(refresh);
      // Don't initialize a socket solely to clear metadata which never left Pi.
      if (key === undefined) return;
      current = empty;
      pending = true;
      await flight;
      flush();
      await flight;
    },
  };
}
