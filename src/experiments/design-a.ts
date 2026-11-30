import type { Pool } from "pg";
import { checkpoint } from "../checkpoints/checkpoint.js";
import {
  assertPayloadMatches,
  hashPayload,
  IncrementPayload,
  IncrementResult,
} from "../common/request.js";
import { executeBusinessIncrement } from "../database/operations.js";

interface MemoryCompletion {
  payloadHash: string;
  result: IncrementResult;
}

export function createDesignAHandler(
  pool: Pool,
): (requestId: string, payload: IncrementPayload) => Promise<IncrementResult> {
  const completions = new Map<string, MemoryCompletion>();

  return async (requestId, payload) => {
    const payloadHash = hashPayload(payload);
    const existing = completions.get(requestId);
    if (existing) {
      assertPayloadMatches(existing.payloadHash, payloadHash);
      return existing.result;
    }

    const result = await executeBusinessIncrement(pool, requestId, payload);
    await checkpoint("after_effect_commit_before_memory_record", requestId);
    completions.set(requestId, { payloadHash, result });
    await checkpoint("after_memory_completion_before_response", requestId);
    return result;
  };
}
