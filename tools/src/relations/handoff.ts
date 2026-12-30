// SFDE-05 T06 handoff prepare/inspect/restore/verify (C04/C06 minimal transfer, re-binding, no auto-transfer).
import type { OperationContext, OperationResult } from "../core/types.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import {
  WorkspaceIssueError, openWorkspaceReadOnly, resolveWithinRoot, ensureParentDirInsideRoot,
  stableStringify, sha256Hex, newOpaqueId, issueResult, requireOperationKey,
} from "../workspace/runtime.ts";
import { lookupReceipt, saveReceipt, withinWriteTransaction } from "../workspace/store.ts";
import { isOpened, openOpWorkspace, projectAllowed, scopeDenied, getEntityById, getEntityByKey, getRevisionPayload, insertEntity } from "./common.ts";
import { existsSync, lstatSync, statSync, readFileSync, writeFileSync, accessSync, unlinkSync, constants as fsConstants } from "node:fs";

export const HANDOFF_FORMAT = "sfde-handoff";
export const HANDOFF_FORMAT_VERSION = 1;
export const MAPPING_FORMAT = "sfde-handoff-mapping";

const ENTITY_TYPES = ["Task", "Artifact", "Resource", "Verification", "Handover", "Experience"] as const;
const RELATION_KINDS = ["used", "candidate", "supersedes", "delivered", "verified-by", "handed-over", "informed"];

const TASK_KEYS = ["taskKey", "purpose", "sourceRef"];
const ART_KEYS = ["artifactKey", "batch", "sourceRef", "purpose"];
const OBJ_KEYS = ["objectKey", "sourceRef"];
const ATTR_ALLOWLIST: Record<string, string[]> = {
  Resource: ["owner", "entryRef", "providerVersion", "purpose", "constraints"],
  Verification: ["runId", "caseId", "target", "expectedRef", "observedRef", "verdict"],
  Handover: ["target", "scope", "receiverRef", "state", "remaining", "confirmationRef"],
  Experience: ["purpose", "conditions", "alternative", "costBasis", "recheckWhen"],
};

const SECRET_KEY_RE = /(password|passwd|secret|token|apikey|api_key|authorization|cookie|credential|privatekey|private_key)/i;
const SECRET_VAL_RE = /(Bearer\s+[A-Za-z0-9._-]{4,}|PRIVATE KEY-----|\b(?:password|passwd|token|secret|api[_-]?key)\s*[=:]\s*\S+)/i;
const ABS_PATH_RE = /(^|[\s"='(])\/(?:Users|home|var|tmp|etc|private|Volumes|opt|example-only|[A-Za-z0-9._-]+\/)[^\s"')]*|^[A-Za-z]:[\\/]/;

interface ManifestItem {
  type: string; id: string; revision: number; entityKey: string;
  sourceRef: string | null; payload: Record<string, unknown>; payloadDigest: string;
  originalSha256?: string | null;
}
interface ManifestRelation { from: { type: string; id: string; revision: number }; kind: string; to: { type: string; id: string; revision: number }; basisRef: string; }
interface HandoffManifest {
  format: typeof HANDOFF_FORMAT; formatVersion: number; manifestId: string; projectScope: string;
  sourceWorkspaceId: string; createdAt: string; items: ManifestItem[]; relations: ManifestRelation[];
  unresolved: Array<Record<string, unknown>>; pendingRebind: string[]; exclusions: string[];
}

function isPlainObj(v: unknown): v is Record<string, unknown> { return Boolean(v && typeof v === "object" && !Array.isArray(v)); }

function isAbsPathString(s: string): boolean {
  const t = s.trim();
  return isAbsoluteLike(t) || ABS_PATH_RE.test(t);
}
function isAbsoluteLike(s: string): boolean { return s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s); }

function pickFields(obj: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
  return out;
}

/** Strip secret-bearing keys and nested absolute paths from allowed attribute structures. */
function scrubNested(value: unknown, flags: { secrets: boolean; paths: boolean }): unknown {
  if (typeof value === "string") {
    if (SECRET_VAL_RE.test(value)) { flags.secrets = true; return "[redacted-secret]"; }
    if (isAbsPathString(value)) { flags.paths = true; return "[redacted-path]"; }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => scrubNested(v, flags));
  if (isPlainObj(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) { flags.secrets = true; continue; }
      out[k] = scrubNested(v, flags);
    }
    return out;
  }
  return value;
}

function hasUnsafeExportContent(value: unknown, keyHint = ""): boolean {
  if (SECRET_KEY_RE.test(keyHint)) return true;
  if (typeof value === "string") return SECRET_VAL_RE.test(value) || isAbsPathString(value);
  if (Array.isArray(value)) return value.some((v) => hasUnsafeExportContent(v));
  if (isPlainObj(value)) return Object.entries(value).some(([k, v]) => hasUnsafeExportContent(v, k));
  return false;
}

function manifestItemDigest(type: string, entityKey: string, payload: Record<string, unknown>): string {
  return sha256Hex(stableStringify({ type, entityKey, payload }));
}

function isTaskMarker(v: unknown): v is { __taskEntityKey: string } {
  return isPlainObj(v) && typeof v.__taskEntityKey === "string" && v.__taskEntityKey.length > 0 && Object.keys(v).length === 1;
}

function localOriginalSha256(root: string, sourceRef: unknown): string | null {
  if (typeof sourceRef !== "string" || !sourceRef.startsWith("file:")) return null;
  const rel = sourceRef.slice("file:".length);
  try {
    const p = resolveWithinRoot(root, rel, "handoff.prepare");
    if (!existsSync(p.abs)) return null;
    const st = statSync(p.abs);
    if (!st.isFile() || (st.mode & 0o444) === 0) return null;
    accessSync(p.abs, fsConstants.R_OK);
    return sha256Hex(readFileSync(p.abs));
  } catch { return null; }
}

type LookupLocalEntityKey = (id: string, expectedType: string) => string | null;
type LookupTargetLocalId = (entityKey: string, expectedType: string) => string | null;
type LookupRevisionPayload = (id: string, revision: number, expectedType: string) => Record<string, unknown> | null;
type LookupRevisionByDigest = (localTargetId: string, expectedType: string, revDigest: string) => number | null;

function isEntityTargetMarker(v: unknown): v is { type: string; __entityKey: string; __revDigest?: string } {
  return isPlainObj(v) && typeof v.type === "string" && (ENTITY_TYPES as readonly string[]).includes(v.type)
    && typeof v.__entityKey === "string" && v.__entityKey.length > 0
    && (v.__revDigest === undefined || (typeof v.__revDigest === "string" && /^[0-9a-f]{64}$/.test(v.__revDigest)))
    && Object.keys(v).every((k) => k === "type" || k === "__entityKey" || k === "__revDigest");
}

function isPositiveInt(v: unknown): v is number { return typeof v === "number" && Number.isInteger(v) && v > 0; }

function hasPinnedTargetRef(it: { payload: Record<string, unknown> }): boolean {
  const attrs = it.payload.attributes;
  const t = isPlainObj(attrs) ? attrs.target : null;
  return isPlainObj(t) && typeof t.__revDigest === "string";
}

