import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import { testPool as pool } from "../database/test-pool.js";
import { resetDesignBTestState } from "../database/test-reset.js";
import { createHttpServer } from "../http.js";

after(async () => pool.end());

test("Design A replays in memory and never writes database completions", async () => {
  await resetDesignBTestState(pool);
  const server = createHttpServer(pool, "A");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const endpoint = `http://127.0.0.1:${port}`;
  const send = (requestId: string, amount = 1) => fetch(`${endpoint}/increment`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": requestId },
    body: JSON.stringify({ counterId: 1, amount }),
  });

  try {
    const first = await send("design-a-memory-request");
    assert.equal(first.status, 200);
    const originalBody = await first.text();
    assert.equal(JSON.parse(originalBody).value, "1");

    const replay = await send("design-a-memory-request");
    assert.equal(replay.status, 200);
    assert.equal(await replay.text(), originalBody);

    const mismatch = await send("design-a-memory-request", 2);
    assert.equal(mismatch.status, 409);
    await mismatch.text();

    const invalid = await fetch(`${endpoint}/increment`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "design-a-invalid" },
      body: JSON.stringify({ counterId: 1, amount: 0 }),
    });
    assert.equal(invalid.status, 400);
    await invalid.text();

    const secondRequest = await send("design-a-distinct-request");
    assert.equal(secondRequest.status, 200);
    assert.equal((await secondRequest.json() as { value: string }).value, "2");

    const state = await pool.query<{ counter: string; effects: string; amount_sum: string; completions: string }>(
      `SELECT c.value::text AS counter,
         (SELECT count(*) FROM effects)::text AS effects,
         COALESCE((SELECT sum(amount) FROM effects), 0)::text AS amount_sum,
         (SELECT count(*) FROM completions)::text AS completions
       FROM counters c WHERE counter_id = 1`,
    );
    assert.deepEqual(state.rows[0], { counter: "2", effects: "2", amount_sum: "2", completions: "0" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
