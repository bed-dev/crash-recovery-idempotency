import assert from "node:assert/strict";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { arch, hostname, release } from "node:os";
import { sourceManifest, sha256 } from "../common/source-fingerprint.js";
import type { CheckpointName } from "../checkpoints/checkpoint.js";
import { hashPayload, IncrementPayload } from "../common/request.js";
import { parseExperimentalDesign } from "../experiments/design.js";
import type { ExperimentalDesign } from "../experiments/design.js";
import { testPool } from "../database/test-pool.js";
import {
  acquirePilotLock,
  ensureNoExperimentSessions,
  GroundTruth,
  inspectGroundTruth,
  releasePilotLock,
  resetExperimentalState,
  waitForApplicationCleanup,
  activeExperimentSessions,
  sessionsForApplication,
  CleanupResult,
  inspectExperimentalSchema,
} from "./database.js";
import { ExperimentalServerProcess, ProcessExit, projectRoot } from "./experimental-server.js";

type ScenarioName = string;
type FirstRequestOutcome =
  | { kind: "response"; status: number; response: unknown; rawBody: string }
  | { kind: "transport-error"; errorName: string; message: string };

interface Scenario {
  name: ScenarioName;
  checkpoint: CheckpointName | "none";
  expected: { counter: string; effectCount: number; amountSum: string; completionCount: number };
  transactionOpenAtCheckpoint: boolean;
}

interface PilotDefinition {
  design: ExperimentalDesign;
  designLabel: "A_memory_only" | "B_separate_completion_transactions" | "C_atomic_completion";
  outputFile: string;
  checkpointOrder: CheckpointName[];
  scenarios: Scenario[];
  structuralComparison?: Record<string, unknown>;
}

export interface TrialRecord {
  runId: string;
  dataset: "pilot" | "final";
  design: PilotDefinition["designLabel"];
  scenario: ScenarioName;
  checkpoint: string;
  requestId: string;
  payloadHash: string;
  firstRequestOutcome: FirstRequestOutcome | null;
  processExitCode: number | null;
  processExitSignal: string | null;
  retryStatus: number | null;
  retryResponse: unknown;
  finalCounter: string | null;
  effectCount: number | null;
  effectAmountSum: string | null;
  totalEffectAmountSum: string | null;
  completionCount: number | null;
  storedPayloadHash: string | null;
  storedResult: unknown;
  completionTimestamp: string | null;
  completedAt: string | null;
  startedAt: string;
  finishedAt: string;
  nodeVersion: string;
  postgresVersion: string | null;
  codeRevision: string;
  completedNormally: boolean;
  expectedOutcome: Scenario["expected"] & { firstRequest: "success" | "transport-error" };
  observedOutcome: GroundTruth | null;
  expectedOutcomeMatched: boolean | null;
  diagnostics: Record<string, unknown>;
  structuralComparison?: Record<string, unknown>;
  conditionId: string | null;
  scheduledExecutionOrder: number | null;
  repetition: number | null;
  actualOutcome: GroundTruth | null;
  exclusionStatus: { excluded: boolean; reason: string | null; replacementForRunId: string | null };
  duplicateBusinessEffect: boolean | null;
  originalResultRecovered: boolean | null;
  stableReplay: boolean | null;
  recoveryDurationMs: number | null;
}

interface CollectionContext {
  dataset: "pilot" | "final";
  codeRevision: string;
  conditionId: string | null;
  scheduledExecutionOrder: number | null;
  repetition: number | null;
}

