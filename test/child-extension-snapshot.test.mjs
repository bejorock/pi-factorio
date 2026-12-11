import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { snapshotChildExtensions, verifyChildExtensions } from "../src/features/subagents/extension-snapshot.ts";

const code = 'throw new Error("Discovery must not execute extension code");';

test("recoverable discovery respects personal precedence, filters, and package identity", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factorio-extension-selection-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "config");
  const packageDir = join(root, "package");
  const projectDir = join(cwd, ".pi", "extensions");
  await Promise.all([join(agentDir, "extensions"), packageDir, projectDir].map((dir) => mkdir(dir, { recursive: true })));
  const first = join(agentDir, "configured.ts");
  const automatic = join(agentDir, "extensions", "automatic.ts");
  const disabled = join(agentDir, "extensions", "disabled.ts");
  const packaged = join(packageDir, "registered.ts");
  const excluded = join(packageDir, "excluded.ts");
  const manifest = join(packageDir, "package.json");
  const writeManifest = (version) => writeFile(manifest, JSON.stringify({ name: "fixture", version, pi: { extensions: ["./registered.ts", "./excluded.ts"] } }));
  const config = join(agentDir, "settings.json");
  const settings = (extensions) => writeFile(config, JSON.stringify({ extensions, packages: [{ source: packageDir, extensions: ["registered.ts"] }] }));
  const selected = ["./configured.ts", "-extensions/disabled.ts", "-builtin:codemode"];
  const files = [first, automatic, disabled, packaged, excluded, join(projectDir, "project.ts")];
  await Promise.all([...files.map((file) => writeFile(file, code)), writeManifest("1.0.0"), settings(selected)]);
  const signal = new AbortController().signal;
  const snapshot = () => snapshotChildExtensions(cwd, signal, agentDir);
  const initial = await snapshot();
  assert.deepEqual(initial.entries.map(({ path }) => path), [first, automatic, packaged]);
  assert.deepEqual(initial.manifests.map(({ path }) => path), [manifest]);
  assert.ok(!initial.builtins.includes("builtin:codemode") && !initial.builtins.includes("builtin:mcp"));
  assert.equal(await verifyChildExtensions(initial, signal), true);

  await writeFile(excluded, `${code}\n// filtered`);
  await writeFile(disabled, `${code}\n// disabled`);
  assert.equal((await snapshot()).digest, initial.digest);
  await settings(selected.filter((pattern) => !pattern.includes("disabled.ts")));
  assert.notEqual((await snapshot()).digest, initial.digest);
  await settings(selected);
  assert.equal((await snapshot()).digest, initial.digest);

  await writeManifest("1.0.1");
  assert.notEqual((await snapshot()).digest, initial.digest);
  assert.equal(await verifyChildExtensions(initial, signal), false);
  await writeManifest("1.0.0");
  await writeFile(packaged, `${code}\n// updated entry`);
  assert.notEqual((await snapshot()).digest, initial.digest);
  assert.equal(await verifyChildExtensions(initial, signal), false);
});
