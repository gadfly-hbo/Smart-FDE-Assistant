import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../helpers/util.ts";

export const packageRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
const lockDir = join(repoRoot, "build/b03-2a");
const lockPath = join(lockDir, ".pack-minimal.lock");
const STALE_MS = 180_000;
const WAIT_MS = 180_000;

// Serialise cold-start packs across parallel test processes with a lock in the
// git-ignored build/b03-2a/ directory. The holder packs once; waiters reuse it.
export function ensureMinimalPackage(): string {
  const ready = (): boolean => existsSync(join(packageRoot, ".mcp.json")) && !existsSync(lockPath);
  if (ready()) return packageRoot;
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
      if (ready()) return packageRoot;
      if (Date.now() > deadline) throw new Error(`PACK_LOCK_TIMEOUT: ${lockPath}`);
      sleepSync(100);
      continue;
    }
    try {
      if (!existsSync(join(packageRoot, ".mcp.json"))) {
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
