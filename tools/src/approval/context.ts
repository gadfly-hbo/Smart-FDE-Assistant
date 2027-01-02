import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { REFERENCE_CHECK_ACTION, REFERENCE_INSPECT_ACTION, REFERENCE_VERIFY_ACTION, REFERENCE_OPERATIONS, type ReferenceOperation } from "../core/binding.ts";

export const WORKSPACE_READ_ACTION = "workspace.read";
export const WORKSPACE_WRITE_ACTION = "workspace.write";
export const DEFAULT_GRANT_TTL_MS = 4 * 3600 * 1000;
export const DEFAULT_DENIAL_COOLDOWN_MS = 60_000;

export type GrantPresetName = "inspect_only" | "history_read" | "project_write" | "one_time_init";

export const READ_HISTORY_C04_OPS = [
  "workspace.inspect",
  "task.find",
  "artifact.find",
  "object.find",
  "trace.show",
  "impact.show",
] as const;

export const DAILY_WRITE_C04_OPS = [
  "task.register",
  "artifact.register",
  "object.register",
  "relation.add",
  "revision.record",
] as const;

export interface PresetGrantSpec {
  preset: GrantPresetName;
  label: string;
  sessionScoped: boolean;
  perTimeOnly: boolean;
  requiresProjectScope: boolean;
  confirmButtonLabel: string;
  approvedOperations: string[];
  readOperations: string[];
  writeOperations: string[];
  actions: string[];
}

/** Authoritative preset -> fixed C04 operations and underlying actions. Socket/model fields can only select preset, never define operation lists. */
export const GRANT_PRESET_SPECS: Record<GrantPresetName, PresetGrantSpec> = {
  inspect_only: {
    preset: "inspect_only",
    label: "仅检查工作空间（只读：workspace.inspect）",
    sessionScoped: true,
    perTimeOnly: false,
    requiresProjectScope: false,
    confirmButtonLabel: "同意只读",
    approvedOperations: ["workspace.inspect"],
    readOperations: ["workspace.inspect"],
    writeOperations: [],
    actions: [WORKSPACE_READ_ACTION],
  },
  history_read: {
    preset: "history_read",
    label: "查阅历史工程记录（只读查询与追溯）",
    sessionScoped: true,
    perTimeOnly: false,
    requiresProjectScope: true,
    confirmButtonLabel: "同意只读",
    approvedOperations: [...READ_HISTORY_C04_OPS],
    readOperations: [...READ_HISTORY_C04_OPS],
    writeOperations: [],
    actions: [WORKSPACE_READ_ACTION],
  },
  project_write: {
    preset: "project_write",
    label: "项目日常工程查询与登记（只读查询 + 日常工程写入）",
    sessionScoped: true,
    perTimeOnly: false,
    requiresProjectScope: true,
    confirmButtonLabel: "同意读写",
    approvedOperations: [...READ_HISTORY_C04_OPS, ...DAILY_WRITE_C04_OPS],
    readOperations: [...READ_HISTORY_C04_OPS],
    writeOperations: [...DAILY_WRITE_C04_OPS],
    actions: [WORKSPACE_READ_ACTION, WORKSPACE_WRITE_ACTION],
  },
  one_time_init: {
    preset: "one_time_init",
    label: "一次性工作空间初始化（workspace.init 单次批准）",
    sessionScoped: false,
    perTimeOnly: true,
    requiresProjectScope: false,
    confirmButtonLabel: "同意初始化",
    approvedOperations: ["workspace.init"],
    readOperations: [],
    writeOperations: [],
    actions: [],
  },
};

export function normalizePresetName(raw: unknown): GrantPresetName | null {
  if (raw === undefined || raw === null || raw === "") return "inspect_only";
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase().replaceAll("-", "_");
  if (key === "inspect" || key === "inspect_only") return "inspect_only";
  if (key === "history" || key === "read" || key === "history_read") return "history_read";
  if (key === "write" || key === "daily_write" || key === "project_write") return "project_write";
  if (key === "init" || key === "one_time_init" || key === "workspace_init") return "one_time_init";
  return null;
}

export interface OneTimeInitApproval {
  initApprovalId: string;
  contextKey: string;
  realRoot: string;
  dirDev: number | null;
  dirIno: number | null;
  enterpriseRef: string;
  projectScope: string;
  identityInitialized: boolean;
  workspaceId: string | null;
  expiresAt: number;
  approvedAt: number;
  approvalNonce: string;
  requestEpoch: number;
  consumed: boolean;
  source: "macos_native_dialog";
}

export interface CommitInitApprovalFields {
  realRoot: string;
  enterpriseRef: string;
  projectScope: string;
  identityInitialized: boolean;
  workspaceId: string | null;
  approvalNonce: string;
  requestEpoch: number;
  ttlMs?: number;
}

export interface ContextGrant {
  grantId: string;
  contextKey: string;
  enterpriseRef: string;
  projectScope: string;
  allowedRoots: string[];
  actions: string[];
  approvedOperations: string[];
  preset: GrantPresetName;
  expiresAt: number;
  generation: number;
  approvedAt: number;
  approvalNonce: string;
  identityInitialized: boolean;
  workspaceId: string | null;
  source: "macos_native_dialog";
}

export interface ApprovalContextStoreOptions {
  pid?: number;
  ttlMs?: number;
  denialCooldownMs?: number;
  nowFn?: () => number;
}

export interface PublicGrantStatus {
  contextKey: string;
  state: "active" | "expired" | "revoked_or_denied" | "cooldown" | "none";
  preset?: GrantPresetName;
  presetLabel?: string;
  enterpriseRef?: string;
  workspaceId?: string | null;
  allowedRoot?: string;
  projectScope?: string;
  actions?: string[];
  approvedOperations?: string[];
  expiresAt?: number;
  remainingMs?: number;
  initApproval?: PublicInitApprovalStatus | null;
  referenceApprovals?: PublicReferenceApprovalStatus[];
}

export interface PublicInitApprovalStatus {
  initApprovalId: string;
  realRoot: string;
  enterpriseRef: string;
  identityInitialized: boolean;
  expiresAt: number;
  remainingMs: number;
  note: string;
}

export interface CommitGrantFields {
  enterpriseRef: string;
  projectScope: string;
  allowedRootReal: string;
  approvalNonce: string;
  identityInitialized: boolean;
  workspaceId: string | null;
  preset?: GrantPresetName;
}

