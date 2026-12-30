// SFDE-04 T01 operation part 3: workspace.restore (protected target snapshot, backup identity check, unresolved listing).
import type { OperationContext, OperationResult } from "../core/types.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import {
  WORKSPACE_SCHEMA_VERSION, SFDE_DIR, IDENTITY_REL, DB_REL, type SqliteModule, WorkspaceIssueError,
  loadSqlite, runtimeMissingResult, requireBinding, requireOperationKey, resolveApprovedRoot,
  resolveWithinRoot, openWorkspaceReadOnly, integrityCheck, computeLogicalSnapshot, issueResult,
  cleanupFileQuiet, newOpaqueId, validateIdentityShape,
} from "./runtime.ts";
import { withWorkspaceLock, lookupReceipt, saveReceipt, withinWriteTransaction } from "./store.ts";
import { existsSync, lstatSync, readFileSync, copyFileSync, renameSync, chmodSync } from "node:fs";
import { join } from "node:path";

function collectKeys(db: any): { entities: Map<string, string>; revisions: Map<string, string>; relations: Set<string>; manifests: Set<string> } {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((t) => t.name));
  const entities = new Map<string, string>();
  const revisions = new Map<string, string>();
  const relations = new Set<string>();
  const manifests = new Set<string>();
  if (tables.has("entities")) for (const r of db.prepare("SELECT id, type, current_revision FROM entities").all() as Array<{ id: string; type: string; current_revision: number }>) entities.set(r.id, `${r.type}:${r.current_revision}`);
  if (tables.has("entity_revisions")) for (const r of db.prepare("SELECT id, revision FROM entity_revisions").all() as Array<{ id: string; revision: number }>) revisions.set(`${r.id}@${r.revision}`, "rev");
  if (tables.has("relations")) for (const r of db.prepare("SELECT relation_id FROM relations").all() as Array<{ relation_id: string }>) relations.add(r.relation_id);
  if (tables.has("handoff_manifests")) for (const r of db.prepare("SELECT manifest_id FROM handoff_manifests").all() as Array<{ manifest_id: string }>) manifests.add(r.manifest_id);
  return { entities, revisions, relations, manifests };
}

function diffUnresolved(current: ReturnType<typeof collectKeys> | null, backup: ReturnType<typeof collectKeys>): Array<Record<string, unknown>> {
  if (!current) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const [id, meta] of current.entities) {
    const [type, rev] = meta.split(":");
    if (!backup.entities.has(id)) out.push({ kind: "entity", type, id, revision: Number(rev), reason: "present_in_target_only_not_in_backup" });
    else {
      const backupRev = Number(backup.entities.get(id)!.split(":")[1]);
      if (Number(rev) > backupRev) out.push({ kind: "entity_revision", type, id, revision: Number(rev), reason: "unique_revision_not_in_backup" });
    }
  }
  for (const [key] of current.revisions) {
    if (!backup.revisions.has(key)) {
      const [id, rev] = key.split("@");
      const type = current.entities.get(id)?.split(":")[0] ?? "Unknown";
      if (!out.some((o) => o.kind === "entity_revision" && o.id === id && o.revision === Number(rev))) {
        out.push({ kind: "entity_revision", type, id, revision: Number(rev), reason: "unique_revision_not_in_backup" });
      }
    }
  }
  for (const rid of current.relations) if (!backup.relations.has(rid)) out.push({ kind: "relation", id: rid, reason: "present_in_target_only_not_in_backup" });
  for (const mid of current.manifests) if (!backup.manifests.has(mid)) out.push({ kind: "manifest", id: mid, reason: "present_in_target_only_not_in_backup" });
  return out;
}

