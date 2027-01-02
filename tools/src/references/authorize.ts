import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import type { OperationContext, OperationResult } from "../core/types.ts";
import type { ReferenceApproval } from "../approval/context.ts";
import type { ControlledReferenceProvider, OpenReferenceCapability, ReferenceEndpointRegistry } from "../approval/reference-endpoint.ts";

/**
 * SFDE-07 (B03-1C-02-A / B1) · shared trusted-entry checks of the three T03 reference operations.
 *
 * Extracted from the B03-1C-02-A `reference.inspect` handler so that inspect, check and verify run
 * the SAME chain, in the SAME order (C04: denial before access):
 *
 *   A. the trusted binding itself: present, names the EXACT action of this operation, not expired;
 *   B. the dedicated approval comes from the trusted host context and agrees with the binding
 *      (subject, host, enterprise, project; one reliable session, one enterprise, one concrete
 *      project, not expired) and covers THIS operation;
 *   C. the request lies inside the approved scope (every requested target, and the purpose when the
 *      request names one). Anything else is refused before any lookup and is never echoed;
 *   D. only then is the controlled original end asked for: it must still be open with the same
 *      generation and provider identity the approval was bound to.
 *
 * Input never supplies or widens any of these facts. Denials carry no restricted details (no owner,
 * locator, version, other targets, counts, enterprise or project) and produce no business side effects.
 */

/** Trusted, in-process host context for a reference operation. Never derived from request input. */
export interface ReferenceHostContext {
  approval: ReferenceApproval;
  provider: ControlledReferenceProvider;
  capabilityGeneration: number;
  /** When present, the live capability is re-checked before access and before delivery. */
  endpoints?: ReferenceEndpointRegistry;
  /**
   * B1: live validity of the claimed execution according to the trusted store (revocation, expiry,
   * context revoke). Checked before every access and before delivery; absent = approval + capability
   * checks only.
   */
  isExecutionValid?: () => boolean;
}

export const CAPABILITY_CLOSED_MESSAGE =
  "受控引用核验能力当前未开放：运行时没有可信受控原端，未查询任何资源；需由宿主受控端注册可信原端后再由用户单独批准。既有工作空间授权与数据不受影响。";

export function referenceDenied(scope: string, reason: string, message: string): OperationResult {
  return {
    status: "blocked",
    data: null,
    issues: [makeIssue(ISSUE_CODES.SCOPE_DENIED, scope, "after_check", `${message}（${reason}）`)],
  };
}

export function referenceCapabilityClosed(scope: string): OperationResult {
  return {
    status: "blocked",
    data: null,
    issues: [makeIssue(ISSUE_CODES.CAPABILITY_NOT_AVAILABLE, scope, "after_check", CAPABILITY_CLOSED_MESSAGE)],
  };
}

export interface AuthorizedReferenceAccess {
  approval: ReferenceApproval;
  live: OpenReferenceCapability;
  /** Expiry of THIS call's trusted binding (the MCP path signs 60 s); never extended by an approval. */
  bindingExpiresAt: number;
  /**
   * Re-checked before every access, after every return (normal or exceptional) and before delivery;
   * false = nothing more may be queried or delivered. It is the intersection of the current binding
   * (not expired), the approval (not expired), the capability generation (unchanged, same provider)
   * and the claimed execution (not revoked / still in the pool).
   */
  stillValid: () => boolean;
}

/**
 * A–D of the chain above. `required.targets` is the exact request target set and `required.purpose`
 * the purpose the request names (undefined = the request names none; it is then bound to the one
 * purpose of the selected approval, which the trusted caller must have disambiguated).
 */
