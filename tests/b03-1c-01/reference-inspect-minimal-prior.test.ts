// B03-1C-01 · SFDE-07A minimal prior for one synthetic reference: reference.inspect only.
// Engineering-layer proof (L1) in a test stand-in. Host (Qoder), real approval channel and real
// endpoint behaviour remain NOT_PROVED. Since B03-1C-02-A the production reference.inspect is
// implemented behind a dedicated trusted approval (see tests/b03-1c-02); this file keeps the 07A
// stand-in properties and the "current state" assertions below were updated to that state.
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { OperationRegistry } from "../../tools/src/core/registry.ts";
import { runCliRequest } from "../../tools/src/core/contract.ts";
import { HostBindingBroker, requiredActionForOperation, type BindingPolicy } from "../../tools/src/core/binding.ts";
import { createDefaultRegistry } from "../../tools/src/operations/c04-ops.ts";
import { GRANT_PRESET_SPECS } from "../../tools/src/approval/context.ts";
import { MCP_OPERATION_SPECS, findMcpOperationSpec } from "../../tools/src/mcp/tool-adapter.ts";
import {
  SyntheticReferenceEndpoint,
  registerSyntheticReferenceInspect,
  SYNTHETIC_MARK,
  SYNTHETIC_OPERATION,
  SYNTHETIC_REQUIRED_ACTION,
  type SyntheticApprovalInput,
  type SyntheticCallRecord,
} from "./synthetic-reference-endpoint.ts";
import { ensureMinimalPackage, qoderPkgRoot } from "./ensure-package.ts";
import { makeRequest, qoderCliEntry, repoRoot, runSfdeJson } from "../helpers/util.ts";

ensureMinimalPackage();

const SUBJECT = { host: "qoder", sessionId: "synth-session-1" };
const OTHER_SUBJECT = { host: "qoder", sessionId: "synth-session-2" };
/** The one reference the minimal prior approves. */
const TARGET = {
  entryRef: "synth-ref-001",
  owner: "synth-owner-会员运营组",
  locator: "synth-endpoint://internal/queries/0001",
  enterpriseRef: "ent-synth-alpha",
  projectScope: "proj-synth-01",
  purpose: "verify-reuse",
};
/** A second resource in the same enterprise/project. It exists, but no approval ever names it. */
const OTHER_TARGET = {
  entryRef: "synth-ref-002",
  owner: "synth-owner-财务组",
  locator: "synth-endpoint://internal/queries/0002",
  version: "v9",
};
const OTHER_ENTERPRISE = "ent-synth-beta";
const OTHER_PROJECT = "proj-synth-99";
const WRONG_PURPOSE = "export-detail-list";
/** Sensitive business values that must never appear in any denied response. */
const RESTRICTED = [TARGET.owner, TARGET.locator, OTHER_TARGET.owner, OTHER_TARGET.locator, OTHER_TARGET.version, "v3", "v4", OTHER_ENTERPRISE, OTHER_PROJECT];

function makeEndpoint(version: string | null = "v3"): SyntheticReferenceEndpoint {
  const ep = new SyntheticReferenceEndpoint();
  ep.add({
    entryRef: TARGET.entryRef,
    owner: TARGET.owner,
    version,
    enterpriseRef: TARGET.enterpriseRef,
    projectScope: TARGET.projectScope,
    limitations: ["合成教学替身，不是企业原端"],
    status: "active",
    restrictedLocator: TARGET.locator,
  });
  ep.add({
    entryRef: OTHER_TARGET.entryRef,
    owner: OTHER_TARGET.owner,
    version: OTHER_TARGET.version,
    enterpriseRef: TARGET.enterpriseRef,
    projectScope: TARGET.projectScope,
    limitations: ["合成教学替身，不是企业原端"],
    status: "active",
    restrictedLocator: OTHER_TARGET.locator,
  });
  return ep;
}

function makeRegistry(ep: SyntheticReferenceEndpoint): OperationRegistry {
  const reg = new OperationRegistry();
  registerSyntheticReferenceInspect(reg, ep);
  return reg;
}

/**
 * 07A test-layer action mapping: the binding must name the specific operation. Production
 * requiredActionForOperation(reference.*) is still the default "read" (asserted below); that
 * default cannot express "this operation, this target, this purpose", so the stand-in models
 * the explicit per-operation approval through the broker's own createOperationResolver hook.
 */
function makeResolver(broker: HostBindingBroker) {
  return broker.createOperationResolver((op) => (op.name === SYNTHETIC_OPERATION ? SYNTHETIC_REQUIRED_ACTION : requiredActionForOperation(op)));
}

interface Approved {
  bindingRef: string;
  approval: SyntheticApprovalInput;
}

/**
 * One trusted approval = host binding (subject, enterprise, project, specific action, expiry)
 * + controlled approval record anchored to that bindingRef (same subject/scope/expiry plus
 * operation, ONE target, purpose). `over` shapes the approval record, `bindingOver` the binding;
 * they default to the same values so that a mismatch is always an explicit negative case.
 */