/* ---------------------------------------------------------------------------------------------
 * SFDE-07 (B03-1C-02-A / B1) · reference.* dedicated trusted approval
 *
 * Orthogonal to the four workspace presets: no preset, workspace grant, generic "read" or wildcard
 * action ever produces or widens a reference approval. One approval = one subject (contextKey),
 * ONE enterprise, ONE concrete project, controlled endpoint, ONE purpose, an expiry capped at the
 * session default (30 min), and — since B1 — ONE explicitly listed finite set of stable target refs
 * plus ONE explicit subset of the three T03 operations (default: `reference.inspect` only, the
 * B03-1C-02-A single-target form). Within that scope a request may verify any subset; a request
 * that needs more (another target, another operation, another purpose) is refused and needs a new
 * approval. Two approvals are never stitched together to serve one request.
 * B1-FIX R02: ONE session (context) holds ONE enterprise/project reference scope at a time. While
 * any approval of the context is active, an approval request for another enterprise or project is
 * refused before any dialog or epoch change; the user must revoke the existing approvals explicitly
 * and approve again. Nothing is ever selected across scopes: execution picks only among the
 * approvals of the context's single scope (fail closed if there were several), a renewal replaces
 * only an approval of the identical scope and logical key, and a revoked scope is never restored.
 * It is never inherited across sessions (no process fallback). A reliable session is mandatory:
 * process + target + purpose cannot prove that a later call is the user's original request, so a
 * process-key approval is refused and nothing is left that a later same-parameter call could claim.
 * ---------------------------------------------------------------------------------------------
 */

export const REFERENCE_INSPECT_OPERATION: typeof REFERENCE_INSPECT_ACTION = REFERENCE_INSPECT_ACTION;
/** B1: the two batch operations of T03; each is its own operation and its own exact action. */
export const REFERENCE_CHECK_OPERATION: typeof REFERENCE_CHECK_ACTION = REFERENCE_CHECK_ACTION;
export const REFERENCE_VERIFY_OPERATION: typeof REFERENCE_VERIFY_ACTION = REFERENCE_VERIFY_ACTION;
/** Upper bound of explicitly listed targets in ONE approval (and in ONE batch request): the user must be able to read the whole scope in the confirmation. */
export const REFERENCE_TARGET_LIMIT = 32;
/** Hard ceiling for a reference.inspect approval inside one session. */
export const DEFAULT_REFERENCE_APPROVAL_TTL_MS = 30 * 60 * 1000;
/** Approval ids are generated only by this module; the pattern lets the control entry distinguish an id from a target ref. */
export const REFERENCE_APPROVAL_ID_PATTERN = /^refa_[0-9a-f]{20}$/;

export function isReferenceApprovalId(value: unknown): value is string {
  return typeof value === "string" && REFERENCE_APPROVAL_ID_PATTERN.test(value);
}

export type ReferenceApprovalScopeField = "targetRef" | "purpose" | "projectScope" | "enterpriseRef" | "operations";

export interface ReferenceApprovalScopeError {
  field: ReferenceApprovalScopeField;
  /** missing = absent/blank; wildcard = present but not one concrete enterprise/project/request; invalid = duplicated/oversized/unknown set entry. */
  kind: "missing" | "wildcard" | "invalid";
  code: string;
  message: string;
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function isExplicitRequestToken(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const v = value.trim();
  return v.length > 0 && v.length <= 256 && v !== "*" && !hasControlChars(v);
}

function isConcreteScopeToken(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const v = value.trim();
  return v.length > 0 && v.length <= 256 && !v.includes("*") && !hasControlChars(v);
}

/** Set equality of two string lists (order-insensitive), used for the logical scope of an approval. */
export function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

/** Canonical logical-scope key of one approval: context + purpose + target set + operation subset. */
export function referenceApprovalScopeKey(a: { contextKey: string; purpose: string; targetRefs: readonly string[]; operations: readonly string[] }): string {
  return JSON.stringify([a.contextKey, a.purpose, [...a.targetRefs].sort(), [...a.operations].sort()]);
}

export type ReferenceTargetsNormalization =
  | { ok: true; targets: string[] }
  | { ok: false; field: "targetRef"; kind: "missing" | "wildcard" | "invalid"; code: string; message: string };

/**
 * B1: the explicit finite target set of one approval (or of one batch request). Accepts the A form
 * (one string) or a list. Rejects empty/blank, `*` or any `*`-bearing entry, control characters,
 * non-strings, duplicates (an ambiguous scope) and more than REFERENCE_TARGET_LIMIT entries. Order
 * is preserved as given (it is what the user saw); duplicates are compared after trimming.
 */
export function normalizeReferenceTargets(raw: unknown): ReferenceTargetsNormalization {
  const list: unknown[] = Array.isArray(raw) ? raw : [raw];
  const missing = (message: string): ReferenceTargetsNormalization => ({ ok: false, field: "targetRef", kind: "missing", code: "REFERENCE_REQUIRED", message });
  const wildcard = (message: string): ReferenceTargetsNormalization => ({ ok: false, field: "targetRef", kind: "wildcard", code: "REFERENCE_REQUIRED", message });
  if (list.length === 0) return missing("引用专项批准须列出至少一条明确的目标引用（--reference <ref>，可重复），不能为空");
  const out: string[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim() === "*") {
      return wildcard("引用专项批准须逐条列出明确的目标引用（--reference <ref>），不能为空或 *");
    }
    if (!isConcreteScopeToken(item)) {
      return missing("引用专项批准须逐条列出明确的目标引用（--reference <ref>，可重复，每条 1～256 个可见字符），不能为空、* 或含控制字符");
    }
    const v = item.trim();
    if (out.includes(v)) {
      return { ok: false, field: "targetRef", kind: "invalid", code: "REFERENCE_SCOPE_INVALID", message: "引用专项批准的目标列表含重复项，范围模糊；未发起确认，未改变现有授权" };
    }
    out.push(v);
  }
  if (out.length > REFERENCE_TARGET_LIMIT) {
    return { ok: false, field: "targetRef", kind: "invalid", code: "REFERENCE_SCOPE_INVALID", message: `单次引用专项批准最多显式列出 ${REFERENCE_TARGET_LIMIT} 条目标引用，以便在确认框内完整核对；未发起确认，未改变现有授权` };
  }
  return { ok: true, targets: out };
}

export type ReferenceOperationsNormalization =
  | { ok: true; operations: ReferenceOperation[] }
  | { ok: false; field: "operations"; kind: "missing" | "wildcard" | "invalid"; code: string; message: string };

/**
 * B1: the explicit operation subset of one approval. Absent = `reference.inspect` only (the A
 * single-target form). Accepts full names (`reference.check`) or short aliases (`inspect`,
 * `check`, `verify`); rejects unknown names, duplicates and empty lists. Result is in canonical
 * T03 order and never contains anything but the three reference operations.
 */
