import { spawn, type ChildProcess } from "node:child_process";
import { lstatSync, realpathSync, readFileSync, existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { validateIdentityShape, resolveWithinRoot } from "../workspace/runtime.ts";

export const OSASCRIPT_PATH = "/usr/bin/osascript";

const activeDialogChildren = new Set<ChildProcess>();

export function terminateActiveDialogs(): void {
  for (const child of [...activeDialogChildren]) {
    try { child.kill("SIGKILL"); } catch {}
  }
  activeDialogChildren.clear();
}

export interface ApprovalDialogInput {
  candidateLabel?: string;
  projectScope: string;
  workspaceName: string;
  workspaceRootReal: string;
  actions: string[];
  ttlMinutes: number;
  nonce: string;
  preset?: string;
  presetLabel?: string;
  approvedOperations?: string[];
  readOperations?: string[];
  writeOperations?: string[];
  enterpriseRefPreview?: string;
  oneTimeInit?: boolean;
  confirmButtonLabel?: string;
  projectScopeExplicitAll?: boolean;
}

export interface ApprovalDialogOutcome {
  kind: "approved" | "denied" | "choose_other" | "timeout" | "unavailable" | "error";
  detail?: string;
}

export type DialogRunner = (input: ApprovalDialogInput) => Promise<ApprovalDialogOutcome>;
export type ChooseFolderRunner = (defaultDir?: string) => Promise<{ path?: string; canceled?: boolean; error?: string }>;

function escapeAppleScriptString(value: string): string {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n");
}

export function buildApprovalDialogAppleScript(input: ApprovalDialogInput): string {
  const confirmBtn = input.confirmButtonLabel || "同意只读";
  const presetLabel = input.presetLabel || "仅检查工作空间（只读）";
  const presetKey = input.preset || "inspect_only";
  const opsList = (input.approvedOperations && input.approvedOperations.length > 0) ? input.approvedOperations : ["workspace.inspect"];
  const scopeLine = presetKey === "inspect_only"
    ? "项目范围：仅工作空间整体检查（本批准不包含任何项目内历史任务/成果/对象查询范围）"
    : input.projectScope === "*"
      ? (input.projectScopeExplicitAll ? "项目范围：*（用户本次显式选择的全部项目）" : "项目范围：*（候选提示，非用户显式全项目选择）")
      : `项目范围：${input.projectScope}`;
  const bodyLines = input.oneTimeInit
    ? [
        `本次一次性操作：仅批准对上述初始化目标目录执行一次 workspace.init（工作空间初始化）。`,
        "将创建的结构：目标目录下的 .sfde 目录、.sfde/workspace.json 身份文件、.sfde/workspace.sqlite（SQLite 工程数据库）及必要元数据。",
        `实际有效时间：自你点击确认之时起最长 ${input.ttlMinutes} 分钟（超时立即失效）；且单次消费即失效，用后即不能再次使用，不能被其他请求或其他目录复用。`,
        "单次失败也不复用：本批准一旦开始本次初始化处理（含预检）即被消费，预检失败或执行失败后须重新批准。",
        "已初始化目录的重复初始化：按原幂等契约返回 created:false 不覆盖数据，但仍需本次单独批准。",
        "不切换持续工作范围：本次初始化批准不改变也不切换你当前已有的持续查阅/工程写入目标；初始化成功后如需在新工作空间持续工作，须另行明确批准持续查阅或写入范围。",
      ]
    : presetKey === "inspect_only"
      ? [
          `本次仅允许：${opsList.join("、")}（仅检查工作空间身份与初始化状态；不允许查询历史任务/成果/工程对象，不允许追溯影响，不允许任何写入或初始化）。`,
          "身份核验说明：确认前不读取受保护的 .sfde 身份文件。点击「同意只读」即批准系统读取该目录的身份元数据（.sfde/workspace.json）以核验企业/工作空间身份，并仅对核验到的真实身份授予上述只读检查权限；若目录未初始化，仅报告未初始化状态（后续一旦被初始化或身份改变即失效，需重新确认）。",
          `有效范围与失效条件：仅当前授权对应的工作上下文，最长有效 ${input.ttlMinutes} 分钟；主动撤销、工作空间身份变化、到期、会话结束或 MCP 服务退出即失效。`,
          "拒绝/取消/超时：不建立授权且不读取身份文件，工具访问被拒绝。",
        ]
      : [
          `本次允许的业务操作（共 ${opsList.length} 项）：${opsList.join("、")}`,
          ...(input.readOperations && input.readOperations.length > 0 ? [`允许查阅的只读操作范围：${input.readOperations.join("、")}`] : []),
          ...(input.writeOperations && input.writeOperations.length > 0
            ? [
                `允许的日常工程写入范围（共 ${input.writeOperations.length} 项）：${input.writeOperations.join("、")}`,
                "写入边界说明：仅允许在上述批准项目范围内登记任务、成果、工程对象、建立有依据关系与记录修订（保留历史修订、支持 operationKey 幂等与 expectedRevision 冲突检查）；不允许任意文件写入、任意 SQL、删除历史、静默覆盖或跨项目写入。",
              ]
            : ["写入范围：无（本授权仅允许上述列出的只读查阅与追溯操作，不包含任何工程登记、修订或文件写入）"]),
          "明确不开放：workspace.init 初始化（须单独逐次批准）、备份、恢复、迁移、跨环境交接、三仓写入。",
          "身份核验说明：确认前不读取受保护的 .sfde 身份文件。点击同意即批准系统读取该目录的身份元数据（.sfde/workspace.json）以核验企业/工作空间身份，并仅对核验到的真实身份授予上述明确列出的范围；若目录未初始化，后续一旦被初始化或身份改变即失效，需重新确认。",
          `有效范围与失效条件：仅当前授权对应的工作上下文，最长有效 ${input.ttlMinutes} 分钟；项目/企业切换、主动撤销、工作空间身份变化、到期、会话结束或 MCP 服务退出即失效。`,
          `同意（${confirmBtn}）：在有效期内对当前项目范围持续使用上述明确列出的操作（同一授权范围内普通登记不再逐条弹窗）。`,
          "拒绝/取消/超时：不建立或扩大本次申请的授权且不读取身份文件；若原已有合法授权，原有效授权保持不变。",
        ];
  const lines = [
    `确认编号：${input.nonce}`,
    `批准类别：${presetLabel}`,
    `候选标签：${input.candidateLabel ?? input.workspaceName}（仅目录名或候选提示，批准前未读取身份文件）`,
    ...(input.enterpriseRefPreview ? [`候选企业提示：${input.enterpriseRefPreview}（已初始化目录以批准后核验的真实身份文件为准；未初始化目录初始化时写入标识：${input.enterpriseRefPreview}）`] : []),
    `${input.oneTimeInit ? "初始化目标目录名" : "工作空间目录名"}：${input.workspaceName}`,
    `${input.oneTimeInit ? "初始化目标实际位置" : "实际位置"}：${input.workspaceRootReal}`,
    ...(!input.oneTimeInit ? [scopeLine] : []),
    ...bodyLines,
    "说明：返回中的 writable 只表示磁盘可写状态，不代表额外写入权限；本机委托授权不证明企业集中认证。",
  ].join("\n");
  const msg = escapeAppleScriptString(lines);
  const title = escapeAppleScriptString(input.oneTimeInit ? "S-FDE 工作空间初始化一次性批准" : "S-FDE 工作空间分级授权确认");
  return `display dialog "${msg}" with title "${title}" buttons {"拒绝", "选择其他目录", "${escapeAppleScriptString(confirmBtn)}"} default button "拒绝" cancel button "拒绝" giving up after 120`;
}

export function runOsascript(scriptText: string, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; spawnError?: string; timedOut?: boolean }> {
  return new Promise((res) => {
    let child;
    try {
      child = spawn(OSASCRIPT_PATH, ["-e", scriptText], {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        env: { PATH: "/usr/bin:/bin", LANG: "zh_CN.UTF-8", HOME: process.env.HOME ?? "" },
      });
    } catch (err) {
      res({ code: null, stdout: "", stderr: "", spawnError: String((err as Error)?.message ?? err) });
      return;
    }
    activeDialogChildren.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, timeoutMs);
    let settled = false;
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      activeDialogChildren.delete(child);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill("SIGKILL"); } catch {}
      res({ code: null, stdout, stderr, spawnError: String(err.message) });
    });
    child.on("close", (code) => {
      activeDialogChildren.delete(child);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res({ code, stdout, stderr, timedOut });
    });
  });
}

