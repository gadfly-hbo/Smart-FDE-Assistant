// B03-1C-02-B1 (SFDE-07B) · production reference.check / reference.verify trusted-approval loop.
//
// Everything here runs the SHIPPED production modules from the minimal Qoder package (registry,
// binding, contract handlers, shared authorization, approval store, MCP server, MCP adapter, control
// commands) with two test-side substitutions only: a simulated user decision (dialogRunner) and a
// synthetic controlled original-end provider registered through the same programmatic lifecycle a
// trusted host would use. No test handler is registered for any reference operation. Synthetic
// material never ships (asserted).
//
// Proven (L1, engineering layer): closed by default -> three tools exposed by capability -> one
// explicit approval = finite target set + operation subset + one purpose -> whole-batch authorization
// (one unapproved ref refuses everything, zero queries, no count leak) -> check locates / verify compares
// with VERSION_CHANGED, unknown never matched, off-identity never the same object -> partial/blocked/
// failed mapping -> targeted revoke (id / target), ambiguity without side effects, pending cancel, expiry,
// session and endpoint changes, in-flight batch revocation stops later items and delivers nothing, close/
// re-open never revives, a new approval re-queries -> files, SQLite, grants and presets untouched.
// NOT proven: real Qoder host, real macOS dialog, real enterprise endpoint, business applicability,
// real Unix-socket control round trip (sandbox: listen EPERM).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { ensureMinimalPackage, qoderPkgRoot } from "../b03-1c-01/ensure-package.ts";
import { SYNTHETIC_MARK, SyntheticReferenceEndpoint } from "../b03-1c-01/synthetic-reference-endpoint.ts";
import { repoRoot } from "../helpers/util.ts";

ensureMinimalPackage();

const pkgUrl = (rel: string) => pathToFileURL(join(qoderPkgRoot, rel)).href;
const { WorkspaceMcpServer } = await import(pkgUrl("tools/lib/mcp/server.mjs"));
const { ReferenceEndpointRegistry } = await import(pkgUrl("tools/lib/approval/reference-endpoint.mjs"));
const { ApprovalContextStore, DEFAULT_REFERENCE_APPROVAL_TTL_MS, REFERENCE_TARGET_LIMIT, GRANT_PRESET_SPECS } = await import(pkgUrl("tools/lib/approval/context.mjs"));
const { HostBindingBroker, requiredActionForOperation } = await import(pkgUrl("tools/lib/core/binding.mjs"));
const { runCliRequest } = await import(pkgUrl("tools/lib/core/contract.mjs"));
const { createDefaultRegistry } = await import(pkgUrl("tools/lib/operations/c04-ops.mjs"));
const { MCP_OPERATION_SPECS, buildMcpToolDefinitions, findMcpOperationSpec } = await import(pkgUrl("tools/lib/mcp/tool-adapter.mjs"));
const { buildApprovalDialogAppleScript } = await import(pkgUrl("tools/lib/approval/native-dialog.mjs"));
const { main: controlMain } = await import(pkgUrl("tools/mcp-control.mjs"));

const CHECK = "reference.check";
const VERIFY = "reference.verify";
const INSPECT = "reference.inspect";
const TARGET = {
  entryRef: "synth-ref-001",
  owner: "synth-owner-会员运营组",
  locator: "synth-endpoint://internal/queries/0001",
  enterpriseRef: "ent-synth-alpha",
  projectScope: "proj-synth-01",
  purpose: "verify-reuse",
};
const R2 = { entryRef: "synth-ref-002", owner: "synth-owner-财务组", locator: "synth-endpoint://internal/queries/0002", version: "v9" };
const R3 = { entryRef: "synth-ref-003", owner: "synth-owner-供应链组", locator: "synth-endpoint://internal/queries/0003", version: null };
/** Lookup of this ref gets an entry whose identity is ANOTHER object (same name at the original end, different identity). */
const RX = { entryRef: "synth-ref-00x", otherRef: "synth-ref-other", owner: "synth-owner-外部组", locator: "synth-endpoint://internal/queries/00x", version: "v7" };
const OTHER_ENTERPRISE = "ent-synth-beta";
const OTHER_PROJECT = "proj-synth-99";
const WRONG_PURPOSE = "export-detail-list";
const SESSION_ID_A = "sess-a-07b1";
const SESSION_ID_B = "sess-b-07b1";
const SESSION_A = `sid:${SESSION_ID_A}`;
const SESSION_B = `sid:${SESSION_ID_B}`;
const PROVIDER_ID = "synth-endpoint-b03-1c-02-b1";
/** Sensitive business values that must never appear in any denied/failed response. */
const RESTRICTED = [TARGET.owner, TARGET.locator, R2.owner, R2.locator, R3.owner, R3.locator, RX.owner, RX.locator, RX.otherRef, "v3", "v9", "v7", OTHER_ENTERPRISE, OTHER_PROJECT];

function makeEndpoint(): SyntheticReferenceEndpoint {
  const ep = new SyntheticReferenceEndpoint();
  const lim = ["合成教学替身，不是企业原端"];
  ep.add({ entryRef: TARGET.entryRef, owner: TARGET.owner, version: "v3", enterpriseRef: TARGET.enterpriseRef, projectScope: TARGET.projectScope, limitations: lim, status: "active", restrictedLocator: TARGET.locator });
  ep.add({ entryRef: R2.entryRef, owner: R2.owner, version: R2.version, enterpriseRef: TARGET.enterpriseRef, projectScope: TARGET.projectScope, limitations: lim, status: "active", restrictedLocator: R2.locator });
  ep.add({ entryRef: R3.entryRef, owner: R3.owner, version: R3.version, enterpriseRef: TARGET.enterpriseRef, projectScope: TARGET.projectScope, limitations: lim, status: "active", restrictedLocator: R3.locator });
  return ep;
}

/** Test-only controlled original-end provider behind the production provider contract. */
class SyntheticProvider {
  readonly providerId = PROVIDER_ID;
  readonly ep: SyntheticReferenceEndpoint;
  readonly lookups: Array<{ entryRef: string; purpose: string; enterpriseRef: string; projectScope: string; sessionId: string }> = [];
  /** Awaited by the NEXT lookup only, then cleared (one-shot gate for in-flight scenarios). */
  gateOnce: Promise<void> | null = null;
  failNext = false;
  failAll = false;
  /** Lookup ref -> entry returned with a different identity. */
  offIdentity = new Map<string, string>();
  constructor(ep: SyntheticReferenceEndpoint) { this.ep = ep; }
  async inspect(lookup: { entryRef: string; purpose: string; enterpriseRef: string; projectScope: string; sessionId: string }) {
    this.lookups.push({ ...lookup });
    const gate = this.gateOnce;
    this.gateOnce = null;
    if (gate) await gate;
    if (this.failAll || this.failNext) {
      this.failNext = false;
      throw new Error(`synthetic endpoint down at ${TARGET.locator}`);
    }
    const e = this.ep.get(lookup.entryRef);
    return e ? { entryRef: e.entryRef, owner: e.owner, version: e.version, enterpriseRef: e.enterpriseRef, projectScope: e.projectScope, limitations: [...e.limitations], status: e.status } : null;
  }
}

/** Provider whose lookup of RX returns the OTHER object's entry (same display name at the end, different identity). */
class OffIdentityProvider extends SyntheticProvider {
  override async inspect(lookup: { entryRef: string; purpose: string; enterpriseRef: string; projectScope: string; sessionId: string }) {
    const entry = await super.inspect(lookup);
    if (lookup.entryRef === RX.entryRef) {
      return { entryRef: RX.otherRef, owner: RX.owner, version: RX.version, enterpriseRef: TARGET.enterpriseRef, projectScope: TARGET.projectScope, limitations: ["合成教学替身，不是企业原端"], status: "active" as const };
    }
    return entry;
  }
}

function makeServer(t: any, opts: Record<string, unknown> = {}) {
  let now = Date.now();
  const state = { behavior: { kind: "approved" } as any, dialogInputs: [] as any[] };
  const server = new WorkspaceMcpServer({
    enableControlSocket: false,
    packageRoot: qoderPkgRoot,
    cwd: tmpdir(),
    nowFn: () => now,
    ...opts,
    dialogRunner: async (input: any) => {
      state.dialogInputs.push(input);
      return typeof state.behavior === "function" ? state.behavior(input) : state.behavior;
    },
  });
  t.after(() => server.stop());
  return { server, state, advance: (ms: number) => { now += ms; } };
}

function parseBody(res: any) {
  return JSON.parse(res.result.content[0].text);
}

const metaSid = (contextKey: string) => ({ "com.qoder/turnContext.sessionId": contextKey.replace(/^sid:/, "") });
const metaA = () => metaSid(SESSION_A);
const metaB = () => metaSid(SESSION_B);

async function callTool(server: any, name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) {
  const r = await server.handleMessage({ jsonrpc: "2.0", id: `r-${Math.random().toString(36).slice(2, 10)}`, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
  return { body: parseBody(r), raw: r.result.content[0].text as string, isError: r.result.isError as boolean };
}

async function listTools(server: any): Promise<any[]> {
  return (await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools;
}

const refs = (...list: string[]) => list.map((ref) => ({ ref }));
const withExpected = (ref: string, v: string) => ({ ref, expectedVersion: v });
/** One-item reference list with an expected version (verify without it can never be matched). */
const expected = (ref: string, v: string) => [withExpected(ref, v)];

/** Control-side approval request exactly as mcp-control sends it (B1 form). */
const approveSet = (server: any, over: Record<string, unknown>) =>
  server.handleControlCommand({
    cmd: "approve",
    referenceTargets: [TARGET.entryRef],
    referenceOperations: [CHECK],
    purpose: TARGET.purpose,
    projectScope: TARGET.projectScope,
    enterpriseHint: TARGET.enterpriseRef,
    context: SESSION_A,
    ...over,
  });

function findRestricted(raw: string, extraAllowed: string[] = []): string[] {
  return RESTRICTED.filter((s) => raw.includes(s) && !extraAllowed.includes(s));
}

/**
 * B1-FIX: the only value excluded from the whole-response privacy scan is the requestId the tool itself
 * generated and echoes (allowed metadata). It is masked as the exact JSON string literal of that field,
 * everywhere it occurs and nothing else: the opaque suffix is base36 and may legitimately contain a
 * short fragment such as "v7" (deterministic with Math.random = () => 1123/1296), which is NOT a leak.
 * The same fragment in any other field is still a hit (negative kept in B1-FIX-5).
 */
function maskRequestId(raw: string, requestId: unknown): string {
  return typeof requestId === "string" ? raw.replaceAll(JSON.stringify(requestId), '"<requestId>"') : raw;
}

function assertDenied(r: { body: any; raw: string }, label: string, code = "SCOPE_DENIED") {
  assert.equal(r.body.status, "blocked", `${label}: blocked`);
  assert.equal(r.body.exitCode, 3, `${label}: exit 3`);
  assert.equal(r.body.data, null, `${label}: data null`);
  assert.equal(r.body.issues[0].code, code, `${label}: ${code}`);
  assert.equal(r.isError, true, `${label}: isError`);
  const masked = maskRequestId(r.raw, r.body.requestId);
  assert.deepEqual(findRestricted(masked), [], `${label}: no restricted value in the whole response (${findRestricted(masked).join(",")})`);
  assert.equal(r.body.authorization?.granted, false, `${label}: authorization not granted`);
  assert.equal(r.body.authorization?.referenceApproval, undefined, `${label}: denial carries no approval details`);
}

function canonical(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(sort(value));
}

function fsSnapshot(dir: string): string {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string): void => {
    for (const name of readdirSync(d).sort()) {
      const abs = join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      if (statSync(abs).isDirectory()) { out[`${r}/`] = "dir"; walk(abs, r); }
      else out[r] = createHash("sha256").update(readFileSync(abs)).digest("hex");
    }
  };
  walk(dir, "");
  return canonical(out);
}

function tableCounts(root: string): string {
  const db = new DatabaseSync(join(root, ".sfde/workspace.sqlite"), { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map((x) => x.name);
    return canonical(tables.map((name) => [name, Number((db.prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get() as any).c)]));
  } finally { db.close(); }
}

/** Workspace state the reference path must never touch: files, SQLite rows, grants, approvals and synthetic entries. */
function workspaceState(ws: string, ep: SyntheticReferenceEndpoint, server: any, contextKey: string): string {
  return canonical({ fs: fsSnapshot(ws), tables: tableCounts(ws), ep: ep.snapshot(), grant: server.store.getActiveGrant(contextKey)?.grantId ?? null, presets: Object.keys(GRANT_PRESET_SPECS).sort() });
}

async function makeInitializedWs(t: any, dir: string, enterpriseRef: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const realRoot = join(dir);
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const ref = broker.addBinding({ host: "qoder", sessionId: "fixture-only", projectScope: "*", allowedRoots: [realRoot], actions: ["workspace.write"], expiresAt: Date.now() + 60_000, enterpriseRef });
  try {
    const out = await runCliRequest({
      registry: createDefaultRegistry(qoderPkgRoot), argv: ["workspace", "init"], packageRoot: qoderPkgRoot,
      rawInput: JSON.stringify({ contractVersion: 1, requestId: `init-${Math.random()}`, bindingRef: ref, operationKey: `init-${Math.random()}`, input: { layoutVersion: 1 } }),
      bindingResolver: broker.createOperationResolver(requiredActionForOperation),
      hostContext: { baseDir: realRoot, allowedRoots: [realRoot] },
    });
    assert.equal(out.response.status, "ok", JSON.stringify(out.response));
    return realRoot;
  } finally { broker.revoke(ref); }
}

function temp(t: any, prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(d, { recursive: true, force: true }); } catch {} });
  return d;
}