function approve(broker: HostBindingBroker, ep: SyntheticReferenceEndpoint, over: Partial<SyntheticApprovalInput> = {}, bindingOver: Partial<BindingPolicy> = {}): Approved {
  const base = {
    host: SUBJECT.host,
    sessionId: SUBJECT.sessionId,
    enterpriseRef: TARGET.enterpriseRef,
    projectScope: TARGET.projectScope,
    operation: SYNTHETIC_OPERATION,
    targetRef: TARGET.entryRef,
    purpose: TARGET.purpose,
    expiresAt: Date.now() + 60_000,
    ...over,
  };
  const bindingRef = broker.addBinding({
    host: base.host,
    sessionId: base.sessionId,
    projectScope: base.projectScope,
    allowedRoots: [],
    actions: [SYNTHETIC_REQUIRED_ACTION],
    expiresAt: base.expiresAt,
    enterpriseRef: base.enterpriseRef,
    ...bindingOver,
  });
  const approval = ep.approve({ ...base, bindingRef });
  return { bindingRef, approval };
}

interface RunOut {
  requestId: string;
  status: string;
  exitCode: number;
  data: unknown;
  issues: Array<{ code: string; message: string }>;
  parsed: unknown;
  raw: string;
}

interface Call {
  out: RunOut;
  /** Broker audit records added by this call (exactly one per resolved call). */
  audit: Array<{ bindingRef: string; operation: string; allowed: boolean; reason?: string }>;
  /** Handler-level records added by this call (zero when the broker denied first). */
  handler: SyntheticCallRecord[];
  /** Controlled lookups added by this call (only possible after a full approval match). */
  lookups: string[];
}

let requestSeq = 0;
/** Deterministic request ids: the raw-response leak check below must never be tripped by the id itself. */
function nextRequestId(): string {
  requestSeq += 1;
  return `req-07A-${String(requestSeq).padStart(3, "0")}`;
}

/** Order-stable canonical JSON so that before/after comparison is exact. */
function canonical(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(sort(value));
}

/** Synthetic resources and approvals the call touches: versions, status, owners, locators, approvals. */
function resourceState(ep: SyntheticReferenceEndpoint): string {
  return canonical(ep.snapshot());
}

/** Content-hash view of the root the call actually receives as packageRoot. */
function fsSnapshot(dir: string): string {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string): void => {
    for (const name of readdirSync(d).sort()) {
      const abs = join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      if (statSync(abs).isDirectory()) {
        out[`${r}/`] = "dir";
        walk(abs, r);
      } else {
        out[r] = createHash("sha256").update(readFileSync(abs)).digest("hex");
      }
    }
  };
  walk(dir, "");
  return canonical(out);
}

/**
 * Runs one reference.inspect call through the real contract path with the given trusted resolver
 * and `callRoot` as the package root the call receives. Before/after comparison is attached to
 * every call: the synthetic resources, business state and approvals must be unchanged, and the
 * root handed to the call must not receive any write. The only permitted side effects are the
 * broker audit and the handler-level call record, returned for exact inspection.
 */
async function call(
  label: string,
  reg: OperationRegistry,
  ep: SyntheticReferenceEndpoint,
  broker: HostBindingBroker | null,
  callRoot: string,
  input: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Promise<Call> {
  const auditFrom = broker?.audit.length ?? 0;
  const handlerFrom = ep.calls.length;
  const lookupFrom = ep.lookups.length;
  const resourcesBefore = resourceState(ep);
  const fsBefore = fsSnapshot(callRoot);
  const requestId = nextRequestId();
  const envelope = { contractVersion: 1, requestId, input, ...extra };
  const out = await runCliRequest({
    registry: reg,
    argv: ["reference", "inspect"],
    rawInput: JSON.stringify(envelope),
    packageRoot: callRoot,
    ...(broker ? { bindingResolver: makeResolver(broker) } : {}),
  });
  assert.equal(resourceState(ep), resourcesBefore, `${label}: synthetic resources, business state and approvals unchanged by the call`);
  assert.equal(fsSnapshot(callRoot), fsBefore, `${label}: no write in the root the call received`);
  const r = out.response as { requestId: string | null; status: string; data: unknown; issues: Array<{ code: string; message: string }> };
  return {
    out: { requestId, status: r.status, exitCode: out.exitCode, data: r.data, issues: r.issues, parsed: r, raw: out.stdout },
    audit: broker ? broker.audit.slice(auditFrom) : [],
    handler: ep.calls.slice(handlerFrom),
    lookups: ep.lookups.slice(lookupFrom),
  };
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value as Record<string, unknown>)) collectStrings(v, out);
  return out;
}