const REQUEST_TIMEOUT_MS = Number(process.env.EXPERIMENT_REQUEST_TIMEOUT_MS ?? "15000");
const PROCESS_TIMEOUT_MS = Number(process.env.EXPERIMENT_PROCESS_TIMEOUT_MS ?? "15000");
const CLEANUP_TIMEOUT_MS = Number(process.env.EXPERIMENT_DB_CLEANUP_TIMEOUT_MS ?? "15000");
const CLEANUP_INTERVAL_MS = Number(process.env.EXPERIMENT_DB_POLL_INTERVAL_MS ?? "100");
const PILOT_DEFINITIONS: Record<ExperimentalDesign, PilotDefinition> = {
  A: {
    design: "A",
    designLabel: "A_memory_only",
    outputFile: "crash-recovery-design-a.jsonl",
    checkpointOrder: [
      "before_effect_commit",
      "after_effect_commit_before_memory_record",
      "after_memory_completion_before_response",
    ],
    scenarios: [
      { name: "A_no_crash", checkpoint: "none", expected: { counter: "1", effectCount: 1, amountSum: "1", completionCount: 0 }, transactionOpenAtCheckpoint: false },
      { name: "B_before_effect_commit", checkpoint: "before_effect_commit", expected: { counter: "1", effectCount: 1, amountSum: "1", completionCount: 0 }, transactionOpenAtCheckpoint: true },
      { name: "C_after_effect_commit_before_memory_record", checkpoint: "after_effect_commit_before_memory_record", expected: { counter: "2", effectCount: 2, amountSum: "2", completionCount: 0 }, transactionOpenAtCheckpoint: false },
      { name: "D_after_memory_completion_before_response", checkpoint: "after_memory_completion_before_response", expected: { counter: "2", effectCount: 2, amountSum: "2", completionCount: 0 }, transactionOpenAtCheckpoint: false },
    ],
  },
  B: {
    design: "B",
    designLabel: "B_separate_completion_transactions",
    outputFile: "crash-recovery-design-b.jsonl",
    checkpointOrder: ["before_effect_commit", "after_effect_commit", "after_completion_commit"],
    scenarios: [
      { name: "A_no_crash", checkpoint: "none", expected: { counter: "1", effectCount: 1, amountSum: "1", completionCount: 1 }, transactionOpenAtCheckpoint: false },
      { name: "B_before_effect_commit", checkpoint: "before_effect_commit", expected: { counter: "1", effectCount: 1, amountSum: "1", completionCount: 1 }, transactionOpenAtCheckpoint: true },
      { name: "C_after_effect_commit", checkpoint: "after_effect_commit", expected: { counter: "2", effectCount: 2, amountSum: "2", completionCount: 1 }, transactionOpenAtCheckpoint: false },
      { name: "D_after_completion_commit", checkpoint: "after_completion_commit", expected: { counter: "1", effectCount: 1, amountSum: "1", completionCount: 1 }, transactionOpenAtCheckpoint: false },
    ],
  },
  C: {
    design: "C",
    designLabel: "C_atomic_completion",
    outputFile: "crash-recovery-design-c.jsonl",
    checkpointOrder: ["before_atomic_commit", "after_atomic_commit_before_response"],
    scenarios: [
      { name: "A_no_crash", checkpoint: "none", expected: { counter: "1", effectCount: 1, amountSum: "1", completionCount: 1 }, transactionOpenAtCheckpoint: false },
      { name: "B_before_atomic_commit", checkpoint: "before_atomic_commit", expected: { counter: "1", effectCount: 1, amountSum: "1", completionCount: 1 }, transactionOpenAtCheckpoint: true },
      { name: "C_after_atomic_commit_before_response", checkpoint: "after_atomic_commit_before_response", expected: { counter: "1", effectCount: 1, amountSum: "1", completionCount: 1 }, transactionOpenAtCheckpoint: false },
    ],
    structuralComparison: {
      designBFailurePoint: "after_effect_commit",
      designCApplicability: "not_applicable",
      explanation: "Design C commits the business effect and completion result in one transaction; no intermediate commit boundary exists.",
    },
  },
};

function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