export function authorizeReferenceOperation(
  ctx: OperationContext,
  required: { targets: readonly string[]; purpose?: string },
): AuthorizedReferenceAccess | OperationResult {
  const operation = ctx.operation.name;
  const denied = (reason: string, message: string) => referenceDenied(operation, reason, message);

  // A. Fail closed on the trusted binding itself: nothing about any entry or approval is revealed.
  const b = ctx.binding;
  if (!b) return denied("binding_missing", "缺少可信宿主授权上下文，已拒绝核验");
  if (!Array.isArray(b.actions) || !b.actions.includes(operation)) return denied("action_denied", "当前授权未显式包含本操作，已拒绝核验");
  if (!(b.expiresAt > Date.now())) return denied("binding_expired", "授权已过期，已拒绝核验");

  // B. The dedicated approval must come from the trusted host context and agree with the binding.
  const rc = ctx.hostContext?.reference as ReferenceHostContext | undefined;
  const a = rc?.approval;
  if (!a) return denied("approval_missing", "当前绑定没有对应的受控专项批准，已拒绝核验");
  if (!Array.isArray(a.operations) || !a.operations.includes(operation as ReferenceApproval["operations"][number])) {
    return denied("operation_denied", "批准不覆盖本次操作，已拒绝核验");
  }
  if (a.contextKey !== b.sessionId || a.host !== b.host) return denied("subject_denied", "当前主体不在该批准的范围内，已拒绝核验");
  if (a.enterpriseRef !== b.enterpriseRef || a.projectScope !== b.projectScope) return denied("scope_denied", "当前批准的企业或项目范围与绑定不一致，已拒绝核验");
  // R02: the dedicated approval is always ONE enterprise and ONE concrete project. A wildcard approval
  // cannot be created, but fail closed here as well so no such token can ever reach the original end.
  if (!a.sessionBound || !a.enterpriseRef || !a.projectScope || a.enterpriseRef === "*" || a.projectScope === "*") {
    return denied("approval_scope_invalid", "专项批准必须是可靠会话下的单一企业与具体项目，已拒绝核验");
  }
  if (!(a.expiresAt > Date.now())) return denied("approval_expired", "批准已过期，已拒绝核验");
  if (!Array.isArray(a.targetRefs) || a.targetRefs.length === 0) return denied("approval_scope_invalid", "专项批准没有明确的目标集合，已拒绝核验");

  // C. The whole request must lie inside the approved scope: every target, and the purpose when the
  //    request names one. Anything else is refused before any lookup: it is neither reported missing
  //    nor echoed, whether or not it exists at the original end; the count of approved targets is
  //    never revealed.
  if (!required.targets.every((t) => a.targetRefs.includes(t))) return denied("target_denied", "当前批准不覆盖本次请求的全部目标引用，已整批拒绝核验");
  if (required.purpose !== undefined && required.purpose !== a.purpose) return denied("purpose_denied", "本次用途不在批准范围内，已拒绝核验");

  // D. Capability is asked only after a full approval match. Closed -> not available, nothing looked up.
  const live = rc.endpoints ? rc.endpoints.current : rc.provider ? { provider: rc.provider, generation: rc.capabilityGeneration } : null;
  if (!live) return referenceCapabilityClosed(operation);
  if (live.generation !== rc.capabilityGeneration || live.provider.providerId !== a.endpointId) {
    return denied("capability_changed", "批准建立后受控原端能力已关闭或重开，旧批准失效，需重新批准");
  }

  const stillValid = (): boolean => {
    // B1-FIX R01: the binding of THIS call expires on its own (60 s on the MCP path) and is never
    // extended by the longer approval; once it has expired nothing more is queried or delivered.
    if (!(b.expiresAt > Date.now())) return false;
    if (!(a.expiresAt > Date.now())) return false;
    if (rc.endpoints) {
      const cur = rc.endpoints.current;
      if (!cur || cur.generation !== live.generation || cur.provider.providerId !== a.endpointId) return false;
    }
    return rc.isExecutionValid ? rc.isExecutionValid() : true;
  };
  return { approval: a, live, bindingExpiresAt: b.expiresAt, stillValid };
}

/** Message of the B1 mid-batch revocation (B1-FIX R01: also the 60 s call binding): later items are not queried and nothing is delivered. */
export const REVOKED_DURING_BATCH_MESSAGE = "核验期间本次调用绑定或专项批准已失效、撤销或过期，或受控原端能力已变化：已停止核验后续项，本次结果不予交付，需重新批准后再核验";
/** Message when a single lookup (inspect) returned after its call binding or approval had expired. */
export const INVALID_DURING_ACCESS_MESSAGE = "核验期间本次调用绑定或专项批准已失效、撤销或过期，结果不予交付";
