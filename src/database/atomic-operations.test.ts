import assert from "node:assert/strict";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { PayloadConflictError } from "../common/request.js";
import { executeAtomicIncrement } from "./atomic-operations.js";

interface MockReply {
  rows?: unknown[];
  rowCount?: number;
}

function createMockPool(replies: (sql: string) => MockReply | Error) {
  const statements: string[] = [];
  const released: unknown[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql.trim().replace(/\s+/g, " "));
      const reply = replies(sql.trim());
      if (reply instanceof Error) throw reply;
      return { rows: reply.rows ?? [], rowCount: reply.rowCount ?? 0 };
    },
    release(error?: Error | boolean) {
      released.push(error);
    },
  } as unknown as PoolClient;
  let checkedOut = 0;
  const pool = {
    async connect() {
      checkedOut += 1;
      return client;
    },
  } as unknown as Pool;
  return { pool, statements, released, get checkedOut() { return checkedOut; } };
}

test("atomic owner executes claim, effect, result update, and commit on one client", async () => {
  const mock = createMockPool((sql) => {
    if (sql === "BEGIN" || sql === "COMMIT") return {};
    if (sql.includes("INSERT INTO completions")) return { rows: [{ request_id: "atomic-request" }], rowCount: 1 };
    if (sql.startsWith("UPDATE counters")) return { rowCount: 1 };
    if (sql.startsWith("INSERT INTO effects")) return { rowCount: 1 };
    if (sql.startsWith("SELECT value FROM counters")) return { rows: [{ value: "1" }], rowCount: 1 };
    if (sql.startsWith("UPDATE completions")) return { rowCount: 1 };
    throw new Error(`Unexpected SQL in test: ${sql}`);
  });
  const oldTestMode = process.env.RESEARCH_TEST_MODE;
  const oldCheckpointMode = process.env.RESEARCH_CHECKPOINTS;
  process.env.RESEARCH_TEST_MODE = "0";
  process.env.RESEARCH_CHECKPOINTS = "0";
  try {
    const result = await executeAtomicIncrement(mock.pool, "atomic-request", "hash-1", { counterId: 1, amount: 1 });
    assert.deepEqual(result, { requestId: "atomic-request", counterId: 1, amount: 1, value: "1" });
    assert.equal(mock.checkedOut, 1);
    assert.deepEqual(mock.statements, [
      "BEGIN",
      "INSERT INTO completions (request_id, payload_hash) VALUES ($1, $2) ON CONFLICT (request_id) DO NOTHING RETURNING request_id",
      "UPDATE counters SET value = value + $2 WHERE counter_id = $1",
      "INSERT INTO effects (request_id, counter_id, amount) VALUES ($1, $2, $3)",
      "SELECT value FROM counters WHERE counter_id = $1",
      "UPDATE completions SET result = $3::jsonb, completed_at = CURRENT_TIMESTAMP WHERE request_id = $1 AND payload_hash = $2 AND result IS NULL AND completed_at IS NULL",
      "COMMIT",
    ]);
    assert.deepEqual(mock.released, [undefined]);
  } finally {
    if (oldTestMode === undefined) delete process.env.RESEARCH_TEST_MODE;
    else process.env.RESEARCH_TEST_MODE = oldTestMode;
    if (oldCheckpointMode === undefined) delete process.env.RESEARCH_CHECKPOINTS;
    else process.env.RESEARCH_CHECKPOINTS = oldCheckpointMode;
  }
});

