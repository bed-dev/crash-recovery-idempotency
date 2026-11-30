import type { Pool, PoolClient } from "pg";
import { resetDesignBTestState } from "../database/test-reset.js";

const EXPERIMENT_APPLICATION_PATTERN = "crash-recovery-exp-%";
const LOCK_KEY_ONE = 722031;
const LOCK_KEY_TWO = 3;

export interface SessionSnapshot {
  count: number;
  sessions: Array<{ pid: number; state: string | null; xactStart: string | null }>;
}

export interface CleanupResult {
  polls: number;
  elapsedMs: number;
  lastSnapshot: SessionSnapshot;
}

export class SessionCleanupTimeout extends Error {
  constructor(readonly diagnostics: CleanupResult, applicationName: string, timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms waiting for PostgreSQL sessions for ${applicationName} to close: ${JSON.stringify(diagnostics)}`);
    this.name = "SessionCleanupTimeout";
  }
}

export class SessionCleanupPollError extends Error {
  constructor(readonly diagnostics: CleanupResult, cause: unknown) {
    super(`Failed while polling PostgreSQL session cleanup: ${JSON.stringify(diagnostics)}; cause=${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "SessionCleanupPollError";
  }
}

export async function requireTestDatabase(pool: Pool): Promise<void> {
  if (process.env.RESEARCH_TEST_MODE !== "1" || process.env.RESEARCH_ALLOW_TEST_RESET !== "1") {
    throw new Error("Experiment controller requires RESEARCH_TEST_MODE=1 and RESEARCH_ALLOW_TEST_RESET=1.");
  }
  const result = await pool.query<{ current_database: string }>("SELECT current_database() AS current_database");
  if (result.rows[0]?.current_database !== "research_test") {
    throw new Error("Refusing experimental operation outside the research_test database.");
  }
}

export async function inspectExperimentalSchema(pool: Pool) {
  const tables = ["counters", "effects", "completions"];
  const columns = await pool.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default, is_identity, identity_generation
     FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1::text[])
     ORDER BY table_name, ordinal_position`, [tables],
  );
  const indexes = await pool.query(
    "SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = ANY($1::text[]) ORDER BY tablename, indexname",
    [tables],
  );
  return { columns: columns.rows, indexes: indexes.rows };
}

export async function acquirePilotLock(pool: Pool): Promise<PoolClient> {
  await requireTestDatabase(pool);
  const client = await pool.connect();
  try {
    const result = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock($1, $2) AS acquired", [LOCK_KEY_ONE, LOCK_KEY_TWO]);
    if (!result.rows[0]?.acquired) throw new Error("Another pilot controller holds the research_test advisory lock.");
    return client;
  } catch (error) {
    client.release();
    throw error;
  }
}

export async function releasePilotLock(client: PoolClient): Promise<void> {
  try {
    await client.query("SELECT pg_advisory_unlock($1, $2)", [LOCK_KEY_ONE, LOCK_KEY_TWO]);
  } finally {
    client.release();
  }
}

export async function activeExperimentSessions(pool: Pool): Promise<SessionSnapshot> {
  const result = await pool.query<{ pid: number; state: string | null; xact_start: Date | null }>(
    "SELECT pid, state, xact_start FROM pg_stat_activity WHERE application_name LIKE $1 AND pid <> pg_backend_pid() ORDER BY pid",
    [EXPERIMENT_APPLICATION_PATTERN],
  );
  return {
    count: result.rowCount ?? 0,
    sessions: result.rows.map((row) => ({ pid: row.pid, state: row.state, xactStart: row.xact_start?.toISOString() ?? null })),
  };
}

export async function sessionsForApplication(pool: Pool, applicationName: string): Promise<SessionSnapshot> {
  const result = await pool.query<{ pid: number; state: string | null; xact_start: Date | null }>(
    "SELECT pid, state, xact_start FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid() ORDER BY pid",
    [applicationName],
  );
  return {
    count: result.rowCount ?? 0,
    sessions: result.rows.map((row) => ({ pid: row.pid, state: row.state, xactStart: row.xact_start?.toISOString() ?? null })),
  };
}

export async function ensureNoExperimentSessions(pool: Pool): Promise<SessionSnapshot> {
  const snapshot = await activeExperimentSessions(pool);
  if (snapshot.count > 0) {
    throw new Error(`Refusing to reset research_test while experimental sessions remain: ${JSON.stringify(snapshot)}`);
  }
  return snapshot;
}

export async function waitForApplicationCleanup(
  inspect: () => Promise<SessionSnapshot>,
  applicationName: string,
  options: { timeoutMs: number; intervalMs: number },
): Promise<CleanupResult> {
  const started = Date.now();
  let polls = 0;
  let lastSnapshot: SessionSnapshot = { count: -1, sessions: [] };
  while (Date.now() - started <= options.timeoutMs) {
    polls += 1;
    try {
      lastSnapshot = await inspect();
    } catch (error) {
      throw new SessionCleanupPollError(
        { polls, elapsedMs: Date.now() - started, lastSnapshot },
        error,
      );
    }
    if (lastSnapshot.count === 0) {
      return { polls, elapsedMs: Date.now() - started, lastSnapshot };
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, options.intervalMs));
  }
  const diagnostics = { polls, elapsedMs: Date.now() - started, lastSnapshot };
  throw new SessionCleanupTimeout(diagnostics, applicationName, options.timeoutMs);
}

export async function resetExperimentalState(pool: Pool): Promise<void> {
  await requireTestDatabase(pool);
  await ensureNoExperimentSessions(pool);
  await resetDesignBTestState(pool);
}

export interface GroundTruth {
  finalCounter: string;
  effectCount: number;
  effectAmountSum: string;
  totalEffectAmountSum: string;
  completionCount: number;
  storedPayloadHash: string | null;
  storedResult: unknown;
  completionTimestamp: string | null;
  incompleteCompletionCount: number;
}

export async function inspectGroundTruth(pool: Pool, requestId: string, counterId: number): Promise<GroundTruth> {
  await requireTestDatabase(pool);
  const result = await pool.query<{
    final_counter: string;
    effect_count: string;
    effect_amount_sum: string;
    total_effect_amount_sum: string;
    completion_count: string;
    stored_payload_hash: string | null;
    stored_result: unknown;
    completion_timestamp: Date | null;
    incomplete_completion_count: string;
  }>(
    `SELECT c.value::text AS final_counter,
       (SELECT count(*) FROM effects WHERE request_id = $2)::text AS effect_count,
       COALESCE((SELECT sum(amount) FROM effects WHERE request_id = $2), 0)::text AS effect_amount_sum,
       COALESCE((SELECT sum(amount) FROM effects WHERE counter_id = $3), 0)::text AS total_effect_amount_sum,
       (SELECT count(*) FROM completions WHERE request_id = $2)::text AS completion_count,
       completion.payload_hash AS stored_payload_hash,
       completion.result AS stored_result,
       completion.completed_at AS completion_timestamp,
       (SELECT count(*) FROM completions WHERE result IS NULL OR completed_at IS NULL)::text AS incomplete_completion_count
     FROM counters c
     LEFT JOIN completions completion ON completion.request_id = $2
     WHERE c.counter_id = $1`,
    [counterId, requestId, counterId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`Counter ${counterId} was not present during ground-truth inspection.`);
  return {
    finalCounter: row.final_counter,
    effectCount: Number(row.effect_count),
    effectAmountSum: row.effect_amount_sum,
    totalEffectAmountSum: row.total_effect_amount_sum,
    completionCount: Number(row.completion_count),
    storedPayloadHash: row.stored_payload_hash,
    storedResult: row.stored_result,
    completionTimestamp: row.completion_timestamp?.toISOString() ?? null,
    incompleteCompletionCount: Number(row.incomplete_completion_count),
  };
}