export function normalizeReferenceOperations(raw: unknown): ReferenceOperationsNormalization {
  if (raw === undefined || raw === null) return { ok: true, operations: [REFERENCE_INSPECT_ACTION] };
  const list: unknown[] = Array.isArray(raw) ? raw : [raw];
  const bad = (message: string): ReferenceOperationsNormalization => ({ ok: false, field: "operations", kind: "invalid", code: "REFERENCE_SCOPE_INVALID", message });
  if (list.length === 0) return bad("引用专项批准须至少选择一项操作（--op inspect|check|verify），不能为空");
  const out = new Set<ReferenceOperation>();
  for (const item of list) {
    const name = typeof item === "string" ? item.trim().toLowerCase() : "";
    const full = REFERENCE_OPERATIONS.find((op) => op === name || op.slice("reference.".length) === name);
    if (!full) return bad(`引用专项批准只接受 inspect / check / verify 三项操作（收到：${typeof item === "string" ? item.trim().slice(0, 32) : typeof item}）；未发起确认，未改变现有授权`);
    out.add(full);
  }
  return { ok: true, operations: REFERENCE_OPERATIONS.filter((op) => out.has(op)) };
}

/**
 * R02 (B03-1C-02-A-FIX): a reference approval is limited to ONE enterprise, ONE concrete project and
 * ONE explicit request. `*` (all projects / any enterprise), blank scopes and control characters are
 * refused before any dialog or epoch change. Workspace presets are not affected: they keep their own
 * explicit-all semantics.
 *
 * B1: the target may be one ref (A form, `targetRef`) or an explicit finite list (`targetRefs`), and
 * the operation subset may be given (`operations`, default inspect only). An empty, duplicated,
 * oversized or wildcard set is refused before any dialog exactly like a wildcard project.
 */
export function validateReferenceApprovalScope(fields: {
  targetRef?: unknown;
  targetRefs?: unknown;
  operations?: unknown;
  purpose: unknown;
  projectScope: unknown;
  enterpriseRef: unknown;
}): ReferenceApprovalScopeError | null {
  const targets = normalizeReferenceTargets(fields.targetRefs !== undefined ? fields.targetRefs : fields.targetRef);
  if (!targets.ok) return { field: targets.field, kind: targets.kind, code: targets.code, message: targets.message };
  const operations = normalizeReferenceOperations(fields.operations);
  if (!operations.ok) return { field: operations.field, kind: operations.kind, code: operations.code, message: operations.message };
  if (!isExplicitRequestToken(fields.purpose)) {
    return {
      field: "purpose",
      kind: typeof fields.purpose === "string" && fields.purpose.trim() === "*" ? "wildcard" : "missing",
      code: "REFERENCE_REQUIRED",
      message: "引用专项批准须指定明确的用途（--purpose <purpose>，不能为空或 *）",
    };
  }
  if (typeof fields.projectScope !== "string" || fields.projectScope.trim().length === 0) {
    return {
      field: "projectScope",
      kind: "missing",
      code: "PROJECT_SCOPE_REQUIRED",
      message: "引用专项批准须指定具体项目（--project <项目范围>），未发起确认",
    };
  }
  if (!isConcreteScopeToken(fields.projectScope)) {
    return {
      field: "projectScope",
      kind: "wildcard",
      code: "REFERENCE_SCOPE_INVALID",
      message: "引用专项批准只覆盖一个具体项目，不接受 * 或通配项目范围；未发起确认，未改变现有授权",
    };
  }
  if (typeof fields.enterpriseRef !== "string" || fields.enterpriseRef.trim().length === 0) {
    return {
      field: "enterpriseRef",
      kind: "missing",
      code: "ENTERPRISE_REQUIRED",
      message: "引用专项批准须指定企业标识（--enterprise <企业标识>），未发起确认",
    };
  }
  if (!isConcreteScopeToken(fields.enterpriseRef)) {
    return {
      field: "enterpriseRef",
      kind: "wildcard",
      code: "REFERENCE_SCOPE_INVALID",
      message: "引用专项批准只覆盖单一企业，不接受 * 或通配企业范围；未发起确认，未改变现有授权",
    };
  }
  return null;
}

export interface ReferenceApproval {
  referenceApprovalId: string;
  contextKey: string;
  /**
   * true = bound to a real session (sid:*). Process-key approvals are never committed or claimable
   * (R02): without a reliable session the request cannot be tied to the user's original request.
   */
  sessionBound: boolean;
  host: string;
  enterpriseRef: string;
  projectScope: string;
  /** Display/status alias: `operations[0]` in canonical T03 order. The authoritative field is `operations`. */
  operation: ReferenceOperation;
  /** B1: the explicit subset of the three T03 operations this approval covers (canonical order, never empty). */
  operations: ReferenceOperation[];
  /** Display/status alias: `targetRefs[0]`. The authoritative field is `targetRefs`. */
  targetRef: string;
  /** B1: the explicit finite set of stable target references this approval covers (non-empty, unique, ≤ REFERENCE_TARGET_LIMIT). */
  targetRefs: string[];
  purpose: string;
  /** Controlled endpoint (provider) identity shown to the user at approval time. */
  endpointId: string;
  /** Controlled-endpoint capability generation at approval time; a re-opened capability invalidates it. */
  capabilityGeneration: number;
  expiresAt: number;
  approvedAt: number;
  approvalNonce: string;
  requestEpoch: number;
  consumed: boolean;
  source: "macos_native_dialog";
}

export interface CommitReferenceApprovalFields {
  host: string;
  enterpriseRef: string;
  projectScope: string;
  /** A form: one target. Ignored when `targetRefs` is given. */
  targetRef?: string;
  /** B1 form: the explicit finite target set. */
  targetRefs?: string[];
  /** B1: operation subset; absent = `reference.inspect` only. */
  operations?: ReferenceOperation[];
  purpose: string;
  endpointId: string;
  capabilityGeneration: number;
  approvalNonce: string;
  requestEpoch: number;
  ttlMs?: number;
}

export interface ReferenceExecutionClaim {
  executionId: string;
  token: ReferenceApproval;
}

export interface PublicReferenceApprovalStatus {
  referenceApprovalId: string;
  operation: ReferenceOperation;
  operations: ReferenceOperation[];
  targetRef: string;
  targetRefs: string[];
  purpose: string;
  enterpriseRef: string;
  projectScope: string;
  endpointId: string;
  sessionBound: boolean;
  singleUse: boolean;
  expiresAt: number;
  remainingMs: number;
}

/** One reference approval as seen by the targeted revoke locator, across its whole lifecycle. */
export interface ReferenceApprovalLocation {
  referenceApprovalId: string;
  contextKey: string;
  targetRef: string;
  targetRefs: string[];
  operations: ReferenceOperation[];
  purpose: string;
  sessionBound: boolean;
  /** Still in the approval pool (approved but not claimed). */
  pooled: boolean;
  /** At least one claimed execution is alive; it may already have consulted the original end. */
  inFlight: boolean;
  executionIds: string[];
}

/**
 * In-memory only per-context authorization store with request-epoch discipline (R01/R03).
 * Epochs are per contextKey and strictly increasing; commit/failure paths verify the request's
 * epoch atomically in-process before mutating grant or failure state. Never persisted to disk.
 */
