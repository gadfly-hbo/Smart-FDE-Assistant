// SFDE-04 T01 operations part 2: workspace.backup, workspace.migrate.
import type { OperationContext, OperationResult } from "../core/types.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import {
  WORKSPACE_SCHEMA_VERSION, SFDE_DIR, IDENTITY_REL, DB_REL, type SqliteModule, WorkspaceIssueError,
  loadSqlite, runtimeMissingResult, requireBinding, requireOperationKey, resolveApprovedRoot,
  inspectWorkspaceState, ensureReadyState, resolveWithinRoot, ensureParentDirInsideRoot,
  openWorkspaceReadOnly, integrityCheck, computeLogicalSnapshot, applySchemaV1, issueResult,
  cleanupFileQuiet, newOpaqueId,
} from "./runtime.ts";
import { withWorkspaceLock, lookupReceipt, saveReceipt, withinWriteTransaction } from "./store.ts";
import { existsSync, lstatSync, copyFileSync, renameSync, statSync, chmodSync } from "node:fs";
import { join } from "node:path";

async function checkReplay(sqlite: SqliteModule, root: string, ctx: OperationContext): Promise<OperationResult | null> {
  return withinWriteTransaction(sqlite, root, (db) => lookupReceipt(db, ctx));
}

async function saveReceiptPost(sqlite: SqliteModule, root: string, ctx: OperationContext, result: OperationResult): Promise<void> {
  await withinWriteTransaction(sqlite, root, (db) => { saveReceipt(db, ctx, undefined, result); });
}

export async function runWorkspaceBackup(ctx: OperationContext): Promise<OperationResult> {
  const scope = "workspace.backup";
  let sqlite: SqliteModule;
  try { sqlite = await loadSqlite(); } catch { return runtimeMissingResult(scope); }
  try {
    const binding = requireBinding(ctx, "workspace.backup");
    requireOperationKey(ctx);
    const root = resolveApprovedRoot(binding, scope);
    const state = await inspectWorkspaceState(root, binding, sqlite);
    ensureReadyState(state, scope);
    return await withWorkspaceLock(root, scope, async () => {
      const replay = await checkReplay(sqlite, root, ctx);
      if (replay) return replay;
      const target = resolveWithinRoot(root, (ctx.request.input as { targetRef?: unknown }).targetRef, scope);
      if (target.rel === IDENTITY_REL || target.rel === DB_REL) {
        return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "备份目标不得覆盖身份文件或主库")] };
      }
      if (existsSync(target.abs)) {
        return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.TARGET_EXISTS, scope, "after_check", "备份目标已存在，拒绝覆盖")] };
      }
      let ro: any = null;
      let destDb: any = null;
      try {
        ro = await openWorkspaceReadOnly(sqlite, root);
        if (!integrityCheck(ro)) throw new WorkspaceIssueError("failed", ISSUE_CODES.STORAGE_CORRUPT, scope, "工作空间数据库完整性检查失败");
        const snap = computeLogicalSnapshot(ro);
        const schemaVersion = state.schemaVersion!;
        ensureParentDirInsideRoot(root, target.abs, scope);
        await sqlite.backup(ro, target.abs);
        destDb = new sqlite.DatabaseSync(target.abs);
        destDb.exec("PRAGMA journal_mode = DELETE");
        const upd = destDb.prepare("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)");
        upd.run("backup_source_snapshot", snap.digest);
        upd.run("backup_created_at", new Date().toISOString());
        destDb.close(); destDb = null;
        const verify = new sqlite.DatabaseSync(target.abs, { readOnly: true });
        const ok = integrityCheck(verify);
        const meta = new Map((verify.prepare("SELECT key, value FROM workspace_meta").all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
        verify.close();
        if (!ok || meta.get("workspace_id") !== state.workspaceId || meta.get("backup_source_snapshot") !== snap.digest) {
          cleanupFileQuiet(target.abs);
          throw new WorkspaceIssueError("failed", ISSUE_CODES.WRITE_FAILED, scope, "备份副本校验失败，未保留副本");
        }
        ro.close(); ro = null;
        const result: OperationResult = { status: "ok", data: { backupRef: target.rel, sourceSnapshot: snap.digest, schemaVersion, created: true }, issues: [] };
        await saveReceiptPost(sqlite, root, ctx, result);
        return result;
      } catch (err) {
        cleanupFileQuiet(target.abs);
        if (err instanceof WorkspaceIssueError) return issueResult(err);
        return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "制作工作空间备份失败")] };
      } finally {
        if (destDb) { try { destDb.close(); } catch {} }
        if (ro) { try { ro.close(); } catch {} }
      }
    });
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "制作工作空间备份失败")] };
  }
}

