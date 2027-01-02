import { createConnection } from "node:net";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function controlDirFor(opts: { controlDir?: string } = {}): string {
  if (opts.controlDir) return opts.controlDir;
  if (process.env.SFDE_MCP_CONTROL_DIR) return process.env.SFDE_MCP_CONTROL_DIR;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const base = process.platform === "darwin" ? "/tmp" : tmpdir();
  return join(base, `sfde-mcp-control-${uid}`);
}

export interface InstanceRecord {
  pid: number;
  socketPath: string;
  cwd?: string;
  startedAt: number;
}

export function listAliveInstances(controlDir: string): InstanceRecord[] {
  if (!existsSync(controlDir)) return [];
  const out: InstanceRecord[] = [];
  for (const name of readdirSync(controlDir).sort()) {
    if (!/^\d+(?:-[a-f0-9]+)?\.json$/.test(name)) continue;
    try {
      const expectedSock = join(controlDir, name.replace(/\.json$/, ".sock"));
      const rec = JSON.parse(readFileSync(join(controlDir, name), "utf8")) as InstanceRecord;
      if (typeof rec.pid !== "number" || rec.socketPath !== expectedSock) continue;
      let alive = false;
      try { process.kill(rec.pid, 0); alive = true; } catch (e) { alive = (e as NodeJS.ErrnoException)?.code !== "ESRCH"; }
      if (alive) {
        // Keep registered instances whose process is alive EVEN IF socket file is missing/unlinked: control must not drop them from revoke targets.
        out.push(rec);
      } else {
        // Prune stale metadata/socket only for verified dead PID and exact matching socket path inside controlDir.
        try { rmSync(join(controlDir, name), { force: true }); } catch {}
        try { rmSync(expectedSock, { force: true }); } catch {}
      }
    } catch {}
  }
  return out;
}

export function sendControlRequest(socketPath: string, payload: Record<string, unknown>, timeoutMs = 150_000): Promise<Record<string, unknown>> {
  return new Promise((res) => {
    const conn = createConnection(socketPath);
    let buf = "";
    let settled = false;
    const finish = (obj: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      try { conn.destroy(); } catch {}
      res(obj);
    };
    conn.setTimeout(timeoutMs, () => finish({ ok: false, transportOk: false, errorKind: "timeout", message: "等待 MCP 服务响应超时" }));
    conn.on("connect", () => {
      try { conn.write(`${JSON.stringify(payload)}\n`); } catch (err) { finish({ ok: false, transportOk: false, errorKind: "write_error", message: String((err as Error)?.message ?? err) }); }
    });
    conn.on("data", (d) => {
      buf += d.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx >= 0) {
        try {
          const parsed = JSON.parse(buf.slice(0, idx));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            finish({ ok: false, transportOk: false, errorKind: "invalid_response", message: "MCP 服务返回非对象 JSON" });
          } else {
            finish({ ...parsed, transportOk: true });
          }
        } catch { finish({ ok: false, transportOk: false, errorKind: "invalid_response", message: "MCP 服务返回无效 JSON" }); }
      } else if (buf.length > 1_048_576) {
        finish({ ok: false, transportOk: false, errorKind: "too_large", message: "MCP 服务返回过大" });
      }
    });
    conn.on("error", (err) => finish({ ok: false, transportOk: false, errorKind: "connect_error", message: `连接 MCP 授权控制通道失败：${String(err.message)}` }));
    conn.on("close", () => finish({ ok: false, transportOk: false, errorKind: "closed", message: "MCP 服务连接已关闭且未返回确认结果" }));
  });
}

function pidRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException)?.code !== "ESRCH"; }
}