export class ApprovalContextStore {
  readonly pid: number;
  readonly ttlMs: number;
  readonly denialCooldownMs: number;
  readonly nowFn: () => number;
  private grants = new Map<string, ContextGrant>();
  private epochs = new Map<string, number>();
  private nextSeq = 1;
  private manualRevokedKeys = new Set<string>();
  private cooldowns = new Map<string, number>();
  private generationCounter = 0;
  private processManualRevoked = false;
  private knownContextKeys = new Set<string>();
  private initApprovals = new Map<string, OneTimeInitApproval>();
  private activeInitExecutions = new Map<string, { contextKey: string; token: OneTimeInitApproval; revoked: boolean }>();
  private referenceApprovals = new Map<string, ReferenceApproval>();
  private activeReferenceExecutions = new Map<string, { contextKey: string; token: ReferenceApproval; revoked: boolean }>();

  constructor(opts: ApprovalContextStoreOptions = {}) {
    this.pid = opts.pid ?? process.pid;
    this.ttlMs = opts.ttlMs ?? DEFAULT_GRANT_TTL_MS;
    this.denialCooldownMs = opts.denialCooldownMs ?? DEFAULT_DENIAL_COOLDOWN_MS;
    this.nowFn = opts.nowFn ?? (() => Date.now());
  }

  processKey(): string {
    return `stdio:${this.pid}`;
  }

  contextKeyForMeta(meta: unknown): string {
    const sid = meta && typeof meta === "object" && !Array.isArray(meta)
      ? (meta as Record<string, unknown>)["com.qoder/turnContext.sessionId"]
      : null;
    const key = typeof sid === "string" && sid.trim().length > 0 ? `sid:${sid.trim()}` : this.processKey();
    this.knownContextKeys.add(key);
    return key;
  }

  /** Register/normalize a context key supplied by the user control entry (supports bare sessionId or sid:...). */
  normalizeContextKey(input: string): string {
    const t = String(input ?? "").trim();
    if (!t) return this.processKey();
    if (t.startsWith("sid:") || t === this.processKey()) return t;
    return `sid:${t}`;
  }

  knownContexts(): string[] {
    return [...this.knownContextKeys].sort();
  }

  /**
   * Resolve control target. Returns single contextKey when unambiguous; null when multiple
   * distinct contexts exist and caller did not explicitly specify one.
   */
  resolveControlTargetContext(explicitContext?: string | null): string | null {
    if (typeof explicitContext === "string" && explicitContext.trim()) {
      const k = this.normalizeContextKey(explicitContext);
      this.knownContextKeys.add(k);
      return k;
    }
    if (this.knownContextKeys.size === 1) return [...this.knownContextKeys][0];
    if (this.knownContextKeys.size === 0) {
      const pk = this.processKey();
      this.knownContextKeys.add(pk);
      return pk;
    }
    return null;
  }

  private processFallbackAllowed(contextKey: string): boolean {
    if (!contextKey.startsWith("sid:")) return false;
    let sidCount = 0;
    for (const k of this.knownContextKeys) if (k.startsWith("sid:")) sidCount += 1;
    return sidCount <= 1;
  }

  private ownRevokedFlag(contextKey: string): boolean {
    if (this.manualRevokedKeys.has(contextKey)) return true;
    return contextKey === this.processKey() && this.processManualRevoked;
  }

  /** Explicit context with its own record or explicit revoke/deny/identity invalidation NEVER falls back to process grant. */
  private canUseProcessFallback(contextKey: string): boolean {
    if (contextKey === this.processKey()) return false;
    if (this.grants.has(contextKey)) return false; // own grant exists (even expired) -> never fall back
    if (this.manualRevokedKeys.has(contextKey)) return false; // explicitly revoked/denied/identity-invalidated -> never inherit
    if (!this.processFallbackAllowed(contextKey)) return false;
    if (this.processManualRevoked || this.manualRevokedKeys.has(this.processKey())) return false;
    return this.grants.has(this.processKey());
  }

  private findActiveEntry(contextKey: string): ContextGrant | null {
    const now = this.nowFn();
    const own = this.grants.get(contextKey) ?? null;
    if (own) {
      if (!this.ownRevokedFlag(contextKey) && own.expiresAt > now) return own;
      return null; // own grant revoked or expired: never fall back to process
    }
    if (this.canUseProcessFallback(contextKey)) {
      const proc = this.grants.get(this.processKey()) ?? null;
      if (proc && !this.ownRevokedFlag(this.processKey()) && proc.expiresAt > now) return proc;
    }
    return null;
  }

  private isContextDeniedFlagged(contextKey: string): boolean {
    if (this.ownRevokedFlag(contextKey)) return true;
    if (this.grants.has(contextKey)) return false;
    // Only contexts eligible for process fallback inherit process-level revoke/deny state.
    if (contextKey !== this.processKey() && this.processFallbackAllowed(contextKey) && !this.grants.has(contextKey)) {
      if (this.processManualRevoked || this.manualRevokedKeys.has(this.processKey())) return true;
    }
    return false;
  }

  private hasOwnOrEligibleProcessEntry(contextKey: string): boolean {
    if (this.grants.has(contextKey)) return true;
    return this.canUseProcessFallback(contextKey);
  }

  getActiveGrant(contextKey: string): ContextGrant | null {
    const g = this.findActiveEntry(contextKey);
    if (!g) return null;
    return { ...g, allowedRoots: [...g.allowedRoots], actions: [...g.actions], approvedOperations: [...g.approvedOperations] };
  }

  private activeInitEntry(contextKey: string): OneTimeInitApproval | null {
    const t = this.initApprovals.get(contextKey) ?? null;
    if (!t || t.consumed || t.expiresAt <= this.nowFn()) return null;
    if (!this.isRequestCurrent(contextKey, t.requestEpoch)) return null;
    return t;
  }

  getActiveInitApproval(contextKey: string): OneTimeInitApproval | null {
    const t = this.activeInitEntry(contextKey);
    return t ? { ...t } : null;
  }

  commitUserApprovedInit(contextKey: string, expectedEpoch: number, fields: CommitInitApprovalFields): OneTimeInitApproval | null {
    if (!this.isRequestCurrent(contextKey, expectedEpoch)) return null;
    let dirDev: number | null = null;
    let dirIno: number | null = null;
    try {
      const st = lstatSync(fields.realRoot);
      if (st.isDirectory() && !st.isSymbolicLink()) { dirDev = st.dev; dirIno = st.ino; }
    } catch { return null; }
    if (dirDev === null || dirIno === null) return null;
    const now = this.nowFn();
    this.generationCounter += 1;
    const token: OneTimeInitApproval = {
      initApprovalId: `init_${randomBytes(10).toString("hex")}`,
      contextKey,
      realRoot: fields.realRoot,
      dirDev,
      dirIno,
      enterpriseRef: fields.enterpriseRef,
      projectScope: fields.projectScope,
      identityInitialized: Boolean(fields.identityInitialized),
      workspaceId: fields.identityInitialized ? fields.workspaceId : null,
      expiresAt: now + (fields.ttlMs ?? Math.min(this.ttlMs, 15 * 60 * 1000)),
      approvedAt: now,
      approvalNonce: fields.approvalNonce,
      requestEpoch: expectedEpoch,
      consumed: false,
      source: "macos_native_dialog",
    };
    this.initApprovals.set(contextKey, token);
    return { ...token };
  }

