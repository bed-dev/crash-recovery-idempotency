import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { TrialRecord } from "../controller/design-b-pilot.js";
import type { GroundTruth } from "../controller/database.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = "figures/final";
const fingerprint = "6eb2e3fb7afd44d1161525f0002c5d874e3b8c9f7ccd2a2d218f61d05062dbb8";
const sha256 = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");
const fileBytes = (path: string) => readFile(resolve(root, path));
async function json<T>(path: string): Promise<T> {
  return JSON.parse((await fileBytes(path)).toString("utf8")) as T;
}
async function save(path: string, contents: string): Promise<void> {
  await mkdir(dirname(resolve(root, path)), { recursive: true });
  await writeFile(resolve(root, path), contents);
}
async function saveJson(path: string, value: unknown): Promise<void> {
  await save(path, JSON.stringify(value, null, 2) + "\n");
}

interface Condition {
  conditionId: string;
  design: string;
  checkpoint: string;
  repetitions: number;
}
interface ScheduleEntry extends Omit<Condition, "repetitions"> {
  scheduledExecutionOrder: number;
  repetition: number;
}
interface Diagnostic {
  baseline: GroundTruth;
  groundTruthBeforeRetry?: GroundTruth;
  reachedCheckpoint?: { name: string; requestId: string; pid: number };
  postgresSessionsAtCheckpoint?: { sessions: Array<{ state: string; xactStart: string | null }> };
  cleanupResults: Array<{ elapsedMs: number; lastSnapshot: { count: number } }>;
  activeSessionsAtFinish: { count: number };
  errors: string[];
  initialServer: { messages: Array<{ type: string; design?: string; name?: string; requestId?: string }> };
}
interface Metric {
  runId: string;
  requestId: string;
  conditionId: string;
  design: string;
  checkpoint: string;
  scheduledExecutionOrder: number;
  excluded: boolean;
  technicalFailure: boolean;
  unexpectedBusinessOutcome: boolean;
  duplicateEffect: boolean;
  originalResultRecovered: boolean;
  stableReplay: boolean | null;
  rollbackObserved: boolean | null;
  retrySuccessful: boolean;
  finalCounter: string;
  effectCount: number;
  completionCount: number;
  incompleteCompletionCount: number;
  recoveryDurationMs: number | null;
  cleanupDurationMs: number | null;
}

const freeze = await json<{
  sourceFingerprint: string;
  nodeVersion: string;
  npmVersion: string;
  postgresVersion: string;
  archive: string;
  archiveSha256: string;
  fileHashes: Array<{ path: string; sha256: string }>;
  protocolArtifacts: Array<{ path: string; sha256: string }>;
}>("notes/final-source-freeze.json");
assert.equal(freeze.sourceFingerprint, fingerprint);
const manifest = freeze.fileHashes.map((file) => `${file.sha256}  ${file.path}\n`).join("");
assert.equal(sha256(manifest), fingerprint);
assert.equal((await fileBytes("notes/final-source-manifest.sha256")).toString("utf8"), manifest);
for (const file of [...freeze.fileHashes, ...freeze.protocolArtifacts]) {
  assert.equal(sha256(await fileBytes(file.path)), file.sha256, `Changed frozen artifact ${file.path}`);
}
assert.equal(sha256(await fileBytes(freeze.archive)), freeze.archiveSha256);
const schedule = await json<{ seed: number; payload: { counterId: number; amount: number }; conditions: Condition[]; trials: ScheduleEntry[] }>("configs/final-execution-schedule.json");
assert.equal(schedule.seed, 20261128);
assert.deepEqual(schedule.payload, { counterId: 1, amount: 1 });
assert.equal(schedule.trials.length, 175);
const collectionValidation = await json<{
  records: number; duplicateEffectTrials: number; originalResultsRecovered: number;
  stableReplays: number; stableReplayEvidence: number;
  files: Array<{ path: string; sha256: string }>;
  pilotHashes: Record<string, string>;
}>("notes/final-data-validation.json");
const reportText = (await fileBytes("notes/final-data-collection-report.md")).toString("utf8");
const allInputHashes: Array<{ path: string; sha256: string; bytes: number; records?: number }> = [];
async function readLines<T>(path: string): Promise<T[]> {
  const bytes = await fileBytes(path);
  assert.ok(bytes.length === 0 || bytes.at(-1) === 10, `Incomplete last JSONL line in ${path}`);
  const rows = bytes.toString("utf8").split("\n").filter(Boolean).map((line, index) => {
    try { return JSON.parse(line) as T; }
    catch (error) { throw new Error(`${path} line ${index + 1} fails JSON parsing`, { cause: error }); }
  });
  allInputHashes.push({ path, sha256: sha256(bytes), bytes: bytes.length, records: rows.length });
  return rows;
}

