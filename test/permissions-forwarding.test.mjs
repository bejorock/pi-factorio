import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AskDialogQueue } from "../src/features/permission/upstream/authority/ask-dialog-queue.ts";
import { ForwardedRequestServer } from "../src/features/permission/upstream/authority/forwarded-request-server.ts";
import { ensurePermissionForwardingLocation, writeJsonFileAtomic } from "../src/features/permission/upstream/authority/forwarding-io.ts";
import { PERMISSION_FORWARDING_POLL_INTERVAL_MS } from "../src/features/permission/upstream/authority/permission-forwarding.ts";
import { PermissionPrompter } from "../src/features/permission/upstream/authority/permission-prompter.ts";

const approval = {
  approved: true, state: "approved_for_serving_session", decidedBy: { kind: "user", via: "dialog" },
};
const reportKeys = ["permission_request.approved", "forwarded_permission.approved", "forwarded_permission.session_recorded"];

function fixture(t, authorize) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const forwardingDir = mkdtempSync(join(tmpdir(), "factorio-forwarded-decision-"));
  t.after(() => rmSync(forwardingDir, { recursive: true, force: true }));
  const sessionId = "serving-session";
  const location = ensurePermissionForwardingLocation(null, forwardingDir, sessionId);
  const review = [], decisions = [], grants = [];
  const logger = { review: (event, fields) => review.push({ event, ...fields }), debug() {} };
  const prompter = new PermissionPrompter({ logger });
  const server = new ForwardedRequestServer({
    forwardingDir, logger,
    policy: { resolve() { assert.fail("Legacy test requests reach the approval dialog"); } },
    escalator: { escalate: (details) => prompter.prompt({ authorize }, details) },
    broadcaster: { emitDecision: (event) => decisions.push(event) },
    recorder: { recordSessionApproval: ({ grants: recorded }) => grants.push(...recorded) },
  });
  const requestPath = join(location.requestsDir, "pending.json");
  const responsePath = join(location.responsesDir, "pending.json");
  return {
    requestPath, responsePath, review, decisions, grants,
    drain(expiresAt) {
      writeFileSync(requestPath, JSON.stringify({ id: "pending", createdAt: Date.now(), expiresAt,
        requesterSessionId: "child-session", requesterAgentName: "worker", targetSessionId: sessionId,
        surface: "write", value: "report.txt", sessionApproval: { grants: [{ surface: "write", pattern: "report.txt" }] },
      }));
      return server.processInbox({ sessionManager: { getSessionId: () => sessionId } });
    },
  };
}

function assertAbandoned(run, reason) {
  assert.throws(() => readFileSync(run.responsePath), { code: "ENOENT" });
  assert.deepEqual(run.grants, []);
  assert.deepEqual(run.decisions.map(({ result }) => result), ["deny"]);
  assert.equal(run.review.some(({ event }) => reportKeys.includes(event)), false);
  assert.match(run.review.find(({ event }) => event === "forwarded_permission.abandoned")?.reason, reason);
}

test("a forwarded session grant is refused at the deadline even before the expiry timer runs", async (t) => {
  const answer = Promise.withResolvers();
  const run = fixture(t, () => answer.promise);
  const expiry = Date.now() + 1000;
  const draining = run.drain(expiry);
  t.mock.timers.setTime(expiry);
  answer.resolve(approval);
  await draining;
  assertAbandoned(run, /expired/);
});

test("withdrawing a visible forwarded request releases the inbox and ignores a late answer", async (t) => {
  const answer = Promise.withResolvers();
  let signal;
  const run = fixture(t, (details) => { signal = details.requestSignal; return answer.promise; });
  // An old peer without expiresAt can still withdraw its request.
  const draining = run.drain(undefined);
  assert.equal(signal.aborted, false);
  unlinkSync(run.requestPath);
  t.mock.timers.tick(PERMISSION_FORWARDING_POLL_INTERVAL_MS);
  assert.equal(signal.aborted, true);
  await draining;
  answer.resolve(approval);
  await answer.promise;
  assertAbandoned(run, /stopped waiting/);
});

test("a withdrawn request cannot claim a grant before the next poll", async (t) => {
  const answer = Promise.withResolvers();
  const run = fixture(t, () => answer.promise);
  const draining = run.drain(Date.now() + 1000);
  unlinkSync(run.requestPath);
  answer.resolve(approval);
  await draining;
  assertAbandoned(run, /stopped waiting/);
});

test("an expired approval queued behind another dialog never opens", async (t) => {
  const dialogs = new AskDialogQueue();
  const held = Promise.withResolvers();
  const occupying = dialogs.run(() => held.promise, assert.fail);
  let presented = false;
  const run = fixture(t, ({ requestSignal }) => dialogs.run(() => {
    presented = true;
    return Promise.resolve(approval);
  }, () => ({ approved: false, state: "denied" }), { signal: requestSignal }));
  const draining = run.drain(Date.now() + 1000);
  t.mock.timers.tick(1000);
  await draining;
  held.resolve();
  await occupying;
  await dialogs.run(() => Promise.resolve(), assert.fail);
  assert.equal(presented, false);
  assertAbandoned(run, /expired/);
});

test("an approval that expires while staging its response is not published", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const dir = mkdtempSync(join(tmpdir(), "factorio-forwarded-publish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const expiry = Date.now() + 1000;
  const published = writeJsonFileAtomic(null, join(dir, "reply.json"), {
    toJSON() {
      t.mock.timers.setTime(expiry);
      return approval;
    },
  }, expiry);
  assert.equal(published, false);
  assert.deepEqual(readdirSync(dir), []);
});

test("a timely forwarded session grant still records in the caller only", async (t) => {
  const run = fixture(t, async () => approval);
  const expiry = Date.now() + 1000;
  await run.drain(expiry);
  const response = JSON.parse(readFileSync(run.responsePath, "utf8"));
  assert.deepEqual(response, { approved: true, state: "approved", responderSessionId: "serving-session", respondedAt: expiry - 1000, decidedBy: approval.decidedBy });
  assert.deepEqual(run.grants, [{ surface: "write", pattern: "report.txt" }]);
  assert.deepEqual(run.decisions.map(({ result }) => result), ["allow"]);
  assert.ok(reportKeys.every((key) => run.review.some(({ event }) => event === key)));
});