  /** Discard an UNCLAIMED init approval (e.g. failed post-dialog recheck). Never touches session grants or epoch. */
  consumeInitApproval(contextKey: string, initApprovalId: string): OneTimeInitApproval | null {
    const t = this.activeInitEntry(contextKey);
    if (!t || t.initApprovalId !== initApprovalId) return null;
    this.initApprovals.delete(contextKey);
    t.consumed = true;
    return { ...t };
  }

  /**
   * Atomically claim an init approval for ONE execution. Removed from available pool BEFORE any precheck/IO,
   * so precheck failure, concurrency race or execution failure can never reuse it. Returns immutable snapshot.
   */
  claimInitApproval(contextKey: string): OneTimeInitApproval | null {
    const raw = this.initApprovals.get(contextKey);
    if (raw && (raw.consumed || raw.expiresAt <= this.nowFn())) {
      this.initApprovals.delete(contextKey);
      raw.consumed = true;
    }
    const t = this.activeInitEntry(contextKey);
    if (!t) return null;
    this.initApprovals.delete(contextKey);
    t.consumed = true;
    this.activeInitExecutions.set(t.initApprovalId, { contextKey, token: { ...t }, revoked: false });
    return { ...t };
  }

  /** Validity of an ALREADY-CLAIMED execution (independent of consumed flag: TTL, explicit revoke and target context revoke still apply). */
  isInitExecutionValid(initApprovalId: string): boolean {
    const e = this.activeInitExecutions.get(initApprovalId);
    if (!e || e.revoked) return false;
    return e.token.expiresAt > this.nowFn();
  }

  /** Invalidate ONLY one-time init approval(s) for a context or a specific initApprovalId. Never revokes session grants. */
  invalidateInitApproval(contextKey: string, initApprovalId?: string): void {
    const unclaimed = this.initApprovals.get(contextKey);
    if (unclaimed && (!initApprovalId || unclaimed.initApprovalId === initApprovalId)) {
      this.initApprovals.delete(contextKey);
      unclaimed.consumed = true;
    }
    for (const e of this.activeInitExecutions.values()) {
      if (e.contextKey === contextKey && (!initApprovalId || e.token.initApprovalId === initApprovalId)) {
        e.revoked = true;
      }
    }
  }

  releaseInitExecution(initApprovalId: string): void {
    this.activeInitExecutions.delete(initApprovalId);
  }

  /* ---- reference.* dedicated approvals (SFDE-07 · B03-1C-02-A / B1) ---- */

  private liveReferenceApproval(referenceApprovalId: string): ReferenceApproval | null {
    const t = this.referenceApprovals.get(referenceApprovalId) ?? null;
    if (!t || t.consumed || t.expiresAt <= this.nowFn()) return null;
    return t;
  }

  /**
   * Epoch-checked commit of ONE user-approved reference.inspect approval. A new approval for the same
   * full scope — (context, enterprise, project, purpose, canonical target set, canonical operation
   * subset) — replaces the previous one (A: same context + target + purpose + inspect). An approval
   * of another enterprise/project (B1-FIX R02: never coexists in one context, never touched here) or
   * with a different target set or operation subset is independent and is never touched. The TTL is capped
   * at the session ceiling and never inherited across contexts. R02: a reliable session and a concrete
   * single-enterprise/single-project/explicit-request scope are mandatory; anything else returns null
   * and leaves no approval that a later same-parameter call could claim. B1-FIX R02: a commit that
   * would create a SECOND enterprise/project scope in the context returns null as well (fail closed).
   */
  commitUserApprovedReference(contextKey: string, expectedEpoch: number, fields: CommitReferenceApprovalFields): ReferenceApproval | null {
    if (!contextKey.startsWith("sid:")) return null;
    if (!this.isRequestCurrent(contextKey, expectedEpoch)) return null;
    if (validateReferenceApprovalScope(fields)) return null;
    const targets = normalizeReferenceTargets(fields.targetRefs !== undefined ? fields.targetRefs : fields.targetRef);
    const ops = normalizeReferenceOperations(fields.operations);
    if (!targets.ok || !ops.ok) return null;
    const now = this.nowFn();
    // B1-FIX R02 fail-closed backstop (the control entry refuses this before any dialog): never a
    // second enterprise/project scope in one context, whatever the target set, purpose or subset.
    for (const a of this.referenceApprovals.values()) {
      if (a.contextKey === contextKey && !a.consumed && a.expiresAt > now && (a.enterpriseRef !== fields.enterpriseRef || a.projectScope !== fields.projectScope)) return null;
    }
    const token: ReferenceApproval = {
      referenceApprovalId: `refa_${randomBytes(10).toString("hex")}`,
      contextKey,
      sessionBound: true,
      host: fields.host,
      enterpriseRef: fields.enterpriseRef,
      projectScope: fields.projectScope,
      operations: [...ops.operations],
      operation: ops.operations[0],
      targetRefs: [...targets.targets],
      targetRef: targets.targets[0],
      purpose: fields.purpose,
      endpointId: fields.endpointId,
      capabilityGeneration: fields.capabilityGeneration,
      expiresAt: now + Math.min(fields.ttlMs ?? DEFAULT_REFERENCE_APPROVAL_TTL_MS, DEFAULT_REFERENCE_APPROVAL_TTL_MS),
      approvedAt: now,
      approvalNonce: fields.approvalNonce,
      requestEpoch: expectedEpoch,
      consumed: false,
      source: "macos_native_dialog",
    };
    for (const [id, a] of this.referenceApprovals) {
      // Replacement is by FULL scope: another enterprise/project is never revoked here (B1-FIX R02).
      if (a.contextKey === contextKey && a.enterpriseRef === fields.enterpriseRef && a.projectScope === fields.projectScope && a.purpose === fields.purpose && sameStringSet(a.targetRefs, targets.targets) && sameStringSet(a.operations, ops.operations)) {
        this.referenceApprovals.delete(id);
        this.revokeReferenceExecutionsFor((e) => e.token.referenceApprovalId === id);
      }
    }
    // Cheap sweep so expired records never accumulate across a long-lived session.
    for (const [id, a] of this.referenceApprovals) {
      if (a.consumed || a.expiresAt <= now) this.referenceApprovals.delete(id);
    }
    this.referenceApprovals.set(token.referenceApprovalId, token);
    return { ...token };
  }

