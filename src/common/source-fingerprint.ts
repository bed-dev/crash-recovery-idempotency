import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

async function filesUnder(root: string, relative: string): Promise<string[]> {
  const entries = await readdir(join(root, relative), { withFileTypes: true });
  const paths: string[] = [];
  for (const entry of entries) {
    const path = `${relative}/${entry.name}`;
    if (entry.isDirectory()) paths.push(...await filesUnder(root, path));
    else if (entry.isFile()) paths.push(path);
    else throw new Error(`Source freeze requires ordinary files and directories: ${path}`);
  }
  return paths;
}

export async function sourceManifest(root: string) {
  const paths = [
    ...await filesUnder(root, "src"),
    ...await filesUnder(root, "configs"),
    "schema.sql", "package.json", "package-lock.json", "tsconfig.json",
  ].sort();
  const fileHashes: Array<{ path: string; sha256: string }> = [];
  for (const path of paths) fileHashes.push({ path, sha256: sha256(await readFile(join(root, path))) });
  const manifest = fileHashes.map((file) => `${file.sha256}  ${file.path}\n`).join("");
  return { fileHashes, manifest, sourceFingerprint: sha256(manifest) };
}