export async function runNativeApprovalDialog(input: ApprovalDialogInput): Promise<ApprovalDialogOutcome> {
  if (process.platform !== "darwin") return { kind: "unavailable", detail: "native macOS dialog only supported on macOS" };
  const r = await runOsascript(buildApprovalDialogAppleScript(input), 132_000);
  if (r.spawnError || r.timedOut) return { kind: r.timedOut ? "timeout" : "unavailable", detail: (r.stderr || r.spawnError || "dialog timeout").slice(0, 200) };
  if (r.code !== 0) {
    if (r.stderr.includes("-128")) return { kind: "denied", detail: "user_canceled_dialog" };
    return { kind: "unavailable", detail: r.stderr.slice(0, 200) || `osascript_exit_${r.code}` };
  }
  const m = r.stdout.match(/button returned:([^,\n]+),\s*gave up:(true|false)/);
  if (!m) return { kind: "error", detail: "unexpected_dialog_result_shape" };
  const button = m[1].trim();
  const gaveUp = m[2] === "true";
  if (gaveUp) return { kind: "timeout", detail: "dialog_gave_up_without_user_confirm" };
  const expectedButton = input.confirmButtonLabel || "同意只读";
  if (button === expectedButton) return { kind: "approved" };
  if (button === "选择其他目录") return { kind: "choose_other" };
  if (button === "拒绝") return { kind: "denied", detail: "user_clicked_reject" };
  return { kind: "error", detail: "unknown_dialog_button" };
}

