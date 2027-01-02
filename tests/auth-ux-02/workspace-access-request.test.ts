// AUTH-UX-02 · workspace_inspect explicit {requestAccess, projectScope} access request.
// Real packed modules, real tools/call -> C04 operations, synthetic temp workspaces + dialog stubs.
// Run after `npm run pack:minimal`:
//   node --test tests/auth-ux-02/workspace-access-request.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "../..");
const pkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
if (!existsSync(join(pkgRoot, ".mcp.json"))) execFileSync(process.execPath, [join(repoRoot, "scripts/pack-minimal.mjs")], { stdio: "pipe" });

const pkgUrl = (rel: string) => pathToFileURL(join(pkgRoot, rel)).href;
const { WorkspaceMcpServer } = await import(pkgUrl("tools/lib/mcp/server.mjs"));
const { runAuthorizedMcpOperation } = await import(pkgUrl("tools/lib/mcp/tool-adapter.mjs"));
const { validateSchema } = await import(pkgUrl("tools/lib/core/json-schema.mjs"));
const { HostBindingBroker, requiredActionForOperation } = await import(pkgUrl("tools/lib/core/binding.mjs"));
const { runCliRequest } = await import(pkgUrl("tools/lib/core/contract.mjs"));
const { createDefaultRegistry } = await import(pkgUrl("tools/lib/operations/c04-ops.mjs"));
const { checkPackage } = await import(pathToFileURL(join(repoRoot, "scripts/check-package.mjs")).href);

const TEMP_BASE = join(repoRoot, "build/ux02/test-tmp");
mkdirSync(TEMP_BASE, { recursive: true });

function temp(t: any, prefix = "ws-") {
  const d = mkdtempSync(join(TEMP_BASE, `${prefix}-`));
  t.after(() => { try { rmSync(d, { recursive: true, force: true }); } catch {} });
  return d;
}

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
      rawInput: JSON.stringify({ contractVersion: 1, requestId: `fx-${Math.random().toString(36).slice(2)}`, bindingRef: ref, input, ...extra }),
      bindingResolver: broker.createOperationResolver(requiredActionForOperation),
      hostContext: { baseDir: realRoot, allowedRoots: [realRoot] },
    });
    return out.response;
  } finally { broker.revoke(ref); }
}

async function initWs(root: string, enterpriseRef: string) {
  const r = await fixtureC04(root, enterpriseRef, "workspace.write", "workspace", "init", { layoutVersion: 1 }, { operationKey: `init-${root}` });
  assert.equal(r.status, "ok", JSON.stringify(r));
  return realpathSync(root);
}

function makeServer(t: any, opts: Record<string, any> = {}) {
  const state: { behavior: any; dialogInputs: any[]; chooseInputs: any[] } = {
    behavior: opts.behavior ?? { kind: "approved" },
    dialogInputs: [],
    chooseInputs: [],
  };
  const serverOpts: Record<string, any> = { ...opts };
  delete serverOpts.behavior;
  delete serverOpts.chooseBehavior;
  const server = new WorkspaceMcpServer({
    enableControlSocket: false,
    packageRoot: pkgRoot,
    ...serverOpts,
    dialogRunner: async (input: any) => {
      state.dialogInputs.push(input);
      return typeof state.behavior === "function" ? state.behavior(input, state.dialogInputs.length) : state.behavior;
    },
    chooseFolderRunner: async (defaultDir?: string) => {
      state.chooseInputs.push(defaultDir);
      const c = typeof opts.chooseBehavior === "function" ? opts.chooseBehavior(defaultDir) : opts.chooseBehavior;
      return c ?? { canceled: true };
    },
  });
  t.after(() => { try { server.stop(); } catch {} });
  return { server, state };
}

const metaSid = (sid: string) => ({ "com.qoder/turnContext.sessionId": sid.replace(/^sid:/, "") });

async function callToolRaw(server: any, name: string, args: unknown, meta?: Record<string, unknown>) {
  const r = await server.handleMessage({
    jsonrpc: "2.0", id: `r-${Math.random().toString(36).slice(2, 10)}`, method: "tools/call",
    params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
  });
  const body = JSON.parse(r.result.content[0].text);
  return { body, isError: r.result.isError as boolean, raw: r.result.content[0].text as string };
}

async function callTool(server: any, name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) {
  return (await callToolRaw(server, name, args, meta)).body;
}

async function listTools(server: any) {
  return (await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools;
}

function tableCount(root: string, table: string): number {
  const db = new DatabaseSync(join(root, ".sfde/workspace.sqlite"), { readOnly: true });
  try { return Number((db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as any).c); } finally { db.close(); }
}

function assertDenied(r: any, code = "SCOPE_DENIED", label = "denied") {
  const body = r.body ?? r;
  const isErr = r.isError !== undefined ? r.isError : undefined;
  assert.equal(body.status, "blocked", `${label}: blocked, got ${JSON.stringify(body).slice(0, 400)}`);
  assert.equal(body.exitCode, 3, `${label}: exit 3`);
  assert.equal(body.data, null, `${label}: data null`);
  assert.equal(body.issues?.[0]?.code, code, `${label}: ${code}, got ${JSON.stringify(body.issues)}`);
  assert.equal(body.authorization?.granted, false, `${label}: authorization.granted false`);
  if (isErr !== undefined) assert.equal(isErr, true, `${label}: isError true`);
}

function deferred<T = any>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function recordingRegistry(c04Inputs: any[]) {
  const baseReg = createDefaultRegistry(pkgRoot);
  return {
    getByCli(g: string, a: string) {
      const op = baseReg.getByCli(g, a);
      if (!op?.handler) return op;
      return {
        ...op,
        handler: async (ctx: any) => {
          c04Inputs.push({ cli: [g, a], op: op.name, input: JSON.parse(JSON.stringify(ctx.request.input)) });
          return op.handler(ctx);
        },
      };
    },
    list() { return baseReg.list(); },
    capabilities() { return baseReg.capabilities(); },
    getByName(n: string) { return baseReg.getByName?.(n); },
  };
}

async function seedProjectData(ws: string, ent: string, project: string) {
  const t = await fixtureC04(ws, ent, "workspace.write", "task", "register", {
    projectScope: project, taskKey: `task-${project}-seed`, purpose: `seed ${project}`, sourceRef: "ref://seed/1",
  }, { operationKey: `seed-task-${project}` });
  assert.equal(t.status, "ok", JSON.stringify(t));
  const o = await fixtureC04(ws, ent, "workspace.write", "object", "register", {
    projectScope: project, type: "Resource", objectKey: `res-${project}-seed`, sourceRef: "ref://obj/1", attributes: { v: "v1" },
  }, { operationKey: `seed-obj-${project}` });
  assert.equal(o.status, "ok", JSON.stringify(o));
  return { taskId: t.data.taskId, objectId: o.data.id };
}

test("UX02-1 工具/Schema/32 操作不变，{} 默认行为不变，requestAccess 仅 MCP 解释且绝不透传 C04", async (t) => {
  const cp = checkPackage(pkgRoot);
  assert.equal(cp.ok, true, JSON.stringify(cp.errors.slice(0, 3)));
  const caps = JSON.parse(readFileSync(join(pkgRoot, "release/capabilities.json"), "utf8"));
  assert.equal(caps.operations.length, 32);
  assert.equal(caps.operations.filter((o: any) => o.status === "implemented").length, 32);

  const dir = temp(t, "ux1");
  const ws = await initWs(join(dir, "ws"), "ent-ux1");
  await seedProjectData(ws, "ent-ux1", "p1");

  const c04Inputs: any[] = [];
  const { server, state } = makeServer(t, { cwd: ws, registry: recordingRegistry(c04Inputs) });
  const tools = await listTools(server);
  assert.equal(tools.length, 12);
  assert.equal(tools[0].name, "workspace_inspect");
  const schema = tools[0].inputSchema;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(), ["projectScope", "requestAccess"]);
  assert.deepEqual(schema.properties.requestAccess.enum, ["history_read", "project_write"]);
  for (const k of ['"bindingRef"', '"enterpriseRef"', '"allowedRoots"', '"actions"', '"sessionId"', '"root"']) {
    assert.equal(JSON.stringify(schema).includes(k), false, `schema has no ${k}`);
  }
  assert.equal(validateSchema(schema, {}).valid, true);
  assert.equal(validateSchema(schema, { requestAccess: "history_read", projectScope: "p1" }).valid, true);
  assert.equal(validateSchema(schema, { requestAccess: "history_read" }).valid, false);
  assert.equal(validateSchema(schema, { requestAccess: "inspect_only", projectScope: "p1" }).valid, false);
  assert.equal(validateSchema(schema, { requestAccess: "history_read", projectScope: "p1", root: ws }).valid, false);

  const def = await callTool(server, "workspace_inspect", {}, metaSid("s-default"));
  assert.equal(def.status, "ok");
  assert.equal(def.data.initialized, true);
  assert.equal(def.authorization.preset, "inspect_only");
  assert.equal(def.accessOutcome, undefined, "{} default response shape unchanged");
  assert.equal(state.dialogInputs.length, 1);
  assert.equal(state.dialogInputs[0].preset, "inspect_only");
  assert.ok(c04Inputs.every((x) => x.op === "workspace.inspect" && Object.keys(x.input).length === 0));

  const ck = server.store.contextKeyForMeta(metaSid("s-default"));
  const c04Before = c04Inputs.length;
  const directNoCover = await runAuthorizedMcpOperation({
    mcpName: "workspace_inspect", args: { requestAccess: "history_read", projectScope: "p1" },
    contextKey: ck, store: server.store, registry: recordingRegistry(c04Inputs), packageRoot: pkgRoot,
  });
  assertDenied(JSON.parse(directNoCover.content[0].text), "SCOPE_DENIED", "direct adapter without covering grant");
  assert.equal(c04Inputs.length, c04Before, "uncovered direct adapter call never enters C04");
  assert.equal(state.dialogInputs.length, 1, "direct adapter call never pops dialog");

  await server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: "p1", candidateRoot: ws, context: "s-default" });
  const directOk = await runAuthorizedMcpOperation({
    mcpName: "workspace_inspect", args: { requestAccess: "history_read", projectScope: "p1" },
    contextKey: ck, store: server.store, registry: recordingRegistry(c04Inputs), packageRoot: pkgRoot,
  });
  assert.equal(directOk.isError, false);
  const lastC04 = c04Inputs[c04Inputs.length - 1];
  assert.equal(lastC04.op, "workspace.inspect");
  assert.deepEqual(lastC04.input, {}, "C04 workspace.inspect received exact {} even with requestAccess args");
});

