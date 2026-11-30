import { pool } from "./database/pool.js";
import { parseExperimentalDesign } from "./experiments/design.js";
import { createHttpServer } from "./http.js";

const port = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("PORT must be an integer between 0 and 65535.");
}

const design = parseExperimentalDesign(process.env.RESEARCH_DESIGN);
const server = createHttpServer(pool, design);
await pool.query("SELECT 1");
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  const listeningPort = address && typeof address !== "string" ? address.port : port;
  console.log(`HTTP server listening on 127.0.0.1:${listeningPort}`);
  if (process.send && process.connected) process.send({ type: "ready", port: listeningPort, design });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  });
}