/** Structured check: every string in the parsed response (envelope, data, issues, evidenceRefs). */
function findRestricted(parsed: unknown): string[] {
  const hits = new Set<string>();
  for (const s of collectStrings(parsed)) for (const r of RESTRICTED) if (s.includes(r)) hits.add(r);
  return [...hits].sort();
}

function assertNoRestrictedDetails(out: RunOut, label: string, code = "SCOPE_DENIED"): void {
  assert.equal(out.status, "blocked", `${label}: blocked`);
  assert.equal(out.exitCode, 3, `${label}: exit 3`);
  assert.equal(out.data, null, `${label}: data null`);
  assert.equal(out.issues.length, 1, `${label}: one issue`);
  assert.equal(out.issues[0].code, code, `${label}: issue code`);
  assert.deepEqual(findRestricted(out.parsed), [], `${label}: no restricted business value in any response field`);
  for (const s of RESTRICTED) assert.equal(out.raw.includes(s), false, `${label}: raw response must not contain "${s}"`);
  assert.equal(out.raw.includes(SYNTHETIC_MARK), false, `${label}: no stand-in ok payload on denial`);
  assert.equal((out.parsed as { requestId: string | null }).requestId, out.requestId, `${label}: requestId echoed unchanged`);
}

interface DenialExpectation {
  /** Broker audit reason when the broker itself denied. */
  auditReason?: string;
  /** Handler step when the broker passed and the handler denied. */
  handlerStep?: string;
  /** bindingRef the audit record must name. */
  auditBindingRef?: string;
  code?: string;
  /** Controlled lookups are only expected for the approved target. */
  lookups?: string[];
}

function assertDenied(c: Call, label: string, expect: DenialExpectation): void {
  assert.equal(c.audit.length, 1, `${label}: exactly one distinguishable broker audit record`);
  assert.equal(c.audit[0].operation, SYNTHETIC_OPERATION, `${label}: audit names the operation`);
  if (expect.auditBindingRef !== undefined) assert.equal(c.audit[0].bindingRef, expect.auditBindingRef, `${label}: audit names the binding`);
  if (expect.handlerStep) {
    assert.equal(c.audit[0].allowed, true, `${label}: binding itself passed the broker`);
    assert.equal(c.handler.length, 1, `${label}: handler reached once`);
    assert.equal(c.handler[0].step, expect.handlerStep, `${label}: handler denial step`);
    assert.equal(c.handler[0].allowed, false, `${label}: handler recorded denial`);
  } else {
    assert.equal(c.audit[0].allowed, false, `${label}: audit records denial`);
    assert.equal(c.audit[0].reason, expect.auditReason, `${label}: audit reason`);
    assert.equal(c.handler.length, 0, `${label}: handler never reached`);
  }
  assert.deepEqual(c.lookups, expect.lookups ?? [], `${label}: controlled lookups`);
  assertNoRestrictedDetails(c.out, label, expect.code);
}

function existsInPackage(rel: string): boolean {
  try {
    statSync(join(qoderPkgRoot, rel));
    return true;
  } catch {
    return false;
  }
}

