import { randomBytes } from "node:crypto";

export const WORKSPACE_READ_ACTION = "workspace.read";
export const DEFAULT_GRANT_TTL_MS = 4 * 3600 * 1000;
export const DEFAULT_DENIAL_COOLDOWN_MS = 60_000;

export interface ContextGrant {
  grantId: string;
  contextKey: string;
  enterpriseRef: string;
  projectScope: string;
  allowedRoots: string[];
  actions: string[];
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
  enterpriseRef?: string;
  workspaceId?: string | null;
  allowedRoot?: string;
  projectScope?: string;
  actions?: string[];
  expiresAt?: number;
  remainingMs?: number;
}

export interface CommitGrantFields {
  enterpriseRef: string;
  projectScope: string;
  allowedRootReal: string;
  approvalNonce: string;
  identityInitialized: boolean;
  workspaceId: string | null;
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
    return { ...g, allowedRoots: [...g.allowedRoots], actions: [...g.actions] };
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
    const now = this.nowFn();
    this.generationCounter += 1;
    const grant: ContextGrant = {
      grantId: `g_${randomBytes(10).toString("hex")}`,
      contextKey,
      enterpriseRef: fields.enterpriseRef,
      projectScope: fields.projectScope,
      allowedRoots: [fields.allowedRootReal],
      actions: [WORKSPACE_READ_ACTION],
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
    return { ...grant, allowedRoots: [...grant.allowedRoots], actions: [...grant.actions] };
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
    this.processManualRevoked = true;
    for (const k of this.knownContextKeys) this.manualRevokedKeys.add(k);
    this.manualRevokedKeys.add(this.processKey());
  }

  /** True only when target context (and any fallback serving it) has zero active grants right now. */
  verifyRevoked(contextKey: string | null): boolean {
    if (contextKey === null) {
      for (const k of this.knownContextKeys) if (this.getActiveGrant(k) !== null) return false;
      return this.getActiveGrant(this.processKey()) === null;
    }
    return this.getActiveGrant(contextKey) === null;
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
    const g = this.findActiveEntry(contextKey);
    if (g) {
      return {
        contextKey,
        state: "active",
        enterpriseRef: g.enterpriseRef,
        workspaceId: g.workspaceId,
        allowedRoot: g.allowedRoots[0],
        projectScope: g.projectScope,
        actions: [...g.actions],
        expiresAt: g.expiresAt,
        remainingMs: Math.max(0, g.expiresAt - this.nowFn()),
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
    return { contextKey, state };
  }
}
