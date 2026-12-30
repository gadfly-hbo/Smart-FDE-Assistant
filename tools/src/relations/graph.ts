// SFDE-05 relations, revisions, trace and impact (C05/C06).
import type { OperationContext, OperationResult, VerifiedBinding } from "../core/types.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import {
  type SqliteModule, WorkspaceIssueError, loadSqlite, runtimeMissingResult, requireBinding, requireOperationKey,
  resolveApprovedRoot, inspectWorkspaceState, ensureReadyState, openWorkspaceReadOnly,
  newOpaqueId, issueResult,
} from "../workspace/runtime.ts";
import { lookupReceipt, saveReceipt, withinWriteTransaction } from "../workspace/store.ts";
import { isOpened, openOpWorkspace, projectAllowed, scopeDenied, getEntityById, getEntityByKey, getRevisionPayload, insertEntity, OBJECT_TYPES, ENTITY_TYPES, type EntityRow } from "./common.ts";
const RELATION_KINDS = ["used", "candidate", "supersedes", "delivered", "verified-by", "handed-over", "informed"];
const IMPACT_KINDS = ["used", "delivered", "verified-by", "handed-over", "informed"];

type Endpoint = { type: string; id: string; revision: number };
function validEndpoint(ep: unknown): ep is Endpoint {
  if (!ep || typeof ep !== "object") return false;
  const e = ep as Record<string, unknown>;
  return typeof e.type === "string" && (ENTITY_TYPES as readonly string[]).includes(e.type) && typeof e.id === "string" && e.id.length > 0
    && typeof e.revision === "number" && Number.isInteger(e.revision) && e.revision > 0;
}

function resolveNode(db: any, ep: Endpoint, binding: VerifiedBinding): { entity: EntityRow; payload: Record<string, unknown> } {
  const entity = getEntityById(db, ep.id);
  if (!entity || entity.type !== ep.type) throw new WorkspaceIssueError("blocked", ISSUE_CODES.ENDPOINT_UNKNOWN, "endpoint", "关系端点在同一作用域中未登记或类型不匹配");
  if (!projectAllowed(binding, entity.project_scope)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, "endpoint", "端点超出当前绑定项目范围，拒绝访问");
  const rp = getRevisionPayload(db, entity.id, ep.revision);
  if (!rp) throw new WorkspaceIssueError("blocked", ISSUE_CODES.ENDPOINT_UNKNOWN, "endpoint", "指定修订的端点在当前作用域中不存在");
  return { entity, payload: rp.payload };
}

export async function runRelationAdd(ctx: OperationContext): Promise<OperationResult> {
  const scope = "relation.add";
  const input = ctx.request.input as { from?: unknown; kind?: unknown; to?: unknown; basisRef?: unknown };
  if (!validEndpoint(input.from) || !validEndpoint(input.to) || typeof input.kind !== "string" || !RELATION_KINDS.includes(input.kind) || typeof input.basisRef !== "string" || !input.basisRef) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "relation.add 参数无效")] };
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
      const fromNode = resolveNode(db, input.from as Endpoint, binding);
      const toNode = resolveNode(db, input.to as Endpoint, binding);
      if (fromNode.entity.project_scope !== toNode.entity.project_scope) {
        throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "不同项目之间的引用越界，已拒绝");
      }
      const projectScope = fromNode.entity.project_scope;
      const replay = lookupReceipt(db, ctx, projectScope);
      if (replay) return replay;
      const f = input.from as Endpoint, t = input.to as Endpoint, kind = input.kind as string, basisRef = input.basisRef as string;
      const existing = db.prepare("SELECT relation_id FROM relations WHERE project_scope = ? AND from_type = ? AND from_id = ? AND from_revision = ? AND kind = ? AND to_type = ? AND to_id = ? AND to_revision = ? AND basis_ref = ?")
        .get(projectScope, f.type, f.id, f.revision, kind, t.type, t.id, t.revision, basisRef) as { relation_id: string } | undefined;
      if (existing) {
        const result: OperationResult = { status: "ok", data: { relationId: existing.relation_id, revision: 1, created: false }, issues: [] };
        saveReceipt(db, ctx, projectScope, result);
        return result;
      }
      const relationId = newOpaqueId("rel");
      db.prepare("INSERT INTO relations (relation_id, project_scope, from_type, from_id, from_revision, to_type, to_id, to_revision, kind, basis_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(relationId, projectScope, f.type, f.id, f.revision, t.type, t.id, t.revision, kind, basisRef, new Date().toISOString());
      const result: OperationResult = { status: "ok", data: { relationId, revision: 1, created: true }, issues: [] };
      saveReceipt(db, ctx, projectScope, result);
      return result;
    });
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "登记关系失败")] };
  }
}

