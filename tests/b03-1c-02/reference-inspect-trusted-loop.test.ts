// B03-1C-02-A (SFDE-07B prerequisite) · production reference.inspect trusted-approval minimal loop.
//
// Everything here runs the SHIPPED production modules from the minimal Qoder package (registry,
// binding, contract handler, approval store, MCP server, MCP adapter, control commands) with two
// test-side substitutions only: a simulated user decision (dialogRunner) and a synthetic controlled
// original-end provider registered through the same programmatic lifecycle a trusted host would use.
// No test handler is registered for reference.inspect. Synthetic material never ships (asserted).
//
// Proven (L1, engineering layer): capability closed by default -> open -> 12 presets/tools unchanged ->
// unapproved denial -> dedicated approval -> v3 -> in-flight/targeted revocation -> new approval -> v4;
// wrong target/purpose, expiry, no binding, session isolation, wildcard/preset actions, missing original,
// unknown version, close/restore. NOT proven: real Qoder host, real macOS dialog, real enterprise
// endpoint, business applicability. reference.check / reference.verify are covered by the B1 file
// (reference-batch-trusted-loop.test.ts); this file keeps the B03-1C-02-A inspect properties.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const { ApprovalContextStore, DEFAULT_REFERENCE_APPROVAL_TTL_MS, GRANT_PRESET_SPECS } = await import(pkgUrl("tools/lib/approval/context.mjs"));
const { HostBindingBroker, requiredActionForOperation } = await import(pkgUrl("tools/lib/core/binding.mjs"));
const { runCliRequest } = await import(pkgUrl("tools/lib/core/contract.mjs"));
const { createDefaultRegistry } = await import(pkgUrl("tools/lib/operations/c04-ops.mjs"));
const { MCP_OPERATION_SPECS, buildMcpToolDefinitions, findMcpOperationSpec } = await import(pkgUrl("tools/lib/mcp/tool-adapter.mjs"));
const { buildApprovalDialogAppleScript } = await import(pkgUrl("tools/lib/approval/native-dialog.mjs"));
const { main: controlMain } = await import(pkgUrl("tools/mcp-control.mjs"));

const OPERATION = "reference.inspect";
const TARGET = {
  entryRef: "synth-ref-001",
  owner: "synth-owner-会员运营组",
  locator: "synth-endpoint://internal/queries/0001",
  enterpriseRef: "ent-synth-alpha",
  projectScope: "proj-synth-01",
  purpose: "verify-reuse",
};
const OTHER_TARGET = { entryRef: "synth-ref-002", owner: "synth-owner-财务组", locator: "synth-endpoint://internal/queries/0002", version: "v9" };
const OTHER_ENTERPRISE = "ent-synth-beta";
const OTHER_PROJECT = "proj-synth-99";
const WRONG_PURPOSE = "export-detail-list";
/** Bare host session ids go into _meta; the store derives the context keys `sid:<id>` from them. */
const SESSION_ID_A = "sess-a-07b";
const SESSION_ID_B = "sess-b-07b";
const SESSION_ID_C = "sess-c-07b";
const SESSION_A = `sid:${SESSION_ID_A}`;
const SESSION_B = `sid:${SESSION_ID_B}`;
const SESSION_C = `sid:${SESSION_ID_C}`;
const PROVIDER_ID = "synth-endpoint-b03-1c-02";
/** Sensitive business values that must never appear in any denied response. */
const RESTRICTED = [TARGET.owner, TARGET.locator, OTHER_TARGET.entryRef, OTHER_TARGET.owner, OTHER_TARGET.locator, OTHER_TARGET.version, "v3", "v4", OTHER_ENTERPRISE, OTHER_PROJECT];

function makeEndpoint(version: string | null = "v3"): SyntheticReferenceEndpoint {
  const ep = new SyntheticReferenceEndpoint();
  ep.add({ entryRef: TARGET.entryRef, owner: TARGET.owner, version, enterpriseRef: TARGET.enterpriseRef, projectScope: TARGET.projectScope, limitations: ["合成教学替身，不是企业原端"], status: "active", restrictedLocator: TARGET.locator });
  ep.add({ entryRef: OTHER_TARGET.entryRef, owner: OTHER_TARGET.owner, version: OTHER_TARGET.version, enterpriseRef: TARGET.enterpriseRef, projectScope: TARGET.projectScope, limitations: ["合成教学替身，不是企业原端"], status: "active", restrictedLocator: OTHER_TARGET.locator });
  return ep;
}

