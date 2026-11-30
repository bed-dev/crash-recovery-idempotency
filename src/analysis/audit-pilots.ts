import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../common/source-fingerprint.js";
import { hashPayload } from "../common/request.js";

const ids = new Set<string>();
const report = [];
for (const design of ["a", "b", "c"]) {
  const file = `data/pilot/crash-recovery-design-${design}.jsonl`;
  const bytes = await readFile(file);
  const rows = bytes.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const issues: string[] = [];
  for (const row of rows) {
    assert.ok(!ids.has(row.runId), `Duplicate runId ${row.runId}`);
    ids.add(row.runId);
    assert.equal(row.dataset, "pilot");
    assert.ok(Object.hasOwn(row, "expectedOutcome") && Object.hasOwn(row, "observedOutcome"));
    assert.equal(row.payloadHash, hashPayload({ counterId: 1, amount: 1 }));
    if (row.observedOutcome) {
      assert.equal(row.finalCounter, row.observedOutcome.finalCounter);
      assert.equal(row.effectCount, row.observedOutcome.effectCount);
      assert.equal(row.completionCount, row.observedOutcome.completionCount);
      assert.equal(BigInt(row.finalCounter), BigInt(row.effectAmountSum));
    }
    if (row.expectedOutcomeMatched) {
      assert.equal(row.retryStatus, 200);
      assert.equal(row.finalCounter, row.expectedOutcome.counter);
      assert.equal(row.effectCount, row.expectedOutcome.effectCount);
      assert.equal(row.completionCount, row.expectedOutcome.completionCount);
      if (design === "a") {
        assert.equal(row.completionCount, 0);
        assert.equal(row.storedResult, null);
      } else {
        assert.equal(row.storedPayloadHash, row.payloadHash);
        assert.ok(row.storedResult && row.completionTimestamp);
        assert.ok(isDeepStrictEqual(row.retryResponse, row.storedResult));
      }
    } else {
      assert.ok(row.diagnostics.errors.length > 0);
      issues.push(row.runId);
    }
  }
  report.push({ file, sha256: sha256(bytes), records: rows.length,
    matched: rows.filter((row) => row.expectedOutcomeMatched).length,
    failedRunIds: issues,
    lineHashes: bytes.toString("utf8").split("\n").filter(Boolean).map((line) => sha256(line)),
  });
}
console.log(JSON.stringify({ auditedAt: new Date().toISOString(), uniqueRunIds: ids.size, files: report }, null, 2));