test("B1-1 默认关闭：12 项不变，check/verify 关闭时报 CAPABILITY_NOT_AVAILABLE；开放后 15 项，三项注册/Schema/能力清单/动作映射/包一致", async (t) => {
  const { server, state } = makeServer(t);
  const tools = await listTools(server);
  assert.equal(tools.length, 12, "closed by default: 12 workspace tools only");
  assert.equal(MCP_OPERATION_SPECS.length, 15, "15 declared MCP specs (12 workspace + 3 reference)");
  assert.equal(buildMcpToolDefinitions(createDefaultRegistry(qoderPkgRoot)).length, 12, "default definition build excludes the three reference tools");
  assertDenied(await callTool(server, "reference_check", { references: refs(TARGET.entryRef) }), "closed-check", "CAPABILITY_NOT_AVAILABLE");
  assertDenied(await callTool(server, "reference_verify", { references: expected(TARGET.entryRef, "v3") }), "closed-verify", "CAPABILITY_NOT_AVAILABLE");
  const ap = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [CHECK, VERIFY] });
  assert.equal(ap.approved, false);
  assert.equal(ap.code, "CAPABILITY_NOT_AVAILABLE", "approve with a set is refused while closed, before any dialog");
  assert.equal(state.dialogInputs.length, 0);
  assert.equal(existsSync(join(qoderPkgRoot, "tests")), false, "tests never reach the package");

  // Open: the three tools, their schemas and annotations come from the C04 registry (single source).
  const provider = new SyntheticProvider(makeEndpoint());
  server.openReferenceCapability(provider);
  const open = await listTools(server);
  assert.equal(open.length, 15, "open: 12 workspace + 3 reference tools");
  assert.deepEqual(open.slice(12).map((x: any) => x.name), ["reference_inspect", "reference_check", "reference_verify"]);
  const reg = createDefaultRegistry(qoderPkgRoot);
  assert.equal(reg.list().filter((o) => o.status === "implemented").length, 32, "all 32 C04 operations implemented");
  for (const [name, cli, action] of [["reference_check", ["reference", "check"], CHECK], ["reference_verify", ["reference", "verify"], VERIFY]] as const) {
    const tool = open.find((x: any) => x.name === name);
    assert.deepEqual(tool.inputSchema.required, ["references"], `${name}: references required, purpose optional (C04 compatibility)`);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.inputSchema.properties.references.maxItems, REFERENCE_TARGET_LIMIT);
    assert.equal(tool.inputSchema.properties.references.items.additionalProperties, false);
    assert.deepEqual(tool.inputSchema.properties.references.items.required, ["ref"]);
    assert.deepEqual(Object.keys(tool.inputSchema.properties.references.items.properties).sort(), ["expectedVersion", "ref"]);
    assert.equal(tool.inputSchema.properties.purpose.type, "string");
    for (const k of ["bindingRef", "enterpriseRef", "actions", "expiresAt", "operations", "targetRefs", "approvalId", "operationKey", "projectScope"]) {
      assert.equal(JSON.stringify(tool.inputSchema).includes(`"${k}"`), false, `${name} schema has no ${k}`);
    }
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    const spec = findMcpOperationSpec(name)!;
    const def = reg.getByCli(cli[0], cli[1])!;
    assert.equal(spec.c04Operation, def.name);
    assert.equal(spec.requiredAction, action);
    assert.equal(requiredActionForOperation(def), action, `${name} maps to its own exact action`);
    assert.equal(def.status, "implemented");
    assert.equal(def.requiresBinding, true);
    assert.equal(def.readOnly, true);
    for (const other of [CHECK, VERIFY, INSPECT].filter((o) => o !== action)) {
      assert.equal(spec.description.includes(other), true, `${name} description names ${other} (what it does / does not include)`);
    }
  }
  // Capabilities manifest and CLI help agree with the registry.
  const caps = JSON.parse(readFileSync(join(qoderPkgRoot, "release/capabilities.json"), "utf8"));
  assert.deepEqual(caps.operations.filter((o: any) => o.status !== "implemented"), [], "no declared-only operation remains");
  for (const name of [CHECK, VERIFY]) {
    const op = caps.operations.find((o: any) => o.operation === name);
    assert.equal(op.status, "implemented");
    assert.equal(op.requiresBinding, true);
    assert.equal(op.readOnly, true);
  }
  const help = spawnSync(process.execPath, [join(qoderPkgRoot, "tools/sfde.mjs"), "--help"], { encoding: "utf8" }).stdout;
  assert.equal(help.includes("已实现(32项)"), true);
  assert.equal(help.includes("reference inspect/check/verify"), true);
  // Shipped production files: present, free of synthetic material, schemas packaged.
  for (const f of ["tools/lib/references/authorize.mjs", "tools/lib/references/batch-op.mjs", "tools/lib/references/inspect-op.mjs", "tools/lib/approval/context.mjs", "tools/lib/mcp/server.mjs", "tools/lib/mcp/tool-adapter.mjs", "tools/mcp-control.mjs", "schemas/v1/reference-check-input.schema.json", "schemas/v1/reference-verify-input.schema.json"]) {
    assert.equal(existsSync(join(qoderPkgRoot, f)), true, `${f} ships`);
    const text = readFileSync(join(qoderPkgRoot, f), "utf8");
    assert.equal(text.includes(SYNTHETIC_MARK), false, `${f} carries no synthetic logic`);
    assert.equal(text.includes("synth-ref"), false, `${f} carries no synthetic target`);
  }
  const allow = readFileSync(join(repoRoot, "distribution/allowlist.json"), "utf8");
  assert.equal(allow.includes("b03-1c-0"), false, "no test path in the allowlist");
  for (const p of ["schemas/v1/reference-check-input.schema.json", "schemas/v1/reference-verify-input.schema.json", "tools/src/references/authorize.ts", "tools/src/references/batch-op.ts"]) {
    assert.equal(allow.includes(`"${p}"`), true, `allowlist declares ${p}`);
  }
  // Four presets never carry any reference operation or action.
  for (const [name, spec] of Object.entries(GRANT_PRESET_SPECS)) {
    assert.equal(spec.approvedOperations.some((o) => o.startsWith("reference.")), false, `preset ${name} has no reference.* operation`);
    for (const a of [CHECK, VERIFY, INSPECT, "read", "*"]) assert.equal(spec.actions.includes(a), false, `preset ${name} has no ${a}`);
  }
  assert.equal(provider.lookups.length, 0);
});

test("B1-2 一次明确批准＝有限目标集合＋操作子集＋单一用途：对话框看清范围；范围内子集自主核验；超出须重批；不拼接不同授权", async (t) => {
  const provider = new SyntheticProvider(makeEndpoint());
  const { server, state } = makeServer(t);
  server.openReferenceCapability(provider);
  const ap = await approveSet(server, { referenceTargets: [R2.entryRef, TARGET.entryRef], referenceOperations: ["verify", CHECK] });
  assert.equal(ap.approved, true, JSON.stringify(ap));
  assert.equal(ap.code, "OK");
  const a = ap.referenceApproval;
  assert.deepEqual(a.operations, [CHECK, VERIFY], "canonical T03 order");
  assert.deepEqual(a.targetRefs, [R2.entryRef, TARGET.entryRef], "explicit set as listed");
  assert.equal(a.operation, CHECK, "display alias = operations[0]");
  assert.equal(a.targetRef, R2.entryRef, "display alias = targetRefs[0]");
  assert.equal(a.purpose, TARGET.purpose);
  assert.equal(a.enterpriseRef, TARGET.enterpriseRef);
  assert.equal(a.projectScope, TARGET.projectScope);
  assert.equal(a.endpointId, PROVIDER_ID);
  assert.equal(a.sessionBound, true);
  assert.ok(ap.message.includes("2 条目标引用") && ap.message.includes("任意子集"), "receipt names the set size and the subset rule");
  // The user sees the exact scope: both operations, both targets, one purpose, what is NOT included.
  const d = state.dialogInputs.at(-1);
  assert.equal(state.dialogInputs.length, 1, "exactly one dialog for the set approval");
  assert.deepEqual(d.actions, [CHECK, VERIFY], "dialog shows the exact operations only");
  assert.deepEqual(d.approvedOperations, [CHECK, VERIFY]);
  assert.deepEqual(d.readOperations, [CHECK, VERIFY]);
  assert.deepEqual(d.writeOperations, []);
  assert.equal(d.ttlMinutes, 30);
  assert.deepEqual(d.referenceInspect.operations, [CHECK, VERIFY]);
  assert.deepEqual(d.referenceInspect.targetRefs, [R2.entryRef, TARGET.entryRef]);
  assert.equal(d.referenceInspect.purpose, TARGET.purpose);
  assert.equal(d.referenceInspect.endpointId, PROVIDER_ID);
  assert.equal(d.referenceInspect.contextKey, SESSION_A);
  const script = buildApprovalDialogAppleScript(d);
  for (const s of [CHECK, VERIFY, TARGET.entryRef, R2.entryRef, TARGET.purpose, TARGET.enterpriseRef, TARGET.projectScope, PROVIDER_ID, SESSION_A, "共 2 条", "不包含 reference.inspect", "不包含任何写入", "任意子集", "30 分钟", "不跨会话", "单一企业", "不支持 *", "无可靠会话时直接拒绝"]) {
    assert.equal(script.includes(s), true, `native dialog text names ${s}`);
  }
  assert.equal(script.includes("选择其他目录"), false);
  // Status lists the full set.
  const st = await server.handleControlCommand({ cmd: "status", context: SESSION_A });
  assert.deepEqual(st.status.referenceApprovals.map((x: any) => [x.operations.join("+"), x.targetRefs.join("+"), x.purpose]), [[`${CHECK}+${VERIFY}`, `${R2.entryRef}+${TARGET.entryRef}`, TARGET.purpose]]);

  // Within scope: any subset, with or without purpose, is served by the one approval.
  const ok1 = await callTool(server, "reference_check", { references: refs(TARGET.entryRef) }, metaA());
  assert.equal(ok1.body.status, "ok");
  assert.equal(ok1.body.exitCode, 0);
  assert.equal(ok1.body.data.items[0].locationState, "located");
  assert.equal(ok1.body.authorization.referenceApproval.referenceApprovalId, a.referenceApprovalId);
  const ok2 = await callTool(server, "reference_verify", { references: [withExpected(R2.entryRef, "v9"), withExpected(TARGET.entryRef, "v3")], purpose: TARGET.purpose }, metaA());
  assert.equal(ok2.body.status, "ok");
  assert.deepEqual(ok2.body.data.items.map((i: any) => [i.ref, i.versionState]), [[R2.entryRef, "matched"], [TARGET.entryRef, "matched"]]);
  assert.deepEqual(provider.lookups.map((l) => [l.entryRef, l.purpose, l.enterpriseRef, l.projectScope, l.sessionId]), [
    [TARGET.entryRef, TARGET.purpose, TARGET.enterpriseRef, TARGET.projectScope, SESSION_A],
    [R2.entryRef, TARGET.purpose, TARGET.enterpriseRef, TARGET.projectScope, SESSION_A],
    [TARGET.entryRef, TARGET.purpose, TARGET.enterpriseRef, TARGET.projectScope, SESSION_A],
  ], "only approved targets, in request order, under the approved purpose/enterprise/project/session");

  // Beyond scope needs a new approval: another target, another purpose, another operation, a forged count.
  const before = provider.lookups.length;
  assertDenied(await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R3.entryRef) }, metaA()), "unapproved-target-in-batch");
  assertDenied(await callTool(server, "reference_verify", { references: refs(TARGET.entryRef), purpose: WRONG_PURPOSE }, metaA()), "wrong-purpose");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA()), "inspect-not-in-subset");
  assertDenied(await callTool(server, "reference_check", { references: refs(TARGET.entryRef), operations: [VERIFY], targetRefs: [TARGET.entryRef, R3.entryRef] }, metaA()), "authority-fields", "INVALID_INPUT");
  assert.equal(provider.lookups.length, before, "denials: zero queries");
  const deniedRaw = (await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R3.entryRef) }, metaA())).raw;
  assert.equal(deniedRaw.includes("2 条"), false, "no count of approved targets");
  assert.equal(deniedRaw.includes(R2.entryRef), false, "no other approved target echoed");
  // A purpose-bound approval for the wrong purpose never serves; the right purpose is the same approval.
  assert.equal((await callTool(server, "reference_check", { references: refs(TARGET.entryRef), purpose: TARGET.purpose }, metaA())).body.status, "ok");

  // The A single-target inspect approval does not grant check; a check-only approval does not grant inspect.
  const aForm = await server.handleControlCommand({ cmd: "approve", referenceTarget: R3.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  assert.equal(aForm.approved, true);
  assert.deepEqual(aForm.referenceApproval.operations, [INSPECT], "A form defaults to inspect only");
  assert.deepEqual(aForm.referenceApproval.targetRefs, [R3.entryRef]);
  const before2 = provider.lookups.length;
  assertDenied(await callTool(server, "reference_check", { references: refs(R3.entryRef) }, metaA()), "inspect-approval-no-check");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA()), "check-approval-no-inspect");
  assert.equal((await callTool(server, "reference_inspect", { ref: R3.entryRef, purpose: TARGET.purpose }, metaA())).body.status, "ok", "A inspect path still works");
  assert.equal(provider.lookups.length, before2 + 1);
  // Independent approvals are never stitched: {r3} check + {r2} check cannot serve {r2, r3}.
  const y = await approveSet(server, { referenceTargets: [R2.entryRef], purpose: "second-purpose" });
  assert.equal(y.approved, true);
  const z = await approveSet(server, { referenceTargets: [R3.entryRef], purpose: "second-purpose" });
  assert.equal(z.approved, true);
  assert.notEqual(y.referenceApproval.referenceApprovalId, z.referenceApproval.referenceApprovalId);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 4, "set approval + A inspect + two independent single-target approvals");
  const before3 = provider.lookups.length;
  assertDenied(await callTool(server, "reference_check", { references: refs(R2.entryRef, R3.entryRef), purpose: "second-purpose" }, metaA()), "no-stitching");
  assert.equal(provider.lookups.length, before3, "zero queries");
  assert.equal((await callTool(server, "reference_check", { references: refs(R2.entryRef), purpose: "second-purpose" }, metaA())).body.status, "ok");
  assert.equal((await callTool(server, "reference_check", { references: refs(R3.entryRef), purpose: "second-purpose" }, metaA())).body.status, "ok");
});

