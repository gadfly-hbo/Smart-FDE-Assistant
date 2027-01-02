import { createInterface } from "node:readline";
import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultRegistry } from "../operations/c04-ops.ts";
import {
  ApprovalContextStore,
  DEFAULT_DENIAL_COOLDOWN_MS,
  DEFAULT_GRANT_TTL_MS,
  DEFAULT_REFERENCE_APPROVAL_TTL_MS,
  GRANT_PRESET_SPECS,
  isReferenceApprovalId,
  normalizePresetName,
  normalizeReferenceOperations,
  normalizeReferenceTargets,
  referenceApprovalScopeKey,
  validateReferenceApprovalScope,
  type ContextGrant,
  type GrantPresetName,
  type ReferenceApproval,
} from "../approval/context.ts";
import { ReferenceEndpointRegistry, type ControlledReferenceProvider, type OpenReferenceCapability } from "../approval/reference-endpoint.ts";
import {
  identityBindingMatches,
  inspectCandidateWorkspace,
  readIdentityBinding,
  statIdentityVersionMeta,
  runNativeApprovalDialog,
  runNativeChooseFolder,
  terminateActiveDialogs,
  REFERENCE_CONFIRM_BUTTON,
  REFERENCE_PRESET_LABEL,
  type ApprovalDialogInput,
  type ChooseFolderRunner,
  type DialogRunner,
} from "../approval/native-dialog.ts";
import {
  blockedEnvelope,
  buildMcpToolDefinitions,
  findMcpOperationSpec,
  grantCoversAccessRequest,
  runAuthorizedMcpOperation,
  validateWorkspaceInspectMcpArgs,
  wrapMcpEnvelope,
  type McpTextToolResult,
  type WorkspaceAccessRequestIntent,
} from "./tool-adapter.ts";
import type { ReferenceOperation } from "../core/binding.ts";

export function defaultControlDir(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  // Keep socket sun_path well under macOS 104-byte limit regardless of deep sandbox TMPDIR.
  const base = process.platform === "darwin" ? "/tmp" : tmpdir();
  return join(base, `sfde-mcp-control-${uid}`);
}

export interface WorkspaceMcpServerOptions {
  packageRoot?: string;
  pid?: number;
  store?: ApprovalContextStore;
  dialogRunner?: DialogRunner;
  chooseFolderRunner?: ChooseFolderRunner;
  enableControlSocket?: boolean;
  controlDir?: string;
  cwd?: string;
  ttlMs?: number;
  denialCooldownMs?: number;
  nowFn?: () => number;
  registry?: any;
  /** Controlled original-end capability for the three reference.* tools. Absent = closed (default): no reference tool is exposed. */
  referenceEndpoints?: ReferenceEndpointRegistry;
}

interface CandidateInputInfo {
  realRoot: string;
  candidateLabel: string;
  workspaceName: string;
  projectScope: string;
  idVersionMeta: string | null;
}

interface ApprovalAttemptOutcome {
  committed: boolean;
  reason: string;
  committedRoot?: string;
  committedGrantId?: string;
  committedInitId?: string;
  committedPreset?: GrantPresetName;
}

interface AccessRequestOutcome {
  ok: boolean;
  reason: string;
  grantId?: string;
  message?: string;
}

interface PendingAccessRequest {
  requestAccess: "history_read" | "project_write";
  projectScope: string;
  epoch: number;
  promise: Promise<AccessRequestOutcome>;
}

interface ReferenceApprovalOutcome {
  committed: boolean;
  reason: string;
  approval?: ReferenceApproval;
}

interface ReferenceApprovalRequest {
  targetRef: string;
  /** B1: the explicit finite target set (non-empty, unique). `targetRef` is its first entry. */
  targetRefs: string[];
  /** B1: the explicit operation subset (canonical order, never empty). */
  operations: ReferenceOperation[];
  purpose: string;
  projectScope: string;
  enterpriseRef: string;
  /** True when this new request invalidated an unclaimed one-time init approval on the same context (B02 rule). */
  initApprovalInvalidated: boolean;
}

interface PendingReferenceRequest {
  epoch: number;
  targetRef: string;
  targetRefs: string[];
  operations: ReferenceOperation[];
  purpose: string;
  /** Set by targeted revoke / capability change so a late dialog result can never commit. */
  canceled: boolean;
}

/** Control-input tokens are shown to the user in the native dialog and stored in the approval; keep them single-line and bounded. */
function cleanControlToken(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const t = raw.trim();
  if (t.length === 0 || t.length > 256 || /[\u0000-\u001f\u007f]/.test(t)) return "";
  return t;
}

export class WorkspaceMcpServer {
  readonly packageRoot: string;
  readonly pid: number;
  readonly store: ApprovalContextStore;
  readonly registry: any;
  readonly dialogRunner: DialogRunner;
  readonly chooseFolderRunner: ChooseFolderRunner;
  readonly enableControlSocket: boolean;
  readonly controlDir: string;
  readonly sessionCwd: string;
  readonly referenceEndpoints: ReferenceEndpointRegistry;
  private socketServer: Server | null = null;
  private socketPath = "";
  private metaPath = "";
  private openSockets = new Set<Socket>();
  private inflightLazy = new Map<string, { epoch: number; promise: Promise<ApprovalAttemptOutcome> }>();
  private inflightAccessRequests = new Map<string, PendingAccessRequest>();
  /**
   * Pending reference confirmations per context. Targeted revoke can identify a waiting confirmation by
   * its target (and context) and cancel it, so a late dialog result never commits.
   */
  private pendingReferenceRequests = new Map<string, PendingReferenceRequest>();
  private pendingCandidateRoot: string | null = null;
  private stopped = false;

  constructor(opts: WorkspaceMcpServerOptions = {}) {
    const defaultPkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    this.packageRoot = opts.packageRoot ?? defaultPkgRoot;
    this.pid = opts.pid ?? process.pid;
    this.store = opts.store ?? new ApprovalContextStore({
      pid: this.pid,
      ttlMs: opts.ttlMs ?? DEFAULT_GRANT_TTL_MS,
      denialCooldownMs: opts.denialCooldownMs ?? DEFAULT_DENIAL_COOLDOWN_MS,
      nowFn: opts.nowFn,
    });
    this.registry = opts.registry ?? createDefaultRegistry(this.packageRoot);
    this.dialogRunner = opts.dialogRunner ?? runNativeApprovalDialog;
    this.chooseFolderRunner = opts.chooseFolderRunner ?? runNativeChooseFolder;
    this.enableControlSocket = opts.enableControlSocket ?? true;
    this.controlDir = opts.controlDir ?? defaultControlDir();
    this.sessionCwd = opts.cwd ?? process.cwd();
    this.referenceEndpoints = opts.referenceEndpoints ?? new ReferenceEndpointRegistry();
  }

  private isEpochLive(contextKey: string, epoch: number): boolean {
    return !this.stopped && this.store.isRequestCurrent(contextKey, epoch);
  }

  private candidateInfoFromInspection(cand: ReturnType<typeof inspectCandidateWorkspace>): CandidateInputInfo {
    return {
      realRoot: cand.realRoot as string,
      candidateLabel: cand.candidateLabel ?? cand.workspaceName ?? "候选目录",
      workspaceName: cand.workspaceName ?? "workspace",
      projectScope: cand.projectScope ?? "*",
      idVersionMeta: cand.idVersionMeta ?? null,
    };
  }

  private toCommitFields(binding: NonNullable<ReturnType<typeof readIdentityBinding>["binding"]>, info: CandidateInputInfo, enterpriseHint: string | undefined, nonce: string, projectScope: string) {
    const enterpriseRef = binding.initialized
      ? (binding.enterpriseRef as string)
      : (enterpriseHint && enterpriseHint.trim() ? enterpriseHint.trim() : info.candidateLabel || info.workspaceName || "candidate-uninitialized");
    return {
      enterpriseRef,
      projectScope,
      allowedRootReal: info.realRoot,
      approvalNonce: nonce,
      identityInitialized: binding.initialized,
      workspaceId: binding.initialized ? binding.workspaceId : null,
    };
  }

