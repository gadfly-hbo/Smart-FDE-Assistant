// SFDE-04 store helpers: operation receipts (idempotency), cross-process workspace locks, bounded transactions.
import type { OperationContext, OperationResult } from "../core/types.ts";
import { ISSUE_CODES } from "../core/errors.ts";
import {
  type SqliteModule, WorkspaceIssueError, stableStringify, sha256Hex, resolveApprovedRoot,
} from "./runtime.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function requestDigestOf(ctx: OperationContext): string {
  const env = ctx.request.expectedRevision ?? null;
  return sha256Hex(stableStringify({ input: ctx.request.input, expectedRevision: env }));
}

export function receiptScopeKey(operation: string, projectScope: string | undefined, operationKey: string): string {
  return `${operation}\u0000${projectScope ?? ""}\u0000${operationKey}`;
}

export function lookupReceipt(db: any, ctx: OperationContext, projectScope?: string): OperationResult | null {
  const opKey = ctx.request.operationKey;
  if (typeof opKey !== "string" || opKey.length === 0) return null;
  const key = receiptScopeKey(ctx.operation.name, projectScope, opKey);
  let row: { request_digest: string; response_json: string } | undefined;
  try {
    row = db.prepare("SELECT request_digest, response_json FROM operation_receipts WHERE scope_key = ?").get(key) as { request_digest: string; response_json: string } | undefined;
  } catch {
    return null;
  }
  if (!row) return null;
  const digest = requestDigestOf(ctx);
  if (row.request_digest !== digest) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.REVISION_CONFLICT, ctx.operation.name, "同一操作键对应不同的请求内容，拒绝覆盖原记录");
  }
  const stored = JSON.parse(row.response_json) as OperationResult;
  if (stored && stored.data && typeof stored.data === "object") {
    const dataObj = stored.data as Record<string, unknown>;
    if (dataObj.created === true) stored.data = { ...dataObj, created: false };
    if (Array.isArray(dataObj.items)) {
      const replayItems = (dataObj.items as Array<Record<string, unknown>>).map((it) => it && typeof it === "object" && it.created === true ? { ...it, created: false } : it);
      stored.data = { ...(stored.data as Record<string, unknown>), items: replayItems };
    }
  }
  return stored;
}

export function saveReceipt(db: any, ctx: OperationContext, projectScope: string | undefined, result: OperationResult): void {
  const opKey = ctx.request.operationKey;
  if (typeof opKey !== "string" || opKey.length === 0) return;
  const key = receiptScopeKey(ctx.operation.name, projectScope, opKey);
  db.prepare("INSERT INTO operation_receipts (scope_key, operation, request_digest, response_json, created_at) VALUES (?, ?, ?, ?, ?)").run(
    key, ctx.operation.name, requestDigestOf(ctx), JSON.stringify(result), new Date().toISOString(),
  );
}

export interface WorkspaceLockHandle { release(): void; }

/** Lock file lives directly inside workspace root so uninitialized roots can be locked before `.sfde` exists. */
export const WORKSPACE_LOCK_REL = ".sfde-workspace.lock";

const lockAls = new AsyncLocalStorage<{ rootReal: string }>();
const manualHeldLocks = new Map<string, { depth: number; token: string; releaseFile: () => void }>();

function lockFilePath(rootReal: string): string { return join(rootReal, WORKSPACE_LOCK_REL); }

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function unlinkIfToken(lockPath: string, token: string): void {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    if (parsed && parsed.token === token) unlinkSync(lockPath);
  } catch {}
}

function lockNeedsReclaim(lockPath: string, staleMs: number): boolean {
  try {
    const st = statSync(lockPath);
    const age = Date.now() - st.mtimeMs;
    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = JSON.parse(readFileSync(lockPath, "utf8"));
      if (raw && typeof raw === "object") parsed = raw as Record<string, unknown>;
    } catch {}
    const ownerPid = typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) ? parsed.pid : null;
    if (ownerPid !== null) return !processAlive(ownerPid);
    return age > staleMs;
  } catch {
    return false;
  }
}

function reclaimDeadLock(lockPath: string, staleMs: number): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  let fd: number;
  try { fd = openSync(reclaimPath, "wx", 0o600); } catch {
    try { if (Date.now() - statSync(reclaimPath).mtimeMs > staleMs) unlinkSync(reclaimPath); } catch {}
    return false;
  }
  try {
    let parsed: Record<string, unknown> | null = null;
    let st;
    try {
      st = statSync(lockPath);
      try {
        const raw = JSON.parse(readFileSync(lockPath, "utf8"));
        if (raw && typeof raw === "object") parsed = raw as Record<string, unknown>;
      } catch {}
    } catch { return false; }
    const ownerPid = typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) ? parsed.pid : null;
    const age = Date.now() - st.mtimeMs;
    const dead = ownerPid !== null && !processAlive(ownerPid);
    const unreadableStale = ownerPid === null && age > staleMs;
    if (dead || unreadableStale) {
      try { unlinkSync(lockPath); } catch {}
      return true;
    }
    return false;
  } finally {
    try { closeSync(fd); } catch {}
    try { unlinkSync(reclaimPath); } catch {}
  }
}