test("UX02-2 主链路：历史只读→多次查阅→业务写拒绝(不弹窗)→显式读写→连续登记与修订，C04 输入恒不含申请字段", async (t) => {
  const dir = temp(t, "ux2");
  const ws = await initWs(join(dir, "ws"), "ent-ux2");
  const seed = await seedProjectData(ws, "ent-ux2", "p1");
  await seedProjectData(ws, "ent-ux2", "p2");

  const c04Inputs: any[] = [];
  const meta = metaSid("sess-main-flow");
  const { server, state } = makeServer(t, { cwd: ws, registry: recordingRegistry(c04Inputs) });
  const ck = server.store.contextKeyForMeta(meta);
  const entitiesBefore = tableCount(ws, "entities");
  const revBefore = tableCount(ws, "entity_revisions");

  assertDenied(await callToolRaw(server, "task_find", { projectScope: "p1", query: "" }, meta), "SCOPE_DENIED", "task_find pre-grant");
  assertDenied(await callToolRaw(server, "task_register", { projectScope: "p1", taskKey: "t-x", purpose: "p", sourceRef: "s", operationKey: "k-pre" }, meta), "SCOPE_DENIED", "task_register pre-grant");
  assert.equal(state.dialogInputs.length, 0);
  assert.equal(tableCount(ws, "entities"), entitiesBefore);

  const r1 = await callTool(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, meta);
  assert.equal(r1.status, "ok", JSON.stringify(r1));
  assert.equal(state.dialogInputs.length, 1);
  const d1 = state.dialogInputs[0];
  assert.equal(d1.preset, "history_read");
  assert.equal(d1.projectScope, "p1");
  assert.equal(d1.projectScopeExplicitAll, false);
  assert.equal(d1.workspaceRootReal, ws);
  assert.equal(d1.confirmButtonLabel, "同意只读");
  assert.deepEqual(d1.writeOperations, []);
  assert.equal(r1.authorization.granted, true);
  assert.equal(r1.authorization.preset, "history_read");
  assert.equal(r1.authorization.projectScope, "p1");
  assert.equal(r1.accessOutcome.granted, true);
  assert.equal(r1.accessOutcome.reusedExisting, false);
  assert.equal(r1.accessOutcome.preset, "history_read");
  assert.equal(r1.accessOutcome.projectScope, "p1");

  const f1 = await callTool(server, "task_find", { projectScope: "p1", query: "task-p1-seed" }, meta);
  assert.equal(f1.status, "ok");
  assert.equal(f1.data.items.length, 1);
  assert.equal((await callTool(server, "task_find", { projectScope: "p1", query: "" }, meta)).status, "ok");
  assert.equal((await callTool(server, "artifact_find", { projectScope: "p1", query: "" }, meta)).status, "ok");
  assert.equal((await callTool(server, "object_find", { projectScope: "p1", type: "Resource", objectKey: "res-p1-seed" }, meta)).status, "ok");
  assert.equal(state.dialogInputs.length, 1, "history_read covers repeated queries without dialogs");

  assertDenied(await callToolRaw(server, "task_find", { projectScope: "p2", query: "" }, meta), "SCOPE_DENIED", "cross-project find");
  assertDenied(await callToolRaw(server, "task_register", { projectScope: "p1", taskKey: "t-denied", purpose: "x", sourceRef: "s", operationKey: "k-denied-1" }, meta), "SCOPE_DENIED", "write under history_read");
  assert.equal(state.dialogInputs.length, 1);
  assert.equal(tableCount(ws, "entities"), entitiesBefore, "rejected writes did not persist rows");

  const r2 = await callTool(server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, meta);
  assert.equal(r2.status, "ok", JSON.stringify(r2));
  assert.equal(state.dialogInputs.length, 2);
  assert.equal(state.dialogInputs[1].preset, "project_write");
  assert.equal(state.dialogInputs[1].confirmButtonLabel, "同意读写");
  assert.equal(r2.accessOutcome.granted, true);
  assert.equal(r2.accessOutcome.preset, "project_write");
  assert.equal(r2.accessOutcome.projectScope, "p1");
  assert.equal(server.store.getActiveGrant(ck)?.preset, "project_write");

  const tr = await callTool(server, "task_register", {
    projectScope: "p1", taskKey: "t-registered-ux2", purpose: "用户委托登记", sourceRef: "ref://ux2/t1", operationKey: "ux2-task-op-1",
  }, meta);
  assert.equal(tr.status, "ok", JSON.stringify(tr));
  assert.equal(tr.data.created, true);
  assert.equal(tr.writeOutcome.committed, true);

  const obj = await callTool(server, "object_register", {
    projectScope: "p1", type: "Resource", objectKey: "res-ux2-new", sourceRef: "ref://ux2/r1", attributes: { v: "v1" }, operationKey: "ux2-obj-op-1",
  }, meta);
  assert.equal(obj.status, "ok", JSON.stringify(obj));

  const rev = await callTool(server, "revision_record", {
    target: { type: "Resource", id: obj.data.id, revision: 1 }, replacementRef: "ref://ux2/r2", reason: "口径修订",
    attributes: { v: "v2" }, expectedRevision: 1, operationKey: "ux2-rev-op-1",
  }, meta);
  assert.equal(rev.status, "ok", JSON.stringify(rev));
  assert.equal(rev.data.revision, 2);
  assert.equal(rev.data.previousRevision, 1);

  const revTask = await callTool(server, "revision_record", {
    target: { type: "Task", id: tr.data.taskId, revision: 1 }, replacementRef: "ref://ux2/t2", reason: "目的补充",
    attributes: { purpose: "用户委托登记-修订" }, expectedRevision: 1, operationKey: "ux2-rev-op-2",
  }, meta);
  assert.equal(revTask.status, "ok", JSON.stringify(revTask));
  assert.equal(revTask.data.revision, 2);

  const oldObj = await callTool(server, "object_find", { projectScope: "p1", type: "Resource", id: obj.data.id, revision: 1 }, meta);
  assert.equal(oldObj.status, "ok");
  assert.equal(oldObj.data.items[0].attributes.v, "v1", "revision history preserved");
  assert.equal(state.dialogInputs.length, 2, "no per-write dialogs in same approved scope");
  assert.equal(tableCount(ws, "entity_revisions"), revBefore + 4);
  assert.ok(seed.taskId && seed.objectId);

  const inspectCalls = c04Inputs.filter((x) => x.op === "workspace.inspect");
  assert.ok(inspectCalls.length >= 2);
  assert.ok(inspectCalls.every((x) => Object.keys(x.input).length === 0), JSON.stringify(inspectCalls));
  assert.ok(c04Inputs.every((x) => !("requestAccess" in x.input)), "requestAccess never entered any C04 input");
});

