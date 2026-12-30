// SFDE-05 shared helpers for T02/T06 operations over the SFDE-04 unique controlled store.
import type { OperationContext, OperationResult, VerifiedBinding } from "../core/types.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import {
  type SqliteModule, WorkspaceIssueError, loadSqlite, runtimeMissingResult, requireBinding, requireOperationKey,
  resolveApprovedRoot, inspectWorkspaceState, ensureReadyState, openWorkspaceReadOnly, stableStringify,
  sha256Hex, newOpaqueId, issueResult, type IdentityReadResult,
} from "../workspace/runtime.ts";
import { lookupReceipt, saveReceipt, withinWriteTransaction } from "../workspace/store.ts";

export const OBJECT_TYPES = ["Resource", "Verification", "Handover", "Experience"] as const;
export const ENTITY_TYPES = ["Task", "Artifact", "Resource", "Verification", "Handover", "Experience"] as const;

export interface OpenedWorkspace {
  sqlite: SqliteModule;
  binding: VerifiedBinding;
  root: string;
  state: IdentityReadResult;
}

export async function openOpWorkspace(ctx: OperationContext, action: string, projectScope?: string): Promise<OpenedWorkspace | OperationResult> {
  let sqlite: SqliteModule;
  try { sqlite = await loadSqlite(); } catch { return runtimeMissingResult(ctx.operation.name); }
  try {
    const binding = requireBinding(ctx, action, projectScope);
    const root = resolveApprovedRoot(binding, ctx.operation.name);
    const state = await inspectWorkspaceState(root, binding, sqlite);
    ensureReadyState(state, ctx.operation.name);
    return { sqlite, binding, root, state };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.STORAGE_CORRUPT, ctx.operation.name, "after_check", "工作空间状态检查失败")] };
  }
}

export function isOpened(x: unknown): x is OpenedWorkspace {
  return Boolean(x && typeof x === "object" && (x as OpenedWorkspace).sqlite && (x as OpenedWorkspace).root);
}

export function scopeDenied(ctx: OperationContext, message = "请求的项目范围超出当前绑定范围，已拒绝"): OperationResult {
  return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SCOPE_DENIED, ctx.operation.name, "after_check", message)] };
}

export function projectAllowed(binding: VerifiedBinding, projectScope: string): boolean {
  return binding.projectScope === "*" || binding.projectScope === projectScope;
}

export interface EntityRow {
  id: string;
  type: string;
  project_scope: string;
  entity_key: string;
  current_revision: number;
  source_ref: string | null;
  created_at: string;
  updated_at: string;
}

export function getEntityById(db: any, id: string): EntityRow | undefined {
  return db.prepare("SELECT * FROM entities WHERE id = ?").get(id) as EntityRow | undefined;
}

export function getEntityByKey(db: any, type: string, projectScope: string, entityKey: string): EntityRow | undefined {
  return db.prepare("SELECT * FROM entities WHERE type = ? AND project_scope = ? AND entity_key = ?").get(type, projectScope, entityKey) as EntityRow | undefined;
}

export function getRevisionPayload(db: any, id: string, revision: number): { payload: Record<string, unknown>; replacement_ref: string | null; reason: string | null } | null {
  const row = db.prepare("SELECT payload_json, replacement_ref, reason FROM entity_revisions WHERE id = ? AND revision = ?").get(id, revision) as { payload_json: string; replacement_ref: string | null; reason: string | null } | undefined;
  if (!row) return null;
  try { return { payload: JSON.parse(row.payload_json), replacement_ref: row.replacement_ref, reason: row.reason }; } catch { return null; }
}

export function payloadDigest(payload: unknown): string {
  return sha256Hex(stableStringify(payload));
}

export function insertEntity(db: any, type: string, projectScope: string, entityKey: string, sourceRef: string, payload: Record<string, unknown>, prefix: string): string {
  const id = newOpaqueId(prefix);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO entities (id, type, project_scope, entity_key, current_revision, source_ref, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)").run(id, type, projectScope, entityKey, sourceRef, now, now);
  db.prepare("INSERT INTO entity_revisions (id, revision, payload_json, replacement_ref, reason, created_at) VALUES (?, 1, ?, NULL, 'initial', ?)").run(id, JSON.stringify(payload), now);
  return id;
}

function searchFields(type: string, payload: Record<string, unknown>): string[] {
  if (type === "Task") return [String(payload.taskKey ?? ""), String(payload.purpose ?? ""), String(payload.sourceRef ?? "")];
  if (type === "Artifact") return [String(payload.artifactKey ?? ""), String(payload.batch ?? ""), String(payload.purpose ?? ""), String(payload.sourceRef ?? "")];
  return [String(payload.objectKey ?? ""), String(payload.sourceRef ?? ""), stableStringify(payload.attributes ?? {})];
}