/** Convert DB-local payload to self-contained logical export payload (no source local IDs in ref fields). */
function toExportPayload(type: string, localPayload: Record<string, unknown>, lookupKey: LookupLocalEntityKey, lookupRevPayload?: LookupRevisionPayload, shallow = false): Record<string, unknown> | null {
  const flags = { secrets: false, paths: false };
  const safeSourceRef = (() => {
    const raw = typeof localPayload.sourceRef === "string" ? localPayload.sourceRef : null;
    if (raw === null) return null;
    if (SECRET_VAL_RE.test(raw)) { flags.secrets = true; return "rebind:sourceRef"; }
    if (isAbsPathString(raw)) { flags.paths = true; return "rebind:sourceRef"; }
    return scrubNested(raw, flags) as string;
  })();
  if (type === "Task") {
    const out = pickFields({ ...localPayload, sourceRef: safeSourceRef }, TASK_KEYS);
    return scrubNested(out, flags) as Record<string, unknown>;
  }
  if (type === "Artifact") {
    const taskKey = typeof localPayload.taskId === "string" ? lookupKey(localPayload.taskId, "Task") : null;
    if (!taskKey) return null;
    const out: Record<string, unknown> = { ...pickFields(localPayload, ART_KEYS), taskId: { __taskEntityKey: taskKey }, sourceRef: safeSourceRef };
    return scrubNested(out, flags) as Record<string, unknown>;
  }
  // Four object types
  const attrs = isPlainObj(localPayload.attributes) ? localPayload.attributes : {};
  const allowed = ATTR_ALLOWLIST[type] ?? [];
  const outAttrs: Record<string, unknown> = {};
  for (const k of allowed) {
    if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
    const v = attrs[k];
    if (k === "target" && isPlainObj(v) && typeof v.type === "string" && (ENTITY_TYPES as readonly string[]).includes(v.type) && typeof v.id === "string") {
      const targetKey = lookupKey(v.id, v.type);
      if (!targetKey) return null; // local reference target not found in source scope: report item unresolved rather than dropping ref silently
      if (!shallow && isPositiveInt(v.revision)) {
        if (!lookupRevPayload) return null;
        const targetRevPayload = lookupRevPayload(v.id, v.revision, v.type);
        if (!targetRevPayload) return null; // explicitly referenced source revision missing: do not fake or drop revision
        const shallowTarget = toExportPayload(v.type, targetRevPayload, lookupKey, undefined, true);
        if (!shallowTarget) return null;
        // Content fingerprint identifies the exact source revision independently of source/target local revision numbers.
        outAttrs.target = { type: v.type, __entityKey: targetKey, __revDigest: manifestItemDigest(v.type, targetKey, shallowTarget) };
      } else {
        outAttrs.target = { type: v.type, __entityKey: targetKey };
      }
    } else {
      outAttrs[k] = scrubNested(v, flags);
    }
  }
  return { ...pickFields({ objectKey: localPayload.objectKey, sourceRef: safeSourceRef }, OBJ_KEYS), type, sourceRef: safeSourceRef, attributes: outAttrs };
}

/** Convert manifest export payload to local DB payload; returns null when a local ref cannot be rebound. */
function fromExportPayload(type: string, entityKey: string, exportPayload: Record<string, unknown>, projectScope: string, lookupId: LookupTargetLocalId, lookupRevByDigest?: LookupRevisionByDigest): Record<string, unknown> | null {
  const flags = { secrets: false, paths: false };
  if (type === "Task") {
    return { ...pickFields(exportPayload, TASK_KEYS), taskKey: entityKey, projectScope };
  }
  if (type === "Artifact") {
    const marker = exportPayload.taskId;
    if (!isTaskMarker(marker)) return null;
    const localTaskId = lookupId(marker.__taskEntityKey, "Task");
    if (!localTaskId) return null;
    return { taskId: localTaskId, ...pickFields(exportPayload, ART_KEYS), artifactKey: entityKey, projectScope };
  }
  const inAttrs = isPlainObj(exportPayload.attributes) ? exportPayload.attributes : {};
  const outAttrs: Record<string, unknown> = {};
  const allowedAttrKeys = ATTR_ALLOWLIST[type] ?? [];
  for (const [k, v] of Object.entries(inAttrs)) {
    if (!allowedAttrKeys.includes(k)) continue;
    if (k === "target" && isPlainObj(v) && ("__entityKey" in v || "__revDigest" in v)) {
      if (!isEntityTargetMarker(v)) return null;
      const localTargetId = lookupId(v.__entityKey, v.type);
      if (!localTargetId) return null;
      if (v.__revDigest !== undefined) {
        if (!lookupRevByDigest) return null;
        const localRev = lookupRevByDigest(localTargetId, v.type, v.__revDigest);
        if (localRev === null) return null; // exact historical target revision not present: never substitute another revision
        outAttrs.target = { type: v.type, id: localTargetId, revision: localRev };
      } else {
        outAttrs.target = { type: v.type, id: localTargetId };
      }
    } else {
      outAttrs[k] = scrubNested(v, flags);
    }
  }
  return { ...pickFields(exportPayload, OBJ_KEYS), objectKey: entityKey, sourceRef: exportPayload.sourceRef ?? null, type, attributes: outAttrs, projectScope };
}

function readJsonFileInside(root: string, relRef: unknown, scope: string): { rel: string; abs: string; json: Record<string, unknown> } {
  const p = resolveWithinRoot(root, relRef, scope);
  if (!existsSync(p.abs)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.RESOURCE_MISSING, scope, "引用的文件不存在");
  const st = lstatSync(p.abs);
  if (!st.isFile() || st.isSymbolicLink()) throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "引用路径不是普通文件");
  let json: unknown;
  try { json = JSON.parse(readFileSync(p.abs, "utf8")); } catch { throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "引用文件不是合法 JSON"); }
  if (!isPlainObj(json)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "引用 JSON 必须为对象");
  return { rel: p.rel, abs: p.abs, json };
}

function validEndpointRaw(ep: unknown): ep is { type: string; id: string; revision: number } {
  return isPlainObj(ep) && typeof ep.type === "string" && (ENTITY_TYPES as readonly string[]).includes(ep.type)
    && typeof ep.id === "string" && ep.id.length > 0 && typeof ep.revision === "number" && Number.isInteger(ep.revision) && ep.revision > 0;
}

