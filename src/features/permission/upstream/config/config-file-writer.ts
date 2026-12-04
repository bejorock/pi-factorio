import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, type ModificationOptions, modify } from "jsonc-parser";
import {
  OWNER_ONLY_DIRECTORY_MODE,
  OWNER_ONLY_FILE_MODE,
} from "../logging/log-file-permissions.ts";
import {
  parseUnifiedConfigText,
  type UnifiedConfigLoadResult,
  unreadableConfig,
} from "./config-loader.ts";
import type { PermissionState } from "./config-schema.ts";

const EDIT_OPTIONS: ModificationOptions = {
  getInsertionIndex: () => 0,
  formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
};

/** What became of a request to set values in a config file. */
export type ConfigWriteResult =
  | { kind: "written" }
  /** The file, or the edit, has problems; nothing was written. */
  | { kind: "refused"; issues: readonly string[] }
  /** The write itself failed; the file is as it was. */
  | { kind: "failed"; message: string };

/**
 * Set top-level `values` in the config file at `path`, leaving every other
 * key as it is (ADR 0016 §4).
 *
 * The edit is made in the file's text, so comments, key order, and most of
 * the layout survive. A key not yet present is inserted at the top of the
 * object, which spares a later entry's layout and trailing comment; the
 * formatter still re-indents a single-line file or an entry on the `{` line,
 * and a comment on the `{` line ends up trailing the last inserted key.
 *
 * A file that exists but fails to read, parse, or validate is refused rather
 * than overwritten, and so is an edit whose result would not validate or
 * would not read back as exactly the original plus `values`. An absent file
 * is created.
 */
export function writePermissionCatchAll(path: string, surface: string, action: PermissionState | undefined): ConfigWriteResult {
  const { text, issue } = readForScopedEdit(path);
  if (issue) return issue;
  const existing = parseUnifiedConfigText(text ?? "{}");
  if (existing.issues.length) return { kind: "refused", issues: existing.issues };
  const current = existing.config.permission?.[surface];
  if (current === undefined && action === undefined) return { kind: "written" };
  // A new catch-all belongs *before* exceptions, never after them. Editing a
  // catch-all that already exists retains its original precedence in the file.
  const patterned = typeof current === "object";
  const key = patterned ? ["permission", surface, "*"] : ["permission", surface];
  const candidate = applyEdits(text ?? "{}", modify(text ?? "{}", key, action, EDIT_OPTIONS));
  const result = parseUnifiedConfigText(candidate);
  if (result.issues.length) return { kind: "refused", issues: result.issues };
  const expected = { ...existing.config.permission };
  if (patterned) {
    const next = { ...current };
    if (action === undefined) delete next["*"];
    else next["*"] = action;
    expected[surface] = next;
  } else if (action === undefined) delete expected[surface];
  else expected[surface] = action;
  if (!isDeepStrictEqual(result.config, { ...existing.config, permission: expected })) {
    return { kind: "refused", issues: ["The edit changed other config values; use the full editor to resolve conflicting entries."] };
  }
  return replaceFile(path, `${candidate.trimEnd()}\n`);
}

/** Explicit full-document editor saves can repair invalid files. Refuse stale text. */
export function writeConfigDocument(path: string, candidate: string, expected: string | undefined): ConfigWriteResult {
  const { text, issue } = readForScopedEdit(path);
  if (issue) return issue;
  if (text !== expected) return { kind: "refused", issues: ["The file changed while the editor was open; reopen it before saving."] };
  const { issues } = parseUnifiedConfigText(candidate);
  if (issues.length) return { kind: "refused", issues };
  return replaceFile(path, `${candidate.trimEnd()}\n`);
}

export function readForScopedEdit(path: string): { text: string | undefined; issue?: ConfigWriteResult & { kind: "refused" } } {
  try {
    return { text: readFileSync(path, "utf-8") };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { text: undefined }
      : { text: undefined, issue: { kind: "refused", issues: unreadableConfig(error).issues } };
  }
}

export function writeConfigValues(
  path: string,
  values: Readonly<Record<string, unknown>>,
): ConfigWriteResult {
  let existing: UnifiedConfigLoadResult = { config: {}, issues: [] };
  let existingText: string | undefined;
  if (existsSync(path)) {
    try {
      existingText = readFileSync(path, "utf-8");
    } catch (error) {
      return { kind: "refused", issues: unreadableConfig(error).issues };
    }
    existing = parseUnifiedConfigText(existingText);
  }
  if (existing.issues.length > 0) {
    return { kind: "refused", issues: existing.issues };
  }

  const candidate =
    existingText === undefined
      ? `${setTopLevelValues("", values)}\n`
      : setTopLevelValues(existingText, values);
  const result = parseUnifiedConfigText(candidate);
  if (result.issues.length > 0) {
    return { kind: "refused", issues: result.issues };
  }
  const expected: Record<string, unknown> = { ...existing.config, ...values };
  for (const [key, value] of Object.entries(values)) if (value === undefined) delete expected[key];
  if (!isDeepStrictEqual(result.config, expected)) {
    return {
      kind: "refused",
      issues: [
        `Editing '${path}' in place would change content the save does not set (a duplicated key?).`,
      ],
    };
  }

  return replaceFile(path, candidate);
}

/**
 * Set each of `values` at the top level of the JSONC `text`. Keys are applied
 * last to first, each inserted at index 0, so new keys read in the order given.
 */
function setTopLevelValues(
  text: string,
  values: Readonly<Record<string, unknown>>,
): string {
  return Object.entries(values)
    .toReversed()
    .reduce(
      (edited, [key, value]) =>
        applyEdits(edited, modify(edited, [key], value, EDIT_OPTIONS)),
      text,
    );
}

/**
 * Replace `path` atomically with an owner-only file: write a uniquely named
 * temporary file created exclusively, flush it to disk, then rename it over
 * the target, so a reader sees the old file or the new one and never a part.
 */
function replaceFile(path: string, content: string): ConfigWriteResult {
  const tmpPath = `${path}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    mkdirSync(dirname(path), {
      recursive: true,
      mode: OWNER_ONLY_DIRECTORY_MODE,
    });
    fd = openSync(tmpPath, "wx", OWNER_ONLY_FILE_MODE);
    writeFileSync(fd, content, "utf-8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, path);
    return { kind: "written" };
  } catch (error) {
    try {
      if (fd !== undefined) closeSync(fd);
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures.
    }
    return { kind: "failed", message: messageOf(error) };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
