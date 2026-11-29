import { createMcpExtension, type ExtensionAPI, type McpServerEntry } from "@earendil-works/pi-coding-agent";

export const MCP_SELECTOR = /^mcp:([A-Za-z0-9_-]{1,64})(?:\/([A-Za-z0-9_.-]{1,128}))?$/;
export type ChildMcp = { entry: McpServerEntry; tools: string[] | null };

/** Reuse Pi's native MCP transport and dispatcher, but never its ambient server discovery. */
export async function registerChildMcp(pi: ExtensionAPI, selected: ChildMcp[]) {
  const grants = new Map(selected.map(({ entry, tools }) => [entry.name, tools]));
  const available = new Set<string>();
  const overlay: ExtensionAPI = {
    ...pi,
    getMcpServers: () => [],
    registerCommand: () => {},
    registerTool(definition) {
      if (!definition.name.startsWith("mcp__")) return;
      const separator = definition.label.indexOf("/");
      if (separator < 0) return;
      const server = definition.label.slice(0, separator);
      const tool = definition.label.slice(separator + 1);
      const allowed = grants.get(server);
      if (allowed === undefined || (allowed !== null && !allowed.includes(tool))) return;
      pi.registerTool(definition);
      if (definition.exposure === "direct") {
        available.add(definition.label);
        available.add(server);
      }
    },
  };
  // Hidden server defaults suppress shared resource/search tools. Use an exposure
  // overlay solely for this session; neither config nor credential files are copied.
  await createMcpExtension({
    loadConfig: () => ({ servers: selected.map(({ entry, tools }) => ({
      ...entry,
      config: { ...entry.config, exposure: "hidden", toolExposure: tools === null
        ? { "*": "direct" } : Object.fromEntries(tools.map((name) => [name, "direct"])) },
    })), errors: [], autoEnableCodemode: false }),
  })(overlay);
  const expected = selected.flatMap(({ entry, tools }) => tools === null ? [entry.name] : tools.map((tool) => `${entry.name}/${tool}`));
  return async () => {
    const deadline = performance.now() + 5_000;
    for (;;) {
      const missing = expected.find((name) => !available.has(name));
      if (!missing || performance.now() >= deadline) return missing;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
}