test("B1-3 拒绝空/模糊/越界范围（控制侧零弹窗零提交）；请求用途歧义拒绝零查询；同用途不同集合不自动合并", async (t) => {
  const provider = new SyntheticProvider(makeEndpoint());
  const { server, state } = makeServer(t);
  server.openReferenceCapability(provider);
  const base = { purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A };
  const bad = [
    [{ ...base, referenceTargets: [] }, "REFERENCE_REQUIRED"],
    [{ ...base }, "REFERENCE_REQUIRED"],
    [{ ...base, referenceTargets: [TARGET.entryRef, TARGET.entryRef] }, "REFERENCE_SCOPE_INVALID"],
    [{ ...base, referenceTargets: [TARGET.entryRef, "*"] }, "REFERENCE_REQUIRED"],
    [{ ...base, referenceTargets: [""] }, "REFERENCE_REQUIRED"],
    [{ ...base, referenceTargets: [TARGET.entryRef, 7] }, "REFERENCE_REQUIRED"],
    [{ ...base, referenceTargets: Array.from({ length: REFERENCE_TARGET_LIMIT + 1 }, (_, i) => `synth-ref-${i}`) }, "REFERENCE_SCOPE_INVALID"],
    [{ ...base, referenceTargets: [TARGET.entryRef], referenceOperations: [] }, "REFERENCE_SCOPE_INVALID"],
    [{ ...base, referenceTargets: [TARGET.entryRef], referenceOperations: ["foo"] }, "REFERENCE_SCOPE_INVALID"],
    [{ ...base, referenceTargets: [TARGET.entryRef], referenceOperations: ["*"] }, "REFERENCE_SCOPE_INVALID"],
    [{ ...base, referenceTargets: [TARGET.entryRef, R2.entryRef], purpose: "*" }, "REFERENCE_REQUIRED"],
    [{ ...base, referenceTargets: [TARGET.entryRef, R2.entryRef], projectScope: "*" }, "REFERENCE_SCOPE_INVALID"],
    [{ ...base, referenceTargets: [TARGET.entryRef, R2.entryRef], enterpriseHint: "*" }, "REFERENCE_SCOPE_INVALID"],
    [{ ...base, referenceTargets: [TARGET.entryRef], referenceOperations: [VERIFY], preset: "write" }, "INVALID_PRESET"],
  ] as const;
  for (const [over, code] of bad) {
    const res = await server.handleControlCommand({ cmd: "approve", ...over } as Record<string, unknown>);
    assert.equal(res.approved, false, JSON.stringify(over));
    assert.equal(res.code, code, JSON.stringify(over));
  }
  assert.equal(state.dialogInputs.length, 0, "no dialog for an invalid scope");
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0, "nothing committed");
  assert.equal(server.store.locateReferenceApprovals().length, 0, "nothing pooled or pending");
  const sw = await server.handleControlCommand({ cmd: "switch", referenceTargets: [TARGET.entryRef], referenceOperations: [CHECK], purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  assert.equal(sw.code, "INVALID_SWITCH_REFERENCE");
  // Both target forms at once are ambiguous: refused, never merged.
  const bothForms = await server.handleControlCommand({ cmd: "approve", referenceTarget: R2.entryRef, referenceTargets: [TARGET.entryRef], referenceOperations: [CHECK], purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  assert.equal(bothForms.approved, false);
  assert.equal(bothForms.code, "INVALID_INPUT");
  // Exactly the limit is accepted; duplicate op names collapse.
  const atLimit = await server.handleControlCommand({ cmd: "approve", ...base, referenceTargets: Array.from({ length: REFERENCE_TARGET_LIMIT }, (_, i) => `synth-ref-${i}`), referenceOperations: [VERIFY, "verify", "reference.check"] });
  assert.equal(atLimit.approved, true, JSON.stringify(atLimit));
  assert.deepEqual(atLimit.referenceApproval.operations, [CHECK, VERIFY]);
  assert.deepEqual(atLimit.referenceApproval.targetRefs, Array.from({ length: REFERENCE_TARGET_LIMIT }, (_, i) => `synth-ref-${i}`));
  // No reliable session: a set approval is refused exactly like the A single form.
  const { server: fresh } = makeServer(t);
  fresh.openReferenceCapability(new SyntheticProvider(makeEndpoint()));
  const noSession = await fresh.handleControlCommand({ cmd: "approve", referenceTargets: [TARGET.entryRef], referenceOperations: [CHECK], purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef });
  assert.equal(noSession.approved, false);
  assert.equal(noSession.code, "SESSION_REQUIRED");
  assert.equal(fresh.store.listAllActiveReferenceApprovals().length, 0, "nothing claimable without a reliable session");

  // Purpose ambiguity at request time: two approvals of different purposes cover {r1} check; the request
  // must name the purpose, otherwise it is refused with zero queries (no purpose list disclosed).
  const p1 = await approveSet(server, { referenceTargets: [TARGET.entryRef], purpose: "purpose-one" });
  const p2 = await approveSet(server, { referenceTargets: [TARGET.entryRef], purpose: "purpose-two" });
  assert.deepEqual([p1.approved, p2.approved], [true, true]);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).filter((x: any) => x.purpose !== TARGET.purpose).length, 2, "two purposes coexist");
  const before = provider.lookups.length;
  const amb = await callTool(server, "reference_check", { references: refs(TARGET.entryRef) }, metaA());
  assertDenied(amb, "ambiguous-purpose");
  assert.match(amb.body.issues[0].message, /purpose/);
  assert.equal(amb.raw.includes("purpose-one"), false, "other purposes are not listed");
  assert.equal(provider.lookups.length, before, "zero queries");
  assert.equal((await callTool(server, "reference_check", { references: refs(TARGET.entryRef), purpose: "purpose-one" }, metaA())).body.authorization.referenceApproval.purpose, "purpose-one");
  assert.equal((await callTool(server, "reference_check", { references: refs(TARGET.entryRef), purpose: "purpose-two" }, metaA())).body.authorization.referenceApproval.purpose, "purpose-two");
  assert.equal(provider.lookups.length, before + 2);
  // Same purpose, different sets: a wider approval and a tighter one both cover {r1}; the tighter one is used, deterministically.
  const tight = await approveSet(server, { referenceTargets: [TARGET.entryRef], purpose: "purpose-three" });
  const wide = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef, R3.entryRef], purpose: "purpose-three" });
  const picked = await callTool(server, "reference_check", { references: refs(TARGET.entryRef), purpose: "purpose-three" }, metaA());
  assert.equal(picked.body.authorization.referenceApproval.referenceApprovalId, tight.referenceApproval.referenceApprovalId, "tightest covering approval");
  assert.equal((await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef), purpose: "purpose-three" }, metaA())).body.authorization.referenceApproval.referenceApprovalId, wide.referenceApproval.referenceApprovalId);
});

test("B1-4 整批核权：一项未批整批 SCOPE_DENIED、零查询、不透露数量、无写入；全部已批才访问；工作空间与库无变化", async (t) => {
  const dir = temp(t, "sfde-b1-ws-");
  const ws = await makeInitializedWs(t, join(dir, "ws"), TARGET.enterpriseRef);
  const ep = makeEndpoint();
  const provider = new SyntheticProvider(ep);
  const { server } = makeServer(t);
  server.openReferenceCapability(provider);
  assert.equal((await server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: TARGET.projectScope, candidateRoot: ws, context: SESSION_A })).approved, true);
  const grantId = server.store.getActiveGrant(SESSION_A).grantId;
  const ap = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [CHECK, VERIFY] });
  assert.equal(ap.approved, true);
  const before = workspaceState(ws, ep, server, SESSION_A);
  const lookups0 = provider.lookups.length;
  // {r1, r2, r3}: r3 is not in the approval -> the whole batch is refused before any lookup, even
  // though r1 and r2 are approved and exist, and r3 exists at the end.
  const denied = await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef, R3.entryRef) }, metaA());
  assertDenied(denied, "one-unapproved-refuses-all");
  assert.equal(denied.raw.includes("items"), false, "no items on denial");
  assert.equal(denied.raw.includes("2 条"), false);
  assert.equal(denied.raw.includes(R2.entryRef), false, "approved targets are not echoed");
  assertDenied(await callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v3"), withExpected(R3.entryRef, "v1")] }, metaA()), "verify-one-unapproved");
  assertDenied(await callTool(server, "reference_check", { references: refs(R3.entryRef, TARGET.entryRef) }, metaA()), "order-independent");
  assert.equal(provider.lookups.length, lookups0, "zero queries for the three refusals");
  assert.equal(workspaceState(ws, ep, server, SESSION_A), before, "no write: files, SQLite, endpoint entries, grant and presets unchanged");
  // All approved -> accessed, in request order, nothing else.
  const ok = await callTool(server, "reference_verify", { references: [withExpected(R2.entryRef, "v9"), withExpected(TARGET.entryRef, "v3")] }, metaA());
  assert.equal(ok.body.status, "ok");
  assert.deepEqual(provider.lookups.slice(lookups0).map((l) => l.entryRef), [R2.entryRef, TARGET.entryRef]);
  assert.equal(workspaceState(ws, ep, server, SESSION_A), before, "read-only: nothing changed after the successful batch");
  assert.equal(server.store.getActiveGrant(SESSION_A)?.grantId, grantId, "workspace grant untouched by the reference approval");
  // Malformed input is refused by the schema before any authorization question.
  const bad = provider.lookups.length;
  for (const args of [{ references: [] }, { references: [{ ref: "" }] }, { references: [{ ref: TARGET.entryRef, expectedVersion: "" }] }, { references: [{ ref: TARGET.entryRef, enterpriseRef: "x" }] }, { references: refs(TARGET.entryRef), operations: [CHECK] }, { references: refs(TARGET.entryRef), targetRefs: [TARGET.entryRef] }, { references: refs(TARGET.entryRef), purpose: 5 }, { refs: [TARGET.entryRef] }]) {
    assertDenied(await callTool(server, "reference_check", args, metaA()), `malformed-${JSON.stringify(args)}`, "INVALID_INPUT");
  }
  assert.equal(provider.lookups.length, bad, "malformed input never reaches the end");
  // Duplicated refs are an ambiguous request: refused as input, not as a permission question.
  const dup = await callTool(server, "reference_check", { references: refs(TARGET.entryRef, TARGET.entryRef) }, metaA());
  assert.equal(dup.body.issues[0].code, "INVALID_INPUT");
  assert.equal(dup.body.authorization.granted, false, "not delivered as an authorized execution");
  assert.equal(provider.lookups.length, bad);
});