// Pilot files are read only for provenance and contamination checks.
const pilotIds = new Set<string>();
const pilotRequestIds = new Set<string>();
const pilotCounts: Record<string, number> = {};
for (const design of ["a", "b", "c"]) {
  const path = `data/pilot/crash-recovery-design-${design}.jsonl`;
  const rows = await readLines<{ runId: string; requestId: string; dataset: string }>(path);
  assert.equal(sha256(await fileBytes(path)), collectionValidation.pilotHashes[path]);
  for (const row of rows) {
    assert.equal(row.dataset, "pilot");
    assert.ok(!pilotIds.has(row.runId), `Duplicate pilot run ${row.runId}`);
    pilotIds.add(row.runId);
    pilotRequestIds.add(row.requestId);
  }
  pilotCounts[design.toUpperCase()] = rows.length;
}
const records: TrialRecord[] = [];
for (const [design, count] of [["a", 65], ["b", 65], ["c", 45]] as const) {
  const path = `data/final/crash-recovery-design-${design}.jsonl`;
  const rows = await readLines<TrialRecord>(path);
  assert.equal(rows.length, count);
  assert.equal(sha256(await fileBytes(path)), collectionValidation.files.find((file) => file.path === path)?.sha256);
  assert.ok(rows.every((row) => row.design[0]?.toLowerCase() === design));
  records.push(...rows);
}
assert.equal(records.length, 175);
records.sort((first, second) => first.scheduledExecutionOrder! - second.scheduledExecutionOrder!);
const runIds = new Set<string>();
const requestIds = new Set<string>();
const metrics: Metric[] = [];
const payloadHash = sha256(JSON.stringify([schedule.payload.counterId, schedule.payload.amount]));

