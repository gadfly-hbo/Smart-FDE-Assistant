import { randomBytes } from "node:crypto";
import { makeIssue, ISSUE_CODES } from "./errors.ts";
import type { OperationDefinition, RequestEnvelope, VerifiedBinding } from "./types.ts";

export interface BindingPolicy {
  bindingRef?: string;
  host: string;
  sessionId: string;
  projectScope: string;
  allowedRoots: string[];
  actions: string[];
  expiresAt: number;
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
    return (request: RequestEnvelope, operation: OperationDefinition): BindingResolution => {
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
      if (!actions.includes("*") && !actions.includes(requiredAction)) {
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

export function bindingDeniedIssue(scope: string): ReturnType<typeof makeIssue> {
  return makeIssue(
    ISSUE_CODES.SCOPE_DENIED,
    scope,
    "after_check",
    "缺少可信宿主授权上下文，或绑定已失效/被撤销，无法执行企业范围操作",
  );
}
