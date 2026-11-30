import pg from "pg";
import { loadEnvironment } from "../common/env.js";

const { Pool } = pg;
const { databaseUrl } = loadEnvironment();

export const pool = new Pool({
  connectionString: databaseUrl,
  application_name: process.env.RESEARCH_APPLICATION_NAME ?? "crash-recovery-study",
});
