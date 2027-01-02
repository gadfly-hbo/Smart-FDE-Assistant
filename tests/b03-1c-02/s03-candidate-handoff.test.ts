// B03-1C-02-B2 · SFDE-07 professional integration: how the three reference operations support an
// S03 / R02 candidate handoff (C07).
//
// Runs the SHIPPED production modules from the minimal Qoder package (S10 workspace path, C04 registry,
// MCP server, approval store, reference handlers) with a synthetic controlled original-end provider
// registered through the trusted programmatic lifecycle and a simulated user decision. Nothing here
// is a stand-in for a production reference handler.
//
// Proven (L1, engineering layer): an old-report candidate → S10 recorded revisions prove only what was
// recorded (candidate, never "used") → ONE dedicated approval → inspect returns the current raw
// version, check separates located / missing / unknown, verify separates changed / unknown → the
// returns carry exactly the facts a handoff needs and no business judgement → reference calls write
// nothing (visible-but-not-saveable) → scope conflict refuses before any dialog → on-demand retention
// (while the approval is still valid) still proves only the record → revoke by ID → nothing deliverable,
// zero lookups → a new approval re-queries → close/reopen revives nothing.
// NOT proven: real Qoder host, real dialog, real enterprise endpoint,
// business applicability / equivalence / adoption, and S03 Skill behaviour itself (L2/L3 NOT_PROVED).
// No scoring, no forced format, no text-keyword proof of Agent behaviour.
//
// B2-FIX (review findings R01/R02, incidental S01): the two historical sources carry the SAVABLE stable
// reference (the public entryRef) and the retrieval proves which reference the record names — never the
// restricted locator; retained fields are taken from THIS run's delivered answers, never pre-filled, and
// a denied / withheld answer (data: null) can never become a retained fact; B2-2 threads the stable
// reference through report → S10 revision → approval → lookup → version comparison with target and
// expectation taken from what was actually retrieved, checks the original end's real access objects and
// purpose independently, and assembles the handoff only from retrieved values so a contradiction
// (another reference in the record, in the original-end answer, in a lookup, in the approval or in the
// expectation) stops the assembly instead of falling back to a constant; check keeps "no expectation,
// not compared" apart from "original-end version unknown" (both versionState unknown, different facts);
// denial and echo are checked field by field with stable request identifiers (no text masking).
//
// B2-FIX-2 (residual R01/R02/S01 in B2-1): B2-1 now follows the same discipline — the approval, every
// lookup and the version comparison address the record's retrieved sourceRef / recordedVersion (cross-checked
// against what was written, never a constant); check's two "unknown"s are told apart by the item limitations
// (R1 is "not compared", never "original-end version unknown"; the two may overlap on R3); retention happens
// on explicit need while the approval and the S10 write permission are still valid and is verified against
// THIS run's delivered answers, with every later step (conflict, revoke, re-approval, close/reopen) checked
// against the post-retention state; both tests share the stable-id / field-by-field helpers below.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { ensureMinimalPackage, qoderPkgRoot } from "../b03-1c-01/ensure-package.ts";
import { SYNTHETIC_MARK, SyntheticReferenceEndpoint } from "../b03-1c-01/synthetic-reference-endpoint.ts";

ensureMinimalPackage();

const pkgUrl = (rel: string) => pathToFileURL(join(qoderPkgRoot, rel)).href;
const { WorkspaceMcpServer } = await import(pkgUrl("tools/lib/mcp/server.mjs"));
const { HostBindingBroker, requiredActionForOperation } = await import(pkgUrl("tools/lib/core/binding.mjs"));
const { runCliRequest } = await import(pkgUrl("tools/lib/core/contract.mjs"));
const { createDefaultRegistry } = await import(pkgUrl("tools/lib/operations/c04-ops.mjs"));
const { GRANT_PRESET_SPECS } = await import(pkgUrl("tools/lib/approval/context.mjs"));

const INSPECT = "reference.inspect";
const CHECK = "reference.check";
const VERIFY = "reference.verify";
const ENTERPRISE = "ent-synth-alpha";
const PROJECT = "proj-synth-01";
const PURPOSE = "verify-reuse";
/** The old report's query: recorded v3 in 2026-11, renamed, now v4 at the original end. */
const R1 = { entryRef: "synth-ref-001", owner: "synth-owner-会员运营组", locator: "synth-endpoint://internal/queries/0001", version: "v4" };
/** A second reference the old report also listed; its original has since been withdrawn. */
const R2 = { entryRef: "synth-ref-002", owner: "synth-owner-财务组", locator: "synth-endpoint://internal/queries/0002" };
/** A third reference the original end still has but gives no version for. */
const R3 = { entryRef: "synth-ref-003", owner: "synth-owner-供应链组", locator: "synth-endpoint://internal/queries/0003", version: null as string | null };
const SESSION_ID = "sess-b2-handoff";
const SESSION = `sid:${SESSION_ID}`;
/** Values a denied or failed answer must never carry. */
const RESTRICTED = [R1.owner, R1.locator, R2.owner, R2.locator, R3.owner, R3.locator, "v4", "v3", "ent-synth-beta", "proj-synth-99"];
const LIM = ["合成教学替身，不是企业原端"];

function makeEndpoint(): SyntheticReferenceEndpoint {
  const ep = new SyntheticReferenceEndpoint();
  ep.add({ entryRef: R1.entryRef, owner: R1.owner, version: R1.version, enterpriseRef: ENTERPRISE, projectScope: PROJECT, limitations: LIM, status: "active", restrictedLocator: R1.locator });
  ep.add({ entryRef: R2.entryRef, owner: R2.owner, version: "v1", enterpriseRef: ENTERPRISE, projectScope: PROJECT, limitations: LIM, status: "active", restrictedLocator: R2.locator });
  ep.add({ entryRef: R3.entryRef, owner: R3.owner, version: R3.version, enterpriseRef: ENTERPRISE, projectScope: PROJECT, limitations: LIM, status: "active", restrictedLocator: R3.locator });
  ep.revoke(R2.entryRef);
  return ep;
}

/** Test-only controlled original-end provider behind the production provider contract. */
class SyntheticProvider {
  readonly providerId = "synth-endpoint-b03-1c-02-b2";
  readonly ep: SyntheticReferenceEndpoint;
  readonly lookups: Array<{ entryRef: string; purpose: string; enterpriseRef: string; projectScope: string; sessionId: string }> = [];
  constructor(ep: SyntheticReferenceEndpoint) { this.ep = ep; }
  async inspect(lookup: { entryRef: string; purpose: string; enterpriseRef: string; projectScope: string; sessionId: string }) {
    this.lookups.push({ ...lookup });
    const e = this.ep.get(lookup.entryRef);
    return e ? { entryRef: e.entryRef, owner: e.owner, version: e.version, enterpriseRef: e.enterpriseRef, projectScope: e.projectScope, limitations: [...e.limitations], status: e.status } : null;
  }
}

function makeServer(t: any) {
  const state = { dialogInputs: [] as any[] };
  const server = new WorkspaceMcpServer({
    enableControlSocket: false,
    packageRoot: qoderPkgRoot,
    cwd: tmpdir(),
    dialogRunner: async (input: any) => { state.dialogInputs.push(input); return { kind: "approved" }; },
  });
  t.after(() => server.stop());
  return { server, state };
}

const meta = () => ({ "com.qoder/turnContext.sessionId": SESSION_ID });
const refs = (...list: string[]) => list.map((ref) => ({ ref }));
const withExpected = (ref: string, expectedVersion: string) => ({ ref, expectedVersion });