test("UX02-3 同级与降级复用：project_write 覆盖 history_read、实际范围如实返回、换项目须显式批准", async (t) => {
  const dir = temp(t, "ux3");
  const ws = await initWs(join(dir, "ws"), "ent-ux3");
  await seedProjectData(ws, "ent-ux3", "p1");
  const meta = metaSid("sess-reuse");
  const { server, state } = makeServer(t, { cwd: ws });
  const ck = server.store.contextKeyForMeta(meta);

  const w1 = await callTool(server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, meta);
  assert.equal(w1.status, "ok");
  assert.equal(state.dialogInputs.length, 1);
  const gid = server.store.getActiveGrant(ck)!.grantId;

  const wSame = await callTool(server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, meta);
  assert.equal(wSame.status, "ok");
  assert.equal(wSame.accessOutcome.reusedExisting, true);
  assert.equal(state.dialogInputs.length, 1);

  const rLower = await callTool(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, meta);
  assert.equal(rLower.status, "ok");
  assert.equal(rLower.accessOutcome.reusedExisting, true);
  assert.equal(rLower.accessOutcome.preset, "project_write");
  assert.equal(rLower.authorization.preset, "project_write");
  assert.equal(server.store.getActiveGrant(ck)?.grantId, gid, "no silent replacement or downgrade");
  assert.equal(state.dialogInputs.length, 1, "lower/equal reuse opens zero dialogs");

  const wr = await callTool(server, "task_register", { projectScope: "p1", taskKey: "reuse-w", purpose: "p", sourceRef: "s", operationKey: "reuse-op-1" }, meta);
  assert.equal(wr.status, "ok");
  assert.equal(state.dialogInputs.length, 1);

  const otherProj = await callTool(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p2" }, meta);
  assert.equal(otherProj.status, "ok");
  assert.equal(state.dialogInputs.length, 2);
  assert.equal(state.dialogInputs[1].projectScope, "p2");
  assert.equal(state.dialogInputs[1].workspaceRootReal, ws, "candidate stays current verified workspace root");
  assert.equal(otherProj.accessOutcome.preset, "history_read");
  assert.equal(otherProj.accessOutcome.projectScope, "p2");
  assertDenied(await callToolRaw(server, "task_find", { projectScope: "p1", query: "" }, meta), "SCOPE_DENIED", "old project after explicit switch");
  assert.equal((await callTool(server, "task_find", { projectScope: "p2", query: "" }, meta)).status, "ok");

  const meta2 = metaSid("sess-from-inspect");
  const ins = await callTool(server, "workspace_inspect", {}, meta2);
  assert.equal(ins.status, "ok");
  assert.equal(ins.authorization.preset, "inspect_only");
  const hr = await callTool(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, meta2);
  assert.equal(hr.status, "ok");
  assert.equal(hr.accessOutcome.preset, "history_read");
  assert.equal(state.dialogInputs.length, 4, "exactly one inspect_only + one explicit history_read");
});

test("UX02-4 扩权/换项目拒绝、取消、超时：旧权保留但不冒充成功；防重弹冷却与拒绝后说明准确", async (t) => {
  const dir = temp(t, "ux4");
  const ws = await initWs(join(dir, "ws"), "ent-ux4");
  await seedProjectData(ws, "ent-ux4", "p1");
  let nowOffset = 0;
  const baseNow = Date.now();

  for (const failKind of ["denied", "canceled", "timeout"] as const) {
    const meta = metaSid(`sess-fail-${failKind}`);
    const { server, state } = makeServer(t, { cwd: ws, nowFn: () => baseNow + nowOffset });
    const ck = server.store.contextKeyForMeta(meta);
    const ok = await callTool(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, meta);
    assert.equal(ok.status, "ok");
    const oldGrantId = server.store.getActiveGrant(ck)!.grantId;

    state.behavior = { kind: failKind };
    const r = await callToolRaw(server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, meta);
    assertDenied(r, "SCOPE_DENIED", `${failKind} expansion`);
    assert.equal(r.body.accessOutcome.granted, false);
    assert.equal(r.body.accessOutcome.currentGrant.preset, "history_read");
    assert.equal(r.body.accessOutcome.currentGrant.projectScope, "p1");
    assert.equal(r.body.authorization.preset, undefined, "failure authorization must not claim old preset as granted");
    assert.equal(server.store.getActiveGrant(ck)?.grantId, oldGrantId, `${failKind}: old grantId preserved`);
    assert.equal(state.dialogInputs.length, 2, "one initial + one expansion dialog");

    state.behavior = { kind: "approved" };
    assert.equal((await callTool(server, "task_find", { projectScope: "p1", query: "" }, meta)).status, "ok");
    assert.equal(state.dialogInputs.length, 2);

    const retry = await callToolRaw(server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, meta);
    assertDenied(retry, "SCOPE_DENIED", `${failKind} immediate retry`);
    assert.equal(retry.body.accessOutcome.reason, "cooldown_active");
    assert.match(retry.body.issues[0].message, /冷却|防重弹/);
    assert.match(retry.body.issues[0].message, /mcp-control/);
    assert.equal(state.dialogInputs.length, 2, "cooldown prevents second dialog");

    nowOffset += 61_000;
    const after = await callTool(server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, meta);
    assert.equal(after.status, "ok", JSON.stringify(after));
    assert.equal(state.dialogInputs.length, 3);
  }

  const metaSw = metaSid("sess-switch-denied");
  const sSw = makeServer(t, { cwd: ws });
  assert.equal((await callTool(sSw.server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, metaSw)).status, "ok");
  sSw.state.behavior = { kind: "denied" };
  const swDeny = await callToolRaw(sSw.server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p2" }, metaSw);
  assertDenied(swDeny, "SCOPE_DENIED", "project switch denied");
  assert.equal((await callTool(sSw.server, "task_find", { projectScope: "p1", query: "" }, metaSw)).status, "ok", "old project still usable after refused switch");
  assertDenied(await callToolRaw(sSw.server, "task_find", { projectScope: "p2", query: "" }, metaSw), "SCOPE_DENIED", "new project not granted after denied switch");

  const metaDeny = metaSid("sess-denied-fresh");
  const { server, state } = makeServer(t, { cwd: ws, nowFn: () => baseNow + nowOffset });
  state.behavior = { kind: "denied" };
  const firstDeny = await callToolRaw(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, metaDeny);
  assertDenied(firstDeny, "SCOPE_DENIED", "fresh denial");
  assert.equal(firstDeny.body.accessOutcome.reason, "denied");
  assert.match(firstDeny.body.issues[0].message, /mcp-control/);
  assert.match(firstDeny.body.issues[0].message, /新会话/);
  assert.equal(state.dialogInputs.length, 1);

  state.behavior = { kind: "approved" };
  const secondTry = await callToolRaw(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, metaDeny);
  assertDenied(secondTry, "SCOPE_DENIED", "denied re-prompt suppressed");
  assert.equal(secondTry.body.accessOutcome.reason, "auto_prompt_suppressed");
  assert.match(secondTry.body.issues[0].message, /mcp-control/);
  assert.match(secondTry.body.issues[0].message, /新会话/);
  assert.equal(state.dialogInputs.length, 1, "no auto re-prompt after denial");
  assertDenied(await callToolRaw(server, "workspace_inspect", {}, metaDeny), "SCOPE_DENIED", "{} also suppressed after denial");
  assert.equal(state.dialogInputs.length, 1);

  const mg = await server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: "p1", candidateRoot: ws, context: "sess-denied-fresh" });
  assert.equal(mg.approved, true);
  assert.equal((await callTool(server, "task_find", { projectScope: "p1", query: "" }, metaDeny)).status, "ok");
  assert.equal((await callTool(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, metaSid("sess-other-fresh"))).status, "ok");
});