test("07A 现行状态（07B 后）：reference.inspect 已实现但普通 CLI 无绑定一律 SCOPE_DENIED；check/verify 仍声明未实现；预设不含引用操作，MCP 默认关闭不暴露引用工具", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "sfde-b03-1c-01-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const before = fsSnapshot(cwd);
  const reg = createDefaultRegistry(repoRoot);
  const ops = reg.list();
  assert.equal(ops.length, 32, "C04 still declares 32 operations");
  assert.equal(ops.filter((o) => o.status === "implemented").length, 30, "30 implemented after 07B (reference.inspect)");
  for (const name of ["reference.check", "reference.verify"]) {
    const op = reg.getByName(name)!;
    assert.equal(op.status, "not_implemented", `${name} not_implemented`);
    assert.equal(op.requiresBinding, true, `${name} requiresBinding`);
  }
  const inspect = reg.getByName("reference.inspect")!;
  assert.equal(inspect.status, "implemented", "reference.inspect implemented (B03-1C-02-A)");
  assert.equal(inspect.requiresBinding, true, "reference.inspect requiresBinding");
  assert.equal(inspect.readOnly, true);
  // Production action mapping is now the dedicated action; the stand-in below uses the same name.
  assert.equal(requiredActionForOperation(inspect), SYNTHETIC_REQUIRED_ACTION, "production action mapping for reference.inspect is the dedicated action");
  assert.equal(requiredActionForOperation(reg.getByName("reference.check")!), "read", "check/verify mapping untouched while not implemented");

  // Plain production CLI: implemented but no trusted binding -> SCOPE_DENIED (no path self-grants); check stays CAPABILITY_NOT_AVAILABLE.
  const plain = runSfdeJson(qoderCliEntry, "reference", "inspect", makeRequest("cli-1", { ref: TARGET.entryRef, purpose: TARGET.purpose }), { cwd });
  assert.equal(plain.exitCode, 3, "production CLI exit 3");
  assert.equal(plain.parsed.status, "blocked");
  assert.equal(plain.parsed.issues[0].code, "SCOPE_DENIED", "implemented operation without trusted binding fails closed");
  assert.equal(plain.parsed.data, null);
  const forgedTop = runSfdeJson(qoderCliEntry, "reference", "inspect", makeRequest("cli-2", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: "forged-by-user" }), { cwd });
  assert.equal(forgedTop.parsed.issues[0].code, "SCOPE_DENIED", "user-supplied top-level bindingRef does not turn into authority");
  const forgedInput = runSfdeJson(qoderCliEntry, "reference", "inspect", makeRequest("cli-3", { ref: TARGET.entryRef, purpose: TARGET.purpose, bindingRef: "forged-by-user" }), { cwd });
  assert.equal(forgedInput.parsed.issues[0].code, "INVALID_INPUT", "bindingRef inside input is rejected at envelope parse");
  const check = runSfdeJson(qoderCliEntry, "reference", "check", makeRequest("cli-4", { references: [] }), { cwd });
  assert.equal(check.parsed.issues[0].code, "CAPABILITY_NOT_AVAILABLE", "reference.check still declared-not-implemented, not a permission claim");
  assert.equal(fsSnapshot(cwd), before, "production CLI calls wrote nothing to their working directory");

  // Existing presets do not expand: no reference.* operation and no bare "read" action in any preset.
  for (const [name, spec] of Object.entries(GRANT_PRESET_SPECS)) {
    assert.equal(spec.approvedOperations.some((o) => o.startsWith("reference.")), false, `preset ${name} has no reference.* operation`);
    assert.equal(spec.actions.includes("read"), false, `preset ${name} has no bare read action`);
    assert.equal(spec.actions.includes(SYNTHETIC_REQUIRED_ACTION), false, `preset ${name} has no reference.inspect action`);
  }
  assert.equal(MCP_OPERATION_SPECS.filter((s) => s.category !== "reference_inspect").length, 12, "12 workspace MCP operations unchanged");
  assert.deepEqual(MCP_OPERATION_SPECS.filter((s) => s.mcpName.startsWith("reference_")).map((s) => [s.mcpName, s.category, s.requiredAction]), [["reference_inspect", "reference_inspect", SYNTHETIC_REQUIRED_ACTION]], "exactly one reference_* MCP tool with the dedicated action");
  assert.equal(findMcpOperationSpec("reference_inspect")?.category, "reference_inspect");
  for (const [name, spec] of Object.entries(GRANT_PRESET_SPECS)) {
    assert.equal(spec.approvedOperations.includes("reference.inspect"), false, `preset ${name} never carries reference.inspect`);
  }
  assert.equal(readFileSync(join(repoRoot, "distribution/allowlist.json"), "utf8").includes("b03-1c-01"), false, "stand-in never ships");
  assert.equal(existsInPackage("tests/b03-1c-01"), false, "stand-in never reaches the package");
});