test("B1-5 check 定位：located/missing、REFERENCE_MISSING 仅对获准原件、ok/partial/blocked 与退出码、逐项与总 limitations、不推断业务等价", async (t) => {
  const ep = makeEndpoint();
  ep.revoke(R2.entryRef);
  const provider = new SyntheticProvider(ep);
  const { server } = makeServer(t);
  server.openReferenceCapability(provider);
  assert.equal((await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef, R3.entryRef] })).approved, true);
  // r1 located (v3, no expected -> not compared), r2 missing -> partial/2 with REFERENCE_MISSING scoped to r2.
  // B1-FIX R04: items carry NO raw `version` (only inspect returns it): ref / locationState / versionState / limitations.
  const partial = await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef) }, metaA());
  assert.equal(partial.body.status, "partial");
  assert.equal(partial.body.exitCode, 2);
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.body.data.items, [
    { ref: TARGET.entryRef, locationState: "located", versionState: "unknown", limitations: ["合成教学替身，不是企业原端", "未提供预期版本，未做版本比较"] },
    { ref: R2.entryRef, locationState: "missing", versionState: "unknown", limitations: ["原件在获准原端缺失或已失效，需核实或重新绑定"] },
  ]);
  assert.equal(maskRequestId(partial.raw, partial.body.requestId).includes("v3"), false, "check never returns the raw original-end version");
  assert.deepEqual(partial.body.issues.map((i: any) => [i.code, i.scope, i.retry]), [["REFERENCE_MISSING", R2.entryRef, "after_check"]]);
  assert.equal(partial.body.data.limitations.some((l: string) => l.includes("不推断业务等价性")), true, "overall limitation: no business equivalence");
  assert.equal(partial.body.data.limitations.some((l: string) => l.includes("未提供预期版本")), true);
  assert.equal(partial.body.authorization.granted, true, "authorization itself was valid");
  assert.equal(JSON.stringify(partial.body).includes(R2.owner), false, "missing item carries no owner/locator");
  // All located -> ok/0; unknown version = explicit limitation + versionState unknown (no raw version field), never inferred.
  const ok = await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R3.entryRef) }, metaA());
  assert.equal(ok.body.status, "ok");
  assert.equal(ok.body.exitCode, 0);
  assert.equal(ok.isError, false);
  assert.deepEqual(ok.body.issues, []);
  assert.equal("version" in ok.body.data.items[1], false);
  assert.equal(ok.body.data.items[1].versionState, "unknown");
  assert.ok(ok.body.data.items[1].limitations.includes("原端版本未知，不得推定一致"));
  assert.ok(ok.body.data.limitations.some((l: string) => l.includes("存在原端版本未知的项")));
  // Only missing -> blocked/3 with items (data is safe: caller's own refs and the missing state).
  const blocked = await callTool(server, "reference_check", { references: refs(R2.entryRef) }, metaA());
  assert.equal(blocked.body.status, "blocked");
  assert.equal(blocked.body.exitCode, 3);
  assert.deepEqual(blocked.body.data.items.map((i: any) => [i.ref, i.locationState]), [[R2.entryRef, "missing"]]);
  assert.equal(blocked.body.issues[0].code, "REFERENCE_MISSING");
  assert.equal(blocked.body.authorization.granted, true);
  // With expectedVersion, check compares too; a difference is VERSION_CHANGED and never exit 0.
  const matched = await callTool(server, "reference_check", { references: expected(TARGET.entryRef, "v3") }, metaA());
  assert.equal(matched.body.status, "ok");
  assert.equal(matched.body.data.items[0].versionState, "matched");
  const changed = await callTool(server, "reference_check", { references: [withExpected(TARGET.entryRef, "v1"), refs(R3.entryRef)[0]] }, metaA());
  assert.equal(changed.body.status, "partial");
  assert.equal(changed.body.exitCode, 2);
  assert.equal(changed.body.data.items[0].versionState, "changed");
  assert.equal(changed.body.issues[0].code, "VERSION_CHANGED");
  assert.equal(changed.body.data.items[1].versionState, "unknown", "no expected -> never matched");
  // A missing original is reported only for an approved target; an unapproved one is a plain denial.
  ep.revoke(R3.entryRef);
  assert.equal((await callTool(server, "reference_check", { references: refs(R3.entryRef) }, metaA())).body.issues[0].code, "REFERENCE_MISSING");
  assertDenied(await callTool(server, "reference_check", { references: refs("synth-ref-never"), purpose: "purpose-one" }, metaA()), "unapproved-missing-not-reported");
});

test("B1-6 verify：matched/changed 与 VERSION_CHANGED；版本未知或未给预期绝不报一致；同名不同身份不认作同一对象；ok/partial/blocked/failed 与退出码", async (t) => {
  const provider = new OffIdentityProvider(makeEndpoint());
  const { server } = makeServer(t);
  server.openReferenceCapability(provider);
  assert.equal((await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef, R3.entryRef, RX.entryRef], referenceOperations: [VERIFY] })).approved, true);
  // B1-FIX R04: no raw version in a verify answer; the comparison result is the versionState only.
  const itemsOf = (r: any) => r.body.data?.items.map((i: any) => [i.ref, i.locationState, i.versionState]);
  // All matched -> ok/0.
  const ok = await callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v3"), withExpected(R2.entryRef, "v9")] }, metaA());
  assert.equal(ok.body.status, "ok");
  assert.equal(ok.body.exitCode, 0);
  assert.deepEqual(itemsOf(ok), [[TARGET.entryRef, "located", "matched"], [R2.entryRef, "located", "matched"]]);
  assert.deepEqual(ok.body.issues, []);
  assert.ok(ok.body.data.items.every((i: any) => !("version" in i)), "verify items carry no version field");
  assert.deepEqual(findRestricted(maskRequestId(ok.raw, ok.body.requestId)), [], "verify never returns the raw original-end versions v3/v9");
  // One changed -> partial/2 + VERSION_CHANGED scoped to that ref.
  const partial = await callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v4"), withExpected(R2.entryRef, "v9")] }, metaA());
  assert.equal(partial.body.status, "partial");
  assert.equal(partial.body.exitCode, 2);
  assert.deepEqual(itemsOf(partial), [[TARGET.entryRef, "located", "changed"], [R2.entryRef, "located", "matched"]]);
  assert.deepEqual(partial.body.issues.map((i: any) => [i.code, i.scope]), [["VERSION_CHANGED", TARGET.entryRef]]);
  assert.ok(partial.body.data.limitations.some((l: string) => l.includes("存在版本已变化的项")));
  assert.deepEqual(findRestricted(maskRequestId(partial.raw, partial.body.requestId)), [], "a changed item does not disclose the current version either");
  // None matched, all changed -> blocked/3 (version conflict), data still lists the facts.
  const allChanged = await callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v4"), withExpected(R2.entryRef, "v8")] }, metaA());
  assert.equal(allChanged.body.status, "blocked");
  assert.equal(allChanged.body.exitCode, 3);
  assert.deepEqual(allChanged.body.issues.map((i: any) => i.code), ["VERSION_CHANGED", "VERSION_CHANGED"]);
  // Unknown version or missing expected -> unknown, EVIDENCE_INCOMPLETE, never matched.
  const unknownVersion = await callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v3"), withExpected(R3.entryRef, "v3")] }, metaA());
  assert.equal(unknownVersion.body.status, "partial");
  assert.equal(unknownVersion.body.exitCode, 2);
  assert.deepEqual(itemsOf(unknownVersion)[1], [R3.entryRef, "located", "unknown"]);
  assert.ok(unknownVersion.body.data.items[1].limitations.includes("原端版本未知，不得推定一致"));
  assert.equal(unknownVersion.body.issues[0].code, "EVIDENCE_INCOMPLETE");
  const noExpected = await callTool(server, "reference_verify", { references: refs(TARGET.entryRef) }, metaA());
  assert.equal(noExpected.body.status, "blocked");
  assert.equal(noExpected.body.exitCode, 3);
  assert.deepEqual(itemsOf(noExpected), [[TARGET.entryRef, "located", "unknown"]]);
  assert.ok(noExpected.body.data.items[0].limitations.includes("未提供预期版本，不得推定一致"));
  assert.equal(noExpected.body.issues[0].code, "EVIDENCE_INCOMPLETE");
  // Same name, different identity: the end answered with ANOTHER object for RX -> not the same object,
  // never matched/changed, nothing of the other object is disclosed.
  const off = await callTool(server, "reference_verify", { references: expected(RX.entryRef, "v7") }, metaA());
  assert.equal(off.body.status, "failed", "no usable fact and a fault -> failed/1");
  assert.equal(off.body.exitCode, 1);
  assert.equal(off.body.data, null, "pure fault: no data");
  assert.deepEqual(off.body.issues.map((i: any) => [i.code, i.scope]), [["ENDPOINT_UNKNOWN", RX.entryRef]]);
  assert.deepEqual(findRestricted(maskRequestId(off.raw, off.body.requestId)), [], "no owner/locator/version of the other object");
  assert.equal(off.body.authorization.granted, true);
  const mixed = await callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v3"), withExpected(RX.entryRef, "v7")] }, metaA());
  assert.equal(mixed.body.status, "partial");
  assert.equal(mixed.body.exitCode, 2);
  assert.deepEqual(itemsOf(mixed), [[TARGET.entryRef, "located", "matched"], [RX.entryRef, "unknown", "unknown"]]);
  assert.equal(JSON.stringify(mixed.body).includes(RX.otherRef), false, "the other object's identity is not disclosed");
  assert.equal(JSON.stringify(mixed.body).includes(RX.owner), false);
  // Missing original under verify: located=no, REFERENCE_MISSING, blocked when nothing is usable.
  provider.ep.revoke(R2.entryRef);
  const missing = await callTool(server, "reference_verify", { references: expected(R2.entryRef, "v9") }, metaA());
  assert.equal(missing.body.status, "blocked");
  assert.deepEqual(itemsOf(missing), [[R2.entryRef, "missing", "unknown"]]);
  assert.equal(missing.body.issues[0].code, "REFERENCE_MISSING");
});

