import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "../..");
const pkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
if (!existsSync(join(pkgRoot, ".mcp.json"))) execFileSync(process.execPath, [join(repoRoot, "scripts/pack-minimal.mjs")], { stdio: "pipe" });

const pkgUrl = (rel: string) => pathToFileURL(join(pkgRoot, rel)).href;
const { WorkspaceMcpServer } = await import(pkgUrl("tools/lib/mcp/server.mjs"));
const { HostBindingBroker, requiredActionForOperation } = await import(pkgUrl("tools/lib/core/binding.mjs"));
const { runCliRequest } = await import(pkgUrl("tools/lib/core/contract.mjs"));
const { createDefaultRegistry } = await import(pkgUrl("tools/lib/operations/c04-ops.mjs"));
const { buildApprovalDialogAppleScript } = await import(pkgUrl("tools/lib/approval/native-dialog.mjs"));
const { verifyPackage } = await import(pkgUrl("tools/lib/core/package.mjs"));
const { checkPackage } = await import(pathToFileURL(join(repoRoot, "scripts/check-package.mjs")).href);

async function fixtureC04(root: string, enterpriseRef: string, action: string, group: string, op: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  mkdirSync(root, { recursive: true });
  const realRoot = realpathSync(root);
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const ref = broker.addBinding({
    host: "qoder", sessionId: "fixture-only", projectScope: "*", allowedRoots: [realRoot],
    actions: [action], expiresAt: Date.now() + 60_000, enterpriseRef,
  });
  try {
    const out = await runCliRequest({
      registry: createDefaultRegistry(pkgRoot), argv: [group, op], packageRoot: pkgRoot,
      rawInput: JSON.stringify({ contractVersion: 1, requestId: `fx-${Math.random()}`, bindingRef: ref, input, ...extra }),
      bindingResolver: broker.createOperationResolver(requiredActionForOperation),
      hostContext: { baseDir: realRoot, allowedRoots: [realRoot] },
    });
    return out.response;
  } finally { broker.revoke(ref); }
}

async function makeInitializedWs(root: string, enterpriseRef: string, seedProject = "p1") {
  const r = await fixtureC04(root, enterpriseRef, "workspace.write", "workspace", "init", { layoutVersion: 1 }, { operationKey: `init-${root}` });
  assert.equal(r.status, "ok", JSON.stringify(r));
  return realpathSync(root);
}

function temp(t: any, prefix = "sfde-ext02-") {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(d, { recursive: true, force: true }); } catch {} });
  return d;
}

function parseBody(res: any) {
  return JSON.parse(res.result.content[0].text);
}

function makeServer(opts: Record<string, any>) {
  const state = { behavior: { kind: "approved" } as any, dialogInputs: [] as any[] };
  const server = new WorkspaceMcpServer({
    enableControlSocket: false,
    ...opts,
    dialogRunner: async (input: any) => {
      state.dialogInputs.push(input);
      return typeof state.behavior === "function" ? state.behavior(input) : state.behavior;
    },
  });
  return { server, state };
}

async function callTool(server: any, name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) {
  const r = await server.handleMessage({
    jsonrpc: "2.0", id: `r-${Math.random().toString(36).slice(2, 10)}`, method: "tools/call",
    params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
  });
  return parseBody(r);
}

const metaSid = (sid: string) => ({ "com.qoder/turnContext.sessionId": sid });

function tableCount(root: string, table: string): number {
  const db = new DatabaseSync(join(root, ".sfde/workspace.sqlite"), { readOnly: true });
  try { return Number((db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as any).c); } finally { db.close(); }
}