/** Test-only controlled original-end provider: wraps the 07A synthetic endpoint behind the production provider contract. */
class SyntheticProvider {
  readonly providerId = PROVIDER_ID;
  readonly ep: SyntheticReferenceEndpoint;
  readonly lookups: Array<{ entryRef: string; purpose: string; enterpriseRef: string; projectScope: string; sessionId: string }> = [];
  gate: Promise<void> | null = null;
  onInspect: (() => void) | null = null;
  failNext = false;
  constructor(ep: SyntheticReferenceEndpoint) { this.ep = ep; }
  async inspect(lookup: { entryRef: string; purpose: string; enterpriseRef: string; projectScope: string; sessionId: string }) {
    this.lookups.push({ ...lookup });
    if (this.gate) await this.gate;
    if (this.onInspect) this.onInspect();
    if (this.failNext) { this.failNext = false; throw new Error(`synthetic endpoint down at ${TARGET.locator}`); }
    const e = this.ep.get(lookup.entryRef);
    return e ? { entryRef: e.entryRef, owner: e.owner, version: e.version, enterpriseRef: e.enterpriseRef, projectScope: e.projectScope, limitations: [...e.limitations], status: e.status } : null;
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

/** `_meta` carries a bare host session id; pass a context key and the id part is used. */
const metaSid = (contextKey: string) => ({ "com.qoder/turnContext.sessionId": contextKey.replace(/^sid:/, "") });
const metaA = () => metaSid(SESSION_A);
const metaB = () => metaSid(SESSION_B);
const metaC = () => metaSid(SESSION_C);

async function callTool(server: any, name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) {
  const r = await server.handleMessage({ jsonrpc: "2.0", id: `r-${Math.random().toString(36).slice(2, 10)}`, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
  return { body: parseBody(r), raw: r.result.content[0].text as string, isError: r.result.isError as boolean };
}

async function listTools(server: any): Promise<any[]> {
  return (await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools;
}

function findRestricted(raw: string): string[] {
  return RESTRICTED.filter((s) => raw.includes(s));
}

/** B1-FIX: only the tool-generated requestId (allowed echo metadata) is masked, as the exact JSON string literal; see the B1 file. */
function maskRequestId(raw: string, requestId: unknown): string {
  return typeof requestId === "string" ? raw.replaceAll(JSON.stringify(requestId), '"<requestId>"') : raw;
}

function assertDenied(r: { body: any; raw: string }, label: string, code = "SCOPE_DENIED") {
  assert.equal(r.body.status, "blocked", `${label}: blocked`);
  assert.equal(r.body.exitCode, 3, `${label}: exit 3`);
  assert.equal(r.body.data, null, `${label}: data null`);
  assert.equal(r.body.issues[0].code, code, `${label}: ${code}`);
  assert.equal(r.isError, true, `${label}: isError`);
  // The opaque tool-generated requestId is echoed and may contain any short base36 fragment; it carries
  // no business value, so it is masked before the whole-response check (ids must never carry business values).
  assert.equal(typeof r.body.requestId, "string");
  const masked = maskRequestId(r.raw, r.body.requestId);
  assert.deepEqual(findRestricted(masked), [], `${label}: no restricted value in the whole response (${findRestricted(masked).join(",")})`);
  assert.deepEqual(findRestricted(JSON.stringify({ ...r.body, requestId: "<requestId>" })), [], `${label}: structural check`);
  assert.equal(r.raw.includes(SYNTHETIC_MARK), false, `${label}: no synthetic marker`);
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

/** Workspace state the reference path must never touch: files, SQLite rows, grants and synthetic endpoint entries. */
function workspaceState(ws: string, ep: SyntheticReferenceEndpoint, server: any, contextKey: string): string {
  return canonical({ fs: fsSnapshot(ws), tables: tableCounts(ws), ep: ep.snapshot(), grant: server.store.getActiveGrant(contextKey)?.grantId ?? null, approvals: server.store.listAllActiveReferenceApprovals().map((a: any) => a.referenceApprovalId) });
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

const approveRef = (server: any, over: Record<string, unknown> = {}) =>
  server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, ...over });

test("07B-1 默认关闭：tools/list 仍为 12 项，三项 reference_* 返回 CAPABILITY_NOT_AVAILABLE，approve --reference 不弹窗，合成替身不随包", async (t) => {
  const { server, state } = makeServer(t);
  const tools = await listTools(server);
  assert.equal(tools.length, 12, "closed by default: 12 workspace tools only");
  assert.equal(tools.some((x: any) => x.name === "reference_inspect"), false, "reference tool not exposed while closed");
  assert.equal(MCP_OPERATION_SPECS.length, 15, "15 declared MCP specs (12 workspace + 3 reference, B1)");
  assert.equal(buildMcpToolDefinitions(createDefaultRegistry(qoderPkgRoot)).length, 12, "default definition build excludes the reference tool");
  const r = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  assertDenied(r, "closed-call", "CAPABILITY_NOT_AVAILABLE");
  assert.equal(state.dialogInputs.length, 0, "no dialog for a closed capability");
  const ap = await approveRef(server);
  assert.equal(ap.approved, false);
  assert.equal(ap.code, "CAPABILITY_NOT_AVAILABLE", "approve --reference while closed is refused before any dialog");
  assert.equal(state.dialogInputs.length, 0);
  // B1: check/verify are declared MCP tools behind the same capability; while it is closed a
  // well-formed call reports CAPABILITY_NOT_AVAILABLE (not a permission claim), and an empty list
  // fails the schema first exactly like any other malformed call.
  assertDenied(await callTool(server, "reference_check", { references: [{ ref: TARGET.entryRef }] }), "closed-check", "CAPABILITY_NOT_AVAILABLE");
  assertDenied(await callTool(server, "reference_verify", { references: [{ ref: TARGET.entryRef, expectedVersion: "v1" }] }), "closed-verify", "CAPABILITY_NOT_AVAILABLE");
  assertDenied(await callTool(server, "reference_verify", { references: [] }), "empty-references", "INVALID_INPUT");
  assert.equal(state.dialogInputs.length, 0, "closed check/verify never auto-prompted");
  // Synthetic material never ships: no tests directory, no synthetic marker in shipped tool code.
  assert.equal(existsSync(join(qoderPkgRoot, "tests")), false, "tests never reach the package");
  for (const f of ["tools/lib/references/inspect-op.mjs", "tools/lib/approval/reference-endpoint.mjs", "tools/lib/mcp/server.mjs", "tools/lib/mcp/tool-adapter.mjs", "tools/lib/approval/context.mjs"]) {
    assert.equal(readFileSync(join(qoderPkgRoot, f), "utf8").includes(SYNTHETIC_MARK), false, `${f} carries no synthetic logic`);
    assert.equal(readFileSync(join(qoderPkgRoot, f), "utf8").includes("synth-ref"), false, `${f} carries no synthetic target`);
  }
  assert.equal(readFileSync(join(repoRoot, "distribution/allowlist.json"), "utf8").includes("b03-1c-0"), false, "no test material in the allowlist");
  const reg = createDefaultRegistry(qoderPkgRoot);
  const ops = reg.list();
  assert.equal(ops.length, 32, "32 declared C04 operations");
  assert.equal(ops.filter((o: any) => o.status === "implemented").length, 32, "32 implemented after 07B + B1");
  assert.deepEqual(ops.filter((o: any) => o.status !== "implemented").map((o: any) => o.name), [], "all 32 C04 operations implemented after B1");
  assert.equal(requiredActionForOperation(reg.getByName("reference.inspect")), "reference.inspect", "dedicated action mapping");
  // B1: each T03 operation maps to its own exact action (never "read", never another reference operation).
  assert.equal(requiredActionForOperation(reg.getByName("reference.check")), "reference.check", "check maps to its own exact action");
  assert.equal(requiredActionForOperation(reg.getByName("reference.verify")), "reference.verify", "verify maps to its own exact action");
});

test("07B-2 开放能力＋专项批准：15 项工具、预设正交、未批准拒绝、批准后取 v3，前后状态无变化", async (t) => {
  const dir = temp(t, "sfde-07b-ws-");
  const ws = await makeInitializedWs(t, join(dir, "ws"), TARGET.enterpriseRef);
  const ep = makeEndpoint("v3");
  const provider = new SyntheticProvider(ep);
  const { server, state } = makeServer(t);
  const before0 = fsSnapshot(ws);
  server.openReferenceCapability(provider);
  assert.equal(server.referenceEndpoints.isOpen(), true);
  const tools = await listTools(server);
  assert.equal(tools.length, 15, "open: 12 workspace tools + reference_inspect/check/verify (B1)");
  const rtool = tools[12];
  assert.equal(rtool.name, "reference_inspect");
  assert.equal(tools[13].name, "reference_check");
  assert.equal(tools[14].name, "reference_verify");
  assert.deepEqual(rtool.inputSchema.required, ["ref", "purpose"], "input is exactly ref/purpose");
  assert.equal(rtool.inputSchema.additionalProperties, false);
  for (const k of ["bindingRef", "enterpriseRef", "actions", "expiresAt", "targetRef", "approvalId", "operationKey", "projectScope"]) {
    assert.equal(JSON.stringify(rtool.inputSchema).includes(`"${k}"`), false, `schema has no ${k}`);
  }
  assert.equal(rtool.annotations.readOnlyHint, true);
  assert.equal(rtool.annotations.destructiveHint, false);
  assert.equal(findMcpOperationSpec("reference_inspect")?.category, "reference_inspect");

  // Presets stay orthogonal: none of the four carries a reference operation or action.
  for (const [name, spec] of Object.entries(GRANT_PRESET_SPECS)) {
    assert.equal(spec.approvedOperations.some((o) => o.startsWith("reference.")), false, `preset ${name} has no reference.* operation`);
    assert.equal(spec.actions.includes("reference.inspect"), false, `preset ${name} has no reference.inspect action`);
  }
  for (const preset of ["inspect", "history-read", "write"]) {
    const ap = await server.handleControlCommand({ cmd: "approve", preset, projectScope: TARGET.projectScope, candidateRoot: ws, context: SESSION_A });
    assert.equal(ap.approved, true, `${preset} approved`);
    assert.equal((ap.status as any).approvedOperations.some((o: string) => o.startsWith("reference.")), false, `${preset} status has no reference operation`);
    const d = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
    assertDenied(d, `preset-${preset}`);
  }
  const grantId = server.store.getActiveGrant(SESSION_A).grantId;
  assert.equal((await callTool(server, "workspace_inspect", {}, metaA())).body.status, "ok", "workspace grant works");
  assert.equal(provider.lookups.length, 0, "nothing reached the controlled end while unapproved");
  assert.equal(state.dialogInputs.length, 3, "reference attempts never auto-prompted (only the 3 explicit preset approvals)");

  // Unapproved / self-authorizing attempts.
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA()), "unapproved");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose, bindingRef: "forged" }, metaA()), "forged-binding-field");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose, enterpriseRef: TARGET.enterpriseRef, actions: ["reference.inspect"], expiresAt: 9e15 }, metaA()), "authority-fields");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef }, metaA()), "missing-purpose", "INVALID_INPUT");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose, approvalId: "refa_x" }, metaA()), "self-reported-approval", "INVALID_INPUT");
  assert.equal(provider.lookups.length, 0, "still nothing looked up");

  // Control-side validation happens before any dialog.
  const bad = [
    [{ cmd: "approve", referenceTarget: TARGET.entryRef, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef }, "REFERENCE_REQUIRED"],
    [{ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, enterpriseHint: TARGET.enterpriseRef }, "PROJECT_SCOPE_REQUIRED"],
    [{ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope }, "ENTERPRISE_REQUIRED"],
    [{ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, preset: "write" }, "INVALID_PRESET"],
    [{ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, candidateRoot: ws }, "INVALID_INPUT"],
    [{ cmd: "approve", purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef }, "REFERENCE_REQUIRED"],
    [{ cmd: "approve", referenceTarget: "bad\u0007ref", purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef }, "REFERENCE_REQUIRED"],
    // R02: one enterprise, one concrete project, one explicit request. No wildcard or blank scope.
    [{ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: "*", enterpriseHint: TARGET.enterpriseRef }, "REFERENCE_SCOPE_INVALID"],
    [{ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: "  ", enterpriseHint: TARGET.enterpriseRef }, "PROJECT_SCOPE_REQUIRED"],
    [{ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: "*" }, "REFERENCE_SCOPE_INVALID"],
    [{ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: "  " }, "ENTERPRISE_REQUIRED"],
    [{ cmd: "approve", referenceTarget: "*", purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef }, "REFERENCE_REQUIRED"],
    [{ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: "*", projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef }, "REFERENCE_REQUIRED"],
  ] as const;
  for (const [over, code] of bad) {
    const res = await server.handleControlCommand(over as Record<string, unknown>);
    assert.equal(res.approved, false);
    assert.equal(res.code, code);
  }
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0, "invalid requests committed nothing");
  const sw = await server.handleControlCommand({ cmd: "switch", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef });
  assert.equal(sw.approved, false);
  assert.equal(sw.code, "INVALID_SWITCH_REFERENCE");
  assert.equal(state.dialogInputs.length, 3, "no dialog for invalid reference requests");

  // Dedicated approval: the dialog content is generated by the trusted side and identifies the full scope.
  const ap = await approveRef(server, { context: SESSION_A });
  assert.equal(ap.approved, true, JSON.stringify(ap));
  assert.equal(ap.code, "OK");
  assert.equal(state.dialogInputs.length, 4, "exactly one dialog for the reference approval");
  const d = state.dialogInputs[3];
  assert.equal(d.preset, "reference_inspect");
  assert.deepEqual(d.actions, ["reference.inspect"], "dialog shows the exact dedicated action only");
  assert.deepEqual(d.approvedOperations, ["reference.inspect"], "dialog shows only reference.inspect");
  assert.deepEqual(d.writeOperations, []);
  assert.equal(d.ttlMinutes, 30, "session ceiling 30 minutes");
  assert.equal(typeof d.nonce, "string");
  assert.equal(d.referenceInspect.operation, OPERATION);
  assert.equal(d.referenceInspect.targetRef, TARGET.entryRef);
  assert.equal(d.referenceInspect.purpose, TARGET.purpose);
  assert.equal(d.referenceInspect.enterpriseRef, TARGET.enterpriseRef);
  assert.equal(d.referenceInspect.projectScope, TARGET.projectScope);
  assert.equal(d.referenceInspect.endpointId, PROVIDER_ID, "the controlled end is identifiable");
  assert.equal(d.referenceInspect.contextKey, SESSION_A, "the subject/session is identifiable");
  assert.equal(d.referenceInspect.sessionBound, true);
  const script = buildApprovalDialogAppleScript(d);
  for (const s of [TARGET.entryRef, TARGET.purpose, TARGET.enterpriseRef, TARGET.projectScope, PROVIDER_ID, "reference.inspect", "30 分钟", SESSION_A, "不跨会话", "reference.check"]) {
    assert.equal(script.includes(s), true, `native dialog text names ${s}`);
  }
  for (const s of ["单一企业", "不支持 *", "无可靠会话时直接拒绝"]) {
    assert.equal(script.includes(s), true, `native dialog states ${s}`);
  }
  assert.equal(script.includes("选择其他目录"), false, "reference dialog has no folder chooser");
  // AppleScript literal escaping holds for the reference dialog too (quotes and backslashes in a target).
  const escaped = buildApprovalDialogAppleScript({ ...d, referenceInspect: { ...d.referenceInspect, targetRef: 'a"b\\c' } });
  assert.equal(escaped.includes('a\\"b\\\\c'), true, "quote and backslash are escaped inside the AppleScript literal");
  assert.equal(escaped.includes('a"b'), false, "no unescaped double quote reaches the dialog literal");
  assert.equal(escaped.includes('default button "拒绝" cancel button "拒绝" giving up after 120'), true, "default is reject");
  assert.equal(ap.referenceApproval.referenceApprovalId.startsWith("refa_"), true);
  assert.equal(ap.referenceApproval.singleUse, false);
  const st = await server.handleControlCommand({ cmd: "status", context: SESSION_A });
  assert.equal((st.status as any).referenceApprovals.length, 1);
  assert.equal((st.status as any).referenceApprovals[0].targetRef, TARGET.entryRef);
  assert.equal((st.status as any).referenceApprovals[0].remainingMs <= DEFAULT_REFERENCE_APPROVAL_TTL_MS, true);
  assert.equal(server.store.getActiveGrant(SESSION_A).grantId, grantId, "workspace grant untouched by the reference approval");

  // Approved inspect: current version v3, C04 minimum only, controlled end consulted once for the approved target.
  const before = workspaceState(ws, ep, server, SESSION_A);
  const ok = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  assert.equal(ok.body.status, "ok", ok.raw);
  assert.equal(ok.body.exitCode, 0);
  assert.equal(ok.isError, false);
  assert.equal(ok.body.operation, OPERATION);
  assert.deepEqual(ok.body.data, { entryRef: TARGET.entryRef, owner: TARGET.owner, version: "v3", limitations: ["合成教学替身，不是企业原端"] }, "C04 minimum: entryRef, owner, version, limitations");
  assert.equal(ok.body.authorization.granted, true);
  assert.equal(ok.body.authorization.scope, "reference.inspect");
  assert.equal(ok.body.authorization.referenceApproval.referenceApprovalId, ap.referenceApproval.referenceApprovalId);
  assert.deepEqual(provider.lookups.map((l) => [l.entryRef, l.purpose, l.enterpriseRef, l.projectScope, l.sessionId]), [[TARGET.entryRef, TARGET.purpose, TARGET.enterpriseRef, TARGET.projectScope, SESSION_A]], "one lookup, approved target/purpose/scope/subject only");
  assert.equal(workspaceState(ws, ep, server, SESSION_A), before, "files, SQLite rows, grants, approvals and synthetic entries unchanged by the approved call");
  assert.equal(fsSnapshot(ws), before0, "workspace directory byte-identical");
  // Session-bound approval is reusable inside the session (same target/purpose) and re-reads the current version.
  ep.setVersion(TARGET.entryRef, "v3.1");
  const again = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  assert.equal(again.body.data.version, "v3.1", "each call re-reads the current version, nothing cached");

  // S01: a reference approval request on a context with an unclaimed one-time init approval discloses
  // that the B02 request-generation rule invalidates that init approval (never executes or rewrites it).
  const initAp = await server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: ws, context: SESSION_A });
  assert.equal(initAp.approved, true, JSON.stringify(initAp));
  assert.ok(server.store.getActiveInitApproval(SESSION_A), "unclaimed init approval exists");
  const refWithInit = await approveRef(server, { context: SESSION_A, purpose: "s01-init-check" });
  assert.equal(refWithInit.approved, true, JSON.stringify(refWithInit));
  assert.equal(server.store.getActiveInitApproval(SESSION_A), null, "unclaimed init approval invalidated by the new request generation");
  assert.match(String(refWithInit.message), /一次性初始化批准已按既有代次规则失效/);
  assert.equal(buildApprovalDialogAppleScript(state.dialogInputs.at(-1)).includes("一次性初始化批准"), true, "dialog discloses the init generation effect");
});