test("UX02-5 严格校验：非法组合/空/* /控制换行/危险显示歧义/路径或 session 等额外字段全部拒绝且零弹窗", async (t) => {
  const dir = temp(t, "ux5");
  const ws = await initWs(join(dir, "ws"), "ent-ux5");
  const wsOther = await initWs(join(dir, "ws-other"), "ent-other");
  const meta = metaSid("sess-strict-input");
  const { server, state } = makeServer(t, { cwd: ws });
  const ck = server.store.contextKeyForMeta(meta);

  await server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: "p1", candidateRoot: ws, context: "sess-strict-input" });
  const grantBefore = server.store.getActiveGrant(ck)!;
  const epochBefore = server.store.currentEpoch(ck);
  const dialogCountBefore = state.dialogInputs.length;

  const badScopes: any[] = [
    "", "   ", " p1", "p1 ", "\tp1", "p1\n", "*", "p*", "*p", "p*1", "**",
    "p1\np2", "p1\rp2", "a\tb", "a\u0000b", "a\u007fb", "a\u0085b",
    "a\u2028b", "a\u2029b", "\u202ep1", "p1\u202c", "p1\u200b", "\u200fp1", "\u061cp1",
    "p1\u2066", "\u2067p1", "p1\ufeff", "\u00a0p1", "p1\u3000", "p1\ud800", "\udc00p1",
    123, null, true, ["p1"], { p: "p1" },
  ];
  const badRequests: any[] = [];
  for (const projectScope of badScopes) badRequests.push({ requestAccess: "history_read", projectScope });
  for (const requestAccess of ["inspect_only", "init", "one_time_init", "history-read", "project-write", "HISTORY_READ", "read", "", " write ", 1, null, true, ["history_read"], { p: 1 }]) {
    badRequests.push({ requestAccess, projectScope: "p1" });
  }
  badRequests.push(
    { requestAccess: "history_read" },
    { projectScope: "p1" },
    { requestAccess: "history_read", projectScope: "p1", root: wsOther },
    { requestAccess: "history_read", projectScope: "p1", path: wsOther },
    { requestAccess: "history_read", projectScope: "p1", candidateRoot: wsOther },
    { requestAccess: "history_read", projectScope: "p1", workspaceRoot: wsOther },
    { requestAccess: "history_read", projectScope: "p1", allowedRoot: wsOther },
    { requestAccess: "history_read", projectScope: "p1", session: "other" },
    { requestAccess: "history_read", projectScope: "p1", sessionId: "other" },
    { requestAccess: "history_read", projectScope: "p1", context: "other" },
    { requestAccess: "history_read", projectScope: "p1", contextKey: "sid:other" },
    { requestAccess: "history_read", projectScope: "p1", enterpriseRef: "ent-other" },
    { requestAccess: "history_read", projectScope: "p1", bindingRef: "fake-binding" },
    { requestAccess: "history_read", projectScope: "p1", preset: "project_write" },
    { requestAccess: "history_read", projectScope: "p1", allowedRoots: [wsOther] },
    { requestAccess: "history_read", projectScope: "p1", actions: ["workspace.write"] },
    { requestAccess: "history_read", projectScope: "p1", approvedOperations: ["task.register"] },
    { requestAccess: "history_read", projectScope: "p1", expiresAt: Date.now() + 999999 },
    { requestAccess: "history_read", projectScope: "p1", ttlMs: 999999 },
    { requestAccess: "history_read", projectScope: "p1", extra: 1 },
  );

  for (let i = 0; i < badRequests.length; i++) {
    const args = badRequests[i];
    const r = await callToolRaw(server, "workspace_inspect", args, meta);
    assertDenied(r, "INVALID_INPUT", `bad[${i}] ${JSON.stringify(args).slice(0, 80)}`);
    assert.equal(r.body.accessOutcome, undefined, `bad[${i}]: invalid input never produces accessOutcome`);
  }
  for (const badArgs of [null, [], "str", 123, true]) {
    assertDenied(await callToolRaw(server, "workspace_inspect", badArgs, meta), "INVALID_INPUT", `non-object ${String(badArgs)}`);
  }

  assert.equal(state.dialogInputs.length, dialogCountBefore, "invalid inputs open ZERO dialogs");
  assert.equal(server.store.currentEpoch(ck), epochBefore, "invalid inputs never change epoch");
  assert.equal(server.store.getActiveGrant(ck)?.grantId, grantBefore.grantId, "existing valid grant untouched");
  assertDenied(await callToolRaw(server, "task_find", { projectScope: "p1", query: "", requestAccess: "history_read" }, meta), "INVALID_INPUT");
  assert.equal(state.dialogInputs.length, dialogCountBefore);
});