test("conflicting committed claim is selected on the same transaction and replays without effects", async () => {
  const stored = { requestId: "atomic-request", counterId: 1, amount: 1, value: "1" };
  const mock = createMockPool((sql) => {
    if (sql === "BEGIN" || sql === "COMMIT") return {};
    if (sql.includes("INSERT INTO completions")) return { rowCount: 0 };
    if (sql.startsWith("SELECT payload_hash")) return { rows: [{ payload_hash: "hash-1", result: stored, completed_at: new Date() }], rowCount: 1 };
    throw new Error(`Unexpected SQL in duplicate path: ${sql}`);
  });
  const oldTestMode = process.env.RESEARCH_TEST_MODE;
  const oldCheckpointMode = process.env.RESEARCH_CHECKPOINTS;
  process.env.RESEARCH_TEST_MODE = "0";
  process.env.RESEARCH_CHECKPOINTS = "0";
  try {
    const result = await executeAtomicIncrement(mock.pool, "atomic-request", "hash-1", { counterId: 1, amount: 1 });
    assert.deepEqual(result, stored);
    assert.deepEqual(mock.statements, [
      "BEGIN",
      "INSERT INTO completions (request_id, payload_hash) VALUES ($1, $2) ON CONFLICT (request_id) DO NOTHING RETURNING request_id",
      "SELECT payload_hash, result, completed_at FROM completions WHERE request_id = $1",
      "COMMIT",
    ]);
  } finally {
    if (oldTestMode === undefined) delete process.env.RESEARCH_TEST_MODE;
    else process.env.RESEARCH_TEST_MODE = oldTestMode;
    if (oldCheckpointMode === undefined) delete process.env.RESEARCH_CHECKPOINTS;
    else process.env.RESEARCH_CHECKPOINTS = oldCheckpointMode;
  }
});

test("payload mismatch rolls back and COMMIT failure is surfaced without an unsafe rollback", async () => {
  const mock = createMockPool((sql) => {
    if (sql === "BEGIN") return {};
    if (sql.includes("INSERT INTO completions")) return { rowCount: 0 };
    if (sql.startsWith("SELECT payload_hash")) return { rows: [{ payload_hash: "different", result: null, completed_at: null }], rowCount: 1 };
    if (sql === "ROLLBACK") return {};
    throw new Error(`Unexpected SQL in mismatch path: ${sql}`);
  });
  const oldTestMode = process.env.RESEARCH_TEST_MODE;
  const oldCheckpointMode = process.env.RESEARCH_CHECKPOINTS;
  process.env.RESEARCH_TEST_MODE = "0";
  process.env.RESEARCH_CHECKPOINTS = "0";
  try {
    await assert.rejects(
      executeAtomicIncrement(mock.pool, "atomic-request", "hash-1", { counterId: 1, amount: 1 }),
      PayloadConflictError,
    );
    assert.equal(mock.statements.at(-1), "ROLLBACK");
  } finally {
    if (oldTestMode === undefined) delete process.env.RESEARCH_TEST_MODE;
    else process.env.RESEARCH_TEST_MODE = oldTestMode;
    if (oldCheckpointMode === undefined) delete process.env.RESEARCH_CHECKPOINTS;
    else process.env.RESEARCH_CHECKPOINTS = oldCheckpointMode;
  }

  const commitError = new Error("connection lost while awaiting COMMIT");
  const ambiguous = createMockPool((sql) => {
    if (sql === "BEGIN") return {};
    if (sql.includes("INSERT INTO completions")) return { rows: [{ request_id: "atomic-request" }], rowCount: 1 };
    if (sql.startsWith("UPDATE counters")) return { rowCount: 1 };
    if (sql.startsWith("INSERT INTO effects")) return { rowCount: 1 };
    if (sql.startsWith("SELECT value FROM counters")) return { rows: [{ value: "1" }], rowCount: 1 };
    if (sql.startsWith("UPDATE completions")) return { rowCount: 1 };
    if (sql === "COMMIT") return commitError;
    throw new Error(`Unexpected SQL in ambiguous commit path: ${sql}`);
  });
  process.env.RESEARCH_TEST_MODE = "0";
  process.env.RESEARCH_CHECKPOINTS = "0";
  try {
    await assert.rejects(
      executeAtomicIncrement(ambiguous.pool, "atomic-request", "hash-1", { counterId: 1, amount: 1 }),
      (error: unknown) => error === commitError,
    );
    assert.equal(ambiguous.statements.includes("ROLLBACK"), false);
    assert.deepEqual(ambiguous.released, [commitError]);
  } finally {
    if (oldTestMode === undefined) delete process.env.RESEARCH_TEST_MODE;
    else process.env.RESEARCH_TEST_MODE = oldTestMode;
    if (oldCheckpointMode === undefined) delete process.env.RESEARCH_CHECKPOINTS;
    else process.env.RESEARCH_CHECKPOINTS = oldCheckpointMode;
  }
});