function parseManifest(json: Record<string, unknown>, scope: string): HandoffManifest {
  if (json.format !== HANDOFF_FORMAT || json.formatVersion !== HANDOFF_FORMAT_VERSION || typeof json.manifestId !== "string" || !json.manifestId
    || typeof json.projectScope !== "string" || !json.projectScope || typeof json.sourceWorkspaceId !== "string" || !Array.isArray(json.items) || !Array.isArray(json.relations)) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接清单格式无效");
  }
  if (hasUnsafeExportContent(json.items) || hasUnsafeExportContent(json.relations)) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接清单包含不允许跨环境转移的绝对路径或敏感内容");
  }
  const seen = new Set<string>();
  for (const raw of json.items as unknown[]) {
    if (!isPlainObj(raw)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接清单条目无效");
    const it = raw as unknown as ManifestItem;
    if (typeof it.type !== "string" || !(ENTITY_TYPES as readonly string[]).includes(it.type)
      || typeof it.id !== "string" || !it.id || typeof it.entityKey !== "string" || !it.entityKey
      || typeof it.revision !== "number" || !Number.isInteger(it.revision) || it.revision <= 0
      || !isPlainObj(it.payload) || typeof it.payloadDigest !== "string" || !/^[0-9a-f]{64}$/.test(it.payloadDigest)
      || (it.originalSha256 !== undefined && it.originalSha256 !== null && (typeof it.originalSha256 !== "string" || !/^[0-9a-f]{64}$/.test(it.originalSha256)))) {
      throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接清单条目结构无效");
    }
    const allowedPayloadKeys = it.type === "Task" ? [...TASK_KEYS] : it.type === "Artifact" ? [...ART_KEYS, "taskId"] : [...OBJ_KEYS, "type", "attributes"];
    for (const pk of Object.keys(it.payload)) if (!allowedPayloadKeys.includes(pk)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接条目 payload 含允许清单外字段");
    if (it.type !== "Task" && it.type !== "Artifact") {
      if (!isPlainObj(it.payload.attributes)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接对象 attributes 必须为对象");
      const allowedAttrKeys = ATTR_ALLOWLIST[it.type] ?? [];
      for (const ak of Object.keys(it.payload.attributes as Record<string, unknown>)) if (!allowedAttrKeys.includes(ak)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接对象 attributes 含允许清单外字段");
    }
    const keyField = it.type === "Task" ? "taskKey" : it.type === "Artifact" ? "artifactKey" : "objectKey";
    if (it.payload[keyField] !== it.entityKey) throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接清单实体键与内容不一致");
    if (it.type === "Artifact" && !isTaskMarker(it.payload.taskId)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接报告缺少逻辑任务引用标记");
    if (it.type !== "Task" && it.type !== "Artifact" && isPlainObj(it.payload.attributes)) {
      const t = (it.payload.attributes as Record<string, unknown>).target;
      if (isPlainObj(t) && ("__entityKey" in t || "__revDigest" in t) && !isEntityTargetMarker(t)) {
        throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接对象结构化 target 引用标记格式无效");
      }
    }
    if (it.sourceRef !== undefined && it.sourceRef !== null && typeof it.sourceRef !== "string") throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接来源引用无效");
    if (manifestItemDigest(it.type, it.entityKey, it.payload) !== it.payloadDigest) {
      throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接清单条目摘要与内容不一致，疑似被修改");
    }
    const uKey = `${it.type}:${it.id}@${it.revision}`;
    if (seen.has(uKey)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接清单包含重复条目");
    seen.add(uKey);
  }
  for (const raw of json.relations as unknown[]) {
    if (!isPlainObj(raw) || !validEndpointRaw(raw.from) || !validEndpointRaw(raw.to) || typeof raw.kind !== "string" || !RELATION_KINDS.includes(raw.kind) || typeof raw.basisRef !== "string") {
      throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接清单关系结构无效");
    }
  }
  const unresolved = Array.isArray(json.unresolved) ? json.unresolved as Array<Record<string, unknown>> : [];
  const pendingRebind = Array.isArray(json.pendingRebind) ? (json.pendingRebind as unknown[]).filter((x) => typeof x === "string") as string[] : [];
  const exclusions = Array.isArray(json.exclusions) ? (json.exclusions as unknown[]).filter((x) => typeof x === "string") as string[] : [];
  return { ...(json as unknown as HandoffManifest), unresolved, pendingRebind, exclusions };
}

function readMapping(root: string, relRef: unknown, scope: string): Record<string, string> {
  const f = readJsonFileInside(root, relRef, scope);
  if (f.json.format !== MAPPING_FORMAT || f.json.formatVersion !== 1 || !isPlainObj(f.json.mappings)) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "交接映射文件格式无效");
  }
  const out: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(f.json.mappings as Record<string, unknown>)) if (typeof v === "string" && v.length > 0 && v.length < 200) out[k] = v;
  return out;
}

export async function runHandoffPrepare(ctx: OperationContext): Promise<OperationResult> {
  const scope = "handoff.prepare";
  try { requireOperationKey(ctx); } catch (err) { return issueResult(err as WorkspaceIssueError); }
  const input = ctx.request.input as { selection?: unknown; targetRef?: unknown };
  const sel = input.selection;
  if (!isPlainObj(sel)) return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "selection 必须为对象")] };
  const s = sel as { projectScope?: unknown; objects?: unknown };
  if (typeof s.projectScope !== "string" || !s.projectScope || !Array.isArray(s.objects) || s.objects.length === 0) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "selection 需包含 projectScope 与非空 objects")] };
  }
  const opened = await openOpWorkspace(ctx, "handoff.export", s.projectScope);
  if (!isOpened(opened)) return opened as OperationResult;
  const { sqlite, binding, root } = opened;
  const projectScope = s.projectScope;
  if (!projectAllowed(binding, projectScope)) return scopeDenied(ctx);

  const target = resolveWithinRoot(root, input.targetRef, scope);
  if (target.rel === ".sfde" || target.rel.startsWith(".sfde/") || target.rel.startsWith(".sfde-")) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "交接包目标不得位于工作空间主数据或锁目录/路径")] };
  }
  if (existsSync(target.abs)) {
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.TARGET_EXISTS, scope, "after_check", "交接包目标已存在，拒绝覆盖")] };
  }

  let wroteTarget = false;
  const lookupSourceKey: LookupLocalEntityKey = (id, expectedType) => {
    // Bound to per-transaction db below via closure variable
    return currentDb ? lookupEntityKeyOnDb(currentDb, id, expectedType) : null;
  };
  let currentDb: any = null;
  try {
    return await withinWriteTransaction(sqlite, root, (db) => {
      currentDb = db;
      try {
        const replay = lookupReceipt(db, ctx, projectScope);
        if (replay) return replay;
        if (existsSync(target.abs)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.TARGET_EXISTS, scope, "交接包目标已存在，拒绝覆盖");
        const selectedEntityIds = new Set<string>();
        const requestedRevs = new Map<string, { type: string; entity: EntityRow; revs: Set<number> }>();
        const unresolved: Array<Record<string, unknown>> = [];
        for (const raw of s.objects as unknown[]) {
          if (!isPlainObj(raw) || typeof raw.type !== "string" || typeof raw.id !== "string" || !raw.id) {
            throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "selection.objects 条目需包含 type 与 id");
          }
          const entity = getEntityById(db, raw.id);
          if (entity && (!projectAllowed(binding, entity.project_scope) || entity.project_scope !== projectScope)) {
            throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "选中的对象超出当前授权范围，拒绝生成交接包");
          }
          if (!entity || entity.type !== raw.type || entity.project_scope !== projectScope) {
            unresolved.push({ type: raw.type, id: raw.id, revision: raw.revision ?? null, reason: "endpoint_unknown_in_scope" });
            continue;
          }
          if (raw.revision !== undefined && (typeof raw.revision !== "number" || !Number.isInteger(raw.revision) || raw.revision <= 0)) {
            throw new WorkspaceIssueError("blocked", ISSUE_CODES.INVALID_INPUT, scope, "selection revision 必须为正整数");
          }
          const rev = typeof raw.revision === "number" ? raw.revision : entity.current_revision;
          const rec = requestedRevs.get(entity.id) ?? { type: entity.type, entity, revs: new Set<number>() };
          rec.revs.add(rev);
          requestedRevs.set(entity.id, rec);
          selectedEntityIds.add(entity.id);
        }
        const allRels = db.prepare("SELECT * FROM relations WHERE project_scope = ?").all(projectScope) as Array<Record<string, any>>;
        // Expand referenced revisions of selected entities (relation endpoints + explicit historical target refs) to fixed point
        for (;;) {
          let added = false;
          for (const r of allRels) {
            if (selectedEntityIds.has(r.from_id) && selectedEntityIds.has(r.to_id)) {
              const a = requestedRevs.get(r.from_id);
              const b = requestedRevs.get(r.to_id);
              if (a && !a.revs.has(r.from_revision)) { a.revs.add(r.from_revision); added = true; }
              if (b && !b.revs.has(r.to_revision)) { b.revs.add(r.to_revision); added = true; }
            }
          }
          for (const rec of [...requestedRevs.values()]) {
            for (const rev of [...rec.revs]) {
              const rp = getRevisionPayload(db, rec.entity.id, rev);
              if (!rp || !isPlainObj(rp.payload.attributes)) continue;
              const tgt = (rp.payload.attributes as Record<string, unknown>).target;
              if (isPlainObj(tgt) && typeof tgt.type === "string" && (ENTITY_TYPES as readonly string[]).includes(tgt.type) && typeof tgt.id === "string" && isPositiveInt(tgt.revision)) {
                const targetEntity = getEntityById(db, tgt.id);
                if (!targetEntity || targetEntity.type !== tgt.type || targetEntity.project_scope !== projectScope) continue;
                let trec = requestedRevs.get(targetEntity.id);
                if (!trec) { trec = { type: targetEntity.type, entity: targetEntity, revs: new Set<number>() }; requestedRevs.set(targetEntity.id, trec); added = true; }
                if (!trec.revs.has(tgt.revision)) { trec.revs.add(tgt.revision); added = true; }
                if (!selectedEntityIds.has(targetEntity.id)) { selectedEntityIds.add(targetEntity.id); added = true; }
              }
            }
          }
          if (!added) break;
        }
        const items: ManifestItem[] = [];
        const pendingRebind = new Set<string>(["target_workspace_identity", "target_binding_scope", "references_revalidation"]);
        const itemKeys = new Set<string>();
        const orderedRevs: Array<{ entity: EntityRow; rev: number }> = [];
        for (const rec of requestedRevs.values()) {
          for (const rev of [...rec.revs].sort((a, b) => a - b)) orderedRevs.push({ entity: rec.entity, rev });
        }
        orderedRevs.sort((x, y) => x.entity.entity_key.localeCompare(y.entity.entity_key) || x.rev - y.rev || x.entity.type.localeCompare(y.entity.type));
        for (const { entity, rev } of orderedRevs) {
          const rp = getRevisionPayload(db, entity.id, rev);
          if (!rp) { unresolved.push({ type: entity.type, id: entity.id, entityKey: entity.entity_key, revision: rev, reason: "revision_not_found" }); continue; }
          const safePayload = toExportPayload(entity.type, rp.payload, lookupSourceKey, (id, revNo, t) => lookupRevisionPayloadOnDb(db, id, revNo, t));
          if (!safePayload) { unresolved.push({ type: entity.type, id: entity.id, entityKey: entity.entity_key, revision: rev, reason: "internal_reference_unresolved_in_source" }); continue; }
          const sourceRef = typeof safePayload.sourceRef === "string" ? safePayload.sourceRef : null;
          if (sourceRef === "rebind:sourceRef") pendingRebind.add(`sourceRef:${entity.type}:${entity.entity_key}`);
          items.push({
            type: entity.type, id: entity.id, revision: rev, entityKey: entity.entity_key, sourceRef, payload: safePayload,
            payloadDigest: manifestItemDigest(entity.type, entity.entity_key, safePayload), originalSha256: localOriginalSha256(root, sourceRef),
          });
          itemKeys.add(`${entity.type}:${entity.id}@${rev}`);
        }
        if (items.length === 0) {
          throw new WorkspaceIssueError("blocked", ISSUE_CODES.RESOURCE_MISSING, scope, "选中的对象在当前作用域内均不可导出", { manifestRef: null, items: [], unresolved });
        }
        const relations: ManifestRelation[] = [];
        for (const r of allRels) {
          if (itemKeys.has(`${r.from_type}:${r.from_id}@${r.from_revision}`) && itemKeys.has(`${r.to_type}:${r.to_id}@${r.to_revision}`)) {
            const fl = { secrets: false, paths: false };
            const basis = scrubNested(String(r.basis_ref), fl) as string;
            relations.push({ from: { type: r.from_type, id: r.from_id, revision: r.from_revision }, kind: r.kind, to: { type: r.to_type, id: r.to_id, revision: r.to_revision }, basisRef: basis });
          }
        }
        const manifestId = newOpaqueId("hof");
        const manifest: HandoffManifest = {
          format: HANDOFF_FORMAT, formatVersion: HANDOFF_FORMAT_VERSION, manifestId, projectScope,
          sourceWorkspaceId: (opened.state.workspaceId ?? "workspace"), createdAt: new Date().toISOString(),
          items, relations, unresolved, pendingRebind: [...pendingRebind],
          exclusions: ["raw_material_files", "absolute_paths", "credentials", "unlisted_attributes", "unapproved_exports"],
        };
        ensureParentDirInsideRoot(root, target.abs, scope);
        writeFileSync(target.abs, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o644 });
        wroteTarget = true;
        db.prepare("INSERT INTO handoff_manifests (manifest_id, project_scope, manifest_json, created_at) VALUES (?, ?, ?, ?)").run(manifestId, projectScope, JSON.stringify(manifest), manifest.createdAt);
        const status = unresolved.length > 0 ? "partial" : "ok";
        const result: OperationResult = {
          status,
          data: { manifestRef: target.rel, items: items.map((i) => ({ type: i.type, id: i.id, revision: i.revision, entityKey: i.entityKey })), unresolved },
          issues: unresolved.length > 0 ? [makeIssue(ISSUE_CODES.ENDPOINT_UNKNOWN, scope, "after_check", "部分选中对象未在当前作用域找到或不可导出，已列于 unresolved")] : [],
        };
        saveReceipt(db, ctx, projectScope, result);
        return result;
      } finally { currentDb = null; }
    });
  } catch (err) {
    if (wroteTarget) { try { unlinkSync(target.abs); } catch {} }
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "准备交接包失败")] };
  }
}