test("07B-3 错目标/错用途/时效/无绑定/隔离：拒绝先于访问，通配与预设动作不授，普通 CLI 无绑定一律拒绝", async (t) => {
  const ep = makeEndpoint("v3");
  const provider = new SyntheticProvider(ep);
  const { server, state, advance } = makeServer(t, { pid: 424242 });
  server.openReferenceCapability(provider);
  assert.equal((await approveRef(server, { context: SESSION_A })).approved, true);
  const approvalA = server.store.findActiveReferenceApproval(SESSION_A, TARGET.entryRef, TARGET.purpose);
  assert.ok(approvalA);
  const lookups0 = provider.lookups.length;
  assertDenied(await callTool(server, "reference_inspect", { ref: OTHER_TARGET.entryRef, purpose: TARGET.purpose }, metaA()), "wrong-target-exists");
  assertDenied(await callTool(server, "reference_inspect", { ref: "synth-ref-never", purpose: TARGET.purpose }, metaA()), "wrong-target-unknown");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: WRONG_PURPOSE }, metaA()), "wrong-purpose");
  assert.equal(provider.lookups.length, lookups0, "wrong target/purpose never reached the controlled end (neither reported missing)");
  // Session isolation: B and the process key never inherit A's approval.
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaB()), "session-b");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }), "process-key");
  assert.equal(server.store.findActiveReferenceApproval(SESSION_B, TARGET.entryRef, TARGET.purpose), null, "no fallback to another context");
  assert.equal(state.dialogInputs.length, 1, "no auto-prompt on any denial");
  // Expiry: 30-minute ceiling enforced by the store; after it the same call is denied before access.
  assert.equal(approvalA.expiresAt - approvalA.approvedAt, DEFAULT_REFERENCE_APPROVAL_TTL_MS, "exactly the 30-minute ceiling");
  advance(DEFAULT_REFERENCE_APPROVAL_TTL_MS + 1);
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA()), "expired");
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 0, "expired approval no longer listed");
  assert.equal(provider.lookups.length, lookups0, "expired approval never reached the controlled end");

  // Plain production CLI: no trusted binding -> SCOPE_DENIED; authority in input -> INVALID_INPUT; forged ref -> SCOPE_DENIED.
  const cliDir = temp(t, "sfde-07b-cli-");
  const cliBefore = fsSnapshot(cliDir);
  const cli = (input: unknown, extra: Record<string, unknown> = {}) => spawnSync(process.execPath, [join(qoderPkgRoot, "tools/sfde.mjs"), "reference", "inspect", "--json", "--input", "-"], { input: JSON.stringify({ contractVersion: 1, requestId: "cli-07b", input, ...extra }), encoding: "utf8", cwd: cliDir });
  const c1 = cli({ ref: TARGET.entryRef, purpose: TARGET.purpose });
  assert.equal(c1.status, 3);
  const p1 = JSON.parse(c1.stdout);
  assert.equal(p1.issues[0].code, "SCOPE_DENIED", "implemented operation without trusted binding fails closed (no longer CAPABILITY_NOT_AVAILABLE)");
  assert.equal(p1.data, null);
  const p2 = JSON.parse(cli({ ref: TARGET.entryRef, purpose: TARGET.purpose, bindingRef: "forged" }).stdout);
  assert.equal(p2.issues[0].code, "INVALID_INPUT", "bindingRef inside input rejected at envelope parse");
  const p3 = JSON.parse(cli({ ref: TARGET.entryRef, purpose: TARGET.purpose }, { bindingRef: "forged" }).stdout);
  assert.equal(p3.issues[0].code, "SCOPE_DENIED", "user-supplied top-level bindingRef never becomes authority");
  const p4 = JSON.parse(cli({ ref: TARGET.entryRef, purpose: TARGET.purpose, enterpriseRef: TARGET.enterpriseRef, actions: ["reference.inspect"], expiresAt: 9e15 }).stdout);
  assert.equal(p4.issues[0].code, "INVALID_INPUT", "authority fields in input rejected");
  const p5 = JSON.parse(cli({ references: [] }).stdout.replace(/^\uFEFF/, "") || "{}");
  assert.equal(fsSnapshot(cliDir), cliBefore, "plain CLI attempts wrote nothing");
  // B1: reference.check / reference.verify are implemented behind the same dedicated approval; a plain
  // CLI call without trusted binding fails closed exactly like reference.inspect (never a permission claim
  // for an unimplemented operation — none remains).
  const check = spawnSync(process.execPath, [join(qoderPkgRoot, "tools/sfde.mjs"), "reference", "check", "--json", "--input", "-"], { input: JSON.stringify({ contractVersion: 1, requestId: "cli-chk", input: { references: [{ ref: TARGET.entryRef }] } }), encoding: "utf8", cwd: cliDir });
  assert.equal(check.status, 3);
  assert.equal(JSON.parse(check.stdout).issues[0].code, "SCOPE_DENIED", "implemented reference.check without trusted binding fails closed");
  assert.equal(JSON.parse(check.stdout).data, null);
  const verify = spawnSync(process.execPath, [join(qoderPkgRoot, "tools/sfde.mjs"), "reference", "verify", "--json", "--input", "-"], { input: JSON.stringify({ contractVersion: 1, requestId: "cli-ver", input: { references: [{ ref: TARGET.entryRef, expectedVersion: "v3" }] } }), encoding: "utf8", cwd: cliDir });
  assert.equal(JSON.parse(verify.stdout).issues[0].code, "SCOPE_DENIED", "implemented reference.verify without trusted binding fails closed");
  const checkBad = spawnSync(process.execPath, [join(qoderPkgRoot, "tools/sfde.mjs"), "reference", "check", "--json", "--input", "-"], { input: JSON.stringify({ contractVersion: 1, requestId: "cli-chk2", input: { references: [] } }), encoding: "utf8", cwd: cliDir });
  assert.equal(JSON.parse(checkBad.stdout).issues[0].code, "INVALID_INPUT", "empty references refused by the schema");
  void p5;
  const help = spawnSync(process.execPath, [join(qoderPkgRoot, "tools/sfde.mjs"), "--help"], { encoding: "utf8", cwd: cliDir }).stdout;
  assert.equal(help.includes("已实现(32项)"), true, "help text reflects 32 implemented");
  assert.equal(help.includes("reference inspect"), true);
  assert.equal(help.includes("reference inspect/check/verify"), true, "help text names the three reference operations");

  // Handler level through the production C04 path with an in-process broker: wildcard, generic read and
  // workspace actions never grant; exact action without the trusted approval context is denied; the
  // approval must agree with the binding; closed capability is CAPABILITY_NOT_AVAILABLE only after approval.
  const reg = createDefaultRegistry(qoderPkgRoot);
  const endpoints = new ReferenceEndpointRegistry();
  const openCap = endpoints.open(provider);
  const approval: any = { ...approvalA, expiresAt: Date.now() + 60_000 };
  const run = async (label: string, actions: string[], hostContext: Record<string, unknown> | undefined, input: Record<string, unknown> = { ref: TARGET.entryRef, purpose: TARGET.purpose }, bindingOver: Record<string, unknown> = {}) => {
    const broker = new HostBindingBroker({ hostKind: "qoder" });
    const ref = broker.addBinding({ host: "qoder", sessionId: SESSION_A, projectScope: TARGET.projectScope, allowedRoots: [], actions, expiresAt: Date.now() + 60_000, enterpriseRef: TARGET.enterpriseRef, ...bindingOver });
    try {
      const out = await runCliRequest({ registry: reg, argv: ["reference", "inspect"], packageRoot: qoderPkgRoot, rawInput: JSON.stringify({ contractVersion: 1, requestId: `h-${label}`, bindingRef: ref, input }), bindingResolver: broker.createOperationResolver(requiredActionForOperation), hostContext });
      return { response: out.response as any, exitCode: out.exitCode, audit: broker.audit.slice(-1)[0] };
    } finally { broker.revoke(ref); }
  };
  const hc = (over: Record<string, unknown> = {}) => ({ reference: { approval, provider, capabilityGeneration: openCap.generation, endpoints, ...over } });
  for (const actions of [["read"], ["workspace.read", "workspace.write"], ["*"], ["reference.check"]]) {
    const r = await run(`act-${actions.join("+")}`, actions, hc());
    assert.equal(r.response.issues[0].code, "SCOPE_DENIED", `${actions}: denied`);
    assert.equal(r.audit.reason, "action_denied", `${actions}: broker denies (wildcard never covers reference.inspect)`);
  }
  const noCtx = await run("no-ctx", ["reference.inspect"], undefined);
  assert.equal(noCtx.response.issues[0].code, "SCOPE_DENIED");
  assert.match(noCtx.response.issues[0].message, /approval_missing/);
  const mismatches = [
    [{ approval: { ...approval, contextKey: SESSION_B } }, /subject_denied/],
    [{ approval: { ...approval, host: "codex" } }, /subject_denied/],
    [{ approval: { ...approval, enterpriseRef: OTHER_ENTERPRISE } }, /scope_denied/],
    [{ approval: { ...approval, projectScope: OTHER_PROJECT } }, /scope_denied/],
    // B1: the authoritative field is `operations` (`operation` is its display alias); a check-only approval never grants inspect.
    [{ approval: { ...approval, operation: "reference.check", operations: ["reference.check"] } }, /operation_denied/],
    [{ approval: { ...approval, expiresAt: Date.now() - 1 } }, /approval_expired/],
  ] as const;
  for (const [over, re] of mismatches) {
    const r = await run("mismatch", ["reference.inspect"], hc(over as Record<string, unknown>));
    assert.equal(r.response.issues[0].code, "SCOPE_DENIED");
    assert.match(r.response.issues[0].message, re);
    assert.equal(JSON.stringify(r.response).includes(TARGET.owner), false);
  }
  const wrongPurpose = await run("purpose", ["reference.inspect"], hc(), { ref: TARGET.entryRef, purpose: WRONG_PURPOSE });
  assert.match(wrongPurpose.response.issues[0].message, /purpose_denied/);
  const wrongSubjectBinding = await run("bind-subject", ["reference.inspect"], hc(), undefined, { sessionId: SESSION_B });
  assert.match(wrongSubjectBinding.response.issues[0].message, /subject_denied/);
  const lookupsBefore = provider.lookups.length;
  const okH = await run("ok", ["reference.inspect"], hc());
  assert.equal(okH.response.status, "ok");
  assert.equal(okH.response.data.version, "v3");
  assert.equal(provider.lookups.length, lookupsBefore + 1, "only the fully approved handler call reached the controlled end");
  // Capability closed (or re-opened) is reported only after a full approval match; nothing is looked up.
  const closedCtx = await run("closed", ["reference.inspect"], hc({ provider: null, endpoints: new ReferenceEndpointRegistry() }));
  assert.equal(closedCtx.response.issues[0].code, "CAPABILITY_NOT_AVAILABLE");
  assert.equal(closedCtx.response.data, null);
  const staleGen = await run("stale-gen", ["reference.inspect"], hc({ capabilityGeneration: openCap.generation - 1 }));
  assert.equal(staleGen.response.issues[0].code, "SCOPE_DENIED");
  assert.match(staleGen.response.issues[0].message, /capability_changed/);
  assert.equal(provider.lookups.length, lookupsBefore + 1, "closed/stale never looked up");
});

