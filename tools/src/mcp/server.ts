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
import { WORKSPACE_INSPECT_TOOL, blockedEnvelope, runAuthorizedWorkspaceInspect, wrapMcpEnvelope } from "./tool-adapter.ts";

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

  private toCommitFields(binding: NonNullable<ReturnType<typeof readIdentityBinding>["binding"]>, info: CandidateInputInfo, enterpriseHint: string | undefined, nonce: string) {
    const enterpriseRef = binding.initialized
      ? (binding.enterpriseRef as string)
      : (enterpriseHint && enterpriseHint.trim() ? enterpriseHint.trim() : info.candidateLabel || info.workspaceName || "candidate-uninitialized");
    return {
      enterpriseRef,
      projectScope: info.projectScope,
      allowedRootReal: info.realRoot,
      approvalNonce: nonce,
      identityInitialized: binding.initialized,
      workspaceId: binding.initialized ? binding.workspaceId : null,
    };
  }

  /** R01: every completion path checks request epoch; stale requests never commit or mutate failure/denial state. */
  private async runDialogApprovalFlow(contextKey: string, candidateInput: CandidateInputInfo, epoch: number, enterpriseHint?: string): Promise<ApprovalAttemptOutcome> {
    let candidate = candidateInput;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!this.isEpochLive(contextKey, epoch)) return { committed: false, reason: "superseded" };
      const nonce = randomBytes(4).toString("hex");
      const dialogInput: ApprovalDialogInput = {
        candidateLabel: candidate.candidateLabel,
        projectScope: candidate.projectScope,
        workspaceName: candidate.workspaceName,
        workspaceRootReal: candidate.realRoot,
        actions: ["workspace.read"],
        ttlMinutes: Math.max(1, Math.round(this.store.ttlMs / 60000)),
        nonce,
      };
      let outcome: Awaited<ReturnType<DialogRunner>>;
      try {
        outcome = await this.dialogRunner(dialogInput);
      } catch (err) {
        outcome = { kind: "error", detail: String((err as Error)?.message ?? err).slice(0, 120) };
      }
      // Delayed approve/deny/timeout/error after revoke or newer request must be inert (R01).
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

      // R02/PATCH-01: lstat version metadata (mtimeNs/ctimeNs/size/ino/dev) pre-check before reading content.
      if (statIdentityVersionMeta(candidate.realRoot) !== candidate.idVersionMeta) {
        this.store.recordApprovalFailure(contextKey, epoch, "error");
        return { committed: false, reason: "identity_version_changed_during_dialog" };
      }

      // R02: identity file content is read ONLY here, AFTER explicit native user consent covering identity read.
      const idRes = readIdentityBinding(candidate.realRoot);
      if (!this.isEpochLive(contextKey, epoch)) return { committed: false, reason: "superseded" };
      if (!idRes.ok || !idRes.binding) {
        this.store.recordApprovalFailure(contextKey, epoch, "error");
        return { committed: false, reason: "identity_unverified" };
      }
      const fields = this.toCommitFields(idRes.binding, candidate, enterpriseHint, nonce);
      const committed = this.store.commitUserApprovedGrant(contextKey, epoch, fields);
      if (!committed) return { committed: false, reason: "superseded" };

      // R02 checkpoint: verify bound identity and inode unchanged at grant establishment.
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
      return { committed: true, reason: "approved", committedRoot: fields.allowedRootReal, committedGrantId: committed.grantId };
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
      return this.runDialogApprovalFlow(contextKey, this.candidateInfoFromInspection(cand), epoch, undefined);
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
        return { ok: true, pid: this.pid, cwd: this.sessionCwd, ambiguous: true, contextCount: contexts.length, contexts, message: "当前实例存在多个会话上下文，以下为各上下文独立状态（可用 --context 指定单查）" };
      }
      return { ok: true, pid: this.pid, cwd: this.sessionCwd, ambiguous: false, status: this.verifiedStatusFor(target) };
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
        contexts: target ? undefined : this.store.knownContexts().map((ck) => this.store.publicStatus(ck)),
        message: verified ? "已确认撤销目标范围的只读授权" : "撤销后复核发现仍存在有效授权，撤销未确认",
      };
    }

    if (cmd === "approve" || cmd === "switch") {
      // R03: explicit context required when multiple business contexts exist; never silently act on another context.
      const targetCk = this.store.resolveControlTargetContext(explicitCtx);
      if (!targetCk) {
        return {
          ok: false, approved: false, code: "CONTEXT_REQUIRED", pid: this.pid,
          contexts: this.store.knownContexts().map((ck) => this.store.publicStatus(ck)),
          message: "当前实例存在多个会话上下文，请加 --context <contextKey或sessionId> 指定目标会话（可先用 status 查看）",
        };
      }
      // Control entry only triggers native dialog on server; socket fields for scope/grant/approved are never trusted.
      const candidateRoot: string | null = typeof raw.candidateRoot === "string" && raw.candidateRoot.trim() ? raw.candidateRoot.trim() : null;
      const enterpriseHint = typeof raw.enterpriseHint === "string" ? raw.enterpriseHint : undefined;
      const epoch = this.store.beginApprovalRequest(targetCk);
      // Invalidate pending lazy promise entry for this target (its epoch is now superseded).
      this.inflightLazy.delete(targetCk);

      let cand;
      if (candidateRoot) {
        cand = inspectCandidateWorkspace(candidateRoot, enterpriseHint);
      } else {
        // Choose folder prompt also requires current epoch to still be live (revoke during folder picker cancels).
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
      const outcome = await this.runDialogApprovalFlow(targetCk, this.candidateInfoFromInspection(cand), epoch, enterpriseHint);
      const st = this.verifiedStatusFor(targetCk);
      // PATCH-03: judge by the final user-confirmed root and the exact committed grant of THIS valid request epoch.
      const grant = outcome.committed ? this.store.getActiveGrant(targetCk) : null;
      const ok = Boolean(
        outcome.committed && grant && outcome.committedRoot && outcome.committedGrantId &&
        grant.grantId === outcome.committedGrantId && st.state === "active" &&
        grant.allowedRoots[0] === outcome.committedRoot && st.allowedRoot === outcome.committedRoot,
      );
      const message = ok
        ? (cmd === "switch" ? "已确认切换并建立目标工作空间只读授权" : "已在原生对话框确认只读授权")
        : outcome.reason === "superseded"
          ? "本次授权申请已被更新的撤销或批准请求取代，未写入授权"
          : "未获得用户原生确认（或身份核验未通过），未建立或更新授权";
      return { ok, approved: ok, pid: this.pid, code: ok ? "OK" : (outcome.reason === "superseded" ? "SUPERSEDED" : "NOT_APPROVED"), contextKey: targetCk, status: st, message };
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
    if (msg.method === "tools/list") return { jsonrpc: "2.0", id: msg.id, result: { tools: [WORKSPACE_INSPECT_TOOL] } };
    if (msg.method === "tools/call") {
      const name = msg.params?.name;
      const args = msg.params?.arguments;
      if (name !== "workspace_inspect") {
        return { jsonrpc: "2.0", id: msg.id, result: wrapMcpEnvelope(blockedEnvelope("INVALID_INPUT", "本阶段仅开放 workspace_inspect 只读工具"), 3, true) };
      }
      const isPlain = Boolean(args && typeof args === "object" && !Array.isArray(args));
      if (!isPlain || Object.keys(args).length !== 0) {
        return { jsonrpc: "2.0", id: msg.id, result: wrapMcpEnvelope(blockedEnvelope("INVALID_INPUT", "workspace_inspect 只接受空对象 {}，禁止参数携带目录、企业、权限或身份字段"), 3, true) };
      }
      const contextKey = this.store.contextKeyForMeta(msg.params?._meta);
      let result = await runAuthorizedWorkspaceInspect({
        contextKey, store: this.store, registry: this.registry, packageRoot: this.packageRoot,
      });
      if (result.isError && !this.stopped) {
        const parsed = JSON.parse(result.content[0].text);
        const code = parsed?.issues?.[0]?.code;
        const noGrantState = this.verifiedStatusFor(contextKey).state;
        if (code === "SCOPE_DENIED" && (noGrantState === "none" || noGrantState === "cooldown") && this.store.canAutoPrompt(contextKey)) {
          const attempt = await this.ensureGrantViaDialog(contextKey);
          if (attempt.committed) {
            result = await runAuthorizedWorkspaceInspect({
              contextKey, store: this.store, registry: this.registry, packageRoot: this.packageRoot,
            });
          } else {
            // If superseded by another request/revoke, reflect current verified status reason without overriding state.
            const reason = attempt.reason === "superseded" ? "本次批准请求已被更新的授权或撤销操作取代，当前未获得本调用可用授权" : this.store.denialReason(contextKey);
            result = wrapMcpEnvelope(blockedEnvelope("SCOPE_DENIED", reason), 3, true);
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
          pid: this.pid, socketPath: this.socketPath, cwd: this.sessionCwd, startedAt: Date.now(), server: "sfde-workspace-mcp", protocol: 1,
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
