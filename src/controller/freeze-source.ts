import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { arch, cpus, hostname, platform, release, totalmem } from "node:os";
import { gzipSync } from "node:zlib";
import { sourceManifest, sha256 } from "../common/source-fingerprint.js";
import { testPool } from "../database/test-pool.js";
import { projectRoot } from "./experimental-server.js";
import { inspectExperimentalSchema } from "./database.js";

const root = projectRoot();
try {
  const source = await sourceManifest(root);
  const settings = await testPool.query(
    `SELECT current_database() AS database, current_setting('server_version') AS version,
       current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit,
       current_setting('default_transaction_isolation') AS isolation`,
  );
  const database = settings.rows[0];
  if (database.database !== "research_test" || database.fsync !== "on" || database.synchronous_commit !== "on") {
    throw new Error("Freeze requires research_test with fsync and synchronous_commit enabled.");
  }
  const command = (program: string, args: string[]) => execFileSync(program, args, { cwd: root, encoding: "utf8" }).trim();
  const gitStatus = command("git", ["status", "--porcelain=v1", "--untracked-files=all"]);
  const docker = JSON.parse(command("docker", ["inspect", "src-research-pg", "--format", '{{json .}}']));
  // Store only infrastructure details, excluding the container environment and credentials.
  const container = {
    name: "src-research-pg", imageId: docker.Image, startedAt: docker.State.StartedAt,
    running: docker.State.Running, portBindings: docker.HostConfig.PortBindings,
    mounts: docker.Mounts.map((mount: { Name: string; Destination: string }) => ({ name: mount.Name, destination: mount.Destination })),
  };
  const tar = execFileSync("tar", [
    "--format=ustar", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "--mode=0644",
    "-cf", "-", "--", ...source.fileHashes.map((file) => file.path),
  ], { cwd: root, maxBuffer: 20 * 1024 * 1024 });
  const archive = gzipSync(tar, { level: 9 });
  const protocolArtifacts: Array<{ path: string; sha256: string }> = [];
  for (const path of ["notes/final-experiment-protocol.md", "notes/final-analysis-plan.md", "notes/implementation-audit.md", "notes/pilot-audit-report.md", "notes/pilot-audit-manifest.json"]) {
    protocolArtifacts.push({ path, sha256: sha256(await readFile(path)) });
  }
  const freeze = {
    protocolDate: "2026-11-28", frozenAt: new Date().toISOString(),
    sourceFingerprint: source.sourceFingerprint,
    aggregateAlgorithm: "SHA-256 of UTF-8 sorted lines '<sha256>  <relative POSIX path>\\n'",
    fileHashes: source.fileHashes,
    nodeVersion: process.version, npmVersion: command("npm", ["--version"]),
    postgresVersion: database.version,
    postgresDurability: { fsync: database.fsync, synchronous_commit: database.synchronous_commit },
    transactionIsolation: database.isolation,
    databaseSchema: await inspectExperimentalSchema(testPool),
    machine: { hostname: hostname(), platform: platform(), release: release(), arch: arch(), cpuModel: cpus()[0]?.model, logicalCpus: cpus().length, totalMemoryBytes: totalmem() },
    container,
    gitWorkingTreeStatus: gitStatus,
    gitHead: "uncommitted",
    collectionStatus: "awaiting-user-review",
    finalCodeRevision: source.sourceFingerprint,
    archive: "notes/final-source-snapshot.tar.gz",
    archiveSha256: sha256(archive),
    protocolArtifacts,
  };
  // Exclusive creation prevents accidentally replacing an established freeze.
  await writeFile("notes/final-source-manifest.sha256", source.manifest, { flag: "wx" });
  await writeFile("notes/final-source-freeze.json", JSON.stringify(freeze, null, 2) + "\n", { flag: "wx" });
  await writeFile("notes/final-source-snapshot.tar.gz", archive, { flag: "wx" });
  console.log(JSON.stringify({ sourceFingerprint: source.sourceFingerprint, files: source.fileHashes.length, frozenAt: freeze.frozenAt }));
} finally {
  await testPool.end();
}
