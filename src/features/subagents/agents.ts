import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkDirectory, workspaceRoot } from "../../core/workspace-storage.ts";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { TOOL_NAME } from "../../core/tool-bridge.ts";
import { parseAgentSettings, type AgentSettings } from "../../core/agent-profile.ts";

export type AgentDefinition = AgentSettings & {
  name: string;
  instructions: string;
  allowOverride?: boolean;
  source: "user" | "project";
  configRoot: string;
};

export async function discoverAgents(cwd: string, projectTrusted: boolean) {
  const agents = new Map<string, AgentDefinition>();
  const errors: string[] = [];
  async function load(root: string, source: AgentDefinition["source"]) {
    const dir = join(root, "agents");
    const names = new Set<string>();
    const duplicates = new Set<string>();
    let entries;
    try {
      for (const path of [join(cwd, ".pi"), join(cwd, ".pi", "extensions"), root, dir]) checkDirectory(path);
      entries = await readdir(dir, { withFileTypes: true });
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push(`Cannot read ${source} agents directory.`);
      return;
    }
    for (const file of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!file.isFile() || !file.name.endsWith(".md")) continue;
      try {
        const filename = join(dir, file.name);
        if ((await lstat(filename)).size > 64 * 1024) throw new Error("Definition exceeds 64 KiB.");
        const text = await readFile(filename, "utf8");
        const { frontmatter, body } = parseFrontmatter(text);
        const { name, allowOverride } = frontmatter;
        if (typeof name !== "string" || !TOOL_NAME.test(name)) throw new Error("Invalid agent name.");
        if (names.has(name)) {
          duplicates.add(name);
          agents.delete(name);
          throw new Error(`Duplicate agent name: ${name}.`);
        }
        names.add(name);
        // An invalid project override must not silently run a different, global agent.
        agents.delete(name);
        if (allowOverride !== undefined && typeof allowOverride !== "boolean") throw new Error("Invalid agent allowOverride; use true or false.");
        const { description, ...settings } = parseAgentSettings(frontmatter);
        if (!description) throw new Error("Invalid agent description.");
        if (!body.trim()) throw new Error("Agent instructions are empty.");
        if (!duplicates.has(name)) agents.set(name, { ...settings, description, name, allowOverride, instructions: body.trim(), source, configRoot: root });
      } catch (error) {
        errors.push(`${source}/${file.name}: ${error instanceof Error ? error.message : "Invalid agent definition."}`);
      }
    }
  }
  if (projectTrusted) await load(workspaceRoot(cwd), "project");
  return { agents: [...agents.values()].sort((a, b) => a.name.localeCompare(b.name)), errors };
}
