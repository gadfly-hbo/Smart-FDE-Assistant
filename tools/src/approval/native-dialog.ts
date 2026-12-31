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
  candidateLabel: string;
  projectScope: string;
  workspaceName: string;
  workspaceRootReal: string;
  actions: string[];
  ttlMinutes: number;
  nonce: string;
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
  const lines = [
    `确认编号：${input.nonce}`,
    `候选标签：${input.candidateLabel}（仅目录名或候选提示，批准前未读取身份文件）`,
    `工作空间目录名：${input.workspaceName}`,
    `实际位置：${input.workspaceRootReal}`,
    `项目范围：${input.projectScope}`,
    "本次仅授权：workspace.read（仅限 workspace.inspect 只读检查）",
    "身份核验说明：确认前不读取受保护的 .sfde 身份文件。点击「同意只读」即批准系统读取该目录的身份元数据（.sfde/workspace.json）以核验企业/工作空间身份，并仅对核验到的真实身份授予上述只读权限；若目录未初始化，仅报告未初始化状态（后续一旦被初始化或身份改变即失效，需重新确认）。",
    `有效范围与失效条件：仅当前授权对应的工作上下文，最长有效 ${input.ttlMinutes} 分钟；切换、主动撤销、工作空间身份变化、到期、会话结束或 MCP 服务退出即失效。`,
    "说明：检查返回中的 writable 只表示磁盘可写状态，不代表允许写入；本授权不开放写入、初始化、备份或恢复。",
    "同意：建立本上下文只读授权并继续本次检查（有效期内身份不变时重复检查不再弹窗）。",
    "拒绝/取消/超时：不建立授权且不读取身份文件，工具访问被拒绝。",
  ].join("\n");
  const msg = escapeAppleScriptString(lines);
  const title = escapeAppleScriptString("S-FDE 工作空间只读授权确认");
  return `display dialog "${msg}" with title "${title}" buttons {"拒绝", "选择其他目录", "同意只读"} default button "拒绝" cancel button "拒绝" giving up after 120`;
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
  if (button === "同意只读") return { kind: "approved" };
  if (button === "选择其他目录") return { kind: "choose_other" };
  if (button === "拒绝") return { kind: "denied", detail: "user_clicked_reject" };
  return { kind: "error", detail: "unknown_dialog_button" };
}

export async function runNativeChooseFolder(defaultDir?: string): Promise<{ path?: string; canceled?: boolean; error?: string }> {
  if (process.platform !== "darwin") return { error: "unsupported_platform" };
  const prompt = escapeAppleScriptString("选择要授权只读访问的候选企业工作空间目录");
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
