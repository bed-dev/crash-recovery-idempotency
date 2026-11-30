import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { sourceManifest, sha256 } from "../common/source-fingerprint.js";
import { projectRoot } from "./experimental-server.js";

const freeze = JSON.parse(await readFile("notes/final-source-freeze.json", "utf8"));
const current = await sourceManifest(projectRoot());
assert.equal(current.sourceFingerprint, freeze.sourceFingerprint, "Experimental source changed since freeze.");
assert.deepEqual(current.fileHashes, freeze.fileHashes);
assert.equal(await readFile("notes/final-source-manifest.sha256", "utf8"), current.manifest);
assert.equal(sha256(await readFile(freeze.archive)), freeze.archiveSha256);
for (const artifact of freeze.protocolArtifacts) {
  assert.equal(sha256(await readFile(artifact.path)), artifact.sha256, `Frozen review document changed: ${artifact.path}`);
}
console.log(`Verified ${current.fileHashes.length} source files. SHA-256 ${current.sourceFingerprint}`);