export async function runRevisionRecord(ctx: OperationContext): Promise<OperationResult> {
  const scope = "revision.record";
  const input = ctx.request.input as { target?: unknown; replacementRef?: unknown; reason?: unknown; attributes?: unknown };
  if (!validEndpoint(input.target) || typeof input.replacementRef !== "string" || !input.replacementRef || typeof input.reason !== "string" || !input.reason) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "revision.record 参数无效")] };
  }
  if (typeof ctx.request.operationKey !== "string" || !ctx.request.operationKey) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "写入操作必须提供 operationKey")] };
  }
  const target = input.target as Endpoint;
  if (ctx.request.expectedRevision !== undefined && ctx.request.expectedRevision !== target.revision) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.REVISION_CONFLICT, scope, "after_check", "expectedRevision 与 target.revision 不一致")] };
  }
  let sqlite: SqliteModule;
  try { sqlite = await loadSqlite(); } catch { return runtimeMissingResult(scope); }
  try {
    const binding = requireBinding(ctx, "workspace.write");
    const root = resolveApprovedRoot(binding, scope);
    const state = await inspectWorkspaceState(root, binding, sqlite);
    ensureReadyState(state, scope);
    return await withinWriteTransaction(sqlite, root, (db) => {
      const entity = getEntityById(db, target.id);
      if (!entity || entity.type !== target.type) throw new WorkspaceIssueError("blocked", ISSUE_CODES.ENDPOINT_UNKNOWN, scope, "修订目标对象不存在或类型不匹配");
      if (!projectAllowed(binding, entity.project_scope)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "修订目标超出当前绑定项目范围");
      const projectScope = entity.project_scope;
      const replay = lookupReceipt(db, ctx, projectScope);
      if (replay) return replay;
      const current = getRevisionPayload(db, entity.id, entity.current_revision);
      if (!current) throw new WorkspaceIssueError("failed", ISSUE_CODES.STORAGE_CORRUPT, scope, "当前修订内容缺失");
      const expected = ctx.request.expectedRevision ?? target.revision;
      if (expected !== entity.current_revision) {
        throw new WorkspaceIssueError("blocked", ISSUE_CODES.REVISION_CONFLICT, scope, "预期修订已过期或与当前修订不一致，拒绝静默覆盖");
      }
      const isObjectType = (OBJECT_TYPES as readonly string[]).includes(entity.type);
      const attrs = input.attributes;
      let newPayload: Record<string, unknown>;
      if (isObjectType) {
        if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) {
          throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "四类工程对象修订须提供完整 attributes");
        }
        newPayload = { ...current.payload, attributes: attrs, projectScope };
      } else {
        if (attrs !== undefined && (typeof attrs !== "object" || attrs === null || Array.isArray(attrs))) {
          throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "attributes 必须为对象");
        }
        const patch = attrs && typeof attrs === "object" ? attrs as Record<string, unknown> : {};
        if (entity.type === "Task") {
          newPayload = { ...current.payload, purpose: patch.purpose ?? current.payload.purpose, sourceRef: patch.sourceRef ?? current.payload.sourceRef, projectScope };
        } else {
          newPayload = { ...current.payload, batch: patch.batch ?? current.payload.batch, sourceRef: patch.sourceRef ?? current.payload.sourceRef, purpose: patch.purpose ?? current.payload.purpose, projectScope };
        }
      }
      const nextRevision = entity.current_revision + 1;
      const now = new Date().toISOString();
      db.prepare("INSERT INTO entity_revisions (id, revision, payload_json, replacement_ref, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(entity.id, nextRevision, JSON.stringify(newPayload), input.replacementRef as string, input.reason as string, now);
      db.prepare("UPDATE entities SET current_revision = ?, updated_at = ? WHERE id = ?").run(nextRevision, now, entity.id);
      const result: OperationResult = { status: "ok", data: { id: entity.id, revision: nextRevision, previousRevision: entity.current_revision }, issues: [] };
      saveReceipt(db, ctx, projectScope, result);
      return result;
    });
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "记录修订失败")] };
  }
}

