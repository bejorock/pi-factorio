import { Pairing } from "./context.ts";
import { permits } from "./contract.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { toolError } from "../../core/tool-bridge.ts";
import type { TodoCommitObserver } from "../todos/index.ts";
import { restoreTodos } from "../todos/state.ts";
import { HubClient, HubError, parseHubAddress } from "./client.ts";
import { createNotesTool, NOTES_TOOL } from "./notes.ts";
import { TodoMirror } from "./todo-mirror.ts";
import { promptHubToken } from "./token-dialog.ts";

const statusKey = "factorio-hub";
const usage = "/factorio-hub [connect|disconnect|status|retry]";
const commands = ["connect", "disconnect", "status", "retry"] as const;
type Attempt = { controller: AbortController; client?: HubClient };
type Connection = { sessionId: string; client: HubClient; pairing: Pairing; mirror: TodoMirror; warned?: string };

export function registerHub(pi: ExtensionAPI): TodoCommitObserver {
  let attempt: Attempt | undefined;
  let active: Connection | undefined;
  let notes: ReturnType<typeof createNotesTool> | undefined;
  let registeredNotes = false;
  let stopped = false;
  const current = (ctx: ExtensionContext) => {
    const id = ctx.sessionManager.getSessionId();
    if (active?.sessionId === id) return active;
  };
  const view = (ctx: ExtensionContext): { label: string; color: "dim" | "warning" | "success" } => {
    const connection = current(ctx);
    if (connection?.mirror.problem) return { label: "Sync issue", color: "warning" };
    if (connection?.mirror.pending) return { label: `Syncing ${connection.mirror.pending}`, color: "warning" };
    if (connection) return { label: "Connected", color: "success" };
    return attempt ? { label: "Connecting", color: "warning" } : { label: "Disconnected", color: "dim" };
  };
  const render = (ctx: ExtensionContext) => {
    if (stopped || ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.setStatus !== "function") return;
    const { label, color } = view(ctx);
    const text = `Hub: ${label}`;
    ctx.ui.setStatus(statusKey, ctx.ui.theme ? ctx.ui.theme.fg(color, text) : text);
  };
  const drop = () => {
    const pending = attempt;
    const previous = active;
    attempt = undefined;
    active = undefined;
    pending?.controller.abort();
    pending?.client?.close();
    previous?.client.close();
    if (notes) {
      const definition = notes;
      notes = undefined;
      // Pi cannot unregister tools. Hide it from discovery and dispatch, and
      // don't retain the old connection in the disabled tool's closure.
      pi.registerTool({ ...definition, exposure: "hidden", execute: async () => toolError("This Pi session is not connected to the Hub.") });
    }
  };

  async function connect(ctx: ExtensionContext) {
    if (ctx.mode !== "tui" || !ctx.hasUI) return ctx.ui.notify("Connect from Pi's terminal UI to enter the token privately.", "warning");
    if (attempt || current(ctx)) return ctx.ui.notify("Disconnect the existing Hub connection first.", "warning");
    if (!ctx.isIdle() || ctx.hasPendingMessages()) return ctx.ui.notify("Wait until Pi is idle before connecting to a Hub session.", "warning");
    const sessionId = ctx.sessionManager.getSessionId();
    const connecting: Attempt = { controller: new AbortController() };
    const { signal } = connecting.controller;
    const stillCurrent = () => !stopped && attempt === connecting && !signal.aborted && ctx.sessionManager.getSessionId() === sessionId;
    attempt = connecting;
    let problem: string | undefined;
    try {
      render(ctx);
      const input = await ctx.ui.input("Hub URL (address only)", "https://hub.example:3000", { signal });
      if (!input || !stillCurrent()) return;
      let address;
      try { address = parseHubAddress(input); }
      catch (error) { problem = (error as Error).message; return; }
      if (!registeredNotes && pi.getAllTools().some(({ name }) => name === NOTES_TOOL)) {
        problem = `Another extension already provides the ${NOTES_TOOL} tool.`;
        return;
      }
      const approved = await ctx.ui.confirm(`Connect to ${address.origin}?`,
        "Use a dedicated agent token for this Pi session. Once connected, existing and new Todo titles, descriptions, statuses and prerequisites mirror to this agent's Hub session. Deleting or clearing owned tasks removes those rows; the Hub creates that session on the first successful write. The token is kept only in memory.", { signal });
      if (!approved || !stillCurrent()) return;
      let token = await promptHubToken(ctx, signal);
      if (!token || !stillCurrent()) return;
      const client = new HubClient(address, token, () => {
        if (active?.client !== client) return;
        drop();
        render(ctx);
        ctx.ui.notify("Hub disconnected: the agent token was rejected. Local Todos still work.", "warning");
      });
      token = undefined;
      connecting.client = client;
      const pairing = new Pairing(client, await client.context(signal));
      if (!stillCurrent()) return;
      const grant = pairing.context.todos;
      const rows = permits(grant, grant.read) ? await client.listTodos(signal) : [];
      if (!stillCurrent()) return;
      if (!ctx.isIdle() || ctx.hasPendingMessages()) { problem = "Pi started work while connecting. Try again when idle."; return; }
      const branch = ctx.sessionManager.getBranch();
      const mirror = new TodoMirror(pairing, ctx.sessionManager, rows, () => {
        const connection = current(ctx);
        if (connection?.client !== client) return;
        render(ctx);
        if (mirror.problem && connection.warned !== mirror.problem) {
          connection.warned = mirror.problem;
          ctx.ui.notify(`Local Todos were kept. Hub sync issue: ${mirror.problem} See /factorio-hub status or retry.`, "warning");
        } else if (!mirror.problem) connection.warned = undefined;
      });
      try { mirror.seed(branch, restoreTodos(branch)); }
      catch { problem = "The current Todo history could not be mirrored safely. Local Todos were not changed."; return; }
      const tool = createNotesTool(pairing, sessionId);
      pi.registerTool(tool);
      registeredNotes = true;
      notes = tool;
      active = { sessionId, client, pairing, mirror };
      // Ownership of the credential has moved to the active connection.
      connecting.client = undefined;
      attempt = undefined;
      render(ctx);
      ctx.ui.notify(`Hub connected as ${pairing.context.displayName}. ${mirror.pending ? "Syncing the local checklist. " : ""}Use /factorio-hub status for grants and browser links.`, "info");
      void mirror.retry();
    } catch (error) {
      problem = error instanceof HubError
        ? error.status === 404 ? "Could not verify Hub v1. Check that this server serves the v1 API and that the agent has the required grant." : error.message
        : "Could not connect to the Hub.";
    } finally {
      connecting.client?.close();
      if (attempt === connecting) {
        attempt = undefined;
        render(ctx);
        if (problem) ctx.ui.notify(problem, "error");
      }
    }
  }

  pi.registerCommand("factorio-hub", {
    description: "Pair this Pi session with a Hub, disconnect, or inspect/retry Todo sync",
    getArgumentCompletions(prefix) {
      const text = prefix.trim().toLowerCase();
      if (commands.some((name) => name === text)) return null;
      return commands.filter((name) => name.startsWith(text)).map((name) => ({ value: name, label: name }));
    },
    async handler(args, ctx) {
      if (stopped) return;
      switch (args.trim().toLowerCase()) {
        case "connect": return connect(ctx);
        case "disconnect":
          drop();
          render(ctx);
          return ctx.ui.notify("Hub disconnected. Local Todos still work.", "info");
        case "retry": {
          const connection = current(ctx);
          if (!connection) return ctx.ui.notify("Hub is disconnected. Use /factorio-hub connect.", "warning");
          if (!connection.mirror.pending) return ctx.ui.notify(connection.mirror.problem ?? "No Todo changes are waiting to sync.", connection.mirror.problem ? "warning" : "info");
          void connection.mirror.retry();
          return ctx.ui.notify("Retrying pending Hub Todo changes.", "info");
        }
        case "":
        case "status": {
          const { label } = view(ctx);
          const connection = current(ctx);
          if (!connection) return ctx.ui.notify(`Hub: ${label}. ${usage}`, "info");
          try { await connection.pairing.refresh(); }
          catch (error) { if (current(ctx) === connection) ctx.ui.notify(error instanceof HubError ? error.message : "Could not refresh the paired identity.", "warning"); return; }
          if (current(ctx) !== connection) return;
          render(ctx);
          const { mirror } = connection;
          return ctx.ui.notify(`Hub: ${view(ctx).label}.\n${connection.pairing.describe()}${mirror.problem ? `\n${mirror.pending} pending. ${mirror.problem}` : ""}`, mirror.problem ? "warning" : "info");
        }
        default: return ctx.ui.notify(`Usage: ${usage}. Do not put a token in the command.`, "warning");
      }
    },
  });
  pi.on("session_start", (_event, ctx) => render(ctx));
  pi.on("before_agent_start", (_event, ctx) => render(ctx));
  pi.on("session_shutdown", () => { stopped = true; drop(); });
  return (before, after, ctx) => {
    const connection = current(ctx);
    if (!stopped && connection?.sessionId === before.sessionId) connection.mirror.commit(ctx.sessionManager.getBranch(), before.state, after);
  };
}
