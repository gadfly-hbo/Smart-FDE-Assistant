// SFDE-04 T01 operations part 1: workspace.inspect, workspace.init, workspace.doctor.
import type { OperationContext, OperationResult } from "../core/types.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import {
  WORKSPACE_SCHEMA_VERSION, WORKSPACE_LAYOUT_VERSION, SFDE_DIR, IDENTITY_REL, DB_REL, IDENTITY_FORMAT,
  type SqliteModule, type WorkspaceIdentityFile, WorkspaceIssueError, loadSqlite, runtimeMissingResult,
  requireBinding, requireOperationKey, resolveApprovedRoot, inspectWorkspaceState, ensureReadyState,
  validateIdentityShape, newOpaqueId, SCHEMA_V1_SQL, applySchemaV1, integrityCheck, issueResult,
  openWorkspaceReadOnly, sha256Hex, cleanupFileQuiet, type IdentityReadResult,
} from "./runtime.ts";
import { withWorkspaceLock, runCommitBoundaryCheck, runCommitBoundaryMarkCommitted } from "./store.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, linkSync, unlinkSync, rmdirSync, accessSync, constants as fsConstants } from "node:fs";
import { join } from "node:path";

export async function runWorkspaceInspect(ctx: OperationContext): Promise<OperationResult> {
  const scope = "workspace.inspect";
  let sqlite: SqliteModule;
  try { sqlite = await loadSqlite(); } catch { return runtimeMissingResult(scope); }
  try {
    const binding = requireBinding(ctx, "workspace.read");
    const root = resolveApprovedRoot(binding, scope);
    const state = await inspectWorkspaceState(root, binding, sqlite);
    if (state.state === "enterprise_mismatch" || state.state === "identity_mismatch") {
      // AC01: mismatch must not reveal historical names, paths, counts or IDs.
      return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SCOPE_DENIED, scope, "after_check", "当前授权与工作空间身份不匹配，已拒绝访问并需重新确认范围")] };
    }
    if (state.state === "db_corrupt" || state.state === "identity_file_invalid" || state.state === "partial_layout") {
      return {
        status: "blocked",
        data: { identityMatch: false, readable: false, writable: false, layoutVersion: null, schemaVersion: null, limitations: state.limitations },
        issues: [makeIssue(ISSUE_CODES.IDENTITY_CONFLICT, scope, "after_check", "工作空间身份或结构不完整，需重新确认范围")],
      };
    }
    if (state.state === "uninitialized") {
      return {
        status: "ok",
        data: { identityMatch: true, readable: true, writable: state.writable, layoutVersion: null, schemaVersion: null, initialized: false, limitations: ["not_initialized"] },
        issues: [],
      };
    }
    if (state.state === "schema_incompatible") {
      return {
        status: "ok",
        data: { identityMatch: true, readable: true, writable: false, layoutVersion: state.layoutVersion, schemaVersion: state.schemaVersion, initialized: true, limitations: state.limitations },
        issues: [],
      };
    }
    return {
      status: "ok",
      data: { identityMatch: true, readable: true, writable: state.writable, layoutVersion: state.layoutVersion, schemaVersion: state.schemaVersion, initialized: true, limitations: state.limitations },
      issues: [],
    };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.STORAGE_CORRUPT, scope, "after_check", "工作空间只读检查失败")] };
  }
}

// Test-only deterministic fault hook for R01 failure-cleanup ownership verification.
let initFaultHook: ((stage: string) => void) | null = null;
export function setWorkspaceInitFaultHookForTests(hook: ((stage: string) => void) | null): void {
  initFaultHook = hook;
}

function isOwnIdentityFile(idPath: string, workspaceId: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(idPath, "utf8"));
    return Boolean(raw && raw.workspaceId === workspaceId);
  } catch { return false; }
}

