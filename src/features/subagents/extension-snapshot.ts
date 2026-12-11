import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { DefaultPackageManager, getAgentDir, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";

type FileIdentity = { readonly path: string; readonly sha256: string };
export type ChildExtensionSnapshot = {
  readonly digest: string;
  readonly entries: readonly FileIdentity[];
  readonly manifests: readonly FileIdentity[];
  readonly builtins: readonly string[];
};

// Pi's stock CLI built-ins. MCP stays off in children; explicit MCP grants are
// handled by the child bridge. These are not user extension startup code.
const cliBuiltins = ["llama.cpp", "codemode", "tool-search", "mcp"];
const maxEntries = 256;
const maxArgBytes = 48 * 1024;
const maxFileBytes = 16 * 1024 * 1024;

async function hashLocalFile(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const size = (await handle.stat());
    if (!size.isFile() || size.size > maxFileBytes) throw new Error("Invalid extension file");
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (let offset = 0;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, maxFileBytes + 1 - offset), offset);
      if (!bytesRead) return hash.digest("hex");
      offset += bytesRead;
      if (offset > maxFileBytes) throw new Error("Extension file exceeds the snapshot limit");
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally { await handle.close(); }
}

/** Same personal file/package selection as the offline, --no-approve Pi child. Never imports the entries. */
export async function snapshotChildExtensions(cwd: string, signal: AbortSignal, agentDir = getAgentDir()): Promise<ChildExtensionSnapshot> {
  if (!isAbsolute(agentDir)) throw new Error("Recoverable extension discovery requires an absolute Pi agent directory.");
  signal.throwIfAborted();
  try {
    const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
    if (settingsManager.drainErrors().length) throw new Error("Unreadable Pi settings");
    const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager, builtinExtensions: cliBuiltins, commandOutput: "capture" });
    // Like --offline, skip missing packages rather than installing anything.
    const { extensions } = await manager.resolve(async () => "skip");
    const entries: FileIdentity[] = [];
    const manifests: FileIdentity[] = [];
    const builtins: string[] = [];
    const seen = new Set<string>();
    const packages = new Set<string>();
    let argBytes = 0;
    for (const resource of extensions) {
      signal.throwIfAborted();
      if (!resource.enabled || resource.path === "builtin:mcp") continue;
      if (resource.metadata.source === "builtin") {
        builtins.push(resource.path);
        continue;
      }
      const path = await realpath(resource.path);
      const key = process.platform === "win32" ? path.toLowerCase() : path;
      if (seen.has(key)) continue;
      seen.add(key);
      // Do not give -e an alias which Pi could normalize to another file.
      if (path !== path.trim() || /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(resource.path + path)
        || seen.size > maxEntries || (argBytes += Buffer.byteLength(path) + 4) > maxArgBytes) throw new Error("Extension snapshot limit or unsupported path");
      entries.push({ path, sha256: await hashLocalFile(path, signal) });
      const root = resource.metadata.packageRoot;
      if (!root || packages.has(root)) continue;
      packages.add(root);
      const manifest = await realpath(join(root, "package.json")).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (manifest) manifests.push({ path: manifest, sha256: await hashLocalFile(manifest, signal) });
    }
    const digest = createHash("sha256").update(JSON.stringify([1, VERSION, entries, manifests, builtins])).digest("hex");
    return { digest, entries, manifests, builtins };
  } catch {
    signal.throwIfAborted();
    throw new Error("Could not record Pi’s personal extension selection for workflow recovery. Check Pi’s settings and installed extension files.");
  }
}

/** Keep launches on their pinned entries even if settings change during the run. */
export async function verifyChildExtensions(snapshot: ChildExtensionSnapshot, signal?: AbortSignal) {
  for (const { path, sha256 } of [...snapshot.entries, ...snapshot.manifests]) {
    if (await realpath(path) !== path || await hashLocalFile(path, signal) !== sha256) return false;
  }
  return true;
}
