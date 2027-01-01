import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import { REFERENCE_INSPECT_ACTION } from "../core/binding.ts";
import type { OperationContext, OperationResult } from "../core/types.ts";
import type { ReferenceApproval } from "../approval/context.ts";
import { REFERENCE_INSPECT_OPERATION } from "../approval/context.ts";
import type { ControlledReferenceProvider, ReferenceEndpointRegistry } from "../approval/reference-endpoint.ts";

/**
 * SFDE-07 (B03-1C-02-A) · production C04 handler for `reference.inspect`.
 *
 * Order (denial before access, C04): trusted binding with the EXACT dedicated action -> dedicated
 * approval supplied by the trusted host context and agreeing with the binding (subject, enterprise,
 * project, operation, expiry; R02: one reliable session, one enterprise, one concrete project) ->
 * request must equal the approved target and purpose -> only then the controlled original end is
 * consulted, for the approved target only -> validity is re-checked before anything is delivered.
 * Input carries nothing but ref/purpose and can never self-authorize.
 *
 * Output is limited to the C04 minimum: entryRef, owner, version, limitations. An unknown version is
 * null plus an explicit limitation. Denials carry no restricted details (no owner, locator, version,
 * other targets, enterprise or project) and produce no business side effects.
 */

/** Trusted, in-process host context for this operation. Never derived from request input. */
export interface ReferenceInspectHostContext {
  approval: ReferenceApproval;
  provider: ControlledReferenceProvider;
  capabilityGeneration: number;
  /** When present, the live capability is re-checked before access and before delivery. */
  endpoints?: ReferenceEndpointRegistry;
}

const CAPABILITY_CLOSED_MESSAGE =
  "受控引用核验能力当前未开放：运行时没有可信受控原端，未查询任何资源；需由宿主受控端注册可信原端后再由用户单独批准。既有工作空间授权与数据不受影响。";

function denied(reason: string, message: string): OperationResult {
  return {
    status: "blocked",
    data: null,
    issues: [makeIssue(ISSUE_CODES.SCOPE_DENIED, REFERENCE_INSPECT_OPERATION, "after_check", `${message}（${reason}）`)],
  };
}

function capabilityClosed(): OperationResult {
  return {
    status: "blocked",
    data: null,
    issues: [makeIssue(ISSUE_CODES.CAPABILITY_NOT_AVAILABLE, REFERENCE_INSPECT_OPERATION, "after_check", CAPABILITY_CLOSED_MESSAGE)],
  };
}

export async function runReferenceInspect(ctx: OperationContext): Promise<OperationResult> {
  const input = ctx.request.input as { ref: string; purpose: string };

  // A. Fail closed on the trusted binding itself: nothing about any entry or approval is revealed.
  const b = ctx.binding;
  if (!b) return denied("binding_missing", "缺少可信宿主授权上下文，已拒绝核验");
  if (!Array.isArray(b.actions) || !b.actions.includes(REFERENCE_INSPECT_ACTION)) return denied("action_denied", "当前授权未显式包含本操作，已拒绝核验");
  if (!(b.expiresAt > Date.now())) return denied("binding_expired", "授权已过期，已拒绝核验");

  // B. The dedicated approval must come from the trusted host context and agree with the binding.
  const rc = ctx.hostContext?.reference as ReferenceInspectHostContext | undefined;
  const a = rc?.approval;
  if (!a) return denied("approval_missing", "当前绑定没有对应的受控专项批准，已拒绝核验");
  if (a.operation !== ctx.operation.name) return denied("operation_denied", "批准不覆盖本次操作，已拒绝核验");
  if (a.contextKey !== b.sessionId || a.host !== b.host) return denied("subject_denied", "当前主体不在该批准的范围内，已拒绝核验");
  if (a.enterpriseRef !== b.enterpriseRef || a.projectScope !== b.projectScope) return denied("scope_denied", "当前批准的企业或项目范围与绑定不一致，已拒绝核验");
  // R02: the dedicated approval is always ONE enterprise and ONE concrete project. A wildcard approval
  // cannot be created, but fail closed here as well so no such token can ever reach the original end.
  if (!a.sessionBound || !a.enterpriseRef || !a.projectScope || a.enterpriseRef === "*" || a.projectScope === "*") {
    return denied("approval_scope_invalid", "专项批准必须是可靠会话下的单一企业与具体项目，已拒绝核验");
  }
  if (!(a.expiresAt > Date.now())) return denied("approval_expired", "批准已过期，已拒绝核验");

  // C. The request must equal the approved target and purpose. Any other target is refused before any
  //    lookup: it is neither reported missing nor echoed, whether or not it exists at the original end.
  if (input.ref !== a.targetRef) return denied("target_denied", "当前批准不覆盖该目标引用，已拒绝核验");
  if (input.purpose !== a.purpose) return denied("purpose_denied", "本次用途不在批准范围内，已拒绝核验");

  // D. Capability is asked only after a full approval match. Closed -> not available, nothing looked up.
  const live = rc.endpoints ? rc.endpoints.current : rc.provider ? { provider: rc.provider, generation: rc.capabilityGeneration } : null;
  if (!live) return capabilityClosed();
  if (live.generation !== rc.capabilityGeneration || live.provider.providerId !== a.endpointId) {
    return denied("capability_changed", "批准建立后受控原端能力已关闭或重开，旧批准失效，需重新批准");
  }

  // E. Access the controlled original end, for the approved target only.
  let entry: Awaited<ReturnType<ControlledReferenceProvider["inspect"]>>;
  try {
    entry = await live.provider.inspect({
      entryRef: a.targetRef,
      enterpriseRef: a.enterpriseRef,
      projectScope: a.projectScope,
      purpose: a.purpose,
      sessionId: a.contextKey,
    });
  } catch {
    return {
      status: "failed",
      data: null,
      issues: [makeIssue(ISSUE_CODES.ENDPOINT_UNKNOWN, REFERENCE_INSPECT_OPERATION, "after_check", "受控原端本次不可达，未取得核验结果")],
    };
  }

  // F. Re-check validity before delivery: late results after expiry or a capability change are discarded.
  if (!(a.expiresAt > Date.now())) return denied("approval_expired_during_access", "核验期间批准已过期，结果不予交付");
  const after = rc.endpoints ? rc.endpoints.current : live;
  if (!after || after.generation !== live.generation) return denied("capability_changed_during_access", "核验期间受控原端能力已关闭或重开，结果不予交付");

  if (!entry || entry.status !== "active") {
    return {
      status: "blocked",
      data: null,
      issues: [makeIssue(ISSUE_CODES.REFERENCE_MISSING, REFERENCE_INSPECT_OPERATION, "after_check", "获准引用的原件缺失或已失效")],
    };
  }
  if (entry.entryRef !== a.targetRef) return denied("target_mismatch", "原端返回的引用与批准目标不一致，已拒绝核验");
  if (entry.enterpriseRef !== a.enterpriseRef || (a.projectScope !== "*" && entry.projectScope !== a.projectScope)) {
    return denied("target_scope_mismatch", "获准引用不在批准的企业或项目范围内，已拒绝核验");
  }

  const limitations = Array.isArray(entry.limitations) ? [...entry.limitations] : [];
  const version = typeof entry.version === "string" && entry.version.length > 0 ? entry.version : null;
  if (version === null) limitations.push("原端版本未知，不得推定一致");
  return {
    status: "ok",
    data: { entryRef: entry.entryRef, owner: entry.owner, version, limitations },
    issues: [],
  };
}