  /** Active reference approvals of THIS context only; never falls back to another context or the process key. */
  listActiveReferenceApprovals(contextKey: string): ReferenceApproval[] {
    const out: ReferenceApproval[] = [];
    for (const t of this.referenceApprovals.values()) {
      if (t.contextKey === contextKey && this.liveReferenceApproval(t.referenceApprovalId)) out.push({ ...t });
    }
    return out.sort((a, b) => a.referenceApprovalId.localeCompare(b.referenceApprovalId));
  }

  listAllActiveReferenceApprovals(): ReferenceApproval[] {
    const out: ReferenceApproval[] = [];
    for (const t of this.referenceApprovals.values()) {
      if (this.liveReferenceApproval(t.referenceApprovalId)) out.push({ ...t });
    }
    return out.sort((a, b) => a.referenceApprovalId.localeCompare(b.referenceApprovalId));
  }

  /** The one active approval of this context that names exactly this target and purpose. */
  findActiveReferenceApproval(contextKey: string, targetRef: string, purpose: string): ReferenceApproval | null {
    return this.listActiveReferenceApprovals(contextKey).find((t) => t.targetRefs.includes(targetRef) && t.purpose === purpose) ?? null;
  }

  /**
   * B1-FIX R02: the enterprise/project scopes of the ACTIVE reference approvals of this context, each
   * with its approval ids. By construction there is at most one; more than one is an invalid state the
   * caller must refuse. Used before any approval dialog: a request for a scope other than the single
   * existing one is refused with the ids the user has to revoke explicitly first.
   */
  listActiveReferenceScopes(contextKey: string): Array<{ enterpriseRef: string; projectScope: string; approvalIds: string[] }> {
    const out = new Map<string, { enterpriseRef: string; projectScope: string; approvalIds: string[] }>();
    for (const t of this.listActiveReferenceApprovals(contextKey)) {
      const key = JSON.stringify([t.enterpriseRef, t.projectScope]);
      const s = out.get(key) ?? { enterpriseRef: t.enterpriseRef, projectScope: t.projectScope, approvalIds: [] };
      s.approvalIds.push(t.referenceApprovalId);
      out.set(key, s);
    }
    return [...out.values()].sort((a, b) => a.enterpriseRef.localeCompare(b.enterpriseRef) || a.projectScope.localeCompare(b.projectScope));
  }

  /**
   * B1: select the ONE approval that may serve a request of `operation` over exactly `refs` in this
   * context. One approval must cover the whole request (every ref AND the operation); approvals are
   * never stitched together. `purpose` undefined = the request did not name one: then all covering
   * approvals must agree on the purpose, otherwise the request is ambiguous and refused. Among several
   * covering approvals of the same purpose the tightest one (fewest targets, then fewest operations)
   * is used, then the most recently approved, then by id — deterministic and never wider than what the
   * user approved. B1-FIX R02: selection is by FULL scope — it never switches to another enterprise/
   * project; if the covering approvals of the context span more than one scope (an invalid state) the
   * request is refused (`scope_conflict`) instead of picking one.
   */
  findActiveReferenceApprovalsCovering(
    contextKey: string,
    operation: ReferenceOperation,
    refs: readonly string[],
    purpose?: string,
  ): { kind: "none" } | { kind: "ambiguous"; purposes: string[] } | { kind: "scope_conflict" } | { kind: "ok"; approval: ReferenceApproval } {
    const wanted = [...new Set(refs)];
    const covering = this.listActiveReferenceApprovals(contextKey).filter(
      (t) => t.operations.includes(operation) && wanted.every((r) => t.targetRefs.includes(r)) && (purpose === undefined || t.purpose === purpose),
    );
    if (covering.length === 0) return { kind: "none" };
    if (new Set(covering.map((t) => JSON.stringify([t.enterpriseRef, t.projectScope]))).size > 1) return { kind: "scope_conflict" };
    const purposes = [...new Set(covering.map((t) => t.purpose))].sort();
    if (purposes.length > 1) return { kind: "ambiguous", purposes };
    covering.sort((a, b) => a.targetRefs.length - b.targetRefs.length || a.operations.length - b.operations.length || b.approvedAt - a.approvedAt || a.referenceApprovalId.localeCompare(b.referenceApprovalId));
    return { kind: "ok", approval: covering[0] };
  }

  findActiveReferenceApprovalById(referenceApprovalId: string): ReferenceApproval | null {
    const t = this.liveReferenceApproval(referenceApprovalId);
    return t ? { ...t } : null;
  }

  /**
   * Atomically claim an approval for ONE execution. A process-key approval (no reliable session) is
   * never created (R02); if one ever appears it is removed and refused here, so no later call can
   * claim it. A session-bound approval stays in the pool until expiry or revocation.
   */
  claimReferenceApproval(referenceApprovalId: string): ReferenceExecutionClaim | null {
    const t = this.liveReferenceApproval(referenceApprovalId);
    if (!t) return null;
    if (!t.sessionBound) {
      this.referenceApprovals.delete(referenceApprovalId);
      t.consumed = true;
      return null;
    }
    const executionId = `refx_${randomBytes(10).toString("hex")}`;
    this.activeReferenceExecutions.set(executionId, { contextKey: t.contextKey, token: { ...t }, revoked: false });
    return { executionId, token: { ...t } };
  }

  /**
   * Validity of an ALREADY-CLAIMED execution: TTL, explicit revoke, context revoke and capability
   * re-open all kill it; a session-bound approval also dies when it is no longer in the pool.
   */
  isReferenceExecutionValid(executionId: string): boolean {
    const e = this.activeReferenceExecutions.get(executionId);
    if (!e || e.revoked) return false;
    if (e.token.expiresAt <= this.nowFn()) return false;
    if (e.token.sessionBound && !this.referenceApprovals.has(e.token.referenceApprovalId)) return false;
    return true;
  }

  releaseReferenceExecution(executionId: string): void {
    this.activeReferenceExecutions.delete(executionId);
  }

  private revokeReferenceExecutionsFor(predicate: (e: { contextKey: string; token: ReferenceApproval; revoked: boolean }) => boolean): boolean {
    let any = false;
    for (const e of this.activeReferenceExecutions.values()) {
      if (predicate(e)) { e.revoked = true; any = true; }
    }
    return any;
  }

