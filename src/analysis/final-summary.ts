import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { TrialRecord } from "../controller/design-b-pilot.js";

const schedule = JSON.parse(await readFile("configs/final-execution-schedule.json", "utf8"));
const freeze = JSON.parse(await readFile("notes/final-source-freeze.json", "utf8"));
const records: TrialRecord[] = [];
const runIds = new Set<string>();
for (const design of ["a", "b", "c"]) {
  const contents = await readFile(`data/final/crash-recovery-design-${design}.jsonl`, "utf8");
  for (const line of contents.split("\n").filter(Boolean)) {
    const record = JSON.parse(line);
    assert.equal(record.dataset, "final");
    assert.equal(record.codeRevision, freeze.sourceFingerprint);
    assert.ok(!runIds.has(record.runId), `Duplicate runId ${record.runId}`);
    const entry = schedule.trials.find((trial: { scheduledExecutionOrder: number }) => trial.scheduledExecutionOrder === record.scheduledExecutionOrder);
    assert.ok(entry, `Unknown schedule slot for ${record.runId}`);
    assert.equal(record.conditionId, entry.conditionId);
    assert.equal(record.checkpoint, entry.checkpoint);
    assert.ok(typeof record.exclusionStatus?.excluded === "boolean", `Missing exclusion status for ${record.runId}`);
    runIds.add(record.runId);
    records.push(record);
  }
}

function distribution(values: Array<string | number | null>) {
  const counts: Record<string, number> = {};
  for (const value of values) {
    const key = value === null ? "unavailable" : String(value);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function timingSummary(values: number[]) {
  const sorted = values.filter(Number.isFinite).sort((first, second) => first - second);
  if (sorted.length === 0) return { sampleSize: 0, minimum: null, median: null, maximum: null, interquartileRange: null };
  const quantile = (fraction: number) => {
    const position = (sorted.length - 1) * fraction;
    const lower = Math.floor(position);
    const weight = position - lower;
    return sorted[lower]! + weight * (sorted[Math.ceil(position)]! - sorted[lower]!);
  };
  return { sampleSize: sorted.length, minimum: sorted[0], median: quantile(0.5), maximum: sorted.at(-1), interquartileRange: quantile(0.75) - quantile(0.25) };
}
const comparison = schedule.conditions.map((condition: { conditionId: string; design: string; checkpoint: string; repetitions: number }) => {
  const trials = records.filter((row) => row.conditionId === condition.conditionId);
  const eligible = trials.filter((row) => row.exclusionStatus.excluded === false);
  return {
    ...condition,
    attemptsRecorded: trials.length,
    trialsCompleted: eligible.filter((row) => row.actualOutcome !== null).length,
    successfulRecoveries: eligible.filter((row) => row.retryStatus === 200).length,
    duplicateEffects: eligible.filter((row) => row.effectCount !== null && row.effectCount > 1).length,
    missingCompletions: eligible.filter((row) => condition.design !== "A" && row.completionCount === 0).length,
    incompleteCompletions: eligible.filter((row) => (row.actualOutcome?.incompleteCompletionCount ?? 0) > 0).length,
    unexpectedOutcomes: eligible.filter((row) => row.expectedOutcomeMatched === false).length,
    technicalExclusions: trials.length - eligible.length,
    originalResultsRecovered: eligible.filter((row) => row.originalResultRecovered === true).length,
    stableReplays: eligible.filter((row) => row.stableReplay === true).length,
    stableReplayApplicable: eligible.filter((row) => row.stableReplay !== null).length,
    effectCountDistribution: distribution(eligible.map((row) => row.effectCount)),
    counterDistribution: distribution(eligible.map((row) => row.finalCounter)),
    recoveryDurationMs: timingSummary(eligible.flatMap((row) => row.recoveryDurationMs === null ? [] : [row.recoveryDurationMs])),
    crashSessionCleanupDurationMs: timingSummary(eligible.flatMap((row) => {
      if (row.checkpoint === "none") return [];
      const cleanup = row.diagnostics.cleanupResults as Array<{ elapsedMs: number }>;
      return cleanup?.[0] ? [cleanup[0].elapsedMs] : [];
    })),
  };
});
console.log(JSON.stringify({ sourceFingerprint: freeze.sourceFingerprint, comparison }, null, 2));
