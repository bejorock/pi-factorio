import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, fsyncSync, openSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWorkflowAgentScheduler } from "../src/features/workflow/agent-scheduler.ts";

const schedulerUrl = new URL("../src/features/workflow/agent-scheduler.ts", import.meta.url).href;
const spec = { key: "audit-file", fingerprint: "a".repeat(64) };

// External writer fixture: the scheduler never needs to know the persistence format.
function recordAndSync(log, record) {
  const fd = openSync(log, "a", 0o600);
  try {
    appendFileSync(fd, JSON.stringify(record) + "\n");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

for (const crashAt of ["before-start-commit", "inside-attempt", "after-result-commit"]) {
  test(`agent checkpoints fail closed across process death ${crashAt}`, { skip: process.platform === "win32" }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "factorio-agent-crash-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const log = join(dir, "agents.jsonl");
    const effects = join(dir, "effects");
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
      import { openSync, appendFileSync, fsyncSync, closeSync } from 'node:fs';
      import { createWorkflowAgentScheduler } from ${JSON.stringify(schedulerUrl)};
      const recordAndSync = ${recordAndSync};
      const [mode, log, effects] = process.argv.slice(1);
      const die = () => process.kill(process.pid, 'SIGKILL');
      const s = createWorkflowAgentScheduler({ commit(record) {
        if (mode === 'before-start-commit') die();
        recordAndSync(log, record);
        if (mode === 'after-result-commit' && record.kind === 'settled') die();
      } });
      await s.submit(${JSON.stringify(spec)}, () => {
        recordAndSync(effects, 'did work');
        if (mode === 'inside-attempt') die();
        return { status: 'completed', value: { reviewed: 1 } };
      });
    `, crashAt, log, effects], { timeout: 5_000, encoding: "utf8" });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    const read = (path) => {
      try { return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line)); }
      catch (error) { if (error.code === "ENOENT") return []; throw error; }
    };
    const recorded = read(log);
    const priorEffects = read(effects);
    const s = createWorkflowAgentScheduler({ recorded, commit: (record) => { recordAndSync(log, record); } });
    if (crashAt === "before-start-commit") {
      assert.deepEqual(recorded, []);
      assert.deepEqual(priorEffects, []);
      assert.deepEqual(await s.submit(spec, () => {
        recordAndSync(effects, "did work");
        return { status: "completed", value: { reviewed: 1 } };
      }), { status: "completed", value: { reviewed: 1 } });
    } else {
      assert.deepEqual(priorEffects, ["did work"]);
      const result = await s.submit(spec, () => assert.fail("relaunched previously attempted work"));
      if (crashAt === "inside-attempt") {
        assert.deepEqual(result, { status: "unknown" });
        assert.match(s.failure().message, /unknown/);
        assert.equal(read(log).length, 1);
      } else {
        assert.deepEqual(result, { status: "completed", value: { reviewed: 1 } });
        assert.equal(s.failure(), undefined);
        assert.equal(read(log).length, 2);
      }
    }
    assert.deepEqual(read(effects), ["did work"]);
    await s.close();
  });
}