function lookupEntityKeyOnDb(db: any, id: string, expectedType: string): string | null {
  const e = getEntityById(db, id);
  return e && e.type === expectedType ? e.entity_key : null;
}

function lookupRevisionPayloadOnDb(db: any, id: string, revision: number, expectedType: string): Record<string, unknown> | null {
  const e = getEntityById(db, id);
  if (!e || e.type !== expectedType) return null;
  const rp = getRevisionPayload(db, id, revision);
  return rp ? rp.payload : null;
}

function findLocalRevisionByTargetDigest(db: any, localId: string, expectedType: string, revDigest: string): number | null {
  const e = getEntityById(db, localId);
  if (!e || e.type !== expectedType) return null;
  const lookupKey: LookupLocalEntityKey = (id, t) => lookupEntityKeyOnDb(db, id, t);
  for (let r = 1; r <= e.current_revision; r++) {
    const rp = getRevisionPayload(db, localId, r);
    if (!rp) continue;
    const shallow = toExportPayload(e.type, rp.payload, lookupKey, undefined, true);
    if (shallow && manifestItemDigest(e.type, e.entity_key, shallow) === revDigest) return r;
  }
  return null;
}

export async function runHandoffInspect(ctx: OperationContext): Promise<OperationResult> {
  const scope = "handoff.inspect";
  const opened = await openOpWorkspace(ctx, "workspace.read");
  if (!isOpened(opened)) return opened as OperationResult;
  const { sqlite, binding, root } = opened;
  let db: any = null;
  try {
    const f = readJsonFileInside(root, (ctx.request.input as { manifestRef?: unknown }).manifestRef, scope);
    const manifest = parseManifest(f.json, scope);
    if (!projectAllowed(binding, manifest.projectScope)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "交接清单项目范围超出当前绑定范围");
    db = await openWorkspaceReadOnly(sqlite, root);
    const conflicts: Array<Record<string, unknown>> = [];
    const unresolved: Array<Record<string, unknown>> = manifest.unresolved.map((u) => ({ ...u, sourceManifestUnresolved: true }));
    const lookupKey: LookupLocalEntityKey = (id, t) => lookupEntityKeyOnDb(db, id, t);
    for (const it of manifest.items) {
      const ex = getEntityByKey(db, it.type, manifest.projectScope, it.entityKey);
      if (!ex) { unresolved.push({ type: it.type, id: it.id, revision: it.revision, reason: "not_present_in_target_workspace" }); continue; }
      const rp = getRevisionPayload(db, ex.id, ex.current_revision);
      const localPayload = rp ? fromExportPayloadForCompare(ex.type, rp.payload, db) : null;
      const localDigest = localPayload ? manifestItemDigest(ex.type, ex.entity_key, localPayload) : null;
      if (localDigest !== it.payloadDigest) conflicts.push({ type: it.type, sourceId: it.id, entityKey: it.entityKey, reason: "existing_logical_key_content_differs" });
    }
    const itemTuples = new Set(manifest.items.map((i) => srcKeyOf(i.type, i.id, i.revision)));
    const danglingManifestRel = manifest.relations.filter((r) => !itemTuples.has(srcKeyOf(r.from.type, r.from.id, r.from.revision)) || !itemTuples.has(srcKeyOf(r.to.type, r.to.id, r.to.revision)));
    for (const r of danglingManifestRel) unresolved.push({ kind: "relation", reason: "manifest_relation_endpoint_not_in_items", relationKind: r.kind });
    const sourceBad = manifest.unresolved.length > 0 || danglingManifestRel.length > 0;
    return {
      status: conflicts.length > 0 || sourceBad ? "partial" : "ok",
      data: { items: manifest.items.map((i) => ({ type: i.type, id: i.id, revision: i.revision, entityKey: i.entityKey })), unresolved, conflicts, limitations: manifest.exclusions },
      issues: conflicts.length > 0 ? [makeIssue(ISSUE_CODES.REVISION_CONFLICT, scope, "after_check", "目标库存在与交接清单内容不一致的逻辑键，已列于 conflicts 供预览")] : sourceBad ? [makeIssue(ISSUE_CODES.EVIDENCE_INCOMPLETE, scope, "after_check", "交接清单来源含未决项，已列于 unresolved")] : [],
    };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "预览交接清单失败")] };
  } finally { if (db) { try { db.close(); } catch {} } }
}

