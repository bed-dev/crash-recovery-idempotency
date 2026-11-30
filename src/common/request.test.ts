import assert from "node:assert/strict";
import test from "node:test";
import {
  assertPayloadMatches,
  canonicalPayload,
  hashPayload,
  MAX_REQUEST_ID_LENGTH,
  PayloadConflictError,
  validateIncrementPayload,
  validateRequestId,
} from "./request.js";

test("validates positive safe integer payload values and normalizes property order", () => {
  assert.deepEqual(validateIncrementPayload({ amount: 1, counterId: 4 }), { counterId: 4, amount: 1 });
  assert.deepEqual(validateIncrementPayload({ counterId: 4, amount: 1 }), { counterId: 4, amount: 1 });
});

test("rejects malformed, incomplete, extra, and non-positive payloads", () => {
  for (const payload of [
    null,
    [],
    {},
    { counterId: 1 },
    { counterId: 1, amount: 0 },
    { counterId: 0, amount: 1 },
    { counterId: 1.5, amount: 1 },
    { counterId: 1, amount: Number.MAX_SAFE_INTEGER + 1 },
    { counterId: 1, amount: 1, extra: true },
  ]) {
    assert.throws(() => validateIncrementPayload(payload));
  }
});

test("requires a non-empty bounded request ID", () => {
  assert.throws(() => validateRequestId(undefined));
  assert.throws(() => validateRequestId(""));
  assert.throws(() => validateRequestId(" \t "));
  assert.throws(() => validateRequestId("x".repeat(MAX_REQUEST_ID_LENGTH + 1)));
  assert.equal(validateRequestId("request-1"), "request-1");
});

test("canonical serialization and SHA-256 are stable for normalized logical payloads", () => {
  const first = validateIncrementPayload({ counterId: 7, amount: 3 });
  const reordered = validateIncrementPayload({ amount: 3, counterId: 7 });
  assert.equal(canonicalPayload(first), "[7,3]");
  assert.equal(hashPayload(first), hashPayload(reordered));
  assert.notEqual(hashPayload(first), hashPayload({ counterId: 7, amount: 4 }));
  assert.equal(hashPayload(first).length, 64);
});

test("detects request ID payload reuse conflicts", () => {
  const original = hashPayload(validateIncrementPayload({ counterId: 1, amount: 1 }));
  assert.doesNotThrow(() => assertPayloadMatches(original, original));
  assert.throws(
    () => assertPayloadMatches(original, hashPayload(validateIncrementPayload({ counterId: 1, amount: 2 }))),
    PayloadConflictError,
  );
});