test("07B-4 无可靠会话：拒绝批准且不留可领取授权；会话内批准仍可用", async (t) => {
  const ep = makeEndpoint("v3");
  const provider = new SyntheticProvider(ep);
  const { server, state } = makeServer(t, { pid: 777001 });
  server.openReferenceCapability(provider);
  const processKey = server.store.processKey();

  // No session context -> refuse before any dialog or epoch change; nothing is left to claim later.
  const ap = await approveRef(server);
  assert.equal(ap.approved, false, JSON.stringify(ap));
  assert.equal(ap.code, "SESSION_REQUIRED");
  assert.equal(ap.contextKey, processKey);
  assert.equal(state.dialogInputs.length, 0, "no dialog without a reliable session");
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0, "no process-key approval was created");
  assert.equal(server.store.locateReferenceApprovals().length, 0, "nothing pooled or in flight exists to locate");

  // Explicit process-key context is refused the same way.
  const apExplicit = await approveRef(server, { context: processKey });
  assert.equal(apExplicit.approved, false);
  assert.equal(apExplicit.code, "SESSION_REQUIRED");
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0);

  // The store itself refuses a process-key commit: the single-use in-flight path is unreachable.
  const epoch = server.store.beginApprovalRequest(processKey);
  assert.equal(server.store.commitUserApprovedReference(processKey, epoch, {
    host: "qoder", enterpriseRef: TARGET.enterpriseRef, projectScope: TARGET.projectScope,
    targetRef: TARGET.entryRef, purpose: TARGET.purpose, endpointId: PROVIDER_ID,
    capabilityGeneration: server.referenceEndpoints.generation, approvalNonce: "nonce", requestEpoch: epoch,
  }), null, "store never commits a process-key approval");

  // A later same-parameter call from the process key is denied before any lookup (nothing to claim).
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }), "process-no-approval");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA()), "session-still-unapproved");
  assert.equal(provider.lookups.length, 0, "no lookup without a session-bound approval");

  // The same server still supports a normal session-bound approval (30 min, reusable inside the session).
  const apA = await approveRef(server, { context: SESSION_A });
  assert.equal(apA.approved, true, JSON.stringify(apA));
  assert.equal(apA.referenceApproval.sessionBound, true);
  assert.equal(apA.referenceApproval.singleUse, false);
  const ok = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  assert.equal(ok.body.status, "ok", ok.raw);
  assert.equal(provider.lookups.length, 1, "only the session-bound approval reached the controlled end");
  assert.equal(state.dialogInputs.length, 1, "exactly one dialog for the session-bound approval");
});