function formatGrantState(ck: string, s: Record<string, unknown>): string {
  let text: string;
  if (s.state === "active") {
    const acts = Array.isArray(s.actions) ? s.actions : [];
    const head = acts.includes("workspace.write") ? "已授权读写（按获批业务操作与项目范围）" : "已授权只读";
    text = `${head} | 类别 ${String(s.presetLabel ?? s.preset ?? "")} | 企业 ${s.enterpriseRef} | workspaceId ${s.workspaceId ?? "未初始化"} | 目录 ${s.allowedRoot} | 项目范围 ${String(s.projectScope ?? "*")} | 获批业务操作 ${JSON.stringify(s.approvedOperations ?? ["workspace.inspect"])} | 动作 ${JSON.stringify(acts)} | 剩余约 ${Math.ceil(Number(s.remainingMs ?? 0) / 60000)} 分钟`;
  } else {
    const label = s.state === "none" ? "未授权" : s.state === "expired" ? "已过期" : s.state === "revoked_or_denied" ? "已撤销/被拒绝/身份已失效" : s.state === "cooldown" ? "上次未获同意（冷却中）" : "状态未知";
    text = `${label}（当前无有效会话授权，context=${ck}）`;
  }
  const initA = s.initApproval as Record<string, unknown> | null | undefined;
  if (initA && typeof initA === "object") {
    text += `\n  - 待执行一次性初始化批准（独立目标，不改变上方持续授权目标）：initApprovalId=${String(initA.initApprovalId)} | 目录 ${String(initA.realRoot)} | 企业 ${String(initA.enterpriseRef)} | 剩余约 ${Math.max(1, Math.ceil(Number(initA.remainingMs ?? 0) / 60000))} 分钟（仅限单次 workspace.init，非持续读写授权）`;
  }
  const refA = s.referenceApprovals as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(refA)) {
    for (const a of refA) {
      const ops = Array.isArray(a.operations) ? a.operations.map(String).join("/") : String(a.operation);
      const targets = Array.isArray(a.targetRefs) && a.targetRefs.length > 0 ? a.targetRefs.map(String) : [String(a.targetRef)];
      const targetText = targets.length > 1 ? `${targets.length} 条目标（${targets.join("、")}）` : `「${targets[0]}」`;
      text += `\n  - 有效引用专项批准：${String(a.referenceApprovalId)} | ${ops} | 目标 ${targetText} | 用途「${String(a.purpose)}」 | 企业 ${String(a.enterpriseRef)} | 项目 ${String(a.projectScope)} | 原端 ${String(a.endpointId)} | 剩余约 ${Math.max(1, Math.ceil(Number(a.remainingMs ?? 0) / 60000))} 分钟（本会话，不跨会话继承）`;
    }
  }
  return text;
}

function formatStatusResult(label: string, r: Record<string, unknown>): string {
  if (r.transportOk !== true || r.ok !== true) {
    return `${label}：状态未知（查询/服务返回失败：${String(r.message ?? "未收到确认结果")}）`;
  }
  if (r.ambiguous === true && Array.isArray(r.contexts)) {
    const lines = [`${label}：存在多个会话上下文（未指定单一目标，以下逐项独立列出）`];
    for (const item of r.contexts as Array<Record<string, unknown>>) {
      lines.push(`  - context=${String(item.contextKey)}：${formatGrantState(String(item.contextKey), item)}`);
    }
    return lines.join("\n");
  }
  const s = (r.status ?? {}) as Record<string, unknown>;
  return `${label}（context=${String(s.contextKey ?? "")}）：${formatGrantState(String(s.contextKey ?? ""), s)}`;
}

/** Flags that may be repeated; every occurrence is kept in order (B1: --reference <ref> --op <op>). */
const LIST_FLAGS = new Set(["reference", "op"]);

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const opts: Record<string, string | boolean> = {};
  const lists: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pid" || a === "--root" || a === "--enterprise" || a === "--control-dir" || a === "--context" || a === "--preset" || a === "--project" || a === "--reference" || a === "--purpose" || a === "--op") {
      const key = a.slice(2);
      const value = argv[++i] ?? "";
      if (LIST_FLAGS.has(key)) {
        // A comma inside one --op value is a separator, never part of a name.
        for (const part of key === "op" ? value.split(",") : [value]) (lists[key] ??= []).push(part.trim());
      }
      opts[key] = value;
    } else if (a === "--all") {
      opts.all = true;
    } else if (a === "--json") {
      opts.json = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, opts, lists };
}

