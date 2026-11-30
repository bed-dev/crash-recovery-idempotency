import assert from "node:assert/strict";
import test from "node:test";
import { SessionCleanupPollError, SessionCleanupTimeout, waitForApplicationCleanup } from "./database.js";

test("database cleanup polling waits until the tagged sessions disappear", async () => {
  let inspections = 0;
  const result = await waitForApplicationCleanup(async () => {
    inspections += 1;
    return inspections < 2
      ? { count: 1, sessions: [{ pid: 123, state: "idle in transaction", xactStart: "2026-11-27T00:00:00.000Z" }] }
      : { count: 0, sessions: [] };
  }, "crash-recovery-exp-test", { timeoutMs: 100, intervalMs: 1 });

  assert.equal(result.polls, 2);
  assert.equal(result.lastSnapshot.count, 0);
});

test("database cleanup timeout contains the last PostgreSQL session diagnostics", async () => {
  await assert.rejects(
    waitForApplicationCleanup(
      async () => ({ count: 1, sessions: [{ pid: 456, state: "idle in transaction", xactStart: "2026-11-27T00:00:00.000Z" }] }),
      "crash-recovery-exp-stuck",
      { timeoutMs: 5, intervalMs: 1 },
    ),
    (error: unknown) => {
      assert.ok(error instanceof SessionCleanupTimeout);
      assert.equal(error.diagnostics.lastSnapshot.sessions[0]?.pid, 456);
      assert.match(error.message, /crash-recovery-exp-stuck/);
      return true;
    },
  );
});

test("database cleanup query failures retain poll diagnostics", async () => {
  await assert.rejects(
    waitForApplicationCleanup(async () => {
      throw new Error("statement timeout");
    }, "crash-recovery-exp-query-error", { timeoutMs: 100, intervalMs: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof SessionCleanupPollError);
      assert.equal(error.diagnostics.polls, 1);
      assert.match(error.message, /statement timeout/);
      return true;
    },
  );
});