/** Convert target local DB row payload to export form using target DB lookups. */
function fromExportPayloadForCompare(type: string, localPayload: Record<string, unknown>, db: any): Record<string, unknown> | null {
  return toExportPayload(type, localPayload, (id, t) => lookupEntityKeyOnDb(db, id, t), (id, revNo, t) => lookupRevisionPayloadOnDb(db, id, revNo, t));
}

const srcKeyOf = (type: string, id: string, rev: number) => `${type}:${id}@${rev}`;

function findLocalRevisionByDigest(db: any, localId: string, digest: string): number | null {
  const e = getEntityById(db, localId);
  if (!e) return null;
  for (let r = 1; r <= e.current_revision; r++) {
    const rp = getRevisionPayload(db, localId, r);
    if (!rp) continue;
    const ex = fromExportPayloadForCompare(e.type, rp.payload, db);
    if (ex && manifestItemDigest(e.type, e.entity_key, ex) === digest) return r;
  }
  return null;
}

function insertLocalRevisionRow(db: any, localId: string, type: string, projectScope: string, entityKey: string, localPayload: Record<string, unknown>): number {
  const now = new Date().toISOString();
  const srcRef = typeof localPayload.sourceRef === "string" ? localPayload.sourceRef : null;
  const existing = getEntityById(db, localId);
  if (!existing) {
    db.prepare("INSERT INTO entities (id, type, project_scope, entity_key, current_revision, source_ref, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)")
      .run(localId, type, projectScope, entityKey, srcRef, now, now);
    db.prepare("INSERT INTO entity_revisions (id, revision, payload_json, replacement_ref, reason, created_at) VALUES (?, 1, ?, NULL, ?, ?)")
      .run(localId, JSON.stringify(localPayload), "handoff-restore", now);
    return 1;
  }
  const nextRev = existing.current_revision + 1;
  db.prepare("INSERT INTO entity_revisions (id, revision, payload_json, replacement_ref, reason, created_at) VALUES (?, ?, ?, NULL, ?, ?)")
    .run(localId, nextRev, JSON.stringify(localPayload), "handoff-restore", now);
  db.prepare("UPDATE entities SET current_revision = ?, source_ref = ?, updated_at = ? WHERE id = ?").run(nextRev, srcRef, now, localId);
  return nextRev;
}