test("07A 最小先验：未批准→获准读版本→撤回拒绝→新批准读新版本→旧批准仍失效（合成替身，仅工程层）", async (t) => {
  // The root the call actually receives; the stand-in's synthetic resources live in the endpoint object.
  const callRoot = mkdtempSync(join(tmpdir(), "sfde-b03-1c-01-root-"));
  t.after(() => rmSync(callRoot, { recursive: true, force: true }));
  writeFileSync(join(callRoot, "package-marker.txt"), "synthetic package root handed to reference.inspect\n");
  const fsBefore = fsSnapshot(callRoot);

  const ep = makeEndpoint("v3");
  const reg = makeRegistry(ep);
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const issued: string[] = [];
  const evidence: Array<{ step: string; status: string; code: string; version?: string | null; bindingRef?: string }> = [];
  const run = (label: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => call(label, reg, ep, broker, callRoot, input, extra);

  // 1. 未批准：无绑定、伪造绑定、输入内绑定、权限字段 —— 全部拒绝，处理器未被调用，无受限详情。
  const noBinding = await run("no-binding", { ref: TARGET.entryRef, purpose: TARGET.purpose });
  assertDenied(noBinding, "no-binding", { auditReason: "binding_missing", auditBindingRef: "opaque" });
  const unknownRef = await run("unknown-binding", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: "never-issued" });
  assertDenied(unknownRef, "unknown-binding", { auditReason: "missing", auditBindingRef: "never-issued" });
  const inInput = await run("binding-in-input", { ref: TARGET.entryRef, purpose: TARGET.purpose, bindingRef: "x" }, { bindingRef: "never-issued" });
  assert.equal(inInput.out.issues[0].code, "INVALID_INPUT", "input.bindingRef rejected");
  assert.equal(inInput.audit.length, 0, "envelope rejected before any binding resolution");
  const powerFields = await run("power-fields", { ref: TARGET.entryRef, purpose: TARGET.purpose, enterpriseRef: TARGET.enterpriseRef, actions: ["*"], expiresAt: 9999999999999 }, { bindingRef: "never-issued" });
  assert.equal(powerFields.out.issues[0].code, "INVALID_INPUT", "enterprise/actions/expiresAt are not accepted as user parameters");
  assert.equal(powerFields.audit.length, 0, "envelope rejected before any binding resolution");
  // Self-reported approval facts in input are rejected by the schema: approval lives in test-side state only.
  const selfReported = await run("self-reported", { ref: TARGET.entryRef, purpose: TARGET.purpose, approvalId: "synth-approval-1", targetRef: TARGET.entryRef, operation: SYNTHETIC_OPERATION }, { bindingRef: "never-issued" });
  assert.equal(selfReported.out.issues[0].code, "INVALID_INPUT", "approval fields inside input rejected");

  // Generic "read", workspace preset actions or another reference operation never grant reference.inspect,
  // even with an approval record attached to the binding.
  for (const actions of [["read"], ["workspace.read", "workspace.write"], ["reference.check"]]) {
    const generic = approve(broker, ep, {}, { actions });
    issued.push(generic.bindingRef);
    const c = await run(`generic-action-${actions.join("+")}`, { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: generic.bindingRef });
    assertDenied(c, `generic-action-${actions.join("+")}`, { auditReason: "action_denied", auditBindingRef: generic.bindingRef });
  }
  // A valid binding with the specific action but no approval record in the controlled registry: denied by the handler.
  const bareBinding = broker.addBinding({ host: SUBJECT.host, sessionId: SUBJECT.sessionId, projectScope: TARGET.projectScope, allowedRoots: [], actions: [SYNTHETIC_REQUIRED_ACTION], expiresAt: Date.now() + 60_000, enterpriseRef: TARGET.enterpriseRef });
  issued.push(bareBinding);
  const noApproval = await run("no-approval-record", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: bareBinding });
  assertDenied(noApproval, "no-approval-record", { handlerStep: "approval_missing", auditBindingRef: bareBinding });
  assert.equal(ep.lookups.length, 0, "nothing reached the controlled lookup while unapproved");
  evidence.push({ step: "unapproved", status: "blocked", code: "SCOPE_DENIED" });

  // 2. 获准读版本：主体、企业、项目、唯一目标、具体操作、用途、时效全部匹配才返回原端版本。
  const approved = approve(broker, ep);
  issued.push(approved.bindingRef);
  const ok = await run("approved", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: approved.bindingRef });
  assert.equal(ok.out.status, "ok", `approved inspect ok: ${ok.out.raw}`);
  assert.equal(ok.out.exitCode, 0);
  const d = ok.out.data as { entryRef: string; owner: string; version: string; limitations: string[]; standIn: string };
  assert.equal(d.entryRef, TARGET.entryRef);
  assert.equal(d.owner, TARGET.owner);
  assert.equal(d.version, "v3", "version read from synthetic endpoint under approval");
  assert.equal(d.standIn, SYNTHETIC_MARK, "result is explicitly marked as a stand-in");
  assert.equal(ok.audit.length, 1);
  assert.equal(ok.audit[0].allowed, true, "broker audit records the allowed call");
  assert.equal(ok.audit[0].bindingRef, approved.bindingRef);
  assert.deepEqual(ok.handler.map((h) => [h.step, h.allowed]), [["ok", true]]);
  assert.deepEqual(ok.lookups, [TARGET.entryRef], "only the approved target was looked up");
  evidence.push({ step: "approved", status: "ok", code: "ok", version: d.version, bindingRef: approved.bindingRef });

  // 错目标：同企业、同项目、确实存在的另一资源，未经批准 —— 不报缺失、不回显、不查原端。
  const otherTarget = await run("other-target-exists", { ref: OTHER_TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: approved.bindingRef });
  assertDenied(otherTarget, "other-target-exists", { handlerStep: "target_denied", auditBindingRef: approved.bindingRef });
  const unknownTarget = await run("other-target-missing", { ref: "synth-ref-does-not-exist", purpose: TARGET.purpose }, { bindingRef: approved.bindingRef });
  assertDenied(unknownTarget, "other-target-missing", { handlerStep: "target_denied", auditBindingRef: approved.bindingRef });
  // 错用途
  const wrongPurpose = await run("purpose", { ref: TARGET.entryRef, purpose: WRONG_PURPOSE }, { bindingRef: approved.bindingRef });
  assertDenied(wrongPurpose, "purpose", { handlerStep: "purpose_denied", auditBindingRef: approved.bindingRef });
  // 错主体：另一主体自己拿到含具体操作的绑定，但登记表里没有以它为锚的批准。
  const otherSubjectBinding = broker.addBinding({ host: OTHER_SUBJECT.host, sessionId: OTHER_SUBJECT.sessionId, projectScope: TARGET.projectScope, allowedRoots: [], actions: [SYNTHETIC_REQUIRED_ACTION], expiresAt: Date.now() + 60_000, enterpriseRef: TARGET.enterpriseRef });
  issued.push(otherSubjectBinding);
  const otherSubject = await run("other-subject", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: otherSubjectBinding });
  assertDenied(otherSubject, "other-subject", { handlerStep: "approval_missing", auditBindingRef: otherSubjectBinding });
  // 错主体：登记表的批准主体与可信绑定的主体不一致。
  const subjectMismatch = approve(broker, ep, { sessionId: OTHER_SUBJECT.sessionId }, { sessionId: SUBJECT.sessionId });
  issued.push(subjectMismatch.bindingRef);
  const subjectDenied = await run("subject-mismatch", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: subjectMismatch.bindingRef });
  assertDenied(subjectDenied, "subject-mismatch", { handlerStep: "subject_denied", auditBindingRef: subjectMismatch.bindingRef });
  // 错企业：另一企业的完整批准指向本企业资源。
  const otherEnterprise = approve(broker, ep, { enterpriseRef: OTHER_ENTERPRISE });
  issued.push(otherEnterprise.bindingRef);
  const enterpriseDenied = await run("other-enterprise", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: otherEnterprise.bindingRef });
  assertDenied(enterpriseDenied, "other-enterprise", { handlerStep: "target_scope_mismatch", auditBindingRef: otherEnterprise.bindingRef, lookups: [TARGET.entryRef] });
  // 错企业：绑定企业与批准企业不一致。
  const enterpriseMismatch = approve(broker, ep, {}, { enterpriseRef: OTHER_ENTERPRISE });
  issued.push(enterpriseMismatch.bindingRef);
  const scopeDenied = await run("enterprise-mismatch", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: enterpriseMismatch.bindingRef });
  assertDenied(scopeDenied, "enterprise-mismatch", { handlerStep: "scope_denied", auditBindingRef: enterpriseMismatch.bindingRef });
  // 错项目
  const otherProject = approve(broker, ep, { projectScope: OTHER_PROJECT });
  issued.push(otherProject.bindingRef);
  const projectDenied = await run("other-project", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: otherProject.bindingRef });
  assertDenied(projectDenied, "other-project", { handlerStep: "target_scope_mismatch", auditBindingRef: otherProject.bindingRef, lookups: [TARGET.entryRef] });
  // 错操作：绑定含具体动作，但批准记录写的是另一操作。
  const otherOperation = approve(broker, ep, { operation: "reference.check" });
  issued.push(otherOperation.bindingRef);
  const operationDenied = await run("other-operation", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: otherOperation.bindingRef });
  assertDenied(operationDenied, "other-operation", { handlerStep: "operation_denied", auditBindingRef: otherOperation.bindingRef });
  // 时效：绑定过期（宿主侧）与批准过期（受控侧，绑定仍有效）分别拒绝。
  const expiring = approve(broker, ep);
  issued.push(expiring.bindingRef);
  broker.expire(expiring.bindingRef);
  const expired = await run("expired-binding", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: expiring.bindingRef });
  assertDenied(expired, "expired-binding", { auditReason: "expired", auditBindingRef: expiring.bindingRef });
  const approvalExpired = approve(broker, ep, { expiresAt: Date.now() - 1_000 }, { expiresAt: Date.now() + 60_000 });
  issued.push(approvalExpired.bindingRef);
  const approvalExpiredCall = await run("expired-approval", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: approvalExpired.bindingRef });
  assertDenied(approvalExpiredCall, "expired-approval", { handlerStep: "approval_expired", auditBindingRef: approvalExpired.bindingRef });
  for (const r of issued) broker.revoke(r);
  assert.equal(ep.calls.filter((c) => c.allowed).length, 1, "only the fully approved call reached ok");
  assert.equal(new Set(ep.lookups).size, 1, "only the approved target ever reached the controlled lookup");
  assert.equal(ep.lookups[0], TARGET.entryRef);

  // 3. 撤回后拒绝：宿主撤回绑定→拒绝；受控侧撤回批准（绑定仍有效）→拒绝；原端撤回资源→只报缺失。
  const afterRevoke = await run("revoked-binding", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: approved.bindingRef });
  assertDenied(afterRevoke, "revoked-binding", { auditReason: "revoked", auditBindingRef: approved.bindingRef });
  assert.equal(broker.getBindingStatus(approved.bindingRef), "revoked");
  evidence.push({ step: "revoked", status: "blocked", code: "SCOPE_DENIED", bindingRef: approved.bindingRef });
  const second = approve(broker, ep);
  issued.push(second.bindingRef);
  assert.equal(ep.withdrawApproval(second.bindingRef), true, "controlled side withdrew the approval while the binding stays active");
  const afterWithdraw = await run("withdrawn-approval", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: second.bindingRef });
  assertDenied(afterWithdraw, "withdrawn-approval", { handlerStep: "approval_missing", auditBindingRef: second.bindingRef });
  assert.equal(broker.getBindingStatus(second.bindingRef), "active", "host binding is still active: the refusal comes from the approval registry");
  const third = approve(broker, ep);
  issued.push(third.bindingRef);
  ep.revoke(TARGET.entryRef);
  const revokedEnd = await run("revoked-endpoint", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: third.bindingRef });
  assertDenied(revokedEnd, "revoked-endpoint", { handlerStep: "reference_missing", auditBindingRef: third.bindingRef, code: "REFERENCE_MISSING", lookups: [TARGET.entryRef] });

  // 4. 新批准重新核验：原端版本已变为 v4，旧 v3 证据保留但不冒充当前；旧批准仍失效。
  const fresh = approve(broker, ep);
  issued.push(fresh.bindingRef);
  assert.notEqual(fresh.bindingRef, approved.bindingRef, "new approval is a new binding");
  ep.add({ ...ep.get(TARGET.entryRef)!, status: "active", version: "v4" });
  const oldAgain = await run("old-approval-stays-invalid", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: approved.bindingRef });
  assertDenied(oldAgain, "old-approval-stays-invalid", { auditReason: "revoked", auditBindingRef: approved.bindingRef });
  const reverified = await run("re-approved", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: fresh.bindingRef });
  assert.equal(reverified.out.status, "ok", `re-verify ok: ${reverified.out.raw}`);
  assert.equal((reverified.out.data as { version: string }).version, "v4", "re-verification reads the current endpoint version, not the stale v3");
  evidence.push({ step: "re-approved", status: "ok", code: "ok", version: "v4", bindingRef: fresh.bindingRef });
  assert.deepEqual(evidence.map((e) => [e.step, e.status, e.code, e.version ?? null]), [
    ["unapproved", "blocked", "SCOPE_DENIED", null],
    ["approved", "ok", "ok", "v3"],
    ["revoked", "blocked", "SCOPE_DENIED", null],
    ["re-approved", "ok", "ok", "v4"],
  ]);
  // 已批准目标确实缺失：批准指向的原件不在原端，才报 REFERENCE_MISSING，仍无受限详情。
  const gone = approve(broker, ep, { targetRef: "synth-ref-gone" });
  issued.push(gone.bindingRef);
  const missingApproved = await run("approved-target-missing", { ref: "synth-ref-gone", purpose: TARGET.purpose }, { bindingRef: gone.bindingRef });
  assertDenied(missingApproved, "approved-target-missing", { handlerStep: "reference_missing", auditBindingRef: gone.bindingRef, code: "REFERENCE_MISSING", lookups: ["synth-ref-gone"] });

  // 5. 版本未知必须明确，不得推定一致。
  const unknownVersion = approve(broker, ep);
  issued.push(unknownVersion.bindingRef);
  ep.setVersion(TARGET.entryRef, null);
  const unknownVersionCall = await run("unknown-version", { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: unknownVersion.bindingRef });
  const uv = unknownVersionCall.out.data as { version: string | null; limitations: string[] };
  assert.equal(uv.version, null, "unknown version is null");
  assert.ok(uv.limitations.includes("原端版本未知"), "unknown version stated in limitations");

  for (const r of issued) broker.revoke(r);
  assert.ok(issued.every((r) => broker.getBindingStatus(r) === "revoked"), "every binding issued in this test ends revoked");
  assert.equal(fsSnapshot(callRoot), fsBefore, "no unexpected write across the whole sequence");
  assert.equal(ep.approvalFor(second.bindingRef), undefined, "the withdrawn approval stays withdrawn; no call re-created it");
  assert.ok(ep.approvalFor(fresh.bindingRef), "an approval record is only ever changed by the test side");
});