export async function findEntities(ctx: OperationContext, type: "Task" | "Artifact"): Promise<OperationResult> {
  const scope = ctx.operation.name;
  const input = ctx.request.input as { projectScope?: unknown; query?: unknown; cursor?: unknown };
  const projectScope = typeof input.projectScope === "string" ? input.projectScope : "";
  if (!projectScope) return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "projectScope 必填")] };
  if (typeof input.query !== "string") return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "query 必填")] };
  const opened = await openOpWorkspace(ctx, "workspace.read", projectScope);
  if (!isOpened(opened)) return opened as OperationResult;
  const { sqlite, binding, root } = opened;
  if (!projectAllowed(binding, projectScope)) return scopeDenied(ctx);
  let offset = 0;
  if (input.cursor !== undefined && input.cursor !== null && input.cursor !== "") {
    const n = Number(input.cursor);
    if (!Number.isInteger(n) || n < 0) return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "cursor 无效")] };
    offset = n;
  }
  const pageSize = 50;
  let db: any = null;
  try {
    db = await openWorkspaceReadOnly(sqlite, root);
    const rows = db.prepare("SELECT * FROM entities WHERE type = ? AND project_scope = ? ORDER BY entity_key, id").all(type, projectScope) as EntityRow[];
    const q = input.query.trim().toLowerCase();
    const matched: Array<Record<string, unknown>> = [];
    for (const e of rows) {
      const rp = getRevisionPayload(db, e.id, e.current_revision);
      if (!rp) continue;
      const hay = searchFields(type, rp.payload).join(" ").toLowerCase();
      if (q.length === 0 || hay.includes(q)) {
        if (type === "Task") matched.push({ taskId: e.id, taskKey: e.entity_key, purpose: rp.payload.purpose ?? null, sourceRef: rp.payload.sourceRef ?? null, revision: e.current_revision, createdAt: e.created_at, updatedAt: e.updated_at });
        else matched.push({ artifactId: e.id, artifactKey: e.entity_key, taskId: rp.payload.taskId ?? null, batch: rp.payload.batch ?? null, sourceRef: rp.payload.sourceRef ?? null, purpose: rp.payload.purpose ?? null, revision: e.current_revision, createdAt: e.created_at, updatedAt: e.updated_at });
      }
    }
    const items = matched.slice(offset, offset + pageSize);
    const nextCursor = offset + pageSize < matched.length ? String(offset + pageSize) : null;
    return { status: "ok", data: { items, nextCursor, coverage: { projectScope, matchedInScope: matched.length, returned: items.length, scopeOnly: true } }, issues: [] };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.STORAGE_CORRUPT, scope, "after_check", "查询失败")] };
  } finally { if (db) { try { db.close(); } catch {} } }
}

export async function registerTask(ctx: OperationContext): Promise<OperationResult> {
  const scope = "task.register";
  const input = ctx.request.input as { projectScope?: unknown; taskKey?: unknown; purpose?: unknown; sourceRef?: unknown };
  const projectScope = typeof input.projectScope === "string" ? input.projectScope : "";
  if (!projectScope || typeof input.taskKey !== "string" || !input.taskKey || typeof input.purpose !== "string" || typeof input.sourceRef !== "string") {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "task.register 参数不完整")] };
  }
  if (typeof ctx.request.operationKey !== "string" || !ctx.request.operationKey) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "写入操作必须提供 operationKey")] };
  }
  const opened = await openOpWorkspace(ctx, "workspace.write", projectScope);
  if (!isOpened(opened)) return opened as OperationResult;
  const { sqlite, binding, root } = opened;
  if (!projectAllowed(binding, projectScope)) return scopeDenied(ctx);
  try {
    return await withinWriteTransaction(sqlite, root, (db) => {
      const replay = lookupReceipt(db, ctx, projectScope);
      if (replay) return replay;
      const payload = { taskKey: input.taskKey, purpose: input.purpose, sourceRef: input.sourceRef, projectScope };
      const existing = getEntityByKey(db, "Task", projectScope, input.taskKey as string);
      if (existing) {
        const rp = getRevisionPayload(db, existing.id, existing.current_revision);
        const same = rp && stableStringify({ taskKey: payload.taskKey, purpose: payload.purpose, sourceRef: payload.sourceRef }) === stableStringify({ taskKey: rp.payload.taskKey, purpose: rp.payload.purpose, sourceRef: rp.payload.sourceRef });
        if (!same) throw new WorkspaceIssueError("blocked", ISSUE_CODES.REVISION_CONFLICT, scope, "相同业务键已存在且内容不一致，拒绝静默覆盖");
        const result: OperationResult = { status: "ok", data: { taskId: existing.id, revision: existing.current_revision, created: false }, issues: [] };
        saveReceipt(db, ctx, projectScope, result);
        return result;
      }
      const id = insertEntity(db, "Task", projectScope, input.taskKey as string, input.sourceRef, payload, "task");
      const result: OperationResult = { status: "ok", data: { taskId: id, revision: 1, created: true }, issues: [] };
      saveReceipt(db, ctx, projectScope, result);
      return result;
    });
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "登记任务失败")] };
  }
}

