import { permits, scopes, type HubContext } from "./contract.ts";
import type { HubClient } from "./client.ts";

/** Context is a grant snapshot, not an authentication substitute. The server checks every request. */
export class Pairing {
  readonly client: HubClient;
  #snapshot: HubContext;
  #refresh?: Promise<HubContext>;
  constructor(client: HubClient, context: HubContext) { this.client = client; this.#snapshot = context; }
  get context(): HubContext { return this.#snapshot; }
  refresh(): Promise<HubContext> {
    return this.#refresh ??= this.client.context().then((next) => {
      if (next.agentId !== this.context.agentId || this.client.signal.aborted) throw new Error("The paired registration changed.");
      return this.#snapshot = next;
    }).finally(() => { this.#refresh = undefined; });
  }
  describe(): string {
    const { agentId, displayName, todos, wiki, destinations } = this.context;
    const link = (href?: string) => href ? ` · ${this.client.browserLink(href)}` : "";
    const yes = (value: boolean) => value ? "yes" : "no";
    return [`${displayName} (${agentId})`,
      `Todos (${todos.state}): read ${yes(permits(todos, todos.read))}, write ${yes(permits(todos, todos.write))}, delete ${yes(permits(todos, todos.delete))}${link(todos.boardHref)}`,
      ...scopes.map((scope) => { const w = wiki[scope]; return `Wiki ${scope} (${w.state}): read ${yes(permits(w, w.read))}, search ${yes(permits(w, w.search))}, write ${yes(permits(w, w.write))}${link(w.href)}`; }),
      ...destinations.map((d) => `Workspace: ${d.name} (${d.workspaceRef})${link(d.href)}`)].join("\n");
  }
}