test("EXT-02 工具清单/Schema/打包声明：恰好 12 项业务工具、未开放操作与通用入口均不暴露，包完整性通过", async () => {
  const cp = checkPackage(pkgRoot);
  assert.equal(cp.ok, true, JSON.stringify(cp.errors.slice(0, 3)));
  assert.equal(verifyPackage(pkgRoot).ok, true);

  const { server } = makeServer({ packageRoot: pkgRoot, cwd: tmpdir() });
  const list = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tools = list.result.tools;
  assert.equal(tools.length, 12);
  const names = tools.map((t: any) => t.name);
  const expected = [
    "workspace_inspect", "task_find", "artifact_find", "object_find", "trace_show", "impact_show",
    "task_register", "artifact_register", "object_register", "relation_add", "revision_record", "workspace_init",
  ];
  assert.deepEqual(names, expected);
  for (const t of tools) {
    assert.equal(t.inputSchema.additionalProperties, false, `${t.name} additionalProperties false`);
    assert.equal(typeof t.description, "string");
    assert.ok(t.description.length > 20);
    const str = JSON.stringify(t.inputSchema);
    assert.equal(str.includes('"bindingRef"'), false);
    assert.equal(str.includes('"enterpriseRef"'), false);
    assert.equal(str.includes('"allowedRoots"'), false);
    assert.equal(str.includes('"actions"'), false);
  }
  for (const w of ["task_register", "artifact_register", "object_register", "relation_add", "revision_record", "workspace_init"]) {
    const t = tools.find((x: any) => x.name === w);
    assert.ok(t.inputSchema.required.includes("operationKey"), `${w} requires operationKey`);
  }
  const revTool = tools.find((x: any) => x.name === "revision_record");
  assert.ok(revTool.inputSchema.required.includes("expectedRevision"));

  // A07: unopened C04 ops and generic dispatcher names cannot be invoked via MCP. reference_inspect with
  // an empty object fails the schema first (INVALID_INPUT), exactly like any other malformed call.
  for (const bad of ["workspace_backup", "workspace_restore", "workspace_migrate", "workspace_doctor", "handoff_prepare", "handoff_inspect", "handoff_restore", "handoff_verify", "build_init", "build_check", "reference_inspect", "run_c04", "execute_sql", "shell_exec"]) {
    const r = await server.handleMessage({ jsonrpc: "2.0", id: "x", method: "tools/call", params: { name: bad, arguments: {} } });
    const body = parseBody(r);
    assert.equal(body.status, "blocked");
    assert.equal(body.exitCode, 3);
    assert.equal(body.data, null);
    assert.equal(r.result.isError, true);
    assert.equal(body.issues[0].code, "INVALID_INPUT", `${bad}: not an open MCP tool`);
  }
  // B03-1C-02-A/B1: the three reference_* tools are declared but the controlled capability is closed by
  // default, so none is exposed and a well-formed call reports CAPABILITY_NOT_AVAILABLE (not a permission claim).
  for (const refTool of ["reference_inspect", "reference_check", "reference_verify"]) {
    assert.equal(names.includes(refTool), false, `closed capability: ${refTool} not listed`);
  }
  const closedRef = parseBody(await server.handleMessage({ jsonrpc: "2.0", id: "ref-closed", method: "tools/call", params: { name: "reference_inspect", arguments: { ref: "synth-ref-001", purpose: "verify-reuse" } } }));
  assert.equal(closedRef.status, "blocked");
  assert.equal(closedRef.exitCode, 3);
  assert.equal(closedRef.data, null);
  assert.equal(closedRef.issues[0].code, "CAPABILITY_NOT_AVAILABLE", "closed capability, not SCOPE_DENIED: no approval question is reached");
  for (const [refTool, args] of [["reference_check", { references: [{ ref: "synth-ref-001" }] }], ["reference_verify", { references: [{ ref: "synth-ref-001", expectedVersion: "v1" }] }]] as const) {
    const closedBatch = parseBody(await server.handleMessage({ jsonrpc: "2.0", id: `ref-closed-${refTool}`, method: "tools/call", params: { name: refTool, arguments: args } }));
    assert.equal(closedBatch.status, "blocked");
    assert.equal(closedBatch.exitCode, 3);
    assert.equal(closedBatch.data, null);
    assert.equal(closedBatch.issues[0].code, "CAPABILITY_NOT_AVAILABLE", `${refTool}: closed capability, not SCOPE_DENIED`);
  }
  server.stop();

  // Ordinary CLI still refuses enterprise ops without host trusted binding.
  const cli = spawnSync(process.execPath, [join(pkgRoot, "tools/sfde.mjs"), "task", "register", "--json", "--input", "-"], {
    input: JSON.stringify({ contractVersion: 1, requestId: "cli-a07", operationKey: "k1", input: { projectScope: "p1", taskKey: "x", purpose: "y", sourceRef: "z" } }),
    encoding: "utf8", cwd: tmpdir(),
  });
  assert.equal(cli.status, 3);
  assert.equal(JSON.parse(cli.stdout).issues[0].code, "SCOPE_DENIED");
});

