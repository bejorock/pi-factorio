import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { modelCategories, type ModelCategory } from "./agent-profile.ts";
import { showSettingsPanel, type SettingsSection } from "./settings-panel.ts";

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
interface FactorioSettings { modelCategories?: ModelCategories; askAdapters?: AskAdapter[] }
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
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((key) => key !== "modelCategories" && key !== "askAdapters")) {
      throw new Error('Expected a JSON object with optional "modelCategories" and "askAdapters" settings.');
    }
    const { modelCategories: mapping, askAdapters } = raw as Record<string, unknown>;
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

export function registerFactorioConfig(pi: ExtensionAPI, extraSection?: (path: string, canSave: () => boolean) => Promise<SettingsSection>): void {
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
        const current = await readModelCategories(path);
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
        if (extraSection) sections.unshift(await extraSection(path, () => !stopped && ctx.isIdle()));
        if (!stopped) await showSettingsPanel(ctx, path, sections, (dismiss) => { close = dismiss; });
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : "Could not save Factorio settings.", "error");
      } finally { close = undefined; picking = false; }
    },
  });
}
