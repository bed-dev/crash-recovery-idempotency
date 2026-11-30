import { pool } from "./pool.js";

try {
  const current = await pool.query<{ current_database: string }>("SELECT current_database() AS current_database");
  if (current.rows[0]?.current_database !== "research") {
    throw new Error("Test database creation must connect to the research maintenance database.");
  }
  const exists = await pool.query<{ exists: boolean }>("SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1) AS exists", ["research_test"]);
  if (exists.rows[0]?.exists) {
    console.log("Database research_test already exists; it was not modified.");
  } else {
    await pool.query("CREATE DATABASE research_test");
    console.log("Created empty database research_test for integration tests.");
  }
} catch (error) {
  console.error("Test database preparation failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
