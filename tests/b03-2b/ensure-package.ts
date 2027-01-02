// B03-2B package guard: never test against a stale package. Uses the candidate digest
// from scripts/build.mjs to decide whether the current inputs have already been packed.
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../helpers/util.ts";
import { computeCandidateDigest } from "../../scripts/build.mjs";

export const packageRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
// Share the b03-2a lock so concurrent test files never pack/clean the same output tree at once.
const lockDir = join(repoRoot, "build/b03-2a");
const lockPath = join(lockDir, ".pack-minimal.lock");
const STALE_MS = 180_000;
const WAIT_MS = 180_000;

function currentDigestPrefix(): string {
  return computeCandidateDigest(repoRoot).digest.slice(0, 16);
}

function freshEnough(): boolean {
  try {
    if (!existsSync(join(packageRoot, ".mcp.json"))) return false;
    const rel = JSON.parse(readFileSync(join(packageRoot, "release/release-record.json"), "utf8"));
    return typeof rel.sourceRevision === "string" && rel.sourceRevision.endsWith(`candidate.${currentDigestPrefix()}`);
  } catch {
    return false;
  }
}

export function ensureMinimalPackage(): string {
  if (freshEnough() && !existsSync(lockPath)) return packageRoot;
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
      if (freshEnough()) return packageRoot;
      if (Date.now() > deadline) throw new Error(`PACK_LOCK_TIMEOUT: ${lockPath}`);
      sleepSync(100);
      continue;
    }
    try {
      if (!freshEnough()) {
        execFileSync(process.execPath, [join(repoRoot, "scripts/pack-minimal.mjs")], { stdio: "pipe" });
      }
      return packageRoot;
    } finally {
      closeSync(fd);
      rmSync(lockPath, { force: true });
    }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
