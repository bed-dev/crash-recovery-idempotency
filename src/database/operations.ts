import type { Pool, PoolClient } from "pg";
import { checkpoint } from "../checkpoints/checkpoint.js";
import { IncrementPayload, IncrementResult, PayloadConflictError } from "../common/request.js";

export interface CompletionRecord {
  payloadHash: string;
  result: IncrementResult | null;
}

export async function lookupCompletion(pool: Pool, requestId: string): Promise<CompletionRecord | null> {
  const result = await pool.query<{ payload_hash: string; result: IncrementResult | null }>(
    "SELECT payload_hash, result FROM completions WHERE request_id = $1",
    [requestId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const stored = row.result;
  return {
    payloadHash: row.payload_hash,
    result: stored
      ? { requestId: stored.requestId, counterId: stored.counterId, amount: stored.amount, value: stored.value }
      : null,
  };
}

export function validateCompletionPayload(completion: CompletionRecord, payloadHash: string): IncrementResult {
  if (completion.payloadHash !== payloadHash) throw new PayloadConflictError();
  if (completion.result === null) throw new Error("Stored completion has no result.");
  return completion.result;
}

export async function readCounter(client: PoolClient, counterId: number): Promise<string | null> {
  const result = await client.query<{ value: string }>("SELECT value FROM counters WHERE counter_id = $1", [counterId]);
  return result.rows[0]?.value ?? null;
}

export async function insertEffect(client: PoolClient, requestId: string, payload: IncrementPayload): Promise<void> {
  await client.query(
    "INSERT INTO effects (request_id, counter_id, amount) VALUES ($1, $2, $3)",
    [requestId, payload.counterId, payload.amount],
  );
}

export async function executeBusinessIncrement(pool: Pool, requestId: string, payload: IncrementPayload): Promise<IncrementResult> {
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("UPDATE counters SET value = value + $2 WHERE counter_id = $1", [payload.counterId, payload.amount]);
    await insertEffect(client, requestId, payload);
    const value = await readCounter(client, payload.counterId);
    if (value === null) {
      const error = new Error("Counter not found.") as Error & { statusCode: number; code: string };
      error.statusCode = 404;
      error.code = "COUNTER_NOT_FOUND";
      throw error;
    }
    await checkpoint("before_effect_commit", requestId);
    await client.query("COMMIT");
    transactionOpen = false;
    return { requestId, ...payload, value };
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original database error.
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function persistCompletion(
  pool: Pool,
  requestId: string,
  payloadHash: string,
  result: IncrementResult,
): Promise<void> {
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query(
      "INSERT INTO completions (request_id, payload_hash, result, completed_at) VALUES ($1, $2, $3::jsonb, CURRENT_TIMESTAMP)",
      [requestId, payloadHash, JSON.stringify(result)],
    );
    await client.query("COMMIT");
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original database error.
      }
    }
    throw error;
  } finally {
    client.release();
  }
}
