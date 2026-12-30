// SFDE-04 shared workspace runtime: node:sqlite lazy loader, identity/state checks, safe paths, logical snapshots.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, accessSync, constants as fsConstants } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Issue, OperationContext, OperationResult, VerifiedBinding } from "../core/types.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import { bindingHasAction } from "../core/binding.ts";
import { satisfiesNodeRequirement } from "../core/package.ts";

export const WORKSPACE_SCHEMA_VERSION = 1;
export const WORKSPACE_LAYOUT_VERSION = 1;
export const SFDE_DIR = ".sfde";
export const IDENTITY_REL = `${SFDE_DIR}/workspace.json`;
export const DB_REL = `${SFDE_DIR}/workspace.sqlite`;
export const IDENTITY_FORMAT = "sfde-workspace-identity";
export const WORKSPACE_REQUIRED_NODE = ">=24.21.0";

export interface SqliteModule {
  DatabaseSync: new (path: string, opts?: { readOnly?: boolean; open?: boolean }) => any;
  backup: (source: any, destPath: string) => Promise<number>;
}

export const WORKSPACE_SQLITE_MESSAGE = "当前 Node.js 运行时不满足完整工作空间要求（需要 Node >=24.21.0，且内置 node:sqlite 具备 DatabaseSync 与 backup API）";

function runtimeMissingError(): Error & { code?: string; runtimeMissing?: boolean } {
  const err = new Error(WORKSPACE_SQLITE_MESSAGE) as Error & { code?: string; runtimeMissing?: boolean };
  err.code = ISSUE_CODES.RUNTIME_MISSING;
  err.runtimeMissing = true;
  return err;
}

let sqliteCache: SqliteModule | null = null;
// Test-only simulation hook for R06 capability-missing tests; never set by production code.
let sqliteSimulation: { version?: string; loadModule?: () => Promise<unknown> } | null = null;
export function setWorkspaceRuntimeSimulationForTests(sim: { version?: string; loadModule?: () => Promise<unknown> } | null): void {
  sqliteSimulation = sim;
}

export function sqliteModuleCapabilities(mod: unknown): { databaseSync: boolean; backup: boolean } {
  const m = mod as Partial<SqliteModule> | null | undefined;
  return { databaseSync: typeof m?.DatabaseSync === "function", backup: typeof m?.backup === "function" };
}

export async function probeSqliteCapabilities(): Promise<{ ok: boolean; node: string; required: string; databaseSync: boolean; backup: boolean }> {
  const version = process.versions.node;
  const versionOk = satisfiesNodeRequirement(version, WORKSPACE_REQUIRED_NODE);
  let caps = { databaseSync: false, backup: false };
  try {
    const mod = await import("node:sqlite");
    caps = sqliteModuleCapabilities(mod);
  } catch { /* module unavailable */ }
  return { ok: versionOk && caps.databaseSync && caps.backup, node: version, required: WORKSPACE_REQUIRED_NODE, ...caps };
}

export async function loadSqlite(): Promise<SqliteModule> {
  if (sqliteSimulation) {
    const version = sqliteSimulation.version ?? process.versions.node;
    if (!satisfiesNodeRequirement(version, WORKSPACE_REQUIRED_NODE)) throw runtimeMissingError();
    let mod: unknown;
    try { mod = sqliteSimulation.loadModule ? await sqliteSimulation.loadModule() : await import("node:sqlite"); } catch { throw runtimeMissingError(); }
    const caps = sqliteModuleCapabilities(mod);
    if (!caps.databaseSync || !caps.backup) throw runtimeMissingError();
    return mod as SqliteModule;
  }
  if (sqliteCache) return sqliteCache;
  if (!satisfiesNodeRequirement(process.versions.node, WORKSPACE_REQUIRED_NODE)) throw runtimeMissingError();
  try {
    const mod = (await import("node:sqlite")) as unknown as SqliteModule;
    const caps = sqliteModuleCapabilities(mod);
    if (!caps.databaseSync || !caps.backup) throw runtimeMissingError();
    sqliteCache = mod;
    return mod;
  } catch {
    throw runtimeMissingError();
  }
}

export function runtimeMissingResult(scope: string): OperationResult {
  return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.RUNTIME_MISSING, scope, "never", WORKSPACE_SQLITE_MESSAGE)] };
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function newOpaqueId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

