import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toolError } from "../../core/tool-bridge.ts";
import { instanceName, listSubagentInstances, type InstanceSummary } from "./instances.ts";

const row = ({ instance, agent, cwd }: InstanceSummary) => `${instance} · ${agent} · ${cwd.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "�")}`;
const empty = "No named subagent sessions in this workspace.";
const untrusted = "Named subagent discovery requires a trusted workspace.";
const unavailable = "Cannot read named subagent instances in this workspace.";

export function registerSubagentInventory(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "list_subagent_instances",
    label: "List named subagent instances",
    description: "List saved named subagent conversations in this workspace (standalone and workflow). Returns instance names, bound agent profiles and working directories, without reading transcripts or starting children. Pass details.nextAfter as after to continue.",
    exposure: "model-only",
    parameters: Type.Object({ after: Type.Optional(Type.String({ pattern: instanceName.source })) }, { additionalProperties: false }),
    async execute(_id, { after }, signal, _update, ctx) {
      if (!ctx.isProjectTrusted()) return toolError(untrusted);
      signal?.throwIfAborted();
      try {
        const details = listSubagentInstances(ctx.cwd, after);
        const lines = details.instances.map(row);
        if (details.nextAfter) lines.push(`More instances: call with after: ${JSON.stringify(details.nextAfter)}.`);
        return { content: [{ type: "text", text: lines.join("\n") || (after ? "No more named subagent sessions." : empty) }], details };
      } catch {
        return toolError(unavailable);
      }
    },
  });
  pi.registerCommand("subagent-instances", {
    description: "Browse saved named subagent conversations in this workspace",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      if (!ctx.isProjectTrusted()) { ctx.ui.notify(untrusted, "warning"); return; }
      let after: string | undefined;
      try {
        for (;;) {
          const { instances, nextAfter } = listSubagentInstances(ctx.cwd, after);
          if (!instances.length) { ctx.ui.notify(after ? "No more named subagent sessions." : empty, "info"); return; }
          const next = "Next page…";
          const rows = instances.map(row);
          const choice = await ctx.ui.select("Named subagent sessions · Instance / Profile / Working directory", [
            ...rows, ...(nextAfter ? [next] : []), "Close",
          ]);
          if (choice === next && nextAfter) { after = nextAfter; continue; }
          if (choice && rows.includes(choice)) ctx.ui.notify(choice, "info");
          return;
        }
      } catch {
        ctx.ui.notify(unavailable, "error");
      }
    },
  });
}