test("B1-7 区分缺能力、故障、无权、原件缺失、未知、变化：原端故障按项隔离且不泄露；纯故障 failed/1；关闭为 CAPABILITY_NOT_AVAILABLE 且零查询", async (t) => {
  const provider = new SyntheticProvider(makeEndpoint());
  const { server } = makeServer(t);
  server.openReferenceCapability(provider);
  assert.equal((await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef, R3.entryRef], referenceOperations: [CHECK, VERIFY] })).approved, true);
  // Fault on the first item only: the second item is still an independent fact -> partial/2.
  provider.failNext = true;
  const one = await callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v3"), withExpected(R2.entryRef, "v9")] }, metaA());
  assert.equal(one.body.status, "partial");
  assert.equal(one.body.exitCode, 2);
  assert.deepEqual(one.body.data.items.map((i: any) => [i.ref, i.locationState]), [[TARGET.entryRef, "unknown"], [R2.entryRef, "located"]]);
  assert.deepEqual(one.body.issues.map((i: any) => [i.code, i.scope]), [["ENDPOINT_UNKNOWN", TARGET.entryRef]]);
  // B1-FIX R04: nothing in a verify answer carries the raw versions, so NO version allowance is needed any more;
  // only the tool-generated requestId is masked (B1-FIX: its base36 suffix may legitimately contain "v7").
  assert.deepEqual(findRestricted(maskRequestId(one.raw, one.body.requestId)), [], "endpoint error detail does not leak the locator, no raw version is returned");
  // Pure fault: nothing usable -> failed/1, data null, one issue per ref.
  provider.failAll = true;
  const all = await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef) }, metaA());
  assert.equal(all.body.status, "failed");
  assert.equal(all.body.exitCode, 1);
  assert.equal(all.body.data, null);
  assert.deepEqual(all.body.issues.map((i: any) => [i.code, i.scope]), [["ENDPOINT_UNKNOWN", TARGET.entryRef], ["ENDPOINT_UNKNOWN", R2.entryRef]]);
  assert.deepEqual(findRestricted(maskRequestId(all.raw, all.body.requestId)), []);
  provider.failAll = false;
  // Missing + fault with no usable fact -> failed (a fault happened; nothing to trust).
  provider.ep.revoke(R3.entryRef);
  provider.failNext = true;
  const mf = await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R3.entryRef) }, metaA());
  assert.equal(mf.body.status, "failed");
  assert.equal(mf.body.data, null);
  assert.deepEqual(mf.body.issues.map((i: any) => i.code), ["ENDPOINT_UNKNOWN", "REFERENCE_MISSING"]);
  provider.ep = makeEndpoint();
  provider.failNext = false;
  // Capability closed mid-life: tool not exposed, well-formed call -> CAPABILITY_NOT_AVAILABLE, zero queries.
  const before = provider.lookups.length;
  server.closeReferenceCapability();
  assert.equal((await listTools(server)).length, 12, "closed: no reference tool");
  assertDenied(await callTool(server, "reference_check", { references: refs(TARGET.entryRef) }, metaA()), "closed-check", "CAPABILITY_NOT_AVAILABLE");
  assertDenied(await callTool(server, "reference_verify", { references: expected(TARGET.entryRef, "v3") }, metaA()), "closed-verify", "CAPABILITY_NOT_AVAILABLE");
  assert.equal(provider.lookups.length, before, "closed: zero queries");
  // Unapproved vs closed are different answers: re-open (old approval dead) -> unapproved is SCOPE_DENIED.
  server.openReferenceCapability(provider);
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0, "re-open never revives the old approval");
  assertDenied(await callTool(server, "reference_check", { references: refs(TARGET.entryRef) }, metaA()), "reopened-unapproved");
  assert.equal(provider.lookups.length, before);
  assert.equal((await approveSet(server, { referenceTargets: [TARGET.entryRef] })).approved, true, "a new approval is needed");
  assert.equal((await callTool(server, "reference_check", { references: refs(TARGET.entryRef) }, metaA())).body.status, "ok");
  assert.equal(provider.lookups.length, before + 1, "the new approval re-queries the end");
});