  /** R01: every completion path checks request epoch; stale requests never commit or mutate failure/denial state. */
  private async runDialogApprovalFlow(
    contextKey: string,
    candidateInput: CandidateInputInfo,
    epoch: number,
    enterpriseHint?: string,
    preset: GrantPresetName = "inspect_only",
    explicitProjectScope?: string,
  ): Promise<ApprovalAttemptOutcome> {
    const presetSpec = GRANT_PRESET_SPECS[preset];
    let candidate = candidateInput;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!this.isEpochLive(contextKey, epoch)) return { committed: false, reason: "superseded" };
      const nonce = randomBytes(4).toString("hex");
      const targetProjectScope = explicitProjectScope ?? (candidate.projectScope || "*");
      const initTtlMs = Math.min(this.store.ttlMs, 15 * 60 * 1000);
      const dialogInput: ApprovalDialogInput = {
        candidateLabel: candidate.candidateLabel,
        projectScope: targetProjectScope,
        workspaceName: candidate.workspaceName,
        workspaceRootReal: candidate.realRoot,
        actions: preset === "one_time_init" ? ["workspace.write"] : [...presetSpec.actions],
        ttlMinutes: preset === "one_time_init" ? Math.max(1, Math.round(initTtlMs / 60000)) : Math.max(1, Math.round(this.store.ttlMs / 60000)),
        projectScopeExplicitAll: explicitProjectScope === "*",
        nonce,
        preset,
        presetLabel: presetSpec.label,
        approvedOperations: [...presetSpec.approvedOperations],
        readOperations: [...presetSpec.readOperations],
        writeOperations: [...presetSpec.writeOperations],
        enterpriseRefPreview: enterpriseHint && enterpriseHint.trim() ? enterpriseHint.trim() : candidate.candidateLabel,
        oneTimeInit: preset === "one_time_init",
        confirmButtonLabel: presetSpec.confirmButtonLabel,
      };
      let outcome: Awaited<ReturnType<DialogRunner>>;
      try {
        outcome = await this.dialogRunner(dialogInput);
      } catch (err) {
        outcome = { kind: "error", detail: String((err as Error)?.message ?? err).slice(0, 120) };
      }
      if (!this.isEpochLive(contextKey, epoch)) return { committed: false, reason: "superseded" };

      if (outcome.kind === "choose_other") {
        let chosen: Awaited<ReturnType<ChooseFolderRunner>>;
        try { chosen = await this.chooseFolderRunner(candidate.realRoot); }
        catch { chosen = { canceled: true }; }
        if (!this.isEpochLive(contextKey, epoch)) return { committed: false, reason: "superseded" };
        if (chosen.canceled || !chosen.path) {
          this.store.recordApprovalFailure(contextKey, epoch, "canceled");
          return { committed: false, reason: "canceled" };
        }
        const reCand = inspectCandidateWorkspace(chosen.path, enterpriseHint);
        if (!reCand.ok || !reCand.realRoot) {
          this.store.recordApprovalFailure(contextKey, epoch, "error");
          return { committed: false, reason: "invalid_candidate" };
        }
        candidate = this.candidateInfoFromInspection(reCand);
        continue;
      }

      if (outcome.kind !== "approved") {
        this.store.recordApprovalFailure(contextKey, epoch, outcome.kind);
        return { committed: false, reason: outcome.kind };
      }

      if (statIdentityVersionMeta(candidate.realRoot) !== candidate.idVersionMeta) {
        this.store.recordApprovalFailure(contextKey, epoch, "error");
        return { committed: false, reason: "identity_version_changed_during_dialog" };
      }

      const idRes = readIdentityBinding(candidate.realRoot);
      if (!this.isEpochLive(contextKey, epoch)) return { committed: false, reason: "superseded" };
      if (!idRes.ok || !idRes.binding) {
        this.store.recordApprovalFailure(contextKey, epoch, "error");
        return { committed: false, reason: "identity_unverified" };
      }

      if (preset === "one_time_init") {
        const fields = this.toCommitFields(idRes.binding, candidate, enterpriseHint, nonce, targetProjectScope);
        const token = this.store.commitUserApprovedInit(contextKey, epoch, {
          realRoot: fields.allowedRootReal,
          enterpriseRef: fields.enterpriseRef,
          projectScope: fields.projectScope,
          identityInitialized: fields.identityInitialized,
          workspaceId: fields.workspaceId,
          approvalNonce: fields.approvalNonce,
          requestEpoch: epoch,
          ttlMs: initTtlMs,
        });
        if (!token) return { committed: false, reason: "superseded" };
        const recheckInit = readIdentityBinding(candidate.realRoot);
        if (!this.isEpochLive(contextKey, epoch)
          || statIdentityVersionMeta(candidate.realRoot) !== candidate.idVersionMeta
          || !recheckInit.ok
          || !identityBindingMatches({
            realRoot: fields.allowedRootReal,
            initialized: fields.identityInitialized,
            enterpriseRef: fields.identityInitialized ? fields.enterpriseRef : null,
            workspaceId: fields.identityInitialized ? fields.workspaceId : null,
          }, recheckInit.binding)) {
          this.store.consumeInitApproval(contextKey, token.initApprovalId);
          return { committed: false, reason: "identity_changed_on_commit" };
        }
        return { committed: true, reason: "approved", committedRoot: fields.allowedRootReal, committedInitId: token.initApprovalId, committedPreset: preset };
      }

      const fields = { ...this.toCommitFields(idRes.binding, candidate, enterpriseHint, nonce, targetProjectScope), preset };
      const committed = this.store.commitUserApprovedGrant(contextKey, epoch, fields);
      if (!committed) return { committed: false, reason: "superseded" };

