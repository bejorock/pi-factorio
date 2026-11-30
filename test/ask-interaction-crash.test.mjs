import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { interactionStore } from "../src/core/interactions.ts";

for (const timing of ["before writing an answer", "after commit but before replying"]) {
  test(`Ask receipts survive SIGKILL ${timing} without adopting old requests`, { skip: process.platform === "win32", timeout: 8000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "factorio-interaction-crash-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = join(root, "session.jsonl");
    const requestId = randomUUID();
    const submissionId = randomUUID();
    const json = JSON.stringify(["Blue"]);
    const committed = timing.startsWith("after");
    const code = `
      import assert from "node:assert/strict";
      import { beginInteraction, interactionStore } from ${JSON.stringify(new URL("../src/core/interactions.ts", import.meta.url).href)};
      const [file, requestId, submissionId, json] = process.argv.slice(1);
      const run = beginInteraction(interactionStore(file, "session", "ask"), requestId);
      if (${committed}) assert.equal(run.submit(submissionId, json, ["Blue"]).status, "accepted");
      process.kill(process.pid, "SIGKILL");
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, file, requestId, submissionId, json], { stdio: ["ignore", "ignore", "pipe"] });
    t.after(() => child.kill("SIGKILL"));
    let errors = "";
    child.stderr.on("data", (chunk) => { errors += chunk; });
    const [exitCode, signal] = await once(child, "close");
    assert.deepEqual([exitCode, signal], [null, "SIGKILL"], errors);
    const store = interactionStore(file, "session", "ask");
    if (committed) {
      const receipt = { version: 1, requestId, submissionId };
      assert.deepEqual(store.status(requestId), { state: "accepted", receipt });
      assert.deepEqual(store.retry(requestId, submissionId, json), { status: "accepted", receipt });
      assert.equal(store.retry(requestId, submissionId, JSON.stringify(["Red"])).status, "conflict");
    } else {
      assert.deepEqual(store.status(requestId), { state: "inactive" });
      assert.deepEqual(store.retry(requestId, submissionId, json), { status: "closed" });
    }
    assert.throws(() => store.begin(requestId), { code: "EEXIST" });
    assert.ok(!("value" in store.status(requestId)));
  });
}
