// B03-1C-01 shared cold-start guard. The two test files and record-evidence.mjs all need the
// minimal Qoder package under build/ and used to call pack-minimal.mjs independently when it
// was absent. `node --test` runs test files in parallel processes, so on a cold worktree two
// packs raced on ensureCleanDir (one process removed the directory the other was writing) and
// one failed with OUTPUT_WRITE_FAILED / ENOENT. A lock file inside the git-ignored
// build/b03-1c-01/ serialises them: the holder packs once, waiters reuse the result.
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../helpers/util.ts";

export const qoderPkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
const lockDir = join(repoRoot, "build/b03-1c-01");
const lockPath = join(lockDir, ".pack-minimal.lock");
const STALE_MS = 180_000;
const WAIT_MS = 180_000;

/** Returns the package root, packing it at most once per cold start across parallel processes. */
export function ensureMinimalPackage(): string {
  const ready = (): boolean => existsSync(join(qoderPkgRoot, ".mcp.json")) && !existsSync(lockPath);
  if (ready()) return qoderPkgRoot;
  mkdirSync(lockDir, { recursive: true });
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    let fd: number;
    try {
      fd = openSync(lockPath, "wx");
    } catch {
      // Another process holds the lock. A lock older than STALE_MS belongs to a crashed holder.
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > STALE_MS) rmSync(lockPath, { force: true });
      } catch {
        // released meanwhile
      }
      if (ready()) return qoderPkgRoot;
      if (Date.now() > deadline) throw new Error(`PACK_LOCK_TIMEOUT: ${lockPath}`);
      sleepSync(100);
      continue;
    }
    try {
      if (!existsSync(join(qoderPkgRoot, ".mcp.json"))) {
        execFileSync(process.execPath, [join(repoRoot, "scripts/pack-minimal.mjs")], { stdio: "pipe" });
      }
      return qoderPkgRoot;
    } finally {
      closeSync(fd);
      rmSync(lockPath, { force: true });
    }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