export async function runHandoffRestore(ctx: OperationContext): Promise<OperationResult> {
  const scope = "handoff.restore";
  try { requireOperationKey(ctx); } catch (err) { return issueResult(err as WorkspaceIssueError); }
  const opened = await openOpWorkspace(ctx, "workspace.write");
  if (!isOpened(opened)) return opened as OperationResult;
  const { sqlite, binding, root } = opened;
  try {
    const mf = readJsonFileInside(root, (ctx.request.input as { manifestRef?: unknown }).manifestRef, scope);
    const manifest = parseManifest(mf.json, scope);
    if (!projectAllowed(binding, manifest.projectScope)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "交接清单项目范围超出当前绑定范围");
    const mapping = readMapping(root, (ctx.request.input as { mappingRef?: unknown }).mappingRef, scope);
    return await withinWriteTransaction(sqlite, root, (db) => {
      const replay = lookupReceipt(db, ctx, manifest.projectScope);
      if (replay) return replay;
      const projectScope = manifest.projectScope;
      interface Group { key: string; type: string; entityKey: string; items: ManifestItem[]; localId: string; existedBefore: boolean; mappingInvalid: boolean; }
      const groups = new Map<string, Group>();
      for (const it of manifest.items) {
        const gk = `${it.type}:${it.entityKey}`;
        const g = groups.get(gk) ?? { key: gk, type: it.type, entityKey: it.entityKey, items: [], localId: "", existedBefore: false, mappingInvalid: false };
        g.items.push(it);
        groups.set(gk, g);
      }
      for (const g of groups.values()) {
        g.items.sort((a, b) => a.revision - b.revision);
        const first = g.items[0];
        const mapped = mapping[srcKeyOf(g.type, first.id, first.revision)] ?? mapping[`${g.type}:${first.id}`];
        const existingByKey = getEntityByKey(db, g.type, projectScope, g.entityKey);
        if (mapped && mapped !== "NEW") {
          const targetEntity = getEntityById(db, mapped);
          if (!targetEntity || targetEntity.type !== g.type || targetEntity.project_scope !== projectScope) {
            g.mappingInvalid = true;
            g.localId = mapped;
          } else {
            g.localId = targetEntity.id;
            g.existedBefore = true;
          }
        } else if (existingByKey) {
          g.localId = existingByKey.id;
          g.existedBefore = true;
        } else {
          const prefix = g.type === "Task" ? "task" : g.type === "Artifact" ? "art" : "obj";
          g.localId = newOpaqueId(prefix);
        }
      }
      const groupByTypeKey = new Map<string, Group>();
      for (const g of groups.values()) groupByTypeKey.set(`${g.type}:${g.entityKey}`, g);

      // Materialize local payloads and cascade-drop items referencing groups with no viable items.
      // Pinned-revision targets check local entity reference viability here; exact revision resolution happens at insert time.
      const survivors = new Map<string, Group>(groups);
      const lookupSurvivor: LookupTargetLocalId = (key, type) => {
        const g = survivors.get(`${type}:${key}`);
        if (g && !g.mappingInvalid) return g.localId;
        const ex = getEntityByKey(db, type, projectScope, key);
        return ex ? ex.id : null;
      };
      const lookupRevByDigest: LookupRevisionByDigest = (localTargetId, t, revDigest) => findLocalRevisionByTargetDigest(db, localTargetId, t, revDigest);
      const materialized = new Map<string, Record<string, unknown> | null>();
      for (let pass = 0; pass <= groups.size; pass++) {
        materialized.clear();
        for (const g of survivors.values()) {
          for (const it of g.items) {
            const key = srcKeyOf(it.type, it.id, it.revision);
            const lp = g.mappingInvalid ? null : fromExportPayload(it.type, it.entityKey, it.payload, projectScope, lookupSurvivor, hasPinnedTargetRef(it) ? () => 1 : undefined);
            materialized.set(key, lp);
          }
        }
        let changed = false;
        for (const g of [...survivors.values()]) {
          if (g.mappingInvalid) {
            for (const it of g.items) { materialized.set(srcKeyOf(it.type, it.id, it.revision), null); }
            survivors.delete(g.key);
            changed = true;
            continue;
          }
          const viable = g.items.filter((it) => materialized.get(srcKeyOf(it.type, it.id, it.revision)) !== null);
          if (viable.length === 0) { survivors.delete(g.key); changed = true; }
        }
        if (!changed) break;
      }

      const unresolved: Array<Record<string, unknown>> = manifest.unresolved.map((u) => ({ ...u, sourceManifestUnresolved: true }));
      const conflicts: Array<Record<string, unknown>> = [];
      const unresolvedKeys = new Set<string>();
      const itemsOut: Array<Record<string, unknown>> = [];
      const resolvedMap = new Map<string, { localId: string; localRevision: number; type: string; entityKey: string }>();
      const groupProgress = new Map<string, { matchedOnce: boolean; insertedCount: number }>();
      for (const g of survivors.values()) groupProgress.set(g.key, { matchedOnce: false, insertedCount: 0 });

      const processItem = (g: Group, it: ManifestItem, localPayload: Record<string, unknown>) => {
        const prog = groupProgress.get(g.key)!;
        const existingRev = findLocalRevisionByDigest(db, g.localId, it.payloadDigest);
        let localRevision: number;
        let created: boolean;
        if (existingRev !== null) {
          localRevision = existingRev;
          created = false;
          prog.matchedOnce = true;
        } else if (g.existedBefore && !prog.matchedOnce && prog.insertedCount === 0) {
          conflicts.push({ sourceType: it.type, sourceId: it.id, sourceRevision: it.revision, entityKey: it.entityKey, reason: "existing_logical_key_content_differs" });
          unresolvedKeys.add(srcKeyOf(it.type, it.id, it.revision));
          unresolved.push({ type: it.type, id: it.id, revision: it.revision, entityKey: it.entityKey, reason: "conflict_not_overwritten" });
          return;
        } else {
          localRevision = insertLocalRevisionRow(db, g.localId, g.type, projectScope, g.entityKey, localPayload);
          created = true;
          prog.insertedCount += 1;
          prog.matchedOnce = true;
        }
        resolvedMap.set(srcKeyOf(it.type, it.id, it.revision), { localId: g.localId, localRevision, type: it.type, entityKey: it.entityKey });
        itemsOut.push({ sourceType: it.type, sourceId: it.id, sourceRevision: it.revision, entityKey: it.entityKey, localId: g.localId, localRevision, created });
      };

      // Pass A: insert items without pinned-revision target refs first so referenced local revisions exist in DB.
      for (const g of survivors.values()) {
        for (const it of g.items) {
          if (hasPinnedTargetRef(it)) continue;
          const lp = fromExportPayload(it.type, it.entityKey, it.payload, projectScope, lookupSurvivor, lookupRevByDigest);
          if (lp) processItem(g, it, lp);
        }
      }
      // Pass B: fixed-point resolution of explicit historical target revisions against restored local revisions.
      let pending = [...survivors.values()].flatMap((g) => g.items.filter((it) => hasPinnedTargetRef(it)).map((it) => ({ g, it })));
      for (let round = 0; round <= pending.length && pending.length > 0; round++) {
        const nextPending: Array<{ g: Group; it: ManifestItem }> = [];
        let progressed = false;
        for (const { g, it } of pending) {
          const lp = fromExportPayload(it.type, it.entityKey, it.payload, projectScope, lookupSurvivor, lookupRevByDigest);
          if (!lp) { nextPending.push({ g, it }); continue; }
          processItem(g, it, lp);
          progressed = true;
        }
        pending = nextPending;
        if (!progressed) break;
      }

      for (const it of manifest.items) {
        const k = srcKeyOf(it.type, it.id, it.revision);
        if (resolvedMap.has(k) || unresolvedKeys.has(k)) continue;
        const g = groupByTypeKey.get(`${it.type}:${it.entityKey}`);
        const reason = g?.mappingInvalid ? "mapping_target_missing_or_mismatch"
          : hasPinnedTargetRef(it) && g && survivors.has(g.key) ? "target_revision_unresolved_not_restored"
          : "local_reference_unresolved_not_restored";
        unresolvedKeys.add(k);
        unresolved.push({ type: it.type, id: it.id, revision: it.revision, entityKey: it.entityKey, reason });
      }

      let relationsCreated = 0;
      for (const rel of manifest.relations) {
        const a = resolvedMap.get(srcKeyOf(rel.from.type, rel.from.id, rel.from.revision));
        const b = resolvedMap.get(srcKeyOf(rel.to.type, rel.to.id, rel.to.revision));
        if (!a || !b || rel.from.type !== a.type || rel.to.type !== b.type) {
          unresolved.push({ kind: "relation", reason: "relation_endpoint_unresolved_or_not_restored", relationKind: rel.kind });
          continue;
        }
        const exists = db.prepare("SELECT relation_id FROM relations WHERE project_scope = ? AND from_type = ? AND from_id = ? AND from_revision = ? AND kind = ? AND to_type = ? AND to_id = ? AND to_revision = ? AND basis_ref = ?")
          .get(projectScope, a.type, a.localId, a.localRevision, rel.kind, b.type, b.localId, b.localRevision, rel.basisRef);
        if (exists) continue;
        db.prepare("INSERT INTO relations (relation_id, project_scope, from_type, from_id, from_revision, to_type, to_id, to_revision, kind, basis_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(newOpaqueId("rel"), projectScope, a.type, a.localId, a.localRevision, b.type, b.localId, b.localRevision, rel.kind, rel.basisRef, new Date().toISOString());
        relationsCreated += 1;
      }

      const hasIssues = conflicts.length > 0 || unresolved.length > 0;
      const status: OperationResult["status"] = !hasIssues ? "ok" : itemsOut.length > 0 ? "partial" : "blocked";
      const issues = [];
      if (conflicts.length > 0) issues.push(makeIssue(ISSUE_CODES.REVISION_CONFLICT, scope, "after_check", "目标库存在内容冲突，未覆盖原确认；冲突项已列于 conflicts/unresolved"));
      if (unresolved.length > 0) issues.push(makeIssue(ISSUE_CODES.ENDPOINT_UNKNOWN, scope, "after_check", "存在未恢复或来源清单未决项，已逐项列于 unresolved"));
      const result: OperationResult = { status, data: { items: itemsOut, unresolved, conflicts, relationsCreated }, issues };
      saveReceipt(db, ctx, projectScope, result);
      return result;
    });
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "交接恢复失败")] };
  }
}