export function isInsideRoot(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export class WorkspaceIssueError extends Error {
  status: "blocked" | "failed" | "partial";
  issue: Issue;
  data: unknown;
  get code(): string { return this.issue.code; }
  constructor(status: "blocked" | "failed" | "partial", code: string, scope: string, message: string, data: unknown = null) {
    super(message);
    this.status = status;
    this.issue = makeIssue(code, scope, "never", message);
    this.data = data;
  }
}

export function issueResult(err: WorkspaceIssueError): OperationResult {
  return { status: err.status, data: err.data, issues: [err.issue] };
}

export interface WorkspaceIdentityFile {
  format: typeof IDENTITY_FORMAT;
  formatVersion: 1;
  workspaceId: string;
  enterpriseRef: string;
  layoutVersion: number;
  createdAt: string;
}

/** Resolve a path relative to the approved workspace root, rejecting traversal, absolute paths and symlink components. */
export function resolveWithinRoot(rootReal: string, relRef: unknown, scope = "path"): { abs: string; rel: string } {
  if (typeof relRef !== "string" || relRef.trim().length === 0 || relRef.includes("\0")) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "路径参数为空或非法");
  }
  const norm = relRef.trim().replaceAll("\\", "/");
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "拒绝工作空间根之外的绝对路径");
  }
  const parts = norm.split("/").filter((s) => s.length > 0 && s !== ".");
  if (parts.length === 0 || parts.some((p) => p === "..")) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "路径越出当前获准工作空间范围");
  }
  // Walk existing components to reject symlink redirects before touching target.
  let cur = rootReal;
  for (const part of parts) {
    cur = join(cur, part);
    if (existsSync(cur)) {
      let st;
      try { st = lstatSync(cur); } catch { throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "路径无法安全检查"); }
      if (st.isSymbolicLink()) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "受保护路径不得经符号链接重定向");
      try {
        if (!isInsideRoot(rootReal, realpathSync(cur))) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "路径真实目标越出获准范围");
      } catch (e) {
        if (e instanceof WorkspaceIssueError) throw e;
        throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "路径无法安全解析");
      }
    }
  }
  if (!isInsideRoot(rootReal, cur)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "路径越出当前获准工作空间范围");
  return { abs: cur, rel: parts.join("/") };
}

export function requireBinding(ctx: OperationContext, action: string, expectedProjectScope?: string): VerifiedBinding {
  const b = ctx.binding;
  if (!b || typeof b !== "object") {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, ctx.operation.name, "缺少可信宿主授权上下文，无法执行企业范围操作");
  }
  if (typeof b.expiresAt !== "number" || b.expiresAt <= Date.now()) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, ctx.operation.name, "授权绑定已过期，请重新核验当前范围");
  }
  if (typeof b.enterpriseRef !== "string" || b.enterpriseRef.trim().length === 0) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, ctx.operation.name, "当前绑定缺少已核准的企业范围标识，拒绝企业工作空间操作");
  }
  if (!bindingHasAction(b, action)) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, ctx.operation.name, `当前绑定未包含所需动作权限 ${action}`);
  }
  if (expectedProjectScope !== undefined) {
    if (b.projectScope !== "*" && b.projectScope !== expectedProjectScope) {
      throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, ctx.operation.name, "请求的项目范围超出当前绑定范围，已拒绝");
    }
  }
  return b;
}

export function requireOperationKey(ctx: OperationContext, data: unknown = null): string {
  const k = ctx.request.operationKey;
  if (typeof k !== "string" || k.trim().length === 0) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, ctx.operation.name, "写入操作必须提供 operationKey 用于幂等重放", data);
  }
  return k;
}

export function resolveApprovedRoot(binding: VerifiedBinding, scope: string): string {
  const roots = Array.isArray(binding.allowedRoots) ? binding.allowedRoots.filter((r) => typeof r === "string" && r.length > 0) : [];
  if (roots.length === 0) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "当前绑定未提供获准的企业工作空间根目录");
  }
  const root = resolve(roots[0]);
  if (!existsSync(root)) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "获准工作空间根目录不存在");
  }
  let st;
  try { st = lstatSync(root); } catch { throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "获准工作空间根目录无法检查"); }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "获准工作空间根目录必须为真实目录");
  }
  const real = realpathSync(root);
  if (!allowedRootsContainReal(binding, real)) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "工作空间根目录与绑定允许范围不一致");
  }
  return real;
}

