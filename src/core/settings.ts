import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { modelCategories, type ModelCategory } from "./agent-profile.ts";
import { showSettingsPanel, type SettingsRow, type SettingsSection } from "./settings-panel.ts";

export type ModelCategories = Partial<Record<ModelCategory, string>>;
export type AskAdapter = Readonly<{ id: string; label: string }>;
export const maxEnabledAskAdapters = 8;
export function isAskAdapter(value: unknown): value is AskAdapter {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { id, label } = value as Record<string, unknown>;
  return typeof id === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(id)
    && typeof label === "string" && label.length > 0 && label.length <= 80 && label.trim() === label
    && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(label);
}
export const todoShortcutKeys = ["ctrl+shift+t", "ctrl+shift+y", "ctrl+shift+u", "off"] as const;
export type TodoDisplaySettings = { rows: number; shortcut: KeyId | "off" };
export type TodoGuidance = { promptSnippet?: string; promptGuidelines?: string[] };
export const defaultTodoDisplay: Readonly<TodoDisplaySettings> = Object.freeze({ rows: 12, shortcut: "ctrl+shift+t" });
export const guidanceModes = ["default", "ultracode"] as const;
export type GuidanceMode = typeof guidanceModes[number];
const defaultGuidanceMode = "default";
export const guidanceModeLabels = { default: "Default", ultracode: "UltraCode" } satisfies Record<GuidanceMode, string>;
const guidanceModeDescriptions = {
  default: "Use Pi's normal prompt with the usual tool tips",
  ultracode: "Carry implementation through to verified completion; pause for consequential decisions",
} satisfies Record<GuidanceMode, string>;
export function isGuidanceMode(value: unknown): value is GuidanceMode {
  return guidanceModes.some((mode) => mode === value);
}

interface FactorioSettings {
  modelCategories?: ModelCategories;
  askAdapters?: AskAdapter[];
  moshiTodoCompatibility?: boolean;
  todoDisplay?: Partial<TodoDisplaySettings>;
  todoGuidance?: TodoGuidance;
  permissionsEnabled?: boolean;
  guidanceMode?: GuidanceMode;
}

const settingsKeys = ["modelCategories", "askAdapters", "moshiTodoCompatibility", "todoDisplay", "todoGuidance", "permissionsEnabled", "guidanceMode"] satisfies (keyof FactorioSettings)[];
const todoRowOptions = [0, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
export const todoShortcutLabel = (key: string) => key === "off" ? "Off" : key.split("+").map((part) => part.length === 1 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)).join("+");
const modifiers = new Set(["ctrl", "shift", "alt", "super"]);
const namedKeys = /^(?:esc(?:ape)?|enter|return|tab|space|backspace|delete|insert|clear|home|end|page(?:up|down)|up|down|left|right|f(?:[1-9]|1[0-2]))$/;
function todoKey(value: unknown): TodoDisplaySettings["shortcut"] | undefined {
  if (typeof value !== "string") return;
  const key = value.trim().toLowerCase();
  if (key === "off") return key;
  const parts = key.split("+");
  const base = parts.pop()!;
  if (parts.some((part) => !modifiers.has(part)) || new Set(parts).size !== parts.length) return;
  if (namedKeys.test(base) || base.length === 1 && /^[\x21-\x7e]$/.test(base) && base !== "+") return key as KeyId;
}
const maxBytes = 8 * 1024;
const exactModel = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;
const clearCategory = "Clear mapping";

function validModel(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && exactModel.test(value) && !/[\s\x00-\x1f\x7f]/.test(value);
}

export function factorioSettingsPath(): string {
  return join(getAgentDir(), "factorio-settings.json");
}