async function postIncrement(
  port: number,
  requestId: string,
  payload: IncrementPayload,
): Promise<FirstRequestOutcome> {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(new Error(`HTTP request timed out after ${REQUEST_TIMEOUT_MS}ms.`)), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/increment`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": requestId },
      body: JSON.stringify(payload),
      signal: abort.signal,
    });
    const rawBody = await response.text();
    return { kind: "response", status: response.status, response: parseJsonOrText(rawBody), rawBody };
  } catch (error) {
    return {
      kind: "transport-error",
      errorName: error instanceof Error ? error.name : "UnknownError",
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timeout);
  }
}

function getCodeRevision(root: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "uncommitted";
  }
}

function createProcess(
  root: string,
  databaseUrl: string,
  runId: string,
  instance: string,
  design: ExperimentalDesign,
  checkpointsEnabled: boolean,
): ExperimentalServerProcess {
  const appSuffix = runId.replaceAll("-", "").slice(0, 16);
  return new ExperimentalServerProcess({
    root,
    databaseUrl,
    applicationName: `crash-recovery-exp-${appSuffix}-${instance}`,
    design,
    checkpointsEnabled,
    timeoutMs: PROCESS_TIMEOUT_MS,
  });
}

async function waitForDatabaseCleanup(applicationName: string): Promise<CleanupResult> {
  return waitForApplicationCleanup(
    () => activeExperimentSessions(testPool),
    applicationName,
    { timeoutMs: CLEANUP_TIMEOUT_MS, intervalMs: CLEANUP_INTERVAL_MS },
  );
}

function fillGroundTruth(record: TrialRecord, truth: GroundTruth): void {
  record.finalCounter = truth.finalCounter;
  record.effectCount = truth.effectCount;
  record.effectAmountSum = truth.effectAmountSum;
  record.totalEffectAmountSum = truth.totalEffectAmountSum;
  record.completionCount = truth.completionCount;
  record.storedPayloadHash = truth.storedPayloadHash;
  record.storedResult = truth.storedResult;
  record.completionTimestamp = truth.completionTimestamp;
  record.completedAt = truth.completionTimestamp;
  record.observedOutcome = truth;
  record.actualOutcome = truth;
}

function compareGroundTruth(record: TrialRecord, scenario: Scenario): string[] {
  const problems: string[] = [];
  const truth = record.observedOutcome;
  if (!truth) return ["No final database ground truth was collected."];
  if (truth.finalCounter !== scenario.expected.counter) problems.push(`counter expected ${scenario.expected.counter}, observed ${truth.finalCounter}`);
  if (truth.effectCount !== scenario.expected.effectCount) problems.push(`effect count expected ${scenario.expected.effectCount}, observed ${truth.effectCount}`);
  if (truth.effectAmountSum !== scenario.expected.amountSum) problems.push(`request effect sum expected ${scenario.expected.amountSum}, observed ${truth.effectAmountSum}`);
  if (truth.completionCount !== scenario.expected.completionCount) problems.push(`completion count expected ${scenario.expected.completionCount}, observed ${truth.completionCount}`);
  if (scenario.expected.completionCount > 0) {
    if (truth.storedPayloadHash !== record.payloadHash) problems.push("stored payload hash differs from the validated request payload hash");
    if (!isDeepStrictEqual(record.retryResponse, truth.storedResult)) problems.push("retry response does not match the stored completion result");
  } else if (truth.storedPayloadHash !== null || truth.storedResult !== null) {
    problems.push("Design A unexpectedly persisted a database completion record");
  }
  if (BigInt(truth.finalCounter) !== BigInt(truth.totalEffectAmountSum)) problems.push("counter value differs from the sum of all committed effects for that counter");
  if (record.retryStatus !== 200) problems.push(`retry HTTP status expected 200, observed ${record.retryStatus}`);
  if (truth.incompleteCompletionCount !== 0) problems.push("Committed incomplete completion rows were found.");
  if (scenario.expected.completionCount > 0 && truth.completionTimestamp === null) problems.push("Completion timestamp is missing.");
  if (scenario.checkpoint === "none") {
    if (record.firstRequestOutcome?.kind !== "response" || record.firstRequestOutcome.status !== 200) problems.push("no-crash initial request did not return HTTP 200");
  } else if (record.firstRequestOutcome?.kind !== "transport-error") {
    problems.push("intentionally interrupted initial request unexpectedly received an HTTP response");
  }
  return problems;
}

async function stopChild(
  child: ExperimentalServerProcess | null,
  signal: "SIGKILL" | "SIGTERM",
  diagnostics: Record<string, unknown>,
): Promise<ProcessExit | null> {
  if (!child) return null;
  const exit = signal === "SIGKILL" ? await child.terminateAbruptly() : await child.stopNormally();
  diagnostics[`exit_${child.applicationName}`] = exit;
  return exit;
}

async function runTrial(
  root: string,
  databaseUrl: string,
  postgresVersion: string,
  payload: IncrementPayload,
  definition: PilotDefinition,
  scenario: Scenario,
  context: CollectionContext,
): Promise<TrialRecord> {
  const startedAt = new Date().toISOString();
  const runId = randomUUID();
  const requestId = `exp-${runId}`;
  const payloadHash = hashPayload(payload);
  const record: TrialRecord = {
    runId,
    dataset: context.dataset,
    design: definition.designLabel,
    scenario: scenario.name,
    checkpoint: scenario.checkpoint,
    requestId,
    payloadHash,
    firstRequestOutcome: null,
    processExitCode: null,
    processExitSignal: null,
    retryStatus: null,
    retryResponse: null,
    finalCounter: null,
    effectCount: null,
    effectAmountSum: null,
    totalEffectAmountSum: null,
    completionCount: null,
    storedPayloadHash: null,
    storedResult: null,
    completionTimestamp: null,
    completedAt: null,
    startedAt,
    finishedAt: "",
    nodeVersion: process.version,
    postgresVersion,
    codeRevision: context.codeRevision,
    completedNormally: false,
    expectedOutcome: { ...scenario.expected, firstRequest: scenario.checkpoint === "none" ? "success" : "transport-error" },
    observedOutcome: null,
    expectedOutcomeMatched: null,
    diagnostics: { cleanupResults: [], errors: [] },
    conditionId: context.conditionId,
    scheduledExecutionOrder: context.scheduledExecutionOrder,
    repetition: context.repetition,
    actualOutcome: null,
    exclusionStatus: { excluded: false, reason: null, replacementForRunId: null },
    duplicateBusinessEffect: null,
    originalResultRecovered: null,
    stableReplay: null,
    recoveryDurationMs: null,
    ...(definition.structuralComparison ? { structuralComparison: definition.structuralComparison } : {}),
  };

  const diagnostics = record.diagnostics;
  const cleanupResults: CleanupResult[] = [];
  const errors: string[] = [];
  let activeChild: ExperimentalServerProcess | null = null;
  let initialRequest: Promise<FirstRequestOutcome> | null = null;
  let operationsCompleted = false;
  let recoveryStarted: number | null = null;

  try {
    await ensureNoExperimentSessions(testPool);
    await resetExperimentalState(testPool);
    const baseline = await inspectGroundTruth(testPool, requestId, payload.counterId);
    assert.equal(baseline.finalCounter, "0");
    assert.equal(baseline.totalEffectAmountSum, "0");
    assert.equal(baseline.completionCount, 0);
    assert.equal(baseline.incompleteCompletionCount, 0);
    diagnostics.baseline = baseline;

    const firstChild = createProcess(root, databaseUrl, runId, "initial", definition.design, scenario.checkpoint !== "none");
    activeChild = firstChild;
    const port = await firstChild.waitUntilReady();
    diagnostics.initialServer = firstChild.diagnostics;
    initialRequest = postIncrement(port, requestId, payload);

    if (scenario.checkpoint === "none") {
      record.firstRequestOutcome = await initialRequest;
      if (record.firstRequestOutcome.kind !== "response") {
        throw new Error(`No-crash first request failed: ${JSON.stringify(record.firstRequestOutcome)}`);
      }
      if (record.firstRequestOutcome.status !== 200) errors.push("No-crash initial HTTP status was not 200.");
      const replay = await postIncrement(port, requestId, payload);
      record.retryStatus = replay.kind === "response" ? replay.status : null;
      record.retryResponse = replay.kind === "response" ? replay.response : replay;
      if (replay.kind !== "response") throw new Error(`No-crash replay failed: ${JSON.stringify(replay)}`);
      record.stableReplay = isDeepStrictEqual(replay.response, record.firstRequestOutcome.response);
      if (!record.stableReplay) errors.push("No-crash retry did not replay the original response.");
      const exit = await stopChild(firstChild, "SIGTERM", diagnostics);
      activeChild = null;
      record.processExitCode = exit?.code ?? null;
      record.processExitSignal = exit?.signal ?? null;
      cleanupResults.push(await waitForDatabaseCleanup(firstChild.applicationName));
    } else {
      await firstChild.waitForCheckpoint(scenario.checkpoint, requestId, definition.checkpointOrder);
      diagnostics.reachedCheckpoint = { name: scenario.checkpoint, requestId, pid: firstChild.child.pid };
      const checkpointSessions = await sessionsForApplication(testPool, firstChild.applicationName);
      diagnostics.postgresSessionsAtCheckpoint = checkpointSessions;
      if (checkpointSessions.count < 1) {
        throw new Error(`No PostgreSQL sessions were found for checkpoint child ${firstChild.applicationName}.`);
      }
      if (scenario.transactionOpenAtCheckpoint && !checkpointSessions.sessions.some((session) => session.state === "idle in transaction")) {
        throw new Error(`${scenario.checkpoint} did not hold an open PostgreSQL transaction: ${JSON.stringify(checkpointSessions)}`);
      }
      if (!scenario.transactionOpenAtCheckpoint && checkpointSessions.sessions.some((session) => session.state === "idle in transaction")) {
        throw new Error(`A transaction was unexpectedly open at ${scenario.checkpoint}: ${JSON.stringify(checkpointSessions)}`);
      }
      const exit = await stopChild(firstChild, "SIGKILL", diagnostics);
      recoveryStarted = performance.now();
      activeChild = null;
      record.processExitCode = exit?.code ?? null;
      record.processExitSignal = exit?.signal ?? null;
      record.firstRequestOutcome = await initialRequest;
      assert.equal(exit?.signal, "SIGKILL", "Crash trial child did not exit due to SIGKILL.");
      cleanupResults.push(await waitForDatabaseCleanup(firstChild.applicationName));
      diagnostics.groundTruthBeforeRetry = await inspectGroundTruth(testPool, requestId, payload.counterId);

      const retryChild = createProcess(root, databaseUrl, runId, "retry", definition.design, false);
      activeChild = retryChild;
      const retryPort = await retryChild.waitUntilReady();
      diagnostics.retryServer = retryChild.diagnostics;
      const retry = await postIncrement(retryPort, requestId, payload);
      record.retryStatus = retry.kind === "response" ? retry.status : null;
      record.retryResponse = retry.kind === "response" ? retry.response : retry;
      record.recoveryDurationMs = performance.now() - recoveryStarted;
      if (retry.kind !== "response") throw new Error(`Retry transport failed: ${JSON.stringify(retry)}`);

      const retryExit = await stopChild(retryChild, "SIGTERM", diagnostics);
      activeChild = null;
      cleanupResults.push(await waitForDatabaseCleanup(retryChild.applicationName));
      diagnostics.retryServerExit = retryExit;
    }

    const truth = await inspectGroundTruth(testPool, requestId, payload.counterId);
    fillGroundTruth(record, truth);
    record.duplicateBusinessEffect = truth.effectCount > 1;
    // The initial state is zero and the first logical operation adds one.
    const originalResult = { requestId, ...payload, value: String(payload.amount) };
    record.originalResultRecovered = record.retryStatus === 200 && isDeepStrictEqual(record.retryResponse, originalResult);
    if (scenario.checkpoint !== "none" && scenario.expected.completionCount > 0) {
      const beforeRetry = diagnostics.groundTruthBeforeRetry as GroundTruth;
      record.stableReplay = beforeRetry.completionCount === 1
        ? isDeepStrictEqual(record.retryResponse, beforeRetry.storedResult)
        : null;
    }
    operationsCompleted = true;
    const problems = compareGroundTruth(record, scenario);
    record.expectedOutcomeMatched = problems.length === 0;
    if (problems.length > 0) errors.push(...problems);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    if (activeChild) {
      try {
        const exit = await stopChild(activeChild, "SIGKILL", diagnostics);
        if (record.processExitCode === null && record.processExitSignal === null) {
          record.processExitCode = exit?.code ?? null;
          record.processExitSignal = exit?.signal ?? null;
        }
      } catch (cleanupError) {
        errors.push(`child cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      }
      try {
        cleanupResults.push(await waitForDatabaseCleanup(activeChild.applicationName));
      } catch (cleanupError) {
        errors.push(`database cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      }
      activeChild = null;
    }
    if (initialRequest && !record.firstRequestOutcome) {
      record.firstRequestOutcome = await initialRequest;
    }
    try {
      const truth = await inspectGroundTruth(testPool, requestId, payload.counterId);
      fillGroundTruth(record, truth);
    } catch (inspectionError) {
      errors.push(`ground-truth inspection failed: ${inspectionError instanceof Error ? inspectionError.message : String(inspectionError)}`);
    }
    record.expectedOutcomeMatched = false;
    record.exclusionStatus = { excluded: true, reason: errors.join("; "), replacementForRunId: null };
  } finally {
    if (activeChild) {
      try {
        await stopChild(activeChild, "SIGKILL", diagnostics);
        cleanupResults.push(await waitForDatabaseCleanup(activeChild.applicationName));
      } catch (cleanupError) {
        errors.push(`final cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      }
    }
    record.completedNormally = operationsCompleted && errors.length === 0;
    diagnostics.cleanupResults = cleanupResults;
    diagnostics.errors = errors;
    diagnostics.activeSessionsAtFinish = await activeExperimentSessions(testPool).catch((error) => ({ error: String(error) }));
    record.finishedAt = new Date().toISOString();
  }

  const outputPath = resolve(root, `data/${context.dataset}`, definition.outputFile);
  await mkdir(dirname(outputPath), { recursive: true });
  await appendFile(outputPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", flag: "a" });
  console.log(JSON.stringify(record));
  return record;
}

