import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { checkpoint } from "./checkpoint.js";

test("checkpoint is a no-op when test checkpoint mode is disabled", async () => {
  await checkpoint("after_effect_commit", "disabled-checkpoint");
});

test("checkpoint child waits for the matching controller acknowledgement", async (context) => {
  const child = fork(fileURLToPath(new URL("./checkpoint-child.js", import.meta.url)), [], {
    execArgv: ["--import", "tsx"],
    env: { ...process.env, RESEARCH_TEST_MODE: "1", RESEARCH_CHECKPOINTS: "1" },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  context.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });

  const [notification] = await once(child, "message") as [unknown];
  assert.deepEqual(notification, {
    type: "checkpoint",
    name: "after_effect_commit",
    requestId: "checkpoint-test-request",
  });

  const exited = once(child, "exit");
  const passed = once(child, "message");
  child.send({
    type: "checkpoint-ack",
    name: "after_effect_commit",
    requestId: "checkpoint-test-request",
  });
  const [continuation] = await passed as [unknown];
  assert.deepEqual(continuation, { type: "passed" });
  const [code, signal] = await exited as [number | null, NodeJS.Signals | null];
  assert.equal(code, 0);
  assert.equal(signal, null);
});