test("07B-5 在途撤权与迟到批准：访问前/交付前重核，撤销不交付且不自动恢复", async (t) => {
  const ep = makeEndpoint("v3");
  const provider = new SyntheticProvider(ep);
  const { server, state } = makeServer(t);
  server.openReferenceCapability(provider);
  const ap = await approveRef(server, { context: SESSION_A });
  assert.equal(ap.approved, true);
  const id = ap.referenceApproval.referenceApprovalId;

  // In-flight targeted revoke: the end was already consulted, the result is still not delivered.
  let release!: () => void;
  provider.gate = new Promise<void>((res) => { release = res; });
  const pending = callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(provider.lookups.length, 1, "the controlled end was consulted before the revoke");
  const rv = await server.handleControlCommand({ cmd: "revoke", referenceTarget: id });
  assert.equal(rv.ok, true, JSON.stringify(rv));
  assert.equal(rv.revoked, true);
  release();
  provider.gate = null;
  const inflight = await pending;
  assertDenied(inflight, "in-flight-revoked");
  assert.match(inflight.body.issues[0].message, /不予交付/);
  assert.equal(server.store.getActiveGrant(SESSION_A), null, "no grant was created by the reference path");

  // In-flight capability close: not delivered, tool no longer exposed.
  const ap2 = await approveRef(server, { context: SESSION_A });
  assert.equal(ap2.approved, true);
  assert.notEqual(ap2.referenceApproval.referenceApprovalId, id, "a new approval replaces the revoked one");
  provider.gate = new Promise<void>((res) => { release = res; });
  const pending2 = callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  await new Promise((r) => setTimeout(r, 20));
  server.closeReferenceCapability();
  release();
  provider.gate = null;
  assertDenied(await pending2, "in-flight-closed");
  assert.equal((await listTools(server)).length, 12, "closed: reference tool no longer exposed");

  // Late approval: the user's confirm arrives after a revoke -> superseded, nothing committed.
  server.openReferenceCapability(provider);
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0, "re-open does not restore old approvals");
  let confirm!: () => void;
  state.behavior = () => new Promise((resolve) => { confirm = () => resolve({ kind: "approved" }); });
  const dialogsBefore = state.dialogInputs.length;
  const late = approveRef(server, { context: SESSION_A });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(state.dialogInputs.length, dialogsBefore + 1, "dialog shown");
  const rvAll = await server.handleControlCommand({ cmd: "revoke" });
  assert.equal(rvAll.ok, true);
  confirm();
  state.behavior = { kind: "approved" };
  const lateRes = await late;
  assert.equal(lateRes.approved, false, "late approval never commits");
  assert.equal(lateRes.code, "SUPERSEDED");
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0);
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA()), "after-late-approval");

  // A targeted revoke of approval X must NOT supersede a pending confirmation for another target Y
  // (precise target distinction: unrelated approvals are untouched).
  const ap3 = await approveRef(server, { context: SESSION_A });
  assert.equal(ap3.approved, true);
  state.behavior = () => new Promise((resolve) => { confirm = () => resolve({ kind: "approved" }); });
  const pendingOther = server.handleControlCommand({ cmd: "approve", referenceTarget: OTHER_TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  await new Promise((r) => setTimeout(r, 20));
  const rv3 = await server.handleControlCommand({ cmd: "revoke", referenceTarget: ap3.referenceApproval.referenceApprovalId });
  assert.equal(rv3.revoked, true);
  assert.equal(rv3.found, true);
  confirm();
  state.behavior = { kind: "approved" };
  assert.equal((await pendingOther).approved, true, "pending confirmation for another target is NOT superseded by a targeted revoke");
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 1, "only the other target's approval remains");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA()), "target-1-still-revoked");
  const rvOther = await server.handleControlCommand({ cmd: "revoke", referenceTarget: OTHER_TARGET.entryRef, context: SESSION_A });
  assert.equal(rvOther.revoked, true);
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0);

  // Late confirmation for the SAME target: targeted revoke by target cancels the waiting confirmation,
  // reports found/revoked truthfully, and the late confirm never commits.
  state.behavior = () => new Promise((resolve) => { confirm = () => resolve({ kind: "approved" }); });
  const pendingSame = approveRef(server, { context: SESSION_A });
  await new Promise((r) => setTimeout(r, 20));
  const rvSame = await server.handleControlCommand({ cmd: "revoke", referenceTarget: TARGET.entryRef, context: SESSION_A });
  assert.equal(rvSame.ok, true, JSON.stringify(rvSame));
  assert.equal(rvSame.revoked, true);
  assert.equal(rvSame.found, true);
  assert.equal(rvSame.canceledPendingConfirmations, 1);
  confirm();
  state.behavior = { kind: "approved" };
  assert.equal((await pendingSame).approved, false, "late confirmation for the revoked target never commits");
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0);

  // In-flight revoke by target ref (not only by approval id): found and revoked, result not delivered.
  const apT = await approveRef(server, { context: SESSION_A });
  assert.equal(apT.approved, true);
  const lookupsBeforeT = provider.lookups.length;
  provider.gate = new Promise<void>((res) => { release = res; });
  const pendingT = callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(provider.lookups.length, lookupsBeforeT + 1, "the controlled end was already consulted");
  const rvT = await server.handleControlCommand({ cmd: "revoke", referenceTarget: TARGET.entryRef, context: SESSION_A });
  assert.equal(rvT.found, true, JSON.stringify(rvT));
  assert.equal(rvT.revoked, true);
  release();
  provider.gate = null;
  assertDenied(await pendingT, "in-flight-revoked-by-target");

  // Expiry during access: the result is discarded before delivery.
  const ap4 = await approveRef(server, { context: SESSION_A });
  assert.equal(ap4.approved, true);
  const token = server.store.findActiveReferenceApproval(SESSION_A, TARGET.entryRef, TARGET.purpose);
  const realNow = Date.now();
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const ref = broker.addBinding({ host: "qoder", sessionId: SESSION_A, projectScope: TARGET.projectScope, allowedRoots: [], actions: ["reference.inspect"], expiresAt: realNow + 60_000, enterpriseRef: TARGET.enterpriseRef });
  const approvalObj = { ...token, expiresAt: realNow + 60_000 };
  provider.onInspect = () => { approvalObj.expiresAt = realNow - 1; };
  try {
    const out = await runCliRequest({ registry: createDefaultRegistry(qoderPkgRoot), argv: ["reference", "inspect"], packageRoot: qoderPkgRoot, rawInput: JSON.stringify({ contractVersion: 1, requestId: "h-expire", bindingRef: ref, input: { ref: TARGET.entryRef, purpose: TARGET.purpose } }), bindingResolver: broker.createOperationResolver(requiredActionForOperation), hostContext: { reference: { approval: approvalObj, provider, capabilityGeneration: server.referenceEndpoints.generation, endpoints: server.referenceEndpoints } } });
    assert.equal((out.response as any).issues[0].code, "SCOPE_DENIED");
    assert.match((out.response as any).issues[0].message, /核验期间批准已过期/);
  } finally { broker.revoke(ref); provider.onInspect = null; }
});

test("07B-6 原件缺失、未知版本、错企业/项目、原端故障：只对已获准目标查询，版本未知显式，拒绝无受限详情", async (t) => {
  const ep = makeEndpoint("v3");
  const provider = new SyntheticProvider(ep);
  const { server, state } = makeServer(t);
  server.openReferenceCapability(provider);
  const ap = await approveRef(server, { context: SESSION_A });
  assert.equal(ap.approved, true);

  // Unknown version is explicit: null + limitation, never fabricated.
  ep.setVersion(TARGET.entryRef, null);
  const unknown = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  assert.equal(unknown.body.status, "ok");
  assert.equal(unknown.body.data.version, null, "unknown version is null");
  assert.equal(unknown.body.data.limitations.includes("原端版本未知，不得推定一致"), true, "unknown version is explicitly marked");

  // Original withdrawn at the end -> REFERENCE_MISSING only for the approved target.
  ep.revoke(TARGET.entryRef);
  const missing = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  assert.equal(missing.body.status, "blocked");
  assert.equal(missing.body.exitCode, 3);
  assert.equal(missing.body.data, null);
  assert.equal(missing.body.issues[0].code, "REFERENCE_MISSING", "approved target really missing -> REFERENCE_MISSING");
  assert.equal(missing.body.authorization.granted, true, "authorization itself was valid");
  assert.equal(provider.lookups.at(-1)?.entryRef, TARGET.entryRef, "lookup happened for the approved target");
  // A truly absent entry (never registered at the end) is also REFERENCE_MISSING for the approved target.
  const ep2 = new SyntheticReferenceEndpoint();
  const provider2 = new SyntheticProvider(ep2);
  server.openReferenceCapability(provider2);
  assert.equal((await approveRef(server, { context: SESSION_A })).approved, true);
  const absent = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  assert.equal(absent.body.issues[0].code, "REFERENCE_MISSING");
  assert.equal(absent.body.data, null);

  // Endpoint failure: failed / ENDPOINT_UNKNOWN, no error detail (the synthetic locator must not leak).
  const ep3 = makeEndpoint("v3");
  const provider3 = new SyntheticProvider(ep3);
  server.openReferenceCapability(provider3);
  assert.equal((await approveRef(server, { context: SESSION_A })).approved, true);
  provider3.failNext = true;
  const failed = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  assert.equal(failed.body.status, "failed");
  assert.equal(failed.body.exitCode, 1);
  assert.equal(failed.body.issues[0].code, "ENDPOINT_UNKNOWN");
  assert.equal(failed.body.data, null);
  assert.deepEqual(findRestricted(maskRequestId(failed.raw, failed.body.requestId)), [], "endpoint error detail does not leak");

  // Wrong enterprise / project: an approval for another enterprise pointing at this target is denied
  // after the lookup (ownership differs), without leaking the other enterprise/project.
  const otherEnt = await server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: OTHER_ENTERPRISE, context: SESSION_B });
  assert.equal(otherEnt.approved, true);
  const entDenied = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaB());
  assertDenied(entDenied, "other-enterprise");
  assert.equal(entDenied.body.authorization.referenceApproval, undefined, "denial carries no approval details");
  assert.equal(provider3.lookups.at(-1)?.enterpriseRef, OTHER_ENTERPRISE, "lookup was made for the approved (other) enterprise, then refused on ownership");
  // B1-FIX R02: the same session may not hold a second enterprise/project scope while the first one is
  // active: refused before any dialog, the existing approval untouched. Only after the explicit revoke
  // can the other project be approved (the old enterprise scope is not restored by that revoke).
  const dialogsBeforeConflict = state.dialogInputs.length;
  const conflict = await server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: OTHER_PROJECT, enterpriseHint: TARGET.enterpriseRef, context: SESSION_B });
  assert.equal(conflict.approved, false);
  assert.equal(conflict.code, "REFERENCE_SCOPE_CONFLICT");
  assert.deepEqual(conflict.conflictingApprovalIds, [otherEnt.referenceApproval.referenceApprovalId]);
  assert.equal(state.dialogInputs.length, dialogsBeforeConflict, "no dialog for the conflicting scope");
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_B).length, 1, "nothing committed, nothing revoked");
  assert.equal((await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: otherEnt.referenceApproval.referenceApprovalId })).revoked, true);
  const otherProj = await server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: OTHER_PROJECT, enterpriseHint: TARGET.enterpriseRef, context: SESSION_B });
  assert.equal(otherProj.approved, true);
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaB()), "other-project");
  assert.equal((await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: otherProj.referenceApproval.referenceApprovalId })).revoked, true);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_B).length, 0, "revoking the new scope restores nothing of the old one");
  // R02: wildcard project scope is refused; it never creates an approval and never reaches the end.
  const lookupsBeforeWild = provider3.lookups.length;
  const wild = await server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: "*", enterpriseHint: TARGET.enterpriseRef, context: SESSION_C });
  assert.equal(wild.approved, false);
  assert.equal(wild.code, "REFERENCE_SCOPE_INVALID");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaC()), "wildcard-project-not-approved");
  assert.equal(provider3.lookups.length, lookupsBeforeWild, "wildcard approval never reached the controlled end");
});

