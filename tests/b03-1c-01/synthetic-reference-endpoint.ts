// B03-1C-01 (SFDE-07A) test-only synthetic controlled endpoint stand-in and test-only
// reference.inspect registration. NOT shipped, NOT listed in distribution/allowlist.json,
// never represents a real product capability, a real enterprise endpoint or a real approval.
//
// What it reuses (and therefore what the minimal prior actually exercises):
//   - tools/src/core/registry.ts        OperationRegistry.register (same registration path as production ops)
//   - tools/src/core/binding.ts         HostBindingBroker addBinding / expire / revoke / createOperationResolver
//   - tools/src/core/contract.ts        runCliRequest: envelope parse -> schema -> status -> binding -> handler
// What it does NOT prove: real Qoder host binding, real MCP approval, real endpoint state, business
// applicability. Historical note (07A): at the time production requiredActionForOperation(reference.*)
// resolved to the default "read", so the per-operation action was supplied by the test layer. Since
// B03-1C-02-A the production mapping is the dedicated "reference.inspect" action and the production
// handler/MCP path is exercised in tests/b03-1c-02; this stand-in keeps the 07A properties only.
//
// Approval model (SFDE-07 07A "最小先验" / 补充约定第四节第 1 条). One trusted approval is the
// conjunction of two test-side facts that a request can only reference, never self-report:
//   1. a host binding issued by HostBindingBroker: subject (host + sessionId), enterprise, project,
//      actions (must name the specific operation, not the generic "read"), expiry;
//   2. an approval record in the controlled registry below, anchored to that bindingRef: the same
//      subject / enterprise / project / expiry, plus operation, ONE unique target reference and purpose.
// The request carries only the opaque bindingRef. Approval facts are looked up from the registry by
// the trusted bindingRef; nothing in input is treated as authority.
//
// Handler order: binding -> approval record -> request must equal the approved target and purpose
// -> only then consult the controlled resource. An unapproved target is never looked up, never
// reported missing and never echoed; REFERENCE_MISSING is only possible for the approved target.
import { OperationRegistry } from "../../tools/src/core/registry.ts";
import type { OperationContext, OperationResult } from "../../tools/src/core/types.ts";
import { ISSUE_CODES, makeIssue } from "../../tools/src/core/errors.ts";
import { bindingHasAction } from "../../tools/src/core/binding.ts";

export const SYNTHETIC_MARK = "SYNTH-CONTROLLED-ENDPOINT-B03-1C-01";

/** The only operation this stand-in registers; also the action a binding must name explicitly. */
export const SYNTHETIC_OPERATION = "reference.inspect";
export const SYNTHETIC_REQUIRED_ACTION = "reference.inspect";

export interface SyntheticEndpointEntry {
  entryRef: string;
  owner: string;
  version: string | null;
  enterpriseRef: string;
  projectScope: string;
  limitations: string[];
  status: "active" | "revoked";
  /** Internal locator that must never appear in any denied response. */
  restrictedLocator: string;
}

/** Test-side controlled approval record. `bindingRef` anchors it to one trusted host binding. */
export interface SyntheticApproval {
  approvalId: string;
  bindingRef: string;
  host: string;
  sessionId: string;
  enterpriseRef: string;
  projectScope: string;
  operation: string;
  /** The unique target reference this approval covers. */
  targetRef: string;
  purpose: string;
  expiresAt: number;
}

export type SyntheticApprovalInput = Omit<SyntheticApproval, "approvalId">;

export interface SyntheticCallRecord {
  step: string;
  entryRef: string;
  allowed: boolean;
  reason?: string;
}

export interface SyntheticEndpointSnapshot {
  entries: Array<[string, SyntheticEndpointEntry]>;
  approvals: Array<[string, SyntheticApproval]>;
}

export class SyntheticReferenceEndpoint {
  readonly mark = SYNTHETIC_MARK;
  private readonly entries = new Map<string, SyntheticEndpointEntry>();
  private readonly approvals = new Map<string, SyntheticApproval>();
  private approvalSeq = 0;
  /** Handler-level audit: one record per call that reached the handler (allowed or denied). */
  readonly calls: SyntheticCallRecord[] = [];
  /** References that reached the controlled lookup stage, i.e. after a full approval match. */
  readonly lookups: string[] = [];

  add(entry: SyntheticEndpointEntry): this {
    this.entries.set(entry.entryRef, entry);
    return this;
  }

  get(entryRef: string): SyntheticEndpointEntry | undefined {
    return this.entries.get(entryRef);
  }

  /** Simulates the original end changing its current version between approvals. */
  setVersion(entryRef: string, version: string | null): void {
    const e = this.entries.get(entryRef);
    if (e) e.version = version;
  }

  /** Simulates the original end withdrawing the resource itself. */
  revoke(entryRef: string): void {
    const e = this.entries.get(entryRef);
    if (e) e.status = "revoked";
  }

  /** Registers the controlled approval record for an already-issued binding. */
  approve(input: SyntheticApprovalInput): SyntheticApproval {
    const record: SyntheticApproval = { ...input, approvalId: `synth-approval-${++this.approvalSeq}` };
    this.approvals.set(input.bindingRef, record);
    return record;
  }

  /** Controlled-side withdrawal of the approval while the host binding stays active. */
  withdrawApproval(bindingRef: string): boolean {
    return this.approvals.delete(bindingRef);
  }

