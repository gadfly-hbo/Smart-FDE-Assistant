import { randomBytes } from "node:crypto";
import { makeIssue, ISSUE_CODES } from "./errors.ts";
import type { OperationDefinition, RequestEnvelope, VerifiedBinding } from "./types.ts";

/**
 * SFDE-07 T03 (B03-1C-02-A/B1): each `reference.*` operation is granted only by its EXACT dedicated
 * action (`reference.inspect`, `reference.check`, `reference.verify`). Generic "read", workspace
 * read/write actions and the wildcard "*" never cover any of them; one action never covers another
 * reference operation. The approval itself lives in the dedicated reference approval
 * (ApprovalContextStore), not in a binding.
 */
export const REFERENCE_INSPECT_ACTION = "reference.inspect";
export const REFERENCE_CHECK_ACTION = "reference.check";
export const REFERENCE_VERIFY_ACTION = "reference.verify";
export const REFERENCE_OPERATIONS = [REFERENCE_CHECK_ACTION, REFERENCE_INSPECT_ACTION, REFERENCE_VERIFY_ACTION] as const;
export type ReferenceOperation = (typeof REFERENCE_OPERATIONS)[number];
const EXACT_ONLY_OPERATIONS = new Set<string>(REFERENCE_OPERATIONS);

export function isReferenceOperation(value: unknown): value is ReferenceOperation {
  return typeof value === "string" && EXACT_ONLY_OPERATIONS.has(value);
}

export interface BindingPolicy {
  bindingRef?: string;
  host: string;
  sessionId: string;
  projectScope: string;
  allowedRoots: string[];
  actions: string[];
  expiresAt: number;
  enterpriseRef?: string;
}

interface BindingEntry extends BindingPolicy {
  bindingRef: string;
  status: "active" | "expired" | "revoked";
}

export interface BindingResolution {
  required: boolean;
  verified: VerifiedBinding | null;
  denied: boolean;
  reason?: string;
}

export type HostBindingResolver = (
  request: RequestEnvelope,
  operation: OperationDefinition,
) => Promise<BindingResolution> | BindingResolution;

/**
 * Host-side in-memory authority store.
 *
 * Trust boundary (C04/SFDE-01): binding authority may only be supplied by a host-controlled
 * adapter/programmatic context that imports this module. Plain JSON, environment variables,
 * files, sockets, inherited descriptors, command-line arguments or historical sessions are
 * NOT authority sources. If a real host cannot provide such a trusted context, operations
 * that require binding must fail closed with SCOPE_DENIED.
 */
export class HostBindingBroker {
  private bindings = new Map<string, BindingEntry>();
  readonly audit: Array<{ bindingRef: string; operation: string; allowed: boolean; reason?: string }> = [];
  readonly hostKind: string | null;

  constructor(opts: { hostKind?: string } = {}) {
    this.hostKind = opts.hostKind ?? null;
  }

  addBinding(policy: BindingPolicy): string {
    const bindingRef = policy.bindingRef ?? `b_${randomBytes(12).toString("hex")}`;
    const status: BindingEntry["status"] = policy.expiresAt <= Date.now() ? "expired" : "active";
    this.bindings.set(bindingRef, { ...policy, bindingRef, status });
    return bindingRef;
  }

  expire(bindingRef: string): void {
    const b = this.bindings.get(bindingRef);
    if (b) b.status = "expired";
  }

  revoke(bindingRef: string): void {
    const b = this.bindings.get(bindingRef);
    if (b) b.status = "revoked";
  }

  getBindingStatus(bindingRef: string): string {
    const b = this.bindings.get(bindingRef);
    if (!b) return "missing";
    if (b.status === "active" && b.expiresAt <= Date.now()) return "expired";
    return b.status;
  }

  /**
   * Returns an in-process resolver for trusted host adapters/tests. It is intentionally not
   * connected to CLI env/stdin/fd channels; callers must already be trusted host-side code.
   */
  createResolver(opts: { requiredAction?: string } = {}): HostBindingResolver {
    const requiredAction = opts.requiredAction ?? "read";
    return this.createOperationResolver(() => requiredAction);
  }