test("07B-7 定向撤权不误伤独立授权，上下文撤销覆盖本上下文，实例全撤覆盖专项", async (t) => {
  const dir = temp(t, "sfde-07b-ws2-");
  const ws = await makeInitializedWs(t, join(dir, "ws"), TARGET.enterpriseRef);
  const wsBefore = fsSnapshot(ws);
  const ep = makeEndpoint("v3");
  const provider = new SyntheticProvider(ep);
  const { server } = makeServer(t);
  server.openReferenceCapability(provider);
  // Session A: history-read grant + approvals for target 1 and target 2. Session B: approval for target 1.
  assert.equal((await server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: TARGET.projectScope, candidateRoot: ws, context: SESSION_A })).approved, true);
  const grantA = server.store.getActiveGrant(SESSION_A).grantId;
  const a1 = await server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  const a2 = await server.handleControlCommand({ cmd: "approve", referenceTarget: OTHER_TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  const b1 = await server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_B });
  assert.deepEqual([a1, a2, b1].map((x) => x.approved), [true, true, true]);
  assert.equal(new Set([a1, a2, b1].map((x) => x.referenceApproval.referenceApprovalId)).size, 3, "three independent approvals");
  const call = (sid: string, ref: string) => callTool(server, "reference_inspect", { ref, purpose: TARGET.purpose }, metaSid(sid));
  assert.equal((await call(SESSION_A, TARGET.entryRef)).body.status, "ok");
  assert.equal((await call(SESSION_A, OTHER_TARGET.entryRef)).body.data.version, "v9");
  assert.equal((await call(SESSION_B, TARGET.entryRef)).body.status, "ok");

  // By target ref is ambiguous across two contexts -> must name the approval id or the context.
  const ambiguous = await server.handleControlCommand({ cmd: "revoke", referenceTarget: TARGET.entryRef });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, "CONTEXT_REQUIRED");
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 3, "ambiguous revoke changed nothing");

  // Targeted revoke of A.target1: A's grant, A's target2 and B's target1 stay untouched; workspace tools still work.
  const rv = await server.handleControlCommand({ cmd: "revoke", referenceTarget: a1.referenceApproval.referenceApprovalId });
  assert.equal(rv.ok, true, JSON.stringify(rv));
  assert.equal(rv.found, true);
  assert.equal(rv.revokedScope, `reference:${a1.referenceApproval.referenceApprovalId}`);
  assertDenied(await call(SESSION_A, TARGET.entryRef), "A.target1-after-revoke");
  assert.equal((await call(SESSION_A, OTHER_TARGET.entryRef)).body.status, "ok", "A.target2 independent approval still works");
  assert.equal((await call(SESSION_B, TARGET.entryRef)).body.status, "ok", "B.target1 independent approval still works");
  assert.equal(server.store.getActiveGrant(SESSION_A)?.grantId, grantA, "A's workspace grant untouched");
  assert.equal((await callTool(server, "task_find", { projectScope: TARGET.projectScope, query: "" }, metaA())).body.status, "ok", "history-read still works after the targeted revoke");
  // Canonical loop in one context: approved v3 -> targeted revoke -> denied -> NEW approval re-reads the current v4.
  ep.setVersion(TARGET.entryRef, "v4");
  assertDenied(await call(SESSION_A, TARGET.entryRef), "still-denied-before-new-approval");
  const a1again = await server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  assert.equal(a1again.approved, true);
  assert.notEqual(a1again.referenceApproval.referenceApprovalId, a1.referenceApproval.referenceApprovalId, "a genuinely new approval");
  assert.equal((await call(SESSION_A, TARGET.entryRef)).body.data.version, "v4", "new approval re-reads the current original-end version");
  // Revoke by target ref now unambiguous (only B holds it) when the context is named.
  const rvByRef = await server.handleControlCommand({ cmd: "revoke", referenceTarget: TARGET.entryRef, context: SESSION_B });
  assert.equal(rvByRef.revoked, true);
  assert.equal(rvByRef.referenceApprovalId, b1.referenceApproval.referenceApprovalId);
  assertDenied(await call(SESSION_B, TARGET.entryRef), "B.target1-after-revoke");
  assert.equal((await call(SESSION_A, TARGET.entryRef)).body.status, "ok", "context-scoped by-ref revoke left A's new approval untouched");
  const rvNone = await server.handleControlCommand({ cmd: "revoke", referenceTarget: "refa_does-not-exist" });
  assert.equal(rvNone.found, false);
  assert.equal(rvNone.revoked, false, "not found is not a successful revoke");
  assert.equal(rvNone.ok, false);
  assert.equal(rvNone.code, "REFERENCE_APPROVAL_NOT_FOUND");
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 2, "A.target2 and A's new target1 remain");

  // Context-level revoke covers that context's reference approvals only; other contexts untouched.
  const b2 = await server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_B });
  assert.equal(b2.approved, true);
  const rvCtx = await server.handleControlCommand({ cmd: "revoke", context: SESSION_A });
  assert.equal(rvCtx.ok, true);
  assert.equal(rvCtx.revoked, true, "context revoke verified only when its grant AND its reference approvals are gone");
  assert.equal(server.store.getActiveGrant(SESSION_A), null);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 0);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_B).length, 1, "B's approval untouched by A's context revoke");
  assert.equal((await call(SESSION_B, TARGET.entryRef)).body.status, "ok", "B unaffected by A's context revoke");
  // Instance-wide revoke covers the special approvals as well.
  const rvAll = await server.handleControlCommand({ cmd: "revoke" });
  assert.equal(rvAll.ok, true);
  assert.equal(rvAll.revoked, true);
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0, "revoke --all covers reference approvals");
  assert.equal(server.store.verifyRevoked(null), true);
  assertDenied(await call(SESSION_B, TARGET.entryRef), "B-after-revoke-all");
  assert.equal(fsSnapshot(ws), wsBefore, "workspace files unchanged through every revoke");
  const rvRefAfterAll = await server.handleControlCommand({ cmd: "revoke", referenceTarget: a2.referenceApproval.referenceApprovalId });
  assert.equal(rvRefAfterAll.found, false, "already gone with the instance revoke");
  assert.equal(rvRefAfterAll.revoked, false, "already gone is not reported as a successful revoke");
  assert.equal(rvRefAfterAll.ok, false);
});

test("07B-8 关闭与恢复：关闭后不再开放引用工具、旧批准失效；重开不自动恢复，新批读当前版 v4；原 12 项与数据无变化", async (t) => {
  const dir = temp(t, "sfde-07b-ws3-");
  const ws = await makeInitializedWs(t, join(dir, "ws"), TARGET.enterpriseRef);
  const wsBefore = fsSnapshot(ws);
  const tablesBefore = tableCounts(ws);
  const ep = makeEndpoint("v3");
  const provider = new SyntheticProvider(ep);
  const { server, state } = makeServer(t);
  assert.equal((await server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: TARGET.projectScope, candidateRoot: ws, context: SESSION_A })).approved, true);
  const grantId = server.store.getActiveGrant(SESSION_A).grantId;
  const twelve = async (label: string, expectedTools: number) => {
    const tools = await listTools(server);
    assert.equal(tools.length, expectedTools, `${label}: ${expectedTools} tools`);
    assert.equal((await callTool(server, "workspace_inspect", {}, metaA())).body.status, "ok", `${label}: workspace_inspect ok`);
    const tf = await callTool(server, "task_find", { projectScope: TARGET.projectScope, query: "" }, metaA());
    assert.equal(tf.body.status, "ok", `${label}: task_find ok under the untouched grant`);
    assert.equal(server.store.getActiveGrant(SESSION_A)?.grantId, grantId, `${label}: same grant id`);
    assert.equal(fsSnapshot(ws), wsBefore, `${label}: workspace files unchanged`);
    assert.equal(tableCounts(ws), tablesBefore, `${label}: SQLite rows unchanged`);
  };
  await twelve("before-open", 12);
  server.openReferenceCapability(provider);
  const ap = await approveRef(server, { context: SESSION_A });
  assert.equal(ap.approved, true);
  assert.equal((await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA())).body.data.version, "v3", "approved read of v3");
  const lookupsAtClose = provider.lookups.length;
  const dialogsAtClose = state.dialogInputs.length;

  // Close: tool no longer exposed, old approvals die, the 12 tools and data are unchanged.
  server.closeReferenceCapability();
  assert.equal((await listTools(server)).length, 12, "closed: no reference tool");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA()), "after-close", "CAPABILITY_NOT_AVAILABLE");
  assert.equal(provider.lookups.length, lookupsAtClose, "closed: nothing looked up");
  assert.equal((await server.handleControlCommand({ cmd: "status", context: SESSION_A })).status.referenceApprovals.length, 0, "old approvals invalid after close");
  assert.equal((await approveRef(server, { context: SESSION_A })).code, "CAPABILITY_NOT_AVAILABLE", "no new approval while closed");
  assert.equal(state.dialogInputs.length, dialogsAtClose, "no dialog while closed");
  await twelve("after-close", 12);

  // Restore (re-open): old approvals are NOT restored; a new approval re-reads the current version v4.
  ep.setVersion(TARGET.entryRef, "v4");
  server.openReferenceCapability(provider);
  assert.equal((await listTools(server)).length, 15, "re-opened: three reference tools exposed again");
  assertDenied(await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA()), "old-approval-not-restored");
  assert.equal(provider.lookups.length, lookupsAtClose, "no automatic restore, nothing looked up");
  const ap2 = await approveRef(server, { context: SESSION_A });
  assert.equal(ap2.approved, true);
  assert.notEqual(ap2.referenceApproval.referenceApprovalId, ap.referenceApproval.referenceApprovalId, "new approval id");
  const v4 = await callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  assert.equal(v4.body.data.version, "v4", "new approval re-reads the current original-end version");
  assert.equal(v4.body.authorization.referenceApproval.referenceApprovalId, ap2.referenceApproval.referenceApprovalId);
  assert.equal(provider.lookups.length, lookupsAtClose + 1);
  await twelve("after-restore", 15);
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 1, "exactly the new approval is active");
  // Invalid providers are refused; the lifecycle is programmatic only.
  assert.throws(() => server.openReferenceCapability({} as any), /INVALID_REFERENCE_PROVIDER/);
  assert.equal(server.referenceEndpoints.isOpen(), true, "a refused open leaves the current capability unchanged");
  // Direct registry use without the server lifecycle is possible for trusted hosts but never from JSON.
  const bare = new ReferenceEndpointRegistry();
  assert.equal(bare.isOpen(), false, "closed by default");
  assert.equal(bare.current, null);
  const opened = bare.open(provider);
  assert.equal(opened.generation, 1);
  bare.close();
  assert.equal(bare.generation, 2, "generation advances on close so stale approvals/flows are discarded");
});

