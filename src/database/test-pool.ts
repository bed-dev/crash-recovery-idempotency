import pg from "pg";
import { loadEnvironment } from "../common/env.js";

if (process.env.RESEARCH_TEST_MODE !== "1") {
  throw new Error("The test database pool requires RESEARCH_TEST_MODE=1.");
}

const { Pool } = pg;
const { databaseUrl } = loadEnvironment();
const testUrl = new URL(databaseUrl);
testUrl.pathname = "/research_test";

export const testPool = new Pool({
  connectionString: testUrl.toString(),
  query_timeout: 2000,
  statement_timeout: 2000,
});
