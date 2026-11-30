import type { Pool } from "pg";
import { checkpoint } from "../checkpoints/checkpoint.js";
import { hashPayload, IncrementPayload, IncrementResult } from "../common/request.js";
import { executeAtomicIncrement } from "../database/atomic-operations.js";

export async function runDesignC(pool: Pool, requestId: string, payload: IncrementPayload): Promise<IncrementResult> {
  const result = await executeAtomicIncrement(pool, requestId, hashPayload(payload), payload);
  await checkpoint("after_atomic_commit_before_response", requestId);
  return result;
}
