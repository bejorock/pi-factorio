import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, "Run this check with npm run check:package");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const manifest = json(join(root, "package.json"));
const skillReferences = {
  "factorio-ask": ["contract"],
  "factorio-permissions": [],
  "factorio-subagents": ["frontmatter", "calls"],
  "factorio-todos": ["events"],
  "factorio-workflows": ["authoring", "calls", "recovery"],
};
const skills = Object.keys(skillReferences);
const permissionLicense = "src/features/permission/upstream/LICENSE";
const skillPaths = skills.flatMap((name) => [
  `skills/${name}/SKILL.md`,
  ...skillReferences[name].map((reference) => `skills/${name}/references/${reference}.md`),
]);
const lock = json(join(root, "package-lock.json"));
for (const entry of [lock, lock.packages[""]]) {
  assert.equal(entry.name, manifest.name);
  assert.equal(entry.version, manifest.version);
}
assert.equal(lock.packages[""].license, manifest.license);
const heading = readFileSync(join(root, "CHANGELOG.md"), "utf8").match(/^## \[([^\]]+)\]/m);
assert.equal(heading?.[1], manifest.version, "Top changelog version must match package.json");

const piRoot = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
const piCli = resolve(piRoot, json(join(piRoot, "package.json")).bin.pi);
const tmp = mkdtempSync(join(tmpdir(), "pi-factorio-package-"));
const installRoot = join(tmp, "install");
const project = join(tmp, "project");
const config = join(tmp, "pi-config");
for (const dir of [installRoot, project, config]) mkdirSync(dir);

const env = { ...process.env, PI_CODING_AGENT_DIR: config, PI_OFFLINE: "1", NO_COLOR: "1" };
delete env.NODE_PATH;
delete env.NODE_OPTIONS;
const node = (args, cwd, input) => execFileSync(process.execPath, args, {
  cwd, env, input, encoding: "utf8", timeout: 90_000,
});
const npm = (args, cwd) => node([npmCli, ...args], cwd);

try {
  const [pack] = JSON.parse(npm(["pack", "--json", "--pack-destination", tmp], root));
  assert.equal(pack.name, manifest.name);
  assert.equal(pack.version, manifest.version);
  const paths = new Set(pack.files.map(({ path }) => path));
  for (const path of paths) {
    assert.ok(
      (/^(?:src\/|docs\/|package\.json$|README\.md$|CHANGELOG\.md$|LICEN[CS]E(?:\.[a-z]+)?$)/i.test(path) || skillPaths.includes(path))
        && !path.split("/").some((part) => part.startsWith(".") || part === "node_modules"),
      `Unexpected tarball file: ${path}`,
    );
  }
  for (const path of ["package.json", "README.md", "CHANGELOG.md", "LICENSE", "src/features/hub/README.md", "src/features/notes/README.md", "src/features/workflow/isolated-worker.mjs", "src/features/workflow/state-worker.mjs", permissionLicense, ...skillPaths,
    ...manifest.pi.extensions.map((path) => path.replace(/^\.\//, ""))]) {
    assert.ok(paths.has(path), `Missing tarball file: ${path}`);
  }

  npm(["install", "--legacy-peer-deps", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund",
    join(tmp, pack.filename)], installRoot);
  assert.ok(existsSync(join(installRoot, "node_modules", manifest.name, "package.json")));
  for (const peer of Object.keys(manifest.peerDependencies)) {
    assert.ok(!existsSync(join(installRoot, "node_modules", peer)), `Unexpected installed host peer: ${peer}`);
  }
  const installed = join(installRoot, "node_modules", manifest.name);
  assert.equal(json(join(installed, "package.json")).license, manifest.license);
  for (const path of ["LICENSE", permissionLicense, ...skillPaths]) {
    assert.deepEqual(readFileSync(join(installed, path)), readFileSync(join(root, path)), `Installed ${path} differs from the source`);
  }
  node([piCli, "install", installed], project);
  const output = node([piCli, "--offline", "--no-session", "--no-mcp", "--no-context-files", "--mode", "rpc"], project,
    `${JSON.stringify({ type: "get_commands", id: "commands" })}\n${JSON.stringify({ type: "prompt", id: "status", message: "/factorio-status" })}\n`);
  const messages = output.trim().split("\n").map((line) => JSON.parse(line));
  const response = messages.find(({ id }) => id === "commands");
  assert.equal(response?.success, true, "Pi did not return its command catalog");
  for (const name of ["factorio-status", "factorio-config", "factorio-mode", "factorio-hub", "factorio-permissions", "factorio-permissions:advanced", "factorio-permissions:auto-approve", "subagents", "subagent-instances", "subagent-runs", "todos", "workflows", "workflow-runs"]) {
    assert.ok(response.data.commands.some((command) => command.name === name && command.source === "extension"),
      `Installed package did not provide /${name}`);
  }
  for (const name of skills) {
    const matches = response.data.commands.filter((command) => command.name === `skill:${name}`);
    assert.equal(matches.length, 1, `Expected one installed /skill:${name}`);
    assert.equal(matches[0].source, "skill");
    assert.equal(matches[0].sourceInfo?.origin, "package");
    assert.equal(matches[0].sourceInfo?.path, join(installed, `skills/${name}/SKILL.md`));
    assert.ok(matches[0].description?.trim(), `Missing routing description for /skill:${name}`);
  }
  assert.ok(messages.some((message) => message.type === "extension_ui_request" && message.method === "notify"
    && message.message === "Pi Factorio is loaded."), "Installed /factorio-status did not run");
  console.log(`${pack.filename}: ${paths.size} files, ${pack.size} bytes, ${pack.integrity}`);
  console.log("Tarball installed with no host peers; clean Pi ran /factorio-status and discovered all bundled skills with their reference files intact.");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