async function readSettings(path: string): Promise<FactorioSettings> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read Factorio settings at ${path}.`);
  }
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    const file = await handle.stat();
    if (!file.isFile() || file.size > maxBytes) throw new Error("Expected a regular JSON file of at most 8 KiB.");
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > maxBytes) throw new Error("Expected a JSON file of at most 8 KiB.");
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)));
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((key) => !settingsKeys.some((setting) => setting === key))) {
      throw new Error(`Expected a JSON object with only these optional settings: ${settingsKeys.join(", ")}.`);
    }
    const { modelCategories: mapping, askAdapters, moshiTodoCompatibility, todoDisplay, todoGuidance, permissionsEnabled, guidanceMode } = raw as Record<string, unknown>;
    const settings: FactorioSettings = {};
    if (mapping !== undefined) {
      if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) throw new Error("Expected modelCategories to be an object.");
      for (const [category, model] of Object.entries(mapping)) {
        if (!modelCategories.some((key) => key === category) || !validModel(model)) {
          throw new Error("Use only high, medium and low keys, each with an exact provider/model-id.");
        }
      }
      settings.modelCategories = mapping as ModelCategories;
    }
    if (askAdapters !== undefined) {
      if (!Array.isArray(askAdapters) || askAdapters.length > maxEnabledAskAdapters || !askAdapters.every(isAskAdapter)
        || new Set(askAdapters.map(({ id }) => id)).size !== askAdapters.length) {
        throw new Error("Expected up to eight distinct Ask adapters, each with an ID and display name.");
      }
      settings.askAdapters = askAdapters.map(({ id, label }) => ({ id, label }));
    }
    if (moshiTodoCompatibility !== undefined) {
      if (typeof moshiTodoCompatibility !== "boolean") throw new Error("Expected moshiTodoCompatibility to be a boolean.");
      settings.moshiTodoCompatibility = moshiTodoCompatibility;
    }
    if (todoDisplay !== undefined) {
      if (!todoDisplay || typeof todoDisplay !== "object" || Array.isArray(todoDisplay) || Object.keys(todoDisplay).some((key) => key !== "rows" && key !== "shortcut")) {
        throw new Error("Expected todoDisplay to contain only rows and shortcut.");
      }
      const { rows, shortcut } = todoDisplay as Record<string, unknown>;
      const key = todoKey(shortcut);
      settings.todoDisplay = {
        ...(typeof rows === "number" && Number.isSafeInteger(rows) && (rows === 0 || rows >= 3) ? { rows } : {}),
        ...(key ? { shortcut: key } : {}),
      };
    }
    if (todoGuidance !== undefined) {
      if (!todoGuidance || typeof todoGuidance !== "object" || Array.isArray(todoGuidance)
        || Object.keys(todoGuidance).some((key) => key !== "promptSnippet" && key !== "promptGuidelines")) {
        throw new Error("Expected todoGuidance to contain only promptSnippet and promptGuidelines.");
      }
      const { promptSnippet, promptGuidelines } = todoGuidance as Record<string, unknown>;
      const nonempty = (value: unknown): value is string => typeof value === "string" && Boolean(value.trim());
      settings.todoGuidance = {
        ...(nonempty(promptSnippet) ? { promptSnippet } : {}),
        ...(Array.isArray(promptGuidelines) && promptGuidelines.length && promptGuidelines.every(nonempty) ? { promptGuidelines } : {}),
      };
    }
    if (permissionsEnabled !== undefined) {
      if (typeof permissionsEnabled !== "boolean") throw new Error("Expected permissionsEnabled to be a boolean.");
      settings.permissionsEnabled = permissionsEnabled;
    }
    // Retired preview settings fall back to Default, never opt in to UltraCode.
    if (isGuidanceMode(guidanceMode)) settings.guidanceMode = guidanceMode;
    else if (guidanceMode !== undefined && guidanceMode !== "standard" && guidanceMode !== "drive" && guidanceMode !== "off") {
      throw new Error("Expected guidanceMode to be default or ultracode.");
    }
    return settings;
  } catch (error) {
    throw new Error(`Invalid Factorio settings at ${path}: ${error instanceof SyntaxError ? "invalid JSON." : error instanceof Error ? error.message : "cannot read settings."}`);
  } finally { await handle.close(); }
}

export async function readModelCategories(path = factorioSettingsPath()): Promise<ModelCategories> {
  return (await readSettings(path)).modelCategories ?? {};
}

export async function readAskAdapters(path = factorioSettingsPath()): Promise<AskAdapter[]> {
  return (await readSettings(path)).askAdapters ?? [];
}

export async function readMoshiTodoCompatibility(path = factorioSettingsPath()): Promise<boolean> {
  return (await readSettings(path)).moshiTodoCompatibility ?? false;
}

export async function readPermissionsEnabled(path = factorioSettingsPath()): Promise<boolean> {
  return (await readSettings(path)).permissionsEnabled ?? false;
}

export async function readGuidanceMode(path = factorioSettingsPath()): Promise<GuidanceMode> {
  return (await readSettings(path)).guidanceMode ?? defaultGuidanceMode;
}

export async function saveGuidanceMode(path: string, next: GuidanceMode, previous?: GuidanceMode): Promise<void> {
  const settings = await readSettings(path);
  const current = settings.guidanceMode ?? defaultGuidanceMode;
  if (previous !== undefined && current !== previous) throw new Error("Agent mode changed while settings were open. Reopen /factorio-config.");
  if (current === next) return;
  if (next === defaultGuidanceMode) delete settings.guidanceMode;
  else settings.guidanceMode = next;
  await writeSettings(path, settings);
}

export async function readTodoDisplay(path = factorioSettingsPath()): Promise<TodoDisplaySettings> {
  return { ...defaultTodoDisplay, ...(await readSettings(path)).todoDisplay };
}

export async function readTodoGuidance(path = factorioSettingsPath()): Promise<TodoGuidance> {
  return (await readSettings(path)).todoGuidance ?? {};
}

async function saveTodoDisplay<K extends keyof TodoDisplaySettings>(path: string, key: K, next: TodoDisplaySettings[K], previous: TodoDisplaySettings[K]) {
  const settings = await readSettings(path);
  if ((settings.todoDisplay?.[key] ?? defaultTodoDisplay[key]) !== previous) throw new Error("Todo display settings changed. Reopen /factorio-config.");
  const display = settings.todoDisplay ??= {};
  if (next === defaultTodoDisplay[key]) delete display[key];
  else display[key] = next;
  if (!Object.keys(display).length) delete settings.todoDisplay;
  await writeSettings(path, settings);
}

async function saveMoshiTodoCompatibility(path: string, next: boolean, previous: boolean) {
  const settings = await readSettings(path);
  if ((settings.moshiTodoCompatibility ?? false) !== previous) throw new Error("Moshi compatibility changed while settings were open. Reopen /factorio-config.");
  if (next) settings.moshiTodoCompatibility = true;
  else delete settings.moshiTodoCompatibility;
  await writeSettings(path, settings);
}

async function savePermissionsEnabled(path: string, next: boolean, previous: boolean) {
  const settings = await readSettings(path);
  if ((settings.permissionsEnabled ?? false) !== previous) throw new Error("Tool permissions changed while settings were open. Reopen /factorio-config.");
  if (next) settings.permissionsEnabled = true;
  else delete settings.permissionsEnabled;
  await writeSettings(path, settings);
}

export async function saveAskAdapters(path: string, next: AskAdapter[], previous: AskAdapter[]) {
  const settings = await readSettings(path);
  if (JSON.stringify(settings.askAdapters ?? []) !== JSON.stringify(previous)) {
    throw new Error("Ask integrations changed while settings were open. Reopen /factorio-config.");
  }
  if (next.length) settings.askAdapters = next;
  else delete settings.askAdapters;
  await writeSettings(path, settings);
}

async function setCategory(path: string, category: ModelCategory, model: string | undefined, previous: string | undefined) {
  const settings = await readSettings(path);
  const categories = settings.modelCategories ??= {};
  if (categories[category] !== previous) throw new Error("This mapping changed while settings were open. Reopen /factorio-config.");
  if (model === undefined) delete categories[category];
  else categories[category] = model;
  await writeSettings(path, settings);
}

async function writeSettings(path: string, settings: FactorioSettings) {
  const root = dirname(path);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = join(root, `.factorio-settings-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(settings, null, 2)}\n`);
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export function registerFactorioConfig(pi: ExtensionAPI, extraSection?: (path: string, canSave: () => boolean) => Promise<SettingsSection>,
  permissionRules?: (ctx: ExtensionContext) => SettingsRow, onModeChange?: (ctx: ExtensionContext, mode: GuidanceMode) => void): void {
  let picking = false;
  let stopped = false;
  let close: (() => void) | undefined;
  pi.on("session_shutdown", () => { stopped = true; close?.(); });
  pi.registerCommand("factorio-config", {
    description: "Open Factorio user settings",
    async handler(args, ctx) {
      if (args.trim()) return ctx.ui.notify("Usage: /factorio-config", "warning");
      if (!ctx.hasUI || ctx.mode !== "tui") return ctx.ui.notify(`Open /factorio-config in the terminal UI or edit ${factorioSettingsPath()}.`, "info");
      if (stopped || picking || !ctx.isIdle()) return ctx.ui.notify("Wait until Pi is idle before opening Factorio settings.", "warning");
      picking = true;
      try {
        const path = factorioSettingsPath();
        const settings = await readSettings(path);
        const current = settings.modelCategories ?? {};
        let moshi = settings.moshiTodoCompatibility ?? false;
        let permissions = settings.permissionsEnabled ?? false;
        let guidanceMode: GuidanceMode = settings.guidanceMode ?? defaultGuidanceMode;
        const display = { ...defaultTodoDisplay, ...settings.todoDisplay };
        if (stopped) return;
        const available = [...new Set(ctx.modelRegistry.getAvailable().map(({ provider, id }) => `${provider}/${id}`).filter(validModel))].sort();
        const sections: SettingsSection[] = [{ title: "Model categories", rows: modelCategories.map((category) => ({
          label: category,
          value: () => current[category] ?? "Not configured",
          help: available.length ? `Model used for profiles with modelCategory: ${category}.` : "No models available. Configure a Pi provider to choose a model.",
          choices: () => [
            ...(current[category] ? [{ value: "", label: clearCategory }] : []),
            ...available.map((value) => ({ value, label: value })),
          ],
          async save(choice) {
            if (stopped || !ctx.isIdle()) throw new Error("Pi is busy or closing; no settings were changed.");
            const model = choice || undefined;
            if (model === current[category]) return;
            await setCategory(path, category, model, current[category]);
            if (model === undefined) delete current[category];
            else current[category] = model;
          },
        })) }];
        sections.push({ title: "Todo display", rows: [{
          label: "Widget rows",
          value: () => display.rows ? String(display.rows) : "Off",
          help: "Compact widget lines, including heading and overflow. Off hides only the widget. Edit factorio-settings.json for a custom limit. /reload applies changes.",
          choices: () => todoRowOptions.map((rows) => ({ value: String(rows), label: rows ? String(rows) : "Off" })),
          async save(choice) {
            if (stopped || !ctx.isIdle()) throw new Error("Pi is busy or closing; no settings were changed.");
            const next = Number(choice);
            if (!todoRowOptions.includes(next) || next === display.rows) return;
            await saveTodoDisplay(path, "rows", next, display.rows);
            display.rows = next;
          },
        }, {
          label: "Widget shortcut",
          value: () => todoShortcutLabel(display.shortcut),
          help: "Toggle the Todo widget. Edit factorio-settings.json for another Pi key. /reload applies changes.",
          choices: () => [...new Set([display.shortcut, ...todoShortcutKeys])].map((key) => ({ value: key, label: todoShortcutLabel(key) })),
          async save(choice) {
            if (stopped || !ctx.isIdle()) throw new Error("Pi is busy or closing; no settings were changed.");
            const next = todoKey(choice);
            if (!next || next === display.shortcut) return;
            await saveTodoDisplay(path, "shortcut", next, display.shortcut);
            display.shortcut = next;
          },
        }] });
        sections.push({ title: "Todo integrations", rows: [{
          label: "Moshi checklists",
          value: () => moshi ? "On" : "Off",
          help: "Adds task names and statuses to saved transcripts for Moshi Chat View. Disable pi-tasks first. Changes apply after /reload.",
          choices: () => [{ value: "off", label: "Off" }, { value: "on", label: "On", description: "Store task names and statuses for Moshi after /reload" }],
          async save(choice) {
            if (stopped || !ctx.isIdle()) throw new Error("Pi is busy or closing; no settings were changed.");
            const next = choice === "on";
            if (next === moshi) return;
            if (next && pi.getAllTools?.().some(({ name }) => name === "task_plan" || name === "task_resume")) {
              throw new Error("Disable pi-tasks before enabling Moshi checklist compatibility.");
            }
            await saveMoshiTodoCompatibility(path, next, moshi);
            moshi = next;
          },
        }] });
        sections.push({ title: "Agent", rows: [{
          label: "Mode",
          value: () => guidanceModeLabels[guidanceMode],
          help: "Changes how Pi approaches work from the next turn. Does not change tool permissions.",
          choices: () => guidanceModes.map((value) => ({ value, label: guidanceModeLabels[value], description: guidanceModeDescriptions[value] })),
          async save(choice) {
            if (stopped || !ctx.isIdle()) throw new Error("Pi is busy or closing; no settings were changed.");
            if (!isGuidanceMode(choice) || choice === guidanceMode) return;
            await saveGuidanceMode(path, choice, guidanceMode);
            guidanceMode = choice;
            onModeChange?.(ctx, choice);
          },
        }] });
        if (extraSection) sections.unshift(await extraSection(path, () => !stopped && ctx.isIdle()));
        if (permissionRules) sections.push({ title: "Permissions", rows: [{
          label: "Tool permissions",
          value: () => permissions ? "On" : "Off",
          help: "Enable policy enforcement for this Pi profile. Changes apply after /reload; turning it off keeps all rules.",
          choices: () => [{ value: "off", label: "Off" }, { value: "on", label: "On" }],
          async save(choice) {
            if (stopped || !ctx.isIdle()) throw new Error("Pi is busy or closing; no settings were changed.");
            if (choice !== "on" && choice !== "off") return;
            const next = choice === "on";
            if (next === permissions) return;
            await savePermissionsEnabled(path, next, permissions);
            permissions = next;
          },
        }, permissionRules(ctx)] });
        if (!stopped) await showSettingsPanel(ctx, path, sections, (dismiss) => { close = dismiss; });
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : "Could not save Factorio settings.", "error");
      } finally { close = undefined; picking = false; }
    },
  });
}
