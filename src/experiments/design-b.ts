import type { Pool } from "pg";
import { checkpoint } from "../checkpoints/checkpoint.js";
import {
  hashPayload,
  IncrementPayload,
  IncrementResult,
} from "../common/request.js";
import {
  executeBusinessIncrement,
  lookupCompletion,
  persistCompletion,
  validateCompletionPayload,
} from "../database/operations.js";

export async function runDesignB(pool: Pool, requestId: string, payload: IncrementPayload): Promise<IncrementResult> {
  const payloadHash = hashPayload(payload);
  const completion = await lookupCompletion(pool, requestId);
  if (completion) {
    return validateCompletionPayload(completion, payloadHash);
  }

  const result = await executeBusinessIncrement(pool, requestId, payload);
  await checkpoint("after_effect_commit", requestId);
  await persistCompletion(pool, requestId, payloadHash, result);
  await checkpoint("after_completion_commit", requestId);
  return result;
}