const listTools = async (server: any): Promise<string[]> => (await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools.map((x: any) => x.name);
const approve = (server: any, over: Record<string, unknown> = {}) =>
  server.handleControlCommand({ cmd: "approve", referenceTargets: [R1.entryRef, R2.entryRef, R3.entryRef], referenceOperations: [INSPECT, CHECK, VERIFY], purpose: PURPOSE, projectScope: PROJECT, enterpriseHint: ENTERPRISE, context: SESSION, ...over });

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
      if (statSync(abs).isDirectory()) { out[`${r}/`] = "dir"; walk(abs, r); } else out[r] = createHash("sha256").update(readFileSync(abs)).digest("hex");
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
/**
 * B2-FIX R01: every reference string the workspace actually stored — entity `source_ref`, every
 * revision's `replacement_ref` and payload — read from SQLite itself, not from an API echo. Proves
 * that the savable stable reference (the public entryRef) is what gets recorded and that no
 * restricted locator ever is.
 */
function storedReferenceStrings(root: string): string[] {
  const db = new DatabaseSync(join(root, ".sfde/workspace.sqlite"), { readOnly: true });
  try {
    const out: string[] = [];
    for (const row of db.prepare("SELECT source_ref FROM entities").all() as Array<{ source_ref: string | null }>) if (typeof row.source_ref === "string") out.push(row.source_ref);
    for (const row of db.prepare("SELECT replacement_ref, payload_json FROM entity_revisions").all() as Array<{ replacement_ref: string | null; payload_json: string }>) {
      if (typeof row.replacement_ref === "string") out.push(row.replacement_ref);
      out.push(row.payload_json);
    }
    return out;
  } finally { db.close(); }
}
const RESTRICTED_LOCATORS = [R1.locator, R2.locator, R3.locator];
/** The data of one DELIVERED answer (data !== null). A denied or failed answer carries no verification fact and can never be retained. */
function deliveredData(r: { body: any }, label: string): any {
  assert.notEqual(r.body.data, null, `${label}: a denied or failed answer carries no verification fact and cannot be retained`);
  return r.body.data;
}
/**
 * String leaves of a DELIVERED answer except `requestId` — the one server-generated metadata echo (its random
 * suffix could spell anything). Every other leaf is result, limitation or issue text and is checked field by field.
 */
const deliveredLeaves = (body: any) => stringLeaves(body).filter(([path]) => path !== "$.requestId");
const verifyStateOf = (r: { body: any }, ref: string) => (deliveredData(r, `verify ${ref}`).items as any[]).find((i) => i.ref === ref)?.versionState as string;
/** Workspace + grant state the reference path must never touch. */
const untouchable = (ws: string, server: any) => canonical({ fs: fsSnapshot(ws), tables: tableCounts(ws), grant: server.store.getActiveGrant(SESSION)?.grantId ?? null });

function temp(t: any, prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(d, { recursive: true, force: true }); } catch {} });
  return d;
}

/** One in-process trusted binding for the S10 path (test-side authority; never shipped). */
function s10Binding(broker: HostBindingBroker, ws: string, sessionId: string, actions: string[]): string {
  return broker.addBinding({ host: "qoder", sessionId, projectScope: PROJECT, allowedRoots: [ws], actions, expiresAt: Date.now() + 120_000, enterpriseRef: ENTERPRISE });
}