export async function runNativeChooseFolder(defaultDir?: string): Promise<{ path?: string; canceled?: boolean; error?: string }> {
  if (process.platform !== "darwin") return { error: "unsupported_platform" };
  const prompt = escapeAppleScriptString("选择要授权的候选企业工作空间目录");
  let script = `POSIX path of (choose folder with prompt "${prompt}"`;
  if (defaultDir && existsSync(defaultDir)) {
    script += ` default location (POSIX file "${escapeAppleScriptString(defaultDir)}")`;
  }
  script += ")";
  const r = await runOsascript(script, 180_000);
  if (r.timedOut) return { canceled: true };
  if (r.code !== 0) {
    if (r.stderr.includes("-128")) return { canceled: true };
    return { error: r.stderr.slice(0, 200) || `osascript_exit_${r.code}` };
  }
  const p = r.stdout.trim();
  if (!p) return { canceled: true };
  return { path: p };
}

export interface CandidateInspection {
  ok: boolean;
  code?: string;
  message?: string;
  realRoot?: string;
  candidateLabel?: string;
  workspaceName?: string;
  projectScope?: string;
  /** lstat-only version metadata fingerprint (no file open/read); string or null. */
  idVersionMeta?: string | null;
}

/**
 * lstat-only version metadata fingerprint (dev/ino/size/mtimeNs/ctimeNs plus .sfde dir inode), NEVER reads file content.
 * ctimeNs catches in-place writes even if mtime is restored via utimesSync.
 */