/** `--op` accepts inspect / check / verify (short or full names); anything else is refused before sending. */
function normalizeReferenceOpFlags(raw: string[]): { ok: true; operations: string[] } | { ok: false; message: string } {
  const out: string[] = [];
  for (const item of raw) {
    const name = item.trim().toLowerCase();
    const full = ["reference.inspect", "reference.check", "reference.verify"].find((op) => op === name || op.slice("reference.".length) === name);
    if (!full) return { ok: false, message: `--op 只接受 inspect / check / verify（收到：${item.trim().slice(0, 32) || "空"}）` };
    if (!out.includes(full)) out.push(full);
  }
  return { ok: true, operations: out };
}

function emitResult(opts: Record<string, string | boolean>, jsonPayload: Record<string, unknown>, text: string, ok: boolean): number {
  process.stdout.write(opts.json ? `${JSON.stringify({ ...jsonPayload, ok })}\n` : `${text}\n`);
  return ok ? 0 : 1;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { positional, opts, lists } = parseArgs(argv);
  const sub = positional[0] ?? "status";
  const controlDir = controlDirFor({ controlDir: typeof opts["control-dir"] === "string" ? opts["control-dir"] : undefined });
  const instances = listAliveInstances(controlDir);
  const pidOpt = typeof opts.pid === "string" && opts.pid.trim() ? Number(opts.pid.trim()) : null;
  const explicitContext = typeof opts.context === "string" && opts.context.trim() ? opts.context.trim() : undefined;

  if (sub === "list") {
    const payload = { ok: true, count: instances.length, instances: instances.map((i) => ({ pid: i.pid, startedAt: i.startedAt })), message: "按 PID 与启动时间识别实例；各实例当前有效授权范围请用 status --pid <PID> 查询" };
    process.stdout.write(opts.json
      ? `${JSON.stringify(payload)}\n`
      : `${instances.map((i) => `PID ${i.pid}  启动时间 ${new Date(i.startedAt).toISOString()}（当前有效授权范围请用 status --pid ${i.pid} 查看）`).join("\n") + (instances.length ? "\n" : "当前没有正在运行的 S-FDE 工作空间 MCP 实例。\n")}`);
    return 0;
  }

  if (sub === "status") {
    if (pidOpt !== null) {
      const targets = instances.filter((i) => i.pid === pidOpt);
      if (targets.length === 0) {
        if (pidRunning(pidOpt)) {
          const payload = { ok: false, message: `目标 PID ${pidOpt} 进程仍在运行，但控制通道不可达，无法确认授权状态（不是“无授权”结论）` };
          return emitResult(opts, payload, `${payload.message}`, false);
        }
        const payload = { ok: true, running: false, message: `PID ${pidOpt} 进程不存在，无运行中的 MCP 服务实例（其内存授权已随进程终止）` };
        return emitResult(opts, payload, `${payload.message}`, true);
      }
      const results = await Promise.all(targets.map(async (t) => ({ pid: t.pid, result: await sendControlRequest(t.socketPath, { cmd: "status", ...(explicitContext ? { context: explicitContext } : {}) }, 10_000) })));
      const ok = results.every((r) => r.result.transportOk === true && r.result.ok === true);
      return emitResult(opts, { ok, results }, results.map((r) => formatStatusResult(`实例 PID ${r.pid}`, r.result)).join("\n"), ok);
    }
    if (instances.length === 0) {
      const payload = { ok: true, activeCount: 0, results: [], message: "当前未发现已注册且正在运行的 MCP 服务实例（没有可查询的活动实例；不据此推断任何其他进程内部状态）。" };
      return emitResult(opts, payload, String(payload.message), true);
    }
    const results = await Promise.all(instances.map(async (t) => ({ pid: t.pid, result: await sendControlRequest(t.socketPath, { cmd: "status", ...(explicitContext ? { context: explicitContext } : {}) }, 10_000) })));
    const ok = results.every((r) => r.result.transportOk === true && r.result.ok === true);
    return emitResult(opts, { ok, partialFailure: !ok, results }, results.map((r) => formatStatusResult(`实例 PID ${r.pid}`, r.result)).join("\n"), ok);
  }

  if (sub === "revoke") {
    const referenceKey = typeof opts.reference === "string" ? opts.reference.trim() : "";
    if ((lists.reference?.length ?? 0) > 1 || (lists.op?.length ?? 0) > 0) {
      const msg = "已拒绝：revoke --reference 只接受一个批准 ID 或一个目标引用，且不接受 --op（撤销整项批准）。未发送请求。";
      return emitResult(opts, { ok: false, revoked: false, code: "INVALID_INPUT", message: msg }, msg, false);
    }
    if (referenceKey) {
      // SFDE-07: targeted revoke of ONE reference.inspect approval; grants and other approvals stay untouched.
      if (opts.all) {
        const msg = "已拒绝：--reference 与 --all 不能同时使用（--all 撤销实例全部授权含专项；--reference 只撤销一条专项批准）。未发送请求。";
        return emitResult(opts, { ok: false, revoked: false, code: "INVALID_INPUT", message: msg }, msg, false);
      }
      let refTargets = instances;
      if (pidOpt !== null) refTargets = instances.filter((i) => i.pid === pidOpt);
      if (pidOpt === null && refTargets.length > 1) {
        // Never broadcast a targeted revoke: the same target ref may exist in another instance.
        const msg = `检测到多个 MCP 实例（PID：${refTargets.map((t) => t.pid).join(", ")}）。定向撤销必须用 --pid <PID> 指定唯一目标实例，未发送请求（避免跨实例误撤同名目标）。`;
        return emitResult(opts, { ok: false, revoked: false, code: "PID_REQUIRED", message: msg }, msg, false);
      }
      if (pidOpt !== null && refTargets.length === 0 && !pidRunning(pidOpt)) {
        const msg = `PID ${pidOpt} 进程不存在，其内存中的引用专项批准已随进程终止（无需再撤销）。`;
        return emitResult(opts, { ok: true, revoked: true, verifiedByProcessExit: true, message: msg }, msg, true);
      }
      if (refTargets.length === 0) {
        // No instance and no verified-exited PID: nothing was sent, nothing was confirmed. JSON, text
        // and exit code all say the same thing — this is NOT a successful revoke.
        const msg = "当前未发现运行中的已注册 MCP 实例，未发送撤销请求、未收到任何撤销确认：未执行操作，不能声称已撤销（撤销未成功，退出码非 0）。";
        return emitResult(opts, { ok: false, revoked: false, allVerified: false, found: false, code: "NO_RUNNING_INSTANCE", results: [], message: msg }, msg, false);
      }
      // Distinguish an approval id from a target ref on the wire as well; the server also normalizes
      // direct callers that pass an id through referenceTarget.
      const isApprovalId = /^refa_[0-9a-f]{20}$/.test(referenceKey);
      const refPayload = {
        cmd: "revoke",
        ...(isApprovalId ? { referenceApprovalId: referenceKey } : { referenceTarget: referenceKey }),
        ...(explicitContext ? { context: explicitContext } : {}),
      };
      const refResults = await Promise.all(refTargets.map(async (t) => ({ pid: t.pid, result: await sendControlRequest(t.socketPath, refPayload, 10_000) })));
      const refVerified = (r: Record<string, unknown>) => r.transportOk === true && r.ok === true && r.revoked === true && r.found === true;
      const refOk = refResults.every((r) => refVerified(r.result));
      const refLines = refResults.map((r) => refVerified(r.result)
        ? `[已确认] 实例 PID ${r.pid}：引用专项批准撤销经服务端复核确认生效（范围 ${String(r.result.revokedScope ?? "")}${r.result.canceledPendingConfirmations ? `，取代等待确认 ${String(r.result.canceledPendingConfirmations)} 条` : ""}）；未开始的调用将在访问前拒绝且不查询原端，已进入原端的在途调用不交付结果。工作空间持续授权不变，其他独立引用专项批准不受影响`
        : `[未确认] 实例 PID ${r.pid}：撤销未经确认 —— ${String(r.result.message ?? "未收到确认结果")}`);
      // A definitive server refusal that executed nothing (NOT_FOUND / cross-context or same-context
      // ambiguity / invalid input): the channel is fine, retrying blindly will not help. REVOKE_UNVERIFIED
      // (something was attempted) keeps the generic "not confirmed" advice below.
      const NOTHING_EXECUTED = new Set(["REFERENCE_APPROVAL_AMBIGUOUS", "REFERENCE_APPROVAL_NOT_FOUND", "CONTEXT_REQUIRED", "INVALID_INPUT"]);
      const serverRefused = refResults.length > 0 && refResults.every((r) => r.result.transportOk === true && r.result.ok === false && NOTHING_EXECUTED.has(String(r.result.code ?? "")));
      refLines.push(refOk
        ? "目标引用专项批准（含等待确认、已批准、领取及在途执行）已撤销。"
        : serverRefused
          ? "服务端已明确拒绝且未执行任何撤销（未找到目标、跨会话歧义或同会话同目标多项独立匹配）：请按上述提示用 --reference <approvalId>（必要时加 --context）精确指定后重试，勿视为已撤销。"
          : "请勿视为已撤销；待控制通道恢复后重新执行，或核实后结束该 PID 的 MCP 进程。");
      return emitResult(opts, { ok: refOk, allVerified: refOk, results: refResults.map((r) => ({ pid: r.pid, verified: refVerified(r.result), ...r.result })) }, refLines.join("\n"), refOk);
    }
    let targets = instances;
    if (pidOpt !== null) targets = instances.filter((i) => i.pid === pidOpt);
    if (pidOpt !== null && targets.length === 0) {
      if (pidRunning(pidOpt)) {
        const msg = `撤销未确认：PID ${pidOpt} 进程仍在运行但控制通道不可达，不能报告已撤销。可靠停止路径：核实该 PID 为本插件 MCP 进程后执行 kill ${pidOpt}（结束进程立即清空内存授权），或在 Qoder 中禁用本插件。`;
        return emitResult(opts, { ok: false, revoked: false, message: msg }, msg, false);
      }
      const msg = `PID ${pidOpt} 进程不存在，其内存授权已随进程终止（无需再撤销，无残留运行实例）。`;
      return emitResult(opts, { ok: true, revoked: true, verifiedByProcessExit: true, message: msg }, msg, true);
    }
    if (targets.length === 0) {
      const msg = "当前未发现运行中的已注册 MCP 实例，未收到任何撤销确认（未执行操作，不能声称已撤销运行中实例）。";
      return emitResult(opts, { ok: true, results: [], message: msg }, msg, true);
    }
    const results = await Promise.all(targets.map(async (t) => {
      const r = await sendControlRequest(t.socketPath, { cmd: "revoke", ...(explicitContext ? { context: explicitContext } : {}) }, 10_000);
      const verified = r.transportOk === true && r.ok === true && r.revoked === true;
      return { pid: t.pid, verified, result: r };
    }));
    const ok = results.every((r) => r.verified);
    const someVerified = results.some((r) => r.verified);
    const lines = results.map((r) => r.verified
      ? `[已确认] 实例 PID ${r.pid}：撤销经服务端复核确认生效（范围 ${String(r.result.revokedScope ?? "全部")}）`
      : `[未确认] 实例 PID ${r.pid}：撤销未经确认 —— ${String(r.result.message ?? "未收到确认结果")}（可靠处理：待控制通道恢复后重新执行撤销，或核实后结束该 PID 的 MCP 进程/在 Qoder 禁用插件）`);
    lines.push(ok
      ? "全部目标实例的撤销均已确认生效，后续受限调用将被拒绝。"
      : `${someVerified ? "部分实例已确认撤销、其余未确认；" : "本次没有任何实例确认撤销成功；"}请勿视为已全部撤销。`);
    const jsonPayload = { ok, allVerified: ok, partialFailure: !ok && someVerified, results: results.map((r) => ({ pid: r.pid, verified: r.verified, ...r.result })) };
    return emitResult(opts, jsonPayload, lines.join("\n"), ok);
  }

  if (sub === "approve" || sub === "switch") {
    const rawPreset = typeof opts.preset === "string" ? opts.preset.trim().toLowerCase().replaceAll("-", "_") : "";
    const referenceTargets = (lists.reference ?? []).map((t) => t.trim()).filter((t) => t.length > 0);
    const referenceTarget = referenceTargets[0] ?? "";
    if (referenceTarget || (typeof opts.purpose === "string" && opts.purpose.trim())) {
      // SFDE-07: dedicated reference.inspect approval. Not a preset; orthogonal to workspace grants.
      if (sub === "switch") {
        const msg = "已拒绝：switch 仅用于切换持续工作空间范围，不支持 --reference（未发送请求）。请改用 approve --reference <ref> --purpose <purpose> --project <项目> --enterprise <企业>。";
        return emitResult(opts, { ok: false, approved: false, code: "INVALID_SWITCH_REFERENCE", message: msg }, msg, false);
      }
      const refPurpose = typeof opts.purpose === "string" ? opts.purpose.trim() : "";
      const refProject = typeof opts.project === "string" ? opts.project.trim() : "";
      const refEnterprise = typeof opts.enterprise === "string" ? opts.enterprise.trim() : "";
      if (!referenceTarget || !refPurpose || !refProject || !refEnterprise) {
        const missing = [!referenceTarget && "--reference", !refPurpose && "--purpose", !refProject && "--project", !refEnterprise && "--enterprise"].filter(Boolean).join(" ");
        const msg = `已拒绝：引用专项批准须同时指定 --reference <ref> --purpose <purpose> --project <项目范围> --enterprise <企业>（缺少：${missing}）。未发送请求，未改变现有授权。`;
        return emitResult(opts, { ok: false, approved: false, code: "REFERENCE_SCOPE_REQUIRED", message: msg }, msg, false);
      }
      // B1: the explicit operation subset (default: inspect only, the A form). Unknown names are refused here.
      const opFlags = normalizeReferenceOpFlags(lists.op ?? []);
      if (!opFlags.ok) {
        return emitResult(opts, { ok: false, approved: false, code: "REFERENCE_SCOPE_INVALID", message: `已拒绝：${opFlags.message}。未发送请求，未改变现有授权。` }, `已拒绝：${opFlags.message}。未发送请求，未改变现有授权。`, false);
      }
      if (rawPreset || (typeof opts.root === "string" && opts.root.trim())) {
        const msg = "已拒绝：引用专项批准不是工作空间预设、也与目录无关，不接受 --preset 或 --root（未发送请求）。";
        return emitResult(opts, { ok: false, approved: false, code: "INVALID_INPUT", message: msg }, msg, false);
      }
      if (new Set(referenceTargets).size !== referenceTargets.length) {
        const msg = "已拒绝：--reference 列表含重复目标，范围模糊。未发送请求，未改变现有授权。";
        return emitResult(opts, { ok: false, approved: false, code: "REFERENCE_SCOPE_INVALID", message: msg }, msg, false);
      }
      let refTargets = instances;
      if (pidOpt !== null) refTargets = instances.filter((i) => i.pid === pidOpt);
      if (refTargets.length === 0) {
        const msg = pidOpt !== null
          ? `未找到 PID ${pidOpt} 对应的已注册 MCP 实例，未发起引用专项批准（未收到成功确认）`
          : "未找到正在运行的 MCP 会话实例，未发起引用专项批准。请先在目标 Qoder 会话中打开会话后再执行授权命令。";
        return emitResult(opts, { ok: false, approved: false, message: msg }, msg, false);
      }
      if (refTargets.length > 1) {
        const msg = `检测到多个实例（PID：${refTargets.map((t) => t.pid).join(", ")}）。请用 --pid <PID> 指定目标实例。`;
        return emitResult(opts, { ok: false, approved: false, message: msg }, msg, false);
      }
      const refInstance = refTargets[0];
      const scopePreview = `${opFlags.operations.join("/")} 对 ${referenceTargets.length} 条目标（${referenceTargets.join("、")}）`;
      const refPayload: Record<string, unknown> = {
        cmd: "approve",
        referenceTargets,
        referenceOperations: opFlags.operations,
        purpose: refPurpose,
        projectScope: refProject,
        enterpriseHint: refEnterprise,
        ...(explicitContext ? { context: explicitContext } : {}),
      };
      if (!opts.json) process.stdout.write(`即将请求 MCP 服务弹出原生引用专项批准确认框（实例 PID ${refInstance.pid}；申请范围：${scopePreview}）。请核对框内主体、企业、项目、原端、全部目标引用、操作子集、用途与期限后亲自点击按钮；命令行参数本身不会直接授予权限。\n`);
      const refRes = await sendControlRequest(refInstance.socketPath, refPayload, 220_000);
      const refOk = refRes.transportOk === true && refRes.ok === true && refRes.approved === true;
      const refText = refRes.transportOk !== true
        ? `授权结果未知（控制通道未返回确认响应）：${String(refRes.message ?? "")}。不能视为已授权，请用 status 查询实际状态。`
        : refOk
          ? `引用专项批准成功（context=${String(refRes.contextKey ?? "")}；申请范围：${scopePreview}，仅对该单一企业、具体项目内的一个用途，本会话最长 30 分钟，不跨会话继承；范围内可核验任意子集，超出须重新批准）。本批准不是持续工作空间授权，不切换也不扩大既有持续读写目标；如该上下文有尚未领取的一次性初始化批准，它已按既有代次规则失效（未执行、未改写）。\n${formatStatusResult(`实例 PID ${refInstance.pid}`, { ok: true, transportOk: true, status: refRes.status })}`
          : `未建立引用专项批准：${String(refRes.message ?? "已拒绝、取消或被取代")}${refRes.status ? `\n当前目标状态：${formatGrantState(String(refRes.status.contextKey ?? ""), refRes.status as Record<string, unknown>)}` : ""}`;
      return emitResult(opts, { ...refRes }, refText, refOk);
    }
    if (sub === "switch" && ["init", "one_time_init", "workspace_init"].includes(rawPreset)) {
      const msg = "已拒绝：初始化是独立的一次性批准，不支持 switch --preset init 切换持续工作范围（未发送请求、未改变现有授权）。请改用 switch --preset history-read / switch --preset write 切换持续工作范围，或改用 approve --preset init 单独批准初始化。";
      return emitResult(opts, { ok: false, approved: false, code: "INVALID_SWITCH_PRESET", message: msg }, msg, false);
    }
    let targets = instances;
    if (pidOpt !== null) targets = instances.filter((i) => i.pid === pidOpt);
    if (targets.length === 0) {
      const msg = pidOpt !== null
        ? `未找到 PID ${pidOpt} 对应的已注册 MCP 实例，未发起授权（未收到成功确认）`
        : "未找到正在运行的 MCP 会话实例。请先在目标 Qoder 会话中调用一次 workspace_inspect（或在目标会话打开后再执行授权命令）。";
      return emitResult(opts, { ok: false, approved: false, message: msg }, msg, false);
    }
    if (targets.length > 1) {
      const msg = `检测到多个实例（PID：${targets.map((t) => t.pid).join(", ")}）。请用 --pid <PID> 指定目标实例。`;
      return emitResult(opts, { ok: false, approved: false, message: msg }, msg, false);
    }
    const t = targets[0];
    const payload: Record<string, unknown> = {
      cmd: sub === "switch" ? "switch" : "approve",
      ...(typeof opts.root === "string" && opts.root ? { candidateRoot: opts.root } : {}),
      ...(typeof opts.enterprise === "string" && opts.enterprise ? { enterpriseHint: opts.enterprise } : {}),
      ...(explicitContext ? { context: explicitContext } : {}),
      ...(typeof opts.preset === "string" && opts.preset.trim() ? { preset: opts.preset.trim() } : {}),
      ...(typeof opts.project === "string" && opts.project.trim() ? { projectScope: opts.project.trim() } : {}),
    };
    if (!opts.json) process.stdout.write(`即将请求 MCP 服务弹出 macOS 原生授权确认框（实例 PID ${t.pid}）。请核对框内目录、项目、读写范围或一次性初始化说明后亲自点击按钮；命令行参数本身不会直接授予权限。\n`);
    const r = await sendControlRequest(t.socketPath, payload, 220_000);
    const ok = r.transportOk === true && r.ok === true && r.approved === true;
    let text: string;
    if (r.transportOk !== true) {
      text = `授权结果未知（控制通道未返回确认响应）：${String(r.message ?? "")}。不能视为已授权，请用 status 查询实际状态。`;
    } else if (ok) {
      if (r.oneTimeInit) {
        const contTarget = r.status && (r.status as Record<string, unknown>).state === "active"
          ? `当前持续会话授权目标保持不变：${String((r.status as Record<string, unknown>).allowedRoot ?? "")}（本次未切换到初始化目录）`
          : "当前持续会话授权：无（本次初始化批准本身不提供持续读写权限）";
        text = `一次性初始化批准成功（仅限指定目标目录单次 workspace.init，单次有效；context=${String(r.contextKey ?? "")}）\n${contTarget}\n${formatStatusResult(`实例 PID ${t.pid}`, { ok: true, transportOk: true, status: r.status })}`;
      } else {
        text = `${sub === "switch" ? "切换/授权" : "授权"}成功（按获批范围与项目限制，context=${String(r.contextKey ?? "")}）\n${formatStatusResult(`实例 PID ${t.pid}`, { ok: true, transportOk: true, status: r.status })}`;
      }
    } else {
      text = `未建立/未更新授权：${String(r.message ?? "已拒绝、取消或被取代")}${r.status ? `\n当前目标状态：${formatGrantState(String(r.status.contextKey ?? ""), r.status as Record<string, unknown>)}` : ""}`;
    }
    return emitResult(opts, { ...r }, text, ok);
  }

  const usage = [
    "S-FDE 工作空间分级授权控制入口（只触发原生用户确认，不能由命令行参数直接授予权限）",
    "用法：node tools/mcp-control.mjs <命令> [选项]",
    "  list                                列出正在运行的 MCP 实例",
    "  status [--pid <PID>] [--context <key或sessionId>] [--json]",
    "                                      查看授权状态；多上下文未指定 --context 时逐上下文列出，查询失败显示状态未知",
    "  approve|switch [--root <目录>] [--pid <PID>] [--context <key或sessionId>] [--enterprise <候选企业标识>] [--preset <inspect|history-read|write|init>] [--project <项目范围>]",
    "                                      请求弹出原生选目录与分级授权确认框（用户亲自点击后生效；默认 preset=inspect；history-read/write 须 --project，或显式 --project \"*\"；approve --preset init 为一次性初始化批准；switch 不支持 --preset init）",
    "  revoke [--pid <PID>|--all] [--context <key或sessionId>]",
    "                                      撤销授权（不指定 --context 时撤销该实例全部上下文；未复核确认成功绝不报告成功）",
    "  approve --reference <ref> [--reference <ref> ...] [--op inspect|check|verify ...] --purpose <purpose> --project <项目范围> --enterprise <企业> [--pid <PID>] [--context <key或sessionId>]",
    "                                      SFDE-07 引用专项批准：弹出原生确认框，仅批准显式列出的操作子集（默认仅 reference.inspect；--op 可重复，inspect/check/verify 互不包含）对显式列出的目标集合（最多 32 条，可重复 --reference）与唯一用途（限单一企业、具体项目，不支持 *；须绑定可靠会话，无可靠会话直接拒绝且不留可领取授权；本会话最长 30 分钟，不跨会话；范围内可核验任意子集，超出须重新批准，多项批准不拼接；同一会话同一时间只保留一个企业/项目范围：已有其他范围的专项批准时在发起确认前拒绝 REFERENCE_SCOPE_CONFLICT，须先 revoke 再批，不自动切换，撤销后不恢复）；check/verify 只返回定位与版本状态，原始 version 仅 inspect 返回；与工作空间四类预设正交，不接受 --preset/--root，switch 不支持",
    "  revoke --reference <approvalId或目标ref> [--pid <PID>] [--context <key或sessionId>]",
    "                                      定向撤销一条引用专项批准或其等待确认（按批准 ID，或目标引用；多上下文同名须指定；多实例须 --pid；同会话同目标多项不同用途不撤销，提示按批准 ID 选择；B1：目标集合或操作子集不同的独立批准同样不撤销）；覆盖等待确认、已批准、领取及在途；找不到/歧义/未确认/无运行实例不报告成功（退出码非 0）；工作空间持续授权与其他独立引用专项批准不受影响；revoke --all 覆盖专项",
  ].join("\n");
  process.stdout.write(`${usage}\n`);
  return sub === "--help" || sub === "-h" || sub === "help" ? 0 : 2;
}

if (process.argv[1] && process.argv[1].endsWith("mcp-control.mjs")) {
  void main().then((code) => { process.exitCode = code; });
}