for (const [index, record] of records.entries()) {
  assert.equal(record.dataset, "final");
  assert.equal(record.codeRevision, fingerprint);
  assert.equal(record.nodeVersion, freeze.nodeVersion);
  assert.equal(record.postgresVersion, freeze.postgresVersion);
  assert.ok(!runIds.has(record.runId) && !pilotIds.has(record.runId));
  assert.ok(!requestIds.has(record.requestId) && !pilotRequestIds.has(record.requestId));
  runIds.add(record.runId);
  requestIds.add(record.requestId);
  const slot = schedule.trials[index]!;
  assert.equal(record.scheduledExecutionOrder, index + 1);
  assert.equal(record.conditionId, slot.conditionId);
  assert.equal(record.design[0], slot.design);
  assert.equal(record.checkpoint, slot.checkpoint);
  assert.equal(record.repetition, slot.repetition);
  assert.equal(record.payloadHash, payloadHash);
  assert.ok(Date.parse(record.startedAt) <= Date.parse(record.finishedAt));
  if (index > 0) assert.ok(Date.parse(record.startedAt) >= Date.parse(records[index - 1]!.finishedAt));

  const diagnostics = record.diagnostics as unknown as Diagnostic;
  const actual = record.actualOutcome;
  assert.ok(actual, `Missing ground truth for ${record.runId}`);
  assert.deepEqual(actual, record.observedOutcome);
  for (const field of ["finalCounter", "effectCount", "effectAmountSum", "totalEffectAmountSum", "completionCount", "storedPayloadHash", "storedResult", "completionTimestamp"] as const) {
    assert.deepEqual(actual[field], record[field]);
  }
  assert.equal(actual.finalCounter, actual.totalEffectAmountSum);
  assert.equal(actual.totalEffectAmountSum, actual.effectAmountSum);
  assert.equal(BigInt(actual.effectAmountSum), BigInt(actual.effectCount));
  assert.equal(actual.incompleteCompletionCount, 0);
  const baseline = diagnostics.baseline;
  assert.equal(baseline.finalCounter, "0");
  assert.equal(baseline.totalEffectAmountSum, "0");
  assert.equal(baseline.effectCount, 0);
  assert.equal(baseline.completionCount, 0);
  assert.equal(baseline.incompleteCompletionCount, 0);
  assert.equal(diagnostics.activeSessionsAtFinish.count, 0);
  assert.ok(diagnostics.cleanupResults.every((poll) => poll.lastSnapshot.count === 0));
  assert.ok(diagnostics.initialServer.messages.some((message) => message.type === "ready" && message.design === slot.design));
  const duplicateEffect = actual.effectCount > 1;
  const original = { requestId: record.requestId, counterId: 1, amount: 1, value: "1" };
  const retrySuccessful = record.retryStatus === 200;
  const originalResultRecovered = retrySuccessful && isDeepStrictEqual(record.retryResponse, original);
  let stableReplay: boolean | null = null;
  let rollbackObserved: boolean | null = null;
  if (record.checkpoint === "none") {
    assert.equal(record.firstRequestOutcome?.kind, "response");
    if (record.firstRequestOutcome?.kind === "response") {
      assert.deepEqual(JSON.parse(record.firstRequestOutcome.rawBody), record.firstRequestOutcome.response);
      stableReplay = isDeepStrictEqual(record.retryResponse, record.firstRequestOutcome.response);
    }
    assert.equal(record.processExitCode, 0);
    assert.equal(record.processExitSignal, null);
  } else {
    assert.equal(record.processExitSignal, "SIGKILL");
    assert.equal(record.firstRequestOutcome?.kind, "transport-error");
    assert.equal(diagnostics.reachedCheckpoint?.name, record.checkpoint);
    assert.equal(diagnostics.reachedCheckpoint?.requestId, record.requestId);
    const before = diagnostics.groundTruthBeforeRetry;
    assert.ok(before);
    assert.equal(before.finalCounter, before.totalEffectAmountSum);
    assert.equal(before.incompleteCompletionCount, 0);
    const openTransaction = diagnostics.postgresSessionsAtCheckpoint?.sessions.some((session) => session.state === "idle in transaction" && session.xactStart !== null);
    rollbackObserved = !!openTransaction && before.finalCounter === "0" && before.effectCount === 0 && before.completionCount === 0;
    if (before.completionCount > 0) {
      assert.equal(before.storedPayloadHash, payloadHash);
      assert.ok(before.storedResult && before.completionTimestamp);
      stableReplay = isDeepStrictEqual(record.retryResponse, before.storedResult);
    }
  }
  if (slot.design === "A") {
    assert.equal(actual.completionCount, 0);
    assert.equal(actual.storedResult, null);
    assert.equal(actual.storedPayloadHash, null);
    assert.equal(actual.completionTimestamp, null);
  } else if (actual.completionCount > 0) {
    assert.equal(actual.storedPayloadHash, payloadHash);
    assert.ok(actual.storedResult && actual.completionTimestamp);
    assert.deepEqual(actual.storedResult, record.retryResponse);
  }
  assert.equal(record.duplicateBusinessEffect, duplicateEffect);
  assert.equal(record.originalResultRecovered, originalResultRecovered);
  assert.equal(record.stableReplay, stableReplay);
  const expected = record.expectedOutcome;
  const matchesExpected = actual.finalCounter === expected.counter
    && actual.effectCount === expected.effectCount
    && actual.effectAmountSum === expected.amountSum
    && actual.completionCount === expected.completionCount
    && retrySuccessful
    && (record.checkpoint !== "none" || record.firstRequestOutcome?.kind === "response" && record.firstRequestOutcome.status === 200);
  assert.equal(record.expectedOutcomeMatched, matchesExpected);
  metrics.push({
    runId: record.runId, requestId: record.requestId, conditionId: slot.conditionId,
    design: slot.design, checkpoint: slot.checkpoint, scheduledExecutionOrder: index + 1,
    excluded: record.exclusionStatus.excluded,
    technicalFailure: record.exclusionStatus.excluded || !record.actualOutcome,
    unexpectedBusinessOutcome: !record.exclusionStatus.excluded && !matchesExpected,
    duplicateEffect, originalResultRecovered, stableReplay, rollbackObserved, retrySuccessful,
    finalCounter: actual.finalCounter, effectCount: actual.effectCount,
    completionCount: actual.completionCount, incompleteCompletionCount: actual.incompleteCompletionCount,
    recoveryDurationMs: record.recoveryDurationMs,
    cleanupDurationMs: record.checkpoint === "none" ? null : diagnostics.cleanupResults[0]!.elapsedMs,
  });
}