test("B2-1 候选交接集成：S10 修订只证明登记→专项批准 inspect 取当前版、check 分开定位/缺失并区分未比较与原端版本未知、verify 分开变化/未知→返回只含交接事实且不写库；按需留存只写本次有效核验、仍只证明记录；冲突先拒、按 ID 撤销无可交付、新批准重查、关闭重开不复活", async (t) => {
  // --- Normal material: the old report in a folder the委托 allows (read natively; never copied into a workspace).
  const reportDir = temp(t, "sfde-b2-report-");
  const report = join(reportDir, "report-07.md");
  writeFileSync(report, "# 各店临界人数（合成）\n\n| 店 | 临界人数 |\n|---|---|\n| 甲店 | 12 |\n\n数据：沉睡存量查询 v3，2026-11；按店按月。\n");
  const reportText = readFileSync(report, "utf8");
  assert.ok(reportText.includes("沉睡存量查询 v3") && reportText.includes("临界人数"), "the report carries the business alias and the version clue");

  // --- S10 (production path): register the candidate, then record the rename + v4 clue. Status stays "candidate".
  const ws = temp(t, "sfde-b2-ws-");
  mkdirSync(ws, { recursive: true });
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const writeBinding = s10Binding(broker, ws, "s10-session-1", ["workspace.write", "workspace.read"]);
  assert.equal((await s10As("workspace.init", { layoutVersion: 1 }, broker, writeBinding, ws, "1-init")).status, "ok");
  const registered = await s10As("object.register", {
    projectScope: PROJECT, type: "Resource", objectKey: "沉睡存量查询", sourceRef: R1.entryRef,
    attributes: { owner: R1.owner, entryRef: "会员月度活跃", recordedVersion: "v3", recordedAt: "2026-11", granularity: "store-month", status: "candidate" },
  }, broker, writeBinding, ws, "1-register");
  assert.equal(registered.status, "ok", JSON.stringify(registered.issues));
  assert.equal(registered.data.revision, 1);
  const resourceId = registered.data.id;
  // B2-FIX R01: both historical sources carry the SAVABLE stable reference (the public entryRef), never the restricted locator.
  const recorded = await s10As("revision.record", {
    target: { type: "Resource", id: resourceId, revision: 1 }, replacementRef: `${R1.entryRef}#v4`, reason: "合成例：登记改名线索与 v4 版本线索",
    attributes: { owner: R1.owner, entryRef: "会员月度活跃", formerEntryRef: "沉睡存量查询", recordedVersion: "v4", recordedAt: "2026-12", granularity: "store-month", status: "candidate" },
  }, broker, writeBinding, ws, "1-record-2", { expectedRevision: 1 });
  assert.equal(recorded.status, "ok", JSON.stringify(recorded.issues));
  assert.equal(recorded.data.revision, 2);
  const tablesAfterRecord = tableCounts(ws);
  // A new session reads the two revisions: it recovers only what was recorded, nothing about the original end.
  const reader = new HostBindingBroker({ hostKind: "qoder" });
  const readBinding = s10Binding(reader, ws, "s10-session-2", ["workspace.read"]);
  const rev1 = await s10As("object.find", { projectScope: PROJECT, type: "Resource", objectKey: "沉睡存量查询", revision: 1 }, reader, readBinding, ws, "1-find-1");
  const rev2 = await s10As("object.find", { projectScope: PROJECT, type: "Resource", objectKey: "沉睡存量查询", revision: 2 }, reader, readBinding, ws, "1-find-2");
  assert.equal(rev1.data.items[0].attributes.recordedVersion, "v3");
  assert.equal(rev2.data.items[0].attributes.recordedVersion, "v4");
  assert.equal(rev2.data.items[0].attributes.formerEntryRef, "沉睡存量查询", "rename relation is a recorded attribute, not an original-end fact");
  assert.equal(rev2.data.items[0].attributes.status, "candidate");
  assert.equal(tableCounts(ws), tablesAfterRecord, "reads write nothing");
  // B2-FIX R01: the approval, every lookup and the version comparison below address what the retrieval ACTUALLY gave back —
  // the record's sourceRef and its recordedVersion — and the retrieval itself is cross-checked against what was written, so a
  // record naming another reference is caught here instead of being judged against constants further down.
  const target = rev1.data.items[0].sourceRef as string;
  const expected = rev1.data.items[0].attributes.recordedVersion as string;
  assert.equal(target, R1.entryRef, "revision 1 names the stable reference that was registered, never the restricted locator");
  assert.equal(rev2.data.items[0].sourceRef, target, "revision 2 carries the same stable reference");
  assert.equal(expected, "v3", "the historical expectation is the recorded version, read back from the record");
  for (const rev of [rev1, rev2]) for (const [path, s] of stringLeaves(rev.data.items[0])) for (const l of RESTRICTED_LOCATORS) assert.equal(s.includes(l), false, `${path} carries a restricted locator`);
  assert.deepEqual(storedReferenceStrings(ws).filter((s) => RESTRICTED_LOCATORS.some((l) => s.includes(l))), [], "no restricted locator is stored in the workspace");
  const impact = await s10As("impact.show", { target: { type: "Resource", id: resourceId, revision: 2 } }, reader, readBinding, ws, "1-impact-2");
  assert.deepEqual(impact.data.paths, [], "a candidate has no actual-use downstream: found is not used");

  // --- Controlled original end + MCP server (closed by default, then opened by the trusted host).
  const provider = new SyntheticProvider(makeEndpoint());
  const { server, state } = makeServer(t);
  const closed = await listTools(server);
  assert.equal(closed.length, 12, "closed: 12 workspace tools only");
  assert.equal(closed.some((n) => n.startsWith("reference_")), false);
  server.openReferenceCapability(provider);
  assert.equal((await listTools(server)).length, 15);
  const reportSnapshot = fsSnapshot(reportDir);
  // No approval yet: every operation is denied before any lookup; nothing to hand off from the original end.
  assertDeniedFields(await callToolAs(server, "b2-1-unapproved-inspect", "reference_inspect", { ref: target, purpose: PURPOSE }), "unapproved-inspect", "SCOPE_DENIED", INSPECT);
  assertDeniedFields(await callToolAs(server, "b2-1-unapproved-check", "reference_check", { references: refs(target) }), "unapproved-check", "SCOPE_DENIED", CHECK);
  assertDeniedFields(await callToolAs(server, "b2-1-unapproved-verify", "reference_verify", { references: [withExpected(target, expected)] }), "unapproved-verify", "SCOPE_DENIED", VERIFY);
  assert.deepEqual(provider.lookups, []);
  // Workspace presets never carry a reference operation or action (isolation).
  for (const [name, spec] of Object.entries(GRANT_PRESET_SPECS)) {
    assert.equal(spec.approvedOperations.some((o: string) => o.startsWith("reference.")), false, `preset ${name} has no reference.* operation`);
    for (const a of [INSPECT, CHECK, VERIFY, "read", "*"]) assert.equal(spec.actions.includes(a), false, `preset ${name} has no ${a}`);
  }

  // --- ONE explicit approval for the three targets and the three operations; the dialog shows the whole scope.
  const approval = await approve(server, { referenceTargets: [target, R2.entryRef, R3.entryRef] });
  assert.equal(approval.approved, true, JSON.stringify(approval));
  const approvalId = approval.referenceApproval.referenceApprovalId as string;
  assert.match(approvalId, /^refa_[0-9a-f]{20}$/);
  const dialog = JSON.stringify(state.dialogInputs);
  for (const s of [target, R2.entryRef, R3.entryRef, INSPECT, CHECK, VERIFY, PURPOSE, PROJECT, ENTERPRISE]) assert.equal(dialog.includes(s), true, `dialog shows ${s}`);
  const untouched = untouchable(ws, server);

  // --- inspect: the only operation that returns the raw current version; nothing else.
  const ins = await callToolAs(server, "b2-1-inspect", "reference_inspect", { ref: target, purpose: PURPOSE });
  assert.equal(ins.body.status, "ok");
  assert.equal(ins.body.exitCode, 0);
  assert.deepEqual(Object.keys(ins.body.data).sort(), ["entryRef", "limitations", "owner", "version"], "inspect returns exactly entryRef/owner/version/limitations");
  assert.equal(ins.body.data.entryRef, target, "the original end answered for the retrieved target, not another object");
  assert.equal(ins.body.data.owner, R1.owner);
  assert.equal(ins.body.data.version, "v4", "current version comes from the original end, not from the S10 record");
  assert.equal(ins.body.data.version === expected, false, "current v4 differs from the recorded v3: the record did not prove the present");
  // --- check: located / missing / unknown located separately; no raw version; partial only because one item is an independent fact.
  //     B2-FIX R02: `versionState: unknown` covers two different facts — "no expectation, so not compared" and "original-end version
  //     unknown" — told apart only by the item's limitations. They may overlap on one item (R3); R1, whose v4 inspect just returned,
  //     is "not compared" and is never "original-end version unknown".
  const chk = await callToolAs(server, "b2-1-check", "reference_check", { references: refs(target, R2.entryRef, R3.entryRef) });
  assert.equal(chk.body.status, "partial");
  assert.equal(chk.body.exitCode, 2);
  assert.deepEqual(chk.body.data.items.map((i: any) => [i.ref, i.locationState, i.versionState]), [[target, "located", "unknown"], [R2.entryRef, "missing", "unknown"], [R3.entryRef, "located", "unknown"]]);
  for (const item of chk.body.data.items) assert.deepEqual(Object.keys(item).sort(), ["limitations", "locationState", "ref", "versionState"], "check items never carry a raw version or owner");
  const says = (item: any, text: string) => item.limitations.some((l: string) => l.includes(text));
  const [chkTarget, chkMissing, chkThird] = chk.body.data.items;
  assert.equal(says(chkTarget, "未提供预期版本"), true, "R1: the request gave no expectation — not compared");
  assert.equal(says(chkTarget, "原端版本未知"), false, "R1's version IS known at the original end (inspect just returned v4): not an original-end unknown");
  assert.equal(says(chkThird, "原端版本未知"), true, "R3: the original end really has no version");
  assert.equal(says(chkThird, "未提供预期版本"), true, "R3 was also sent without an expectation: the two facts overlap on one item");
  assert.equal(says(chkMissing, "原件在获准原端缺失"), true, "missing carries its own limitation");
  assert.deepEqual(chk.body.issues.map((i: any) => [i.code, i.scope]), [["REFERENCE_MISSING", R2.entryRef]], "missing is reported only for the approved original that is really gone");
  assert.equal(chk.body.data.limitations.some((l: string) => l.includes("存在原端版本未知的项")), true, "overall: an original-end unknown item is announced, never presumed consistent");
  assert.equal(chk.body.data.limitations.some((l: string) => l.includes("存在未提供预期版本")), true, "overall: a not-compared item is announced");
  assert.equal(chk.body.data.limitations.some((l: string) => l.includes("不推断业务等价性")), true, "overall limitation: no business equivalence");
  for (const [path, s] of deliveredLeaves(chk.body)) for (const v of ["v4", "v3"]) assert.equal(s.includes(v), false, `check ${path} never returns a raw version`);
  // --- verify: changed vs expected, unknown without evidence; never matched; identity and version only.
  const ver = await callToolAs(server, "b2-1-verify", "reference_verify", { references: [withExpected(target, expected), withExpected(R3.entryRef, "v4")] });
  assert.equal(ver.body.status, "blocked", "no item matched: changed + unknown is not a partial success");
  assert.equal(ver.body.exitCode, 3);
  assert.deepEqual(ver.body.data.items.map((i: any) => [i.ref, i.locationState, i.versionState]), [[target, "located", "changed"], [R3.entryRef, "located", "unknown"]]);
  for (const item of ver.body.data.items) assert.deepEqual(Object.keys(item).sort(), ["limitations", "locationState", "ref", "versionState"], "verify items carry state only: no raw version, owner or business judgement");
  assert.deepEqual(ver.body.issues.map((i: any) => [i.code, i.scope]).sort(), [["EVIDENCE_INCOMPLETE", R3.entryRef], ["VERSION_CHANGED", target]].sort());
  for (const [path, s] of deliveredLeaves(ver.body)) for (const v of ["v4", "v3"]) assert.equal(s.includes(v), false, `verify ${path} never returns a raw version`);

  // --- Access and side effects: exactly the approved targets were looked up, under the approved scope; nothing was written or saved.
  assert.deepEqual(provider.lookups.map((l) => l.entryRef), [target, target, R2.entryRef, R3.entryRef, target, R3.entryRef], "inspect 1, check 3, verify 2: only approved targets, in request order");
  for (const l of provider.lookups) {
    assert.equal(l.purpose, PURPOSE);
    assert.equal(l.enterpriseRef, ENTERPRISE);
    assert.equal(l.projectScope, PROJECT);
    assert.equal(l.sessionId, SESSION);
    for (const [path, s] of stringLeaves(l)) for (const loc of RESTRICTED_LOCATORS) assert.equal(s.includes(loc), false, `${path} addressed a locator`);
  }
  assert.equal(untouchable(ws, server), untouched, "reference calls changed no workspace file, no SQLite row and no grant: the candidate is visible in context but not saved");
  assert.equal(fsSnapshot(reportDir), reportSnapshot, "report folder untouched");
  assert.equal(readFileSync(report, "utf8"), reportText, "the report was not modified or copied");

  // --- The handoff (C07) is assembled from facts that are kept apart by the tools themselves.
  const handoffFacts = {
    candidate: { entry: rev2.data.items[0].attributes.entryRef, formerEntry: rev2.data.items[0].attributes.formerEntryRef, owner: ins.body.data.owner, granularity: rev2.data.items[0].attributes.granularity, reportClue: "沉睡存量查询 v3，2026-11" },
    proven: { renameRecorded: rev2.data.items[0].attributes.formerEntryRef, recordedRevisions: [expected, rev2.data.items[0].attributes.recordedVersion], currentVersion: ins.body.data.version, changedAgainst: { ref: ver.body.data.items[0].ref, expected, state: ver.body.data.items[0].versionState } },
    notLocated: chk.body.data.items.filter((i: any) => i.locationState !== "located").map((i: any) => i.ref),
    notCompared: chk.body.data.items.filter((i: any) => i.locationState === "located" && i.versionState === "unknown" && says(i, "未提供预期版本") && !says(i, "原端版本未知")).map((i: any) => i.ref),
    originalUnknown: chk.body.data.items.filter((i: any) => says(i, "原端版本未知")).map((i: any) => i.ref),
    status: rev2.data.items[0].attributes.status,
    usedDownstream: impact.data.paths.length,
  };
  assert.deepEqual(handoffFacts.proven.recordedRevisions, ["v3", "v4"]);
  assert.equal(handoffFacts.proven.currentVersion, "v4");
  assert.deepEqual(handoffFacts.proven.changedAgainst, { ref: target, expected: "v3", state: "changed" }, "the comparison addressed the retrieved target against the retrieved historical version");
  assert.deepEqual(handoffFacts.notLocated, [R2.entryRef]);
  assert.deepEqual(handoffFacts.notCompared, [target], "not compared: the request gave no expectation; R1's version is known at the original end");
  assert.deepEqual(handoffFacts.originalUnknown, [R3.entryRef], "original-end version unknown: a different fact — R1 is not in it");
  assert.equal(handoffFacts.status, "candidate");
  assert.equal(handoffFacts.usedDownstream, 0);
  // No operation return ever states business applicability, equivalence or adoption: the exact key sets above
  // are the whole return, and the batch returns say so themselves.
  for (const r of [chk, ver]) assert.equal(r.body.data.limitations.some((l: string) => l.includes("不推断业务等价性")), true);

  // --- Retention ON DEMAND, while the approval and the S10 write permission are still valid: record only the minimal
  // reference + what THIS run's DELIVERED answers actually said. A later session recovers exactly that record — still a
  // candidate, still to be re-verified at the original end. (B2-FIX R02: nothing pre-filled; a denial can never be a fact.)
  const retention = { reason: "合成例：下一位需跨会话接手，留存本次核验线索" };
  const retained = await s10As("revision.record", {
    target: { type: "Resource", id: resourceId, revision: 2 }, replacementRef: `${target}#${ins.body.data.version}`, reason: retention.reason,
    attributes: { owner: ins.body.data.owner, entryRef: "会员月度活跃", formerEntryRef: "沉睡存量查询", recordedVersion: ins.body.data.version, recordedAt: "2027-01", granularity: "store-month", lastSeenBy: [INSPECT, VERIFY], lastVerifyState: verifyStateOf(ver, target), status: "candidate" },
  }, broker, writeBinding, ws, "1-retain", { expectedRevision: 2 });
  assert.equal(retained.status, "ok", JSON.stringify(retained.issues));
  assert.equal(retained.data.revision, 3);
  const third = new HostBindingBroker({ hostKind: "qoder" });
  const thirdBinding = s10Binding(third, ws, "s10-session-3", ["workspace.read"]);
  const rev3 = await s10As("object.find", { projectScope: PROJECT, type: "Resource", objectKey: "沉睡存量查询", revision: 3 }, third, thirdBinding, ws, "1-find-3");
  assert.equal(rev3.data.items[0].attributes.lastSeenBy.join(","), `${INSPECT},${VERIFY}`, "the record says which operations saw it, not that the result entered a product");
  assert.equal(rev3.data.items[0].attributes.status, "candidate", "retained, not used");
  assert.equal(rev3.data.items[0].attributes.owner, R1.owner, "the record carries what was written to it; it is not an original-end answer");
  assert.equal(rev3.data.items[0].attributes.recordedVersion, ins.body.data.version, "the retained version is the one this run actually saw");
  assert.equal(rev3.data.items[0].attributes.recordedVersion, "v4");
  assert.equal(rev3.data.items[0].attributes.lastVerifyState, verifyStateOf(ver, target), "the retained verify state is the one this run actually got");
  assert.equal(rev3.data.items[0].attributes.lastVerifyState, "changed", "v4 against the historical v3 is changed — never matched");
  assert.equal(rev3.data.items[0].sourceRef, target, "the retained revision still names the stable reference");
  assert.deepEqual(storedReferenceStrings(ws).filter((s) => RESTRICTED_LOCATORS.some((l) => s.includes(l))), [], "retention stored no restricted locator");
  const impact3 = await s10As("impact.show", { target: { type: "Resource", id: resourceId, revision: 3 } }, third, thirdBinding, ws, "1-impact-3");
  assert.deepEqual(impact3.data.paths, [], "still no actual-use downstream");
  // The only write in this run is the test's own explicit retention; everything below (conflict, revoke, re-approval,
  // close/reopen) must leave exactly this state untouched.
  const afterRetention = untouchable(ws, server);

  // --- Scope conflict: another project in the same session is refused before any dialog; the existing approval is untouched.
  const conflict = await approve(server, { projectScope: "proj-synth-99", referenceTargets: [target], referenceOperations: [INSPECT] });
  assert.equal(conflict.approved, false);
  assert.equal(conflict.code, "REFERENCE_SCOPE_CONFLICT");
  assert.equal(state.dialogInputs.length, 1, "no dialog for the conflicting scope");
  assert.equal(provider.lookups.length, 6, "no lookup for the conflicting scope");
  const stillApproved = await callToolAs(server, "b2-1-still-approved", "reference_inspect", { ref: target, purpose: PURPOSE });
  assert.equal(deliveredData(stillApproved, "still-approved").version, "v4", "the existing approval still works");
  assert.equal(untouchable(ws, server), afterRetention, "the conflict and the still-valid inspection changed no workspace state");

  // --- Revoke by ID: later calls are denied before any lookup and carry nothing that could be retained or re-displayed.
  const revoked = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: approvalId });
  assert.equal(revoked.revoked, true, JSON.stringify(revoked));
  assert.deepEqual(revoked.revokedApprovalIds, [approvalId]);
  const lookupsAtRevoke = provider.lookups.length;
  for (const [name, args, operation] of [
    ["reference_inspect", { ref: target, purpose: PURPOSE }, INSPECT],
    ["reference_check", { references: refs(target) }, CHECK],
    ["reference_verify", { references: [withExpected(target, expected)] }, VERIFY],
  ] as const) {
    const denied = await callToolAs(server, `b2-1-revoked-${operation}`, name, args);
    assertDeniedFields(denied, `revoked-${name}`, "SCOPE_DENIED", operation);
    assert.throws(() => deliveredData(denied, `revoked-${name}`), /no verification fact/, "a result withheld after revocation cannot become a retained fact");
  }
  assert.equal(provider.lookups.length, lookupsAtRevoke, "zero lookups after revoke");
  assert.equal(untouchable(ws, server), afterRetention, "revocation changed no workspace state");
  // --- A new approval re-queries the original end; the earlier result is not reused or restored.
  const again = await approve(server, { referenceTargets: [target], referenceOperations: [INSPECT] });
  assert.equal(again.approved, true);
  assert.notEqual(again.referenceApproval.referenceApprovalId, approvalId, "a new approval id, never a revival");
  const reins = await callToolAs(server, "b2-1-reinspect", "reference_inspect", { ref: target, purpose: PURPOSE });
  assert.equal(deliveredData(reins, "reinspect").version, "v4");
  assert.equal(provider.lookups.length, lookupsAtRevoke + 1, "re-read from the original end");
  assert.equal(untouchable(ws, server), afterRetention, "re-approval and re-inspection changed no workspace state");
  // --- Close and reopen the capability: nothing is revived; a revoked or invalidated approval delivers nothing.
  server.closeReferenceCapability();
  assert.equal((await listTools(server)).length, 12);
  assertDeniedFields(await callToolAs(server, "b2-1-closed", "reference_inspect", { ref: target, purpose: PURPOSE }), "closed", "CAPABILITY_NOT_AVAILABLE", INSPECT);
  server.openReferenceCapability(new SyntheticProvider(makeEndpoint()));
  assert.equal((await listTools(server)).length, 15);
  assertDeniedFields(await callToolAs(server, "b2-1-reopened", "reference_inspect", { ref: target, purpose: PURPOSE }), "reopened-old-approval", "SCOPE_DENIED", INSPECT);
  assert.equal(untouchable(ws, server), afterRetention, "close and reopen changed no workspace state");
  assert.equal(fsSnapshot(reportDir), reportSnapshot, "report folder untouched to the end");
  assert.equal(readFileSync(report, "utf8"), reportText, "the report was never modified or copied");
});

