import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";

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
 * SFDE-07 (B03-1C-02-A) · reference.inspect dedicated trusted approval
 *
 * Orthogonal to the four workspace presets: no preset, workspace grant, generic "read" or wildcard
 * action ever produces or widens a reference approval. One approval = one subject (contextKey),
 * ONE enterprise, ONE concrete project, controlled endpoint, ONE stable target ref, the specific
 * operation `reference.inspect`, ONE purpose and an expiry capped at the session default (30 min).
 * It is never inherited across sessions (no process fallback). A reliable session is mandatory:
 * process + target + purpose cannot prove that a later call is the user's original request, so a
 * process-key approval is refused and nothing is left that a later same-parameter call could claim.
 * ---------------------------------------------------------------------------------------------
 */

export const REFERENCE_INSPECT_OPERATION = "reference.inspect";
/** Hard ceiling for a reference.inspect approval inside one session. */
export const DEFAULT_REFERENCE_APPROVAL_TTL_MS = 30 * 60 * 1000;
/** Approval ids are generated only by this module; the pattern lets the control entry distinguish an id from a target ref. */
export const REFERENCE_APPROVAL_ID_PATTERN = /^refa_[0-9a-f]{20}$/;

export function isReferenceApprovalId(value: unknown): value is string {
  return typeof value === "string" && REFERENCE_APPROVAL_ID_PATTERN.test(value);
}

export type ReferenceApprovalScopeField = "targetRef" | "purpose" | "projectScope" | "enterpriseRef";

export interface ReferenceApprovalScopeError {
  field: ReferenceApprovalScopeField;
  /** missing = absent/blank; wildcard = present but not one concrete enterprise/project/request. */
  kind: "missing" | "wildcard";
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

/**
 * R02 (B03-1C-02-A-FIX): a reference approval is limited to ONE enterprise, ONE concrete project and
 * ONE explicit request. `*` (all projects / any enterprise), blank scopes and control characters are
 * refused before any dialog or epoch change. Workspace presets are not affected: they keep their own
 * explicit-all semantics.
 */
export function validateReferenceApprovalScope(fields: {
  targetRef: unknown;
  purpose: unknown;
  projectScope: unknown;
  enterpriseRef: unknown;
}): ReferenceApprovalScopeError | null {
  if (!isConcreteScopeToken(fields.targetRef)) {
    return {
      field: "targetRef",
      kind: typeof fields.targetRef === "string" && fields.targetRef.trim() === "*" ? "wildcard" : "missing",
      code: "REFERENCE_REQUIRED",
      message: "引用专项批准须指定一条明确的目标引用（--reference <ref>，不能为空或 *）",
    };
  }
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
  operation: typeof REFERENCE_INSPECT_OPERATION;
  /** The ONE stable target reference this approval covers. */
  targetRef: string;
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
  targetRef: string;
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
  operation: typeof REFERENCE_INSPECT_OPERATION;
  targetRef: string;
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

  /* ---- reference.inspect dedicated approvals (SFDE-07 · B03-1C-02-A) ---- */

  private liveReferenceApproval(referenceApprovalId: string): ReferenceApproval | null {
    const t = this.referenceApprovals.get(referenceApprovalId) ?? null;
    if (!t || t.consumed || t.expiresAt <= this.nowFn()) return null;
    return t;
  }

  /**
   * Epoch-checked commit of ONE user-approved reference.inspect approval. A new approval for the same
   * (context, target, purpose) replaces the previous one; nothing else is touched. The TTL is capped
   * at the session ceiling and never inherited across contexts. R02: a reliable session and a concrete
   * single-enterprise/single-project/explicit-request scope are mandatory; anything else returns null
   * and leaves no approval that a later same-parameter call could claim.
   */
  commitUserApprovedReference(contextKey: string, expectedEpoch: number, fields: CommitReferenceApprovalFields): ReferenceApproval | null {
    if (!contextKey.startsWith("sid:")) return null;
    if (!this.isRequestCurrent(contextKey, expectedEpoch)) return null;
    if (validateReferenceApprovalScope(fields)) return null;
    const now = this.nowFn();
    const token: ReferenceApproval = {
      referenceApprovalId: `refa_${randomBytes(10).toString("hex")}`,
      contextKey,
      sessionBound: true,
      host: fields.host,
      enterpriseRef: fields.enterpriseRef,
      projectScope: fields.projectScope,
      operation: REFERENCE_INSPECT_OPERATION,
      targetRef: fields.targetRef,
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
      if (a.contextKey === contextKey && a.operation === REFERENCE_INSPECT_OPERATION && a.targetRef === fields.targetRef && a.purpose === fields.purpose) {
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
    return this.listActiveReferenceApprovals(contextKey).find((t) => t.targetRef === targetRef && t.purpose === purpose) ?? null;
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
      && (!locator.targetRef || a.targetRef === locator.targetRef)
      && (!locator.contextKey || a.contextKey === locator.contextKey);
    for (const a of this.referenceApprovals.values()) {
      if (a.consumed || a.expiresAt <= now || !matches(a)) continue;
      out.set(a.referenceApprovalId, {
        referenceApprovalId: a.referenceApprovalId,
        contextKey: a.contextKey,
        targetRef: a.targetRef,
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
      targetRef: t.targetRef,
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
