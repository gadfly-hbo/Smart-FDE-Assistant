// B03-2C cold-start guard: pack only when the minimal package is missing or does not reflect the current R05 source.
// Never re-pack an already fresh package, so parallel test files reading build/packages are not interrupted.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../helpers/util.ts";

export const packageRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
const lockDir = join(repoRoot, "build/b03-2c");
const lockPath = join(lockDir, ".pack-minimal.lock");
const STALE_MS = 180_000;
const WAIT_MS = 180_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function packageFresh(): boolean {
  try {
    if (!existsSync(join(packageRoot, ".mcp.json"))) return false;
    const r05RepoSha = createHash("sha256").update(readFileSync(join(repoRoot, "references/practice/r05-knowledge-units.md"))).digest("hex");
    const manifest = JSON.parse(readFileSync(join(packageRoot, "references/sources/manifest.json"), "utf8"));
    const entry = manifest.sources.find((s: { sourceId: string }) => s.sourceId === "sfde-b03-r05-v1");
    if (!entry || entry.originalSha256 !== r05RepoSha) return false;
    const fragRepoSha = createHash("sha256").update(readFileSync(join(repoRoot, "references/fragments/r05-knowledge-units.md"))).digest("hex");
    const fragManifest = JSON.parse(readFileSync(join(packageRoot, "references/fragments/manifest.json"), "utf8"));
    const fragEntry = fragManifest.fragments.find((f: { fragmentId: string }) => f.fragmentId === "frag-r05-knowledge-units");
    if (!fragEntry || fragEntry.contentSha256 !== fragRepoSha || fragEntry.sourceSha256 !== entry.distributedSha256) return false;
    if (!existsSync(join(packageRoot, "references/fragments/r05-knowledge-units.md"))) return false;
    const topics = JSON.parse(readFileSync(join(packageRoot, "references/navigation/topics.json"), "utf8"));
    if (!topics.topics.some((t: { topicId: string }) => t.topicId === "topic-r05-knowledge")) return false;
    return readFileSync(join(packageRoot, "references/sources/sfde-b03-r05-v1.md"), "utf8").length > 0;
  } catch {
    return false;
  }
}

export function ensureMinimalPackage(): string {
  if (packageFresh()) return packageRoot;
  mkdirSync(lockDir, { recursive: true });
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    let fd: number;
    try {
      fd = openSync(lockPath, "wx");
    } catch {
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > STALE_MS) rmSync(lockPath, { force: true });
      } catch {
        // released meanwhile
      }
      if (Date.now() > deadline) throw new Error(`PACK_LOCK_TIMEOUT: ${lockPath}`);
      sleepSync(100);
      continue;
    }
    try {
      if (!packageFresh()) execFileSync(process.execPath, [join(repoRoot, "scripts/pack-minimal.mjs")], { stdio: "pipe" });
      if (!packageFresh()) throw new Error("PACKED_PACKAGE_NOT_FRESH_FOR_R05");
      return packageRoot;
    } finally {
      closeSync(fd);
      rmSync(lockPath, { force: true });
    }
  }
}
