import { pool } from "./pool.js";

try {
  const result = await pool.query<{
    database: string;
    server_version: string;
    address: string | null;
  }>("SELECT current_database() AS database, current_setting('server_version') AS server_version, inet_server_addr()::text AS address");

  const row = result.rows[0];
  if (!row || row.database !== "research") {
    throw new Error("Connected to an unexpected database.");
  }

  console.log(`Connected to database=${row.database}, PostgreSQL=${row.server_version}, server_address=${row.address ?? "local socket"}`);
} catch (error) {
  console.error("Database connectivity check failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
