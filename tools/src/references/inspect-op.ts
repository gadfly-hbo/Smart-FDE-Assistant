import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import type { OperationContext, OperationResult } from "../core/types.ts";
import { INVALID_DURING_ACCESS_MESSAGE, authorizeReferenceOperation, referenceDenied, type ReferenceHostContext } from "./authorize.ts";

/**
 * SFDE-07 (B03-1C-02-A) · production C04 handler for `reference.inspect`.
 *
 * The trusted-entry chain (binding with the EXACT dedicated action -> dedicated approval agreeing
 * with the binding -> request equals the approved target and purpose -> capability open and
 * unchanged) lives in ./authorize.ts since B1 and is shared with check/verify. Only after it passes
 * is the controlled original end consulted, for the approved target only, and validity (THIS call's
 * binding, the approval, the capability generation and the claimed execution) is re-checked after
 * the return — normal or exceptional — and before anything is delivered. `reference.inspect` is the
 * only one of the three operations that returns the raw original-end version (B1-FIX R04); a null or
 * whitespace-only version is the explicit unknown `null` (B1-FIX R03).
 *
 * Output is limited to the C04 minimum: entryRef, owner, version, limitations. An unknown version is
 * null plus an explicit limitation. Denials carry no restricted details (no owner, locator, version,
 * other targets, enterprise or project) and produce no business side effects.
 */

/** @deprecated alias of ReferenceHostContext kept for the B03-1C-02-A name. */
export type ReferenceInspectHostContext = ReferenceHostContext;

export async function runReferenceInspect(ctx: OperationContext): Promise<OperationResult> {
  const input = ctx.request.input as { ref: string; purpose: string };
  const operation = ctx.operation.name;

  // A–D: see authorize.ts. The request must equal the approved target and purpose.
  const auth = authorizeReferenceOperation(ctx, { targets: [input.ref], purpose: input.purpose });
  if (!("live" in auth)) return auth;
  const { approval: a, live, bindingExpiresAt, stillValid } = auth;
  // Validity (binding / approval / capability / execution) immediately before the single access.
  if (!stillValid()) return referenceDenied(operation, "binding_or_approval_invalid_before_access", INVALID_DURING_ACCESS_MESSAGE);

  // E. Access the controlled original end, for the approved target only.
  let entry: Awaited<ReturnType<typeof live.provider.inspect>>;
  try {
    entry = await live.provider.inspect({
      entryRef: input.ref,
      enterpriseRef: a.enterpriseRef,
      projectScope: a.projectScope,
      purpose: a.purpose,
      sessionId: a.contextKey,
    });
  } catch {
    // B1-FIX R01: an exceptional return is a return too; a call binding (60 s) or approval that
    // lapsed while the end was failing discards the call before any fault is reported.
    if (!stillValid()) return referenceDenied(operation, "binding_or_approval_invalid_during_access", INVALID_DURING_ACCESS_MESSAGE);
    return {
      status: "failed",
      data: null,
      issues: [makeIssue(ISSUE_CODES.ENDPOINT_UNKNOWN, operation, "after_check", "受控原端本次不可达，未取得核验结果")],
    };
  }

  // F. Re-check validity before delivery (call binding, approval, capability, execution): late results
  //    after expiry or a capability change are discarded, never delivered.
  if (!(bindingExpiresAt > Date.now())) return referenceDenied(operation, "binding_expired_during_access", INVALID_DURING_ACCESS_MESSAGE);
  if (!(a.expiresAt > Date.now())) return referenceDenied(operation, "approval_expired_during_access", "核验期间批准已过期，结果不予交付");
  if (!stillValid()) return referenceDenied(operation, "capability_changed_during_access", "核验期间受控原端能力已关闭或重开，结果不予交付");

  if (!entry || entry.status !== "active") {
    return {
      status: "blocked",
      data: null,
      issues: [makeIssue(ISSUE_CODES.REFERENCE_MISSING, operation, "after_check", "获准引用的原件缺失或已失效")],
    };
  }
  if (entry.entryRef !== input.ref) return referenceDenied(operation, "target_mismatch", "原端返回的引用与批准目标不一致，已拒绝核验");
  if (entry.enterpriseRef !== a.enterpriseRef || entry.projectScope !== a.projectScope) {
    return referenceDenied(operation, "target_scope_mismatch", "获准引用不在批准的企业或项目范围内，已拒绝核验");
  }

  const limitations = Array.isArray(entry.limitations) ? [...entry.limitations] : [];
  // B1-FIX R03: whitespace-only = unknown; a meaningful value is returned exactly as given.
  const version = typeof entry.version === "string" && entry.version.trim().length > 0 ? entry.version : null;
  if (version === null) limitations.push("原端版本未知，不得推定一致");
  return {
    status: "ok",
    data: { entryRef: entry.entryRef, owner: entry.owner, version, limitations },
    issues: [],
  };
}