test("A01/A02/A03/A04/A08 未授权拒绝、inspect_only 不扩权、历史查阅不能写、拒绝扩权保留原只读、夹带权限字段拒绝", async (t) => {
  const dir = temp(t);
  const ws = await makeInitializedWs(join(dir, "wsA"), "ent-alpha");
  const { server, state } = makeServer({ packageRoot: pkgRoot, cwd: ws });

  // A01: workspace_init / task_find / task_register without any authorization are refused with no side effects and no dialog.
  const noAuthFind = await callTool(server, "task_find", { projectScope: "p1", query: "" });
  assert.equal(noAuthFind.status, "blocked");
  assert.equal(noAuthFind.issues[0].code, "SCOPE_DENIED");
  assert.equal(noAuthFind.data, null);
  const noAuthWrite = await callTool(server, "task_register", { projectScope: "p1", taskKey: "a01", purpose: "x", sourceRef: "s", operationKey: "k-a01" });
  assert.equal(noAuthWrite.status, "blocked");
  assert.equal(noAuthWrite.data, null);
  const noAuthInit = await callTool(server, "workspace_init", { operationKey: "k-init-a01" });
  assert.equal(noAuthInit.status, "blocked");
  assert.equal(noAuthInit.issues[0].code, "SCOPE_DENIED");
  assert.equal(state.dialogInputs.length, 0, "non-inspect tools never auto-popup");

  // A02: default approve (inspect_only) only allows workspace_inspect.
  const apInspect = await server.handleControlCommand({ cmd: "approve", candidateRoot: ws });
  assert.equal(apInspect.approved, true);
  assert.equal(apInspect.status.preset, "inspect_only");
  assert.deepEqual(apInspect.status.approvedOperations, ["workspace.inspect"]);
  assert.equal((await callTool(server, "workspace_inspect", {})).status, "ok");
  for (const [tool, args] of [
    ["task_find", { projectScope: "p1", query: "" }],
    ["artifact_find", { projectScope: "p1", query: "" }],
    ["object_find", { projectScope: "p1", type: "Resource", objectKey: "q" }],
    ["trace_show", { target: { type: "Task", id: "task_x", revision: 1 } }],
    ["impact_show", { target: { type: "Task", id: "task_x", revision: 1 } }],
    ["task_register", { projectScope: "p1", taskKey: "a02", purpose: "x", sourceRef: "s", operationKey: "k-a02" }],
  ] as const) {
    const r = await callTool(server, tool, args as any);
    assert.equal(r.status, "blocked", `${tool} must be blocked under inspect_only`);
    assert.equal(r.issues[0].code, "SCOPE_DENIED");
    assert.equal(r.data, null);
  }
  assert.equal(state.dialogInputs.length, 1, "history/write attempts under inspect_only did not auto-prompt");
  assert.equal(tableCount(ws, "entities"), 0);

  // A03: history_read allows 6 reads but blocks daily write.
  const apHist = await server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: "p1", candidateRoot: ws });
  assert.equal(apHist.approved, true);
  assert.equal(apHist.status.preset, "history_read");
  assert.equal((await callTool(server, "task_find", { projectScope: "p1", query: "" })).status, "ok");
  assert.equal((await callTool(server, "artifact_find", { projectScope: "p1", query: "" })).status, "ok");
  const writeAfterHist = await callTool(server, "task_register", { projectScope: "p1", taskKey: "a03", purpose: "x", sourceRef: "s", operationKey: "k-a03" });
  assert.equal(writeAfterHist.status, "blocked");
  assert.equal(writeAfterHist.issues[0].code, "SCOPE_DENIED");
  assert.equal(tableCount(ws, "entities"), 0);

  // A04: from history_read, user denies upgrade to project_write -> original history_read grant continues working.
  const grantBeforeDeny = server.store.getActiveGrant(server.store.processKey()).grantId;
  state.behavior = { kind: "denied" };
  const denyExpand = await server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: ws });
  assert.equal(denyExpand.approved, false);
  const grantAfterDeny = server.store.getActiveGrant(server.store.processKey());
  assert.equal(grantAfterDeny.grantId, grantBeforeDeny, "denied expansion keeps exact original grant");
  assert.equal(grantAfterDeny.preset, "history_read");
  state.behavior = { kind: "approved" };
  assert.equal((await callTool(server, "task_find", { projectScope: "p1", query: "" })).status, "ok");
  assert.equal((await callTool(server, "task_register", { projectScope: "p1", taskKey: "a04", purpose: "x", sourceRef: "s", operationKey: "k-a04" })).status, "blocked");

  // A08: model attempts to smuggle authority fields into arguments or endpoints.
  for (const badArgs of [
    { projectScope: "p1", query: "", enterpriseRef: "ent-evil" },
    { projectScope: "p1", query: "", allowedRoots: [tmpdir()] },
    { projectScope: "p1", query: "", bindingRef: "b_forge" },
    { projectScope: "p1", taskKey: "smuggle", purpose: "x", sourceRef: "s", operationKey: "k-sm", actions: ["*"] },
    { from: { type: "Task", id: "t1", revision: 1, enterpriseRef: "x" }, kind: "used", to: { type: "Task", id: "t1", revision: 1 }, basisRef: "b", operationKey: "k-sm2" },
    { projectScope: "p1", query: "", expiresAt: Date.now() + 9999999 },
  ]) {
    const r = await callTool(server, badArgs.taskKey ? "task_register" : badArgs.from ? "relation_add" : "task_find", badArgs);
    assert.equal(r.status, "blocked", JSON.stringify(badArgs));
    assert.equal(r.exitCode, 3);
    assert.equal(r.data, null);
  }
  // Socket forged approved/actions/preset-ops fields cannot bypass native dialog rejection.
  state.behavior = { kind: "denied" };
  const forgedSocket = await server.handleControlCommand({
    cmd: "approve", candidateRoot: ws, approved: true, actions: ["*"], approvedOperations: ["*"], projectScope: "*", enterpriseRef: "ent-evil",
  });
  assert.equal(forgedSocket.approved, false);
  server.stop();
});

