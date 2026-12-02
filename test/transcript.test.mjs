import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { childRecording, recordingKey } from "../src/core/workspace-storage.ts";
import { listChildTranscripts, readTranscript } from "../src/core/transcript.ts";

const row = (id, parentId, role, content, extra = {}) => ({ type: "message", id, parentId, message: { role, content, ...extra } });
const records = (...rows) => [{ type: "session" }, ...rows].map((x) => JSON.stringify(x)).join("\n") + "\n";

test("transcript reads only visible messages from the last recorded branch and ignores a partial tail", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "factorio-transcript-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = childRecording(root).attempt();
  const source = records(
    row("root", null, "user", "original task"),
    row("old", "root", "assistant", "abandoned branch"),
    row("tool", "root", "assistant", [{ type: "thinking", thinking: "hidden reasoning" }, { type: "toolCall", name: "read", arguments: { path: "hidden args" } }]),
    row("result", "tool", "toolResult", [{ type: "text", text: "recorded tool output" }], { toolName: "read" }),
    row("end", "result", "assistant", [{ type: "text", text: "final response" }]),
  ) + '{"type":"message"';
  await writeFile(path, source);
  assert.deepEqual(readTranscript(listChildTranscripts(root)[0]), [
    { role: "User", text: "original task" },
    { role: "Tool call", text: "read" },
    { role: "Tool result", text: "read" },
    { role: "Tool result", text: "recorded tool output" },
    { role: "Assistant", text: "final response" },
  ]);
  assert.equal(await readFile(path, "utf8"), source);
});

test("workflow recording labels support per-agent filtering without following symlinks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "factorio-transcript-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const recording = childRecording(root);
  const alpha = recording.child("alpha").attempt();
  const legacy = recording.child().attempt();
  await Promise.all([alpha, legacy].map((path) => writeFile(path, records(row("a", null, "user", "fixture")))));
  const bad = join(root, "2.jsonl");
  await symlink(alpha, bad);
  const agentKeys = new Map([[recordingKey("alpha"), "alpha"]]);
  const all = listChildTranscripts(root, { agentKeys });
  assert.deepEqual(new Set(all.map(({ path }) => path)), new Set([alpha, legacy]));
  const selected = listChildTranscripts(root, { agentKeys, agent: "alpha" });
  assert.deepEqual(selected.map(({ label, path }) => [label, path]), [["alpha · Session 1", alpha]]);
  assert.throws(() => readTranscript({ label: "link", path: bad, directories: [root] }));
});
