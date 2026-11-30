import { checkpoint } from "./checkpoint.js";

await checkpoint("after_effect_commit", "checkpoint-test-request");
if (process.send) process.send({ type: "passed" }, () => process.exit(0));