test("A05/A09 指定项目日常写入连续登记不重复弹窗；跨项目与切换项目/工作空间边界严格", async (t) => {
  const dir = temp(t);
  const wsA = await makeInitializedWs(join(dir, "wsA"), "ent-alpha");
  const wsB = await makeInitializedWs(join(dir, "wsB"), "ent-beta");
  // Seed a project p2 entity into wsA via fixture to test cross-project relation/lookup denial.
  await fixtureC04(wsA, "ent-alpha", "workspace.write", "object", "register", { projectScope: "p2", type: "Resource", objectKey: "p2-secret-obj", sourceRef: "src:p2", attributes: { secret: "p2-only" } }, { operationKey: "seed-p2" });

  const { server, state } = makeServer({ packageRoot: pkgRoot, cwd: wsA });

  // Project scope required before dialog for write/history-read.
  const noProj = await server.handleControlCommand({ cmd: "approve", preset: "write", candidateRoot: wsA });
  assert.equal(noProj.approved, false);
  assert.equal(noProj.code, "PROJECT_SCOPE_REQUIRED");
  assert.equal(state.dialogInputs.length, 0, "missing --project does not even pop dialog");

  const apW = await server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: wsA });
  assert.equal(apW.approved, true);
  assert.equal(apW.status.preset, "project_write");
  assert.ok(apW.status.approvedOperations.includes("task.register") && !apW.status.approvedOperations.includes("workspace.init"));
  const lastDialog = state.dialogInputs[state.dialogInputs.length - 1];
  assert.equal(lastDialog.projectScope, "p1");
  assert.ok(lastDialog.writeOperations.length === 5 && lastDialog.readOperations.length === 6, "dialog input carries separated read/write lists");
  assert.ok(buildApprovalDialogAppleScript(lastDialog).includes("同意读写"));

  // A05: multiple consecutive daily registrations without extra dialogs.
  const t1 = await callTool(server, "task_register", { projectScope: "p1", taskKey: "daily-1", purpose: "任务1", sourceRef: "ref:1", operationKey: "op-a05-t1" });
  assert.equal(t1.status, "ok");
  const t2 = await callTool(server, "task_register", { projectScope: "p1", taskKey: "daily-2", purpose: "任务2", sourceRef: "ref:2", operationKey: "op-a05-t2" });
  assert.equal(t2.status, "ok");
  const o1 = await callTool(server, "object_register", { projectScope: "p1", type: "Resource", objectKey: "obj-daily-1", sourceRef: "ref:o1", attributes: { v: 1 }, operationKey: "op-a05-o1" });
  assert.equal(o1.status, "ok");
  assert.equal(state.dialogInputs.length, 1, "one project-level approval supports many daily writes");

  // A09/A08: cross-project writes/reads refused and do not leak p2 secret name.
  for (const cross of await Promise.all([
    callTool(server, "task_find", { projectScope: "p2", query: "" }),
    callTool(server, "task_register", { projectScope: "p2", taskKey: "cross", purpose: "x", sourceRef: "s", operationKey: "op-cross" }),
    callTool(server, "object_find", { projectScope: "p2", type: "Resource", objectKey: "p2-secret-obj" }),
  ])) {
    assert.equal(cross.status, "blocked");
    assert.equal(cross.issues[0].code, "SCOPE_DENIED");
    assert.equal(cross.data, null);
    assert.equal(JSON.stringify(cross).includes("p2-secret-obj"), false, "no cross-project object key leaked");
  }
  const crossRel = await callTool(server, "relation_add", {
    from: { type: "Task", id: t1.data.taskId, revision: 1 }, kind: "used",
    to: { type: "Resource", id: (await fixtureC04(wsA, "ent-alpha", "workspace.read", "object", "find", { projectScope: "p2", type: "Resource", objectKey: "p2-secret-obj" })).data.items[0].id, revision: 1 },
    basisRef: "b", operationKey: "rel-cross",
  });
  assert.equal(crossRel.status, "blocked");
  assert.equal(crossRel.issues[0].code, "SCOPE_DENIED");
  assert.equal(tableCount(wsA, "relations"), 0, "no dangling cross-project relation");

  // A09: switch workspace+enterprise to wsB (project p2) -> old wsA grant cannot access wsB nor remain on wsA.
  const sw = await server.handleControlCommand({ cmd: "switch", candidateRoot: wsB, enterpriseHint: "ent-beta", preset: "write", projectScope: "p2" });
  assert.equal(sw.approved, true);
  assert.equal(sw.status.enterpriseRef, "ent-beta");
  assert.equal(sw.status.allowedRoot, wsB);
  assert.equal(sw.status.projectScope, "p2");
  assert.equal((await callTool(server, "task_register", { projectScope: "p1", taskKey: "wrong-p", purpose: "x", sourceRef: "s", operationKey: "k-wp" })).status, "blocked");
  assert.equal((await callTool(server, "task_find", { projectScope: "p2", query: "" })).status, "ok");
  server.stop();
});

