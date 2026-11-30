import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { pool } from "./pool.js";

try {
  const schemaPath = fileURLToPath(new URL("../../schema.sql", import.meta.url));
  const schema = await readFile(schemaPath, "utf8");
  await pool.query(schema);
  console.log("Schema initialized safely; existing rows were preserved and counter 1 was seeded only if absent.");
} catch (error) {
  console.error("Database initialization failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