  approvalFor(bindingRef: string): SyntheticApproval | undefined {
    return this.approvals.get(bindingRef);
  }

  /** Plain, order-stable view of the synthetic resources and approvals for before/after comparison. */
  snapshot(): SyntheticEndpointSnapshot {
    const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : a > b ? 1 : 0);
    return {
      entries: [...this.entries.entries()].sort(byKey).map(([k, v]) => [k, structuredClone(v)]),
      approvals: [...this.approvals.entries()].sort(byKey).map(([k, v]) => [k, structuredClone(v)]),
    };
  }

  private record(step: string, entryRef: string, allowed: boolean, reason?: string): void {
    this.calls.push({ step, entryRef, allowed, ...(reason ? { reason } : {}) });
  }
}

function denied(endpoint: SyntheticReferenceEndpoint, step: string, entryRef: string, message: string, code = ISSUE_CODES.SCOPE_DENIED): OperationResult {
  endpoint.record(step, entryRef, false, step);
  return { status: "blocked", data: null, issues: [makeIssue(code, SYNTHETIC_OPERATION, "after_check", message)] };
}

async function inspectHandler(ctx: OperationContext, endpoint: SyntheticReferenceEndpoint): Promise<OperationResult> {
  const input = ctx.request.input as { ref: string; purpose: string };
  const b = ctx.binding;
  // A. Fail closed on the trusted binding itself. Nothing about any entry or approval is revealed.
  if (!b) return denied(endpoint, "binding_missing", input.ref, "缺少可信宿主授权上下文，已拒绝核验");
  if (!bindingHasAction(b, SYNTHETIC_REQUIRED_ACTION)) return denied(endpoint, "action_denied", input.ref, "当前授权未显式包含本操作，已拒绝核验");
  if (b.expiresAt <= Date.now()) return denied(endpoint, "binding_expired", input.ref, "授权已过期，已拒绝核验");

  // B. The approval must exist in the controlled registry, anchored to THIS binding, and agree with it.
  //    Only the opaque bindingRef (resolved by the host broker) is used; input is never consulted here.
  const approval = endpoint.approvalFor(b.bindingRef);
  if (!approval) return denied(endpoint, "approval_missing", input.ref, "当前绑定没有对应的受控批准，已拒绝核验");
  if (approval.operation !== ctx.operation.name) return denied(endpoint, "operation_denied", input.ref, "批准不覆盖本次操作，已拒绝核验");
  if (approval.host !== b.host || approval.sessionId !== b.sessionId) return denied(endpoint, "subject_denied", input.ref, "当前主体不在该批准的范围内，已拒绝核验");
  if (approval.enterpriseRef !== b.enterpriseRef || approval.projectScope !== b.projectScope) return denied(endpoint, "scope_denied", input.ref, "当前批准的企业或项目范围与绑定不一致，已拒绝核验");
  if (approval.expiresAt <= Date.now()) return denied(endpoint, "approval_expired", input.ref, "批准已过期，已拒绝核验");

  // C. The request must equal the approved target and purpose. Any other target is refused before any
  //    lookup: it is neither reported missing nor echoed, whether or not it exists in the endpoint.
  if (input.ref !== approval.targetRef) return denied(endpoint, "target_denied", input.ref, "当前批准不覆盖该目标引用，已拒绝核验");
  if (input.purpose !== approval.purpose) return denied(endpoint, "purpose_denied", input.ref, "本次用途不在批准范围内，已拒绝核验");

  // D. Only now consult the controlled resource, for the approved target only.
  endpoint.lookups.push(approval.targetRef);
  const entry = endpoint.get(approval.targetRef);
  if (!entry || entry.status !== "active") return denied(endpoint, "reference_missing", approval.targetRef, "获准引用的原件缺失或已失效", ISSUE_CODES.REFERENCE_MISSING);
  if (entry.enterpriseRef !== approval.enterpriseRef || (approval.projectScope !== "*" && entry.projectScope !== approval.projectScope)) {
    return denied(endpoint, "target_scope_mismatch", approval.targetRef, "获准引用不在批准的企业或项目范围内，已拒绝核验");
  }

  endpoint.record("ok", entry.entryRef, true);
  return {
    status: "ok",
    data: {
      entryRef: entry.entryRef,
      owner: entry.owner,
      version: entry.version,
      limitations: [...entry.limitations, ...(entry.version === null ? ["原端版本未知"] : [])],
      enterpriseRef: entry.enterpriseRef,
      projectScope: entry.projectScope,
      inspectedAt: new Date().toISOString(),
      standIn: SYNTHETIC_MARK,
    },
    issues: [],
  };
}

/** Registers a test-only reference.inspect on a fresh registry. Never call this with createDefaultRegistry(). */
export function registerSyntheticReferenceInspect(registry: OperationRegistry, endpoint: SyntheticReferenceEndpoint): void {
  registry.register({
    name: SYNTHETIC_OPERATION,
    cli: ["reference", "inspect"],
    ownerSpec: "SFDE-07-TEST-STAND-IN",
    summary: "合成受控替身：仅测试用 reference.inspect（不随发行包分发，不构成真实能力）",
    inputSchema: {
      type: "object",
      required: ["ref", "purpose"],
      properties: {
        ref: { type: "string", minLength: 1 },
        purpose: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
    status: "implemented",
    readOnly: true,
    requiresBinding: true,
    idempotent: true,
    handler: (ctx) => inspectHandler(ctx, endpoint),
  });
}
