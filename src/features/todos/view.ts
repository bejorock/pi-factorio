import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { panelBodyRows, panelOverlay } from "../../core/panel-layout.ts";
import { framedPanel, inlineRail, panelCursor, panelKeys, panelLabel } from "../../core/panel-style.ts";
import { defaultTodoDisplay, todoShortcutLabel, type TodoDisplaySettings } from "../../core/settings.ts";
import { safeTerminalText as clean } from "../../core/tool-cards.ts";
import { countTodos } from "./events.ts";
import type { TodoView, TodoViewObserver } from "./index.ts";
import { todoReadiness } from "./readiness.ts";
import type { TodoTask } from "./state.ts";

const widget = "factorio.todos";
const filters = ["All", "Open", "Blocked", "Completed"] as const;
const tag = {
  pending: ["○", "muted", "Pending"], in_progress: ["◉", "accent", "In progress"],
  completed: ["✓", "success", "Completed"], deleted: ["×", "dim", "Deleted"],
} as const;
const summary = (tasks: readonly TodoTask[]) => {
  const counts = countTodos(tasks);
  return `${counts.completed}/${counts.pending + counts.in_progress + counts.completed} done`;
};
const displayTask = (task: TodoTask, theme: Theme, selected?: boolean) => {
  const [mark, tone] = tag[task.status];
  const prefix = selected === undefined ? "" : `${panelCursor(theme, selected)} `;
  return `${prefix}${theme.fg(tone, mark)} ${theme.fg("muted", `#${task.id}`)} ${clean(task.subject)}`;
};

const isOpen = ({ status }: TodoTask) => status === "pending" || status === "in_progress";
const byTaskId = (tasks: readonly TodoTask[]) => new Map(tasks.map((task) => [task.id, task]));