test("07B-9 状态描述一致：S03 现状、能力声明与未实现项分开，旧预设拒绝与原反例保留", async () => {
  const s03 = readFileSync(join(qoderPkgRoot, "skills/sfde-discovery/SKILL.md"), "utf8");
  for (const required of ["reference_inspect", "reference.inspect", "CAPABILITY_NOT_AVAILABLE", "SCOPE_DENIED", "REFERENCE_MISSING", "不跨会话", "30 分钟", "mcp-control approve --reference", "声明未实现", "reference.check", "reference.verify", "不自动包含引用操作", "具体项目", "零查询", "不予交付", "等待确认"]) {
    assert.equal(s03.includes(required), true, `S03 documents ${required}`);
  }
  assert.equal(s03.includes("无可靠会话时仅对同一请求一次有效"), false, "S03 no longer claims a claimable process-key approval");
  assert.equal(s03.includes("撤权（含在途）一律 `SCOPE_DENIED` 且不查询原端"), false, "S03 distinguishes pre-access denial from in-flight revocation");
  const caps = JSON.parse(readFileSync(join(qoderPkgRoot, "release/capabilities.json"), "utf8"));
  const inspect = caps.operations.find((o: any) => o.operation === "reference.inspect");
  assert.equal(inspect.status, "implemented");
  assert.equal(inspect.requiresBinding, true);
  assert.equal(inspect.readOnly, true);
  assert.deepEqual(caps.operations.filter((o: any) => o.status === "not_implemented").map((o: any) => o.operation), [], "no C04 operation remains declared-only after B1");
  for (const name of ["reference.check", "reference.verify"]) {
    const op = caps.operations.find((o: any) => o.operation === name);
    assert.equal(op.status, "implemented", `${name} implemented (B1)`);
    assert.equal(op.requiresBinding, true);
    assert.equal(op.readOnly, true);
  }
  const s = new WorkspaceMcpServer({ enableControlSocket: false, packageRoot: qoderPkgRoot, cwd: tmpdir(), dialogRunner: async () => ({ kind: "denied" }) });
  try {
    // Old preset refusals are preserved verbatim: unopened C04 ops and generic dispatchers stay blocked.
    for (const bad of ["workspace_backup", "handoff_prepare", "build_init", "reference_check", "reference_verify", "run_c04", "execute_sql"]) {
      const r = await s.handleMessage({ jsonrpc: "2.0", id: "x", method: "tools/call", params: { name: bad, arguments: {} } });
      const body = parseBody(r);
      assert.equal(body.status, "blocked");
      assert.equal(body.issues[0].code, "INVALID_INPUT", `${bad} is not an MCP tool`);
    }
    // Without a reliable session the reference approval is refused before any dialog; nothing is
    // committed and the 12 tools are untouched.
    s.openReferenceCapability(new SyntheticProvider(makeEndpoint()));
    const denied = await s.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef });
    assert.equal(denied.approved, false);
    assert.equal(denied.code, "SESSION_REQUIRED");
    assert.equal(s.store.listAllActiveReferenceApprovals().length, 0);
    assert.equal(s.store.getActiveGrant(s.store.processKey()), null, "no workspace grant appears from a reference flow");
    assert.equal((await listTools(s)).length, 15);
  } finally { s.stop(); }
});

test("07B-10 控制入口客户端校验（无需实例即可判定）：缺参、switch、--all 与 --preset 组合在发送前拒绝；用法列出专项命令", async (t) => {
  const dir = temp(t, "sfde-07b-ctl-");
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
  const full = ["--reference", TARGET.entryRef, "--purpose", TARGET.purpose, "--project", TARGET.projectScope, "--enterprise", TARGET.enterpriseRef];
  const missing = await runControl(["approve", "--reference", TARGET.entryRef, "--json"]);
  assert.equal(missing.code, 1);
  assert.equal(JSON.parse(missing.text).code, "REFERENCE_SCOPE_REQUIRED");
  assert.equal(JSON.parse(missing.text).approved, false);
  const asSwitch = await runControl(["switch", ...full, "--json"]);
  assert.equal(JSON.parse(asSwitch.text).code, "INVALID_SWITCH_REFERENCE", "switch never carries a reference approval");
  const withAll = await runControl(["revoke", "--reference", "refa_x", "--all", "--json"]);
  assert.equal(JSON.parse(withAll.text).code, "INVALID_INPUT", "--reference and --all are mutually exclusive");
  const withPreset = await runControl(["approve", ...full, "--preset", "write", "--json"]);
  assert.equal(JSON.parse(withPreset.text).code, "INVALID_INPUT", "a reference approval is not a preset");
  // No running instance: nothing is sent and nothing is claimed.
  const noInstance = await runControl(["approve", ...full, "--json"]);
  assert.equal(noInstance.code, 1);
  assert.equal(JSON.parse(noInstance.text).approved, false);
  assert.equal(JSON.parse(noInstance.text).message.includes("未发起引用专项批准"), true);
  // No running instance and no verified-exited PID: JSON, text and exit code all say NOT revoked.
  const noInstanceRevoke = await runControl(["revoke", "--reference", TARGET.entryRef, "--json"]);
  assert.equal(noInstanceRevoke.code, 1, "no instance -> non-zero exit");
  const noInstanceJson = JSON.parse(noInstanceRevoke.text);
  assert.equal(noInstanceJson.ok, false, "no instance -> not ok");
  assert.equal(noInstanceJson.revoked, false, "no instance -> revoked=false, never claimed");
  assert.equal(noInstanceJson.allVerified, false, "no instance -> allVerified=false");
  assert.equal(noInstanceJson.code, "NO_RUNNING_INSTANCE");
  assert.equal(noInstanceJson.message.includes("未执行"), true);
  assert.equal(noInstanceJson.message.includes("不能声称已撤销"), true);
  const noInstanceText = await runControl(["revoke", "--reference", TARGET.entryRef]);
  assert.equal(noInstanceText.code, 1, "text mode: same non-zero exit");
  assert.equal(noInstanceText.text.includes("未执行操作，不能声称已撤销"), true);
  // Explicit PID verified exited: the original truthful process-exit result is retained.
  const deadChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  const deadRevoke = await runControl(["revoke", "--reference", TARGET.entryRef, "--pid", String(deadChild.pid), "--json"]);
  assert.equal(deadRevoke.code, 0);
  assert.equal(JSON.parse(deadRevoke.text).verifiedByProcessExit, true);
  assert.equal(JSON.parse(deadRevoke.text).revoked, true);
  // Multiple instances and no --pid: a targeted revoke is never broadcast (cross-instance protection).
  writeFileSync(join(dir, "111.json"), JSON.stringify({ pid: process.pid, socketPath: join(dir, "111.sock"), startedAt: Date.now() }));
  writeFileSync(join(dir, "222.json"), JSON.stringify({ pid: process.pid, socketPath: join(dir, "222.sock"), startedAt: Date.now() }));
  const multi = await runControl(["revoke", "--reference", TARGET.entryRef, "--json"]);
  assert.equal(multi.code, 1);
  assert.equal(JSON.parse(multi.text).code, "PID_REQUIRED");
  assert.equal(JSON.parse(multi.text).revoked, false);
  assert.equal(JSON.parse(multi.text).message.includes("未发送请求"), true);
  const help = await runControl(["--help"]);
  assert.equal(help.code, 0);
  for (const s of ["approve --reference <ref> [--reference <ref> ...] [--op inspect|check|verify ...] --purpose <purpose> --project <项目范围> --enterprise <企业>", "revoke --reference <approvalId或目标ref>", "本会话最长 30 分钟", "revoke --all 覆盖专项", "限单一企业、具体项目", "无可靠会话直接拒绝", "覆盖等待确认、已批准、领取及在途", "多实例须 --pid"]) {
    assert.equal(help.text.includes(s), true, `usage documents ${s}`);
  }
  for (const s of ["同会话同目标多项不同用途不撤销，提示按批准 ID 选择", "无运行实例不报告成功（退出码非 0）"]) {
    assert.equal(help.text.includes(s), true, `usage documents ${s}`);
  }
});

test("07B-11 定向撤销定位：覆盖等待确认/已批准/领取/在途；找不到、歧义、错上下文不宣称成功且不误伤", async (t) => {
  const ep = makeEndpoint("v3");
  const provider = new SyntheticProvider(ep);
  const { server, state } = makeServer(t);
  server.openReferenceCapability(provider);
  let confirm!: () => void;
  state.behavior = (input: any) => input.referenceInspect.contextKey === SESSION_A
    ? new Promise((resolve) => { confirm = () => resolve({ kind: "approved" }); })
    : { kind: "approved" };

  // A has a waiting confirmation for target1; B has an approved target1. By target without context ->
  // ambiguous, nothing is revoked.
  const pendingA = server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  await new Promise((r) => setTimeout(r, 20));
  const b1 = await server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_B });
  assert.equal(b1.approved, true);
  const amb = await server.handleControlCommand({ cmd: "revoke", referenceTarget: TARGET.entryRef });
  assert.equal(amb.ok, false);
  assert.equal(amb.revoked, false);
  assert.equal(amb.code, "CONTEXT_REQUIRED");
  assert.deepEqual([...amb.contextKeys].sort(), [SESSION_A, SESSION_B]);
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 1, "ambiguous revoke changed nothing");

  // With --context B only B's approval is revoked; A's waiting confirmation stays alive.
  const rvB = await server.handleControlCommand({ cmd: "revoke", referenceTarget: TARGET.entryRef, context: SESSION_B });
  assert.equal(rvB.ok, true, JSON.stringify(rvB));
  assert.equal(rvB.revoked, true);
  assert.equal(rvB.found, true);
  assert.equal(rvB.canceledPendingConfirmations, 0);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_B).length, 0);
  confirm();
  state.behavior = { kind: "approved" };
  assert.equal((await pendingA).approved, true, "A's waiting confirmation was untouched by B's targeted revoke");

  // Revoke by id with an explicit WRONG context -> not found; A's approval is untouched.
  const aId = server.store.listActiveReferenceApprovals(SESSION_A)[0].referenceApprovalId;
  const wrongCtx = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: aId, context: SESSION_B });
  assert.equal(wrongCtx.ok, false);
  assert.equal(wrongCtx.revoked, false);
  assert.equal(wrongCtx.found, false);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 1, "wrong-context revoke did not touch A");

  // Approved + claimed + in flight: by target with context -> found, revoked, no delivery.
  let release!: () => void;
  provider.gate = new Promise<void>((res) => { release = res; });
  const pending = callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose: TARGET.purpose }, metaA());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(provider.lookups.length, 1, "the controlled end was consulted before the revoke");
  const rvInflight = await server.handleControlCommand({ cmd: "revoke", referenceTarget: TARGET.entryRef, context: SESSION_A });
  assert.equal(rvInflight.ok, true, JSON.stringify(rvInflight));
  assert.equal(rvInflight.revoked, true);
  assert.equal(rvInflight.found, true);
  assert.deepEqual(rvInflight.revokedApprovalIds, [aId]);
  release();
  provider.gate = null;
  assertDenied(await pending, "in-flight-targeted-by-target");
  assert.equal(server.store.listAllActiveReferenceApprovals().length, 0);

  // Not found is not success.
  const none = await server.handleControlCommand({ cmd: "revoke", referenceTarget: "no-such-target" });
  assert.equal(none.ok, false);
  assert.equal(none.revoked, false);
  assert.equal(none.found, false);
  assert.equal(none.code, "REFERENCE_APPROVAL_NOT_FOUND");

  // Other independent approvals in the same context are untouched.
  const a2 = await server.handleControlCommand({ cmd: "approve", referenceTarget: OTHER_TARGET.entryRef, purpose: TARGET.purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  assert.equal(a2.approved, true);
  const a3 = await server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose: "another-purpose", projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  assert.equal(a3.approved, true);
  const rvA3 = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: a3.referenceApproval.referenceApprovalId });
  assert.equal(rvA3.revoked, true);
  assert.equal(server.store.listActiveReferenceApprovals(SESSION_A).length, 1, "other target/purpose approval untouched");
  assert.equal((await callTool(server, "reference_inspect", { ref: OTHER_TARGET.entryRef, purpose: TARGET.purpose }, metaA())).body.status, "ok");
});

