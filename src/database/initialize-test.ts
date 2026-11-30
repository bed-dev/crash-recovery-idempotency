import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { testPool } from "./test-pool.js";

try {
  const current = await testPool.query<{ current_database: string }>("SELECT current_database() AS current_database");
  if (current.rows[0]?.current_database !== "research_test") {
    throw new Error("Refusing test schema initialization outside research_test.");
  }
  const schemaPath = fileURLToPath(new URL("../../schema.sql", import.meta.url));
  await testPool.query(await readFile(schemaPath, "utf8"));
  console.log("Schema initialized in research_test; existing rows were preserved.");
} catch (error) {
  console.error("Test database initialization failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await testPool.end();
}