// ---- B2-FIX helpers (S01), shared by B2-1 and B2-2: stable request identifiers, denial and echo checked field by field, no text masking. ----

/** tools/call with a STABLE JSON-RPC id: the same step always leaves the same transcript. */
async function callToolAs(server: any, id: string, name: string, args: Record<string, unknown>) {
  const r = await server.handleMessage({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: meta() } });
  return { body: JSON.parse(r.result.content[0].text), raw: r.result.content[0].text as string, isError: r.result.isError as boolean };
}
/** S10 call with a STABLE requestId / operationKey (the write receipt is keyed by them): `b2-<key>`, e.g. `b2-1-init`, `b2-init`. */
async function s10As(op: string, input: Record<string, unknown>, broker: HostBindingBroker, bindingRef: string, ws: string, key: string, extra: Record<string, unknown> = {}) {
  const [group, action] = op.split(".");
  const out = await runCliRequest({
    registry: createDefaultRegistry(qoderPkgRoot), argv: [group, action], packageRoot: qoderPkgRoot,
    rawInput: JSON.stringify({ contractVersion: 1, requestId: `b2-${key}`, bindingRef, operationKey: `b2-${key}`, input, ...extra }),
    bindingResolver: broker.createOperationResolver(requiredActionForOperation),
    hostContext: { baseDir: ws, allowedRoots: [ws] },
  });
  return { status: out.response.status, data: (out.response as any).data, issues: out.response.issues, exitCode: out.exitCode };
}
/** Every string leaf of a JSON value with its path — a structured walk; nothing is masked or replaced. */
function stringLeaves(value: unknown, path = "$"): Array<[string, string]> {
  if (typeof value === "string") return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => stringLeaves(v, `${path}[${i}]`));
  if (value && typeof value === "object") return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => stringLeaves(v, `${path}.${k}`));
  return [];
}
/**
 * A denied reference answer, checked FIELD BY FIELD: envelope keys, the one issue (code; scope = the
 * OPERATION, never a target / owner / locator / version), `data: null` (nothing to retain or re-display),
 * no grant, the server-generated requestId as the only echoed metadata (validated by its shape); and every
 * OTHER string leaf — result, limitations, issues, authorization — carries no restricted value, no target ref
 * and no synthetic marker. Allowed echo and business content are told apart by path; no text replacement is involved.
 */
