import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import { testPool as pool } from "../database/test-pool.js";
import { resetDesignBTestState } from "../database/test-reset.js";
import { createHttpServer } from "../http.js";

async function startServer() {
  const server = createHttpServer(pool, "C");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return { server, endpoint: `http://127.0.0.1:${port}` };
}

async function stopServer(server: ReturnType<typeof createHttpServer>): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

after(async () => pool.end());

function send(endpoint: string, requestId: string, amount = 1) {
  return fetch(`${endpoint}/increment`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": requestId },
    body: JSON.stringify({ counterId: 1, amount }),
  });
}

async function readState(requestId: string) {
  const result = await pool.query<{
    value: string;
    effects: string;
    amount_sum: string;
    completions: string;
    incomplete_completions: string;
  }>(
    `SELECT c.value::text AS value,
       (SELECT count(*) FROM effects WHERE request_id = $1)::text AS effects,
       COALESCE((SELECT sum(amount) FROM effects WHERE request_id = $1), 0)::text AS amount_sum,
       (SELECT count(*) FROM completions WHERE request_id = $1)::text AS completions,
       (SELECT count(*) FROM completions WHERE request_id = $1 AND (result IS NULL OR completed_at IS NULL))::text AS incomplete_completions
     FROM counters c WHERE counter_id = 1`,
    [requestId],
  );
  return result.rows[0];
}

test("Design C atomically records first execution, replays, rejects mismatch, and allows distinct IDs", async () => {
  await resetDesignBTestState(pool);
  const { server, endpoint } = await startServer();
  const requestId = "design-c-sequential-request";

  try {
    const first = await send(endpoint, requestId);
    assert.equal(first.status, 200);
    const firstBody = await first.text();
    const firstResult = JSON.parse(firstBody) as { requestId: string; value: string };
    assert.equal(firstResult.value, "1");

    const replay = await send(endpoint, requestId);
    assert.equal(replay.status, 200);
    assert.equal(await replay.text(), firstBody);
    assert.deepEqual(await readState(requestId), {
      value: "1",
      effects: "1",
      amount_sum: "1",
      completions: "1",
      incomplete_completions: "0",
    });

    const mismatch = await send(endpoint, requestId, 2);
    assert.equal(mismatch.status, 409);
    await mismatch.text();
    const invalid = await fetch(`${endpoint}/increment`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "design-c-invalid" },
      body: JSON.stringify({ counterId: 1, amount: 0 }),
    });
    assert.equal(invalid.status, 400);
    await invalid.text();
    assert.deepEqual(await readState(requestId), {
      value: "1",
      effects: "1",
      amount_sum: "1",
      completions: "1",
      incomplete_completions: "0",
    });

    const distinct = await send(endpoint, "design-c-distinct-request");
    assert.equal(distinct.status, 200);
    assert.equal((await distinct.json() as { value: string }).value, "2");
    const distinctState = await pool.query<{ value: string; effect_count: string; completion_count: string; incomplete: string }>(
      "SELECT c.value::text AS value, (SELECT count(*) FROM effects)::text AS effect_count, (SELECT count(*) FROM completions)::text AS completion_count, (SELECT count(*) FROM completions WHERE result IS NULL OR completed_at IS NULL)::text AS incomplete FROM counters c WHERE counter_id = 1",
    );
    assert.deepEqual(distinctState.rows[0], { value: "2", effect_count: "2", completion_count: "2", incomplete: "0" });
  } finally {
    await stopServer(server);
  }
});

test("Design C serializes ten simultaneous identical requests to one effect", async () => {
  await resetDesignBTestState(pool);
  const { server, endpoint } = await startServer();
  const requestId = "design-c-concurrent-request";

  try {
    const responses = await Promise.all(Array.from({ length: 10 }, () => send(endpoint, requestId)));
    assert.deepEqual(responses.map((response) => response.status), Array(10).fill(200));
    const bodies = await Promise.all(responses.map(async (response) => await response.json() as { requestId: string; value: string }));
    assert.ok(bodies.every((body) => body.requestId === requestId && body.value === "1"));
    assert.ok(bodies.every((body) => JSON.stringify(body) === JSON.stringify(bodies[0])));
    assert.deepEqual(await readState(requestId), {
      value: "1",
      effects: "1",
      amount_sum: "1",
      completions: "1",
      incomplete_completions: "0",
    });
  } finally {
    await stopServer(server);
  }
});
