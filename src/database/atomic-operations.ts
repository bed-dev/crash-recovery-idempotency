import type { Pool, PoolClient } from "pg";
import { checkpoint } from "../checkpoints/checkpoint.js";
import {
  assertPayloadMatches,
  IncrementPayload,
  IncrementResult,
} from "../common/request.js";
import { insertEffect, readCounter } from "./operations.js";

interface ExistingCompletion {
  payload_hash: string;
  result: IncrementResult | null;
  completed_at: Date | null;
}

function storedResult(result: IncrementResult | null, completedAt: Date | null, requestId: string): IncrementResult {
  if (result === null || completedAt === null) {
    throw new Error(`Completion claim for ${requestId} exists without a committed result.`);
  }
  return {
    requestId: result.requestId,
    counterId: result.counterId,
    amount: result.amount,
    value: result.value,
  };
}

function counterNotFound(): Error & { statusCode: number; code: string } {
  const error = new Error("Counter not found.") as Error & { statusCode: number; code: string };
  error.statusCode = 404;
  error.code = "COUNTER_NOT_FOUND";
  return error;
}

async function rollback(client: PoolClient): Promise<Error | undefined> {
  try {
    await client.query("ROLLBACK");
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

export async function executeAtomicIncrement(
  pool: Pool,
  requestId: string,
  payloadHash: string,
  payload: IncrementPayload,
): Promise<IncrementResult> {
  const client = await pool.connect();
  let transactionOpen = false;
  let commitInProgress = false;
  let releaseError: Error | undefined;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    const claim = await client.query<{ request_id: string }>(
      `INSERT INTO completions (request_id, payload_hash)
       VALUES ($1, $2)
       ON CONFLICT (request_id) DO NOTHING
       RETURNING request_id`,
      [requestId, payloadHash],
    );

    if (claim.rowCount === 0) {
      const existing = await client.query<ExistingCompletion>(
        "SELECT payload_hash, result, completed_at FROM completions WHERE request_id = $1",
        [requestId],
      );
      const row = existing.rows[0];
      if (!row) throw new Error(`Conflicting completion for ${requestId} was not visible in the following Read Committed statement.`);
      assertPayloadMatches(row.payload_hash, payloadHash);
      const result = storedResult(row.result, row.completed_at, requestId);
      if (row.result?.requestId !== requestId) {
        throw new Error(`Stored completion result does not match request ID ${requestId}.`);
      }

      commitInProgress = true;
      await client.query("COMMIT");
      transactionOpen = false;
      commitInProgress = false;
      return result;
    }
    if (claim.rowCount !== 1) throw new Error(`Unexpected completion claim row count: ${claim.rowCount}.`);

    const update = await client.query(
      "UPDATE counters SET value = value + $2 WHERE counter_id = $1",
      [payload.counterId, payload.amount],
    );
    if (update.rowCount !== 1) throw counterNotFound();

    await insertEffect(client, requestId, payload);
    const value = await readCounter(client, payload.counterId);
    if (value === null) throw counterNotFound();
    const result: IncrementResult = { requestId, ...payload, value };

    const completion = await client.query(
      `UPDATE completions
       SET result = $3::jsonb, completed_at = CURRENT_TIMESTAMP
       WHERE request_id = $1 AND payload_hash = $2 AND result IS NULL AND completed_at IS NULL`,
      [requestId, payloadHash, JSON.stringify(result)],
    );
    if (completion.rowCount !== 1) {
      throw new Error(`Expected to complete one owned request claim, updated ${completion.rowCount ?? "unknown"} rows.`);
    }

    await checkpoint("before_atomic_commit", requestId);
    commitInProgress = true;
    await client.query("COMMIT");
    transactionOpen = false;
    commitInProgress = false;
    return result;
  } catch (error) {
    if (commitInProgress) {
      // COMMIT may have reached PostgreSQL even if its acknowledgement was lost.
      releaseError = error instanceof Error ? error : new Error(String(error));
    } else if (transactionOpen) {
      const rollbackError = await rollback(client);
      transactionOpen = false;
      if (rollbackError) {
        releaseError = rollbackError;
        throw new AggregateError([error, rollbackError], "Design C failed and its PostgreSQL transaction could not be rolled back.");
      }
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}