export async function registerArtifact(ctx: OperationContext): Promise<OperationResult> {
  const scope = "artifact.register";
  const input = ctx.request.input as { taskId?: unknown; artifactKey?: unknown; batch?: unknown; sourceRef?: unknown; purpose?: unknown };
  if (typeof input.taskId !== "string" || !input.taskId || typeof input.artifactKey !== "string" || !input.artifactKey || typeof input.batch !== "string" || typeof input.sourceRef !== "string" || typeof input.purpose !== "string") {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "artifact.register 参数不完整")] };
  }
  if (typeof ctx.request.operationKey !== "string" || !ctx.request.operationKey) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "写入操作必须提供 operationKey")] };
  }
  let sqlite: SqliteModule;
  try { sqlite = await loadSqlite(); } catch { return runtimeMissingResult(scope); }
  try {
    const binding = requireBinding(ctx, "workspace.write");
    const root = resolveApprovedRoot(binding, scope);
    const state = await inspectWorkspaceState(root, binding, sqlite);
    ensureReadyState(state, scope);
    return await withinWriteTransaction(sqlite, root, (db) => {
      const task = getEntityById(db, input.taskId as string);
      if (!task || task.type !== "Task") throw new WorkspaceIssueError("blocked", ISSUE_CODES.ENDPOINT_UNKNOWN, scope, "关联任务不存在");
      if (!projectAllowed(binding, task.project_scope)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "关联任务超出当前绑定项目范围");
      const projectScope = task.project_scope;
      const replay = lookupReceipt(db, ctx, projectScope);
      if (replay) return replay;
      const payload = { taskId: task.id, artifactKey: input.artifactKey, batch: input.batch, sourceRef: input.sourceRef, purpose: input.purpose, projectScope };
      const existing = getEntityByKey(db, "Artifact", projectScope, input.artifactKey as string);
      if (existing) {
        const rp = getRevisionPayload(db, existing.id, existing.current_revision);
        const same = rp && stableStringify({ taskId: payload.taskId, artifactKey: payload.artifactKey, batch: payload.batch, sourceRef: payload.sourceRef, purpose: payload.purpose })
          === stableStringify({ taskId: rp.payload.taskId, artifactKey: rp.payload.artifactKey, batch: rp.payload.batch, sourceRef: rp.payload.sourceRef, purpose: rp.payload.purpose });
        if (!same) throw new WorkspaceIssueError("blocked", ISSUE_CODES.REVISION_CONFLICT, scope, "相同成果逻辑键已存在且内容不一致，拒绝覆盖");
        const result: OperationResult = { status: "ok", data: { artifactId: existing.id, revision: existing.current_revision, created: false }, issues: [] };
        saveReceipt(db, ctx, projectScope, result);
        return result;
      }
      const id = insertEntity(db, "Artifact", projectScope, input.artifactKey as string, input.sourceRef, payload, "art");
      const result: OperationResult = { status: "ok", data: { artifactId: id, revision: 1, created: true }, issues: [] };
      saveReceipt(db, ctx, projectScope, result);
      return result;
    });
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "登记成果失败")] };
  }
}