export function registerTodoView(pi: ExtensionAPI, display: Readonly<TodoDisplaySettings> = defaultTodoDisplay): TodoViewObserver {
  let view: TodoView | undefined;
  let collapsed = false;
  const recent = new Set<number>();
  let close: (() => void) | undefined;
  let refresh: (() => void) | undefined;
  const isTui = (ctx: ExtensionContext) => ctx.hasUI && ctx.mode === "tui";

  const drawWidget = (ctx: ExtensionContext) => {
    if (!isTui(ctx)) return;
    const all = view?.state.tasks ?? [];
    const tasks = all.filter(({ status }) => status !== "deleted");
    const rows = [
      ...tasks.filter(({ status }) => status === "in_progress"),
      ...tasks.filter(({ status }) => status === "pending"),
      ...tasks.filter(({ status, id }) => status === "completed" && recent.has(id)),
    ];
    if (!display.rows || !rows.length || view?.error) { ctx.ui.setWidget(widget, undefined); return; }
    const byId = byTaskId(all);
    const readiness = new Map(rows.map((task) => [task.id, todoReadiness(task, byId)]));
    const blocked = [...readiness.values()].filter(({ state }) => state === "blocked").length;
    ctx.ui.setWidget(widget, (tui, factoryTheme) => ({
      invalidate() {},
      handleMouse(event) {
        if (event.type !== "click" || event.button !== "left" || event.y !== 0 || event.shift || event.alt || event.ctrl) return;
        collapsed = !collapsed;
        return { handled: true, render: true };
      },
      render(width) {
        const theme = ctx.ui.theme ?? factoryTheme;
        const expanded = ctx.ui.getToolsExpanded?.() === true;
        const counts = `${summary(tasks)}${blocked ? ` · ${blocked} blocked` : ""}`;
        if (collapsed) {
          const key = display.shortcut === "off" ? "/todos" : todoShortcutLabel(display.shortcut);
          return [inlineRail(theme, width, "▸ Todo", `${counts} · ${key}`)];
        }
        // Leave space for Pi's editor and status rows even with a large user budget.
        const budget = Math.max(1, Math.min(expanded ? rows.length + 1 : display.rows - 1, tui.terminal.rows - 8));
        const visible = Math.min(rows.length, rows.length > budget && budget > 1 ? budget - 1 : budget);
        const omitted = rows.slice(visible);
        const hidden = countTodos(omitted);
        const types = [hidden.completed && `${hidden.completed} completed`, hidden.pending && `${hidden.pending} pending`,
          hidden.in_progress && `${hidden.in_progress} in progress`].filter(Boolean).join(", ");
        const more = `+${omitted.length} more (${types})`;
        const rail = inlineRail(theme, width, "▾ Todo", `${counts}${omitted.length && budget === 1 ? ` · ${more}` : ""}`);
        const lines = rows.slice(0, visible).map((task) => {
          const [mark, tone] = tag[task.status];
          const subject = clean(task.subject);
          const title = task.status === "completed" ? theme.fg("dim", theme.strikethrough(subject)) : subject;
          const waitingOn = readiness.get(task.id)!.waitingOn;
          const blockers = waitingOn.map(({ id, status }) => `#${id}${status === "deleted" || status === "missing" ? ` (${status})` : ""}`).join(", ");
          const suffix = [task.status === "in_progress" && task.activeForm ? theme.fg("muted", `· ${clean(task.activeForm)}`) : "",
            blockers && theme.fg("warning", `· Blocked by ${blockers}`)].filter(Boolean).join(" ");
          return `${theme.fg(tone, mark)} ${theme.fg("muted", `#${task.id}`)} ${title}${suffix ? ` ${suffix}` : ""}`;
        });
        if (omitted.length && budget > 1) lines.push(theme.fg("dim", `${more} · /todos`));
        if (tui.terminal.rows >= 24) lines.push("");
        return [rail, ...lines.map((line) => truncateToWidth(line, width))];
      },
    }), { placement: "aboveEditor" });
  };

  if (display.rows && display.shortcut !== "off") pi.registerShortcut?.(display.shortcut, { description: "Collapse or expand the Todo widget", handler: (ctx) => {
    if (!isTui(ctx)) return;
    collapsed = !collapsed;
    drawWidget(ctx);
  } });
  pi.registerCommand("todos", {
    description: "Browse Todo tasks on the current session branch",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI || close) return;
      if (ctx.mode !== "tui") {
        const tasks = view?.state.tasks.filter((task) => task.status !== "deleted") ?? [];
        ctx.ui.notify(view?.error ?? (tasks.length ? `Todo · ${summary(tasks)} · Use todo list for task details.` : "No Todo tasks on this branch."), view?.error ? "error" : "info");
        return;
      }
      try {
        await ctx.ui.custom<void>((tui, theme, keys, done) => {
          close = done;
          refresh = () => tui.requestRender();
          let selected: number | undefined;
          let detail = false, showDeleted = false, offset = 0, page = 1, maxOffset = 0, filterIndex = 0;
          const currentTasks = () => view?.state.tasks ?? [];
          const tasks = (all = currentTasks(), byId = byTaskId(all)) => all.filter((task) => {
            switch (filters[filterIndex]) {
              case "Open": return isOpen(task);
              case "Blocked": return todoReadiness(task, byId).state === "blocked";
              case "Completed": return task.status === "completed";
              default: return showDeleted || task.status !== "deleted";
            }
          });
          return {
            capturesViewportInput: true,
            invalidate() {},
            render(width) {
              page = panelBodyRows(tui.terminal.rows);
              const branch = currentTasks(), byId = byTaskId(branch);
              const all = tasks(branch, byId);
              let index = all.findIndex(({ id }) => id === selected);
              if (index < 0) { index = 0; selected = all[0]?.id; detail = false; }
              const task = all[index];
              let body: string[];
              if (detail && task) {
                const [mark, tone, label] = tag[task.status];
                const dependents = branch.filter(({ blockedBy }) => blockedBy?.includes(task.id));
                const rows = [
                  theme.bold(`#${task.id} ${clean(task.subject)}`), theme.fg(tone, `${mark} ${label}`),
                  task.activeForm && panelLabel(theme, "Activity ·", clean(task.activeForm)),
                  task.owner && panelLabel(theme, "Owner ·", clean(task.owner)),
                  task.blockedBy?.length && panelLabel(theme, "Depends on ·", task.blockedBy.map((id) => {
                    const dep = byId.get(id);
                    return `#${id} (${!dep ? "missing" : isOpen(dep) ? "open" : dep.status === "completed" ? "done" : "deleted"})`;
                  }).join(", ")),
                  dependents.length && panelLabel(theme, "Needed by ·", dependents.map(({ id }) => `#${id}`).join(", ")),
                  ...(task.description ? ["", ...task.description.split(/\r?\n/).map(clean)] : []),
                ].filter((line): line is string => typeof line === "string").flatMap((line) => line ? wrapTextWithAnsi(line, Math.max(1, width - 4)) : [""]);
                maxOffset = Math.max(0, rows.length - page);
                offset = Math.min(offset, maxOffset);
                body = rows.slice(offset, offset + page);
              } else {
                const start = Math.max(0, Math.min(index - Math.floor(page / 2), all.length - page));
                body = all.slice(start, start + page).map((row) => `${displayTask(row, theme, row.id === selected)}${todoReadiness(row, byId).state === "blocked" ? theme.fg("warning", " · Blocked") : ""}`);
              }
              return framedPanel(theme, width, detail ? "Todo · Task details" : "Todos",
                body.length ? body : [view?.error ?? (currentTasks().length ? "No tasks match this view." : "No Todo tasks on this branch.")],
                panelKeys(theme, detail ? "↑↓ PgUp/PgDn Scroll · ← Back · Esc Close" : "↑↓ Move · Enter Inspect · F Filter · D Deleted · Esc Close"), {
                  context: `Current session branch · ${filters[filterIndex]}${showDeleted && !filterIndex ? " + deleted" : ""}`,
                  meta: detail ? (maxOffset ? `${offset + 1}/${maxOffset + 1}` : undefined) : `${all.length ? index + 1 : 0}/${all.length} shown · ${summary(currentTasks())}`,
                  bodyLimit: page,
                });
            },
            handleInput(input) {
              if (keys.matches(input, "tui.select.cancel")) { if (detail) detail = false; else { done(); return; } }
              else if (detail && matchesKey(input, Key.left)) detail = false;
              else if (!detail && input.toLowerCase() === "d") { filterIndex = 0; showDeleted = !showDeleted; }
              else if (!detail && input.toLowerCase() === "f") filterIndex = (filterIndex + 1) % filters.length;
              else if (!detail && keys.matches(input, "tui.select.confirm") && selected !== undefined) { detail = true; offset = 0; }
              else {
                const delta = keys.matches(input, "tui.select.up") ? -1 : keys.matches(input, "tui.select.down") ? 1
                  : matchesKey(input, Key.pageUp) ? -page : matchesKey(input, Key.pageDown) ? page : 0;
                if (!delta) return;
                const all = tasks();
                if (detail) offset = Math.max(0, Math.min(maxOffset, offset + delta));
                else selected = all[Math.max(0, Math.min(all.length - 1, all.findIndex(({ id }) => id === selected) + delta))]?.id;
              }
              tui.requestRender();
            },
          };
        }, panelOverlay);
      } finally { close = undefined; refresh = undefined; }
    },
  });

  return (next, reason, ctx) => {
    if (reason === "mutation") {
      const before = new Map(view?.state.tasks.map(({ id, status }) => [id, status]));
      for (const { id, status } of next?.state.tasks ?? []) if (status === "completed" && before.get(id) !== status) recent.add(id);
      const completed = new Set(next?.state.tasks.filter(({ status }) => status === "completed").map(({ id }) => id));
      for (const id of recent.keys()) if (!completed.has(id)) recent.delete(id);
    } else {
      recent.clear();
      if (reason === "session_start" || reason === "session_tree" || reason === "session_compact") {
        for (const { id, status } of next?.state.tasks ?? []) if (status === "completed") recent.add(id);
      }
    }
    if (reason !== "agent_start" && reason !== "mutation") close?.();
    view = next;
    drawWidget(ctx);
    refresh?.();
  };
}