export function statIdentityVersionMeta(rootReal: string): string | null {
  try {
    const sfdeDir = `${rootReal}/.sfde`;
    if (!existsSync(sfdeDir)) return "absent";
    const dirSt = lstatSync(sfdeDir, { bigint: true });
    const p = `${sfdeDir}/workspace.json`;
    if (!existsSync(p)) return `no-file:${dirSt.dev}:${dirSt.ino}`;
    const st = lstatSync(p, { bigint: true });
    return `${dirSt.dev}:${dirSt.ino}|${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return "stat-error";
  }
}

/**
 * Pre-approval candidate metadata ONLY: reads directory lstat/realpath/basename, never opens or
 * reads .sfde/workspace.json, database, or any workspace business content before user approval.
 */
export function inspectCandidateWorkspace(rootInput: string, candidateLabelHint?: string, projectScopeHint?: string): CandidateInspection {
  if (typeof rootInput !== "string" || !rootInput.trim()) return { ok: false, code: "INVALID_INPUT", message: "候选目录为空" };
  const abs = resolve(rootInput.trim());
  try {
    const st = lstatSync(abs);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      return { ok: false, code: "SCOPE_DENIED", message: "候选路径不是真实目录或包含符号链接重定向" };
    }
    const realRoot = realpathSync(abs);
    const wsName = basename(realRoot) || realRoot;
    return {
      ok: true,
      realRoot,
      candidateLabel: candidateLabelHint && candidateLabelHint.trim() ? candidateLabelHint.trim() : wsName,
      workspaceName: wsName,
      projectScope: projectScopeHint && projectScopeHint.trim() ? projectScopeHint.trim() : "*",
      idVersionMeta: statIdentityVersionMeta(realRoot),
    };
  } catch {
    return { ok: false, code: "INVALID_INPUT", message: "候选目录不可访问" };
  }
}

export interface IdentityBinding {
  realRoot: string;
  initialized: boolean;
  enterpriseRef: string | null;
  workspaceId: string | null;
}

/**
 * Post-approval identity read: called ONLY after user approved native dialog covering identity metadata read.
 * Never writes anything to workspace. Returns ok:false when path/identity cannot be safely verified.
 */
export function readIdentityBinding(rootInput: string): { ok: boolean; binding?: IdentityBinding; reason?: string } {
  try {
    if (typeof rootInput !== "string" || !rootInput) return { ok: false, reason: "empty_root" };
    const abs = resolve(rootInput);
    const st = lstatSync(abs);
    if (!st.isDirectory() || st.isSymbolicLink()) return { ok: false, reason: "root_not_real_dir" };
    const realRoot = realpathSync(abs);
    if (realRoot !== abs) return { ok: false, reason: "root_not_canonical" };

    // Full protected path boundary check BEFORE any identity file content read (reuses runtime.resolveWithinRoot).
    let idAbs: string;
    try {
      idAbs = resolveWithinRoot(realRoot, ".sfde/workspace.json", "workspace.identity").abs;
    } catch {
      return { ok: false, reason: "path_boundary_denied" };
    }
    const sfdeDir = `${realRoot}/.sfde`;
    if (existsSync(sfdeDir)) {
      const dSt = lstatSync(sfdeDir);
      if (dSt.isSymbolicLink() || !dSt.isDirectory()) return { ok: false, reason: "sfde_dir_invalid_or_symlink" };
      // Extra boundary proof: resolved realpath of .sfde must equal canonical .sfde path inside realRoot.
      if (realpathSync(sfdeDir) !== sfdeDir) return { ok: false, reason: "sfde_realpath_escape" };
    }
    if (!existsSync(idAbs)) {
      return { ok: true, binding: { realRoot, initialized: false, enterpriseRef: null, workspaceId: null } };
    }
    const idSt = lstatSync(idAbs);
    if (!idSt.isFile() || idSt.isSymbolicLink()) return { ok: false, reason: "identity_not_regular_file" };
    const parsed = validateIdentityShape(JSON.parse(readFileSync(idAbs, "utf8")));
    if (!parsed) return { ok: false, reason: "identity_shape_invalid" };
    return {
      ok: true,
      binding: { realRoot, initialized: true, enterpriseRef: parsed.enterpriseRef, workspaceId: parsed.workspaceId },
    };
  } catch {
    return { ok: false, reason: "identity_read_failed" };
  }
}

export function identityBindingMatches(
  expected: { realRoot: string; initialized: boolean; enterpriseRef: string | null; workspaceId: string | null },
  current: IdentityBinding | undefined | null,
): boolean {
  if (!current) return false;
  if (expected.realRoot !== current.realRoot) return false;
  if (Boolean(expected.initialized) !== Boolean(current.initialized)) return false;
  if (current.initialized) {
    return expected.enterpriseRef === current.enterpriseRef && expected.workspaceId === current.workspaceId;
  }
  return true;
}