test("UX02-6 身份文件读取顺序、身份变更拒入、等待中被撤权/切换不提交、可信人工选目录", async (t) => {
  const fsMod = await import("node:fs");
  const modMod = await import("node:module");
  const origRead = fsMod.default.readFileSync;

  const dirA = temp(t, "ux6-order");
  const wsA = await initWs(join(dirA, "ws-a"), "ent-order-a");
  const events: string[] = [];
  fsMod.default.readFileSync = function (p: any, ...rest: any[]) {
    const s = String(p);
    if (s.endsWith(".sfde/workspace.json") && s.startsWith(wsA)) events.push("read_identity");
    return (origRead as any).call(this, p, ...rest);
  };
  modMod.syncBuiltinESMExports();
  try {
    let mode: any = { kind: "approved" };
    const { server } = makeServer(t, {
      cwd: wsA,
      behavior: (input: any) => {
        events.push(`dialog:${input.preset}:${input.projectScope}`);
        events.push(`identity_reads_at_dialog=${events.filter((e) => e === "read_identity").length}`);
        return mode;
      },
    });
    const ok = await callTool(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, metaSid("s-order-ok"));
    assert.equal(ok.status, "ok");
    const iDialog = events.indexOf("identity_reads_at_dialog=0");
    const iRead = events.indexOf("read_identity");
    assert.ok(iDialog >= 0 && iRead > iDialog, `identity content read strictly after user approval: ${events.join(",")}`);

    events.length = 0;
    mode = { kind: "denied" };
    assertDenied(await callToolRaw(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, metaSid("s-order-deny")), "SCOPE_DENIED");
    assert.equal(events.filter((e) => e === "read_identity").length, 0, `denied request must read 0 identity bytes: ${events.join(",")}`);

    events.length = 0;
    assertDenied(await callToolRaw(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1", root: wsA }, metaSid("s-order-bad")), "INVALID_INPUT");
    assert.equal(events.filter((e) => e === "read_identity").length, 0, "invalid input reads 0 identity content");
  } finally {
    fsMod.default.readFileSync = origRead;
    modMod.syncBuiltinESMExports();
  }

  const dirB = temp(t, "ux6-idchg");
  const wsB = await initWs(join(dirB, "ws-b"), "ent-before-change");
  const sB = makeServer(t, {
    cwd: wsB,
    behavior: async () => {
      const p = join(wsB, ".sfde/workspace.json");
      const j = JSON.parse(readFileSync(p, "utf8"));
      j.workspaceId = "wsid-swapped-during-dialog";
      writeFileSync(p, JSON.stringify(j));
      return { kind: "approved" };
    },
  });
  assertDenied(await callToolRaw(sB.server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, metaSid("s-idchg")), "SCOPE_DENIED", "identity changed during dialog");
  assert.equal(sB.server.store.getActiveGrant(sB.server.store.contextKeyForMeta(metaSid("s-idchg"))), null);

  const dirC = temp(t, "ux6-revoke-wait");
  const wsC = await initWs(join(dirC, "ws-c"), "ent-revoke-wait");
  const gateC = deferred<any>();
  let enteredC!: () => void;
  const enteredCP = new Promise<void>((r) => { enteredC = r; });
  const sC = makeServer(t, {
    cwd: wsC,
    behavior: async () => { enteredC(); return gateC.promise; },
  });
  const pendingC = callToolRaw(sC.server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, metaSid("s-revoke-wait"));
  await enteredCP;
  const rev = await sC.server.handleControlCommand({ cmd: "revoke", context: "s-revoke-wait" });
  assert.equal(rev.ok, true);
  gateC.resolve({ kind: "approved" });
  const lateC = await pendingC;
  assertDenied(lateC, "SCOPE_DENIED", "late approval after revoke");
  assert.equal(lateC.body.accessOutcome.reason, "superseded");
  assert.equal(sC.server.store.getActiveGrant(sC.server.store.contextKeyForMeta(metaSid("s-revoke-wait"))), null);

  const dirD = temp(t, "ux6-switch-wait");
  const wsD = await initWs(join(dirD, "ws-d"), "ent-switch-wait");
  await seedProjectData(wsD, "ent-switch-wait", "p2");
  const gateD = deferred<any>();
  let enteredD!: () => void;
  const enteredDP = new Promise<void>((r) => { enteredD = r; });
  let callIdx = 0;
  const sD = makeServer(t, {
    cwd: wsD,
    behavior: async () => {
      callIdx += 1;
      if (callIdx === 1) { enteredD(); return gateD.promise; }
      return { kind: "approved" };
    },
  });
  const metaD = metaSid("s-switch-wait");
  const ckD = sD.server.store.contextKeyForMeta(metaD);
  const pendingD = callToolRaw(sD.server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, metaD);
  await enteredDP;
  const sw = await sD.server.handleControlCommand({ cmd: "switch", preset: "history-read", projectScope: "p2", candidateRoot: wsD, context: "s-switch-wait" });
  assert.equal(sw.approved, true, JSON.stringify(sw));
  const switchGrantId = sD.server.store.getActiveGrant(ckD)!.grantId;
  gateD.resolve({ kind: "approved" });
  const lateD = await pendingD;
  assertDenied(lateD, "SCOPE_DENIED", "stale request after switch");
  assert.equal(lateD.body.accessOutcome.reason, "superseded");
  const curD = sD.server.store.getActiveGrant(ckD)!;
  assert.equal(curD.grantId, switchGrantId, "newer switch grant not overwritten by late dialog");
  assert.equal(curD.preset, "history_read");
  assert.equal(curD.projectScope, "p2");
  assert.equal((await callTool(sD.server, "task_find", { projectScope: "p2", query: "" }, metaD)).status, "ok");

  const dirE = temp(t, "ux6-choose");
  const wsE1 = await initWs(join(dirE, "ws-e1"), "ent-choose-1");
  const wsE2 = await initWs(join(dirE, "ws-e2"), "ent-choose-2");
  let round = 0;
  const sE = makeServer(t, {
    cwd: wsE1,
    chooseBehavior: () => ({ path: wsE2 }),
    behavior: async () => {
      round += 1;
      return round === 1 ? { kind: "choose_other" } : { kind: "approved" };
    },
  });
  const rE = await callTool(sE.server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, metaSid("s-choose"));
  assert.equal(rE.status, "ok", JSON.stringify(rE));
  assert.equal(sE.state.chooseInputs.length, 1);
  assert.equal(sE.state.dialogInputs.length, 2);
  assert.equal(sE.state.dialogInputs[1].workspaceRootReal, wsE2);
  assert.equal(sE.state.dialogInputs[1].projectScope, "p1");
  assert.equal(rE.accessOutcome.allowedRoot, wsE2);
  assert.equal(rE.accessOutcome.projectScope, "p1");

  // Choose-other then cancel the folder picker: canceled result, prior valid grant preserved, no fake success.
  const sE2 = makeServer(t, {
    cwd: wsE1,
    chooseBehavior: () => ({ canceled: true }),
    behavior: { kind: "approved" },
  });
  const metaE2 = metaSid("s-choose-cancel");
  const ckE2 = sE2.server.store.contextKeyForMeta(metaE2);
  assert.equal((await sE2.server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: "p1", candidateRoot: wsE2, context: "s-choose-cancel" })).approved, true);
  const gidE2 = sE2.server.store.getActiveGrant(ckE2)!.grantId;
  sE2.state.behavior = async () => ({ kind: "choose_other" });
  sE2.state.dialogInputs.length = 0;
  const rCancelPick = await callToolRaw(sE2.server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, metaE2);
  assertDenied(rCancelPick, "SCOPE_DENIED", "choose_other then cancel folder picker");
  assert.equal(rCancelPick.body.accessOutcome.reason, "canceled");
  assert.equal(rCancelPick.body.accessOutcome.granted, false);
  assert.equal(sE2.server.store.getActiveGrant(ckE2)?.grantId, gidE2, "prior grant preserved after canceled folder picker");
  assert.equal((await callTool(sE2.server, "task_find", { projectScope: "p1", query: "" }, metaE2)).status, "ok");
  assert.equal(sE2.state.dialogInputs.length, 1, "canceled picker did not re-show approval dialog");
});