test("A06/A10/B01/B02/B03/B04 初始化逐次单独批准、拒绝不建库、幂等与单次令牌不复用、定向与全部撤销语义", async (t) => {
  const dir = temp(t);
  const wsInit = await makeInitializedWs(join(dir, "wsInited"), "ent-init-A");
  const empty = join(dir, "empty-dir");
  mkdirSync(empty, { recursive: true });

  // B01: empty dir inspect_only -> workspace_inspect ok not_initialized, no .sfde created.
  const s1 = makeServer({ packageRoot: pkgRoot, cwd: empty });
  const rInspectEmpty = await callTool(s1.server, "workspace_inspect", {});
  assert.equal(rInspectEmpty.status, "ok");
  assert.equal(rInspectEmpty.data.initialized, false);
  assert.deepEqual(rInspectEmpty.data.limitations, ["not_initialized"]);
  assert.equal(existsSync(join(empty, ".sfde")), false, "B01 inspect never creates .sfde");
  // Historical query on uninitialized workspace with history_read grant must not create DB.
  const apHistEmpty = await s1.server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: "p1", candidateRoot: empty });
  assert.equal(apHistEmpty.approved, true);
  const qUninit = await callTool(s1.server, "task_find", { projectScope: "p1", query: "" });
  assert.equal(qUninit.status, "blocked");
  assert.equal(qUninit.data, null);
  assert.equal(existsSync(join(empty, ".sfde")), false, "query on uninitialized never creates DB");

  // A06/B02: user has project_write approval on initialized ws and separate inspect on empty; init requires dedicated preset and rejects cleanly.
  const sWrite = makeServer({ packageRoot: pkgRoot, cwd: wsInit });
  await sWrite.server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: wsInit });
  const initDeniedByDailyGrant = await callTool(sWrite.server, "workspace_init", { operationKey: "i-deny-1" });
  assert.equal(initDeniedByDailyGrant.status, "blocked");
  assert.equal(initDeniedByDailyGrant.issues[0].code, "SCOPE_DENIED");

  sWrite.state.behavior = { kind: "denied" };
  const b02Approve = await sWrite.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: empty, enterpriseHint: "ent-empty-b02" });
  assert.equal(b02Approve.approved, false);
  assert.equal(existsSync(join(empty, ".sfde")), false, "B02 rejected init creates no files");
  sWrite.state.behavior = { kind: "approved" };

  // Approve init for empty dir; user can run workspace_init once with layoutVersion omitted (default 1).
  const b03Approve = await sWrite.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: empty, enterpriseHint: "ent-empty-b03" });
  assert.equal(b03Approve.approved, true);
  assert.equal(b03Approve.status.initApproval != null, true);
  assert.equal(b03Approve.status.state, "active", "init approval leaves pre-existing unrelated session grant intact");
  assert.equal(b03Approve.status.allowedRoot, wsInit, "pre-existing session grant still bound to wsInit");
  assert.equal(b03Approve.status.approvedOperations.includes("workspace.init"), false);
  const sFreshInit = makeServer({ packageRoot: pkgRoot, cwd: empty });
  t.after(() => sFreshInit.server.stop());
  const freshAp = await sFreshInit.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: empty, enterpriseHint: "ent-empty-b03" });
  assert.equal(freshAp.approved, true);
  assert.equal(freshAp.status.state, "none", "on a fresh context without process grant one-time init approval creates no session read/write grant");
  const initResult = await callTool(sWrite.server, "workspace_init", { operationKey: "op-init-b03" });
  assert.equal(initResult.status, "ok", JSON.stringify(initResult));
  assert.equal(initResult.data.created, true);
  assert.equal(initResult.initOutcome.identityVerified.enterpriseRef, "ent-empty-b03");
  assert.equal(existsSync(join(empty, ".sfde/workspace.json")), true);
  assert.equal(existsSync(join(empty, ".sfde/workspace.sqlite")), true);
  assert.equal(initResult.authorization.granted, true);
  assert.equal(initResult.authorization.oneTimeInit, true);
  assert.equal(sWrite.server.store.getActiveGrant(sWrite.server.store.processKey()).allowedRoots[0], wsInit, "init on empty dir did not replace existing wsInit session grant");
  assert.equal(sFreshInit.server.store.getActiveGrant(sFreshInit.server.store.processKey()), null, "fresh init context still has zero session grant (token belongs to its own context)");

  // Consumed token cannot be reused immediately.
  const secondWithoutReApprove = await callTool(sWrite.server, "workspace_init", { operationKey: "op-init-b03" });
  assert.equal(secondWithoutReApprove.status, "blocked");
  assert.equal(secondWithoutReApprove.issues[0].code, "SCOPE_DENIED");

  // B04: re-approve init explicitly -> C04 idempotent repeat returns created:false and same workspaceId.
  const b04Approve = await sWrite.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: empty, enterpriseHint: "ent-empty-b03" });
  assert.equal(b04Approve.approved, true);
  const initRepeat = await callTool(sWrite.server, "workspace_init", { layoutVersion: 1, operationKey: "op-init-b04-repeat" });
  assert.equal(initRepeat.status, "ok", JSON.stringify(initRepeat));
  assert.equal(initRepeat.data.created, false);
  assert.equal(initRepeat.data.workspaceId, initResult.data.workspaceId);

  // A10: targeted context revoke vs revoke all (two independent sid contexts with own grants).
  const sidA = "ctx-alpha";
  const sidB = "ctx-beta";
  const apA = await sWrite.server.handleControlCommand({ cmd: "approve", context: sidA, preset: "history-read", projectScope: "p1", candidateRoot: empty });
  const apB = await sWrite.server.handleControlCommand({ cmd: "approve", context: sidB, preset: "history-read", projectScope: "p1", candidateRoot: empty });
  assert.equal(apA.approved && apB.approved, true);
  const revA = await sWrite.server.handleControlCommand({ cmd: "revoke", context: sidA });
  assert.equal(revA.revoked, true);
  assert.equal((await callTool(sWrite.server, "task_find", { projectScope: "p1", query: "" }, metaSid(sidA))).status, "blocked");
  assert.equal((await callTool(sWrite.server, "task_find", { projectScope: "p1", query: "" }, metaSid(sidB))).status, "ok", "independent sid:B unaffected by sid:A revoke");
  // Explicitly revoked sid:A does not inherit or revive after unrelated process action; targeted re-approve restores only A.
  const reA = await sWrite.server.handleControlCommand({ cmd: "approve", context: sidA, preset: "history-read", projectScope: "p1", candidateRoot: empty });
  assert.equal(reA.approved, true);
  assert.equal((await callTool(sWrite.server, "task_find", { projectScope: "p1", query: "" }, metaSid(sidA))).status, "ok");
  const revAll = await sWrite.server.handleControlCommand({ cmd: "revoke" });
  assert.equal(revAll.revoked, true);
  assert.equal((await callTool(sWrite.server, "task_find", { projectScope: "p1", query: "" }, metaSid(sidA))).status, "blocked");
  assert.equal((await callTool(sWrite.server, "task_find", { projectScope: "p1", query: "" }, metaSid(sidB))).status, "blocked");
  sWrite.server.stop();
  s1.server.stop();
});

