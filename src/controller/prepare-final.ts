import assert from "node:assert/strict";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";

const conditions = [
  { conditionId: "1", design: "A", checkpoint: "before_effect_commit", repetitions: 20 },
  { conditionId: "2", design: "A", checkpoint: "after_effect_commit_before_memory_record", repetitions: 20 },
  { conditionId: "3", design: "A", checkpoint: "after_memory_completion_before_response", repetitions: 20 },
  { conditionId: "4", design: "B", checkpoint: "before_effect_commit", repetitions: 20 },
  { conditionId: "5", design: "B", checkpoint: "after_effect_commit", repetitions: 20 },
  { conditionId: "6", design: "B", checkpoint: "after_completion_commit", repetitions: 20 },
  { conditionId: "7", design: "C", checkpoint: "before_atomic_commit", repetitions: 20 },
  { conditionId: "8", design: "C", checkpoint: "after_atomic_commit_before_response", repetitions: 20 },
  { conditionId: "control-A", design: "A", checkpoint: "none", repetitions: 5 },
  { conditionId: "control-B", design: "B", checkpoint: "none", repetitions: 5 },
  { conditionId: "control-C", design: "C", checkpoint: "none", repetitions: 5 },
];

// Seed chosen before collection. uint32 LCG followed by Fisher-Yates.
const seed = 20261128;
let state = seed >>> 0;
function nextUint32(): number {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return state;
}
function uniformIndex(size: number): number {
  const limit = Math.floor(0x100000000 / size) * size;
  let sample: number;
  do { sample = nextUint32(); } while (sample >= limit);
  return sample % size;
}

const trials = conditions.flatMap((condition) => Array.from({ length: condition.repetitions }, (_, index) => ({
  conditionId: condition.conditionId,
  design: condition.design,
  checkpoint: condition.checkpoint,
  repetition: index + 1,
})));
for (let index = trials.length - 1; index > 0; index -= 1) {
  const other = uniformIndex(index + 1);
  [trials[index], trials[other]] = [trials[other]!, trials[index]!];
}
const schedule = {
  protocolDate: "2026-11-28",
  dataset: "final",
  seed,
  randomization: "uint32 LCG a=1664525 c=1013904223 m=2^32; rejection-sampled Fisher-Yates descending",
  payload: { counterId: 1, amount: 1 },
  conditions,
  trials: trials.map((trial, index) => ({ scheduledExecutionOrder: index + 1, ...trial })),
};
assert.equal(schedule.trials.length, 175);
const contents = JSON.stringify(schedule, null, 2) + "\n";
await mkdir("data/final", { recursive: true });
try {
  await writeFile("configs/final-execution-schedule.json", contents, { flag: "wx" });
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  assert.equal(await readFile("configs/final-execution-schedule.json", "utf8"), contents, "Existing schedule differs; review before creating a revision.");
}
for (const design of ["a", "b", "c"]) {
  const file = await open(`data/final/crash-recovery-design-${design}.jsonl`, "a");
  await file.close();
}
console.log(`Prepared schedule seed=${seed}, fault trials=160, controls=15, total=175. Final files opened in append mode.`);