export async function runWorkspaceRestore(ctx: OperationContext): Promise<OperationResult> {
  const scope = "workspace.restore";
  let sqlite: SqliteModule;
  try { sqlite = await loadSqlite(); } catch { return runtimeMissingResult(scope); }
  let tempAbs: string | null = null;
  try {
    const binding = requireBinding(ctx, "workspace.restore");
    requireOperationKey(ctx);
    const root = resolveApprovedRoot(binding, scope);
    const input = ctx.request.input as { backupRef?: unknown; targetRef?: unknown; sourceSnapshot?: unknown };
    const target = resolveWithinRoot(root, input.targetRef, scope);
    if (target.rel !== DB_REL) {
      return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "恢复目标必须为当前工作空间数据库路径")] };
    }
    const idPath = join(root, IDENTITY_REL);
    if (!existsSync(idPath)) {
      return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.IDENTITY_CONFLICT, scope, "after_check", "工作空间尚未初始化身份，拒绝恢复")] };
    }
    const idSt = lstatSync(idPath);
    if (!idSt.isFile() || idSt.isSymbolicLink()) return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.IDENTITY_CONFLICT, scope, "after_check", "身份文件无效")] };
    let identity;
    try { identity = validateIdentityShape(JSON.parse(readFileSync(idPath, "utf8"))); } catch { identity = null; }
    if (!identity) return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.IDENTITY_CONFLICT, scope, "after_check", "身份文件无法解析")] };
    if (identity.enterpriseRef !== binding.enterpriseRef) {
      return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SCOPE_DENIED, scope, "after_check", "当前授权与企业工作空间身份不匹配，已拒绝并需重新确认范围")] };
    }
    return await withWorkspaceLock(root, scope, async () => {
      const dbPath = join(root, DB_REL);
      const targetExists = existsSync(dbPath);
      if (targetExists) {
        const replay = await withinWriteTransaction(sqlite, root, (db) => lookupReceipt(db, ctx));
        if (replay) return replay;
      }
      const backupPath = resolveWithinRoot(root, input.backupRef, scope);
      if (!existsSync(backupPath.abs)) {
        return {
          status: "blocked",
          data: { schemaVersion: null, checks: [], unresolved: [{ kind: "workspace_records", reason: "backup_missing_cannot_restore_database_records", note: "仅有散落原件无法恢复库内独有记录" }] },
          issues: [makeIssue(ISSUE_CODES.BACKUP_MISMATCH, scope, "after_check", "备份文件不存在，无法恢复库内记录")],
        };
      }
      const bst = lstatSync(backupPath.abs);
      if (!bst.isFile() || bst.isSymbolicLink()) {
        return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.BACKUP_MISMATCH, scope, "after_check", "备份路径不是普通文件")] };
      }
      let backupDb: any = null;
      let backupVersion: number | null = null;
      let backupStats: ReturnType<typeof computeLogicalSnapshot>["digest"];
      let unresolved: Array<Record<string, unknown>> = [];
      let targetSnap = "absent";
      try {
        backupDb = new sqlite.DatabaseSync(backupPath.abs, { readOnly: true });
        if (!integrityCheck(backupDb)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.BACKUP_MISMATCH, scope, "备份完整性校验失败，已保护原库");
        const meta = new Map((backupDb.prepare("SELECT key, value FROM workspace_meta").all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
        backupVersion = Number(meta.get("schema_version"));
        if (meta.get("workspace_id") !== identity.workspaceId || meta.get("enterprise_ref") !== identity.enterpriseRef) {
          throw new WorkspaceIssueError("blocked", ISSUE_CODES.BACKUP_MISMATCH, scope, "备份身份与当前企业工作空间不一致，已拒绝并保护原库");
        }
        if (!Number.isInteger(backupVersion) || backupVersion !== WORKSPACE_SCHEMA_VERSION) {
          throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCHEMA_INCOMPATIBLE, scope, "备份 Schema 版本与当前工具兼容范围不一致，已保护原库");
        }
        backupStats = computeLogicalSnapshot(backupDb).digest;
        const backupKeys = collectKeys(backupDb);
        let currentDb: any = null;
        try {
          if (targetExists) {
            currentDb = new sqlite.DatabaseSync(dbPath, { readOnly: true });
            if (!integrityCheck(currentDb)) {
              // Corrupt target: snapshot cannot be proven; refuse to overwrite without explicit snapshot match.
              targetSnap = "corrupt_target";
            } else {
              targetSnap = computeLogicalSnapshot(currentDb).digest;
              unresolved = diffUnresolved(collectKeys(currentDb), backupKeys);
            }
          }
        } finally { if (currentDb) { try { currentDb.close(); } catch {} } }
        if (!targetExists && input.sourceSnapshot !== "absent") {
          throw new WorkspaceIssueError("blocked", ISSUE_CODES.SOURCE_CHANGED, scope, "目标为空时必须显式提供 sourceSnapshot=absent");
        }
        if (targetExists && targetSnap !== input.sourceSnapshot) {
          throw new WorkspaceIssueError("blocked", ISSUE_CODES.SOURCE_CHANGED, scope, "目标工作空间当前状态与提供快照不一致，已保护原库不覆盖");
        }
      } finally {
        if (backupDb) { try { backupDb.close(); } catch {} }
      }
      // Restore via verified temp copy then atomic rename; errors leave original untouched.
      tempAbs = join(root, SFDE_DIR, `.restore-tmp-${newOpaqueId("r")}.sqlite`);
      copyFileSync(backupPath.abs, tempAbs);
      chmodSync(tempAbs, 0o644);
      const checks = [
        { id: "backup_integrity", status: "ok" }, { id: "identity_match", status: "ok" },
        { id: "target_snapshot_match", status: "ok" }, { id: "restored_verified", status: "ok" },
      ];
      const result: OperationResult = {
        status: unresolved.length > 0 ? "partial" : "ok",
        data: { schemaVersion: backupVersion, checks, unresolved },
        issues: unresolved.length > 0
          ? [makeIssue(ISSUE_CODES.EVIDENCE_INCOMPLETE, scope, "after_check", "恢复已完成，但原目标存在备份未包含的独有记录，已列于 unresolved 不可恢复")]
          : [],
      };
      // Verify and stamp receipt on the temp copy BEFORE atomic rename; any failure leaves original workspace untouched.
      const tmp = new sqlite.DatabaseSync(tempAbs);
      let tmpOk = false;
      try {
        if (!integrityCheck(tmp)) throw new WorkspaceIssueError("failed", ISSUE_CODES.BACKUP_MISMATCH, scope, "恢复副本校验失败，原工作空间未改动");
        const tmpSnap = computeLogicalSnapshot(tmp).digest;
        if (tmpSnap !== backupStats) throw new WorkspaceIssueError("failed", ISSUE_CODES.BACKUP_MISMATCH, scope, "恢复副本内容与备份不一致，原工作空间未改动");
        tmp.exec("BEGIN IMMEDIATE");
        saveReceipt(tmp, ctx, undefined, result);
        tmp.exec("COMMIT");
        tmpOk = integrityCheck(tmp);
      } finally { try { tmp.close(); } catch {} }
      if (!tmpOk) {
        cleanupFileQuiet(tempAbs);
        return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.BACKUP_MISMATCH, scope, "after_check", "恢复副本校验失败，原工作空间未改动")] };
      }
      // Final pre-rename recheck: target must still match the approved source snapshot.
      if (targetExists) {
        let currentDb: any = null;
        let currentSnap = "corrupt_target";
        try {
          currentDb = new sqlite.DatabaseSync(dbPath, { readOnly: true });
          if (integrityCheck(currentDb)) currentSnap = computeLogicalSnapshot(currentDb).digest;
        } catch { currentSnap = "corrupt_target"; } finally { if (currentDb) { try { currentDb.close(); } catch {} } }
        if (currentSnap !== input.sourceSnapshot) {
          cleanupFileQuiet(tempAbs);
          tempAbs = null;
          return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SOURCE_CHANGED, scope, "after_check", "恢复切换前目标状态再次变化，已放弃恢复并保留当前库")] };
        }
      } else if (existsSync(dbPath)) {
        cleanupFileQuiet(tempAbs);
        tempAbs = null;
        return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SOURCE_CHANGED, scope, "after_check", "恢复切换前目标库突然出现，已拒绝覆盖")] };
      }
      renameSync(tempAbs, dbPath);
      tempAbs = null;
      return result;
    });
  } catch (err) {
    cleanupFileQuiet(tempAbs);
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "恢复失败，原工作空间保持不变")] };
  }
}