test("07A 普通 CLI 不得靠用户参数自授：无可信宿主上下文时，自带 bindingRef 与权限字段均被拒绝", async (t) => {
  const callRoot = mkdtempSync(join(tmpdir(), "sfde-b03-1c-01-plain-"));
  t.after(() => rmSync(callRoot, { recursive: true, force: true }));
  const ep = makeEndpoint("v3");
  const reg = makeRegistry(ep);
  const initial = resourceState(ep);
  // No bindingResolver passed: this is the default plain-CLI path (resolveRequestBinding fails closed).
  const forged = await call("plain-cli-forged", reg, ep, null, callRoot, { ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: "user-supplied" });
  assert.equal(forged.out.issues[0].code, "SCOPE_DENIED", "plain CLI: user bindingRef -> SCOPE_DENIED");
  assertNoRestrictedDetails(forged.out, "plain-cli-forged");
  const none = await call("plain-cli-none", reg, ep, null, callRoot, { ref: TARGET.entryRef, purpose: TARGET.purpose });
  assert.equal(none.out.issues[0].code, "SCOPE_DENIED", "plain CLI: no binding -> SCOPE_DENIED");
  const fields = await call("plain-cli-fields", reg, ep, null, callRoot, { ref: TARGET.entryRef, purpose: TARGET.purpose, bindingRef: "x", enterpriseRef: TARGET.enterpriseRef, approvedOperations: ["reference.inspect"] });
  assert.equal(fields.out.issues[0].code, "INVALID_INPUT", "plain CLI: authority fields in input rejected");
  assert.equal(ep.calls.length, 0, "handler never reached from plain CLI");
  assert.equal(ep.lookups.length, 0, "nothing looked up from plain CLI");
  assert.equal(resourceState(ep), initial, "endpoint state untouched by plain CLI attempts");
});