export async function runWorkspaceInit(ctx: OperationContext): Promise<OperationResult> {
  const scope = "workspace.init";
  let sqlite: SqliteModule;
  try { sqlite = await loadSqlite(); } catch { return runtimeMissingResult(scope); }
  try {
    const binding = requireBinding(ctx, "workspace.write");
    const layoutVersion = (ctx.request.input as { layoutVersion?: unknown }).layoutVersion;
    if (layoutVersion !== WORKSPACE_LAYOUT_VERSION) {
      return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SCHEMA_INCOMPATIBLE, scope, "never", `不支持的布局版本 ${String(layoutVersion)}，当前支持 ${WORKSPACE_LAYOUT_VERSION}`)] };
    }
    const root = resolveApprovedRoot(binding, scope);
    return await withWorkspaceLock(root, scope, async () => {
      const state = await inspectWorkspaceState(root, binding, sqlite);
      if (state.state === "ready") {
        requireOperationKey(ctx);
        if (state.layoutVersion !== layoutVersion) {
          return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.IDENTITY_CONFLICT, scope, "after_check", "已存在工作空间的布局版本与本次初始化不一致")] };
        }
        runCommitBoundaryCheck("init_before_idempotent_result", { workspaceId: state.workspaceId });
        runCommitBoundaryMarkCommitted();
        return { status: "ok", data: { workspaceId: state.workspaceId, schemaVersion: state.schemaVersion, created: false }, issues: [] };
      }
      if (state.state === "enterprise_mismatch" || state.state === "identity_mismatch") {
        return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SCOPE_DENIED, scope, "after_check", "当前授权与已有工作空间身份不匹配，已拒绝并需重新确认范围")] };
      }
      if (state.state === "schema_incompatible") {
        return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SCHEMA_INCOMPATIBLE, scope, "after_check", "存在更高或更低版本的工作空间库，拒绝以初始化覆盖")] };
      }
      if (state.state !== "uninitialized") {
        return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.IDENTITY_CONFLICT, scope, "after_check", "工作空间目录或身份文件不完整/不一致，拒绝重复初始化")] };
      }
      requireOperationKey(ctx);
      const sfdeDir = join(root, SFDE_DIR);
      const idPath = join(root, IDENTITY_REL);
      const dbPath = join(root, DB_REL);
      const sfdeExistedBefore = existsSync(sfdeDir);
      const workspaceId = newOpaqueId("ws");
      const tmpDb = join(sfdeDir, `.init-db-${workspaceId}.sqlite`);
      const tmpId = join(sfdeDir, `.init-id-${workspaceId}.json`);
      let idPublishedByUs = false;
      let dbPublishedByUs = false;
      try {
        const createdAt = new Date().toISOString();
        const identity: WorkspaceIdentityFile = { format: IDENTITY_FORMAT, formatVersion: 1, workspaceId, enterpriseRef: binding.enterpriseRef!, layoutVersion, createdAt };
        mkdirSync(sfdeDir, { recursive: true, mode: 0o755 });
        const tmp = new sqlite.DatabaseSync(tmpDb);
        try {
          tmp.exec("PRAGMA journal_mode = DELETE");
          tmp.exec(SCHEMA_V1_SQL);
          const ins = tmp.prepare("INSERT INTO workspace_meta (key, value) VALUES (?, ?)");
          ins.run("format_version", "1");
          ins.run("workspace_id", workspaceId);
          ins.run("enterprise_ref", identity.enterpriseRef);
          ins.run("schema_version", String(WORKSPACE_SCHEMA_VERSION));
          ins.run("layout_version", String(layoutVersion));
          ins.run("created_at", createdAt);
        } finally { tmp.close(); }
        const verify = new sqlite.DatabaseSync(tmpDb, { readOnly: true });
        const tmpOk = integrityCheck(verify);
        verify.close();
        if (!tmpOk) throw new Error("init_temp_db_integrity_failed");
        writeFileSync(tmpId, `${JSON.stringify(identity, null, 2)}\n`, { flag: "wx", mode: 0o644 });
        initFaultHook?.("after_temp_db");
        // Atomic exclusive publish: link fails EEXIST rather than overwriting any concurrent identity file.
        runCommitBoundaryCheck("init_before_identity_publish");
        linkSync(tmpId, idPath);
        unlinkSync(tmpId);
        idPublishedByUs = true;
        initFaultHook?.("after_identity_publish");
        runCommitBoundaryCheck("init_before_db_publish", { workspaceId });
        if (existsSync(dbPath)) throw new Error("workspace_db_appeared_during_init");
        renameSync(tmpDb, dbPath);
        dbPublishedByUs = true;
        runCommitBoundaryMarkCommitted();
        return { status: "ok", data: { workspaceId, schemaVersion: WORKSPACE_SCHEMA_VERSION, created: true }, issues: [] };
      } catch (err) {
        cleanupFileQuiet(tmpDb);
        cleanupFileQuiet(tmpId);
        // Ownership-scoped cleanup: never delete resources belonging to another request or user.
        try { if (dbPublishedByUs && existsSync(dbPath)) rmSync(dbPath, { force: true }); } catch {}
        try {
          if (idPublishedByUs && existsSync(idPath) && isOwnIdentityFile(idPath, workspaceId)) rmSync(idPath, { force: true });
        } catch {}
        if (!sfdeExistedBefore && existsSync(sfdeDir)) {
          // Non-recursive: only remove .sfde if still empty (never removes user/concurrent files).
          try { rmdirSync(sfdeDir); } catch {}
        }
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "EEXIST") {
          return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.IDENTITY_CONFLICT, scope, "after_check", "并发请求已创建身份文件，本次未覆盖")] };
        }
        return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "初始化工作空间失败，本次自建临时资源已清理")] };
      }
    });
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "初始化工作空间失败")] };
  }
}