test("B1-8 撤权与回退：批量在途撤销/关闭后不再查询后续项且不交付；按 ID 定向撤销不误伤独立批准；目标歧义零副作用；待确认撤回；过期与会话隔离", async (t) => {
  const dir = temp(t, "sfde-b1-ws2-");
  const ws = await makeInitializedWs(t, join(dir, "ws"), TARGET.enterpriseRef);
  const provider = new SyntheticProvider(makeEndpoint());
  const { server, state } = makeServer(t);
  server.openReferenceCapability(provider);
  assert.equal((await server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: TARGET.projectScope, candidateRoot: ws, context: SESSION_A })).approved, true);
  const grantId = server.store.getActiveGrant(SESSION_A).grantId;
  const fsBefore = fsSnapshot(ws);
  const tablesBefore = tableCounts(ws);
  const ap = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef, R3.entryRef], referenceOperations: [VERIFY] });
  assert.equal(ap.approved, true);
  const id = ap.referenceApproval.referenceApprovalId;
  const before = workspaceState(ws, provider.ep, server, SESSION_A);

  // (a) In-flight targeted revoke by id while item 1 is being read: items 2-3 are never queried, nothing delivered.
  let release!: () => void;
  provider.gateOnce = new Promise<void>((res) => { release = res; });
  const lookups0 = provider.lookups.length;
  const inflight = callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v3"), withExpected(R2.entryRef, "v9"), withExpected(R3.entryRef, "v1")] }, metaA());
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(provider.lookups.length, lookups0 + 1, "item 1 is being read");
  const rv = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: id });
  assert.equal(rv.ok, true, JSON.stringify(rv));
  assert.deepEqual(rv.revokedApprovalIds, [id]);
  release();
  const r = await inflight;
  assertDenied(r, "in-flight-batch-revoked");
  assert.match(r.body.issues[0].message, /不予交付/);
  assert.equal(provider.lookups.length, lookups0 + 1, "later items were not queried after the revoke");
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 0, "approval gone");
  assert.equal(server.store.getActiveGrant(SESSION_A)?.grantId, grantId, "workspace grant untouched");
  // The same approval is dead for later requests (zero queries); a new approval re-queries all three.
  const lookups1 = provider.lookups.length;
  assertDenied(await callTool(server, "reference_verify", { references: expected(TARGET.entryRef, "v3") }, metaA()), "after-revoke");
  assert.equal(provider.lookups.length, lookups1);
  const ap2 = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef, R3.entryRef], referenceOperations: [CHECK, VERIFY] });
  assert.notEqual(ap2.referenceApproval.referenceApprovalId, id, "a genuinely new approval");
  const again = await callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v3"), withExpected(R2.entryRef, "v9"), withExpected(R3.entryRef, "v1")] }, metaA());
  assert.equal(again.body.status, "partial");
  assert.equal(provider.lookups.length, lookups1 + 3, "new approval re-queries the whole batch");

  // (b) In-flight capability close: later items not queried, nothing delivered, tool hidden, old approval dead.
  provider.gateOnce = new Promise<void>((res) => { release = res; });
  const lookups2 = provider.lookups.length;
  const inflight2 = callTool(server, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef) }, metaA());
  await new Promise((r) => setTimeout(r, 30));
  server.closeReferenceCapability();
  release();
  assertDenied(await inflight2, "in-flight-batch-closed");
  assert.equal(provider.lookups.length, lookups2 + 1, "item 2 not queried after close");
  assert.equal((await listTools(server)).length, 12);
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0);
  // Re-open with a provider that now serves v4: old approval stays dead; a new approval reads v4.
  const ep4 = makeEndpoint();
  ep4.setVersion(TARGET.entryRef, "v4");
  const provider4 = new SyntheticProvider(ep4);
  server.openReferenceCapability(provider4);
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0, "re-open does not restore old approvals");
  assertDenied(await callTool(server, "reference_verify", { references: expected(TARGET.entryRef, "v3") }, metaA()), "reopened-old-approval-dead");
  assert.equal(provider4.lookups.length, 0);
  const apV4 = await approveSet(server, { referenceTargets: [TARGET.entryRef], referenceOperations: [VERIFY] });
  assert.equal(apV4.approved, true);
  const v4 = await callTool(server, "reference_verify", { references: expected(TARGET.entryRef, "v3") }, metaA());
  assert.equal(v4.body.data.items[0].versionState, "changed", "new approval re-queries the current original end (v4 != expected v3; the raw v4 itself is not returned)");
  assert.equal(v4.body.issues[0].code, "VERSION_CHANGED");
  assert.equal(maskRequestId(v4.raw, v4.body.requestId).includes("v4"), false);
  assert.equal(fsSnapshot(ws), fsBefore, "workspace files unchanged by every batch flow above");
  assert.equal(tableCounts(ws), tablesBefore, "SQLite rows unchanged by every batch flow above");
  assert.equal(server.store.getActiveGrant(SESSION_A)?.grantId, grantId, "workspace grant untouched by every batch flow above");

  // (c) Targeted revoke by id never touches an independent approval of another set; by target hits the one that contains it.
  const x = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [CHECK] });
  const y = await approveSet(server, { referenceTargets: [R3.entryRef], referenceOperations: [CHECK] });
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 3, "verify {r1} + check {r1,r2} + check {r3}: independent");
  const rvX = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: x.referenceApproval.referenceApprovalId });
  assert.equal(rvX.revoked, true);
  assert.deepEqual(rvX.revokedApprovalIds, [x.referenceApproval.referenceApprovalId]);
  assert.equal(server.store.findActiveReferenceApprovalById(y.referenceApproval.referenceApprovalId)?.referenceApprovalId, y.referenceApproval.referenceApprovalId, "independent approval untouched");
  assert.equal((await callTool(server, "reference_check", { references: refs(R3.entryRef) }, metaA())).body.status, "ok");
  const rvByTarget = await server.handleControlCommand({ cmd: "revoke", referenceTarget: R3.entryRef, context: SESSION_A });
  assert.equal(rvByTarget.revoked, true, "unique containing approval is revoked by target");
  assert.deepEqual(rvByTarget.revokedApprovalIds, [y.referenceApproval.referenceApprovalId]);
  assert.ok(rvByTarget.message.includes("整项撤销"));
  // (d) Two independent set approvals of the SAME purpose both contain r1 -> revoke by target is ambiguous, zero side effects.
  assert.equal((await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: apV4.referenceApproval.referenceApprovalId })).revoked, true, "clear the earlier single-target verify approval first");
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 0, "(d) starts from a clean approval set");
  const s1 = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [VERIFY] });
  const s2 = await approveSet(server, { referenceTargets: [TARGET.entryRef, R3.entryRef], referenceOperations: [VERIFY], purpose: "verify-set-two" });
  assert.equal(s1.approved && s2.approved, true);
  const amb1 = await server.handleControlCommand({ cmd: "revoke", referenceTarget: TARGET.entryRef, context: SESSION_A });
  assert.equal(amb1.code, "REFERENCE_APPROVAL_AMBIGUOUS", "different purposes");
  const rvS1 = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: s1.referenceApproval.referenceApprovalId });
  assert.equal(rvS1.revoked, true);
  const s3 = await approveSet(server, { referenceTargets: [TARGET.entryRef, R3.entryRef, R2.entryRef], referenceOperations: [VERIFY], purpose: "verify-set-two" });
  assert.equal(s3.approved, true);
  const idsBefore = server.store.listActiveReferenceApprovals(SESSION_A).map((a: any) => a.referenceApprovalId).sort();
  const amb2 = await server.handleControlCommand({ cmd: "revoke", referenceTarget: TARGET.entryRef, context: SESSION_A });
  assert.equal(amb2.ok, false);
  assert.equal(amb2.revoked, false);
  assert.equal(amb2.code, "REFERENCE_APPROVAL_AMBIGUOUS", "same purpose, different target sets: independent approvals are never revoked together by target");
  assert.equal(amb2.matchCount, 2);
  assert.deepEqual(amb2.candidates.map((c: any) => c.referenceApprovalId).sort(), [s2.referenceApproval.referenceApprovalId, s3.referenceApproval.referenceApprovalId].sort());
  assert.deepEqual(amb2.candidates.map((c: any) => c.targetCount).sort(), [2, 3]);
  assert.ok(amb2.message.includes("目标集合或操作子集不同"));
  assert.deepEqual(server.store.listActiveReferenceApprovals(SESSION_A).map((a: any) => a.referenceApprovalId).sort(), idsBefore, "ambiguous revoke changed nothing");
  const serveS2 = await callTool(server, "reference_verify", { references: expected(TARGET.entryRef, "v4"), purpose: "verify-set-two" }, metaA());
  assert.equal(serveS2.body.status, "ok", "the tighter approval still serves its subset");
  assert.equal(serveS2.body.authorization.referenceApproval.referenceApprovalId, s2.referenceApproval.referenceApprovalId);
  const serveS3 = await callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v4"), withExpected(R2.entryRef, "v9")], purpose: "verify-set-two" }, metaA());
  assert.equal(serveS3.body.status, "ok", "the wider approval still serves the subset only it covers");
  assert.equal(serveS3.body.authorization.referenceApproval.referenceApprovalId, s3.referenceApproval.referenceApprovalId);
  const rvS3 = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: s3.referenceApproval.referenceApprovalId });
  assert.equal(rvS3.revoked, true);
  const uniqueAgain = await server.handleControlCommand({ cmd: "revoke", referenceTarget: TARGET.entryRef, context: SESSION_A });
  assert.equal(uniqueAgain.revoked, true, "after the by-id revoke the target is unique again");
  assert.deepEqual(uniqueAgain.revokedApprovalIds, [s2.referenceApproval.referenceApprovalId]);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 0);

  // (e) Pending confirmation of a set approval: revoke by one of its targets cancels it; the late confirm never commits.
  let confirm!: () => void;
  state.behavior = () => new Promise((resolve) => { confirm = () => resolve({ kind: "approved" }); });
  const pending = approveSet(server, { referenceTargets: [R2.entryRef, R3.entryRef], referenceOperations: [CHECK] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(state.dialogInputs.at(-1).referenceInspect.targetRefs.join(","), `${R2.entryRef},${R3.entryRef}`, "the dialog shows the whole set before the user decides");
  const rvPending = await server.handleControlCommand({ cmd: "revoke", referenceTarget: R3.entryRef, context: SESSION_A });
  assert.equal(rvPending.revoked, true);
  assert.equal(rvPending.canceledPendingConfirmations, 1);
  confirm();
  state.behavior = { kind: "approved" };
  const late = await pending;
  assert.equal(late.approved, false);
  assert.equal(late.code, "SUPERSEDED");
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 0);
  // (f) Approved + waiting renewal of the IDENTICAL scope is one logical item: revoke by target covers both.
  const o = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [CHECK] });
  assert.equal(o.approved, true);
  state.behavior = () => new Promise((resolve) => { confirm = () => resolve({ kind: "approved" }); });
  const renewal = approveSet(server, { referenceTargets: [R2.entryRef, TARGET.entryRef], referenceOperations: [CHECK] });
  await new Promise((r) => setTimeout(r, 20));
  const rvRenewal = await server.handleControlCommand({ cmd: "revoke", referenceTarget: R2.entryRef, context: SESSION_A });
  assert.equal(rvRenewal.code, "OK", JSON.stringify(rvRenewal));
  assert.equal(rvRenewal.revoked, true);
  assert.deepEqual(rvRenewal.revokedApprovalIds, [o.referenceApproval.referenceApprovalId]);
  assert.equal(rvRenewal.canceledPendingConfirmations, 1);
  confirm();
  state.behavior = { kind: "approved" };
  assert.equal((await renewal).approved, false);
  // (g) Expiry: after the 30-minute ceiling the batch is refused with zero queries; session isolation holds.
  const { server: s2server, advance } = makeServer(t);
  const provider2 = new SyntheticProvider(makeEndpoint());
  s2server.openReferenceCapability(provider2);
  const exp = await s2server.handleControlCommand({ cmd: "approve", referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [CHECK, VERIFY], purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  assert.equal(exp.approved, true);
  assert.equal(exp.referenceApproval.expiresAt - s2server.store.nowFn(), DEFAULT_REFERENCE_APPROVAL_TTL_MS, "exactly the 30-minute ceiling");
  assert.equal((await callTool(s2server, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef) }, metaB())).body.issues[0].code, "SCOPE_DENIED", "other session: no cross-session fallback");
  assert.equal(provider2.lookups.length, 0);
  advance(DEFAULT_REFERENCE_APPROVAL_TTL_MS + 1);
  assertDenied(await callTool(s2server, "reference_check", { references: refs(TARGET.entryRef) }, metaA()), "expired");
  assert.equal(provider2.lookups.length, 0, "expired: zero queries");
  // B1-FIX R02: a renewal of the same FULL scope (context + enterprise + project + purpose + set + subset) replaces the old approval (A rule).
  const re1 = await s2server.handleControlCommand({ cmd: "approve", referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [CHECK, VERIFY], purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  const re2 = await s2server.handleControlCommand({ cmd: "approve", referenceTargets: [R2.entryRef, TARGET.entryRef], referenceOperations: ["verify", "check"], purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  assert.equal(re1.approved && re2.approved, true);
  assert.equal(s2server.store.listActiveReferenceApprovals(SESSION_A).length, 1, "same context + enterprise + project + purpose + set + subset replaces (order-insensitive)");
  assert.equal(s2server.store.listActiveReferenceApprovals(SESSION_A)[0].projectScope, TARGET.projectScope);
  const re3 = await s2server.handleControlCommand({ cmd: "approve", referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [CHECK], purpose: TARGET.purpose, projectScope: OTHER_PROJECT, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  // B1-FIX R02: another project in the SAME session is refused before any dialog; the existing approval is untouched.
  assert.equal(re3.approved, false);
  assert.equal(re3.code, "REFERENCE_SCOPE_CONFLICT");
  assert.equal(s2server.store.listActiveReferenceApprovals(SESSION_A).length, 1, "the other-project request committed nothing");
  const re4 = await s2server.handleControlCommand({ cmd: "approve", referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [CHECK], purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  assert.equal(re4.approved, true);
  assert.equal(s2server.store.listActiveReferenceApprovals(SESSION_A).length, 2, "a different operation subset of the SAME scope is an independent approval");
  assert.equal((await callTool(s2server, "reference_check", { references: refs(TARGET.entryRef) }, metaA())).body.authorization.referenceApproval.operations.join(","), CHECK, "the tightest covering approval (check-only) is used for a check");
  assert.equal((await callTool(s2server, "reference_verify", { references: expected(TARGET.entryRef, "v3") }, metaA())).body.authorization.referenceApproval.operations.join(","), `${CHECK},${VERIFY}`);
  // (h) Expiry while item 1 of a batch is being read: later items are not queried and nothing is delivered.
  const providerH = new SyntheticProvider(makeEndpoint());
  const { server: hs, advance: advanceH } = makeServer(t);
  hs.openReferenceCapability(providerH);
  const hOK = await hs.handleControlCommand({ cmd: "approve", referenceTargets: [TARGET.entryRef, R2.entryRef, R3.entryRef], referenceOperations: [CHECK], purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  assert.equal(hOK.approved, true);
  let releaseH!: () => void;
  providerH.gateOnce = new Promise<void>((res) => { releaseH = res; });
  const h0 = providerH.lookups.length;
  const hInflight = callTool(hs, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef, R3.entryRef) }, metaA());
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(providerH.lookups.length, h0 + 1, "item 1 is being read");
  advanceH(DEFAULT_REFERENCE_APPROVAL_TTL_MS + 1);
  releaseH();
  assertDenied(await hInflight, "in-flight-batch-expired");
  assert.equal(providerH.lookups.length, h0 + 1, "later items were not queried after expiry");
  assert.equal(hs.store.listActiveReferenceApprovals(SESSION_A).length, 0, "expired approval is gone");
});

test("B1-9 C04 处理器层（进程内 broker）：通配/普通读写/另一引用操作的动作不授；批准缺操作子集或目标集合缺项即整批拒绝；均零查询", async (t) => {
  const ep = makeEndpoint();
  const provider = new SyntheticProvider(ep);
  const { server } = makeServer(t);
  server.openReferenceCapability(provider);
  const ap = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [CHECK, VERIFY] });
  const approval = server.store.findActiveReferenceApprovalById(ap.referenceApproval.referenceApprovalId)!;
  const endpoints = server.referenceEndpoints;
  const reg = createDefaultRegistry(qoderPkgRoot);
  const run = async (label: string, argv: [string, string], actions: string[], hostContext: Record<string, unknown> | undefined, input: Record<string, unknown>, bindingOver: Record<string, unknown> = {}) => {
    const broker = new HostBindingBroker({ hostKind: "qoder" });
    const ref = broker.addBinding({ host: "qoder", sessionId: SESSION_A, projectScope: TARGET.projectScope, allowedRoots: [], actions, expiresAt: Date.now() + 60_000, enterpriseRef: TARGET.enterpriseRef, ...bindingOver });
    try {
      const out = await runCliRequest({ registry: reg, argv, packageRoot: qoderPkgRoot, rawInput: JSON.stringify({ contractVersion: 1, requestId: `h-${label}`, bindingRef: ref, input }), bindingResolver: broker.createOperationResolver(requiredActionForOperation), hostContext });
      return { response: out.response as any, exitCode: out.exitCode, audit: broker.audit.slice(-1)[0] };
    } finally { broker.revoke(ref); }
  };
  const live = endpoints.current!;
  const hc = (over: Record<string, unknown> = {}) => ({ reference: { approval, provider, capabilityGeneration: live.generation, endpoints, ...over } });
  const input = { references: refs(TARGET.entryRef, R2.entryRef) };
  for (const actions of [["read"], ["workspace.read", "workspace.write"], ["*"], [INSPECT], ["reference.*"]]) {
    const r = await run(`act-${actions.join("+")}`, ["reference", "check"], actions, hc(), input);
    assert.equal(r.response.issues[0].code, "SCOPE_DENIED", `${actions}: denied`);
    assert.equal(r.audit.reason, "action_denied", `${actions}: broker denies (wildcard and other reference actions never cover check)`);
  }
  const cross = await run("cross", ["reference", "verify"], [CHECK], hc(), { references: expected(TARGET.entryRef, "v3") });
  assert.equal(cross.response.issues[0].code, "SCOPE_DENIED", "check action never covers verify");
  const mismatches = [
    [hc({ approval: { ...approval, operations: [VERIFY] } }), /operation_denied/],
    [hc({ approval: { ...approval, targetRefs: [R2.entryRef] } }), /target_denied/],
    [hc({ approval: { ...approval, contextKey: SESSION_B } }), /subject_denied/],
    [hc({ approval: { ...approval, enterpriseRef: OTHER_ENTERPRISE } }), /scope_denied/],
    [hc({ approval: { ...approval, expiresAt: Date.now() - 1 } }), /approval_expired/],
    [hc({ approval: { ...approval, sessionBound: false } }), /approval_scope_invalid/],
    [hc({ approval: { ...approval, targetRefs: [] } }), /approval_scope_invalid/],
    [undefined, /approval_missing/],
  ] as const;
  for (const [hostContext, re] of mismatches) {
    const r = await run("mismatch", ["reference", "check"], [CHECK], hostContext as Record<string, unknown> | undefined, input);
    assert.equal(r.response.issues[0].code, "SCOPE_DENIED");
    assert.match(r.response.issues[0].message, re);
    assert.equal(r.response.data, null);
    assert.equal(JSON.stringify(r.response).includes(TARGET.owner), false);
  }
  const wrongPurpose = await run("purpose", ["reference", "check"], [CHECK], hc(), { ...input, purpose: WRONG_PURPOSE });
  assert.match(wrongPurpose.response.issues[0].message, /purpose_denied/);
  const wrongSubject = await run("bind-subject", ["reference", "check"], [CHECK], hc(), input, { sessionId: SESSION_B });
  assert.match(wrongSubject.response.issues[0].message, /subject_denied/);
  assert.equal(provider.lookups.length, 0, "nothing reached the end");
  const okH = await run("ok", ["reference", "check"], [CHECK], hc(), input);
  assert.equal(okH.response.status, "ok");
  assert.equal(okH.exitCode, 0);
  assert.equal(provider.lookups.length, 2);
  const closed = await run("closed", ["reference", "verify"], [VERIFY], hc({ provider: null, endpoints: new ReferenceEndpointRegistry() }), { references: expected(TARGET.entryRef, "v3") });
  assert.equal(closed.response.issues[0].code, "CAPABILITY_NOT_AVAILABLE", "closed capability is reported only after a full approval match");
  const stale = await run("stale-gen", ["reference", "verify"], [VERIFY], hc({ capabilityGeneration: live.generation - 1 }), { references: expected(TARGET.entryRef, "v3") });
  assert.match(stale.response.issues[0].message, /capability_changed/);
  assert.equal(provider.lookups.length, 2, "closed/stale never looked up");
});

test("B1-10 控制入口客户端校验（无需实例）：多目标/操作子集在发送前校验，--op 非法、重复目标、revoke 多项、switch 均拒绝；用法列出 B1 形式", async (t) => {
  const dir = temp(t, "sfde-b1-ctl-");
  const runControl = async (args: string[]) => {
    const prev = process.env.SFDE_MCP_CONTROL_DIR;
    process.env.SFDE_MCP_CONTROL_DIR = dir;
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (s: unknown) => { out.push(String(s)); return true; };
    try {
      const code = await controlMain(args);
      return { code, text: out.join("") };
    } finally {
      (process.stdout as any).write = orig;
      if (prev === undefined) delete process.env.SFDE_MCP_CONTROL_DIR; else process.env.SFDE_MCP_CONTROL_DIR = prev;
    }
  };
  const full = ["--reference", TARGET.entryRef, "--reference", R2.entryRef, "--op", "check,verify", "--purpose", TARGET.purpose, "--project", TARGET.projectScope, "--enterprise", TARGET.enterpriseRef];
  // No running instance: nothing is sent; the client validates the scope first and says so.
  const noInstance = await runControl(["approve", ...full, "--json"]);
  assert.equal(noInstance.code, 1);
  const nj = JSON.parse(noInstance.text);
  assert.equal(nj.approved, false);
  assert.equal(nj.message.includes("未发起引用专项批准"), true);
  const badOp = await runControl(["approve", ...full, "--op", "inspect,foo", "--json"]);
  assert.equal(JSON.parse(badOp.text).code, "REFERENCE_SCOPE_INVALID");
  assert.equal(JSON.parse(badOp.text).approved, false);
  const dupTarget = await runControl(["approve", "--reference", TARGET.entryRef, "--reference", TARGET.entryRef, "--purpose", TARGET.purpose, "--project", TARGET.projectScope, "--enterprise", TARGET.enterpriseRef, "--json"]);
  assert.equal(JSON.parse(dupTarget.text).code, "REFERENCE_SCOPE_INVALID");
  const missing = await runControl(["approve", "--reference", TARGET.entryRef, "--op", "check", "--json"]);
  assert.equal(JSON.parse(missing.text).code, "REFERENCE_SCOPE_REQUIRED");
  const asSwitch = await runControl(["switch", ...full, "--json"]);
  assert.equal(JSON.parse(asSwitch.text).code, "INVALID_SWITCH_REFERENCE");
  const multiRevoke = await runControl(["revoke", "--reference", TARGET.entryRef, "--reference", R2.entryRef, "--json"]);
  assert.equal(JSON.parse(multiRevoke.text).code, "INVALID_INPUT", "revoke --reference takes exactly one id or target");
  const opRevoke = await runControl(["revoke", "--reference", TARGET.entryRef, "--op", "check", "--json"]);
  assert.equal(JSON.parse(opRevoke.text).code, "INVALID_INPUT");
  const withAll = await runControl(["revoke", "--reference", "refa_x", "--all", "--json"]);
  assert.equal(JSON.parse(withAll.text).code, "INVALID_INPUT");
  const help = await runControl(["--help"]);
  assert.equal(help.code, 0);
  for (const s of ["approve --reference <ref> [--reference <ref> ...] [--op inspect|check|verify ...] --purpose <purpose> --project <项目范围> --enterprise <企业>", "默认仅 reference.inspect", "最多 32 条", "互不包含", "范围内可核验任意子集", "多项批准不拼接", "revoke --reference <approvalId或目标ref>", "目标集合或操作子集不同的独立批准同样不撤销"]) {
    assert.equal(help.text.includes(s), true, `usage documents ${s}`);
  }
  // What the client WOULD send for a valid set request is exactly the B1 wire form the server validates.
  const server = new WorkspaceMcpServer({ enableControlSocket: false, packageRoot: qoderPkgRoot, cwd: tmpdir(), dialogRunner: async () => ({ kind: "approved" }) });
  try {
    server.openReferenceCapability(new SyntheticProvider(makeEndpoint()));
    const wire = { cmd: "approve", referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [CHECK, VERIFY], purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A };
    const res = await server.handleControlCommand(wire);
    assert.equal(res.approved, true, JSON.stringify(res));
    assert.deepEqual(res.referenceApproval.operations, [CHECK, VERIFY]);
  } finally { server.stop(); }
});

// ---------------------------------------------------------------------------------------------
// B03-1C-02-B1-FIX (R01–R04 + random false positive). Same shipped modules, same substitutions.
// ---------------------------------------------------------------------------------------------

test("B1-FIX-1 调用绑定 60s（确定性时钟）：首项用时 61000ms 后不查后续项且不交付；59999 仍有效、60000/61000 失效；异常返回同样核对；重试获新绑定", async (t) => {
  // Deterministic clock for the whole process: the shipped adapter signs the call binding with Date.now().
  let wall = 1_760_000_000_000;
  t.mock.method(Date, "now", () => wall);
  const provider = new SyntheticProvider(makeEndpoint());
  const { server } = makeServer(t, { nowFn: () => wall });
  server.openReferenceCapability(provider);
  const ap = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef, R3.entryRef], referenceOperations: [CHECK, VERIFY, INSPECT] });
  assert.equal(ap.approved, true);
  const three = { references: [withExpected(TARGET.entryRef, "v3"), withExpected(R2.entryRef, "v9"), withExpected(R3.entryRef, "v1")] };
  /** One call whose FIRST lookup is gated; the clock advances by `elapsedMs` while that item is being read. */
  const run = async (name: string, args: Record<string, unknown>, elapsedMs: number, fail = false) => {
    let release!: () => void;
    provider.gateOnce = new Promise<void>((res) => { release = res; });
    provider.failNext = fail;
    const before = provider.lookups.length;
    const startedAt = wall;
    const p = callTool(server, name, args, metaA());
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(provider.lookups.length, before + 1, `${name}: item 1 is being read`);
    wall = startedAt + elapsedMs;
    release();
    const r = await p;
    return { r, queried: provider.lookups.length - before };
  };
  // 59999 ms: the binding is still alive -> the whole batch is queried and delivered.
  const ok59 = await run("reference_verify", three, 59_999);
  assert.equal(ok59.r.body.status, "partial", JSON.stringify(ok59.r.body));
  assert.equal(ok59.r.body.exitCode, 2);
  assert.equal(ok59.queried, 3, "59.999 s: later items still queried");
  // 60000 ms: the binding expired exactly at its 60 s -> stop, later items not queried, nothing delivered.
  const at60 = await run("reference_verify", three, 60_000);
  assertDenied(at60.r, "binding-expired-60000");
  assert.match(at60.r.body.issues[0].message, /不予交付/);
  assert.equal(at60.queried, 1, "item 2 was not queried after the call binding expired");
  // 61000 ms (the reported case): the same, for check as well.
  const at61 = await run("reference_check", { references: refs(TARGET.entryRef, R2.entryRef, R3.entryRef) }, 61_000);
  assertDenied(at61.r, "binding-expired-61000");
  assert.equal(at61.queried, 1, "reported case: 61 s on item 1 -> item 2 never queried, nothing delivered");
  // Exceptional return after expiry is checked too: SCOPE_DENIED (discarded), not failed/ENDPOINT_UNKNOWN.
  const failed61 = await run("reference_check", { references: refs(TARGET.entryRef, R2.entryRef) }, 61_000, true);
  assertDenied(failed61.r, "exception-after-expiry");
  assert.equal(failed61.queried, 1);
  // inspect: a single late result is discarded the same way.
  const ins = await run("reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, 61_000);
  assertDenied(ins.r, "inspect-late-result");
  // Retry: a NEW call gets a NEW 60 s binding (the approval itself was never extended or revoked) and succeeds.
  const before = provider.lookups.length;
  const retry = await callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v3"), withExpected(R2.entryRef, "v9")] }, metaA());
  assert.equal(retry.body.status, "ok");
  assert.equal(provider.lookups.length, before + 2);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 1, "the binding expiry never touched the 30-minute approval");
  assert.equal((await server.handleControlCommand({ cmd: "status", context: SESSION_A })).status.referenceApprovals.length, 1);
});

test("B1-FIX-2 同会话单一企业/项目范围：第二范围在访问前拒绝且无副作用、不自动选取；撤销后重批；旧权、在途、迟到确认失效；撤新权不恢复旧权；同范围最窄覆盖仍可选", async (t) => {
  const provider = new SyntheticProvider(makeEndpoint());
  const { server, state } = makeServer(t);
  server.openReferenceCapability(provider);
  // Enterprise A / project 1: [r1 "shared", r2 "extra"], purpose P.
  const first = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef], referenceOperations: [CHECK, INSPECT] });
  assert.equal(first.approved, true);
  const firstId = first.referenceApproval.referenceApprovalId;
  // Same session + same purpose, ANOTHER project: refused before any dialog / epoch change; nothing changes.
  const dialogsBefore = state.dialogInputs.length;
  const statusBefore = JSON.stringify((await server.handleControlCommand({ cmd: "status", context: SESSION_A })).status);
  const conflict = await approveSet(server, { referenceTargets: [TARGET.entryRef], projectScope: OTHER_PROJECT });
  assert.equal(conflict.approved, false);
  assert.equal(conflict.code, "REFERENCE_SCOPE_CONFLICT");
  assert.deepEqual(conflict.conflictingApprovalIds, [firstId]);
  assert.match(conflict.message, /revoke --reference/);
  assert.equal(state.dialogInputs.length, dialogsBefore, "no dialog for the conflicting scope");
  assert.equal(JSON.stringify((await server.handleControlCommand({ cmd: "status", context: SESSION_A })).status), statusBefore, "status unchanged: nothing superseded, revoked or committed");
  assert.deepEqual(server.store.listActiveReferenceApprovals(SESSION_A).map((a) => a.referenceApprovalId), [firstId]);
  // Another enterprise in the same session: the same refusal.
  const conflictEnt = await approveSet(server, { referenceTargets: [TARGET.entryRef], enterpriseHint: OTHER_ENTERPRISE });
  assert.equal(conflictEnt.approved, false);
  assert.equal(conflictEnt.code, "REFERENCE_SCOPE_CONFLICT");
  assert.equal(state.dialogInputs.length, dialogsBefore);
  // The original scope still serves its own subset; a request never drifts to another scope.
  const served = await callTool(server, "reference_check", { references: refs(TARGET.entryRef) }, metaA());
  assert.equal(served.body.status, "ok");
  assert.equal(served.body.authorization.referenceApproval.referenceApprovalId, firstId);
  assert.ok(provider.lookups.every((l) => l.projectScope === TARGET.projectScope && l.enterpriseRef === TARGET.enterpriseRef), "only the approved scope was ever queried");
  // In flight on the old scope: the other scope is still refused (no supersede); the explicit revoke of the
  // old scope kills the in-flight result; only then can the new scope be approved.
  let release!: () => void;
  provider.gateOnce = new Promise<void>((res) => { release = res; });
  const lookups0 = provider.lookups.length;
  const inflight = callTool(server, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef) }, metaA());
  await new Promise((r) => setTimeout(r, 20));
  const conflictInflight = await approveSet(server, { referenceTargets: [TARGET.entryRef], projectScope: OTHER_PROJECT });
  assert.equal(conflictInflight.code, "REFERENCE_SCOPE_CONFLICT");
  const rv = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: firstId });
  assert.equal(rv.revoked, true, JSON.stringify(rv));
  release();
  assertDenied(await inflight, "old-scope-in-flight-not-delivered");
  assert.equal(provider.lookups.length, lookups0 + 1, "old scope: item 2 not queried after its revoke");
  const second = await approveSet(server, { referenceTargets: [TARGET.entryRef], projectScope: OTHER_PROJECT });
  assert.equal(second.approved, true, "after the explicit revoke the new scope can be approved");
  assert.equal(second.referenceApproval.projectScope, OTHER_PROJECT);
  // Revoking the NEW scope restores nothing of the old one: both are gone, zero queries.
  const rv2 = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: second.referenceApproval.referenceApprovalId });
  assert.equal(rv2.revoked, true);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 0, "no scope left: the old one is not restored");
  const lookups1 = provider.lookups.length;
  assertDenied(await callTool(server, "reference_check", { references: refs(TARGET.entryRef) }, metaA()), "old-scope-not-restored");
  assert.equal(provider.lookups.length, lookups1, "zero queries without an approval");
  // Late confirmation: a pending renewal of the old scope is canceled by the targeted revoke and can never
  // commit; afterwards the other scope may be approved (no auto-selection, no resurrection).
  const third = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef], projectScope: TARGET.projectScope });
  assert.equal(third.approved, true);
  let confirm!: () => void;
  state.behavior = () => new Promise((resolve) => { confirm = () => resolve({ kind: "approved" }); });
  const pendingRenewal = approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef], projectScope: TARGET.projectScope });
  await new Promise((r) => setTimeout(r, 20));
  const rvPending = await server.handleControlCommand({ cmd: "revoke", referenceTarget: R2.entryRef, context: SESSION_A });
  assert.equal(rvPending.revoked, true, JSON.stringify(rvPending));
  assert.equal(rvPending.canceledPendingConfirmations, 1);
  confirm();
  state.behavior = { kind: "approved" };
  const late = await pendingRenewal;
  assert.equal(late.approved, false);
  assert.equal(late.code, "SUPERSEDED");
  const fourth = await approveSet(server, { referenceTargets: [TARGET.entryRef], projectScope: OTHER_PROJECT });
  assert.equal(fourth.approved, true);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 1);
  // Same scope: the narrowest single approval that covers the whole request is still selected; never merged.
  assert.equal((await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: fourth.referenceApproval.referenceApprovalId })).revoked, true);
  const tight = await approveSet(server, { referenceTargets: [TARGET.entryRef], projectScope: TARGET.projectScope, purpose: "p-narrow" });
  const wide = await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef], projectScope: TARGET.projectScope, purpose: "p-narrow" });
  assert.equal(tight.approved && wide.approved, true, "same scope: independent approvals coexist");
  assert.equal((await callTool(server, "reference_check", { references: refs(TARGET.entryRef), purpose: "p-narrow" }, metaA())).body.authorization.referenceApproval.referenceApprovalId, tight.referenceApproval.referenceApprovalId, "narrowest covering approval");
  assert.equal((await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef), purpose: "p-narrow" }, metaA())).body.authorization.referenceApproval.referenceApprovalId, wide.referenceApproval.referenceApprovalId, "only the wide one covers both; never stitched");
});