      const recheckId = readIdentityBinding(candidate.realRoot);
      if (!this.isEpochLive(contextKey, epoch)
        || statIdentityVersionMeta(candidate.realRoot) !== candidate.idVersionMeta
        || !recheckId.ok
        || !identityBindingMatches({
          realRoot: fields.allowedRootReal,
          initialized: fields.identityInitialized,
          enterpriseRef: fields.identityInitialized ? fields.enterpriseRef : null,
          workspaceId: fields.identityInitialized ? fields.workspaceId : null,
        }, recheckId.binding)) {
        if (this.store.isRequestCurrent(contextKey, epoch)) this.store.invalidateContextGrant(contextKey);
        return { committed: false, reason: "identity_changed_on_commit" };
      }
      return { committed: true, reason: "approved", committedRoot: fields.allowedRootReal, committedGrantId: committed.grantId, committedPreset: committed.preset };
    }
    if (this.isEpochLive(contextKey, epoch)) this.store.recordApprovalFailure(contextKey, epoch, "timeout");
    return { committed: false, reason: "too_many_attempts" };
  }

  private ensureGrantViaDialog(contextKey: string): Promise<ApprovalAttemptOutcome> {
    const existing = this.inflightLazy.get(contextKey);
    if (existing && this.store.isRequestCurrent(contextKey, existing.epoch)) return existing.promise;
    const epoch = this.store.beginApprovalRequest(contextKey);
    const p = (async (): Promise<ApprovalAttemptOutcome> => {
      const candidateRoot = this.pendingCandidateRoot ?? this.sessionCwd;
      const cand = inspectCandidateWorkspace(candidateRoot);
      if (!cand.ok || !cand.realRoot) {
        if (this.store.isRequestCurrent(contextKey, epoch)) this.store.recordApprovalFailure(contextKey, epoch, "error");
        return { committed: false, reason: "invalid_candidate" };
      }
      return this.runDialogApprovalFlow(contextKey, this.candidateInfoFromInspection(cand), epoch, undefined, "inspect_only");
    })();
    const entry = { epoch, promise: p };
    this.inflightLazy.set(contextKey, entry);
    void p.finally(() => {
      // R01: only clean own entry, never delete a newer in-flight request's entry.
      if (this.inflightLazy.get(contextKey) === entry) this.inflightLazy.delete(contextKey);
    });
    return p;
  }

  /** Status query reflects actual business usability (re-checks bound identity for active grant). */
  private verifiedStatusFor(contextKey: string) {
    const g = this.store.getActiveGrant(contextKey);
    if (g) {
      const cur = readIdentityBinding(g.allowedRoots[0]);
      const match = cur.ok && identityBindingMatches({
        realRoot: g.allowedRoots[0],
        initialized: g.identityInitialized,
        enterpriseRef: g.identityInitialized ? g.enterpriseRef : null,
        workspaceId: g.identityInitialized ? g.workspaceId : null,
      }, cur.binding);
      if (!match) this.store.invalidateContextGrant(contextKey);
    }
    return this.store.publicStatus(contextKey);
  }

  /* ---- AUTH-UX-02: explicit project access request on workspace_inspect (MCP layer only) ---- */

  private runWorkspaceInspectNow(contextKey: string): Promise<McpTextToolResult> {
    return runAuthorizedMcpOperation({
      mcpName: "workspace_inspect",
      args: {},
      contextKey,
      store: this.store,
      registry: this.registry,
      packageRoot: this.packageRoot,
      referenceEndpoints: this.referenceEndpoints,
    });
  }

  private buildAccessRequestSuccess(
    baseResult: McpTextToolResult,
    grant: ContextGrant,
    intent: WorkspaceAccessRequestIntent,
    reusedExisting: boolean,
  ): McpTextToolResult {
    const body = JSON.parse(baseResult.content[0].text) as Record<string, any>;
    const presetLabel = GRANT_PRESET_SPECS[grant.preset]?.label ?? grant.preset;
    body.authorization = {
      ...body.authorization,
      granted: true,
      scope: "workspace.read",
      preset: grant.preset,
      presetLabel,
      projectScope: grant.projectScope,
      allowedRoot: grant.allowedRoots[0],
      approvedOperations: [...grant.approvedOperations],
      note: `本次申请已满足，当前真实持有的持续授权类别为 ${presetLabel}（preset=${grant.preset}），项目范围为 ${grant.projectScope}；本工具 workspace.inspect 本身以 workspace.read 执行，后续业务操作仍按 approvedOperations 与项目范围逐项校验。data.writable 仅为磁盘可写状态。`,
    };
    body.accessOutcome = {
      requestedAccess: intent.requestAccess,
      requestedProjectScope: intent.projectScope,
      granted: true,
      reusedExisting,
      preset: grant.preset,
      projectScope: grant.projectScope,
      allowedRoot: grant.allowedRoots[0],
      approvedOperations: [...grant.approvedOperations],
      expiresAt: grant.expiresAt,
      note: "以上 preset/projectScope/approvedOperations 均为本上下文当前真实持有且有效的授权（projectScope 为 * 表示既有批准本就覆盖全部项目）；未声明超出实际批准的范围。",
    };
    return { content: [{ type: "text", text: JSON.stringify(body) }], isError: baseResult.isError };
  }

  /** Failure for an explicit request: never reports the old/different grant as success of this request. */
  private buildAccessRequestFailure(
    contextKey: string,
    intent: WorkspaceAccessRequestIntent,
    reason: string,
    baseMessage: string,
  ): McpTextToolResult {
    const current = this.store.getActiveGrant(contextKey);
    const canPrompt = this.store.canAutoPrompt(contextKey);
    const st = this.store.publicStatus(contextKey);
    let suppressionNote = "";
    if (!canPrompt) {
      if (st.state === "revoked_or_denied") {
        suppressionNote = " 当前上下文已处于既有防重弹抑制状态（未获确认/取消、撤销或身份失效后不再自动弹窗）；如需重新授权，须由用户在 Mac 终端使用 mcp-control approve/switch 管理/应急入口显式确认，或在新会话中重新发起，Agent 不要自动重试。";
      } else {
        suppressionNote = " 当前处于既有防重弹冷却期（默认约 60 秒），冷却期内不自动重弹；用户可立即通过 mcp-control 管理入口显式处理，或在冷却结束后再次明确委托，Agent 不自行重试或升级。";
      }
    }
    const message = `${baseMessage}${suppressionNote}`;
    const extraAuth = { requestedAccess: intent.requestAccess, requestedProjectScope: intent.projectScope };
    const extraBody = {
      accessOutcome: {
        requestedAccess: intent.requestAccess,
        requestedProjectScope: intent.projectScope,
        granted: false,
        reason,
        message,
        currentGrant: current
          ? {
              preset: current.preset,
              projectScope: current.projectScope,
              approvedOperations: [...current.approvedOperations],
              note: "仅为本上下文当前仍有效的既有内存授权信息，不代表本次申请的级别或项目已获准，也不改变原有有效授权。",
            }
          : null,
      },
    };
    return wrapMcpEnvelope(
      blockedEnvelope("SCOPE_DENIED", message, "workspace.inspect"),
      3,
      true,
      "workspace.inspect",
      null,
      extraAuth,
      extraBody,
    );
  }

  private failureMessageForAccessOutcome(intent: WorkspaceAccessRequestIntent, reason: string, outcomeMessage?: string): string {
    const label = intent.requestAccess === "project_write" ? "项目读写（查询+日常登记/修订）" : "项目历史只读查阅";
    const scope = `（项目 ${intent.projectScope}）`;
    switch (reason) {
      case "denied":
        return `本次原生确认未获同意（可能是取消、关闭或未点击确认按钮，不一定为本人明确点击“拒绝”），本次${label}${scope}申请未获准；原有仍合法有效的授权（如有）保持不变，不以旧权冒充本次成功。`;
      case "canceled":
        return `本次确认或目录选择未完成（取消、关闭或未选择目录），本次${label}${scope}申请未获准；原有仍合法有效的授权（如有）保持不变，不以旧权冒充本次成功。`;
      case "timeout":
        return `本次原生确认超时未获用户同意，${label}${scope}授权未建立；原有仍合法有效的授权（如有）保持不变。`;
      case "unavailable":
        return `macOS 原生确认框不可用或确认环境异常，本次${label}${scope}授权未建立；原有仍合法有效的授权（如有）保持不变。`;
      case "superseded":
        return `本次${label}${scope}申请在等待确认或处理期间已被更新的撤销、切换或授权操作取代，未按本次申请建立目标授权，不以任何既有授权冒充本次成功。`;
      case "invalid_candidate":
        return "候选工作空间目录不可用，未弹出确认框、未读取受保护身份文件、未改变现有授权。";
      default:
        return `${outcomeMessage ?? `本次${label}${scope}未获得有效的用户确认或授权在返回前失效（原因：${reason}），未建立/未确认本次目标授权，不以旧权冒充本次成功。`}`;
    }
  }

  private async respondToAccessOutcome(
    contextKey: string,
    intent: WorkspaceAccessRequestIntent,
    outcome: AccessRequestOutcome,
    reusedExisting: boolean,
  ): Promise<McpTextToolResult> {
    if (outcome.ok) {
      const result = await this.runWorkspaceInspectNow(contextKey);
      const body = JSON.parse(result.content[0].text) as Record<string, any>;
      const cur = this.store.getActiveGrant(contextKey);
      const stillMatches = Boolean(
        !result.isError
        && body?.status === "ok"
        && body?.authorization?.granted === true
        && cur
        && (!outcome.grantId || cur.grantId === outcome.grantId)
        && grantCoversAccessRequest(cur, intent),
      );
      if (stillMatches && cur) return this.buildAccessRequestSuccess(result, cur, intent, reusedExisting);
      return this.buildAccessRequestFailure(
        contextKey,
        intent,
        "grant_invalidated_before_delivery",
        "授权或工作空间身份在返回前已失效、被撤销或发生变化，本次结果不予交付，不以旧上下文数据冒充成功。",
      );
    }
    return this.buildAccessRequestFailure(
      contextKey,
      intent,
      outcome.reason,
      this.failureMessageForAccessOutcome(intent, outcome.reason, outcome.message),
    );
  }

  /**
   * Explicit `{requestAccess, projectScope}` request on workspace_inspect. MCP-only intent: never sent
   * to C04. Pre-dialog checks read only in-memory store state and directory lstat (no identity file
   * content read before the user clicks approve). Reuses runDialogApprovalFlow (epoch, post-approval
   * identity verification, failure cooldown/denial rules) unchanged.
   */
  private async handleWorkspaceAccessRequest(contextKey: string, args: Record<string, unknown>): Promise<McpTextToolResult> {
    const checked = validateWorkspaceInspectMcpArgs(args);
    if (!checked.ok || !checked.intent) {
      // Shared validator produces the exact INVALID_INPUT envelope without touching store/dialog.
      return runAuthorizedMcpOperation({
        mcpName: "workspace_inspect",
        args,
        contextKey,
        store: this.store,
        registry: this.registry,
        packageRoot: this.packageRoot,
        referenceEndpoints: this.referenceEndpoints,
      });
    }
    const intent = checked.intent;
    if (this.stopped) {
      return this.buildAccessRequestFailure(contextKey, intent, "server_stopped", "MCP 服务已停止，本次申请未执行。");
    }

    // 1) Same or covering tier already active on an already-in-scope project: no dialog. Identity and
    //    grant currency are verified by the real C04 execution before reporting success.
    const active = this.store.getActiveGrant(contextKey);
    if (active && grantCoversAccessRequest(active, intent)) {
      return this.respondToAccessOutcome(contextKey, intent, { ok: true, reason: "already_covered", grantId: active.grantId }, true);
    }

    // 2) Concurrent requests on this context: identical scope joins the one in-flight dialog; a
    //    different scope never silently cancels/supersedes a confirmation already shown to the user.
    const inflight = this.inflightAccessRequests.get(contextKey);
    if (inflight && this.store.isRequestCurrent(contextKey, inflight.epoch)) {
      if (inflight.requestAccess === intent.requestAccess && inflight.projectScope === intent.projectScope) {
        const outcome = await inflight.promise;
        return this.respondToAccessOutcome(contextKey, intent, outcome, false);
      }
      return this.buildAccessRequestFailure(
        contextKey,
        intent,
        "request_in_flight",
        "本上下文已有一项不同范围的项目授权申请正在等待用户确认；本次申请未发起、未弹新框、未取代原确认，也未改变现有授权。",
      );
    }

    // 3) Never let a new workspace epoch bump silently invalidate an unclaimed one-time init token or
    //    supersede a waiting dedicated reference confirmation. Refuse before beginApprovalRequest.
    if (this.store.getActiveInitApproval(contextKey)) {
      return this.buildAccessRequestFailure(
        contextKey,
        intent,
        "init_approval_pending",
        "本上下文存在尚未领取的一次性初始化批准；为避免按既有代次规则使其意外失效或被消费，本次申请未发起、未改 epoch、未触碰该令牌。请先完成该初始化或由用户显式处理/撤销后再申请，也可由用户通过终端 mcp-control 显式管理。",
      );
    }
    const pendingRef = this.pendingReferenceRequests.get(contextKey);
    if (pendingRef && !pendingRef.canceled) {
      return this.buildAccessRequestFailure(
        contextKey,
        intent,
        "reference_confirmation_pending",
        "本上下文已有正在等待用户确认的引用专项批准；本次工作空间授权申请未发起、未改 epoch、未取代该确认。请待其完成或由用户显式处理后再申请。",
      );
    }

    // 4) Respect existing anti-reprompt suppression and post-failure cooldowns.
    if (!this.store.canAutoPrompt(contextKey)) {
      const st = this.store.publicStatus(contextKey);
      if (st.state === "revoked_or_denied") {
        return this.buildAccessRequestFailure(
          contextKey,
          intent,
          "auto_prompt_suppressed",
          "本上下文此前未获确认/取消、被撤销或身份失效，按既有防重弹保护本次不再自动弹出确认框，未改变现有授权。",
        );
      }
      return this.buildAccessRequestFailure(
        contextKey,
        intent,
        "cooldown_active",
        "上一次授权申请尚未获得确认，仍处于既有防重弹冷却期内，本次未重复弹窗、未改变现有授权。",
      );
    }

    // 5) Candidate root: current verified workspace root when this context has an active grant,
    //    otherwise initial session directory (never a model-supplied path). Human folder choice in
    //    the native dialog remains available via runDialogApprovalFlow ("选择其他目录").
    const candidateRootInput = active?.allowedRoots?.[0] ?? this.pendingCandidateRoot ?? this.sessionCwd;
    const cand = inspectCandidateWorkspace(candidateRootInput);
    if (!cand.ok || !cand.realRoot) {
      return this.buildAccessRequestFailure(contextKey, intent, "invalid_candidate", this.failureMessageForAccessOutcome(intent, "invalid_candidate"));
    }

    // Synchronous epoch bump + registration before any await so concurrent same-scope callers coalesce.
    const epoch = this.store.beginApprovalRequest(contextKey);
    this.inflightLazy.delete(contextKey);
    const preset = intent.requestAccess;
    const projectScope = intent.projectScope;
    const flowPromise = this.runDialogApprovalFlow(
      contextKey,
      this.candidateInfoFromInspection(cand),
      epoch,
      undefined,
      preset,
      projectScope,
    );
    const promise = (async (): Promise<AccessRequestOutcome> => {
      const outcome = await flowPromise;
      if (!outcome.committed || !this.isEpochLive(contextKey, epoch)) {
        return { ok: false, reason: outcome.reason };
      }
      // Post-approval only: verifiedStatusFor re-reads identity to confirm the committed grant is usable.
      const st = this.verifiedStatusFor(contextKey);
      const g = this.store.getActiveGrant(contextKey);
      if (st.state !== "active" || !g || g.grantId !== outcome.committedGrantId || g.allowedRoots[0] !== outcome.committedRoot || !grantCoversAccessRequest(g, intent)) {
        return { ok: false, reason: "grant_not_effective_after_commit" };
      }
      return { ok: true, reason: "approved", grantId: g.grantId };
    })();
    const entry: PendingAccessRequest = { requestAccess: preset, projectScope, epoch, promise };
    this.inflightAccessRequests.set(contextKey, entry);
    void promise.finally(() => {
      if (this.inflightAccessRequests.get(contextKey) === entry) this.inflightAccessRequests.delete(contextKey);
    });
    const outcome = await promise;
    return this.respondToAccessOutcome(contextKey, intent, outcome, false);
  }

  /* ---- SFDE-07 (B03-1C-02-A / B1): controlled reference capability lifecycle and dedicated approval ---- */

  /**
   * Minimal controlled lifecycle. Opening registers a trusted original-end provider; closing (or
   * re-opening with another generation) invalidates every existing reference approval and any
   * pending reference confirmation, so nothing is restored automatically. Workspace grants and
   * workspace data are never touched. Superseding a pending confirmation uses the existing B02
   * request-generation rule, so an unclaimed one-time init approval on that context is invalidated
   * (never executed or rewritten); this is not a revoke or modification of that init approval.
   */
  openReferenceCapability(provider: ControlledReferenceProvider): OpenReferenceCapability {
    const opened = this.referenceEndpoints.open(provider);
    this.store.revokeAllReferenceApprovals();
    this.supersedePendingReferenceRequests();
    return opened;
  }

  closeReferenceCapability(): void {
    this.referenceEndpoints.close();
    this.store.revokeAllReferenceApprovals();
    this.supersedePendingReferenceRequests();
  }

  private supersedePendingReferenceRequests(): void {
    for (const [contextKey, pending] of this.pendingReferenceRequests) {
      pending.canceled = true;
      // B02 generation rule: the new request supersedes the pending confirmation and invalidates an
      // unclaimed one-time init approval on the same context (never executes or rewrites it).
      this.store.beginApprovalRequest(contextKey);
    }
    this.pendingReferenceRequests.clear();
  }

  private async runReferenceApprovalFlow(
    contextKey: string,
    epoch: number,
    request: ReferenceApprovalRequest,
    capability: OpenReferenceCapability,
  ): Promise<ReferenceApprovalOutcome> {
    if (!this.isEpochLive(contextKey, epoch)) return { committed: false, reason: "superseded" };
    const nonce = randomBytes(4).toString("hex");
    const ttlMinutes = Math.max(1, Math.round(DEFAULT_REFERENCE_APPROVAL_TTL_MS / 60000));
    // Confirmation content is generated by the trusted side from the resolved context and the open
    // capability; socket/model fields only selected the request, never the scope shown here.
    const dialogInput: ApprovalDialogInput = {
      preset: "reference_inspect",
      presetLabel: REFERENCE_PRESET_LABEL,
      projectScope: request.projectScope,
      workspaceName: "",
      workspaceRootReal: "",
      actions: [...request.operations],
      ttlMinutes,
      nonce,
      approvedOperations: [...request.operations],
      readOperations: [...request.operations],
      writeOperations: [],
      enterpriseRefPreview: request.enterpriseRef,
      confirmButtonLabel: REFERENCE_CONFIRM_BUTTON,
      referenceInspect: {
        operation: request.operations[0],
        operations: [...request.operations],
        targetRef: request.targetRef,
        targetRefs: [...request.targetRefs],
        purpose: request.purpose,
        endpointId: capability.provider.providerId,
        enterpriseRef: request.enterpriseRef,
        projectScope: request.projectScope,
        contextKey,
        sessionBound: contextKey.startsWith("sid:"),
        initApprovalInvalidated: request.initApprovalInvalidated,
      },
    };
    let outcome: Awaited<ReturnType<DialogRunner>>;
    try {
      outcome = await this.dialogRunner(dialogInput);
    } catch (err) {
      outcome = { kind: "error", detail: String((err as Error)?.message ?? err).slice(0, 120) };
    }
    // Only clear our own entry; a newer request on the same context must stay tracked.
    const pending = this.pendingReferenceRequests.get(contextKey);
    if (pending && pending.epoch === epoch) this.pendingReferenceRequests.delete(contextKey);
    if (!pending || pending.epoch !== epoch || pending.canceled) return { committed: false, reason: "superseded" };
    if (!this.isEpochLive(contextKey, epoch)) return { committed: false, reason: "superseded" };
    if (outcome.kind !== "approved") return { committed: false, reason: outcome.kind };
    const live = this.referenceEndpoints.current;
    if (!live || live.generation !== capability.generation) return { committed: false, reason: "capability_changed" };
    const committed = this.store.commitUserApprovedReference(contextKey, epoch, {
      host: "qoder",
      enterpriseRef: request.enterpriseRef,
      projectScope: request.projectScope,
      targetRef: request.targetRef,
      targetRefs: request.targetRefs,
      operations: request.operations,
      purpose: request.purpose,
      endpointId: capability.provider.providerId,
      capabilityGeneration: capability.generation,
      approvalNonce: nonce,
      requestEpoch: epoch,
      ttlMs: DEFAULT_REFERENCE_APPROVAL_TTL_MS,
    });
    if (!committed) return { committed: false, reason: "superseded" };
    return { committed: true, reason: "approved", approval: committed };
  }

  private async approveReference(raw: Record<string, unknown>, explicitCtx: string | null): Promise<Record<string, unknown>> {
    if (typeof raw.preset === "string" && raw.preset.trim()) {
      return { ok: false, approved: false, pid: this.pid, code: "INVALID_PRESET", message: "引用专项批准不是工作空间预设，不接受 --preset；它只覆盖显式列出的引用、操作子集与一个用途，与四类工作空间预设正交。" };
    }
    if (typeof raw.candidateRoot === "string" && raw.candidateRoot.trim()) {
      return { ok: false, approved: false, pid: this.pid, code: "INVALID_INPUT", message: "引用专项批准与工作空间目录无关，不接受 --root；企业、项目、目标与用途直接在确认框内核对。" };
    }
    const capability = this.referenceEndpoints.current;
    if (!capability) {
      return { ok: false, approved: false, pid: this.pid, code: "CAPABILITY_NOT_AVAILABLE", message: "受控引用核验能力未开放（运行时没有可信受控原端），未发起引用专项批准；既有工作空间授权不变。" };
    }
    // B1: targets may arrive as the A single `referenceTarget` or as the explicit list `referenceTargets`;
    // operations default to `reference.inspect` only (the A form). Both are normalized and validated by
    // the shared scope validator before any dialog, exactly like a wildcard project. The two target
    // forms are alternatives: a request carrying both is ambiguous and refused, never merged.
    if (Array.isArray(raw.referenceTargets) && cleanControlToken(raw.referenceTarget) !== "") {
      return { ok: false, approved: false, pid: this.pid, code: "INVALID_INPUT", message: "引用专项批准只能指定一种目标形式（referenceTargets 列表或单条 referenceTarget），不能同时提供；未发起确认，未改变现有授权。" };
    }
    const rawTargets = Array.isArray(raw.referenceTargets) ? raw.referenceTargets : raw.referenceTarget;
    const targets = normalizeReferenceTargets(rawTargets);
    if (!targets.ok) {
      return { ok: false, approved: false, pid: this.pid, code: targets.code, field: targets.field, scopeKind: targets.kind, message: targets.message };
    }
    const ops = normalizeReferenceOperations(raw.referenceOperations);
    if (!ops.ok) {
      return { ok: false, approved: false, pid: this.pid, code: ops.code, field: ops.field, scopeKind: ops.kind, message: ops.message };
    }
    const request: ReferenceApprovalRequest = {
      targetRef: targets.targets[0],
      targetRefs: targets.targets,
      operations: ops.operations,
      purpose: cleanControlToken(raw.purpose),
      projectScope: cleanControlToken(raw.projectScope),
      enterpriseRef: cleanControlToken(raw.enterpriseHint),
      initApprovalInvalidated: false,
    };
    const scopeError = validateReferenceApprovalScope(request);
    if (scopeError) {
      return { ok: false, approved: false, pid: this.pid, code: scopeError.code, field: scopeError.field, scopeKind: scopeError.kind, message: scopeError.message };
    }
    const targetCk = this.store.resolveControlTargetContext(explicitCtx);
    if (!targetCk) {
      const contextKeys = this.store.knownContexts();
      return {
        ok: false, approved: false, code: "CONTEXT_REQUIRED", pid: this.pid, contextCount: contextKeys.length, contextKeys,
        contexts: contextKeys.map((ck) => ({ contextKey: ck })),
        message: "当前实例存在多个会话上下文，请加 --context <contextKey或sessionId> 指定目标会话；引用专项批准必须绑定一个可靠会话",
      };
    }
    if (!targetCk.startsWith("sid:")) {
      // R02: process + target + purpose cannot prove that a later call is the user's original request.
      // Refuse before any epoch change or dialog, and leave nothing that a later same-parameter call could claim.
      return {
        ok: false, approved: false, code: "SESSION_REQUIRED", pid: this.pid, contextKey: targetCk,
        message: "无可靠会话：无法把本次批准唯一对应到原请求，已拒绝且未发起确认，未建立任何可由后续同参调用领取的授权。请在目标 Qoder 会话中先发起调用，或用 --context <sessionId> 指定可靠会话后重试。",
      };
    }
    // B1-FIX R02: one session holds ONE enterprise/project reference scope. While any approval of this
    // context is active, another scope is refused BEFORE any epoch change or dialog: nothing is
    // superseded, canceled, revoked or committed, and no approval is ever selected across scopes.
    // Only opaque approval ids (and the caller's own request) are echoed, exactly like targeted revoke.
    const scopes = this.store.listActiveReferenceScopes(targetCk);
    const sameScope = (s: { enterpriseRef: string; projectScope: string }) => s.enterpriseRef === request.enterpriseRef && s.projectScope === request.projectScope;
    if (scopes.length > 1 || (scopes.length === 1 && !sameScope(scopes[0]))) {
      const ids = scopes.flatMap((s) => s.approvalIds);
      return {
        ok: false, approved: false, pid: this.pid, code: "REFERENCE_SCOPE_CONFLICT", contextKey: targetCk,
        conflictingApprovalIds: ids, conflictCount: ids.length, existingScopeCount: scopes.length,
        status: this.verifiedStatusFor(targetCk),
        message: `同一会话已持有 ${ids.length} 项其他企业/项目范围的引用专项批准（批准 ID：${ids.join("、")}，其企业/项目见 status），本次申请（企业 ${request.enterpriseRef}，项目 ${request.projectScope}）已拒绝：未发起确认、未取代任何等待确认、未改变现有授权。同一会话同一时间只保留一个企业/具体项目范围，不会自动切换或选取；请先用 revoke --reference <approvalId> 显式撤销上述批准（撤销后旧批准、在途调用与等待确认均失效且不自动恢复），再重新发起本范围的批准。`,
      };
    }
    const hadUnclaimedInit = this.store.getActiveInitApproval(targetCk) !== null;
    request.initApprovalInvalidated = hadUnclaimedInit;
    const epoch = this.store.beginApprovalRequest(targetCk);
    this.inflightLazy.delete(targetCk);
    this.pendingReferenceRequests.set(targetCk, { epoch, targetRef: request.targetRef, targetRefs: request.targetRefs, operations: request.operations, purpose: request.purpose, canceled: false });
    const outcome = await this.runReferenceApprovalFlow(targetCk, epoch, request, capability);
    const st = this.verifiedStatusFor(targetCk);
    if (outcome.committed && outcome.approval) {
      const a = outcome.approval;
      const minutes = Math.round(DEFAULT_REFERENCE_APPROVAL_TTL_MS / 60000);
      const initNote = hadUnclaimedInit ? "同一上下文尚未领取的一次性初始化批准已按既有代次规则失效（未执行、未改写）；" : "";
      const scopeText = `操作 ${a.operations.join("、")} 对 ${a.targetRefs.length} 条目标引用（${a.targetRefs.join("、")}）`;
      return {
        ok: true, approved: true, pid: this.pid, code: "OK", contextKey: targetCk,
        referenceApproval: {
          referenceApprovalId: a.referenceApprovalId, operation: a.operation, operations: [...a.operations], targetRef: a.targetRef, targetRefs: [...a.targetRefs], purpose: a.purpose,
          enterpriseRef: a.enterpriseRef, projectScope: a.projectScope, endpointId: a.endpointId,
          sessionBound: true, singleUse: false, expiresAt: a.expiresAt,
        },
        status: st,
        message: `已确认引用专项批准：仅 ${scopeText} 用于「${a.purpose}」（单一企业 ${a.enterpriseRef}，具体项目 ${a.projectScope}，原端 ${a.endpointId}），本会话最长 ${minutes} 分钟，不跨会话继承；范围内可核验任意子集，超出须重新批准；同一会话同一时间只保留这一个企业/项目范围，切换范围须先撤销既有专项批准（撤销后不自动恢复）。${initNote}本批准不是持续工作空间授权，不切换也不扩大既有持续读写目标。`,
      };
    }
    const initNote = hadUnclaimedInit ? "同一上下文尚未领取的一次性初始化批准已按既有代次规则失效（未执行、未改写）；" : "";
    const messages: Record<string, string> = {
      superseded: `本次引用专项批准申请已被更新的撤销或批准操作取代，未建立批准。${initNote}既有持续工作空间授权不变。`,
      capability_changed: `确认期间受控原端能力已关闭或重开，未建立批准；需在当前能力下重新发起。${initNote}既有持续工作空间授权不变。`,
      denied: `用户拒绝，未建立引用专项批准。${initNote}既有持续工作空间授权不变。`,
      canceled: `用户取消，未建立引用专项批准。${initNote}既有持续工作空间授权不变。`,
      timeout: `确认框超时未获用户确认，未建立引用专项批准。${initNote}既有持续工作空间授权不变。`,
    };
    return {
      ok: false, approved: false, pid: this.pid, code: outcome.reason === "superseded" ? "SUPERSEDED" : "NOT_APPROVED", contextKey: targetCk, status: st,
      message: messages[outcome.reason] ?? `未获用户有效确认或宿主确认框不可用，未建立引用专项批准。${initNote}既有持续工作空间授权不变。`,
    };
  }

  async handleControlCommand(raw: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cmd = typeof raw.cmd === "string" ? raw.cmd : "";
    const explicitCtx = typeof raw.context === "string" && raw.context.trim() ? raw.context : null;

    if (cmd === "status") {
      const target = this.store.resolveControlTargetContext(explicitCtx);
      if (target === null) {
        const contexts = this.store.knownContexts().map((ck) => this.verifiedStatusFor(ck));
        return { ok: true, pid: this.pid, ambiguous: true, contextCount: contexts.length, contexts, message: "当前实例存在多个会话上下文，以下为各上下文独立状态（当前有效目录以各 context 的 allowedRoot 为准；可用 --context 指定单查）" };
      }
      return { ok: true, pid: this.pid, ambiguous: false, status: this.verifiedStatusFor(target), message: "当前有效工作空间范围以 status.allowedRoot 与 status.projectScope 为准（不返回进程启动目录或切换前历史路径）" };
    }

    if (cmd === "revoke") {
      // SFDE-07: targeted revoke of ONE reference approval OR its waiting confirmation. It never uses a
      // whole-context/session revoke, never touches workspace grants or other reference approvals, and
      // scans the whole lifecycle (waiting confirmation -> approved -> claimed -> in flight).
      // P01: ambiguity is judged by LOGICAL approvals (context + target + purpose), never only by the
      // number of contexts. An approval and its claimed / multiple in-flight executions are one item;
      // a waiting confirmation of the same (context, target, purpose) is a renewal of that item.
      const rawId = cleanControlToken(raw.referenceApprovalId);
      const rawTarget = cleanControlToken(raw.referenceTarget);
      if (rawId || rawTarget) {
        // mcp-control sends an approval id as referenceApprovalId; direct/older callers may pass an id
        // via referenceTarget. Ids are globally unique; everything else is a target ref.
        const idKey = rawId || (isReferenceApprovalId(rawTarget) ? rawTarget : "");
        const targetKey = rawTarget && !isReferenceApprovalId(rawTarget) ? rawTarget : "";
        if (rawId && targetKey) {
          return { ok: false, revoked: false, pid: this.pid, code: "INVALID_INPUT", message: "--reference 只能指定一个批准 ID 或一个目标引用，不能同时指定不同的 ID 与目标；未执行撤销。" };
        }
        const explicitCk = explicitCtx ? this.store.normalizeContextKey(explicitCtx) : null;
        const located = this.store.locateReferenceApprovals({
          ...(idKey ? { referenceApprovalId: idKey } : {}),
          ...(targetKey ? { targetRef: targetKey } : {}),
          ...(explicitCk ? { contextKey: explicitCk } : {}),
        });
        const pending = targetKey
          ? [...this.pendingReferenceRequests.entries()].filter(([ck, p]) => !p.canceled && p.targetRefs.includes(targetKey) && (!explicitCk || ck === explicitCk))
          : [];
        const contextKeys = [...new Set([...located.map((l) => l.contextKey), ...pending.map(([ck]) => ck)])].sort();
        if (contextKeys.length > 1) {
          return {
            ok: false, revoked: false, pid: this.pid, code: "CONTEXT_REQUIRED", contextKeys,
            message: "多个会话上下文都有该目标引用的专项批准或等待确认，请用 --reference <approvalId> 或加 --context <contextKey或sessionId> 指定唯一目标；未撤销任何授权",
          };
        }
        if (located.length === 0 && pending.length === 0) {
          return {
            ok: false, revoked: false, found: false, pid: this.pid, code: "REFERENCE_APPROVAL_NOT_FOUND",
            revokedScope: `reference:${idKey || targetKey}`,
            message: "未找到该标识对应的有效引用专项批准或等待确认（可能从未存在、已过期、已撤销或已失效）；未执行撤销，不能声称已撤销",
          };
        }
        // P01: several independent matches within one context must change nothing: different purposes
        // (A), or — B1 — more than one independent approval/confirmation covering this target even with
        // the same purpose (different target sets or operation subsets), so a set approval never
        // revokes another independent approval by target. An approved item plus its own waiting renewal
        // of the identical scope is still ONE logical item. Refuse BEFORE any epoch change, revoke or
        // cancel, name the approval ids so the caller can select precisely, and leave every waiting
        // confirmation to its normal flow. Only opaque ids, lifecycle state, operation subset and the
        // caller-visible purpose are echoed; no enterprise, project, endpoint, nonce or original-end detail.
        const purposes = [...new Set([...located.map((l) => l.purpose), ...pending.map(([, p]) => p.purpose)])];
        const logicalKeys = new Set([
          ...located.map((l) => referenceApprovalScopeKey({ contextKey: l.contextKey, purpose: l.purpose, targetRefs: l.targetRefs, operations: l.operations })),
          ...pending.map(([ck, p]) => referenceApprovalScopeKey({ contextKey: ck, purpose: p.purpose, targetRefs: p.targetRefs, operations: p.operations })),
        ]);
        if (purposes.length > 1 || logicalKeys.size > 1) {
          const candidates = [
            ...located.map((l) => ({ referenceApprovalId: l.referenceApprovalId, state: l.inFlight ? "approved_in_flight" as const : "approved" as const, purpose: l.purpose, targetCount: l.targetRefs.length, operations: [...l.operations] })),
            ...pending.map(([, p]) => ({ state: "pending_confirmation" as const, purpose: p.purpose, targetCount: p.targetRefs.length, operations: [...p.operations] })),
          ];
          const summary = candidates
            .map((c) => "referenceApprovalId" in c
              ? `${c.referenceApprovalId}（${c.state === "approved_in_flight" ? "已批准，有在途执行" : "已批准"}，用途「${c.purpose}」，${c.targetCount} 条目标，操作 ${c.operations.join("/")}）`
              : `等待确认（用途「${c.purpose}」，${c.targetCount} 条目标，操作 ${c.operations.join("/")}）`)
            .join("、");
          const why = purposes.length > 1 ? "用途不同" : "目标集合或操作子集不同，属相互独立的批准";
          return {
            ok: false, revoked: false, found: true, pid: this.pid, code: "REFERENCE_APPROVAL_AMBIGUOUS",
            revokedScope: `reference:${idKey || targetKey}`, contextKey: contextKeys[0] ?? null, targetRef: targetKey,
            matchCount: candidates.length, candidates,
            message: `同一会话内该目标匹配 ${candidates.length} 项相互独立的引用专项批准或等待确认（${why}）：${summary}。未执行任何撤销、未取消任何等待确认，不能声称已撤销。请用 --reference <approvalId> 只撤销指定的已批准项；等待确认项不受影响，将继续按原确认流程处理，待其结束后可再按批准 ID 或目标处理。`,
          };
        }
        // Cancel only the matching waiting confirmation(s). The new request generation also invalidates
        // an unclaimed one-time init approval on that context (existing B02 rule); it never executes or
        // rewrites that init approval.
        const initInvalidatedContexts: string[] = [];
        for (const [ck, p] of pending) {
          if (this.store.getActiveInitApproval(ck) !== null) initInvalidatedContexts.push(ck);
          p.canceled = true;
          this.store.beginApprovalRequest(ck);
          this.inflightLazy.delete(ck);
          this.pendingReferenceRequests.delete(ck);
        }
        const revokedIds: string[] = [];
        for (const loc of located) {
          const r = this.store.revokeReferenceApproval(loc.referenceApprovalId);
          if (r.found) revokedIds.push(loc.referenceApprovalId);
        }
        const verified = revokedIds.length === located.length
          && revokedIds.every((id) => this.store.findActiveReferenceApprovalById(id) === null && !this.store.referenceApprovalHasLiveExecution(id))
          && pending.every(([ck]) => this.pendingReferenceRequests.get(ck) === undefined);
        const initNote = initInvalidatedContexts.length > 0
          ? "本次取代等待确认的请求已按既有代次规则使同上下文尚未领取的一次性初始化批准失效（未执行、未改写）；"
          : "";
        const targetRef = targetKey || located[0]?.targetRef;
        const scopeNote = located[0] ? `所属专项批准共 ${located[0].targetRefs.length} 条目标、操作 ${located[0].operations.join("/")}，整项撤销` : "等待确认";
        return {
          ok: verified,
          revoked: verified,
          found: true,
          pid: this.pid,
          code: verified ? "OK" : "REVOKE_UNVERIFIED",
          revokedScope: `reference:${idKey || targetKey}`,
          referenceApprovalId: located.length === 1 ? located[0].referenceApprovalId : undefined,
          revokedApprovalIds: revokedIds,
          canceledPendingConfirmations: pending.length,
          targetRef,
          contextKey: contextKeys[0] ?? explicitCk ?? null,
          status: contextKeys[0] ? this.verifiedStatusFor(contextKeys[0]) : undefined,
          message: verified
            ? `已确认撤销引用专项批准（目标「${targetRef}」，${scopeNote}；覆盖等待确认、已批准、领取及在途执行）：未开始的调用将在访问前拒绝且不查询原端，已进入原端的在途调用不交付结果。${initNote}工作空间持续授权不变，其他独立引用专项批准不受影响。`
            : "撤销后复核发现该专项批准仍有在途执行或等待确认未失效，撤销未确认",
        };
      }
      const target = explicitCtx ? this.store.resolveControlTargetContext(explicitCtx) : null;
      if (explicitCtx && target) {
        this.store.revokeContext(target);
        this.inflightLazy.delete(target);
      } else {
        // Semantically explicit "revoke all contexts of this instance" when no specific context given.
        this.store.revokeProcess();
        this.inflightLazy.clear();
      }
      const verified = this.store.verifyRevoked(target);
      return {
        ok: verified,
        revoked: verified,
        pid: this.pid,
        revokedScope: target ?? "all_contexts_in_instance",
        status: target ? this.verifiedStatusFor(target) : undefined,
        contexts: target ? undefined : this.store.knownContexts().map((ck) => this.verifiedStatusFor(ck)),
        message: verified ? "已确认撤销目标范围的授权" : "撤销后复核发现仍存在有效授权，撤销未确认",
      };
    }

    if (cmd === "approve" || cmd === "switch") {
      // SFDE-07: dedicated reference.* approval (not a preset; orthogonal to workspace grants).
      if (cleanControlToken(raw.referenceTarget) || (Array.isArray(raw.referenceTargets) && raw.referenceTargets.length > 0) || (typeof raw.purpose === "string" && raw.purpose.trim())) {
        if (cmd === "switch") {
          return { ok: false, approved: false, pid: this.pid, code: "INVALID_SWITCH_REFERENCE", message: "switch 仅用于切换持续工作空间范围，不支持引用专项批准；请改用 approve --reference <ref> --purpose <purpose> --project <项目> --enterprise <企业>。" };
        }
        return this.approveReference(raw, explicitCtx);
      }
      // R04: switch --preset init is semantically invalid — reject in server BEFORE touching epoch, dialog, tokens or existing grants.
      if (cmd === "switch" && normalizePresetName(raw.preset) === "one_time_init") {
        const curTarget = this.store.resolveControlTargetContext(explicitCtx);
        const curSt = curTarget ? this.verifiedStatusFor(curTarget) : null;
        return {
          ok: false, approved: false, initApproved: false, code: "INVALID_SWITCH_PRESET", pid: this.pid,
          status: curSt ?? undefined,
          message: "初始化是独立的一次性批准，不支持 switch --preset init 切换持续工作范围。请改用 switch --preset history-read 或 switch --preset write 切换持续查阅/读写目标，或改用 approve --preset init 单独批准初始化（不会改变当前持续读写目标）。",
        };
      }
      const targetCk = this.store.resolveControlTargetContext(explicitCtx);
      if (!targetCk) {
        // Minimal disclosure on ambiguous target: context identifiers only, never unverified grant details (state/allowedRoot/enterpriseRef/workspaceId/initApproval).
        const contextKeys = this.store.knownContexts();
        return {
          ok: false, approved: false, code: "CONTEXT_REQUIRED", pid: this.pid,
          contextCount: contextKeys.length,
          contextKeys,
          contexts: contextKeys.map((ck) => ({ contextKey: ck })),
          message: "当前实例存在多个会话上下文，请加 --context <contextKey或sessionId> 指定目标会话（可先用 status 查看各上下文当前有效状态）",
        };
      }
      // Control entry only selects which native dialog preset to show. Socket fields never directly grant permissions.
      const preset = normalizePresetName(raw.preset);
      if (!preset) {
        return {
          ok: false, approved: false, code: "INVALID_PRESET", pid: this.pid, contextKey: targetCk,
          status: this.verifiedStatusFor(targetCk),
          message: "不支持的 preset；可选 inspect（仅检查）/ history-read（历史查阅）/ write（项目日常写入）/ init（一次性初始化）",
        };
      }
      const presetSpec = GRANT_PRESET_SPECS[preset];
      const psText = typeof raw.projectScope === "string" ? raw.projectScope.trim() : "";
      const explicitProjectScope = psText ? psText : undefined;
      if (presetSpec.requiresProjectScope && !explicitProjectScope) {
        return {
          ok: false, approved: false, code: "PROJECT_SCOPE_REQUIRED", pid: this.pid, contextKey: targetCk,
          status: this.verifiedStatusFor(targetCk),
          message: "该授权类别必须明确项目范围：请通过 --project <项目范围> 指定（如确需整个工作空间全部项目，须显式指定 --project '*' 并在原生确认框核对）",
        };
      }
      const candidateRoot: string | null = typeof raw.candidateRoot === "string" && raw.candidateRoot.trim() ? raw.candidateRoot.trim() : null;
      const enterpriseHint = typeof raw.enterpriseHint === "string" ? raw.enterpriseHint : undefined;
      const epoch = this.store.beginApprovalRequest(targetCk);
      this.inflightLazy.delete(targetCk);

      let cand;
      if (candidateRoot) {
        cand = inspectCandidateWorkspace(candidateRoot, enterpriseHint);
      } else {
        let chosen: Awaited<ReturnType<ChooseFolderRunner>>;
        try { chosen = await this.chooseFolderRunner(this.sessionCwd); }
        catch { chosen = { canceled: true }; }
        if (!this.store.isRequestCurrent(targetCk, epoch)) {
          return { ok: false, approved: false, code: "SUPERSEDED", pid: this.pid, status: this.verifiedStatusFor(targetCk), message: "本次授权申请已被更新的撤销或批准操作取代，未建立授权" };
        }
        if (chosen.canceled || !chosen.path) {
          this.store.recordApprovalFailure(targetCk, epoch, "canceled");
          return { ok: false, approved: false, pid: this.pid, status: this.verifiedStatusFor(targetCk), message: "用户取消或未选择候选目录，未建立授权" };
        }
        cand = inspectCandidateWorkspace(chosen.path, enterpriseHint);
      }
      if (!this.store.isRequestCurrent(targetCk, epoch)) {
        return { ok: false, approved: false, code: "SUPERSEDED", pid: this.pid, status: this.verifiedStatusFor(targetCk), message: "本次授权申请已被更新的操作取代，未建立授权" };
      }
      if (!cand.ok || !cand.realRoot) {
        this.store.recordApprovalFailure(targetCk, epoch, "error");
        return { ok: false, approved: false, pid: this.pid, status: this.verifiedStatusFor(targetCk), message: cand.message ?? "候选目录不可用，未建立授权" };
      }
      const outcome = await this.runDialogApprovalFlow(targetCk, this.candidateInfoFromInspection(cand), epoch, enterpriseHint, preset, explicitProjectScope);
      const st = this.verifiedStatusFor(targetCk);

      if (preset === "one_time_init") {
        const tok = outcome.committed ? this.store.getActiveInitApproval(targetCk) : null;
        const okInit = Boolean(outcome.committed && tok && outcome.committedInitId && tok.initApprovalId === outcome.committedInitId);
        const msgInit = okInit
          ? "已确认一次性工作空间初始化批准（仅限本次目标目录单次 workspace.init；当前持续会话读写目标未切换，也未授予持续读写权限）"
          : outcome.reason === "superseded"
            ? "本次初始化批准申请已被更新的撤销或批准请求取代，未写入批准"
            : "未获得用户对本次初始化的原生确认（或身份核验未通过），未建立初始化批准";
        return { ok: okInit, approved: okInit, initApproved: okInit, oneTimeInit: true, persistentTarget: st.state === "active" ? (st.allowedRoot ?? null) : null, pid: this.pid, code: okInit ? "OK" : (outcome.reason === "superseded" ? "SUPERSEDED" : "NOT_APPROVED"), contextKey: targetCk, status: st, message: msgInit };
      }

      const grant = outcome.committed ? this.store.getActiveGrant(targetCk) : null;
      const ok = Boolean(
        outcome.committed && grant && outcome.committedGrantId && outcome.committedRoot &&
        grant.grantId === outcome.committedGrantId && grant.preset === preset && st.state === "active" &&
        grant.allowedRoots[0] === outcome.committedRoot && st.allowedRoot === outcome.committedRoot &&
        grant.projectScope === (explicitProjectScope ?? grant.projectScope),
      );
      const message = ok
        ? (cmd === "switch" ? "已确认切换并建立目标工作空间授权" : `已确认建立授权：${presetSpec.label}`)
        : outcome.reason === "superseded"
          ? "本次授权申请已被更新的撤销或批准请求取代，未写入授权"
          : "未获得用户原生确认（或身份核验未通过），未建立或更新授权；原有仍合法有效的授权未被改动";
      return { ok, approved: ok, pid: this.pid, code: ok ? "OK" : (outcome.reason === "superseded" ? "SUPERSEDED" : "NOT_APPROVED"), preset, contextKey: targetCk, status: st, message };
    }

    return { ok: false, message: "不支持的授权控制命令" };
  }

  async handleMessage(msg: any): Promise<Record<string, unknown> | null> {
    if (!msg || typeof msg !== "object") return null;
    if (msg.method === "initialize") {
      return {
        jsonrpc: "2.0", id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "sfde-workspace-mcp", version: "0.1.0" },
        },
      };
    }
    if (msg.method === "ping") return { jsonrpc: "2.0", id: msg.id, result: {} };
    // SFDE-07: the reference tool is exposed only while the controlled capability is open; closed by default.
    if (msg.method === "tools/list") return { jsonrpc: "2.0", id: msg.id, result: { tools: buildMcpToolDefinitions(this.registry, { includeReference: this.referenceEndpoints.isOpen() }) } };
    if (msg.method === "tools/call") {
      const name = msg.params?.name;
      const args = msg.params?.arguments;
      const spec = findMcpOperationSpec(name);
      if (!spec) {
        return { jsonrpc: "2.0", id: msg.id, result: wrapMcpEnvelope(blockedEnvelope("INVALID_INPUT", "本 MCP 仅暴露 12 项既定工作空间工具（受控原端能力开放时另暴露 3 项 reference_inspect / reference_check / reference_verify）；备份、恢复、迁移、交接等操作未开放，也不提供通用任意操作入口", typeof name === "string" ? name : "mcp.unknown"), 3, true, typeof name === "string" ? name : "mcp.unknown", null) };
      }
      const isPlain = Boolean(args && typeof args === "object" && !Array.isArray(args));
      if (!isPlain) {
        return { jsonrpc: "2.0", id: msg.id, result: wrapMcpEnvelope(blockedEnvelope("INVALID_INPUT", "工具参数必须为 JSON 对象", spec.c04Operation), 3, true, spec.c04Operation, null) };
      }
      const contextKey = this.store.contextKeyForMeta(msg.params?._meta);
      // AUTH-UX-02: non-empty workspace_inspect is the explicit project access request form, handled
      // exclusively at MCP layer. The `{}` default branch below is unchanged.
      if (spec.mcpName === "workspace_inspect" && Object.keys(args).length > 0) {
        const accessResult = await this.handleWorkspaceAccessRequest(contextKey, args);
        return { jsonrpc: "2.0", id: msg.id, result: accessResult };
      }
      let result = await runAuthorizedMcpOperation({
        mcpName: spec.mcpName, args, contextKey, store: this.store, registry: this.registry, packageRoot: this.packageRoot,
        referenceEndpoints: this.referenceEndpoints,
      });
      if (spec.mcpName === "workspace_inspect" && Object.keys(args).length === 0 && result.isError && !this.stopped) {
        const parsed = JSON.parse(result.content[0].text);
        const code = parsed?.issues?.[0]?.code;
        const noGrantState = this.verifiedStatusFor(contextKey).state;
        if (code === "SCOPE_DENIED" && (noGrantState === "none" || noGrantState === "cooldown") && this.store.canAutoPrompt(contextKey)) {
          const attempt = await this.ensureGrantViaDialog(contextKey);
          if (attempt.committed) {
            result = await runAuthorizedMcpOperation({
              mcpName: spec.mcpName, args, contextKey, store: this.store, registry: this.registry, packageRoot: this.packageRoot,
              referenceEndpoints: this.referenceEndpoints,
            });
          } else {
            const reason = attempt.reason === "superseded" ? "本次批准请求已被更新的授权或撤销操作取代，当前未获得本调用可用授权" : this.store.denialReason(contextKey);
            result = wrapMcpEnvelope(blockedEnvelope("SCOPE_DENIED", reason, spec.c04Operation), 3, true, spec.c04Operation, null);
          }
        }
      }
      return { jsonrpc: "2.0", id: msg.id, result };
    }
    if (typeof msg.method === "string" && !msg.method.startsWith("notifications/") && msg.id !== undefined && msg.id !== null) {
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
    }
    return null;
  }

  startControlServer(): Promise<void> {
    if (!this.enableControlSocket || this.socketServer || this.stopped) return Promise.resolve();
    mkdirSync(this.controlDir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.controlDir, 0o700); } catch {}
    const instanceToken = `${this.pid}-${randomBytes(4).toString("hex")}`;
    this.socketPath = join(this.controlDir, `${instanceToken}.sock`);
    this.metaPath = join(this.controlDir, `${instanceToken}.json`);
    try { if (existsSync(this.socketPath)) rmSync(this.socketPath); } catch {}
    const srv = createServer((conn) => {
      this.openSockets.add(conn);
      let buf = "";
      let handled = false;
      const done = (obj: unknown) => {
        try { conn.end(JSON.stringify(obj) + "\n"); } catch {}
      };
      conn.setTimeout(200_000, () => conn.destroy());
      conn.on("data", (chunk) => {
        if (handled) return;
        buf += chunk.toString("utf8");
        if (buf.length > 65_536) { handled = true; done({ ok: false, message: "请求过大" }); return; }
        const idx = buf.indexOf("\n");
        if (idx < 0) return;
        handled = true;
        const line = buf.slice(0, idx);
        (async () => {
          try {
            const parsed = JSON.parse(line);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return done({ ok: false, message: "控制请求必须为 JSON 对象" });
            return done(await this.handleControlCommand(parsed));
          } catch {
            return done({ ok: false, message: "控制请求 JSON 无效" });
          }
        })();
      });
      conn.on("error", () => {});
      conn.on("close", () => { this.openSockets.delete(conn); });
    });
    this.socketServer = srv;
    return new Promise((res, rej) => {
      let settled = false;
      srv.once("error", (err) => { if (!settled) { settled = true; rej(err); } });
      srv.on("error", (err) => { if (settled) process.stderr.write(`sfde-mcp control socket error: ${String(err.message).slice(0, 200)}\n`); });
      srv.listen(this.socketPath, () => {
        settled = true;
        try { chmodSync(this.socketPath, 0o600); } catch {}
        writeFileSync(this.metaPath, `${JSON.stringify({
          pid: this.pid, socketPath: this.socketPath, startedAt: Date.now(), server: "sfde-workspace-mcp", protocol: 1,
        })}\n`, { mode: 0o600 });
        res();
      });
    });
  }

  get controlSocketPath(): string {
    return this.socketPath;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    // Invalidate all pending approvals on context end so delayed dialog responses cannot commit.
    this.store.revokeProcess();
    for (const s of this.openSockets) { try { s.destroy(); } catch {} }
    this.openSockets.clear();
    if (this.socketServer) { try { this.socketServer.close(); } catch {} this.socketServer = null; }
    for (const p of [this.socketPath, this.metaPath]) {
      if (p) { try { rmSync(p, { force: true }); } catch {} }
    }
  }
}