async function main(): Promise<void> {
  if (process.argv.includes("--execute-final")) {
    await collectFinal();
    return;
  }
  if (process.env.RESEARCH_TEST_MODE !== "1" || process.env.RESEARCH_ALLOW_TEST_RESET !== "1" || process.env.RESEARCH_CHECKPOINTS !== "1") {
    throw new Error("Pilot requires RESEARCH_TEST_MODE=1, RESEARCH_ALLOW_TEST_RESET=1, and RESEARCH_CHECKPOINTS=1.");
  }
  const root = projectRoot();
  const design = parseExperimentalDesign(process.env.RESEARCH_DESIGN);
  const definition = PILOT_DEFINITIONS[design];
  const sourceUrl = process.env.RESEARCH_DATABASE_URL;
  if (!sourceUrl) throw new Error("RESEARCH_DATABASE_URL must be configured to the local research database.");
  const testUrl = new URL(sourceUrl);
  testUrl.pathname = "/research_test";
  const testDatabaseUrl = testUrl.toString();
  const configPath = resolve(root, process.env.PILOT_CONFIG ?? "configs/pilot.json");
  const config = JSON.parse(await readFile(configPath, "utf8")) as {
    design?: string;
    operation: { counterId: string; amount: string };
  };
  if (config.design !== undefined && config.design !== design) {
    throw new Error(`Pilot config design ${config.design} does not match selected design ${design}.`);
  }
  const payload: IncrementPayload = { counterId: Number(config.operation.counterId), amount: Number(config.operation.amount) };
  if (!Number.isSafeInteger(payload.counterId) || !Number.isSafeInteger(payload.amount) || payload.counterId < 1 || payload.amount < 1) {
    throw new Error("configs/pilot.json must contain positive safe-integer counterId and amount values.");
  }

  const lock = await acquirePilotLock(testPool);
  let failures = 0;
  try {
    const version = await testPool.query<{ version: string }>("SELECT current_setting('server_version') AS version");
    const postgresVersion = version.rows[0]?.version ?? "unknown";
    const results: TrialRecord[] = [];
    for (const scenario of definition.scenarios) {
      const result = await runTrial(root, testDatabaseUrl, postgresVersion, payload, definition, scenario, {
        dataset: "pilot", codeRevision: getCodeRevision(root), conditionId: null,
        scheduledExecutionOrder: null, repetition: null,
      });
      results.push(result);
      if (!result.completedNormally || !result.expectedOutcomeMatched) failures += 1;
    }
    console.log(`Design ${design} pilot completed: ${results.length} scenarios, ${failures} unexpected or incomplete trials.`);
  } finally {
    await releasePilotLock(lock);
    await testPool.end();
  }
  if (failures > 0) process.exitCode = 1;
}