export async function registerObject(ctx: OperationContext): Promise<OperationResult> {
  const scope = "object.register";
  const input = ctx.request.input as { projectScope?: unknown; type?: unknown; objectKey?: unknown; sourceRef?: unknown; attributes?: unknown };
  if (typeof input.projectScope !== "string" || !input.projectScope || typeof input.type !== "string" || !(OBJECT_TYPES as readonly string[]).includes(input.type)
    || typeof input.objectKey !== "string" || !input.objectKey || typeof input.sourceRef !== "string" || !input.attributes || typeof input.attributes !== "object" || Array.isArray(input.attributes)) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "object.register 参数不完整或类型不受支持")] };
  }
  if (typeof ctx.request.operationKey !== "string" || !ctx.request.operationKey) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "写入操作必须提供 operationKey")] };
  }
  const opened = await openOpWorkspace(ctx, "workspace.write", input.projectScope as string);
  if (!isOpened(opened)) return opened as OperationResult;
  const { sqlite, binding, root } = opened;
  if (!projectAllowed(binding, input.projectScope as string)) return scopeDenied(ctx);
  const projectScope = input.projectScope as string;
  try {
    return await withinWriteTransaction(sqlite, root, (db) => {
      const replay = lookupReceipt(db, ctx, projectScope);
      if (replay) return replay;
      const payload = { type: input.type, objectKey: input.objectKey, sourceRef: input.sourceRef, attributes: input.attributes, projectScope };
      const existing = getEntityByKey(db, input.type as string, projectScope, input.objectKey as string);
      if (existing) {
        const rp = getRevisionPayload(db, existing.id, existing.current_revision);
        const same = rp && stableStringify({ type: payload.type, objectKey: payload.objectKey, sourceRef: payload.sourceRef, attributes: payload.attributes })
          === stableStringify({ type: rp.payload.type, objectKey: rp.payload.objectKey, sourceRef: rp.payload.sourceRef, attributes: rp.payload.attributes });
        if (!same) throw new WorkspaceIssueError("blocked", ISSUE_CODES.REVISION_CONFLICT, scope, "相同对象业务键已存在且内容不一致，拒绝覆盖");
        const result: OperationResult = { status: "ok", data: { id: existing.id, type: existing.type, revision: existing.current_revision, created: false }, issues: [] };
        saveReceipt(db, ctx, projectScope, result);
        return result;
      }
      const id = insertEntity(db, input.type as string, projectScope, input.objectKey as string, input.sourceRef as string, payload, "obj");
      const result: OperationResult = { status: "ok", data: { id, type: input.type, revision: 1, created: true }, issues: [] };
      saveReceipt(db, ctx, projectScope, result);
      return result;
    });
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "登记统一对象失败")] };
  }
}

export async function findObject(ctx: OperationContext): Promise<OperationResult> {
  const scope = "object.find";
  const input = ctx.request.input as { projectScope?: unknown; type?: unknown; objectKey?: unknown; id?: unknown; revision?: unknown };
  if (typeof input.projectScope !== "string" || !input.projectScope || typeof input.type !== "string" || !(OBJECT_TYPES as readonly string[]).includes(input.type)) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "object.find 参数不完整")] };
  }
  if ((typeof input.objectKey !== "string" || !input.objectKey) && (typeof input.id !== "string" || !input.id)) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "objectKey 或 id 至少提供一项")] };
  }
  if (input.revision !== undefined && (typeof input.revision !== "number" || !Number.isInteger(input.revision) || input.revision <= 0)) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "revision 必须为正整数")] };
  }
  const opened = await openOpWorkspace(ctx, "workspace.read", input.projectScope as string);
  if (!isOpened(opened)) return opened as OperationResult;
  const { sqlite, binding, root } = opened;
  if (!projectAllowed(binding, input.projectScope as string)) return scopeDenied(ctx);
  let db: any = null;
  try {
    db = await openWorkspaceReadOnly(sqlite, root);
    const projectScope = input.projectScope as string;
    let rows: EntityRow[] = [];
    if (typeof input.id === "string" && input.id) {
      const e = getEntityById(db, input.id);
      if (e && e.type === input.type && e.project_scope === projectScope) rows = [e];
    } else {
      const e = getEntityByKey(db, input.type as string, projectScope, input.objectKey as string);
      if (e) rows = [e];
    }
    const items: Array<Record<string, unknown>> = [];
    for (const e of rows) {
      const rev = input.revision !== undefined ? (input.revision as number) : e.current_revision;
      const rp = getRevisionPayload(db, e.id, rev);
      if (!rp) continue;
      items.push({ id: e.id, type: e.type, objectKey: e.entity_key, revision: rev, currentRevision: e.current_revision, sourceRef: rp.payload.sourceRef ?? null, attributes: rp.payload.attributes ?? null, projectScope: e.project_scope, createdAt: e.created_at, updatedAt: e.updated_at });
    }
    return { status: "ok", data: { items, coverage: { projectScope, scopeOnly: true } }, issues: [] };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.STORAGE_CORRUPT, scope, "after_check", "查询统一对象失败")] };
  } finally { if (db) { try { db.close(); } catch {} } }
}