function resolveReadTarget(ctx: OperationContext, db: any, binding: VerifiedBinding): { entity: EntityRow; revision: number; projectScope: string } {
  const input = ctx.request.input as { target?: unknown };
  const target = input.target as Partial<Endpoint> | undefined;
  if (!target || typeof target !== "object" || typeof target.type !== "string" || typeof target.id !== "string" || !target.id) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, ctx.operation.name, "target 必须包含 type 与 id");
  }
  const entity = getEntityById(db, target.id);
  if (!entity || entity.type !== target.type) throw new WorkspaceIssueError("blocked", ISSUE_CODES.ENDPOINT_UNKNOWN, ctx.operation.name, "目标对象未登记");
  if (!projectAllowed(binding, entity.project_scope)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, ctx.operation.name, "目标对象超出当前绑定范围");
  const revision = target.revision !== undefined ? target.revision : entity.current_revision;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision <= 0 || !getRevisionPayload(db, entity.id, revision)) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.ENDPOINT_UNKNOWN, ctx.operation.name, "目标修订不存在");
  }
  return { entity, revision, projectScope: entity.project_scope };
}

const nodeKey = (t: string, id: string, rev: number) => `${t}:${id}@${rev}`;

export async function runTraceOrImpact(ctx: OperationContext, direction: "trace" | "impact"): Promise<OperationResult> {
  const scope = ctx.operation.name;
  const input = ctx.request.input as { kinds?: unknown };
  if (input.kinds !== undefined && (!Array.isArray(input.kinds) || input.kinds.some((k) => typeof k !== "string"))) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "kinds 必须为字符串数组")] };
  }
  const opened = await openOpWorkspace(ctx, "workspace.read");
  if (!isOpened(opened)) return opened as OperationResult;
  const { sqlite, binding, root } = opened;
  let db: any = null;
  try {
    db = await openWorkspaceReadOnly(sqlite, root);
    const { entity, revision, projectScope } = resolveReadTarget(ctx, db, binding);
    const start = { type: entity.type, id: entity.id, revision };
    const limitations: string[] = [];
    const requestedKinds = Array.isArray(input.kinds) && (input.kinds as string[]).length > 0 ? (input.kinds as string[]) : null;
    if (direction === "impact") {
      let allowed = requestedKinds ? requestedKinds.filter((k) => IMPACT_KINDS.includes(k)) : ["used"];
      const excluded = requestedKinds ? requestedKinds.filter((k) => !IMPACT_KINDS.includes(k)) : null;
      if (!requestedKinds || requestedKinds.includes("candidate") || requestedKinds.includes("supersedes")) limitations.push("candidate_and_supersedes_not_followed_for_actual_use");
      if (excluded && excluded.length > 0 && !limitations.includes("candidate_and_supersedes_not_followed_for_actual_use")) limitations.push("unsupported_impact_kinds_excluded");
      if (allowed.length === 0) allowed = ["used"];
      return { status: "ok", data: { paths: walkPaths(db, start, allowed, "impact", projectScope, limitations), limitations: [...new Set(limitations)] }, issues: [] };
    }
    const allowed = requestedKinds ? requestedKinds.filter((k) => RELATION_KINDS.includes(k) && k !== "candidate") : ["used", "verified-by", "delivered", "supersedes", "informed", "handed-over"];
    if (!requestedKinds) limitations.push("candidate_edges_not_followed_in_trace");
    else if (requestedKinds.includes("candidate") || requestedKinds.some((k) => !RELATION_KINDS.includes(k))) limitations.push("candidate_or_unknown_kinds_excluded");
    return { status: "ok", data: { paths: walkPaths(db, start, allowed.length ? allowed : ["used"], "trace", projectScope, limitations), limitations: [...new Set(limitations)] }, issues: [] };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.STORAGE_CORRUPT, scope, "after_check", "图查询失败")] };
  } finally { if (db) { try { db.close(); } catch {} } }
}