  /**
   * Locate reference approvals across their whole lifecycle: still pooled (approved, unclaimed),
   * claimed/in-flight, or both. This is the single lookup used by targeted revoke so it can never
   * scan only the unclaimed pool and miss an execution that is already consulting the original end.
   * A supplied contextKey narrows the search; an id is globally unique.
   */
  locateReferenceApprovals(locator: { referenceApprovalId?: string; targetRef?: string; contextKey?: string | null } = {}): ReferenceApprovalLocation[] {
    const now = this.nowFn();
    const out = new Map<string, ReferenceApprovalLocation>();
    const matches = (a: ReferenceApproval): boolean =>
      (!locator.referenceApprovalId || a.referenceApprovalId === locator.referenceApprovalId)
      && (!locator.targetRef || a.targetRefs.includes(locator.targetRef))
      && (!locator.contextKey || a.contextKey === locator.contextKey);
    for (const a of this.referenceApprovals.values()) {
      if (a.consumed || a.expiresAt <= now || !matches(a)) continue;
      out.set(a.referenceApprovalId, {
        referenceApprovalId: a.referenceApprovalId,
        contextKey: a.contextKey,
        targetRef: a.targetRef,
        targetRefs: [...a.targetRefs],
        operations: [...a.operations],
        purpose: a.purpose,
        sessionBound: a.sessionBound,
        pooled: true,
        inFlight: false,
        executionIds: [],
      });
    }
    for (const [executionId, e] of this.activeReferenceExecutions) {
      if (e.revoked || e.token.expiresAt <= now || !matches(e.token)) continue;
      const prev = out.get(e.token.referenceApprovalId);
      if (prev) {
        prev.inFlight = true;
        prev.executionIds.push(executionId);
      } else {
        out.set(e.token.referenceApprovalId, {
          referenceApprovalId: e.token.referenceApprovalId,
          contextKey: e.token.contextKey,
          targetRef: e.token.targetRef,
          targetRefs: [...e.token.targetRefs],
          operations: [...e.token.operations],
          purpose: e.token.purpose,
          sessionBound: e.token.sessionBound,
          pooled: false,
          inFlight: true,
          executionIds: [executionId],
        });
      }
    }
    return [...out.values()].sort((a, b) => a.referenceApprovalId.localeCompare(b.referenceApprovalId));
  }

  /**
   * Targeted revoke of ONE reference approval by id. It never touches workspace grants, init approvals
   * or other reference approvals. A caller that also supersedes a pending request on the same context
   * invalidates an unclaimed one-time init approval there through the existing B02 request-generation
   * rule; that is the caller's new request, not this method.
   */
  revokeReferenceApproval(referenceApprovalId: string): { found: boolean; contextKey: string | null } {
    const pooled = this.referenceApprovals.get(referenceApprovalId) ?? null;
    this.referenceApprovals.delete(referenceApprovalId);
    const inflight = [...this.activeReferenceExecutions.values()].find((e) => e.token.referenceApprovalId === referenceApprovalId) ?? null;
    this.revokeReferenceExecutionsFor((e) => e.token.referenceApprovalId === referenceApprovalId);
    return { found: Boolean(pooled) || Boolean(inflight), contextKey: pooled?.contextKey ?? inflight?.contextKey ?? null };
  }

  /** Revoke every reference approval of ONE context (used by context-level revoke). Grants of other contexts are untouched. */
  revokeContextReferenceApprovals(contextKey: string): number {
    let removed = 0;
    for (const [id, a] of this.referenceApprovals) {
      if (a.contextKey === contextKey) { this.referenceApprovals.delete(id); removed += 1; }
    }
    this.revokeReferenceExecutionsFor((e) => e.contextKey === contextKey);
    return removed;
  }

  /** Instance-wide / capability-level revoke: every reference approval and in-flight execution dies. */
  revokeAllReferenceApprovals(): number {
    const removed = this.referenceApprovals.size;
    this.referenceApprovals.clear();
    this.revokeReferenceExecutionsFor(() => true);
    return removed;
  }

  hasLiveReferenceExecution(contextKey: string | null): boolean {
    for (const e of this.activeReferenceExecutions.values()) {
      if (!e.revoked && (contextKey === null || e.contextKey === contextKey) && e.token.expiresAt > this.nowFn()) return true;
    }
    return false;
  }

  /** True while an execution of THIS approval is still in flight and not revoked (used to verify a targeted revoke). */
  referenceApprovalHasLiveExecution(referenceApprovalId: string): boolean {
    for (const e of this.activeReferenceExecutions.values()) {
      if (!e.revoked && e.token.referenceApprovalId === referenceApprovalId && e.token.expiresAt > this.nowFn()) return true;
    }
    return false;
  }

  isGrantStillCurrent(contextKey: string, grantId: string): boolean {
    const cur = this.findActiveEntry(contextKey);
    return Boolean(cur && cur.grantId === grantId);
  }

  /** Starts a new approval attempt for a context, superseding any prior pending attempt on the same context. */
  beginApprovalRequest(contextKey: string): number {
    this.knownContextKeys.add(contextKey);
    const epoch = ++this.nextSeq;
    this.epochs.set(contextKey, epoch);
    return epoch;
  }

  currentEpoch(contextKey: string): number {
    return this.epochs.get(contextKey) ?? 0;
  }

  isRequestCurrent(contextKey: string, epoch: number): boolean {
    return this.epochs.get(contextKey) === epoch;
  }

  commitUserApprovedGrant(contextKey: string, expectedEpoch: number, fields: CommitGrantFields): ContextGrant | null {
    if (!this.isRequestCurrent(contextKey, expectedEpoch)) return null;
    const preset: GrantPresetName = fields.preset && GRANT_PRESET_SPECS[fields.preset] && !GRANT_PRESET_SPECS[fields.preset].perTimeOnly
      ? fields.preset
      : "inspect_only";
    const presetSpec = GRANT_PRESET_SPECS[preset];
    const now = this.nowFn();
    this.generationCounter += 1;
    const grant: ContextGrant = {
      grantId: `g_${randomBytes(10).toString("hex")}`,
      contextKey,
      enterpriseRef: fields.enterpriseRef,
      projectScope: fields.projectScope,
      allowedRoots: [fields.allowedRootReal],
      actions: [...presetSpec.actions],
      approvedOperations: [...presetSpec.approvedOperations],
      preset,
      expiresAt: now + this.ttlMs,
      generation: this.generationCounter,
      approvedAt: now,
      approvalNonce: fields.approvalNonce,
      identityInitialized: Boolean(fields.identityInitialized),
      workspaceId: fields.identityInitialized ? fields.workspaceId : null,
      source: "macos_native_dialog",
    };
    // Atomic epoch-checked replace for this context.
    // Only write the exact target context's grant; never mutate other contexts' grants or flags (PATCH-02 rule 5).
    this.grants.set(contextKey, grant);
    this.manualRevokedKeys.delete(contextKey);
    if (contextKey === this.processKey()) this.processManualRevoked = false;
    this.cooldowns.delete(contextKey);
    if (contextKey === this.processKey()) this.cooldowns.delete(this.processKey());
    return { ...grant, allowedRoots: [...grant.allowedRoots], actions: [...grant.actions], approvedOperations: [...grant.approvedOperations] };
  }

