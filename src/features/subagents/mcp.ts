import { getAgentDir, getPackageDir, type LoadedMcpConfig } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MCP_SELECTOR, type ChildMcp } from "../../core/child-mcp.ts";

export async function prepareMcp(names: readonly string[] | undefined, cwd: string, projectTrusted: boolean): Promise<ChildMcp[]> {
  const selections = new Map<string, Set<string> | null>();
  for (const name of names ?? []) {
    const match = MCP_SELECTOR.exec(name);
    if (!match) continue;
    const [, server, tool] = match;
    if (selections.get(server) === null) continue;
    if (!tool) selections.set(server, null);
    else {
      const existing = selections.get(server) ?? new Set<string>();
      existing.add(tool);
      selections.set(server, existing);
    }
  }
  if (!selections.size) return [];
  // The native parser resolves the same trust, validation and merge rules as Pi's
  // main session. This parser isn't a public export in Pi 1.6.1; fail closed if it moves.
  let config: LoadedMcpConfig;
  try {
    const module = await import(pathToFileURL(join(getPackageDir(), "dist", "extensions", "mcp", "config.js")).href);
    config = module.loadMcpConfig({ agentDir: getAgentDir(), cwd, projectTrusted });
  } catch { throw new Error("This Pi installation cannot load selected child MCP servers."); }
  if (config.errors.length) throw new Error("Pi MCP configuration has errors; no child MCP server was prepared.");
  return [...selections].map(([name, tools]) => {
    const entry = config.servers.find((candidate) => candidate.name === name && candidate.config.enabled !== false);
    if (!entry) throw new Error(`Configured child MCP server ${name} is missing or disabled.`);
    return { entry, tools: tools === null ? null : [...tools] };
  });
}