function allowedRootsContainReal(binding: VerifiedBinding, rootReal: string): boolean {
  const roots = Array.isArray(binding.allowedRoots) ? binding.allowedRoots : [];
  return roots.some((r) => {
    if (typeof r !== "string" || r.length === 0) return false;
    try {
      const rr = existsSync(r) ? realpathSync(r) : resolve(r);
      return rr === rootReal;
    } catch {
      return false;
    }
  });
}

export interface IdentityReadResult {
  state: "uninitialized" | "partial_layout" | "identity_file_invalid" | "enterprise_mismatch" | "identity_mismatch" | "schema_incompatible" | "db_corrupt" | "ready";
  layoutVersion: number | null;
  schemaVersion: number | null;
  writable: boolean;
  workspaceId?: string;
  enterpriseRef?: string;
  limitations: string[];
}

export function validateIdentityShape(raw: unknown): WorkspaceIdentityFile | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.format !== IDENTITY_FORMAT || o.formatVersion !== 1) return null;
  if (typeof o.workspaceId !== "string" || o.workspaceId.length === 0) return null;
  if (typeof o.enterpriseRef !== "string" || o.enterpriseRef.length === 0) return null;
  if (typeof o.layoutVersion !== "number" || !Number.isInteger(o.layoutVersion) || o.layoutVersion <= 0) return null;
  return o as unknown as WorkspaceIdentityFile;
}

export async function inspectWorkspaceState(rootReal: string, binding: VerifiedBinding, sqlite: SqliteModule): Promise<IdentityReadResult> {
  const sfdeDir = join(rootReal, SFDE_DIR);
  if (!existsSync(sfdeDir)) {
    let writable = false;
    try { accessSync(rootReal, fsConstants.W_OK); writable = true; } catch { writable = false; }
    return { state: "uninitialized", layoutVersion: null, schemaVersion: null, writable, limitations: ["not_initialized"] };
  }
  let dirSt;
  try { dirSt = lstatSync(sfdeDir); } catch { return { state: "partial_layout", layoutVersion: null, schemaVersion: null, writable: false, limitations: ["sfde_dir_unreadable"] }; }
  if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return { state: "partial_layout", layoutVersion: null, schemaVersion: null, writable: false, limitations: ["sfde_dir_invalid"] };
  const idPath = join(rootReal, IDENTITY_REL);
  const dbPath = join(rootReal, DB_REL);
  if (!existsSync(idPath) || !existsSync(dbPath)) {
    return { state: "partial_layout", layoutVersion: null, schemaVersion: null, writable: false, limitations: [!existsSync(idPath) ? "identity_file_missing" : "workspace_db_missing"] };
  }
  let identity: WorkspaceIdentityFile | null = null;
  try {
    const idSt = lstatSync(idPath);
    if (idSt.isSymbolicLink() || !idSt.isFile()) return { state: "identity_file_invalid", layoutVersion: null, schemaVersion: null, writable: false, limitations: ["identity_file_not_regular"] };
    identity = validateIdentityShape(JSON.parse(readFileSync(idPath, "utf8")));
  } catch {
    identity = null;
  }
  if (!identity) return { state: "identity_file_invalid", layoutVersion: null, schemaVersion: null, writable: false, limitations: ["identity_file_invalid"] };
  if (identity.enterpriseRef !== binding.enterpriseRef) {
    return { state: "enterprise_mismatch", layoutVersion: null, schemaVersion: null, writable: false, limitations: ["scope_reconfirmation_required"] };
  }
  const dbSt = lstatSync(dbPath);
  if (dbSt.isSymbolicLink() || !dbSt.isFile()) return { state: "db_corrupt", layoutVersion: identity.layoutVersion, schemaVersion: null, writable: false, limitations: ["workspace_db_not_regular"] };
  let db: any = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const metaRows = db.prepare("SELECT key, value FROM workspace_meta").all() as Array<{ key: string; value: string }>;
    const meta = new Map(metaRows.map((r) => [r.key, r.value]));
    const schemaVersion = Number(meta.get("schema_version"));
    const dbWorkspaceId = meta.get("workspace_id");
    const dbEnterprise = meta.get("enterprise_ref");
    if (!Number.isInteger(schemaVersion) || schemaVersion <= 0 || !dbWorkspaceId || !dbEnterprise) {
      return { state: "db_corrupt", layoutVersion: identity.layoutVersion, schemaVersion: null, writable: false, limitations: ["workspace_meta_incomplete"] };
    }
    if (dbWorkspaceId !== identity.workspaceId || dbEnterprise !== identity.enterpriseRef) {
      return { state: "identity_mismatch", layoutVersion: null, schemaVersion: null, writable: false, limitations: ["scope_reconfirmation_required"] };
    }
    if (schemaVersion > WORKSPACE_SCHEMA_VERSION) {
      return { state: "schema_incompatible", layoutVersion: identity.layoutVersion, schemaVersion, writable: false, limitations: ["schema_newer_than_tool"] };
    }
    if (schemaVersion < WORKSPACE_SCHEMA_VERSION) {
      // Older schema: read-only inspection allowed, writes require migration first.
      return { state: "schema_incompatible", layoutVersion: identity.layoutVersion, schemaVersion, writable: false, limitations: ["schema_older_requires_migration"] };
    }
    let writable = true;
    try { accessSync(dbPath, fsConstants.W_OK); accessSync(sfdeDir, fsConstants.W_OK); } catch { writable = false; }
    return { state: "ready", layoutVersion: identity.layoutVersion, schemaVersion, writable, workspaceId: identity.workspaceId, enterpriseRef: identity.enterpriseRef, limitations: [] };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) throw err;
    return { state: "db_corrupt", layoutVersion: identity.layoutVersion, schemaVersion: null, writable: false, limitations: ["db_open_or_integrity_failed"] };
  } finally {
    if (db) { try { db.close(); } catch {} }
  }
}