function walkPaths(db: any, start: { type: string; id: string; revision: number }, kinds: string[], direction: "trace" | "impact", projectScope: string, limitations: string[]): Array<Record<string, unknown>> {
  const paths: Array<Record<string, unknown>> = [];
  const allRows = db.prepare("SELECT relation_id, project_scope, from_type, from_id, from_revision, to_type, to_id, to_revision, kind, basis_ref FROM relations WHERE project_scope = ? ORDER BY relation_id").all(projectScope) as Array<Record<string, any>>;
  const usable = allRows.filter((r) => kinds.includes(r.kind));
  let cycleDetected = false;
  let nodeBudget = 400;
  const stepsOf = (r: Record<string, any>) => ({
    from: { type: r.from_type, id: r.from_id, revision: r.from_revision },
    to: { type: r.to_type, id: r.to_id, revision: r.to_revision },
    kind: r.kind, basisRef: r.basis_ref, relationId: r.relation_id,
  });
  const dfs = (node: { type: string; id: string; revision: number }, chain: Array<Record<string, any>>, onPath: Set<string>, visitedEdges: Set<string>) => {
    if (nodeBudget <= 0) { if (!limitations.includes("graph_truncated")) limitations.push("graph_truncated"); return; }
    nodeBudget -= 1;
    const nk = nodeKey(node.type, node.id, node.revision);
    const nextEdges = direction === "impact"
      ? usable.filter((r) => r.to_type === node.type && r.to_id === node.id && r.to_revision === node.revision)
      : usable.filter((r) => r.from_type === node.type && r.from_id === node.id && r.from_revision === node.revision);
    let extended = false;
    for (const r of nextEdges) {
      const nxt = direction === "impact"
        ? { type: r.from_type, id: r.from_id, revision: r.from_revision }
        : { type: r.to_type, id: r.to_id, revision: r.to_revision };
      const nk2 = nodeKey(nxt.type, nxt.id, nxt.revision);
      if (onPath.has(nk2)) { cycleDetected = true; continue; }
      const edgeId = `${r.relation_id}`;
      if (visitedEdges.has(edgeId)) { cycleDetected = true; continue; }
      const step = stepsOf(r);
      const nextChain = [...chain, step];
      const nextOnPath = new Set(onPath); nextOnPath.add(nk2);
      const nextVisited = new Set(visitedEdges); nextVisited.add(edgeId);
      extended = true;
      paths.push({ start, end: nxt, confidence: direction === "impact" ? "confirmed" : "confirmed", steps: nextChain, depth: nextChain.length });
      if (netDepth(nextChain, start, direction) < 60) dfs(nxt, nextChain, nextOnPath, nextVisited);
    }
    void nk; void extended;
  };
  dfs(start, [], new Set([nodeKey(start.type, start.id, start.revision)]), new Set());
  if (cycleDetected) limitations.push("cycle_terminated");
  return paths;
}

function netDepth(chain: Array<Record<string, any>>, _start: unknown, _dir: string): number { return chain.length; }

export async function runTraceShow(ctx: OperationContext): Promise<OperationResult> { return runTraceOrImpact(ctx, "trace"); }
export async function runImpactShow(ctx: OperationContext): Promise<OperationResult> { return runTraceOrImpact(ctx, "impact"); }