function evaluateOriginal(root: string, sourceRef: string | null, expectedSha: string | null | undefined) {
  if (!sourceRef || !sourceRef.startsWith("file:")) {
    return { original: "record_restored_original_unverified", permission: "not_checked_external", version: "unverified", originalState: "unverified_external_ref" };
  }
  const rel = sourceRef.slice("file:".length);
  let p: { abs: string; rel: string };
  try { p = resolveWithinRoot(root, rel, "handoff.verify"); } catch {
    return { original: "not_accessible", permission: "denied", version: "unverified", originalState: "not_accessible" };
  }
  if (!existsSync(p.abs)) {
    return { original: "missing", permission: "allowed", version: "unverified", originalState: "missing" };
  }
  let st;
  try { st = statSync(p.abs); } catch {
    return { original: "not_accessible", permission: "denied", version: "unverified", originalState: "not_accessible" };
  }
  if (!st.isFile() || (st.mode & 0o444) === 0) {
    return { original: "not_accessible", permission: "denied", version: "unverified", originalState: "not_accessible" };
  }
  let buf: Buffer;
  try {
    accessSync(p.abs, fsConstants.R_OK);
    buf = readFileSync(p.abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EACCES" || code === "EPERM") return { original: "not_accessible", permission: "denied", version: "unverified", originalState: "not_accessible" };
    return { original: "record_restored_original_unverified", permission: "allowed", version: "unverified", originalState: "insufficient_evidence" };
  }
  const actualSha = sha256Hex(buf);
  if (typeof expectedSha === "string" && /^[0-9a-f]{64}$/.test(expectedSha)) {
    if (actualSha === expectedSha) return { original: "found_verified", permission: "allowed", version: "matched", originalState: "found_verified" };
    return { original: "found_verified", permission: "allowed", version: "changed", originalState: "version_changed" };
  }
  return { original: "found_verified", permission: "allowed", version: "unverified", originalState: "insufficient_evidence" };
}

export async function runHandoffVerify(ctx: OperationContext): Promise<OperationResult> {
  const scope = "handoff.verify";
  const opened = await openOpWorkspace(ctx, "workspace.read");
  if (!isOpened(opened)) return opened as OperationResult;
  const { sqlite, binding, root } = opened;
  let db: any = null;
  try {
    const mf = readJsonFileInside(root, (ctx.request.input as { manifestRef?: unknown }).manifestRef, scope);
    const manifest = parseManifest(mf.json, scope);
    if (!projectAllowed(binding, manifest.projectScope)) throw new WorkspaceIssueError("blocked", ISSUE_CODES.SCOPE_DENIED, scope, "交接清单项目范围超出当前绑定范围");
    const mapping = readMapping(root, (ctx.request.input as { mappingRef?: unknown }).mappingRef, scope);
    db = await openWorkspaceReadOnly(sqlite, root);
    const projectScope = manifest.projectScope;

    const checks: Array<Record<string, any>> = [];
    const unresolved: Array<Record<string, unknown>> = [];
    const conflicts: Array<Record<string, unknown>> = [];
    const bySrcKey = new Map<string, { check: Record<string, any>; localId: string | null; localRevision: number | null }>();

    for (const it of manifest.items) {
      const key = srcKeyOf(it.type, it.id, it.revision);
      const mappedId = mapping[key] ?? mapping[`${it.type}:${it.id}`];
      let entity: EntityRow | undefined;
      if (mappedId && mappedId !== "NEW") entity = getEntityById(db, mappedId);
      if (!entity) entity = getEntityByKey(db, it.type, projectScope, it.entityKey);
      if (entity && (entity.type !== it.type || entity.project_scope !== projectScope)) entity = undefined;

      let recordState: "matched" | "mismatch" | "missing" = "missing";
      let localRevision: number | null = null;
      if (!entity) {
        recordState = "missing";
      } else {
        const matchedRev = findLocalRevisionByDigest(db, entity.id, it.payloadDigest);
        if (matchedRev !== null) { recordState = "matched"; localRevision = matchedRev; }
        else recordState = "mismatch";
      }
      const orig = evaluateOriginal(root, it.sourceRef ?? (typeof it.payload.sourceRef === "string" ? it.payload.sourceRef as string : null), it.originalSha256);
      const check: Record<string, any> = {
        type: it.type, id: it.id, revision: it.revision, entityKey: it.entityKey,
        state: "pending", localId: entity?.id ?? null, localRevision, recordState, originalState: orig.originalState,
        layers: { record: recordState, relations: "not_applicable", original: orig.original, permission: orig.permission, version: orig.version, businessRecheck: "not_reexecuted" },
      };
      checks.push(check);
      bySrcKey.set(key, { check, localId: entity?.id ?? null, localRevision });
    }

    const relationChecks: Array<Record<string, unknown>> = [];
    const incidentBad = new Set<string>();
    for (const rel of manifest.relations) {
      const a = bySrcKey.get(srcKeyOf(rel.from.type, rel.from.id, rel.from.revision));
      const b = bySrcKey.get(srcKeyOf(rel.to.type, rel.to.id, rel.to.revision));
      let state = "endpoint_unresolved";
      if (a && b && a.localId && b.localId && a.localRevision !== null && b.localRevision !== null && a.check.layers.record === "matched" && b.check.layers.record === "matched") {
        const row = db.prepare("SELECT relation_id FROM relations WHERE project_scope = ? AND from_type = ? AND from_id = ? AND from_revision = ? AND kind = ? AND to_type = ? AND to_id = ? AND to_revision = ?")
          .get(projectScope, rel.from.type, a.localId, a.localRevision, rel.kind, rel.to.type, b.localId, b.localRevision);
        state = row ? "matched" : "missing";
      }
      relationChecks.push({ kind: rel.kind, from: { type: rel.from.type, revision: rel.from.revision }, to: { type: rel.to.type, revision: rel.to.revision }, state });
      if (state !== "matched") {
        if (a) incidentBad.add(srcKeyOf(rel.from.type, rel.from.id, rel.from.revision));
        if (b) incidentBad.add(srcKeyOf(rel.to.type, rel.to.id, rel.to.revision));
      }
    }
    for (const it of manifest.items) {
      const key = srcKeyOf(it.type, it.id, it.revision);
      const hasIncident = manifest.relations.some((r) =>
        (r.from.type === it.type && r.from.id === it.id && r.from.revision === it.revision) || (r.to.type === it.type && r.to.id === it.id && r.to.revision === it.revision));
      const c = checks.find((x) => x.type === it.type && x.id === it.id && x.revision === it.revision)!;
      c.layers.relations = hasIncident ? (incidentBad.has(key) ? "mismatch" : "matched") : "not_applicable";
      if (c.recordState === "missing") c.state = "missing";
      else if (c.recordState === "mismatch") c.state = "mismatch";
      else if (c.layers.relations === "mismatch") c.state = "relation_mismatch";
      else if (c.originalState === "missing") c.state = "original_missing";
      else if (c.originalState === "not_accessible") c.state = "original_not_accessible";
      else if (c.originalState === "version_changed") c.state = "version_changed";
      else if (c.layers.original !== "found_verified" || c.layers.version !== "matched") c.state = "original_unverified";
      else c.state = "matched";

      if (c.recordState === "missing") unresolved.push({ type: it.type, id: it.id, revision: it.revision, entityKey: it.entityKey, reason: "record_missing_in_target" });
      else if (c.recordState === "mismatch") conflicts.push({ type: it.type, id: it.id, entityKey: it.entityKey, reason: "content_differs_from_manifest" });
      if (c.state === "original_missing") unresolved.push({ type: it.type, id: it.id, entityKey: it.entityKey, reason: "original_missing_in_target", sourceRef: it.sourceRef });
      else if (c.state === "original_not_accessible") unresolved.push({ type: it.type, id: it.id, entityKey: it.entityKey, reason: "original_not_accessible" });
      else if (c.state === "version_changed") unresolved.push({ type: it.type, id: it.id, entityKey: it.entityKey, reason: "original_version_changed_requires_reverification", sourceRef: it.sourceRef });
      else if (c.state === "original_unverified") unresolved.push({ type: it.type, id: it.id, entityKey: it.entityKey, reason: "original_pending_verification_or_insufficient_baseline", originalState: c.originalState });
    }
    for (const rc of relationChecks) {
      if (rc.state === "missing") unresolved.push({ kind: "relation", reason: "relation_missing_in_target", relationKind: rc.kind });
      else if (rc.state !== "matched") unresolved.push({ kind: "relation", reason: "manifest_relation_endpoint_unresolved", relationKind: rc.kind });
    }
    const badRelations = relationChecks.some((r) => r.state !== "matched");

    const allMatched = checks.length > 0 && checks.every((c) => c.state === "matched") && !badRelations;
    const allRecordsMissing = checks.length > 0 && checks.every((c) => c.recordState === "missing");
    if (allMatched) {
      return { status: "ok", data: { checks, relationChecks, unresolved, conflicts, limitations: ["business_counterexample_recheck_not_executed", "local_original_check_scope_existence_permission_and_content_sha256"] }, issues: [] };
    }
    if (allRecordsMissing) {
      return { status: "blocked", data: { checks, relationChecks, unresolved, conflicts, limitations: ["business_counterexample_recheck_not_executed"] }, issues: [makeIssue(ISSUE_CODES.REFERENCE_MISSING, scope, "after_check", "交接对象记录未在目标工作空间找到")] };
    }
    const issues = [];
    if (checks.some((c) => c.state === "missing" || c.state === "original_missing")) issues.push(makeIssue(ISSUE_CODES.REFERENCE_MISSING, scope, "after_check", "部分工程记录或本地原件未找到，已分项列于 checks/unresolved"));
    if (checks.some((c) => c.state === "version_changed")) issues.push(makeIssue(ISSUE_CODES.VERSION_CHANGED, scope, "after_check", "部分原件内容版本已变化，需重新核验业务结论"));
    if (checks.some((c) => c.state === "original_not_accessible")) issues.push(makeIssue(ISSUE_CODES.SCOPE_DENIED, scope, "after_check", "部分原件当前不可访问或权限不足（未按不存在处理）"));
    if (checks.some((c) => c.state === "mismatch" || c.state === "relation_mismatch")) issues.push(makeIssue(ISSUE_CODES.REVISION_CONFLICT, scope, "after_check", "部分目标记录或工程关系与交接清单不一致"));
    if (checks.some((c) => c.state === "original_unverified")) issues.push(makeIssue(ISSUE_CODES.EVIDENCE_INCOMPLETE, scope, "after_check", "部分原件尚未具备核验能力或缺少版本基线，保留待核状态"));
    if (badRelations) issues.push(makeIssue(ISSUE_CODES.ENDPOINT_UNKNOWN, scope, "after_check", "部分交接关系端点未恢复或无法核验，已列于 unresolved"));
    const limitations = [
      "business_counterexample_recheck_not_executed",
      ...(checks.some((c) => c.originalState === "unverified_external_ref") ? ["external_original_verification_pending_reference_capability"] : []),
      "local_original_check_scope_existence_permission_and_content_sha256",
    ];
    return { status: "partial", data: { checks, relationChecks, unresolved, conflicts, limitations }, issues };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "交接复验失败")] };
  } finally { if (db) { try { db.close(); } catch {} } }
}