test("B1-FIX-3 空白版本：显式空白 expectedVersion 在访问前 INVALID_INPUT 整批零查询；原端空白版本三操作按 null 未知，verify 无期望或无证据不可 matched；合法版本原值不改写", async (t) => {
  const ep = makeEndpoint();
  ep.setVersion(R3.entryRef, " ");
  ep.setVersion(R2.entryRef, " v9 ");
  const provider = new SyntheticProvider(ep);
  const { server } = makeServer(t);
  server.openReferenceCapability(provider);
  assert.equal((await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef, R3.entryRef], referenceOperations: [CHECK, VERIFY, INSPECT] })).approved, true);
  // Explicit whitespace expectation: INVALID_INPUT for the WHOLE batch, before any authorization question, zero queries.
  for (const [name, args] of [
    ["reference_check", { references: [{ ref: TARGET.entryRef, expectedVersion: " " }] }],
    ["reference_check", { references: [withExpected(TARGET.entryRef, "v3"), { ref: R2.entryRef, expectedVersion: "  " }] }],
    ["reference_verify", { references: [{ ref: TARGET.entryRef, expectedVersion: " " }] }],
    ["reference_verify", { references: [{ ref: TARGET.entryRef, expectedVersion: "\t" }] }],
  ] as const) {
    const r = await callTool(server, name, args, metaA());
    assert.equal(r.body.issues[0].code, "INVALID_INPUT", `${name} ${JSON.stringify(args)}`);
    assert.equal(r.body.status, "blocked");
    assert.equal(r.body.exitCode, 3);
    assert.equal(r.body.data, null);
    assert.equal(r.body.authorization?.granted, false);
  }
  assert.equal(provider.lookups.length, 0, "whitespace expectation: zero queries, whole batch");
  // The reported case (single-space expectation AND single-space original version) can no longer be matched/ok.
  const former = await callTool(server, "reference_verify", { references: [{ ref: R3.entryRef, expectedVersion: " " }] }, metaA());
  assert.equal(former.body.issues[0].code, "INVALID_INPUT");
  assert.equal(provider.lookups.length, 0);
  // Handler level (in-process broker, no approval in the context): input is refused BEFORE the approval question.
  const reg = createDefaultRegistry(qoderPkgRoot);
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const ref = broker.addBinding({ host: "qoder", sessionId: SESSION_A, projectScope: TARGET.projectScope, allowedRoots: [], actions: [VERIFY], expiresAt: Date.now() + 60_000, enterpriseRef: TARGET.enterpriseRef });
  try {
    const out = await runCliRequest({ registry: reg, argv: ["reference", "verify"], packageRoot: qoderPkgRoot, rawInput: JSON.stringify({ contractVersion: 1, requestId: "ws-expected", bindingRef: ref, input: { references: [{ ref: TARGET.entryRef, expectedVersion: " " }] } }), bindingResolver: broker.createOperationResolver(requiredActionForOperation) });
    assert.equal((out.response as any).issues[0].code, "INVALID_INPUT", "input precedes authorization");
    assert.equal(broker.audit.at(-1)?.allowed, true, "the binding itself was fine: it is the input that is refused");
  } finally { broker.revoke(ref); }
  // Whitespace-only original version = unknown in all three operations; never matched, never "changed".
  const chk = await callTool(server, "reference_check", { references: [withExpected(R3.entryRef, "v1"), withExpected(TARGET.entryRef, "v3")] }, metaA());
  assert.equal(chk.body.status, "ok");
  assert.equal(chk.body.data.items[0].versionState, "unknown", "whitespace original version: not compared");
  assert.ok(chk.body.data.items[0].limitations.includes("原端版本未知，不得推定一致"));
  assert.equal(chk.body.data.items[1].versionState, "matched", "check still compares when an expectation is given");
  const ver = await callTool(server, "reference_verify", { references: [withExpected(R3.entryRef, "v1"), withExpected(TARGET.entryRef, "v3")] }, metaA());
  assert.equal(ver.body.status, "partial");
  assert.equal(ver.body.data.items[0].versionState, "unknown");
  assert.deepEqual(ver.body.issues.map((i: any) => [i.code, i.scope]), [["EVIDENCE_INCOMPLETE", R3.entryRef]]);
  const noEvidence = await callTool(server, "reference_verify", { references: refs(R3.entryRef) }, metaA());
  assert.equal(noEvidence.body.status, "blocked", "verify without expectation or evidence: blocked/3, never matched");
  assert.equal(noEvidence.body.exitCode, 3);
  assert.equal(noEvidence.body.data.items[0].versionState, "unknown");
  const ins = await callTool(server, "reference_inspect", { ref: R3.entryRef, purpose: TARGET.purpose }, metaA());
  assert.equal(ins.body.status, "ok");
  assert.equal(ins.body.data.version, null, "inspect: whitespace original version is null + explicit limitation");
  assert.ok(ins.body.data.limitations.includes("原端版本未知，不得推定一致"));
  // A meaningful version is never rewritten: inspect returns " v9 " verbatim; verify matches only the identical string.
  const ins2 = await callTool(server, "reference_inspect", { ref: R2.entryRef, purpose: TARGET.purpose }, metaA());
  assert.equal(ins2.body.data.version, " v9 ");
  assert.equal((await callTool(server, "reference_verify", { references: [withExpected(R2.entryRef, " v9 ")] }, metaA())).body.data.items[0].versionState, "matched");
  assert.equal((await callTool(server, "reference_verify", { references: [withExpected(R2.entryRef, "v9")] }, metaA())).body.data.items[0].versionState, "changed", "not trimmed into a match");
});