  recordApprovalFailure(contextKey: string, expectedEpoch: number, kind: "denied" | "timeout" | "unavailable" | "error" | "canceled"): boolean {
    if (!this.isRequestCurrent(contextKey, expectedEpoch)) return false;
    const stillActive = Boolean(this.findActiveEntry(contextKey));
    if (stillActive) {
      // Preserve existing valid grant (e.g. rejected switch): only short auto-prompt cooldown, never revoke existing grant.
      this.cooldowns.set(contextKey, this.nowFn() + this.denialCooldownMs);
      return true;
    }
    if (kind === "denied" || kind === "canceled") {
      this.manualRevokedKeys.add(contextKey);
      // For process-key failure without distinct session contexts, mark process flag as well.
      if (contextKey === this.processKey()) this.processManualRevoked = true;
      this.cooldowns.set(contextKey, this.nowFn() + this.denialCooldownMs);
    } else {
      this.cooldowns.set(contextKey, this.nowFn() + this.denialCooldownMs);
      if (contextKey === this.processKey()) this.cooldowns.set(this.processKey(), this.nowFn() + this.denialCooldownMs);
    }
    return true;
  }

  invalidateContextGrant(contextKey: string): void {
    this.epochs.set(contextKey, ++this.nextSeq);
    this.grants.delete(contextKey);
    this.initApprovals.delete(contextKey);
    for (const e of this.activeInitExecutions.values()) {
      if (e.contextKey === contextKey) e.revoked = true;
    }
    this.revokeContextReferenceApprovals(contextKey);
    this.manualRevokedKeys.add(contextKey);
    if (contextKey === this.processKey()) {
      // Only target process-key grant/request: fallback dependents lose access via canUseProcessFallback,
      // while sessions holding their own independent grants are never touched. Instance-wide revoke uses revokeProcess().
      this.processManualRevoked = true;
    }
  }

  revokeContext(contextKey: string): void {
    this.invalidateContextGrant(contextKey);
  }

  revokeProcess(): void {
    for (const k of this.knownContextKeys) this.epochs.set(k, ++this.nextSeq);
    this.epochs.set(this.processKey(), ++this.nextSeq);
    this.grants.clear();
    this.initApprovals.clear();
    for (const e of this.activeInitExecutions.values()) e.revoked = true;
    this.revokeAllReferenceApprovals();
    this.processManualRevoked = true;
    for (const k of this.knownContextKeys) this.manualRevokedKeys.add(k);
    this.manualRevokedKeys.add(this.processKey());
  }

  /** True only when target context (and any fallback serving it) has zero active grants right now. */
  verifyRevoked(contextKey: string | null): boolean {
    for (const e of this.activeInitExecutions.values()) {
      if (!e.revoked && (contextKey === null || e.contextKey === contextKey)) return false;
    }
    if (this.hasLiveReferenceExecution(contextKey)) return false;
    if (contextKey === null) {
      for (const k of this.knownContextKeys) if (this.getActiveGrant(k) !== null) return false;
      return this.getActiveGrant(this.processKey()) === null && this.listAllActiveReferenceApprovals().length === 0;
    }
    return this.getActiveGrant(contextKey) === null && this.listActiveReferenceApprovals(contextKey).length === 0;
  }

  canAutoPrompt(contextKey: string): boolean {
    if (this.isContextDeniedFlagged(contextKey)) return false;
    const until = this.cooldowns.get(contextKey) ?? (contextKey !== this.processKey() && !this.grants.has(contextKey) && !this.manualRevokedKeys.has(contextKey) && this.processFallbackAllowed(contextKey) ? this.cooldowns.get(this.processKey()) ?? 0 : 0) ?? 0;
    return this.nowFn() >= until;
  }

  denialReason(contextKey: string): string {
    if (this.isContextDeniedFlagged(contextKey)) {
      return "本上下文工作空间只读授权已被撤销、拒绝或绑定身份已变化，需由用户通过授权入口重新确认";
    }
    if (this.hasOwnOrEligibleProcessEntry(contextKey)) {
      return "当前上下文的工作空间只读授权已过期失效，需由用户重新确认授权";
    }
    const until = this.cooldowns.get(contextKey) ?? (contextKey !== this.processKey() && !this.grants.has(contextKey) && !this.manualRevokedKeys.has(contextKey) && this.processFallbackAllowed(contextKey) ? this.cooldowns.get(this.processKey()) ?? 0 : 0) ?? 0;
    if (this.nowFn() < until) return "本次只读授权申请尚未获得用户同意或已失效，请通过授权入口重新确认";
    return "当前工作上下文尚未取得企业工作空间只读授权";
  }

  publicStatus(contextKey: string): PublicGrantStatus {
    const initTok = this.activeInitEntry(contextKey);
    const initApproval: PublicInitApprovalStatus | null = initTok
      ? {
          initApprovalId: initTok.initApprovalId,
          realRoot: initTok.realRoot,
          enterpriseRef: initTok.enterpriseRef,
          identityInitialized: initTok.identityInitialized,
          expiresAt: initTok.expiresAt,
          remainingMs: Math.max(0, initTok.expiresAt - this.nowFn()),
          note: "一次性初始化批准尚未消费，仅限该目录单次 workspace.init，不构成持续读写授权",
        }
      : null;
    const referenceApprovals: PublicReferenceApprovalStatus[] = this.listActiveReferenceApprovals(contextKey).map((t) => ({
      referenceApprovalId: t.referenceApprovalId,
      operation: t.operation,
      operations: [...t.operations],
      targetRef: t.targetRef,
      targetRefs: [...t.targetRefs],
      purpose: t.purpose,
      enterpriseRef: t.enterpriseRef,
      projectScope: t.projectScope,
      endpointId: t.endpointId,
      sessionBound: t.sessionBound,
      singleUse: !t.sessionBound,
      expiresAt: t.expiresAt,
      remainingMs: Math.max(0, t.expiresAt - this.nowFn()),
    }));
    const g = this.findActiveEntry(contextKey);
    if (g) {
      return {
        contextKey,
        state: "active",
        preset: g.preset,
        presetLabel: GRANT_PRESET_SPECS[g.preset]?.label ?? g.preset,
        enterpriseRef: g.enterpriseRef,
        workspaceId: g.workspaceId,
        allowedRoot: g.allowedRoots[0],
        projectScope: g.projectScope,
        actions: [...g.actions],
        approvedOperations: [...g.approvedOperations],
        expiresAt: g.expiresAt,
        remainingMs: Math.max(0, g.expiresAt - this.nowFn()),
        initApproval,
        referenceApprovals,
      };
    }
    const hadGrant = this.hasOwnOrEligibleProcessEntry(contextKey);
    const until = this.cooldowns.get(contextKey) ?? (contextKey !== this.processKey() && !this.grants.has(contextKey) && !this.manualRevokedKeys.has(contextKey) && this.processFallbackAllowed(contextKey) ? this.cooldowns.get(this.processKey()) ?? 0 : 0) ?? 0;
    const state: PublicGrantStatus["state"] = this.isContextDeniedFlagged(contextKey)
      ? "revoked_or_denied"
      : hadGrant
        ? "expired"
        : this.nowFn() < until
          ? "cooldown"
          : "none";
    return { contextKey, state, initApproval, referenceApprovals };
  }
}
