import type { Pool } from "pg";

export async function resetDesignBTestState(pool: Pool): Promise<void> {
  if (process.env.RESEARCH_TEST_MODE !== "1" || process.env.RESEARCH_ALLOW_TEST_RESET !== "1") {
    throw new Error("Test reset requires RESEARCH_TEST_MODE=1 and RESEARCH_ALLOW_TEST_RESET=1.");
  }
  const current = await pool.query<{ current_database: string }>("SELECT current_database() AS current_database");
  if (current.rows[0]?.current_database !== "research_test") {
    throw new Error("Refusing reset: connected database is not the designated research_test database.");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("TRUNCATE TABLE completions, effects, counters RESTART IDENTITY");
    await client.query("INSERT INTO counters (counter_id, value) VALUES (1, 0)");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
