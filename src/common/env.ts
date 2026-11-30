import "dotenv/config";

export interface Environment {
  databaseUrl: string;
}

export function loadEnvironment(): Environment {
  const databaseUrl = process.env.RESEARCH_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("RESEARCH_DATABASE_URL is required. Copy .env.example to .env and configure it.");
  }

  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error("RESEARCH_DATABASE_URL must be a valid PostgreSQL connection URL.");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("RESEARCH_DATABASE_URL must use the postgres or postgresql scheme.");
  }
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost" && parsed.hostname !== "::1") {
    throw new Error("RESEARCH_DATABASE_URL must target loopback; public database hosts are not supported.");
  }
  const databaseName = decodeURIComponent(parsed.pathname.slice(1));
  const testDatabaseAllowed = process.env.RESEARCH_TEST_MODE === "1" && databaseName === "research_test";
  if (databaseName !== "research" && !testDatabaseAllowed) {
    throw new Error("RESEARCH_DATABASE_URL must target research (or research_test with RESEARCH_TEST_MODE=1).");
  }

  return { databaseUrl };
}