export async function runWorkspaceMigrate(ctx: OperationContext): Promise<OperationResult> {
  const scope = "workspace.migrate";
  let sqlite: SqliteModule;
  try { sqlite = await loadSqlite(); } catch { return runtimeMissingResult(scope); }
  let tempAbs: string | null = null;
  try {
    const binding = requireBinding(ctx, "workspace.migrate");
    requireOperationKey(ctx);
    const root = resolveApprovedRoot(binding, scope);
    const state = await inspectWorkspaceState(root, binding, sqlite);
    ensureReadyState(state, scope);
    return await withWorkspaceLock(root, scope, async () => {
      const replay = await checkReplay(sqlite, root, ctx);
      if (replay) return replay;
      const input = ctx.request.input as { backupRef?: unknown; sourceSnapshot?: unknown; targetVersion?: unknown };
      if (typeof input.targetVersion !== "number" || !Number.isInteger(input.targetVersion)) {
        return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "targetVersion 必须为正整数")] };
      }
      const targetVersion = input.targetVersion;
      const backupPath = resolveWithinRoot(root, input.backupRef, scope);
      if (!existsSync(backupPath.abs)) {
        return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.BACKUP_MISMATCH, scope, "after_check", "备份文件不存在")] };
      }
      const bst = lstatSync(backupPath.abs);
      if (!bst.isFile() || bst.isSymbolicLink()) {
        return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.BACKUP_MISMATCH, scope, "after_check", "备份路径不是普通文件")] };
      }
      let backupDb: any = null;
      let backupVersion: number | null = null;
      let backupMeta: Map<string, string>;
      try {
        backupDb = new sqlite.DatabaseSync(backupPath.abs, { readOnly: true });
        if (!integrityCheck(backupDb)) return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.BACKUP_MISMATCH, scope, "after_check", "备份完整性校验失败，保留原库")] };
        backupMeta = new Map((backupDb.prepare("SELECT key, value FROM workspace_meta").all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
        backupVersion = Number(backupMeta.get("schema_version"));
        if (backupMeta.get("workspace_id") !== state.workspaceId || backupMeta.get("enterprise_ref") !== state.enterpriseRef) {
          return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.BACKUP_MISMATCH, scope, "after_check", "备份身份与当前工作空间不一致，拒绝使用")] };
        }
        if (!Number.isInteger(backupVersion) || backupVersion! < 0 || backupVersion! > WORKSPACE_SCHEMA_VERSION || targetVersion < backupVersion! || targetVersion !== WORKSPACE_SCHEMA_VERSION) {
          return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SCHEMA_INCOMPATIBLE, scope, "after_check", "迁移版本不在当前工具兼容范围")] };
        }
        const sourceDb = await openWorkspaceReadOnly(sqlite, root);
        let currentSnap: string;
        try { currentSnap = computeLogicalSnapshot(sourceDb).digest; } finally { sourceDb.close(); }
        if (input.sourceSnapshot !== currentSnap) {
          return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SOURCE_CHANGED, scope, "after_check", "源工作空间已前进，与提供快照不一致，放弃过期副本")] };
        }
        const backupSnap = computeLogicalSnapshot(backupDb);
        if (backupSnap.digest !== input.sourceSnapshot) {
          return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SOURCE_CHANGED, scope, "after_check", "备份状态与提供的一致的源快照不一致，拒绝以过期或不一致的副本迁移")] };
        }
        const beforeStats = backupSnap.stats;
        backupDb.close(); backupDb = null;
        // Consistent copy, migrate on copy, verify, then check source has not advanced before switching.
        tempAbs = join(root, SFDE_DIR, `.migrate-tmp-${newOpaqueId("m")}.sqlite`);
        copyFileSync(backupPath.abs, tempAbs);
        chmodSync(tempAbs, 0o644);
        const tmp = new sqlite.DatabaseSync(tempAbs);
        let result: OperationResult | null = null;
        try {
          tmp.exec("PRAGMA journal_mode = DELETE");
          tmp.exec("BEGIN IMMEDIATE");
          if (backupVersion === 0 && targetVersion === 1) {
            applySchemaV1(tmp);
            tmp.prepare("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES ('schema_version', '1')").run();
          }
          const afterSnap = computeLogicalSnapshot(tmp);
          const afterStats = afterSnap.stats;
          const diagChecks: Array<Record<string, unknown>> = [];
          const integrity = integrityCheck(tmp);
          diagChecks.push({ id: "copy_integrity", status: integrity ? "ok" : "failed" });
          diagChecks.push({ id: "identity_match", status: "ok" });
          const countsPreserved = afterStats.entities === beforeStats.entities && afterStats.relations === beforeStats.relations && afterStats.manifests === beforeStats.manifests;
          const statePreserved = afterSnap.digest === backupSnap.digest;
          diagChecks.push({ id: "object_counts_preserved", status: countsPreserved ? "ok" : "failed", before: beforeStats, after: afterStats });
          diagChecks.push({ id: "migrated_state_preserved", status: statePreserved ? "ok" : "failed" });
          if (!integrity || !countsPreserved || !statePreserved) {
            tmp.exec("ROLLBACK");
            throw new WorkspaceIssueError("failed", ISSUE_CODES.WRITE_FAILED, scope, "迁移副本校验失败，保留原库不切换", { checks: diagChecks });
          }
          const checks = [
            { id: "backup_snapshot_matches_source", status: "ok" },
            { id: "copy_integrity", status: "ok" }, { id: "identity_match", status: "ok" },
            { id: "object_counts_preserved", status: "ok", before: beforeStats, after: beforeStats },
            { id: "migrated_state_preserved", status: "ok" },
            { id: "source_snapshot_rechecked", status: "ok" },
          ];
          result = { status: "ok", data: { previousVersion: backupVersion, schemaVersion: targetVersion, checks }, issues: [] };
          saveReceipt(tmp, ctx, undefined, result);
          tmp.exec("COMMIT");
        } finally { try { tmp.close(); } catch {} }
        const sourceDb2 = await openWorkspaceReadOnly(sqlite, root);
        let currentSnap2: string;
        try { currentSnap2 = computeLogicalSnapshot(sourceDb2).digest; } finally { sourceDb2.close(); }
        if (currentSnap2 !== input.sourceSnapshot) {
          throw new WorkspaceIssueError("blocked", ISSUE_CODES.SOURCE_CHANGED, scope, "迁移期间源库已前进，放弃副本保留原库");
        }
        const dbPath = join(root, DB_REL);
        renameSync(tempAbs, dbPath);
        tempAbs = null;
        return result!;
      } finally {
        if (backupDb) { try { backupDb.close(); } catch {} }
      }
    });
  } catch (err) {
    cleanupFileQuiet(tempAbs);
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "迁移失败，原库保持不变")] };
  }
}

export { statSync };