  /** In-process resolver selecting the required binding action per operation (C04/SFDE-04). */
  createOperationResolver(actionForOperation: (operation: OperationDefinition) => string): HostBindingResolver {
    return (request: RequestEnvelope, operation: OperationDefinition): BindingResolution => {
      const requiredAction = actionForOperation(operation);
      const hasRef = typeof request.bindingRef === "string" && request.bindingRef.length > 0;
      if (!hasRef) {
        if (operation.requiresBinding) {
          this.audit.push({ bindingRef: "opaque", operation: operation.name, allowed: false, reason: "binding_missing" });
          return { required: true, verified: null, denied: true, reason: "binding_missing" };
        }
        return { required: false, verified: null, denied: false };
      }
      const entry = this.bindings.get(request.bindingRef!);
      const status = entry
        ? entry.status === "active" && entry.expiresAt <= Date.now()
          ? "expired"
          : entry.status
        : "missing";
      if (!entry || status !== "active") {
        this.audit.push({ bindingRef: request.bindingRef!, operation: operation.name, allowed: false, reason: status });
        return { required: operation.requiresBinding, verified: null, denied: true, reason: `binding_${status}` };
      }
      if (this.hostKind && entry.host !== this.hostKind) {
        this.audit.push({ bindingRef: request.bindingRef!, operation: operation.name, allowed: false, reason: "host_mismatch" });
        return { required: operation.requiresBinding, verified: null, denied: true, reason: "host_mismatch" };
      }
      const actions = entry.actions ?? [];
      const wildcardApplies = actions.includes("*") && !EXACT_ONLY_OPERATIONS.has(operation.name);
      if (!wildcardApplies && !actions.includes(requiredAction)) {
        this.audit.push({ bindingRef: request.bindingRef!, operation: operation.name, allowed: false, reason: "action_denied" });
        return { required: operation.requiresBinding, verified: null, denied: true, reason: "action_denied" };
      }
      this.audit.push({ bindingRef: request.bindingRef!, operation: operation.name, allowed: true });
      return {
        required: operation.requiresBinding,
        verified: {
          bindingRef: request.bindingRef!,
          host: entry.host,
          sessionId: entry.sessionId,
          projectScope: entry.projectScope,
          allowedRoots: [...entry.allowedRoots],
          actions: [...entry.actions],
          expiresAt: entry.expiresAt,
          enterpriseRef: entry.enterpriseRef,
        },
        denied: false,
      };
    };
  }
}

/**
 * Default CLI resolver: fails closed for any binding-dependent request because external CLI
 * invocations have no trusted host-controlled context. In-process host adapters inject a
 * resolver through runCliRequest/adapters rather than passing authority via JSON/env.
 */
export async function resolveRequestBinding(
  request: RequestEnvelope,
  operation: OperationDefinition,
  _env?: Record<string, string | undefined>,
): Promise<BindingResolution> {
  const hasRef = typeof request.bindingRef === "string" && request.bindingRef.length > 0;
  if (hasRef || operation.requiresBinding) {
    return {
      required: operation.requiresBinding,
      verified: null,
      denied: true,
      reason: "host_controlled_context_unavailable",
    };
  }
  return { required: false, verified: null, denied: false };
}

export function bindingHasAction(binding: VerifiedBinding, action: string): boolean {
  if (!binding) return false;
  const actions = Array.isArray(binding.actions) ? binding.actions : [];
  return actions.includes("*") || actions.includes(action);
}

/** Maps C04 operation to the action name expected in a host-controlled binding. */
export function requiredActionForOperation(operation: OperationDefinition): string {
  const name = operation?.name ?? "";
  if (isReferenceOperation(name)) return name;
  if (name === "workspace.inspect" || name === "workspace.doctor") return "workspace.read";
  if (name === "workspace.init") return "workspace.write";
  if (name === "workspace.backup") return "workspace.backup";
  if (name === "workspace.migrate") return "workspace.migrate";
  if (name === "workspace.restore") return "workspace.restore";
  if (name === "build.list" || name === "build.inspect" || name === "build.check") return "build.read";
  if (name === "build.init") return "build.write";
  if (name === "handoff.prepare") return "handoff.export";
  if (name === "handoff.inspect" || name === "handoff.verify") return "workspace.read";
  if (name === "handoff.restore") return "workspace.write";
  if (name.startsWith("task.") || name.startsWith("artifact.") || name.startsWith("object.")) {
    return name.endsWith(".find") ? "workspace.read" : "workspace.write";
  }
  if (name === "relation.add" || name === "revision.record") return "workspace.write";
  if (name === "trace.show" || name === "impact.show") return "workspace.read";
  return "read";
}

export function bindingDeniedIssue(scope: string): ReturnType<typeof makeIssue> {
  return makeIssue(
    ISSUE_CODES.SCOPE_DENIED,
    scope,
    "after_check",
    "缺少可信宿主授权上下文，或绑定已失效/被撤销，无法执行企业范围操作",
  );
}