export function ensureReadyState(state: IdentityReadResult, scope: string, opts: { allowUninitialized?: boolean } = {}): IdentityReadResult {
  if (state.state === "ready") return state;
  if (state.state === "uninitialized" && opts.allowUninitialized) return state;
  if (state.state === "enterprise_mismatch" || state.state === "identity_mismatch") {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "当前授权与工作空间身份不匹配，已停止并需重新确认范围");
  }
  if (state.state === "schema_incompatible") {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCHEMA_INCOMPATIBLE, scope, "工作空间 Schema 版本不在当前工具兼容范围，拒绝不安全写入", { schemaVersion: state.schemaVersion, limitations: state.limitations });
  }
  if (state.state === "db_corrupt" || state.state === "identity_file_invalid" || state.state === "partial_layout") {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.IDENTITY_CONFLICT, scope, "工作空间结构或身份不完整/不一致，拒绝继续操作", { limitations: state.limitations });
  }
  throw new WorkspaceIssueError("blocked", ISSUE_CODES.IDENTITY_CONFLICT, scope, "工作空间尚未初始化或身份未确认");
}

export const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS workspace_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  project_scope TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  current_revision INTEGER NOT NULL,
  source_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(type, project_scope, entity_key)
);
CREATE TABLE IF NOT EXISTS entity_revisions (
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  replacement_ref TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (id, revision)
);
CREATE TABLE IF NOT EXISTS relations (
  relation_id TEXT PRIMARY KEY,
  project_scope TEXT NOT NULL,
  from_type TEXT NOT NULL,
  from_id TEXT NOT NULL,
  from_revision INTEGER NOT NULL,
  to_type TEXT NOT NULL,
  to_id TEXT NOT NULL,
  to_revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  basis_ref TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(project_scope, from_type, from_id, from_revision, kind, to_type, to_id, to_revision, basis_ref)
);
CREATE TABLE IF NOT EXISTS operation_receipts (
  scope_key TEXT PRIMARY KEY,
  operation TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS handoff_manifests (
  manifest_id TEXT PRIMARY KEY,
  project_scope TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export function applySchemaV1(db: any): void {
  db.exec(SCHEMA_V1_SQL);
}

export interface LogicalSnapshotStats {
  entities: number;
  relations: number;
  manifests: number;
}

/** Logical business-state snapshot (excludes operation_receipts and volatile metadata) used for sourceSnapshot checks. */
export function computeLogicalSnapshot(db: any): { digest: string; stats: LogicalSnapshotStats } {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((t) => t.name));
  const meta = tables.has("workspace_meta")
    ? (db.prepare("SELECT key, value FROM workspace_meta WHERE key IN ('workspace_id','enterprise_ref','layout_version') ORDER BY key").all() as Array<{ key: string; value: string }>)
    : [];
  const entities = tables.has("entities") ? db.prepare("SELECT id, type, project_scope, entity_key, current_revision, source_ref FROM entities ORDER BY id").all() : [];
  const revisions = tables.has("entity_revisions") ? db.prepare("SELECT id, revision, payload_json, replacement_ref, reason FROM entity_revisions ORDER BY id, revision").all() : [];
  const relations = tables.has("relations") ? db.prepare("SELECT relation_id, project_scope, from_type, from_id, from_revision, to_type, to_id, to_revision, kind, basis_ref FROM relations ORDER BY relation_id").all() : [];
  const manifests = tables.has("handoff_manifests") ? db.prepare("SELECT manifest_id, project_scope, manifest_json FROM handoff_manifests ORDER BY manifest_id").all() : [];
  const digest = sha256Hex(stableStringify({ meta, entities, revisions, relations, manifests }));
  return { digest, stats: { entities: entities.length, relations: relations.length, manifests: manifests.length } };
}

export function ensureParentDirInsideRoot(rootReal: string, targetAbs: string, scope: string): void {
  const parent = dirname(targetAbs);
  const rel = relative(rootReal, parent);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "目标父目录越出获准范围");
  mkdirSync(parent, { recursive: true, mode: 0o755 });
  const real = realpathSync(parent);
  if (!isInsideRoot(rootReal, real)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "目标父目录真实位置越出获准范围");
}