test("07B-12 P01 定向撤销按逻辑批准判唯一：同会话同目标多用途零变更并引导批准 ID；批准与多个在途为同一项；唯一待确认撤销后迟到不生效", async (t) => {
  const ep = makeEndpoint("v3");
  const provider = new SyntheticProvider(ep);
  const { server, state } = makeServer(t);
  server.openReferenceCapability(provider);
  const PURPOSE_OWNER = "verify-owner";
  const PURPOSE_VERSION = "verify-version";
  const approve = (purpose: string) => server.handleControlCommand({ cmd: "approve", referenceTarget: TARGET.entryRef, purpose, projectScope: TARGET.projectScope, enterpriseHint: TARGET.enterpriseRef, context: SESSION_A });
  const call = (purpose: string) => callTool(server, "reference_inspect", { ref: TARGET.entryRef, purpose }, metaA());
  const ids = () => server.store.listActiveReferenceApprovals(SESSION_A).map((a: any) => a.referenceApprovalId).sort();
  const revokeByTarget = () => server.handleControlCommand({ cmd: "revoke", referenceTarget: TARGET.entryRef, context: SESSION_A });

  // (1) Same session, same target, two purposes, both approved: revoke by target must change NOTHING.
  const o = await approve(PURPOSE_OWNER);
  const v = await approve(PURPOSE_VERSION);
  assert.deepEqual([o.approved, v.approved], [true, true]);
  const bothIds = ids();
  assert.equal(bothIds.length, 2);
  assert.equal((await call(PURPOSE_OWNER)).body.status, "ok");
  assert.equal((await call(PURPOSE_VERSION)).body.status, "ok");
  const amb1 = await revokeByTarget();
  assert.equal(amb1.ok, false, JSON.stringify(amb1));
  assert.equal(amb1.revoked, false);
  assert.equal(amb1.found, true, "matches were found: refused as ambiguous, not reported as not-found");
  assert.equal(amb1.code, "REFERENCE_APPROVAL_AMBIGUOUS");
  assert.equal(amb1.matchCount, 2);
  assert.deepEqual(amb1.candidates.map((c: any) => c.referenceApprovalId).sort(), bothIds, "both approval ids are named for precise selection");
  assert.deepEqual(amb1.candidates.map((c: any) => c.state), ["approved", "approved"]);
  assert.deepEqual(amb1.candidates.map((c: any) => c.purpose).sort(), [PURPOSE_OWNER, PURPOSE_VERSION].sort());
  assert.equal(amb1.message.includes("--reference <approvalId>"), true, "guides to approval-id selection");
  assert.equal(amb1.message.includes("未执行任何撤销"), true);
  assert.deepEqual(findRestricted(JSON.stringify(amb1)), [], "ambiguity refusal echoes no restricted detail");
  assert.deepEqual(ids(), bothIds, "ambiguous revoke changed nothing");
  assert.equal((await call(PURPOSE_OWNER)).body.status, "ok", "both approvals still work after the refusal");
  assert.equal((await call(PURPOSE_VERSION)).body.status, "ok");
  // By id: only that approval goes; the remaining one is unique and can then be revoked by target.
  const rvO = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: o.referenceApproval.referenceApprovalId });
  assert.equal(rvO.ok, true, JSON.stringify(rvO));
  assert.equal(rvO.revoked, true);
  assert.deepEqual(rvO.revokedApprovalIds, [o.referenceApproval.referenceApprovalId]);
  assert.deepEqual(ids(), [v.referenceApproval.referenceApprovalId]);
  assertDenied(await call(PURPOSE_OWNER), "owner-purpose-revoked-by-id");
  assert.equal((await call(PURPOSE_VERSION)).body.status, "ok", "other purpose untouched by the by-id revoke");
  const rvRest = await revokeByTarget();
  assert.equal(rvRest.ok, true, JSON.stringify(rvRest));
  assert.equal(rvRest.revoked, true, "the remaining unique approval can be revoked by target");
  assert.deepEqual(ids(), []);

  // (2) One approved + one waiting confirmation of ANOTHER purpose: zero change; the waiting
  // confirmation keeps its normal flow (same epoch) and still commits when the user confirms.
  const o2 = await approve(PURPOSE_OWNER);
  assert.equal(o2.approved, true);
  let confirm!: () => void;
  state.behavior = (input: any) => input.referenceInspect.purpose === PURPOSE_VERSION
    ? new Promise((resolve) => { confirm = () => resolve({ kind: "approved" }); })
    : { kind: "approved" };
  const pendingV = approve(PURPOSE_VERSION);
  await new Promise((r) => setTimeout(r, 20));
  const amb2 = await revokeByTarget();
  assert.equal(amb2.ok, false, JSON.stringify(amb2));
  assert.equal(amb2.revoked, false);
  assert.equal(amb2.code, "REFERENCE_APPROVAL_AMBIGUOUS");
  assert.equal(amb2.matchCount, 2);
  assert.deepEqual(amb2.candidates.map((c: any) => c.state).sort(), ["approved", "pending_confirmation"]);
  assert.equal("canceledPendingConfirmations" in amb2, false, "no waiting confirmation was canceled");
  assert.deepEqual(ids(), [o2.referenceApproval.referenceApprovalId], "approved item untouched");
  assert.equal((await call(PURPOSE_OWNER)).body.status, "ok");
  confirm();
  state.behavior = { kind: "approved" };
  const lateV = await pendingV;
  assert.equal(lateV.approved, true, "waiting confirmation kept its normal flow (epoch untouched) and committed");
  assert.equal(lateV.code, "OK");
  assert.equal(ids().length, 2, "now two approved purposes");
  const rvO2 = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: o2.referenceApproval.referenceApprovalId });
  assert.equal(rvO2.revoked, true);
  const rvRest2 = await revokeByTarget();
  assert.equal(rvRest2.ok, true, JSON.stringify(rvRest2));
  assert.equal(rvRest2.revoked, true, "after the by-id revoke the target is unique again");
  assert.deepEqual(ids(), []);

  // (3) One approval with TWO in-flight executions is ONE item: not ambiguous, revoked, neither delivers.
  const o3 = await approve(PURPOSE_OWNER);
  assert.equal(o3.approved, true);
  let release!: () => void;
  provider.gate = new Promise<void>((res) => { release = res; });
  const lookupsBefore = provider.lookups.length;
  const inFlight1 = call(PURPOSE_OWNER);
  const inFlight2 = call(PURPOSE_OWNER);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(provider.lookups.length, lookupsBefore + 2, "two executions of the same approval consulted the end");
  const located = server.store.locateReferenceApprovals({ targetRef: TARGET.entryRef, contextKey: SESSION_A });
  assert.equal(located.length, 1, "approval + its executions locate as ONE item");
  assert.equal(located[0].executionIds.length, 2);
  const rv3 = await revokeByTarget();
  assert.equal(rv3.ok, true, JSON.stringify(rv3));
  assert.equal(rv3.code, "OK", "one logical item: not REFERENCE_APPROVAL_AMBIGUOUS");
  assert.equal(rv3.revoked, true);
  assert.deepEqual(rv3.revokedApprovalIds, [o3.referenceApproval.referenceApprovalId]);
  release();
  provider.gate = null;
  const r1 = await inFlight1;
  const r2 = await inFlight2;
  assertDenied(r1, "in-flight-1-not-delivered");
  assertDenied(r2, "in-flight-2-not-delivered");
  assert.match(r1.body.issues[0].message, /不予交付/);
  assert.deepEqual(ids(), []);

  // (4) Unique waiting confirmation: revoke by target cancels it; the late confirm never commits.
  state.behavior = () => new Promise((resolve) => { confirm = () => resolve({ kind: "approved" }); });
  const pendingOnly = approve(PURPOSE_OWNER);
  await new Promise((r) => setTimeout(r, 20));
  const rvPending = await revokeByTarget();
  assert.equal(rvPending.ok, true, JSON.stringify(rvPending));
  assert.equal(rvPending.revoked, true);
  assert.equal(rvPending.found, true);
  assert.equal(rvPending.canceledPendingConfirmations, 1);
  confirm();
  state.behavior = { kind: "approved" };
  const lateOnly = await pendingOnly;
  assert.equal(lateOnly.approved, false, "late confirm of the revoked unique waiting confirmation never commits");
  assert.equal(lateOnly.code, "SUPERSEDED");
  assert.deepEqual(ids(), []);
  assertDenied(await call(PURPOSE_OWNER), "nothing-claimable-after-canceled-confirmation");
});