async function collectFinal(): Promise<void> {
  const root = projectRoot();
  const freeze = JSON.parse(await readFile(resolve(root, "notes/final-source-freeze.json"), "utf8"));
  const current = await sourceManifest(root);
  assert.equal(current.sourceFingerprint, freeze.sourceFingerprint, "Source differs from frozen revision.");
  assert.equal(process.version, freeze.nodeVersion, "Node version differs from freeze.");
  assert.equal(hostname(), freeze.machine.hostname, "Host differs from freeze.");
  assert.equal(release(), freeze.machine.release, "Operating-system kernel differs from freeze.");
  assert.equal(arch(), freeze.machine.arch, "Machine architecture differs from freeze.");
  assert.equal(execFileSync("npm", ["--version"], { encoding: "utf8" }).trim(), freeze.npmVersion);
  for (const artifact of freeze.protocolArtifacts) {
    assert.equal(sha256(await readFile(resolve(root, artifact.path))), artifact.sha256, `Frozen document changed: ${artifact.path}`);
  }
  for (const [key, value] of Object.entries({
    EXPERIMENT_REQUEST_TIMEOUT_MS: "15000", EXPERIMENT_PROCESS_TIMEOUT_MS: "15000",
    EXPERIMENT_DB_CLEANUP_TIMEOUT_MS: "15000", EXPERIMENT_DB_POLL_INTERVAL_MS: "100",
  })) {
    if (process.env[key] !== undefined) assert.equal(process.env[key], value, `Unexpected ${key}`);
  }
  const schedule = JSON.parse(await readFile(resolve(root, "configs/final-execution-schedule.json"), "utf8")) as {
    payload: IncrementPayload;
    trials: Array<{ conditionId: string; design: ExperimentalDesign; checkpoint: string; repetition: number; scheduledExecutionOrder: number }>;
  };
  assert.deepEqual(schedule.payload, { counterId: 1, amount: 1 });
  assert.equal(schedule.trials.length, 175);
  const completedOrders = new Set<number>();
  for (const definition of Object.values(PILOT_DEFINITIONS)) {
    const contents = await readFile(resolve(root, "data/final", definition.outputFile), "utf8");
    for (const line of contents.split("\n").filter(Boolean)) {
      const record = JSON.parse(line) as TrialRecord;
      assert.equal(record.dataset, "final");
      assert.equal(record.codeRevision, freeze.sourceFingerprint);
      assert.ok(record.scheduledExecutionOrder !== null);
      const scheduled = schedule.trials[record.scheduledExecutionOrder - 1];
      assert.ok(scheduled, "Recorded execution order is outside the schedule.");
      assert.equal(record.conditionId, scheduled.conditionId);
      assert.equal(record.checkpoint, scheduled.checkpoint);
      assert.equal(record.design, PILOT_DEFINITIONS[scheduled.design].designLabel);
      assert.ok(!completedOrders.has(record.scheduledExecutionOrder), "Duplicate scheduled order.");
      if (record.exclusionStatus.excluded) throw new Error(`Excluded trial ${record.runId} requires review and a documented replacement before resuming.`);
      completedOrders.add(record.scheduledExecutionOrder);
    }
  }
  const lock = await acquirePilotLock(testPool);
  try {
    const settings = await testPool.query<{ version: string; fsync: string; synchronous_commit: string }>(
      "SELECT current_setting('server_version') AS version, current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit",
    );
    const environment = settings.rows[0]!;
    assert.equal(environment.version, freeze.postgresVersion);
    assert.equal(environment.fsync, "on");
    assert.equal(environment.synchronous_commit, "on");
    assert.deepEqual(await inspectExperimentalSchema(testPool), freeze.databaseSchema, "Live schema differs from freeze.");
    const databaseUrl = new URL(process.env.RESEARCH_DATABASE_URL!);
    databaseUrl.pathname = "/research_test";
    for (const entry of schedule.trials) {
      if (completedOrders.has(entry.scheduledExecutionOrder)) continue;
      const definition = PILOT_DEFINITIONS[entry.design];
      const scenario = definition.scenarios.find((item) => item.checkpoint === entry.checkpoint);
      assert.ok(scenario, `Unknown scheduled checkpoint ${entry.checkpoint}`);
      const record = await runTrial(root, databaseUrl.toString(), environment.version, schedule.payload, definition, scenario, {
        dataset: "final", codeRevision: freeze.sourceFingerprint, ...entry,
      });
      if (record.exclusionStatus.excluded) throw new Error(`Technical trial failure ${record.runId} retained for review.`);
    }
  } finally {
    await releasePilotLock(lock);
    await testPool.end();
  }
}

void main().catch(async (error: unknown) => {
  console.error("Pilot controller failed before/during scenario execution:", error instanceof Error ? error.stack ?? error.message : error);
  await testPool.end();
  process.exitCode = 1;
});
