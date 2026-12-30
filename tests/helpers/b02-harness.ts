// B02 L1 test harness: in-process trusted HostBindingBroker (test-controlled substitute authority; not shipped).
import { createDefaultRegistry } from "../../tools/src/operations/c04-ops.ts";
import { runCliRequest } from "../../tools/src/core/contract.ts";
import { HostBindingBroker, requiredActionForOperation, type BindingPolicy } from "../../tools/src/core/binding.ts";
import type { ResponseEnvelope } from "../../tools/src/core/types.ts";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(fileURLToPath(import.meta.url), "../../..");

export interface PolicyInput {
  enterpriseRef?: string;
  projectScope?: string;
  allowedRoots: string[];
  actions?: string[];
  expiresAt?: number;
  host?: string;
  sessionId?: string;
  bindingRef?: string;
}

export function makeBroker() {
  return new HostBindingBroker({ hostKind: "qoder" });
}

export function addPolicy(broker: HostBindingBroker, p: PolicyInput): string {
  const policy: BindingPolicy = {
    bindingRef: p.bindingRef,
    host: p.host ?? "qoder",
    sessionId: p.sessionId ?? "test-session-1",
    projectScope: p.projectScope ?? "*",
    allowedRoots: p.allowedRoots,
    actions: p.actions ?? ["*"],
    expiresAt: p.expiresAt ?? Date.now() + 3600_000,
    enterpriseRef: p.enterpriseRef,
  };
  return broker.addBinding(policy);
}

export interface RunOpts {
  bindingRef?: string;
  operationKey?: string;
  expectedRevision?: number;
  bindingRefEnvelope?: string;
  hostContext?: Record<string, unknown>;
  registry?: ReturnType<typeof createDefaultRegistry>;
  packageRoot?: string;
}

export async function runOp(group: string, action: string, input: Record<string, unknown>, broker: HostBindingBroker | null, opts: RunOpts = {}) {
  const registry = opts.registry ?? createDefaultRegistry(repoRoot);
  const resolver = broker ? broker.createOperationResolver(requiredActionForOperation) : undefined;
  const envelope: Record<string, unknown> = { contractVersion: 1, requestId: `req-${Math.random().toString(36).slice(2, 10)}`, input };
  if (opts.bindingRef !== undefined) envelope.bindingRef = opts.bindingRef;
  else if (opts.bindingRefEnvelope !== undefined) envelope.bindingRef = opts.bindingRefEnvelope;
  if (opts.operationKey !== undefined) envelope.operationKey = opts.operationKey;
  if (opts.expectedRevision !== undefined) envelope.expectedRevision = opts.expectedRevision;
  const outcome = await runCliRequest({
    registry, argv: [group, action], rawInput: JSON.stringify(envelope),
    packageRoot: opts.packageRoot ?? repoRoot, bindingResolver: resolver, hostContext: opts.hostContext,
  });
  return { outcome, response: outcome.response as ResponseEnvelope<any>, status: outcome.response.status, data: (outcome.response as any).data, issues: outcome.response.issues, exitCode: outcome.exitCode };
}

export async function runNamed(opName: string, input: Record<string, unknown>, broker: HostBindingBroker | null, opts: RunOpts = {}) {
  const [group, action] = opName.split(".");
  return runOp(group, action, input, broker, opts);
}

export function okData<T = any>(r: { status: string; data: T; response: any }): T {
  if (r.status !== "ok") throw new Error(`expected ok but got ${r.status}: ${JSON.stringify(r.response)}`);
  return r.data;
}