export async function openWorkspaceReadOnly(sqlite: SqliteModule, rootReal: string): Promise<any> {
  const dbPath = join(rootReal, DB_REL);
  if (!existsSync(dbPath)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.IDENTITY_CONFLICT, "workspace", "工作空间尚未初始化");
  return new sqlite.DatabaseSync(dbPath, { readOnly: true });
}

export function integrityCheck(db: any): boolean {
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    const first = rows[0] ? Object.values(rows[0])[0] : null;
    return String(first).toLowerCase() === "ok";
  } catch {
    return false;
  }
}

export function cleanupFileQuiet(path: string | null): void {
  if (!path) return;
  try { rmSync(path, { force: true }); } catch {}
}

export interface EnterpriseRootContext {
  binding: VerifiedBinding;
  root: string;
  state: IdentityReadResult;
  sqlite: SqliteModule;
}

/**
 * Unified enterprise scope verification shared by build and workspace entry points (R02):
 * trusted binding + expiry + action + project + real allowed root + identity file vs DB identity consistency.
 * Independent non-FDE directories (no .sfde) are permitted only when allowIndependentDir=true.
 */
export async function openEnterpriseRootForOp(ctx: OperationContext, action: string, opts: { projectScope?: string; allowIndependentDir?: boolean } = {}): Promise<EnterpriseRootContext> {
  const scope = ctx.operation.name;
  const binding = requireBinding(ctx, action, opts.projectScope);
  const root = resolveApprovedRoot(binding, scope);
  let sqlite: SqliteModule;
  try { sqlite = await loadSqlite(); } catch { throw new WorkspaceIssueError("blocked", ISSUE_CODES.RUNTIME_MISSING, scope, WORKSPACE_SQLITE_MESSAGE); }
  const state = await inspectWorkspaceState(root, binding, sqlite);
  if (state.state === "enterprise_mismatch" || state.state === "identity_mismatch") {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "当前授权与工作空间身份不匹配，已拒绝访问");
  }
  if (state.state === "partial_layout" || state.state === "identity_file_invalid" || state.state === "db_corrupt") {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.IDENTITY_CONFLICT, scope, "工作空间身份或结构不完整/不一致，拒绝不安全操作");
  }
  if (state.state === "schema_incompatible") {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCHEMA_INCOMPATIBLE, scope, "工作空间库 Schema 版本不在当前工具兼容范围，拒绝操作");
  }
  if (state.state === "uninitialized" && opts.allowIndependentDir !== true) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.IDENTITY_CONFLICT, scope, "工作空间尚未初始化");
  }
  return { binding, root, state, sqlite };
}