test("B1-FIX-4 交付与说明一致：check/verify 不返回原始 version（inspect 独有）；批准说明、MCP 描述、命令用法与实测一致；VERSION_CHANGED 不得 ok，全变化/全缺失/无证据 blocked，partial 须有独立有效结果，纯故障 failed", async (t) => {
  const ep = makeEndpoint();
  ep.revoke(R3.entryRef);
  const provider = new SyntheticProvider(ep);
  const { server, state } = makeServer(t);
  server.openReferenceCapability(provider);
  assert.equal((await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef, R3.entryRef], referenceOperations: [CHECK, VERIFY, INSPECT] })).approved, true);
  const noVersion = (r: any) => {
    for (const i of r.body.data?.items ?? []) assert.equal("version" in i, false, "no raw version field");
    assert.deepEqual(findRestricted(maskRequestId(r.raw, r.body.requestId)), [], "no raw version / owner / locator anywhere in the answer");
  };
  // check: all located -> ok/0; all changed -> blocked/3 (VERSION_CHANGED never ok); all missing -> blocked/3.
  const ok = await callTool(server, "reference_check", { references: [withExpected(TARGET.entryRef, "v3"), withExpected(R2.entryRef, "v9")] }, metaA());
  assert.equal(ok.body.status, "ok");
  noVersion(ok);
  const allChanged = await callTool(server, "reference_check", { references: [withExpected(TARGET.entryRef, "v1"), withExpected(R2.entryRef, "v1")] }, metaA());
  assert.equal(allChanged.body.status, "blocked");
  assert.equal(allChanged.body.exitCode, 3);
  assert.deepEqual(allChanged.body.issues.map((i: any) => i.code), ["VERSION_CHANGED", "VERSION_CHANGED"]);
  noVersion(allChanged);
  ep.revoke(TARGET.entryRef);
  ep.revoke(R2.entryRef);
  const allMissing = await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef) }, metaA());
  assert.equal(allMissing.body.status, "blocked");
  assert.deepEqual(allMissing.body.issues.map((i: any) => i.code), ["REFERENCE_MISSING", "REFERENCE_MISSING"]);
  noVersion(allMissing);
  // verify: no valid evidence -> blocked/3; an independent valid result -> partial/2; pure fault -> failed/1 data null.
  provider.ep = makeEndpoint();
  const noEvidence = await callTool(server, "reference_verify", { references: refs(TARGET.entryRef, R2.entryRef) }, metaA());
  assert.equal(noEvidence.body.status, "blocked");
  assert.deepEqual(noEvidence.body.issues.map((i: any) => i.code), ["EVIDENCE_INCOMPLETE", "EVIDENCE_INCOMPLETE"]);
  provider.ep.revoke(R2.entryRef);
  const partial = await callTool(server, "reference_verify", { references: [withExpected(TARGET.entryRef, "v3"), withExpected(R2.entryRef, "v9")] }, metaA());
  assert.equal(partial.body.status, "partial");
  assert.equal(partial.body.exitCode, 2);
  noVersion(partial);
  provider.failAll = true;
  const fault = await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef) }, metaA());
  assert.equal(fault.body.status, "failed");
  assert.equal(fault.body.exitCode, 1);
  assert.equal(fault.body.data, null);
  // Only inspect returns the raw version.
  provider.failAll = false;
  const ins = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  assert.equal(ins.body.data.version, "v3");
  // Descriptions say what is measured: MCP tool descriptions.
  const tools = Object.fromEntries((await listTools(server)).map((x: any) => [x.name, x]));
  for (const n of ["reference_check", "reference_verify"]) {
    assert.equal(tools[n].description.includes("versionState、version、"), false, `${n}: no version in the return list`);
    assert.equal(tools[n].description.includes("不返回原始 version，原值只有 reference.inspect 有权取得"), true);
    assert.equal(tools[n].description.includes("最长 60 秒"), true);
    assert.equal(tools[n].description.includes("同一会话只保留一个企业/项目范围，不自动选取"), true);
    assert.equal(tools[n].description.includes("显式空白 expectedVersion 为 INVALID_INPUT"), true);
    assert.equal(tools[n].description.includes("VERSION_CHANGED 且不得 ok") || tools[n].description.includes("VERSION_CHANGED"), true);
  }
  assert.equal(tools.reference_inspect.description.includes("只有本操作返回原始 version"), true);
  assert.equal(tools.reference_inspect.description.includes("最长 60 秒"), true);
  // Registry summaries (sfde CLI), the native approval text and the control usage agree.
  const reg = createDefaultRegistry(qoderPkgRoot);
  for (const n of ["reference.check", "reference.verify"]) assert.equal(reg.getByName(n)!.summary.includes("不返回原始 version"), true);
  const script = buildApprovalDialogAppleScript(state.dialogInputs.at(-1));
  assert.equal(script.includes("原始 version 仅 reference.inspect 返回"), true);
  assert.equal(script.includes("同一会话同一时间只保留这一个企业/项目范围"), true);
  const usage = spawnSync(process.execPath, [join(qoderPkgRoot, "tools/mcp-control.mjs"), "--help"], { encoding: "utf8" });
  assert.equal(usage.status, 0);
  assert.ok(usage.stdout.includes("REFERENCE_SCOPE_CONFLICT") && usage.stdout.includes("原始 version 仅 inspect 返回") && usage.stdout.includes("多项批准不拼接"), "control usage documents the one-scope rule and the return content");
});

test("B1-FIX-5 请求号随机后缀误报：固定 Math.random 使后缀为 v7；仅掩码允许回显的 requestId，其他字段出现 v7 仍判负；运行时随机逻辑未改", async (t) => {
  // (1123/1296).toString(36) === "0.v7" -> the 6-char suffix is exactly "v7", the former false positive.
  assert.equal((1123 / 1296).toString(36).slice(2, 8), "v7");
  const rnd = t.mock.method(Math, "random", () => 1123 / 1296);
  const provider = new SyntheticProvider(makeEndpoint());
  const { server } = makeServer(t);
  server.openReferenceCapability(provider);
  assert.equal((await approveSet(server, { referenceTargets: [TARGET.entryRef, R2.entryRef] })).approved, true);
  provider.failAll = true;
  const all = await callTool(server, "reference_check", { references: refs(TARGET.entryRef, R2.entryRef) }, metaA());
  assert.equal(all.body.status, "failed");
  assert.match(String(all.body.requestId), /-v7$/, "deterministic suffix v7");
  assert.deepEqual(findRestricted(all.raw), ["v7"], "unmasked: the only hit is the opaque requestId suffix, which carries no business value");
  const masked = maskRequestId(all.raw, all.body.requestId);
  assert.deepEqual(findRestricted(masked), [], "masked: no restricted value anywhere else in the response");
  // Negative kept: the same fragment in any other field is still a hit.
  assert.ok(masked.includes('"retry":"after_check"'));
  const leaky = masked.replace('"retry":"after_check"', '"retry":"v7"');
  assert.deepEqual(findRestricted(leaky), ["v7"]);
  const leaky2 = masked.replace('"scope":', '"scope":"v7","x":');
  assert.deepEqual(findRestricted(leaky2), ["v7"]);
  // The shipped adapter still derives the suffix from Math.random at call time (no runtime change): a different
  // seed yields a different suffix.
  rnd.mock.mockImplementation(() => 0.5);
  provider.failAll = false;
  const other = await callTool(server, "reference_check", { references: refs(TARGET.entryRef) }, metaA());
  assert.equal(/-v7$/.test(String(other.body.requestId)), false);
});