test("UX02-7 并发重复只弹一次框；并发不同申请不取消在途确认也不重复弹窗；自报上下文不扩大复用", async (t) => {
  const dir = temp(t, "ux7");
  const ws = await initWs(join(dir, "ws"), "ent-ux7");
  await seedProjectData(ws, "ent-ux7", "p1");

  const gate1 = deferred<any>();
  let entered1!: () => void;
  const enteredP1 = new Promise<void>((r) => { entered1 = r; });
  let dialogs1 = 0;
  const s1 = makeServer(t, {
    cwd: ws,
    behavior: async () => { dialogs1 += 1; entered1(); return gate1.promise; },
  });
  const m1 = metaSid("sess-concurrent-dup");
  const pA = callTool(s1.server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, m1);
  await enteredP1;
  const pB = callTool(s1.server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, m1);
  const pC = callTool(s1.server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, m1);
  gate1.resolve({ kind: "approved" });
  const [rA, rB, rC] = await Promise.all([pA, pB, pC]);
  assert.equal(rA.status, "ok");
  assert.equal(rB.status, "ok");
  assert.equal(rC.status, "ok");
  assert.equal(dialogs1, 1, "concurrent duplicate requests produce exactly ONE dialog");
  assert.equal((await callTool(s1.server, "task_find", { projectScope: "p1", query: "" }, m1)).status, "ok");
  assert.equal(dialogs1, 1);

  const gate2 = deferred<any>();
  let entered2!: () => void;
  const enteredP2 = new Promise<void>((r) => { entered2 = r; });
  let dialogs2 = 0;
  const s2 = makeServer(t, {
    cwd: ws,
    behavior: async () => { dialogs2 += 1; entered2(); return gate2.promise; },
  });
  const m2 = metaSid("sess-concurrent-diff");
  const pFirst = callTool(s2.server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, m2);
  await enteredP2;
  const rOther = await callToolRaw(s2.server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p2" }, m2);
  assertDenied(rOther, "SCOPE_DENIED", "concurrent different scope refused");
  assert.equal(rOther.body.accessOutcome.reason, "request_in_flight");
  gate2.resolve({ kind: "approved" });
  const rFirst = await pFirst;
  assert.equal(rFirst.status, "ok");
  assert.equal(rFirst.accessOutcome.preset, "project_write");
  assert.equal(rFirst.accessOutcome.projectScope, "p1");
  assert.equal(dialogs2, 1, "different concurrent request never opened a second dialog or canceled the first");

  const procApprove = await s2.server.handleControlCommand({ cmd: "approve", context: s2.server.store.processKey(), preset: "project_write", projectScope: "p1", candidateRoot: ws });
  assert.equal(procApprove.approved, true);
  const forged = await callToolRaw(s2.server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1", sessionId: "sess-concurrent-dup" }, metaSid("sess-forge-attempt"));
  assertDenied(forged, "INVALID_INPUT", "forged sessionId in args");
  assert.equal(s2.server.store.getActiveGrant("sid:sess-concurrent-diff")?.contextKey, "sid:sess-concurrent-diff", "original session grant intact");
  const forgedCk = s2.server.store.contextKeyForMeta(metaSid("sess-forge-attempt"));
  assert.notEqual(forgedCk, "sid:sess-concurrent-dup");
  assert.equal(s2.server.store.getActiveGrant(forgedCk), null, "forged session neither gains own grant nor hijacks other session");
});

test("UX02-10 显式撤权与身份文件异常失效后：新申请不自动重弹且如实指引管理入口或新会话", async (t) => {
  const dir = temp(t, "ux10");
  const ws = await initWs(join(dir, "ws"), "ent-ux10");
  await seedProjectData(ws, "ent-ux10", "p1");

  // (a) Explicit revoke via control -> requestAccess with dialogRunner=approved still does NOT auto-pop.
  const mA = metaSid("sess-after-revoke");
  const sA = makeServer(t, { cwd: ws });
  assert.equal((await callTool(sA.server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, mA)).status, "ok");
  assert.equal(sA.state.dialogInputs.length, 1);
  assert.equal((await sA.server.handleControlCommand({ cmd: "revoke", context: "sess-after-revoke" })).ok, true);
  const afterRevoke = await callToolRaw(sA.server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, mA);
  assertDenied(afterRevoke, "SCOPE_DENIED", "requestAccess after explicit revoke");
  assert.equal(afterRevoke.body.accessOutcome.reason, "auto_prompt_suppressed");
  assert.equal(sA.state.dialogInputs.length, 1, "explicit revoke suppresses automatic native re-prompt");
  assert.match(afterRevoke.body.issues[0].message, /mcp-control/);
  assert.match(afterRevoke.body.issues[0].message, /新会话/);

  // (b) Identity file tamper detected on execution -> grant invalidated -> subsequent requestAccess no auto-pop.
  const mB = metaSid("sess-after-idtamper");
  const sB = makeServer(t, { cwd: ws });
  assert.equal((await callTool(sB.server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, mB)).status, "ok");
  const idPath = join(ws, ".sfde/workspace.json");
  const originalContent = readFileSync(idPath, "utf8");
  t.after(() => { try { writeFileSync(idPath, originalContent); } catch {} });
  const j = JSON.parse(originalContent);
  j.workspaceId = "wsid-tampered-for-ux10";
  writeFileSync(idPath, JSON.stringify(j));

  // Already-covered check must NOT return ok on tampered identity; real execution detects mismatch and invalidates grant.
  const tamperedCall = await callToolRaw(sB.server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, mB);
  assertDenied(tamperedCall, "SCOPE_DENIED", "already-covered check on tampered identity");
  assert.equal(sB.state.dialogInputs.length, 1, "identity anomaly never silently opens a new approval dialog");
  const ckB = sB.server.store.contextKeyForMeta(mB);
  assert.equal(sB.server.store.getActiveGrant(ckB), null, "tampered grant invalidated");

  const afterTamper = await callToolRaw(sB.server, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, mB);
  assertDenied(afterTamper, "SCOPE_DENIED", "requestAccess after identity invalidation");
  assert.equal(afterTamper.body.accessOutcome.reason, "auto_prompt_suppressed");
  assert.equal(sB.state.dialogInputs.length, 1, "identity anomaly suppression holds without dialog");
});

test("UX02-8 一次性初始化未领取令牌不被新申请失效/消费；引用专项批准正交且等待确认不被取代", async (t) => {
  const dir = temp(t, "ux8");
  const ws = await initWs(join(dir, "ws-init-done"), "ent-ux8");
  const wsInit = join(dir, "ws-to-init");
  mkdirSync(wsInit, { recursive: true });
  await seedProjectData(ws, "ent-ux8", "p1");

  const { server, state } = makeServer(t, { cwd: ws });
  state.behavior = () => ({ kind: "approved" });
  const initApprove = await server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: wsInit, enterpriseHint: "ent-ux8", context: "sess-init-keep" });
  assert.equal(initApprove.approved, true, JSON.stringify(initApprove));
  const ckInit = server.store.contextKeyForMeta(metaSid("sess-init-keep"));
  const tokBefore = server.store.getActiveInitApproval(ckInit)!;
  assert.ok(tokBefore);
  const epochBefore = server.store.currentEpoch(ckInit);
  const dialogsBefore = state.dialogInputs.length;

  const rBlocked = await callToolRaw(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, metaSid("sess-init-keep"));
  assertDenied(rBlocked, "SCOPE_DENIED", "request while unclaimed init token pending");
  assert.equal(rBlocked.body.accessOutcome.reason, "init_approval_pending");
  assert.match(rBlocked.body.issues[0].message, /一次性初始化批准/);
  assert.equal(state.dialogInputs.length, dialogsBefore, "no new dialog when init token would be invalidated");
  assert.equal(server.store.currentEpoch(ckInit), epochBefore, "epoch untouched so init token stays valid");
  assert.equal(server.store.getActiveInitApproval(ckInit)?.initApprovalId, tokBefore.initApprovalId, "init token neither consumed nor invalidated");

  const initRun = await callTool(server, "workspace_init", { operationKey: "ux8-init-consume-1" }, metaSid("sess-init-keep"));
  assert.equal(initRun.status, "ok", JSON.stringify(initRun));
  assert.equal(server.store.getActiveInitApproval(ckInit), null);
  const afterInit = await callTool(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, metaSid("sess-init-keep"));
  assert.equal(afterInit.status, "ok", JSON.stringify(afterInit));

  const initApprove2 = await server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: wsInit, enterpriseHint: "ent-ux8", context: "sess-init-inflight" });
  assert.equal(initApprove2.approved, true);
  const ckInf = server.store.contextKeyForMeta(metaSid("sess-init-inflight"));
  const claim = server.store.claimInitApproval(ckInf);
  assert.ok(claim);
  const rInf = await callTool(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, metaSid("sess-init-inflight"));
  assert.equal(rInf.status, "ok");
  assert.equal(server.store.isInitExecutionValid(claim.initApprovalId), true, "in-flight claimed init execution still valid");
  server.store.releaseInitExecution(claim.initApprovalId);

  const lookups: any[] = [];
  const provider = {
    providerId: "synth-ref-ux02",
    inspect: (q: any) => {
      lookups.push(q);
      return { entryRef: q.entryRef, owner: "synthetic-owner", version: "v3", enterpriseRef: q.enterpriseRef, projectScope: q.projectScope, limitations: ["synthetic"], status: "active" };
    },
  };
  const { server: sr, state: sref } = makeServer(t, { cwd: ws });
  sr.openReferenceCapability(provider);
  assert.equal((await listTools(sr)).length, 15, "12+3 tools when reference capability open");

  const mref = metaSid("sess-ref-ux");
  assert.equal((await callTool(sr, "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, mref)).status, "ok");
  assertDenied(await callToolRaw(sr, "reference_inspect", { ref: "ref://asset/1", purpose: "核对引用" }, mref), "SCOPE_DENIED", "workspace grant never grants reference");
  assert.equal(lookups.length, 0);

  const refGate = deferred<any>();
  let refEntered!: () => void;
  const refEnteredP = new Promise<void>((r) => { refEntered = r; });
  sref.behavior = (input: any) => {
    if (input.preset === "reference_inspect") { refEntered(); return refGate.promise; }
    return { kind: "approved" };
  };
  const refApproveP = sr.handleControlCommand({
    cmd: "approve", referenceTarget: "ref://asset/1", purpose: "核对引用", projectScope: "p1", enterpriseHint: "ent-ux8", context: "sess-ref-ux",
  });
  await refEnteredP;
  const wsDuringRef = await callToolRaw(sr, "workspace_inspect", { requestAccess: "project_write", projectScope: "p2" }, mref);
  assertDenied(wsDuringRef, "SCOPE_DENIED", "workspace request during pending reference confirmation");
  assert.equal(wsDuringRef.body.accessOutcome.reason, "reference_confirmation_pending");
  refGate.resolve({ kind: "approved" });
  const refApproved = await refApproveP;
  assert.equal(refApproved.approved, true, JSON.stringify(refApproved));

  const wOtherProj = await callTool(sr, "workspace_inspect", { requestAccess: "project_write", projectScope: "p2" }, mref);
  assert.equal(wOtherProj.status, "ok");
  assert.equal(wOtherProj.accessOutcome.projectScope, "p2");
  const refOk = await callTool(sr, "reference_inspect", { ref: "ref://asset/1", purpose: "核对引用" }, mref);
  assert.equal(refOk.status, "ok", JSON.stringify(refOk));
  assert.equal(lookups.length, 1, "workspace switch to p2 never touched reference approval for p1");
  sr.closeReferenceCapability();
  assert.equal((await listTools(sr)).length, 12);
});

test("UX02-9 既有入口（mcp-control approve/switch/revoke/status 与 {} inspect、普通 CLI）不受损", async (t) => {
  const dir = temp(t, "ux9");
  const ws = await initWs(join(dir, "ws"), "ent-ux9");
  await seedProjectData(ws, "ent-ux9", "p1");
  const { server } = makeServer(t, { cwd: ws });
  const meta = metaSid("sess-control-orig");

  const ap = await server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: ws, context: "sess-control-orig" });
  assert.equal(ap.approved, true);
  const st = await server.handleControlCommand({ cmd: "status", context: "sess-control-orig" });
  assert.equal(st.status.preset, "project_write");
  assert.equal(st.status.projectScope, "p1");
  assert.equal((await callTool(server, "task_find", { projectScope: "p1", query: "" }, meta)).status, "ok");
  const ins = await callTool(server, "workspace_inspect", {}, meta);
  assert.equal(ins.status, "ok");
  assert.equal(ins.authorization.preset, "project_write");

  const badSw = await server.handleControlCommand({ cmd: "switch", preset: "init", projectScope: "p1", candidateRoot: ws, context: "sess-control-orig" });
  assert.equal(badSw.ok, false);
  assert.equal(badSw.code, "INVALID_SWITCH_PRESET");
  assert.equal((await server.handleControlCommand({ cmd: "revoke", context: "sess-control-orig" })).ok, true);
  assertDenied(await callToolRaw(server, "task_find", { projectScope: "p1", query: "" }, meta), "SCOPE_DENIED");

  const cli = spawnSync(process.execPath, [join(pkgRoot, "tools/sfde.mjs"), "task", "find", "--json", "--input", "-"], {
    input: JSON.stringify({ contractVersion: 1, requestId: "cli-ux9", input: { projectScope: "p1", query: "" } }), encoding: "utf8", cwd: ws,
  });
  assert.equal(cli.status, 3);
  assert.equal(JSON.parse(cli.stdout).issues[0].code, "SCOPE_DENIED");
});