async function acquireFileLockOnly(rootReal: string, scope: string, opts: { timeoutMs?: number; staleMs?: number } = {}): Promise<{ token: string; release: () => void }> {
  if (!existsSync(rootReal)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "工作空间根目录不存在");
  const lockPath = lockFilePath(rootReal);
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const staleMs = opts.staleMs ?? 60000;
  const started = Date.now();
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() })); } finally { closeSync(fd); }
      let released = false;
      return { token, release() { if (!released) { released = true; unlinkIfToken(lockPath, token); } } };
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
        throw new WorkspaceIssueError("failed", ISSUE_CODES.WRITE_FAILED, scope, "无法获取工作空间写入锁");
      }
      if (lockNeedsReclaim(lockPath, staleMs)) {
        const reclaimed = reclaimDeadLock(lockPath, staleMs);
        if (reclaimed && !existsSync(lockPath)) continue;
        if (!reclaimed) await new Promise((r) => setTimeout(r, 10));
      }
      if (!existsSync(lockPath)) continue;
      if (Date.now() - started > timeoutMs) {
        throw new WorkspaceIssueError("failed", ISSUE_CODES.WRITE_FAILED, scope, "工作空间写入锁等待超时，请重试");
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 5 + Math.floor(Math.random() * 10)));
    }
  }
}

/**
 * Operation-scoped lock using AsyncLocalStorage for true nested reentrancy ONLY.
 * Independent concurrent operations in the same process do not share an ALS scope and therefore
 * serialize on the cross-process lock file (avoids S24 false reentrancy).
 */
export interface CommitBoundaryCheckInfo {
  db?: any;
  stage?: string;
  workspaceId?: string;
}

export interface CommitBoundaryHooks {
  check: (info?: CommitBoundaryCheckInfo) => void;
  markCommitted?: () => void;
}

const commitBoundaryAls = new AsyncLocalStorage<CommitBoundaryHooks>();

/** Bind an authorization/commit guard to the current async operation chain (e.g. MCP adapter -> C04 -> transaction). */
export function runWithCommitBoundary<T>(hooks: CommitBoundaryHooks, fn: () => Promise<T> | T): Promise<T> {
  return commitBoundaryAls.run(hooks, async () => fn());
}

/** Invoke the active commit-boundary guard (if any) at an explicit lifecycle boundary inside the current async chain. */
export function runCommitBoundaryCheck(stage?: string, extra?: { workspaceId?: string }): void {
  commitBoundaryAls.getStore()?.check({ stage, ...(extra ?? {}) });
}

export function runCommitBoundaryMarkCommitted(): void {
  commitBoundaryAls.getStore()?.markCommitted?.();
}

export async function withWorkspaceLock<T>(rootReal: string, scope: string, fn: () => Promise<T> | T, opts: { timeoutMs?: number; staleMs?: number } = {}): Promise<T> {
  const current = lockAls.getStore();
  if (current && current.rootReal === rootReal) {
    commitBoundaryAls.getStore()?.check({ stage: "lock_acquired" });
    return fn();
  }
  const handle = await acquireFileLockOnly(rootReal, scope, opts);
  try {
    commitBoundaryAls.getStore()?.check({ stage: "lock_acquired" });
    return await lockAls.run({ rootReal }, fn);
  } finally {
    handle.release();
  }
}

/** Manual lock handle API retained for host/test probes; reentrant only for explicit handle nesting. */
export async function acquireWorkspaceLock(rootReal: string, scope: string, opts: { timeoutMs?: number; staleMs?: number } = {}): Promise<WorkspaceLockHandle> {
  const existing = manualHeldLocks.get(rootReal);
  if (existing) {
    existing.depth += 1;
    return { release() { releaseManualLock(rootReal); } };
  }
  const file = await acquireFileLockOnly(rootReal, scope, opts);
  const entry = { depth: 1, token: file.token, releaseFile: file.release };
  manualHeldLocks.set(rootReal, entry);
  return { release() { releaseManualLock(rootReal); } };
}

function releaseManualLock(rootReal: string): void {
  const held = manualHeldLocks.get(rootReal);
  if (!held) return;
  held.depth -= 1;
  if (held.depth > 0) return;
  manualHeldLocks.delete(rootReal);
  held.releaseFile();
}

export async function withinWriteTransaction<T>(sqlite: SqliteModule, rootReal: string, fn: (db: any) => Promise<T> | T): Promise<T> {
  return withWorkspaceLock(rootReal, "workspace.write", async () => {
    const dbPath = `${rootReal}/.sfde/workspace.sqlite`;
    if (!existsSync(dbPath)) {
      throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, "workspace", "工作空间数据库文件不存在或已消失，拒绝新建空库并终止写入");
    }
    const db = new sqlite.DatabaseSync(dbPath);
    let began = false;
    try {
      const cg = commitBoundaryAls.getStore();
      cg?.check({ db, stage: "db_opened" });
      db.exec("PRAGMA busy_timeout = 8000");
      db.exec("BEGIN IMMEDIATE");
      began = true;
      cg?.check({ db, stage: "tx_begun" });
      const out = await fn(db);
      cg?.check({ db, stage: "before_commit" });
      db.exec("COMMIT");
      began = false;
      cg?.markCommitted?.();
      return out;
    } catch (err) {
      if (began) { try { db.exec("ROLLBACK"); } catch {} }
      throw err;
    } finally {
      try { db.close(); } catch {}
    }
  });
}

export function resolveRootForBinding(binding: Parameters<typeof resolveApprovedRoot>[0], scope: string): string {
  return resolveApprovedRoot(binding, scope);
}