test("07A 检查器自检：状态与目录快照能发现实际变动；泄露检测器能识别结构性与原文泄露，确定性 requestId 回显不误报", (t) => {
  const ep = makeEndpoint("v3");
  approve(new HostBindingBroker({ hostKind: "qoder" }), ep);
  const base = resourceState(ep);
  const mutate = (fn: (s: ReturnType<SyntheticReferenceEndpoint["snapshot"]>) => void): string => {
    const s = ep.snapshot();
    fn(s);
    return canonical(s);
  };
  assert.notEqual(mutate((s) => { s.entries[0][1].version = "vX"; }), base, "snapshot detects a version change");
  assert.notEqual(mutate((s) => { s.entries[0][1].status = "revoked"; }), base, "snapshot detects a status change");
  assert.notEqual(mutate((s) => { s.entries[0][1].restrictedLocator = "elsewhere"; }), base, "snapshot detects a restricted-field change");
  assert.notEqual(mutate((s) => { s.entries.push(["extra", s.entries[0][1]]); }), base, "snapshot detects an added resource");
  assert.notEqual(mutate((s) => { s.approvals = []; }), base, "snapshot detects a withdrawn approval");
  assert.notEqual(mutate((s) => { s.approvals[0][1].targetRef = "other"; }), base, "snapshot detects a widened approval");
  // Directory snapshot: a new file, a changed file and a deleted file are each detected.
  const dir = mkdtempSync(join(tmpdir(), "sfde-b03-1c-01-snap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "a.txt"), "a");
  writeFileSync(join(dir, "sub", "b.txt"), "b");
  const fsBase = fsSnapshot(dir);
  const copy = mkdtempSync(join(tmpdir(), "sfde-b03-1c-01-snapcopy-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(dir, copy, { recursive: true });
  assert.equal(fsSnapshot(copy), fsBase, "identical copy compares equal");
  writeFileSync(join(copy, "new.txt"), "n");
  assert.notEqual(fsSnapshot(copy), fsBase, "snapshot detects a new file");
  writeFileSync(join(copy, "sub", "b.txt"), "changed");
  assert.notEqual(fsSnapshot(copy), fsBase, "snapshot detects a changed file");
  rmSync(join(copy, "new.txt"));
  rmSync(join(copy, "a.txt"));
  assert.notEqual(fsSnapshot(copy), fsBase, "snapshot detects a deleted file");
  // Leak detector: a clean denied response passes; real leaks in any field are identified.
  const clean = { contractVersion: 1, requestId: "req-07A-001", operation: SYNTHETIC_OPERATION, status: "blocked", data: null, issues: [{ code: "SCOPE_DENIED", scope: SYNTHETIC_OPERATION, retry: "after_check", message: "当前批准不覆盖该目标引用，已拒绝核验" }], evidenceRefs: [] };
  assert.deepEqual(findRestricted(clean), [], "clean denial has no restricted value");
  assert.equal(JSON.stringify(clean).includes(clean.requestId), true, "the request id is echoed in the response");
  assert.deepEqual(findRestricted({ ...clean, issues: [{ ...clean.issues[0], message: `拒绝：${TARGET.owner}` }] }), [TARGET.owner], "owner in an issue message is identified");
  assert.deepEqual(findRestricted({ ...clean, data: { locator: OTHER_TARGET.locator } }), [OTHER_TARGET.locator], "locator in data is identified");
  assert.deepEqual(findRestricted({ ...clean, data: { version: "v4" } }), ["v4"], "endpoint version in data is identified");
  assert.deepEqual(findRestricted({ ...clean, evidenceRefs: [`${OTHER_ENTERPRISE}/x`] }), [OTHER_ENTERPRISE], "enterprise in evidenceRefs is identified");
  const rawLeak = `${JSON.stringify(clean)} ${TARGET.locator}`;
  assert.equal(RESTRICTED.some((s) => rawLeak.includes(s)), true, "raw-string check still identifies a leak outside the JSON");
  // Why request ids are deterministic: an id carrying a restricted token would trip the whole-response check.
  assert.deepEqual(findRestricted({ ...clean, requestId: "req-v3" }), ["v3"], "a request id containing a version token is flagged, so ids must not carry business values");
});