test("UX02-11 S10 Skill 与 USER-GUIDE 同步入包、通过校验并覆盖宿主许可/会话范围/防重弹说明", () => {
  const srcGuide = readFileSync(join(repoRoot, "adapters/qoder/USER-GUIDE-MCP.md"), "utf8");
  const pkgGuide = readFileSync(join(pkgRoot, "adapters/qoder/USER-GUIDE-MCP.md"), "utf8");
  assert.equal(pkgGuide, srcGuide);
  const srcS10 = readFileSync(join(repoRoot, "skills/sfde-workspace/SKILL.md"), "utf8");
  const pkgS10 = readFileSync(join(pkgRoot, "skills/sfde-workspace/SKILL.md"), "utf8");
  assert.equal(pkgS10, srcS10);

  for (const req of [
    "--allowed-tools mcp__sfde-workspace__workspace_inspect",
    "Qoder CN CLI 1.2.9 default",
    "task_find",
    "requestAccess",
    "history_read",
    "project_write",
    "不透传给 C04",
    "选择其他目录",
    "auto_prompt_suppressed",
    "cooldown_active",
    "init_approval_pending",
    "YOLO",
    "不写入磁盘",
    "不自动写宿主设置",
  ]) assert.ok(pkgGuide.includes(req), `USER-GUIDE missing: ${req}`);

  for (const req of [
    "`requestAccess`",
    "`history_read`",
    "`project_write`",
    "不串行逐档申请",
    "不探测",
    "auto_prompt_suppressed",
    "cooldown_active",
    "--allowed-tools",
    "YOLO",
    "不自动写宿主设置",
    "权限判断与控制入口分工",
    "sendControlRequest",
  ]) assert.ok(pkgS10.includes(req), `S10 missing: ${req}`);

  return import(pkgUrl("tools/lib/references/skills.mjs")).then(({ validateSkillsInPaths }) => {
    const sk = validateSkillsInPaths([join(pkgRoot, "skills/sfde-workspace/SKILL.md")], { existingNames: new Set(["sfde-dev-test"]), packageRoot: pkgRoot });
    assert.equal(sk.ok, true, JSON.stringify(sk.errors));
  });
});