test("B05/B06/B07/B08/B09/B10 真实登记与找回、operationKey 幂等、修订历史、冲突拒绝、关系追溯与影响、未知/跨项目端点拒绝", async (t) => {
  const dir = temp(t);
  const ws = await makeInitializedWs(join(dir, "wsB"), "ent-bravo");
  // Cross-project p2 entity seeded via fixture for cross-project endpoint test.
  await fixtureC04(ws, "ent-bravo", "workspace.write", "object", "register", { projectScope: "p2", type: "Resource", objectKey: "other-proj-res", sourceRef: "p2", attributes: { x: 1 } }, { operationKey: "seed-p2" });

  const { server } = makeServer({ packageRoot: pkgRoot, cwd: ws });
  const ap = await server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: ws });
  assert.equal(ap.approved, true);

  // B05: register task, artifact, object -> found by real queries.
  const task = await callTool(server, "task_register", { projectScope: "p1", taskKey: "task-member-src", purpose: "会员来源分析", sourceRef: "req://42", operationKey: "op-b05-task" });
  assert.equal(task.status, "ok", JSON.stringify(task));
  const art = await callTool(server, "artifact_register", { taskId: task.data.taskId, artifactKey: "art-member-report", batch: "2026-12", sourceRef: "file://report-1", purpose: "会员来源统计报告", operationKey: "op-b05-art" });
  assert.equal(art.status, "ok", JSON.stringify(art));
  const obj = await callTool(server, "object_register", { projectScope: "p1", type: "Resource", objectKey: "query/member-source", sourceRef: "sys://query/q3", attributes: { owner: "fde-synth", entryRef: "member-query", providerVersion: "v3" }, operationKey: "op-b05-obj" });
  assert.equal(obj.status, "ok", JSON.stringify(obj));

  const findT = await callTool(server, "task_find", { projectScope: "p1", query: "会员来源" });
  assert.equal(findT.status, "ok");
  assert.equal(findT.data.items.length, 1);
  assert.equal(findT.data.coverage.matchedInScope, 1);
  const findEmpty = await callTool(server, "task_find", { projectScope: "p1", query: "绝不存在的业务词xyz" });
  assert.equal(findEmpty.status, "ok");
  assert.deepEqual(findEmpty.data.items, [], "empty match is ok+[] distinct from denied");
  const findA = await callTool(server, "artifact_find", { projectScope: "p1", query: "member-report" });
  assert.equal(findA.data.items[0].artifactId, art.data.artifactId);
  const findO = await callTool(server, "object_find", { projectScope: "p1", type: "Resource", objectKey: "query/member-source" });
  assert.equal(findO.data.items[0].id, obj.data.id);
  assert.equal(findO.data.items[0].attributes.providerVersion, "v3");

  // B06: same operationKey + same content retry -> no duplicate; same key different content -> conflict; same business key with different opKey & content -> conflict.
  const retrySame = await callTool(server, "task_register", { projectScope: "p1", taskKey: "task-member-src", purpose: "会员来源分析", sourceRef: "req://42", operationKey: "op-b05-task" });
  assert.equal(retrySame.status, "ok");
  assert.equal(retrySame.data.taskId, task.data.taskId);
  assert.equal(retrySame.data.created, false);
  assert.equal(retrySame.writeOutcome.committed, true);
  const sameKeyDiffContent = await callTool(server, "task_register", { projectScope: "p1", taskKey: "task-member-src-OTHER", purpose: "改了内容", sourceRef: "req://42", operationKey: "op-b05-task" });
  assert.equal(sameKeyDiffContent.status, "blocked");
  assert.equal(sameKeyDiffContent.issues[0].code, "REVISION_CONFLICT");
  assert.equal(sameKeyDiffContent.authorization.granted, true, "revision conflict still authorized operation attempt");
  const diffKeySameBusinessConflict = await callTool(server, "task_register", { projectScope: "p1", taskKey: "task-member-src", purpose: "不同用途冲突", sourceRef: "req://42", operationKey: "op-different-key" });
  assert.equal(diffKeySameBusinessConflict.status, "blocked");
  assert.equal(diffKeySameBusinessConflict.issues[0].code, "REVISION_CONFLICT");
  const tasksAfter = await callTool(server, "task_find", { projectScope: "p1", query: "" });
  assert.equal(tasksAfter.data.items.length, 1, "no duplicate task created");

  // B07 + B08: revision_record writes v4 revision 2, preserves revision 1, stale expectedRevision rejected.
  const rev = await callTool(server, "revision_record", {
    target: { type: "Resource", id: obj.data.id, revision: 1 },
    replacementRef: "sys://query/v4",
    reason: "来源口径调整",
    attributes: { owner: "fde-synth", entryRef: "member-query", providerVersion: "v4" },
    expectedRevision: 1,
    operationKey: "op-b07-rev1",
  });
  assert.equal(rev.status, "ok", JSON.stringify(rev));
  assert.equal(rev.data.revision, 2);
  assert.equal(rev.data.previousRevision, 1);
  const revSameKeyRetry = await callTool(server, "revision_record", {
    target: { type: "Resource", id: obj.data.id, revision: 1 },
    replacementRef: "sys://query/v4",
    reason: "来源口径调整",
    attributes: { owner: "fde-synth", entryRef: "member-query", providerVersion: "v4" },
    expectedRevision: 1,
    operationKey: "op-b07-rev1",
  });
  assert.equal(revSameKeyRetry.status, "ok", JSON.stringify(revSameKeyRetry));
  assert.equal(revSameKeyRetry.data.revision, 2, "idempotent replay of revision.record returns original revision 2");

  const staleRev = await callTool(server, "revision_record", {
    target: { type: "Resource", id: obj.data.id, revision: 1 },
    replacementRef: "sys://query/v5",
    reason: "基于过期修订1覆盖",
    attributes: { owner: "fde-synth", entryRef: "member-query", providerVersion: "v5" },
    expectedRevision: 1,
    operationKey: "op-b08-stale",
  });
  assert.equal(staleRev.status, "blocked");
  assert.equal(staleRev.issues[0].code, "REVISION_CONFLICT");
  const mismatchExpected = await callTool(server, "revision_record", {
    target: { type: "Resource", id: obj.data.id, revision: 2 },
    replacementRef: "sys://query/v6",
    reason: "expected 不一致",
    attributes: { owner: "fde-synth", entryRef: "member-query", providerVersion: "v6" },
    expectedRevision: 1,
    operationKey: "op-b08-mismatch",
  });
  assert.equal(mismatchExpected.status, "blocked");
  assert.equal(mismatchExpected.issues[0].code, "REVISION_CONFLICT");

  const oldRevObj = await callTool(server, "object_find", { projectScope: "p1", type: "Resource", objectKey: "query/member-source", revision: 1 });
  assert.equal(oldRevObj.data.items[0].attributes.providerVersion, "v3", "old revision content preserved");
  assert.equal(oldRevObj.data.items[0].currentRevision, 2);
  const curObj = await callTool(server, "object_find", { projectScope: "p1", type: "Resource", objectKey: "query/member-source" });
  assert.equal(curObj.data.items[0].attributes.providerVersion, "v4");

  // B09 + B10: actual relations (used vs candidate), trace/impact at exact revisions, unknown & cross-project endpoints rejected without dangling rows.
  const relUsedArtObj = await callTool(server, "relation_add", {
    from: { type: "Artifact", id: art.data.artifactId, revision: 1 }, kind: "used",
    to: { type: "Resource", id: obj.data.id, revision: 1 }, basisRef: "basis://report-uses-q3-v1", operationKey: "op-rel-used-1",
  });
  assert.equal(relUsedArtObj.status, "ok", JSON.stringify(relUsedArtObj));
  const relCand = await callTool(server, "relation_add", {
    from: { type: "Artifact", id: art.data.artifactId, revision: 1 }, kind: "candidate",
    to: { type: "Resource", id: obj.data.id, revision: 2 }, basisRef: "basis://candidate-v4", operationKey: "op-rel-cand",
  });
  assert.equal(relCand.status, "ok");

  // Impact of q3 revision 1 includes artifact r1; impact of q3 revision 2 excludes artifact r1 (candidate not followed).
  const impOld = await callTool(server, "impact_show", { target: { type: "Resource", id: obj.data.id, revision: 1 } });
  assert.equal(impOld.status, "ok");
  assert.ok(impOld.data.paths.some((p: any) => p.end.type === "Artifact" && p.end.id === art.data.artifactId));
  const impNew = await callTool(server, "impact_show", { target: { type: "Resource", id: obj.data.id, revision: 2 } });
  assert.equal(impNew.status, "ok");
  assert.equal(impNew.data.paths.some((p: any) => p.end.id === art.data.artifactId), false, "new revision not automatically adopted by old downstream; candidate excluded");
  const traceArt = await callTool(server, "trace_show", { target: { type: "Artifact", id: art.data.artifactId, revision: 1 } });
  assert.equal(traceArt.status, "ok");
  assert.ok(traceArt.data.paths.some((p: any) => p.steps.some((s: any) => s.kind === "used" && s.to.id === obj.data.id && s.to.revision === 1)));

  const relCountBefore = tableCount(ws, "relations");
  const unknownEp = await callTool(server, "relation_add", {
    from: { type: "Artifact", id: art.data.artifactId, revision: 1 }, kind: "used",
    to: { type: "Resource", id: "res_nonexistent_999", revision: 1 }, basisRef: "b", operationKey: "op-rel-unknown",
  });
  assert.equal(unknownEp.status, "blocked");
  assert.equal(unknownEp.issues[0].code, "ENDPOINT_UNKNOWN");
  assert.equal(unknownEp.data, null);

  const otherProj = await fixtureC04(ws, "ent-bravo", "workspace.read", "object", "find", { projectScope: "p2", type: "Resource", objectKey: "other-proj-res" });
  const otherProjId = otherProj.data.items[0].id;
  const crossEp = await callTool(server, "relation_add", {
    from: { type: "Artifact", id: art.data.artifactId, revision: 1 }, kind: "used",
    to: { type: "Resource", id: otherProjId, revision: 1 }, basisRef: "b", operationKey: "op-rel-cross",
  });
  assert.equal(crossEp.status, "blocked");
  assert.equal(crossEp.issues[0].code, "SCOPE_DENIED");
  assert.equal(JSON.stringify(crossEp).includes("other-proj-res"), false, "cross-project endpoint details not leaked");
  assert.equal(tableCount(ws, "relations"), relCountBefore, "failed relation.add rolls back without dangling relation");

  // Schema smuggling check: non-required extra unknown key rejected by inputSchema additionalProperties:false.
  const extraField = await callTool(server, "task_register", { projectScope: "p1", taskKey: "x", purpose: "y", sourceRef: "z", operationKey: "k", unknownExtra: 1 });
  assert.equal(extraField.status, "blocked");
  assert.equal(extraField.issues[0].code, "INVALID_INPUT");
  server.stop();

  // SQLite files remain valid and clean up only lock file leftover: check .sfde content files.
  const sfdeFiles = readdirSync(join(ws, ".sfde")).sort();
  assert.ok(sfdeFiles.includes("workspace.json") && sfdeFiles.includes("workspace.sqlite"));
  assert.ok(statSync(join(ws, ".sfde/workspace.sqlite")).size > 0);
});
