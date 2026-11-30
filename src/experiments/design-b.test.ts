import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import { testPool as pool } from "../database/test-pool.js";
import { resetDesignBTestState } from "../database/test-reset.js";
import { createHttpServer } from "../http.js";

test("Design B sequential replay and payload conflict", async () => {
  await resetDesignBTestState(pool);
  const server = createHttpServer(pool);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const endpoint = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${endpoint}/health`);
    assert.equal(health.status, 200);

    const missingRequestId = await fetch(`${endpoint}/increment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ counterId: 1, amount: 1 }),
    });
    assert.equal(missingRequestId.status, 400);

    const invalidJson = await fetch(`${endpoint}/increment`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "invalid-json-request" },
      body: "{invalid",
    });
    assert.equal(invalidJson.status, 400);

    const invalidPayload = await fetch(`${endpoint}/increment`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "invalid-payload-request" },
      body: JSON.stringify({ counterId: 0, amount: 1 }),
    });
    assert.equal(invalidPayload.status, 400);

    const send = (amount: number, requestId = "design-b-smoke-request") => fetch(`${endpoint}/increment`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": requestId },
      body: JSON.stringify({ counterId: 1, amount }),
    });

    const firstResponse = await send(1);
    assert.equal(firstResponse.status, 200);
    const firstResponseBody = await firstResponse.text();
    const firstResult = JSON.parse(firstResponseBody) as { requestId: string; value: string };
    assert.equal(firstResult.requestId, "design-b-smoke-request");
    assert.equal(firstResult.value, "1");

    const firstState = await pool.query<{ value: string; effects: string; completions: string }>(
      "SELECT c.value, (SELECT count(*)::text FROM effects WHERE request_id = $1) AS effects, (SELECT count(*)::text FROM completions WHERE request_id = $1) AS completions FROM counters c WHERE c.counter_id = 1",
      ["design-b-smoke-request"],
    );
    assert.deepEqual(firstState.rows[0], { value: "1", effects: "1", completions: "1" });

    const replayResponse = await send(1);
    assert.equal(replayResponse.status, 200);
    assert.equal(await replayResponse.text(), firstResponseBody);

    const replayState = await pool.query<{ value: string; effects: string }>(
      "SELECT c.value, (SELECT count(*)::text FROM effects WHERE request_id = $1) AS effects FROM counters c WHERE c.counter_id = 1",
      ["design-b-smoke-request"],
    );
    assert.deepEqual(replayState.rows[0], { value: "1", effects: "1" });

    const conflictResponse = await send(2);
    assert.equal(conflictResponse.status, 409);
    const conflictState = await pool.query<{ value: string; effects: string }>(
      "SELECT c.value, (SELECT count(*)::text FROM effects WHERE request_id = $1) AS effects FROM counters c WHERE c.counter_id = 1",
      ["design-b-smoke-request"],
    );
    assert.deepEqual(conflictState.rows[0], { value: "1", effects: "1" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await pool.end();
  }
});
