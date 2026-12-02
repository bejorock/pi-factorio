import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toolCard } from "../../core/tool-cards.ts";
import { framedPanel, panelCursor, panelKeys, panelLabel } from "../../core/panel-style.ts";
import { browserOverlay, panelBodyRows } from "../../core/panel-layout.ts";
import { showTranscript } from "../../core/transcript-panel.ts";
import { checkDirectory, workspaceRuns } from "../../core/workspace-storage.ts";
import { Key, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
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
    ...toolCard("Named subagent sessions"),
    parameters: Type.Object({ after: Type.Optional(Type.String({ pattern: instanceName.source, description: "Pagination cursor: copy nextAfter from the previous list_subagent_instances result, or omit for the first page." })) }, { additionalProperties: false }),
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
        if (ctx.mode === "tui") {
          const browser = browserOverlay();
          await ctx.ui.custom<void>((tui, theme, keys, done) => {
            const lifetime = new AbortController();
            const cursors: (string | undefined)[] = [undefined];
            let data = listSubagentInstances(ctx.cwd);
            let selected = 0, page = 1, detail = false;
            const changePage = (direction: number) => {
              if (direction < 0 && cursors.length > 1) cursors.pop();
              else if (direction > 0 && data.nextAfter) cursors.push(data.nextAfter);
              else return;
              data = listSubagentInstances(ctx.cwd, cursors.at(-1));
              selected = 0;
            };
            return {
              capturesViewportInput: true,
              invalidate() {},
              dispose() { lifetime.abort(); },
              render(width: number) {
                page = panelBodyRows(tui.terminal.rows);
                const current = data.instances[selected];
                const first = Math.max(0, Math.min(selected - Math.floor(page / 2), data.instances.length - page));
                const body = detail && current
                  ? [theme.bold(current.instance), panelLabel(theme, "Profile ·", current.agent), ...wrapTextWithAnsi(panelLabel(theme, "Directory ·", row(current).slice(`${current.instance} · ${current.agent} · `.length)), Math.max(1, width - 4))]
                  : data.instances.slice(first, first + page).map(({ instance, agent }, i) => {
                    const active = i + first === selected;
                    return `${panelCursor(theme, active)} ${active ? theme.bold(instance) : instance} ${theme.fg("muted", `· ${agent}`)}`;
                  });
                const help = detail ? "T Transcript · ← Back · Esc Close" : !current ? "Esc Close" : width < 54
                  ? "Enter Inspect · ←/→ Page · Esc Close" : "↑↓ Move · Enter Inspect · ←/→ Page · Esc Close";
                return framedPanel(theme, width, detail ? "Named subagent · Details" : `Named subagents · Page ${cursors.length}`,
                  body.length ? body.slice(0, page) : [empty], panelKeys(theme, help), {
                    context: "Saved conversations · This workspace", meta: current && !detail ? `${selected + 1}/${data.instances.length}${data.nextAfter ? " + more" : ""}` : undefined,
                    bodyLimit: page,
                  });
              },
              handleInput(input: string) {
                if (keys.matches(input, "tui.select.cancel")) { done(); return; }
                const current = data.instances[selected];
                if (input.toLowerCase() === "t" && current && instanceName.test(current.instance)) {
                  void showTranscript(ctx, current.instance, () => {
                    const root = join(workspaceRuns(ctx.cwd, "subagents"), "instances");
                    const directory = join(root, current.instance);
                    checkDirectory(root, true);
                    checkDirectory(directory, true);
                    return [{ label: current.instance, path: join(directory, "session.jsonl"), directories: [root, directory] }];
                  }, lifetime.signal, browser).catch(() => {});
                  return;
                }
                if (detail) {
                  if (matchesKey(input, Key.left)) detail = false;
                  else return;
                } else {
                  const delta = keys.matches(input, "tui.select.up") ? -1 : keys.matches(input, "tui.select.down") ? 1
                    : matchesKey(input, Key.pageUp) ? -page : matchesKey(input, Key.pageDown) ? page : 0;
                  if (delta) selected = Math.max(0, Math.min(Math.max(0, data.instances.length - 1), selected + delta));
                  else if (keys.matches(input, "tui.select.confirm") && data.instances[selected]) detail = true;
                  else if (matchesKey(input, Key.left) || matchesKey(input, Key.right)) {
                    try { changePage(matchesKey(input, Key.left) ? -1 : 1); }
                    catch { ctx.ui.notify(unavailable, "error"); done(); return; }
                  } else return;
                }
                tui.requestRender();
              },
            };
          }, browser.options);
          return;
        }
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
