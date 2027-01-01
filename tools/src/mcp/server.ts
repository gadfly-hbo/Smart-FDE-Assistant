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
  GRANT_PRESET_SPECS,
  normalizePresetName,
  type GrantPresetName,
} from "../approval/context.ts";
import {
  identityBindingMatches,
  inspectCandidateWorkspace,
  readIdentityBinding,
  statIdentityVersionMeta,
  runNativeApprovalDialog,
  runNativeChooseFolder,
  terminateActiveDialogs,
  type ApprovalDialogInput,
  type ChooseFolderRunner,
  type DialogRunner,
} from "../approval/native-dialog.ts";
import { blockedEnvelope, buildMcpToolDefinitions, findMcpOperationSpec, runAuthorizedMcpOperation, wrapMcpEnvelope } from "./tool-adapter.ts";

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
  private socketServer: Server | null = null;
  private socketPath = "";
  private metaPath = "";
  private openSockets = new Set<Socket>();
  private inflightLazy = new Map<string, { epoch: number; promise: Promise<ApprovalAttemptOutcome> }>();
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
    if (msg.method === "tools/list") return { jsonrpc: "2.0", id: msg.id, result: { tools: buildMcpToolDefinitions(this.registry) } };
    if (msg.method === "tools/call") {
      const name = msg.params?.name;
      const args = msg.params?.arguments;
      const spec = findMcpOperationSpec(name);
      if (!spec) {
        return { jsonrpc: "2.0", id: msg.id, result: wrapMcpEnvelope(blockedEnvelope("INVALID_INPUT", "本 MCP 仅暴露 12 项既定工作空间工具；备份、恢复、迁移、交接等操作未开放，也不提供通用任意操作入口", typeof name === "string" ? name : "mcp.unknown"), 3, true, typeof name === "string" ? name : "mcp.unknown", null) };
      }
      const isPlain = Boolean(args && typeof args === "object" && !Array.isArray(args));
      if (!isPlain) {
        return { jsonrpc: "2.0", id: msg.id, result: wrapMcpEnvelope(blockedEnvelope("INVALID_INPUT", "工具参数必须为 JSON 对象", spec.c04Operation), 3, true, spec.c04Operation, null) };
      }
      const contextKey = this.store.contextKeyForMeta(msg.params?._meta);
      let result = await runAuthorizedMcpOperation({
        mcpName: spec.mcpName, args, contextKey, store: this.store, registry: this.registry, packageRoot: this.packageRoot,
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
  let exiting = false;
  const shutdown = (exitCode = 0) => {
    if (exiting) return;
    exiting = true;
    cleanupSync();
    process.exit(exitCode);
  };
  rl.on("line", (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let msg: any;
      try { msg = JSON.parse(line); } catch { return; }
      const resp = await server.handleMessage(msg);
      if (resp) send(resp);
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
