import { HostBindingBroker, requiredActionForOperation } from "../core/binding.ts";
import { runCliRequest } from "../core/contract.ts";
import { identityBindingMatches, readIdentityBinding } from "../approval/native-dialog.ts";
import type { ApprovalContextStore, ContextGrant } from "../approval/context.ts";

export const WORKSPACE_INSPECT_TOOL = {
  name: "workspace_inspect",
  title: "工作空间只读检查",
  description:
    "在已获得用户本机原生确认且处于有效期的当前上下文只读授权下，检查已批准企业工作空间的身份匹配、初始化、可读性、布局与 Schema 版本等真实状态。只接受空对象 {}，不接受任何目录、企业、权限、bindingRef 或身份参数。授权动作仅为 workspace.read；返回 data.writable 仅表示底层文件系统可写状态，不代表允许写入，本工具不执行任何写入、初始化、备份或恢复。",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: {
    title: "工作空间只读检查",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export interface McpTextToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
}

export const READ_SCOPE_NOTE =
  "当前已授予 workspace.read（仅限 workspace.inspect 只读检查）；data.writable 为底层文件系统可写状态，不代表授权写入。";
export const DENIED_AUTH_NOTE = "本次调用未获授权，未授予任何工作空间只读或其他访问权限；访问已拒绝。";

export function blockedEnvelope(code: "SCOPE_DENIED" | "INVALID_INPUT", message: string) {
  return {
    contractVersion: 1,
    requestId: `mcp-${Date.now()}`,
    operation: "workspace.inspect",
    status: "blocked",
    exitCode: 3,
    data: null,
    issues: [{ code, scope: "workspace.inspect", retry: "never", message }],
    evidenceRefs: [],
  };
}

export function wrapMcpEnvelope(c04Envelope: Record<string, unknown>, exitCode: number, isError: boolean): McpTextToolResult {
  const granted = !isError && c04Envelope.status === "ok";
  const authorization = granted
    ? { granted: true, scope: "workspace.read", operation: "workspace.inspect", note: READ_SCOPE_NOTE }
    : { granted: false, scope: null, operation: "workspace.inspect", note: DENIED_AUTH_NOTE };
  const body = { ...c04Envelope, exitCode, authorization };
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError };
}

function grantIdentityExpectation(grant: ContextGrant) {
  return {
    realRoot: grant.allowedRoots[0],
    initialized: grant.identityInitialized,
    enterpriseRef: grant.identityInitialized ? grant.enterpriseRef : null,
    workspaceId: grant.identityInitialized ? grant.workspaceId : null,
  };
}

/** Verify bound workspace identity still matches at a lifecycle checkpoint (R02); invalidate grant on mismatch. */
export function verifyGrantIdentityNow(grant: ContextGrant, store: ApprovalContextStore, contextKey: string): boolean {
  const cur = readIdentityBinding(grant.allowedRoots[0]);
  const ok = cur.ok && identityBindingMatches(grantIdentityExpectation(grant), cur.binding);
  if (!ok) store.invalidateContextGrant(contextKey);
  return ok;
}

export async function runAuthorizedWorkspaceInspect(opts: {
  contextKey: string;
  store: ApprovalContextStore;
  registry: any;
  packageRoot: string;
}): Promise<McpTextToolResult> {
  const grant = opts.store.getActiveGrant(opts.contextKey);
  if (!grant) {
    return wrapMcpEnvelope(blockedEnvelope("SCOPE_DENIED", opts.store.denialReason(opts.contextKey)), 3, true);
  }

  // R02: verify bound identity before reuse of grant (covers workspaceId swap, enterprise change, late init of empty dir).
  if (!verifyGrantIdentityNow(grant, opts.store, opts.contextKey)) {
    return wrapMcpEnvelope(
      blockedEnvelope("SCOPE_DENIED", "工作空间绑定身份已变化、无法核验或与授权不一致，已停止使用旧授权，需重新确认"),
      3,
      true,
    );
  }

  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const bindingRef = broker.addBinding({
    host: "qoder",
    sessionId: opts.contextKey,
    projectScope: grant.projectScope,
    allowedRoots: [...grant.allowedRoots],
    actions: [...grant.actions],
    expiresAt: Math.min(grant.expiresAt, Date.now() + 60_000),
    enterpriseRef: grant.enterpriseRef,
  });
  try {
    const envelope = {
      contractVersion: 1,
      requestId: `mcp-ws-inspect-${Date.now()}`,
      bindingRef,
      input: {},
    };
    const out = await runCliRequest({
      registry: opts.registry,
      argv: ["workspace", "inspect"],
      rawInput: JSON.stringify(envelope),
      packageRoot: opts.packageRoot,
      bindingResolver: broker.createOperationResolver(requiredActionForOperation),
      hostContext: { baseDir: grant.allowedRoots[0], allowedRoots: [...grant.allowedRoots] },
    });
    // R01/E14/R02: discard late result if authorization revoked/switched/expired OR identity changed while C04 ran.
    const curGrant = opts.store.getActiveGrant(opts.contextKey);
    if (!opts.store.isGrantStillCurrent(opts.contextKey, grant.grantId) || !curGrant || !verifyGrantIdentityNow(curGrant, opts.store, opts.contextKey)) {
      return wrapMcpEnvelope(
        blockedEnvelope("SCOPE_DENIED", "只读检查执行期间授权或工作空间身份已发生变化，已丢弃本次结果，拒绝交付旧上下文数据"),
        3,
        true,
      );
    }
    return wrapMcpEnvelope(out.response as unknown as Record<string, unknown>, out.exitCode, out.response.status !== "ok");
  } finally {
    broker.revoke(bindingRef);
  }
}