export async function runWorkspaceDoctor(ctx: OperationContext): Promise<OperationResult> {
  const scope = "workspace.doctor";
  let sqlite: SqliteModule;
  try { sqlite = await loadSqlite(); } catch { return runtimeMissingResult(scope); }
  try {
    const binding = requireBinding(ctx, "workspace.read");
    const root = resolveApprovedRoot(binding, scope);
    const state = await inspectWorkspaceState(root, binding, sqlite);
    const checks: Array<{ id: string; status: string }> = [{ id: "runtime_sqlite", status: "ok" }];
    if (state.state === "uninitialized") {
      checks.push({ id: "identity_file", status: "missing" }, { id: "workspace_db", status: "missing" });
      return { status: "ok", data: { checks, schemaVersion: null, limitations: ["not_initialized"] }, issues: [] };
    }
    if (state.state === "enterprise_mismatch" || state.state === "identity_mismatch") {
      return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SCOPE_DENIED, scope, "after_check", "当前授权与工作空间身份不匹配，拒绝继续并需重新确认范围")] };
    }
    if (state.state === "schema_incompatible") {
      const compatible = state.limitations.includes("schema_older_requires_migration");
      checks.push({ id: "identity_file", status: "ok" }, { id: "schema_compatible", status: compatible ? "needs_migration" : "failed" });
      if (!compatible) {
        return { status: "blocked", data: { checks, schemaVersion: state.schemaVersion, limitations: state.limitations }, issues: [makeIssue(ISSUE_CODES.SCHEMA_INCOMPATIBLE, scope, "after_check", "工作空间库版本高于当前工具兼容范围，拒绝不安全读写")] };
      }
      // Older schema readable for inspection; report incompatible for write usage with same exception code semantics.
      return { status: "blocked", data: { checks, schemaVersion: state.schemaVersion, limitations: state.limitations }, issues: [makeIssue(ISSUE_CODES.SCHEMA_INCOMPATIBLE, scope, "after_check", "工作空间库版本较旧，需先经授权迁移")] };
    }
    if (state.state === "db_corrupt" || state.state === "identity_file_invalid" || state.state === "partial_layout") {
      return { status: "failed", data: { checks: [...checks, { id: "layout", status: "failed" }], schemaVersion: null, limitations: state.limitations }, issues: [makeIssue(ISSUE_CODES.IDENTITY_CONFLICT, scope, "after_check", "工作空间身份或结构不完整")] };
    }
    let integrityOk = false;
    let db: any = null;
    try {
      db = await openWorkspaceReadOnly(sqlite, root);
      integrityOk = integrityCheck(db);
    } finally { if (db) { try { db.close(); } catch {} } }
    checks.push({ id: "identity_file", status: "ok" }, { id: "identity_db_match", status: "ok" }, { id: "schema_compatible", status: "ok" }, { id: "db_integrity", status: integrityOk ? "ok" : "failed" });
    if (!integrityOk) {
      return { status: "failed", data: { checks, schemaVersion: state.schemaVersion, limitations: ["db_integrity_failed"] }, issues: [makeIssue(ISSUE_CODES.STORAGE_CORRUPT, scope, "after_check", "工作空间数据库完整性检查未通过")] };
    }
    return { status: "ok", data: { checks, schemaVersion: state.schemaVersion, limitations: [] }, issues: [] };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.STORAGE_CORRUPT, scope, "after_check", "工作空间检查失败")] };
  }
}