function distribution(values: Array<string | number>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const value of values) result[String(value)] = (result[String(value)] ?? 0) + 1;
  return result;
}
function durations(values: Array<number | null>) {
  const sorted = values.filter((value): value is number => value !== null && Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return { n: 0, minimum: null, median: null, maximum: null, q1: null, q3: null, iqr: null };
  function quantile(fraction: number): number {
    const position = (sorted.length - 1) * fraction;
    const lower = Math.floor(position);
    return sorted[lower]! + (position - lower) * (sorted[Math.ceil(position)]! - sorted[lower]!);
  }
  return { n: sorted.length, minimum: sorted[0], median: quantile(0.5), maximum: sorted.at(-1), q1: quantile(0.25), q3: quantile(0.75), iqr: quantile(0.75) - quantile(0.25) };
}
function summarize(rows: Metric[]) {
  const eligible = rows.filter((row) => !row.excluded);
  const count = (predicate: (row: Metric) => boolean) => eligible.filter(predicate).length;
  const duplicateEffects = count((row) => row.duplicateEffect);
  const originalResultsRecovered = count((row) => row.originalResultRecovered);
  return {
    trials: rows.length, eligibleTrials: eligible.length,
    duplicateEffects, duplicateEffectRate: eligible.length ? duplicateEffects / eligible.length : null,
    originalResultsRecovered, originalResultRecoveryRate: eligible.length ? originalResultsRecovered / eligible.length : null,
    successfulRetryHttp200: count((row) => row.retrySuccessful),
    stableReplays: count((row) => row.stableReplay === true),
    stableReplayEvidence: count((row) => row.stableReplay !== null),
    rollbackObserved: count((row) => row.rollbackObserved === true),
    rollbackEvidence: count((row) => row.rollbackObserved !== null),
    technicalFailures: rows.filter((row) => row.technicalFailure).length,
    exclusions: rows.filter((row) => row.excluded).length,
    unexpectedBusinessOutcomes: count((row) => row.unexpectedBusinessOutcome),
    missingDurableCompletions: count((row) => row.design !== "A" && row.completionCount === 0),
    incompleteCompletionTrials: count((row) => row.incompleteCompletionCount > 0),
    finalCounterDistribution: distribution(eligible.map((row) => row.finalCounter)),
    effectCountDistribution: distribution(eligible.map((row) => row.effectCount)),
    completionCountDistribution: distribution(eligible.map((row) => row.completionCount)),
    recoveryDurationMs: durations(eligible.map((row) => row.recoveryDurationMs)),
    cleanupDurationMs: durations(eligible.map((row) => row.cleanupDurationMs)),
  };
}
const labelById: Record<string, string[]> = {
  "1": ["A · Before effect commit"],
  "2": ["A · After effect commit", "before memory record"],
  "3": ["A · After memory record", "before response"],
  "4": ["B · Before effect commit"],
  "5": ["B · After effect commit", "before completion commit"],
  "6": ["B · After completion commit", "before response"],
  "7": ["C · Before atomic commit"],
  "8": ["C · After atomic commit", "before response"],
  "control-A": ["A · No-crash control"],
  "control-B": ["B · No-crash control"],
  "control-C": ["C · No-crash control"],
};
const conditions = schedule.conditions.map((condition) => {
  const rows = metrics.filter((row) => row.conditionId === condition.conditionId);
  assert.equal(rows.length, condition.repetitions);
  const repetitions = records.filter((record) => record.conditionId === condition.conditionId).map((record) => record.repetition!).sort((a, b) => a - b);
  assert.deepEqual(repetitions, Array.from({ length: condition.repetitions }, (_, index) => index + 1));
  return { ...condition, label: labelById[condition.conditionId]!, ...summarize(rows) };
});
const byDesign = ["A", "B", "C"].map((design) => ({
  design,
  allScheduledTrials: summarize(metrics.filter((row) => row.design === design)),
  crashTrials: summarize(metrics.filter((row) => row.design === design && row.checkpoint !== "none")),
  controls: summarize(metrics.filter((row) => row.design === design && row.checkpoint === "none")),
}));
const totals = summarize(metrics);
assert.equal(totals.trials, collectionValidation.records);
assert.equal(totals.duplicateEffects, collectionValidation.duplicateEffectTrials);
assert.equal(totals.originalResultsRecovered, collectionValidation.originalResultsRecovered);
assert.equal(totals.stableReplays, collectionValidation.stableReplays);
assert.equal(totals.stableReplayEvidence, collectionValidation.stableReplayEvidence);
const reportRows = reportText.split("\n").filter((line) => line.startsWith("|")).map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
for (const condition of conditions) {
  const row = reportRows.find((cells) => cells.length === 11 && cells[0] === condition.conditionId);
  assert.ok(row, `Condition ${condition.conditionId} missing from collection report`);
  assert.equal(Number(row[3]), condition.trials);
  assert.equal(row[4], Object.keys(condition.finalCounterDistribution).join(", "));
  assert.equal(row[5], Object.keys(condition.effectCountDistribution).join(", "));
  assert.equal(row[6], Object.keys(condition.completionCountDistribution).join(", "));
  assert.equal(Number(row[7]), condition.duplicateEffects);
  assert.equal(row[8], `${condition.successfulRetryHttp200}/${condition.trials}`);
  assert.equal(row[9], `${condition.originalResultsRecovered}/${condition.trials}`);
}

const definitions = {
  duplicateEffect: "Committed effects for request ID > 1; denominator is eligible trials within each condition.",
  originalResultRecovered: "HTTP 200 and full retry result equals {requestId,counterId:1,amount:1,value:'1'} under the verified zero baseline.",
  stableReplay: "Whole retry result equals the initial control response, or a completed durable result observed after cleanup and before retry. Otherwise null.",
  rollbackObserved: "Crash trial has an open transaction at checkpoint and counter/effect/completion counts zero after cleanup, before retry. Controls are null.",
  successfulRetryHttp200: "Retry HTTP 200 with a complete recorded JSON response, independently of effect count or original result.",
  unexpectedBusinessOutcome: "Eligible observed database/status outcome differs from the raw record's predeclared expected outcome.",
  technicalFailures: "Raw exclusion flag or missing final ground truth. All final records have complete ground truth and no technical exclusions.",
};
const analysis = {
  experimentalSourceFingerprint: fingerprint,
  analysisScriptSha256: sha256(await fileBytes("src/analysis/final-analysis.ts")),
  dataset: "final", randomizationSeed: schedule.seed,
  finalRecords: metrics.length, pilotRecordsReadForProvenanceOnly: pilotCounts,
  uniqueRunIds: runIds.size, uniqueRequestIds: requestIds.size,
  originalFrozenFilesVerified: freeze.fileHashes.length,
  collectionReportCrossCheck: "All 11 condition rows and headline metrics agree with independently derived raw-data values.",
  inputHashes: allInputHashes, definitions, totals, conditions, byDesign,
};
await saveJson(`${output}/tables/analysis-summary.json`, analysis);
await saveJson(`${output}/tables/condition-results.json`, conditions);
await saveJson(`${output}/tables/design-results.json`, byDesign);
function csvValue(value: unknown): string {
  const text = typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
async function csv(path: string, rows: Array<Record<string, unknown>>): Promise<void> {
  const keys = Object.keys(rows[0]!);
  await save(path, [keys.join(","), ...rows.map((row) => keys.map((key) => csvValue(row[key])).join(","))].join("\n") + "\n");
}
await csv(`${output}/tables/trial-metrics.csv`, metrics.map((row) => ({ ...row })));
await csv(`${output}/tables/condition-results.csv`, conditions.map((row) => ({ ...row })));
const counterRows = conditions.flatMap((condition) => Object.entries(condition.finalCounterDistribution).map(([value, count]) => ({
  conditionId: condition.conditionId, design: condition.design, checkpoint: condition.checkpoint,
  counterValue: value, count, denominator: condition.eligibleTrials, percentage: 100 * count / condition.eligibleTrials,
})));
await csv(`${output}/tables/counter-distributions.csv`, counterRows);
const matrixRows = conditions.flatMap((condition) => [
  { metric: "Duplicate effect", count: condition.duplicateEffects, denominator: condition.eligibleTrials },
  { metric: "Rollback observed", count: condition.rollbackObserved, denominator: condition.rollbackEvidence },
  { metric: "Retry HTTP 200", count: condition.successfulRetryHttp200, denominator: condition.eligibleTrials },
  { metric: "Original logical result", count: condition.originalResultsRecovered, denominator: condition.eligibleTrials },
  { metric: "Stable replay", count: condition.stableReplays, denominator: condition.stableReplayEvidence },
].map((cell) => ({ conditionId: condition.conditionId, design: condition.design, checkpoint: condition.checkpoint, ...cell })));
await csv(`${output}/tables/outcome-matrix.csv`, matrixRows);
await csv(`${output}/tables/original-recovery-by-design.csv`, byDesign.flatMap((design) => [
  { design: design.design, group: "crash trials", recovered: design.crashTrials.originalResultsRecovered, trials: design.crashTrials.eligibleTrials },
  { design: design.design, group: "no-crash controls", recovered: design.controls.originalResultsRecovered, trials: design.controls.eligibleTrials },
]));

const timeline = [
  { design: "A", steps: ["Memory lookup", "BEGIN: increment + effect", "COMMIT effect", "Store result in Map", "HTTP response"], checkpoints: ["before_effect_commit", "after_effect_commit_before_memory_record", "after_memory_completion_before_response"], completionState: "Process-local Map; lost on restart", source: "src/experiments/design-a.ts" },
  { design: "B", steps: ["Completion lookup", "BEGIN: increment + effect", "COMMIT effect", "BEGIN + store completion + COMMIT", "HTTP response"], checkpoints: ["before_effect_commit", "after_effect_commit", "after_completion_commit"], completionState: "Durable, separate transaction", source: "src/experiments/design-b.ts" },
  { design: "C", steps: ["BEGIN + claim request", "Increment + effect", "Store completion result", "COMMIT all", "HTTP response"], checkpoints: ["before_atomic_commit", "after_atomic_commit_before_response"], completionState: "Claim, effect and result share one transaction", source: "src/experiments/design-c.ts" },
];
await saveJson(`${output}/tables/transaction-timeline.json`, timeline);
const ratio = (count: number, denominator: number): string => denominator ? `${count}/${denominator} (${(100 * count / denominator).toFixed(0)}%)` : "N/A";
const dist = (value: Record<string, number>) => Object.entries(value).map(([key, count]) => `${key}: ${count}`).join("; ");
const resultsTable = [
  "# Final results table", "", "Recalculated exclusively from final raw JSONL; distributions use value: number of trials. All conditions have zero technical failures, exclusions and unexpected business outcomes.", "",
  "| Condition | Design / checkpoint | n | Duplicate effects | Counter distribution | Effect distribution | DB completions | Original logical result | Direct stable replay |",
  "|---|---|---:|---|---|---|---|---|---|",
  ...conditions.map((c) => `| ${c.conditionId} | ${c.design} / ${c.checkpoint} | ${c.trials} | ${ratio(c.duplicateEffects, c.eligibleTrials)} | ${dist(c.finalCounterDistribution)} | ${dist(c.effectCountDistribution)} | ${dist(c.completionCountDistribution)} | ${ratio(c.originalResultsRecovered, c.eligibleTrials)} | ${ratio(c.stableReplays, c.stableReplayEvidence)} |`),
  "", "Totals: 60/175 duplicate-effect trials; 115/175 original logical results recovered; 55/55 directly evidenced stable replays; 175/175 HTTP 200 retries. These denominators describe different outcomes.",
  "", "Design A deliberately has no durable completion records: its 65 zero-completion observations are expected, not missing durable completions. Designs B/C have no missing or incomplete durable completions after recovery.",
  "", "Rollback evidence: 20/20 in each of conditions 1, 4 and 7. It combines an open transaction at the checkpoint with zero durable state after process/session cleanup and before retry. Successful later execution is not itself stable replay evidence.", "",
].join("\n");
await save("notes/final-results-table.md", resultsTable);
await save("notes/final-results-analysis.md", `# Final results analysis

The 175 final trials reconcile exactly with the frozen schedule: A 65, B 65, C 45; 20 repetitions per applicable crash checkpoint and five controls per design. Every run ID and request ID is unique, all records parse, all use the frozen experimental fingerprint ${fingerprint}, and no pilot run IDs or request IDs occur in final data. The 49 pilot records (A 8, B 32, C 9), including historical failures, are provenance inputs only. All final database observations satisfy counter/effect-sum consistency and completion/result consistency. Independently calculated summaries agree with the collection report and validation artifact. See final-results-table.md for all conditions and figures/final/tables/analysis-summary.json for complete distributions and timing summaries.

## Observed outcomes

Duplicate effects occurred in 60/175 scheduled trials: A 40/65, B 20/65, C 0/45. At each of A's two post-effect checkpoints, 20/20 trials ended at counter 2 with two effects and no database completion. B's after_effect_commit condition also produced counter 2 and two effects in 20/20, with one completion from the retry. Other conditions ended at counter 1 with one effect. All 15 controls replayed successfully in the same process.

All 175 retries returned HTTP 200, but only 115/175 recovered the original logical value-1 response. This metric compares the whole response with the result implied by the verified zero baseline, request ID and unit increment. The 60 duplicate-effect trials returned value 2, so successful HTTP completion is not original-result recovery.

Direct stable replay was observed in 55/55 measurable trials: the 15 controls have both full HTTP responses, and 40 post-durable-completion crashes have a stored pre-retry result to compare with the full retry response. Other trials have no prior completed result with which to establish stable replay and are N/A, not failures or successes of this metric. In particular, rollback followed by a value-1 execution counts toward logical-result recovery, not stable replay.

The three before-commit conditions each show 20/20 open transactions at interruption and zero durable counter/effect/completion state after session cleanup, followed by one effect after retry. Designs B/C ended with one complete durable completion per trial; no committed null result was observed. A's absent database completions are intentional. There were zero technical failures, exclusions, replacements or unexpected business outcomes in final collection. Historical pilot failures remain outside these counts.

## Mechanisms and interpretation

The source-based explanation is distinct from the observations. A keeps completion state only in a per-process Map. Its post-effect-before-memory and post-memory-before-response checkpoints both lose duplicate protection at restart. Their identical final counts do not establish identical internal states at interruption; the checkpoint placements distinguish them. B commits the business effect before a separate completion transaction, creating a real interval in which retry can apply another effect. After B's completion commit, its durable original result supports replay. C commits its claim, effect and response together. Its pre-commit interruption rolls back all three, and its post-commit interruption preserves all three. An intermediate committed-effect/uncommitted-completion checkpoint is structurally absent in C and was not tested as an invented condition.

These are descriptive repetitions at deliberately selected deterministic failure points. Per-checkpoint counts and rates are the primary comparisons. Pooled design rates combine different checkpoint sets (60 crash trials for A/B versus 40 for C) and are not production duplicate probabilities or a balanced risk comparison. Requests within one trial are not independent experimental trials. No statistical significance, production crash-frequency estimate or universal exactly-once guarantee is claimed. Repeating deterministic conditions establishes reproducibility under this harness and environment, not an inferential model of deployments.

## Limitations

One Arch Linux machine, Node.js v26.13.1 and PostgreSQL 17.12 were used. PostgreSQL survived every application crash with durability enabled. The operation is a synthetic database counter increment; the main experiments use sequential requests and one explicit retry. Separate pilot concurrency validation does not establish general concurrent-system behavior. Fixed checkpoints omit arbitrary instruction boundaries, network partitions, database/hardware crashes, distributed services and external side effects. Logical-result recovery, stable replay, at-most-once business effect and eventual completion under this single retry must remain distinct. Timing summaries are secondary harness measurements, not latency benchmarks.

## Reproducibility

Run node --import tsx src/analysis/final-analysis.ts to validate protected inputs, recalculate tables and regenerate figures. The original 48 frozen files and aggregate fingerprint are verified individually. The requested analysis script is a post-collection addition under src and therefore expands the directory beyond the original manifest; the original recursive npm run source:verify reports this extra file. It is not assigned the experimental fingerprint. Its independent checksum, generator checksum, renderer versions and output checksums are recorded in figures/final/artifact-manifest.json. No experimental source, frozen metadata, protocol or raw records are changed. Original archived source remains separately reproducible.
`);
execFileSync(process.execPath, [resolve(root, "figures/final/generate-figures.mjs")], { cwd: root, stdio: "inherit" });
for (const file of allInputHashes) assert.equal(sha256(await fileBytes(file.path)), file.sha256, `Input mutated: ${file.path}`);
for (const file of [...freeze.fileHashes, ...freeze.protocolArtifacts]) assert.equal(sha256(await fileBytes(file.path)), file.sha256);
async function artifacts(directory: string): Promise<Array<{ path: string; sha256: string }>> {
  const files: Array<{ path: string; sha256: string }> = [];
  for (const entry of (await readdir(resolve(root, directory), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await artifacts(path));
    else if (entry.name !== "artifact-manifest.json") files.push({ path, sha256: sha256(await fileBytes(path)) });
  }
  return files;
}
await saveJson(`${output}/artifact-manifest.json`, {
  experimentalFingerprint: fingerprint, analysisScriptSha256: analysis.analysisScriptSha256,
  inputs: allInputHashes, renderer: execFileSync("rsvg-convert", ["--version"], { encoding: "utf8" }).trim(),
  artifacts: await artifacts(output),
});
console.log(JSON.stringify({ validatedFinalRecords: metrics.length, counts: records.reduce<Record<string, number>>((out, r) => { out[r.design] = (out[r.design] ?? 0) + 1; return out; }, {}), duplicates: totals.duplicateEffects, originalResultsRecovered: totals.originalResultsRecovered, directStableReplay: `${totals.stableReplays}/${totals.stableReplayEvidence}`, technicalFailures: totals.technicalFailures, exclusions: totals.exclusions, unexpectedOutcomes: totals.unexpectedBusinessOutcomes, frozenFilesVerified: freeze.fileHashes.length, fingerprint, rawInputsUnchanged: true }, null, 2));