test("UX02-12 真实 main stdin/stdout：P1/P2 等待期重叠立即拒绝且无延迟弹窗，P1/P1 共享一框，拒绝不误报旧权", async (t) => {
  const dir = temp(t, "ux12");
  const ws = await initWs(join(dir, "ws"), "ent-ux12");
  await seedProjectData(ws, "ent-ux12", "p1");

  // Test-process-only override on the packed module: main() constructs its own server and calls
  // startControlServer(); replace only that method to install the existing dialog stub, with no
  // socket and no production backdoor. Dialog decisions arrive over child fd 4 from this test.
  const childScript = `
import { createInterface } from "node:readline";
import { createReadStream } from "node:fs";
import { WorkspaceMcpServer, main } from ${JSON.stringify(pkgUrl("tools/lib/mcp/server.mjs"))};
const decisions = [];
const waiters = [];
const ctrl = createInterface({ input: createReadStream(null, { fd: 4, autoClose: false }), crlfDelay: Infinity });
ctrl.on("line", (line) => {
  if (!line.trim()) return;
  const d = JSON.parse(line);
  const w = waiters.shift();
  if (w) w(d); else decisions.push(d);
});
let dialogCount = 0;
WorkspaceMcpServer.prototype.startControlServer = async function () {
  this.dialogRunner = (input) => new Promise((resolve) => {
    dialogCount += 1;
    process.stderr.write("@@DIALOG@@" + JSON.stringify({ n: dialogCount, preset: input.preset, projectScope: input.projectScope }) + "\\n");
    if (decisions.length) resolve(decisions.shift());
    else waiters.push(resolve);
  });
};
await main();
`;

  const startMainChild = () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
      cwd: ws,
      stdio: ["pipe", "pipe", "pipe", "ignore", "pipe"],
    });
    const dialogs: any[] = [];
    let stdoutBuf = "";
    let stderrBuf = "";
    let stderrAll = "";
    let exited = false;
    const pending = new Map<string, { resolve: (v: any) => void; timer: any }>();
    const exitPromise = new Promise<number>((res) => child.once("exit", (code) => { exited = true; res(code ?? -1); }));
    child.stdout.on("data", (d) => {
      stdoutBuf += d.toString("utf8");
      let idx = -1;
      while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line.trim()) continue;
        try {
          const m = JSON.parse(line);
          const p = pending.get(String(m.id));
          if (p) { pending.delete(String(m.id)); clearTimeout(p.timer); p.resolve(m); }
        } catch {}
      }
    });
    child.stderr.on("data", (d) => {
      const s = d.toString("utf8");
      stderrAll += s;
      stderrBuf += s;
      let idx = -1;
      while ((idx = stderrBuf.indexOf("\n")) >= 0) {
        const line = stderrBuf.slice(0, idx);
        stderrBuf = stderrBuf.slice(idx + 1);
        if (line.startsWith("@@DIALOG@@")) dialogs.push(JSON.parse(line.slice("@@DIALOG@@".length)));
      }
    });
    const rpc = (id: string, name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`rpc ${id} timeout; stderr=${stderrAll}`));
        }, 15_000);
        pending.set(id, { resolve, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } })}\n`);
      });
    const waitFor = async (cond: () => boolean, label: string) => {
      const until = Date.now() + 10_000;
      while (!cond()) {
        if (exited) throw new Error(`child exited while waiting ${label}; stderr=${stderrAll}`);
        if (Date.now() > until) throw new Error(`timeout waiting ${label}; stderr=${stderrAll}`);
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const decide = (d: Record<string, unknown>) => (child.stdio[4] as any).write(`${JSON.stringify(d)}\n`);
    const close = async () => {
      try { (child.stdio[4] as any).end(); } catch {}
      try { child.stdin.end(); } catch {}
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 3_000))]);
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
      if (child.exitCode === null) { try { child.kill("SIGKILL"); } catch {} }
    };
    return { dialogs, rpc, waitFor, decide, close };
  };

  // Case 1: P1/project_write dialog is open when P2/project_write arrives on stdin in the same context.
  const c1 = startMainChild();
  t.after(async () => { await c1.close(); });
  const m1 = metaSid("sess-stdio-p12");
  let p1Settled = false;
  const p1 = c1.rpc("req-p1", "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, m1);
  void p1.then(() => { p1Settled = true; });
  await c1.waitFor(() => c1.dialogs.length === 1, "first P1 dialog open");
  const p2 = c1.rpc("req-p2", "workspace_inspect", { requestAccess: "project_write", projectScope: "p2" }, m1);
  const r2Raw = await p2;
  assert.equal(r2Raw.id, "req-p2");
  assert.equal(p1Settled, false, "P2 must resolve at arrival while P1 dialog is still open");
  const r2 = JSON.parse(r2Raw.result.content[0].text);
  assert.equal(r2Raw.result.isError, true);
  assert.equal(r2.issues[0].code, "SCOPE_DENIED");
  assert.equal(r2.accessOutcome.reason, "request_in_flight");
  assert.equal(r2.accessOutcome.granted, false);
  assert.equal(r2.authorization.granted, false);
  assert.equal(c1.dialogs.length, 1, "P2 during P1 wait opens no second dialog");

  c1.decide({ kind: "approved" });
  const r1Raw = await p1;
  assert.equal(r1Raw.id, "req-p1");
  const r1 = JSON.parse(r1Raw.result.content[0].text);
  assert.equal(r1.status, "ok", JSON.stringify(r1));
  assert.equal(r1.accessOutcome.granted, true);
  assert.equal(r1.accessOutcome.projectScope, "p1");

  // P2 was never granted a delayed dialog or project rights; P1 works, business tools do not pop.
  const findP1 = JSON.parse((await c1.rpc("find-p1", "task_find", { projectScope: "p1", query: "" }, m1)).result.content[0].text);
  const findP2 = JSON.parse((await c1.rpc("find-p2", "task_find", { projectScope: "p2", query: "" }, m1)).result.content[0].text);
  assert.equal(findP1.status, "ok");
  assert.equal(findP2.issues[0].code, "SCOPE_DENIED");
  assert.equal(c1.dialogs.length, 1);

  // Later non-overlapping expansion to P2 is denied by the dialog stub: P1 old grant is not claimed as P2 success.
  const expandP2 = c1.rpc("req-p2-later", "workspace_inspect", { requestAccess: "project_write", projectScope: "p2" }, m1);
  await c1.waitFor(() => c1.dialogs.length === 2, "later non-overlapping P2 expansion dialog");
  c1.decide({ kind: "denied", detail: "user_canceled_dialog" });
  const rLater = JSON.parse((await expandP2).result.content[0].text);
  assert.equal(rLater.accessOutcome.granted, false);
  assert.equal(rLater.authorization.granted, false);
  assert.equal(rLater.accessOutcome.currentGrant.projectScope, "p1");
  assert.match(rLater.issues[0].message, /未获同意/);
  assert.doesNotMatch(rLater.issues[0].message, /用户在原生确认框拒绝了/);
  const findP2After = JSON.parse((await c1.rpc("find-p2-after", "task_find", { projectScope: "p2", query: "" }, m1)).result.content[0].text);
  assert.equal(findP2After.issues[0].code, "SCOPE_DENIED");
  assert.equal(c1.dialogs.length, 2);
  await c1.close();

  // Case 2: same context P1/P1 arriving during the first dialog share exactly one dialog and both IDs succeed.
  const c2 = startMainChild();
  t.after(async () => { await c2.close(); });
  const m2 = metaSid("sess-stdio-p11");
  let aSettled = false;
  const pa = c2.rpc("req-a", "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, m2);
  void pa.then(() => { aSettled = true; });
  await c2.waitFor(() => c2.dialogs.length === 1, "P1 first dialog open");
  const pb = c2.rpc("req-b", "workspace_inspect", { requestAccess: "project_write", projectScope: "p1" }, m2);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(aSettled, false, "first P1 still waiting for its dialog");
  assert.equal(c2.dialogs.length, 1, "second P1 shares in-flight dialog, no second popup");
  c2.decide({ kind: "approved" });
  const [ra, rb] = await Promise.all([pa, pb]);
  assert.equal(ra.id, "req-a");
  assert.equal(rb.id, "req-b");
  for (const raw of [ra, rb]) {
    const b = JSON.parse(raw.result.content[0].text);
    assert.equal(b.status, "ok", JSON.stringify(b));
    assert.equal(b.accessOutcome.granted, true);
    assert.equal(b.accessOutcome.preset, "project_write");
    assert.equal(b.accessOutcome.projectScope, "p1");
  }
  assert.equal(c2.dialogs.length, 1, "P1/P1 total dialogs == 1 after both responses");
  await c2.close();
});

test("UX02-13 R2 面向用户提示与指南口径：申请路径、不自动重试、{} 撤销字段、-128 与 permissions.allow 说明", async (t) => {
  const dir = temp(t, "ux13");
  const ws = await initWs(join(dir, "ws"), "ent-ux13");
  const { server, state } = makeServer(t, { cwd: ws });
  const meta = metaSid("sess-r2-hints");

  const tools = await listTools(server);
  const taskFindDesc = tools.find((x: any) => x.name === "task_find")!.description;
  assert.match(taskFindDesc, /workspace_inspect/);
  assert.match(taskFindDesc, /拒绝或未获确认后不自动重试/);
  assert.match(taskFindDesc, /mcp-control 仅为管理\/应急入口/);
  assert.doesNotMatch(taskFindDesc, /mcp-control approve/);

  const noGrant = await callToolRaw(server, "task_find", { projectScope: "p1", query: "" }, meta);
  assertDenied(noGrant, "SCOPE_DENIED", "task_find without grant");
  assert.match(noGrant.body.issues[0].message, /workspace_inspect/);
  assert.match(noGrant.body.issues[0].message, /history_read/);
  assert.match(noGrant.body.issues[0].message, /不自动重试/);
  assert.equal(state.dialogInputs.length, 0, "task_find never pops its own S-FDE dialog");

  assert.equal((await callTool(server, "workspace_inspect", {}, meta)).status, "ok");
  const inspectOnlyFind = await callToolRaw(server, "task_find", { projectScope: "p1", query: "" }, meta);
  assertDenied(inspectOnlyFind, "SCOPE_DENIED", "task_find under inspect_only");
  assert.match(inspectOnlyFind.body.issues[0].message, /requestAccess:"history_read"/);
  assert.match(inspectOnlyFind.body.issues[0].message, /不自动重试/);
  assert.doesNotMatch(inspectOnlyFind.body.issues[0].message, /mcp-control approve/);

  assert.equal((await callTool(server, "workspace_inspect", { requestAccess: "history_read", projectScope: "p1" }, meta)).status, "ok");
  const dialogsBeforeWrite = state.dialogInputs.length;
  const writeDenied = await callToolRaw(server, "task_register", { projectScope: "p1", taskKey: "t-r2", purpose: "p", sourceRef: "s", operationKey: "op-r2-hint-1" }, meta);
  assertDenied(writeDenied, "SCOPE_DENIED", "task_register under history_read");
  assert.match(writeDenied.body.issues[0].message, /requestAccess:"project_write"/);
  assert.match(writeDenied.body.issues[0].message, /初始化仍须逐次单独批准/);
  assert.match(writeDenied.body.issues[0].message, /不自动重试/);
  assert.doesNotMatch(writeDenied.body.issues[0].message, /mcp-control approve/);
  assert.equal(state.dialogInputs.length, dialogsBeforeWrite);

  await server.handleControlCommand({ cmd: "revoke", context: "sess-r2-hints" });
  const afterRevokeDefault = await callToolRaw(server, "workspace_inspect", {}, meta);
  assertDenied(afterRevokeDefault, "SCOPE_DENIED", "{} after revoke");
  assert.equal(afterRevokeDefault.body.accessOutcome, undefined, "{} after revoke has no accessOutcome field");

  const guide = readFileSync(join(pkgRoot, "adapters/qoder/USER-GUIDE-MCP.md"), "utf8");
  assert.ok(guide.includes("mcp-control.mjs`（见 **2.3**）"), "management link points to 2.3");
  assert.ok(guide.includes('"mcp__sfde-workspace__workspace_inspect"') && guide.includes('"mcp__sfde-workspace__task_find"'));
  assert.ok(guide.includes("permissions.allow") && guide.includes("保留其它已有设置") && guide.includes("撤回方法"));
  assert.ok(guide.includes("-128") && guide.includes("不返回 `accessOutcome` 字段"));
});