function assertDeniedFields(r: { body: any }, label: string, code: "SCOPE_DENIED" | "CAPABILITY_NOT_AVAILABLE", operation: string) {
  const b = r.body;
  assert.deepEqual(Object.keys(b).sort(), ["authorization", "contractVersion", "data", "evidenceRefs", "exitCode", "issues", "operation", "requestId", "status"], `${label}: envelope keys`);
  assert.equal(b.contractVersion, 1, `${label}: contractVersion`);
  assert.equal(b.operation, operation, `${label}: operation`);
  assert.equal(b.status, "blocked", `${label}: status`);
  assert.equal(b.exitCode, 3, `${label}: exitCode`);
  assert.equal(b.data, null, `${label}: data null`);
  assert.deepEqual(b.evidenceRefs, [], `${label}: no evidence refs`);
  assert.equal(b.issues.length, 1, `${label}: exactly one issue`);
  assert.deepEqual(Object.keys(b.issues[0]).sort(), ["code", "message", "retry", "scope"], `${label}: issue keys`);
  assert.equal(b.issues[0].code, code, `${label}: ${code}`);
  assert.equal(b.issues[0].scope, operation, `${label}: the issue names the operation, never a target, owner, locator, version, enterprise or project`);
  assert.ok(["after_check", "never"].includes(b.issues[0].retry), `${label}: retry`);
  assert.deepEqual(Object.keys(b.authorization).sort(), ["granted", "note", "operation", "scope"], `${label}: authorization keys`);
  assert.equal(b.authorization.granted, false, `${label}: no grant in a denied answer`);
  assert.equal(b.authorization.scope, null, `${label}: no granted scope`);
  assert.equal(b.authorization.operation, operation, `${label}: authorization names the operation`);
  assert.match(b.requestId, /^mcp-(reference-(inspect|check|verify)-)?[0-9]+-[0-9a-z]+$/, `${label}: the requestId is the server-generated echo`);
  // The requestId is the ONE allowed metadata echo (its random suffix could spell anything); the business-content scan covers every other leaf.
  for (const [path, s] of stringLeaves(b)) {
    if (path === "$.requestId") continue;
    for (const v of RESTRICTED) assert.equal(s.includes(v), false, `${label}: ${path} carries a restricted value`);
    assert.equal(/synth-ref-\d{3}|synth-endpoint:\/\//.test(s), false, `${label}: ${path} echoes a target ref or a locator`);
    assert.equal(s.includes(SYNTHETIC_MARK), false, `${label}: ${path} carries the synthetic marker`);
  }
  // The one string that may differ between two denials is the requestId; everything else is public and fixed.
  return b;
}
/**
 * B2-FIX R01: assemble the handoff ONLY from values that were actually retrieved this run — the report,
 * the S10 revisions, the original-end answers and the provider's own lookup log. Any disagreement
 * between them is a contradiction and stops the assembly; nothing falls back to a constant.
 */
function assembleHandoff(i: { reportRefs: string[]; reportVersion: string; recordRef: string; recordRevision: number; recordedVersion: string; inspectRef: string; inspectVersion: string; verifyRef: string; verifyExpected: string; verifyState: string; approvedRefs: string[]; lookupRefs: string[]; newlyRecorded: number; adopted: number }) {
  const refs = { report: i.reportRefs[0], record: i.recordRef, originalEnd: i.inspectRef, verify: i.verifyRef };
  if (new Set(Object.values(refs)).size !== 1) throw new Error(`reference contradiction: ${JSON.stringify(refs)}`);
  for (const a of i.approvedRefs) if (!i.reportRefs.includes(a)) throw new Error(`approval covers ${a}, which the report never named`);
  i.lookupRefs.forEach((r, n) => { if (!i.approvedRefs.includes(r)) throw new Error(`lookup ${n} addressed ${r}, which is outside the approved targets`); });
  if (!i.lookupRefs.includes(i.recordRef)) throw new Error(`the original end was never asked for the record's ${i.recordRef}`);
  if (i.recordedVersion !== i.reportVersion || i.verifyExpected !== i.recordedVersion) throw new Error(`expected-version contradiction: report ${i.reportVersion}, record ${i.recordedVersion}, verify ${i.verifyExpected}`);
  return {
    candidate: { stableRef: i.recordRef, recordedRevision: i.recordRevision, status: i.newlyRecorded === 0 ? "历史已登记、本次未新增、尚未采用" : "历史已登记、本次已按需留存、尚未采用" },
    historical: { recordedVersion: i.recordedVersion },
    current: { inspectVersion: i.inspectVersion, verifyState: i.verifyState },
    adopted: i.adopted,
  };
}

test("B2-2 稳定引用贯穿交接链：旧报告→S10 指定修订→一份批准→实际查询→版本比对，目标与预期取自实际取回值，原端访问对象与用途独立核对，不存受限 locator，引用矛盾可识别且同等反例被捕获；check 分开缺预期未比较与原端版本未知；留存须显式需要与 S10 写权限、字段取自本次有效核验、拒绝结果不能成为事实；另会话取回同一引用/修订/版本/核验状态/候选身份且无采用关系", async (t) => {
  // --- Normal material: the old report carries a SAVABLE stable reference (the public entryRef) and the version clue it depended on.
  const reportDir = temp(t, "sfde-b2-report-");
  const report = join(reportDir, "report-07.md");
  writeFileSync(report, "# 各店临界人数（合成）\n\n| 店 | 临界人数 |\n|---|---|\n| 甲店 | 12 |\n\n数据：沉睡存量查询 v3，2026-11；引用 synth-ref-001；另见 synth-ref-003；按店按月。\n");
  const reportText = readFileSync(report, "utf8");
  const reportRef = /引用 (synth-ref-\d{3})/.exec(reportText)?.[1] as string;
  const reportSecondRef = /另见 (synth-ref-\d{3})/.exec(reportText)?.[1] as string;
  const reportVersion = /沉睡存量查询 (v\d)，/.exec(reportText)?.[1] as string;
  assert.equal(reportRef, R1.entryRef, "the report's stable reference is the public entryRef");
  assert.equal(reportSecondRef, R3.entryRef);
  assert.equal(reportVersion, "v3");
  assert.equal(reportText.includes(R1.locator), false, "the report never carries the restricted locator");

  // --- S10 (production path): the record stores the stable reference; revision 2 adds the rename + v4 clue. Status stays "candidate".
  const ws = temp(t, "sfde-b2-ws-");
  mkdirSync(ws, { recursive: true });
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const writeBinding = s10Binding(broker, ws, "s10-session-1", ["workspace.write", "workspace.read"]);
  assert.equal((await s10As("workspace.init", { layoutVersion: 1 }, broker, writeBinding, ws, "init")).status, "ok");
  const registered = await s10As("object.register", {
    projectScope: PROJECT, type: "Resource", objectKey: "沉睡存量查询", sourceRef: reportRef,
    attributes: { stableRef: reportRef, owner: R1.owner, entryRef: "会员月度活跃", recordedVersion: reportVersion, recordedAt: "2026-11", granularity: "store-month", status: "candidate" },
  }, broker, writeBinding, ws, "register");
  assert.equal(registered.status, "ok", JSON.stringify(registered.issues));
  const resourceId = registered.data.id;
  const recorded = await s10As("revision.record", {
    target: { type: "Resource", id: resourceId, revision: 1 }, replacementRef: `${reportRef}#v4`, reason: "合成例：登记改名线索与 v4 版本线索",
    attributes: { stableRef: reportRef, owner: R1.owner, entryRef: "会员月度活跃", formerEntryRef: "沉睡存量查询", recordedVersion: "v4", recordedAt: "2026-12", granularity: "store-month", status: "candidate" },
  }, broker, writeBinding, ws, "record-2", { expectedRevision: 1 });
  assert.equal(recorded.status, "ok", JSON.stringify(recorded.issues));
  assert.equal(recorded.data.revision, 2);
  const tablesAfterRecord = tableCounts(ws);
  // Another session retrieves the specified revisions: target and expectation come from what it actually got back.
  const reader = new HostBindingBroker({ hostKind: "qoder" });
  const readBinding = s10Binding(reader, ws, "s10-session-2", ["workspace.read"]);
  const rev1 = await s10As("object.find", { projectScope: PROJECT, type: "Resource", objectKey: "沉睡存量查询", revision: 1 }, reader, readBinding, ws, "find-1");
  const rev2 = await s10As("object.find", { projectScope: PROJECT, type: "Resource", objectKey: "沉睡存量查询", revision: 2 }, reader, readBinding, ws, "find-2");
  const target = rev1.data.items[0].sourceRef as string;
  const expected = rev1.data.items[0].attributes.recordedVersion as string;
  assert.equal(rev1.data.items[0].id, resourceId);
  assert.equal(rev1.data.items[0].revision, 1);
  assert.equal(rev2.data.items[0].attributes.recordedVersion, "v4", "the v4 clue is a recorded lead, not a present fact");
  assert.equal(rev2.data.items[0].attributes.status, "candidate");
  assert.equal(tableCounts(ws), tablesAfterRecord, "reads write nothing");
  // Field by field: the record names the stable reference everywhere and stores no restricted locator.
  for (const rev of [rev1, rev2]) {
    assert.equal(rev.data.items[0].sourceRef, reportRef, "the record names the report's stable reference");
    assert.equal(rev.data.items[0].attributes.stableRef, reportRef);
    for (const [path, s] of stringLeaves(rev.data.items[0])) for (const l of RESTRICTED_LOCATORS) assert.equal(s.includes(l), false, `${path} carries a restricted locator`);
  }
  assert.deepEqual(storedReferenceStrings(ws).filter((s) => RESTRICTED_LOCATORS.some((l) => s.includes(l))), [], "SQLite holds no restricted locator");
  const impact = await s10As("impact.show", { target: { type: "Resource", id: resourceId, revision: 2 } }, reader, readBinding, ws, "impact-2");
  assert.deepEqual(impact.data.paths, [], "a candidate has no actual-use downstream");

  // --- Controlled original end + MCP server: closed = 12 tools and CAPABILITY_NOT_AVAILABLE; open = 15 tools and SCOPE_DENIED without an approval.
  const provider = new SyntheticProvider(makeEndpoint());
  const { server, state } = makeServer(t);
  assert.equal((await listTools(server)).length, 12, "closed: 12 workspace tools only");
  assertDeniedFields(await callToolAs(server, "b2-2-closed-inspect", "reference_inspect", { ref: target, purpose: PURPOSE }), "closed", "CAPABILITY_NOT_AVAILABLE", INSPECT);
  server.openReferenceCapability(provider);
  assert.equal((await listTools(server)).length, 15);
  const reportSnapshot = fsSnapshot(reportDir);
  const unapproved = await callToolAs(server, "b2-2-unapproved-inspect", "reference_inspect", { ref: target, purpose: PURPOSE });
  assertDeniedFields(unapproved, "unapproved-inspect", "SCOPE_DENIED", INSPECT);
  assertDeniedFields(await callToolAs(server, "b2-2-unapproved-check", "reference_check", { references: refs(target, reportSecondRef) }), "unapproved-check", "SCOPE_DENIED", CHECK);
  assertDeniedFields(await callToolAs(server, "b2-2-unapproved-verify", "reference_verify", { references: [withExpected(target, expected)] }), "unapproved-verify", "SCOPE_DENIED", VERIFY);
  assert.deepEqual(provider.lookups, [], "zero lookups while unapproved");
  assert.throws(() => deliveredData(unapproved, "unapproved-inspect"), /no verification fact/, "a denied answer cannot become a retained fact");

  // --- ONE approval covers both report references and the three operations; every later call reuses it inside its scope — one dialog, no per-call prompt, no stitching.
  const approval = await approve(server, { referenceTargets: [target, reportSecondRef], referenceOperations: [INSPECT, CHECK, VERIFY] });
  assert.equal(approval.approved, true, JSON.stringify(approval));
  const approvalId = approval.referenceApproval.referenceApprovalId as string;
  const dialog = JSON.stringify(state.dialogInputs);
  for (const s of [target, reportSecondRef, INSPECT, CHECK, VERIFY, PURPOSE, PROJECT, ENTERPRISE]) assert.equal(dialog.includes(s), true, `dialog shows ${s}`);
  const untouched = untouchable(ws, server);
  const deliveredOps: string[] = [];

  // --- inspect: the original end confirms the SAME object and gives the present version; the record's v3 is history, v4 was only a recorded lead.
  const ins = await callToolAs(server, "b2-2-inspect", "reference_inspect", { ref: target, purpose: PURPOSE });
  assert.equal(ins.body.status, "ok"); assert.equal(ins.body.exitCode, 0);
  assert.deepEqual(Object.keys(ins.body.data).sort(), ["entryRef", "limitations", "owner", "version"]);
  assert.equal(ins.body.data.entryRef, target, "the original end answered for the retrieved target, not another object");
  assert.equal(ins.body.data.version, "v4");
  assert.notEqual(ins.body.data.version, expected, "present fact differs from the historical clue");
  deliveredOps.push(INSPECT);
  // --- check: "no expected version, so not compared" (R1: the original end HAS v4) vs "original-end version unknown" (R3: really absent).
  //     Same versionState `unknown`, different facts — kept apart in the handoff.
  const chk = await callToolAs(server, "b2-2-check", "reference_check", { references: refs(target, reportSecondRef) });
  assert.equal(chk.body.status, "ok", "check counts located && not changed: both located, none compared against an expectation");
  assert.equal(chk.body.exitCode, 0);
  assert.deepEqual(chk.body.data.items.map((i: any) => [i.ref, i.locationState, i.versionState]), [[target, "located", "unknown"], [reportSecondRef, "located", "unknown"]]);
  for (const item of chk.body.data.items) assert.deepEqual(Object.keys(item).sort(), ["limitations", "locationState", "ref", "versionState"], "check items never carry a raw version or owner");
  const chkTarget = chk.body.data.items[0];
  const chkSecond = chk.body.data.items[1];
  assert.equal(chkTarget.limitations.some((l: string) => l.includes("未提供预期版本")), true, "R1: the request gave no expectation — not compared");
  assert.equal(chkTarget.limitations.some((l: string) => l.includes("原端版本未知")), false, "R1's version IS known at the original end (inspect just returned v4)");
  assert.equal(chkSecond.limitations.some((l: string) => l.includes("原端版本未知")), true, "R3: the original end really has no version");
  assert.equal(chk.body.issues.length, 0, "nothing missing, nothing changed: no issue");
  deliveredOps.push(CHECK);
  // --- verify: R1 changed against the retrieved historical version; R3 unknown for lack of a version. Zero matched → blocked, not partial.
  const ver = await callToolAs(server, "b2-2-verify", "reference_verify", { references: [withExpected(target, expected), withExpected(reportSecondRef, "v4")] });
  assert.equal(ver.body.status, "blocked", "changed + unknown is zero usable: blocked, never partial");
  assert.equal(ver.body.exitCode, 3);
  assert.deepEqual(ver.body.data.items.map((i: any) => [i.ref, i.locationState, i.versionState]), [[target, "located", "changed"], [reportSecondRef, "located", "unknown"]]);
  for (const item of ver.body.data.items) assert.deepEqual(Object.keys(item).sort(), ["limitations", "locationState", "ref", "versionState"], "verify items carry state only");
  assert.deepEqual(ver.body.issues.map((i: any) => [i.code, i.scope]).sort(), [["EVIDENCE_INCOMPLETE", reportSecondRef], ["VERSION_CHANGED", target]].sort());
  assert.equal(ver.body.data.items.some((i: any) => i.versionState === "matched"), false, "nothing matched");
  deliveredOps.push(VERIFY);
  assert.equal(state.dialogInputs.length, 1, "the one approval covered every call: no per-call prompt");

  // --- Independent check of what the original end was really asked: the retrieved targets only, in request order, under the approved purpose and scope.
  assert.deepEqual(provider.lookups.map((l) => l.entryRef), [target, target, reportSecondRef, target, reportSecondRef], "inspect 1, check 2, verify 2 — exactly the approved targets");
  for (const l of provider.lookups) {
    assert.equal(l.purpose, PURPOSE); assert.equal(l.enterpriseRef, ENTERPRISE); assert.equal(l.projectScope, PROJECT); assert.equal(l.sessionId, SESSION);
    for (const [path, s] of stringLeaves(l)) for (const loc of RESTRICTED_LOCATORS) assert.equal(s.includes(loc), false, `${path} addressed a locator`);
  }
  assert.equal(untouchable(ws, server), untouched, "reference calls changed no workspace file, no SQLite row and no grant");
  assert.equal(fsSnapshot(reportDir), reportSnapshot, "report folder untouched");
  assert.equal(readFileSync(report, "utf8"), reportText, "the report was not modified or copied");

  // --- The handoff: assembled from retrieved values only; historical clue and present fact kept apart; the two "unknown"s kept apart.
  const handoffInput = {
    reportRefs: [reportRef, reportSecondRef], reportVersion, recordRef: target, recordRevision: rev1.data.items[0].revision as number, recordedVersion: expected,
    inspectRef: ins.body.data.entryRef as string, inspectVersion: ins.body.data.version as string,
    verifyRef: ver.body.data.items[0].ref as string, verifyExpected: expected, verifyState: verifyStateOf(ver, target),
    approvedRefs: approval.referenceApproval.targetRefs as string[], lookupRefs: provider.lookups.map((l) => l.entryRef), newlyRecorded: 0, adopted: impact.data.paths.length,
  };
  const handoff = assembleHandoff(handoffInput);
  assert.deepEqual([handoff.historical.recordedVersion, handoff.current.inspectVersion, handoff.current.verifyState], ["v3", "v4", "changed"]);
  assert.equal(handoff.candidate.status, "历史已登记、本次未新增、尚未采用");
  assert.equal(tableCounts(ws), tablesAfterRecord, "no new record this run");
  const notCompared = chk.body.data.items.filter((i: any) => i.versionState === "unknown" && i.limitations.some((l: string) => l.includes("未提供预期版本")) && !i.limitations.some((l: string) => l.includes("原端版本未知"))).map((i: any) => i.ref);
  const originalUnknown = chk.body.data.items.filter((i: any) => i.limitations.some((l: string) => l.includes("原端版本未知"))).map((i: any) => i.ref);
  assert.deepEqual(notCompared, [target], "not compared: the request gave no expectation");
  assert.deepEqual(originalUnknown, [reportSecondRef], "original-end version unknown: a different fact");
  // --- The review's counter-example (the historical sources name ANOTHER reference) and its equivalents must be caught, never judged against a constant.
  assert.throws(() => assembleHandoff({ ...handoffInput, recordRef: R2.entryRef }), /reference contradiction/, "a record naming another reference is a contradiction");
  assert.throws(() => assembleHandoff({ ...handoffInput, inspectRef: R2.entryRef }), /reference contradiction/, "an original-end answer for another object is a contradiction");
  assert.throws(() => assembleHandoff({ ...handoffInput, lookupRefs: [R2.entryRef, ...handoffInput.lookupRefs.slice(1)] }), /lookup 0 addressed/, "a lookup that addressed an unapproved object is a contradiction");
  assert.throws(() => assembleHandoff({ ...handoffInput, approvedRefs: [...handoffInput.approvedRefs, R2.entryRef] }), /approval covers .* which the report never named/, "an approval wider than the report is a contradiction");
  assert.throws(() => assembleHandoff({ ...handoffInput, lookupRefs: handoffInput.lookupRefs.filter((r) => r !== target) }), /never asked for the record's/, "a run that never asked for the record's reference is a contradiction");
  assert.throws(() => assembleHandoff({ ...handoffInput, verifyExpected: "v4" }), /expected-version contradiction/, "an expectation that is not the retrieved historical version is a contradiction");
  assert.throws(() => assembleHandoff({ ...handoffInput, reportVersion: "v4" }), /expected-version contradiction/, "a report clue that disagrees with the record is a contradiction");
  // --- Retention needs an explicit need AND S10 write permission; a read-only session is denied before any write.
  const retention = { reason: "合成例：下一位需跨会话接手，留存本次核验线索" };
  const readOnlyRetain = await s10As("revision.record", {
    target: { type: "Resource", id: resourceId, revision: 2 }, replacementRef: `${target}#${ins.body.data.version}`, reason: retention.reason,
    attributes: { stableRef: target, owner: ins.body.data.owner, entryRef: "会员月度活跃", formerEntryRef: "沉睡存量查询", historicalVersion: expected, recordedVersion: ins.body.data.version, recordedAt: "2027-01", granularity: "store-month", lastSeenBy: deliveredOps, lastVerifyState: verifyStateOf(ver, target), status: "candidate" },
  }, reader, readBinding, ws, "retain-ro", { expectedRevision: 2 });
  assert.equal(readOnlyRetain.status, "blocked"); assert.equal(readOnlyRetain.issues[0].code, "SCOPE_DENIED"); assert.equal(readOnlyRetain.data, null);
  assert.equal(tableCounts(ws), tablesAfterRecord, "a read-only session wrote nothing");
  // With the write binding: exactly what this run's DELIVERED answers said — nothing pre-filled, nothing from a denial.
  const retained = await s10As("revision.record", {
    target: { type: "Resource", id: resourceId, revision: 2 }, replacementRef: `${target}#${ins.body.data.version}`, reason: retention.reason,
    attributes: { stableRef: target, owner: ins.body.data.owner, entryRef: "会员月度活跃", formerEntryRef: "沉睡存量查询", historicalVersion: expected, recordedVersion: ins.body.data.version, recordedAt: "2027-01", granularity: "store-month", lastSeenBy: deliveredOps, lastVerifyState: verifyStateOf(ver, target), status: "candidate" },
  }, broker, writeBinding, ws, "retain", { expectedRevision: 2 });
  assert.equal(retained.status, "ok", JSON.stringify(retained.issues));
  assert.equal(retained.data.revision, 3);
  // The only write so far is the test's own explicit retention; reference calls and revocation must leave this state untouched.
  const afterRetention = untouchable(ws, server);

  // --- Revocation: nothing deliverable, no fact to retain, zero lookups; a NEW approval re-reads the original end.
  const revoked = await server.handleControlCommand({ cmd: "revoke", referenceApprovalId: approvalId });
  assert.equal(revoked.revoked, true, JSON.stringify(revoked));
  const lookupsAtRevoke = provider.lookups.length;
  const revokedInspect = await callToolAs(server, "b2-2-revoked-inspect", "reference_inspect", { ref: target, purpose: PURPOSE });
  assertDeniedFields(revokedInspect, "revoked-inspect", "SCOPE_DENIED", INSPECT);
  assert.throws(() => deliveredData(revokedInspect, "revoked-inspect"), /no verification fact/, "a result withheld after revocation cannot become a retained fact");
  assert.equal(provider.lookups.length, lookupsAtRevoke, "zero lookups after revoke");
  assert.equal(untouchable(ws, server), afterRetention, "revocation changed no workspace state");
  const again = await approve(server, { referenceTargets: [target, reportSecondRef], referenceOperations: [INSPECT, CHECK, VERIFY] });
  assert.equal(again.approved, true);
  assert.notEqual(again.referenceApproval.referenceApprovalId, approvalId, "a new approval id, never a revival");
  const reins = await callToolAs(server, "b2-2-reinspect", "reference_inspect", { ref: target, purpose: PURPOSE });
  assert.equal(deliveredData(reins, "reinspect").version, ins.body.data.version, "re-read from the original end, not restored from a cache");
  assert.equal(provider.lookups.length, lookupsAtRevoke + 1, "one new lookup");
  assert.equal(untouchable(ws, server), afterRetention, "re-approval and re-inspection changed no workspace state");
  // --- Close and reopen: closed = CAPABILITY_NOT_AVAILABLE; reopened without a live approval = SCOPE_DENIED. Neither delivers anything.
  server.closeReferenceCapability();
  assert.equal((await listTools(server)).length, 12);
  assertDeniedFields(await callToolAs(server, "b2-2-closed-again", "reference_inspect", { ref: target, purpose: PURPOSE }), "closed-again", "CAPABILITY_NOT_AVAILABLE", INSPECT);
  server.openReferenceCapability(new SyntheticProvider(makeEndpoint()));
  assert.equal((await listTools(server)).length, 15);
  assertDeniedFields(await callToolAs(server, "b2-2-reopened", "reference_inspect", { ref: target, purpose: PURPOSE }), "reopened-old-approval", "SCOPE_DENIED", INSPECT);

  // --- Another session recovers the SAME reference, revision, version, verification state and candidate identity — with no adoption relationship.
  const third = new HostBindingBroker({ hostKind: "qoder" });
  const thirdBinding = s10Binding(third, ws, "s10-session-3", ["workspace.read"]);
  const rev3 = await s10As("object.find", { projectScope: PROJECT, type: "Resource", objectKey: "沉睡存量查询", revision: 3 }, third, thirdBinding, ws, "find-3");
  const a3 = rev3.data.items[0].attributes;
  assert.equal(rev3.data.items[0].id, resourceId, "same candidate identity");
  assert.equal(rev3.data.items[0].revision, 3);
  assert.equal(rev3.data.items[0].sourceRef, target, "same stable reference");
  assert.equal(a3.stableRef, target);
  assert.equal(a3.recordedVersion, ins.body.data.version, "same version as seen this run"); assert.equal(a3.recordedVersion, "v4");
  assert.equal(a3.historicalVersion, expected, "the historical clue is kept apart from the present fact"); assert.equal(a3.historicalVersion, "v3");
  assert.equal(a3.lastVerifyState, verifyStateOf(ver, target), "same verification state"); assert.equal(a3.lastVerifyState, "changed", "changed, never matched");
  assert.deepEqual(a3.lastSeenBy, [INSPECT, CHECK, VERIFY], "the record says which operations saw it");
  assert.equal(a3.status, "candidate", "retained, not used");
  for (const [path, s] of stringLeaves(rev3.data.items[0])) for (const l of RESTRICTED_LOCATORS) assert.equal(s.includes(l), false, `${path} carries a restricted locator`);
  assert.deepEqual(storedReferenceStrings(ws).filter((s) => RESTRICTED_LOCATORS.some((l) => s.includes(l))), [], "SQLite still holds no restricted locator");
  const impact3 = await s10As("impact.show", { target: { type: "Resource", id: resourceId, revision: 3 } }, third, thirdBinding, ws, "impact-3");
  assert.deepEqual(impact3.data.paths, [], "no adoption relationship");
  const handoffAfterRetention = assembleHandoff({ ...handoffInput, newlyRecorded: 1 });
  assert.equal(handoffAfterRetention.candidate.status, "历史已登记、本次已按需留存、尚未采用");
  assert.deepEqual([handoffAfterRetention.historical.recordedVersion, handoffAfterRetention.current.inspectVersion], [a3.historicalVersion, a3.recordedVersion], "the other session recovers exactly the handoff's two versions");
});