function isExplicitWorkspaceAccessMessage(msg: any): boolean {
  if (!msg || typeof msg !== "object" || msg.method !== "tools/call") return false;
  if (msg.params?.name !== "workspace_inspect") return false;
  const args = msg.params?.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length === 0) return false;
  return validateWorkspaceInspectMcpArgs(args).ok;
}

export async function main(): Promise<void> {
  const server = new WorkspaceMcpServer();
  const cleanupSync = () => { terminateActiveDialogs(); server.stop(); };
  process.on("exit", cleanupSync);
  try {
    await server.startControlServer();
  } catch (err) {
    process.stderr.write(`sfde-mcp control socket unavailable: ${String((err as Error)?.message ?? err).slice(0, 200)}\n`);
  }
  const send = (obj: unknown) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  const pendingExplicitAccess = new Set<Promise<void>>();
  let exiting = false;
  const shutdown = (exitCode = 0) => {
    if (exiting) return;
    exiting = true;
    cleanupSync();
    process.exit(exitCode);
  };
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    // Only valid explicit {requestAccess, projectScope} requests bypass the serial queue so an
    // overlapping request is judged at arrival by handleWorkspaceAccessRequest (same scope joins
    // the one in-flight dialog; different scope gets request_in_flight without a delayed dialog).
    if (isExplicitWorkspaceAccessMessage(msg)) {
      const p: Promise<void> = (async () => {
        if (exiting) return;
        const resp = await server.handleMessage(msg);
        if (resp && !exiting) send(resp);
      })().catch(() => {});
      pendingExplicitAccess.add(p);
      void p.then(() => { pendingExplicitAccess.delete(p); });
      return;
    }
    // Ordinary business, {} inspect and other messages stay strictly serial and still run after
    // all explicit requests that arrived before them (explicit handlers never await chain).
    const priorExplicit = [...pendingExplicitAccess];
    chain = chain.then(async () => {
      if (priorExplicit.length) await Promise.allSettled(priorExplicit);
      if (exiting) return;
      const resp = await server.handleMessage(msg);
      if (resp && !exiting) send(resp);
    }).catch(() => {});
  });
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGHUP", () => shutdown(0));
}

if (process.argv[1]) {
  let isMain = false;
  try { isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { isMain = false; }
  if (isMain) void main();
}
