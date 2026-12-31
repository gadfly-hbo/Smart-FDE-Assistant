import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "../..");
const pkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
if (!existsSync(join(pkgRoot, ".mcp.json"))) {
  execFileSync(process.execPath, [join(repoRoot, "scripts/pack-minimal.mjs")], { stdio: "pipe" });
}
const pkgUrl = (rel: string) => pathToFileURL(join(pkgRoot, rel)).href;
const { WorkspaceMcpServer } = await import(pkgUrl("tools/lib/mcp/server.mjs"));
const { HostBindingBroker, requiredActionForOperation } = await import(pkgUrl("tools/lib/core/binding.mjs"));
const { runCliRequest } = await import(pkgUrl("tools/lib/core/contract.mjs"));
const { createDefaultRegistry } = await import(pkgUrl("tools/lib/operations/c04-ops.mjs"));
const { main: controlMain } = await import(pkgUrl("tools/mcp-control.mjs"));
const { sendControlRequest } = await import(pkgUrl("tools/mcp-control.mjs"));

async function initWorkspaceFixture(root: string, enterpriseRef: string, init = true) {
  mkdirSync(root, { recursive: true });
  if (!init) return;
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const ref = broker.addBinding({ host: "qoder", sessionId: "fixture", projectScope: "p1", allowedRoots: [realpathSync(root)], actions: ["workspace.write"], expiresAt: Date.now() + 60_000, enterpriseRef });
  const out = await runCliRequest({
    registry: createDefaultRegistry(pkgRoot), argv: ["workspace", "init"], packageRoot: pkgRoot,
    rawInput: JSON.stringify({ contractVersion: 1, requestId: `fi-${Date.now()}-${Math.random()}`, operationKey: `op-${Math.random()}`, bindingRef: ref, input: { layoutVersion: 1 } }),
    bindingResolver: broker.createOperationResolver(requiredActionForOperation), hostContext: { baseDir: root, allowedRoots: [root] },
  });
  broker.revoke(ref);
  assert.equal(out.response.status, "ok");
}

function deferred<T = any>() {
  let resolve!: (v: T) => void, reject!: (e: any) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function tempDir(t: any) {
  const d = mkdtempSync(join(tmpdir(), "sfde-fix-test-"));
  t.after(() => { try { rmSync(d, { recursive: true, force: true }); } catch {} });
  return d;
}

async function callInspect(server: any, meta?: Record<string, unknown>, args: Record<string, unknown> = {}) {
  const r = await server.handleMessage({
    jsonrpc: "2.0", id: `r-${Math.random().toString(36).slice(2, 8)}`, method: "tools/call",
    params: { name: "workspace_inspect", arguments: args, ...(meta ? { _meta: meta } : {}) },
  });
  return { mcp: r, body: JSON.parse(r.result.content[0].text) };
}

// Replace a workspace's .sfde directory with another legitimate workspace's .sfde (different workspaceId possible)
async function replaceSfdeDir(targetRoot: string, donorRoot: string) {
  const targetSfde = join(realpathSync(targetRoot), ".sfde");
  const backup = join(dirnameOf(targetSfde), `.sfde-replaced-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  // Move old out of root so replacement is a genuine replacement
  execFileSync("/bin/mv", [targetSfde, backup]);
  execFileSync("/bin/cp", ["-R", join(realpathSync(donorRoot), ".sfde"), targetSfde]);
  execFileSync("/bin/rm", ["-rf", backup]);
}
function dirnameOf(p: string) { return p.slice(0, p.lastIndexOf("/")); }

test("R01-1 撤销在途对话框之前已成功返回，旧同意回调不得复活授权（PMA 复现 1）", async (t) => {
  const tmp = tempDir(t);
  const wsA = join(tmp, "ws-A"); await initWorkspaceFixture(wsA, "ent-synthetic-A");
  const d1 = deferred(); const entered = deferred();
  let c04Count = 0;
  const baseReg = createDefaultRegistry(pkgRoot);
  const reg = { ...baseReg, getByCli(g: string, a: string) { const op = baseReg.getByCli(g, a); if (g === "workspace" && a === "inspect" && op?.handler) return { ...op, handler: async (ctx: any) => { c04Count += 1; return op.handler(ctx); } }; return op; }, list: () => baseReg.list(), capabilities: () => baseReg.capabilities() };
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsA), registry: reg,
    dialogRunner: () => { entered.resolve(true); return d1.promise; },
  });
  const pLazy = callInspect(server);
  await entered.promise;
  const rev = await server.handleControlCommand({ cmd: "revoke" });
  assert.equal(rev.ok, true);
  assert.equal(rev.revoked, true);

  d1.resolve({ kind: "approved" });
  const lateRes = await pLazy;
  assert.equal(lateRes.body.status, "blocked");
  assert.equal(lateRes.body.issues[0].code, "SCOPE_DENIED");
  assert.equal(lateRes.body.exitCode, 3);
  assert.equal(lateRes.body.data, null);
  assert.equal(lateRes.body.authorization.granted, false, "denied response must not imply active permission");
  assert.equal(server.store.getActiveGrant(server.store.processKey()), null);

  // Subsequent model calls remain denied without resurrecting old approval
  const after = await callInspect(server);
  assert.equal(after.body.status, "blocked");
  assert.equal(after.body.issues[0].code, "SCOPE_DENIED");
  assert.equal(c04Count, 0, "C04 never executed after revoke");
});

test("R01-2 A 请求等待期间 B 已完成批准切换，迟到的 A 同意/拒绝/超时/异常均不得覆盖或伤害 B（PMA 复现 2）", async (t) => {
  const tmp = tempDir(t);
  const wsA = join(tmp, "ws-A"), wsB = join(tmp, "ws-B");
  await initWorkspaceFixture(wsA, "ent-synthetic-A");
  await initWorkspaceFixture(wsB, "ent-synthetic-B");

  for (const lateMode of ["approved", "denied", "timeout", "reject_promise"] as const) {
    const dA = deferred(); const enteredA = deferred();
    let calls = 0;
    const server = new WorkspaceMcpServer({
      packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsA),
      dialogRunner: () => {
        calls += 1;
        if (calls === 1) { enteredA.resolve(true); return dA.promise; }
        return Promise.resolve({ kind: "approved" });
      },
    });
    const ctx = server.store.processKey();
    const pA = callInspect(server); // lazy A in-flight (registered on contextKey ctx)
    await enteredA.promise;

    const switchB = await server.handleControlCommand({ cmd: "approve", candidateRoot: wsB, context: ctx });
    assert.equal(switchB.approved, true, `control B must succeed while A pending (${lateMode})`);
    assert.equal(switchB.status.state, "active");
    assert.equal(switchB.status.enterpriseRef, "ent-synthetic-B");
    assert.equal(switchB.status.allowedRoot, realpathSync(wsB));

    if (lateMode === "reject_promise") dA.reject(new Error("late dialog crash"));
    else dA.resolve({ kind: lateMode });
    const resA = await pA;
    assert.equal(resA.body.status === "ok" ? "unexpected_ok" : resA.body.status, "blocked", `late A outcome ${lateMode} must not execute as A`);

    const cur = server.store.getActiveGrant(ctx);
    assert.ok(cur, "B grant must still exist after late A callback");
    assert.equal(cur.allowedRoots[0], realpathSync(wsB));
    assert.equal(cur.enterpriseRef, "ent-synthetic-B");
    const afterCall = await callInspect(server);
    assert.equal(afterCall.body.status, "ok");
    assert.equal(afterCall.body.data.identityMatch, true, "C04 verified B identity (would fail SCOPE_DENIED if checked A under B enterprise)");
  }
});

test("R01-3 拒绝切换时原有合法有效授权保持正常可用；上下文结束时在途请求不复活", async (t) => {
  const tmp = tempDir(t);
  const wsA = join(tmp, "ws-A"), wsB = join(tmp, "ws-B");
  await initWorkspaceFixture(wsA, "ent-synthetic-A");
  await initWorkspaceFixture(wsB, "ent-synthetic-B");
  let mode = "approved";
  const d1 = deferred(); const entered = deferred();
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsA),
    dialogRunner: () => mode === "manual" ? (entered.resolve(true), d1.promise) : Promise.resolve({ kind: mode }),
  });
  assert.equal((await callInspect(server)).body.status, "ok");

  mode = "denied";
  const swFail = await server.handleControlCommand({ cmd: "switch", candidateRoot: wsB });
  assert.equal(swFail.approved, false);
  const stillA = await callInspect(server);
  assert.equal(stillA.body.status, "ok", "rejected switch preserves existing valid A authorization");
  assert.equal(server.store.getActiveGrant(server.store.processKey()).allowedRoots[0], realpathSync(wsA));

  // Context end (server.stop) while an explicit in-flight request is waiting
  const s2 = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsB),
    dialogRunner: () => { entered.resolve(true); return d1.promise; },
  });
  mode = "manual";
  const pPend = s2.handleControlCommand({ cmd: "approve", candidateRoot: realpathSync(wsB) });
  await entered.promise;
  s2.stop();
  d1.resolve({ kind: "approved" });
  const afterStop = await pPend;
  assert.equal(afterStop.approved, false);
  assert.equal(s2.store.getActiveGrant(s2.store.processKey()), null);
});

test("R01-4 原 E14 迟到业务结果拦截无回归（切换而非仅撤销场景也拦截）", async (t) => {
  const tmp = tempDir(t);
  const wsA = join(tmp, "ws-A"), wsB = join(tmp, "ws-B");
  await initWorkspaceFixture(wsA, "ent-synthetic-A");
  await initWorkspaceFixture(wsB, "ent-synthetic-B");
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  let markEntered!: () => void; const entered = new Promise<void>((r) => { markEntered = r; });
  let slow = true;
  const baseReg = createDefaultRegistry(pkgRoot);
  const reg = { ...baseReg, getByCli(g: string, a: string) { const op = baseReg.getByCli(g, a); if (slow && g === "workspace" && a === "inspect" && op?.handler) return { ...op, handler: async (ctx: any) => { markEntered(); await gate; return op.handler(ctx); } }; return op; }, list: () => baseReg.list(), capabilities: () => baseReg.capabilities() };
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsA), registry: reg,
    dialogRunner: () => Promise.resolve({ kind: "approved" }),
  });
  slow = false;
  assert.equal((await callInspect(server)).body.status, "ok");
  slow = true;
  const inflight = callInspect(server);
  await entered;
  // Switch to B while A's C04 is in flight
  const sw = await server.handleControlCommand({ cmd: "approve", candidateRoot: realpathSync(wsB) });
  assert.equal(sw.approved, true);
  release();
  const late = await inflight;
  assert.equal(late.body.status, "blocked");
  assert.equal(late.body.issues[0].code, "SCOPE_DENIED");
  assert.equal(late.body.data, null, "stale A result discarded after switching to B");
  assert.equal((await callInspect(server)).body.status, "ok");
});

test("R02-1 批准前不读取身份文件内容（chmod 000 不可读且拒绝后不产生任何身份读取/C04）", async (t) => {
  const tmp = tempDir(t);
  const wsA = join(tmp, "ws-A"); await initWorkspaceFixture(wsA, "ent-synthetic-A");
  const realA = realpathSync(wsA);
  const idFile = join(realA, ".sfde/workspace.json");
  const contentBefore = readFileSync(idFile, "utf8");
  chmodSync(idFile, 0o000);
  t.after(() => { try { chmodSync(idFile, 0o644); } catch {} });
  let readFailedInDialog = false;
  let sawLabelInDialog = "";
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: realA,
    dialogRunner: async (input: any) => {
      sawLabelInDialog = input.candidateLabel;
      try { readFileSync(idFile, "utf8"); } catch { readFailedInDialog = true; }
      return { kind: "denied" };
    },
  });
  const res = await callInspect(server);
  assert.equal(readFailedInDialog, true, "identity file really is content-unreadable (EACCES) at pre-approval stage");
  assert.equal(sawLabelInDialog, "ws-A", "pre-approval dialog shows directory label, never enterpriseRef from file");
  assert.equal(res.body.status, "blocked");
  assert.equal(res.body.issues[0].code, "SCOPE_DENIED");
  assert.equal(res.body.data, null);
  assert.equal(res.body.authorization.granted, false);
  assert.equal(res.body.authorization.scope, null);
  // Restore permission and verify identity content untouched
  chmodSync(idFile, 0o644);
  assert.equal(readFileSync(idFile, "utf8"), contentBefore, "identity file content unchanged");
});

test("R02-2 同企业同路径不同 workspaceId 替换、企业身份变化、批准等待期替换、未初始化被初始化全部拒绝", async (t) => {
  const tmp = tempDir(t);

  // (a) Same enterprise, same path, different workspaceId legitimate workspace replacement after approval
  const wsA = join(tmp, "a1"), wsTwin = join(tmp, "twin1");
  await initWorkspaceFixture(wsA, "ent-same");
  await initWorkspaceFixture(wsTwin, "ent-same");
  const id1Before = JSON.parse(readFileSync(join(realpathSync(wsA), ".sfde/workspace.json"), "utf8")).workspaceId;
  const idTwin = JSON.parse(readFileSync(join(realpathSync(wsTwin), ".sfde/workspace.json"), "utf8")).workspaceId;
  assert.notEqual(id1Before, idTwin, "distinct workspaceId fixtures");
  let approveCalls = 0;
  const sA = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsA), dialogRunner: async () => { approveCalls += 1; return { kind: "approved" }; } });
  assert.equal((await callInspect(sA)).body.status, "ok");
  await replaceSfdeDir(wsA, wsTwin);
  const afterReplace = await callInspect(sA);
  assert.equal(afterReplace.body.status, "blocked");
  assert.equal(afterReplace.body.issues[0].code, "SCOPE_DENIED");
  assert.equal(afterReplace.body.exitCode, 3);
  assert.equal(afterReplace.body.data, null);
  assert.equal(afterReplace.body.authorization.granted, false);
  assert.equal(sA.store.getActiveGrant(sA.store.processKey()), null, "old grant invalidated immediately");
  assert.equal(approveCalls, 1, "identity invalidation does not auto re-prompt loop");
  // Non-leak: response must not contain new twin workspaceId
  assert.equal(afterReplace.mcp.result.content[0].text.includes(idTwin), false);

  // (b) Enterprise identity changes on disk -> denied
  const wsE = join(tmp, "a-ent"); await initWorkspaceFixture(wsE, "ent-1");
  const sE = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsE), dialogRunner: async () => ({ kind: "approved" }) });
  assert.equal((await callInspect(sE)).body.status, "ok");
  const idPathE = join(realpathSync(wsE), ".sfde/workspace.json");
  const rawId = JSON.parse(readFileSync(idPathE, "utf8")); rawId.enterpriseRef = "ent-2";
  writeFileSync(idPathE, JSON.stringify(rawId));
  const afterEnt = await callInspect(sE);
  assert.equal(afterEnt.body.status, "blocked");
  assert.equal(afterEnt.body.issues[0].code, "SCOPE_DENIED");
  assert.equal(afterEnt.body.data, null);

  // (c) Workspace replaced during dialog wait -> new approval rejected before commit
  const wsD = join(tmp, "a-wait"), wsDonor = join(tmp, "donor-wait");
  await initWorkspaceFixture(wsD, "ent-same");
  await initWorkspaceFixture(wsDonor, "ent-same");
  const sD = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsD),
    dialogRunner: async () => { await replaceSfdeDir(wsD, wsDonor); return { kind: "approved" }; },
  });
  const rD = await callInspect(sD);
  assert.equal(rD.body.status, "blocked");
  assert.equal(rD.body.issues[0].code, "SCOPE_DENIED");
  assert.equal(rD.body.data, null);

  // (d) Approved uninitialized empty dir later becomes initialized -> old grant must NOT be inherited
  const wsEmpty = join(tmp, "empty-later"); await initWorkspaceFixture(wsEmpty, "ent-x", false);
  const sE2 = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsEmpty), dialogRunner: async () => ({ kind: "approved" }) });
  const beforeInit = await callInspect(sE2);
  assert.equal(beforeInit.body.status, "ok");
  assert.equal(beforeInit.body.data.initialized, false);
  await initWorkspaceFixture(wsEmpty, "ent-late-enterprise");
  const afterInit = await callInspect(sE2);
  assert.equal(afterInit.body.status, "blocked");
  assert.equal(afterInit.body.issues[0].code, "SCOPE_DENIED");
  assert.equal(afterInit.body.data, null);
  assert.equal(sE2.store.getActiveGrant(sE2.store.processKey()), null);

  // (e) Normal approve of initialized workspace binds exact enterpriseRef and workspaceId and works repeatedly
  const wsOk = join(tmp, "normal-ok"); await initWorkspaceFixture(wsOk, "ent-ok");
  const sOk = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsOk), dialogRunner: async () => ({ kind: "approved" }) });
  assert.equal((await callInspect(sOk)).body.status, "ok");
  assert.equal((await callInspect(sOk)).body.status, "ok");
  const stOk = sOk.store.getActiveGrant(sOk.store.processKey());
  assert.equal(stOk.enterpriseRef, "ent-ok");
  assert.ok(typeof stOk.workspaceId === "string" && stOk.workspaceId.length > 0);
  assert.equal(stOk.identityInitialized, true);
});

test("R03-1 多上下文业务与控制统一目标：查询一致、多上下文未指定 --context 时 approve 拒绝、按目标批准/撤销", async (t) => {
  const tmp = tempDir(t);
  const wsA = join(tmp, "ctx-A"), wsB = join(tmp, "ctx-B");
  await initWorkspaceFixture(wsA, "ent-ctx-A");
  await initWorkspaceFixture(wsB, "ent-ctx-B");
  const metaA = { "com.qoder/turnContext.sessionId": "ctxA" };
  const metaB = { "com.qoder/turnContext.sessionId": "ctxB" };
  let dialogCount = 0;
  let allowDialog = true;
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsA),
    dialogRunner: async () => { dialogCount += 1; return { kind: allowDialog ? "approved" : "denied" }; },
  });

  // Approve A on explicit context ctxA
  const apA = await server.handleControlCommand({ cmd: "approve", context: "ctxA", candidateRoot: wsA });
  assert.equal(apA.approved, true);
  assert.equal(apA.status.contextKey, "sid:ctxA");
  assert.equal((await callInspect(server, metaA)).body.status, "ok");
  // ctxB not approved -> dialogRunner returns denied on lazy prompt -> blocked
  allowDialog = false;
  assert.equal((await callInspect(server, metaB)).body.status, "blocked");
  allowDialog = true;

  // Status without --context: ambiguous true, lists both contexts with per-context accurate state
  const stAll = await server.handleControlCommand({ cmd: "status" });
  assert.equal(stAll.ok, true);
  assert.equal(stAll.ambiguous, true);
  assert.equal(stAll.contexts.length, 2);
  const sAItem = stAll.contexts.find((c: any) => c.contextKey === "sid:ctxA");
  assert.equal(sAItem.state, "active");
  assert.equal(sAItem.allowedRoot, realpathSync(wsA));

  // Approve without context while multiple contexts exist: REFUSED, no dialog shown, A unchanged
  const dcBefore = dialogCount;
  const ambigApprove = await server.handleControlCommand({ cmd: "approve", candidateRoot: wsB });
  assert.equal(ambigApprove.ok, false);
  assert.equal(ambigApprove.approved, false);
  assert.equal(ambigApprove.code, "CONTEXT_REQUIRED");
  assert.equal(dialogCount, dcBefore, "ambiguous approve must not trigger dialog on arbitrary context");

  // Targeted approve on ctxB to workspace B -> business metaB matches and metaA still independent
  const apB = await server.handleControlCommand({ cmd: "approve", context: "ctxB", candidateRoot: wsB });
  assert.equal(apB.approved, true);
  assert.equal(apB.status.contextKey, "sid:ctxB");
  assert.equal(apB.status.allowedRoot, realpathSync(wsB));
  assert.equal((await callInspect(server, metaB)).body.status, "ok");
  assert.equal((await callInspect(server, metaA)).body.status, "ok");
  const stCtxB = await server.handleControlCommand({ cmd: "status", context: "ctxB" });
  assert.equal(stCtxB.status.allowedRoot, realpathSync(wsB), "control status matches actual business grant for ctxB");

  // Targeted revoke ctxA only -> business metaA denied, metaB still ok
  const revA = await server.handleControlCommand({ cmd: "revoke", context: "ctxA" });
  assert.equal(revA.ok, true);
  assert.equal(revA.revoked, true);
  assert.equal((await callInspect(server, metaA)).body.status, "blocked");
  assert.equal((await callInspect(server, metaB)).body.status, "ok");

  // Revoke all without context -> both denied and verified
  const revAll = await server.handleControlCommand({ cmd: "revoke" });
  assert.equal(revAll.revoked, true);
  assert.equal(revAll.revokedScope, "all_contexts_in_instance");
  assert.equal((await callInspect(server, metaB)).body.status, "blocked");
});

async function runCliAsync(args: string[], ctrlDir?: string) {
  return new Promise((res: any) => {
    const cli = join(pkgRoot, "tools/mcp-control.mjs");
    const fullArgs = ctrlDir ? [...args, "--control-dir", ctrlDir] : args;
    const child = spawn(process.execPath, [cli, ...fullArgs], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("close", (code) => {
      let json = null;
      try { json = JSON.parse(out.trim()); } catch {}
      res({ code, stdout: out, stderr: err, json });
    });
  });
}

test("R03-2 CLI 对服务失败、连接失败、超时、多实例部分失败均如实输出且不退出 0", async (t) => {
  const tmp = tempDir(t);
  const ctrlDir = join(tmp, "ctl");
  const wsA = join(tmp, "ws-A"); await initWorkspaceFixture(wsA, "ent-synthetic-A");
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: true, controlDir: ctrlDir, cwd: realpathSync(wsA),
    dialogRunner: async () => ({ kind: "approved" }),
  });
  t.after(() => { server.stop(); });

  // Authorize once via control entry (target context deterministic)
  await server.startControlServer();
  const ap = await server.handleControlCommand({ cmd: "approve", candidateRoot: wsA });
  assert.equal(ap.approved, true);

  // (1) Service returns revoke failure (controlled fault injection on verifyRevoked)
  const origVerify = server.store.verifyRevoked.bind(server.store);
  server.store.verifyRevoked = () => false;
  const revFail = await runCliAsync(["revoke", "--pid", String(server.pid), "--json"], ctrlDir);
  assert.equal(revFail.code, 1);
  assert.equal(revFail.json.ok, false);
  const revFailTextBeforeRestore = await runCliAsync(["revoke", "--pid", String(server.pid)], ctrlDir);
  assert.equal(revFailTextBeforeRestore.code, 1);
  assert.ok(revFailTextBeforeRestore.stdout.includes("撤销未经确认"), revFailTextBeforeRestore.stdout);
  assert.equal(revFailTextBeforeRestore.stdout.includes("全部目标实例的撤销均已确认生效"), false);
  server.store.verifyRevoked = origVerify;
  const brokenToken = `${server.pid}-deadbeef`;

  // Deterministic pure-failure text check: separate ctrlDir with ONLY broken entry
  const badOnlyDir = join(tmp, "bad-only"); mkdirSync(badOnlyDir, { recursive: true });
  writeFileSync(join(badOnlyDir, `${brokenToken}.sock`), "still-not-socket");
  writeFileSync(join(badOnlyDir, `${brokenToken}.json`), JSON.stringify({ pid: process.pid, socketPath: join(badOnlyDir, `${brokenToken}.sock`), cwd: tmp, startedAt: Date.now() }));
  const stBadText = await runCliAsync(["status"], badOnlyDir);
  assert.equal(stBadText.code, 1);
  assert.ok(stBadText.stdout.includes("状态未知"), stBadText.stdout);
  assert.equal(stBadText.stdout.includes("当前无有效只读授权"), false, "must not claim no active authorization on query failure");
  const revBadText = await runCliAsync(["revoke"], badOnlyDir);
  assert.equal(revBadText.code, 1);
  assert.ok(revBadText.stdout.includes("撤销未经确认"), revBadText.stdout);
  assert.ok(revBadText.stdout.includes("部分实例") || revBadText.stdout.includes("没有任何实例确认撤销成功"));
  assert.equal(revBadText.stdout.includes("全部目标实例的撤销均已确认生效"), false);
  const revBadJson = await runCliAsync(["revoke", "--json"], badOnlyDir);
  assert.equal(revBadJson.code, 1);
  assert.equal(revBadJson.json.ok, false);

  // Partial failure text from a fresh working + broken pair (fresh working server2 for clean deterministic [已确认]+[未确认] text)
  const partDir = join(tmp, "part"); mkdirSync(partDir, { recursive: true });
  const srv2 = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: true, controlDir: partDir, cwd: realpathSync(wsA),
    dialogRunner: async () => ({ kind: "approved" }),
  });
  t.after(() => srv2.stop());
  await srv2.startControlServer();
  writeFileSync(join(partDir, `999999999-deadbeef.sock`), "broken");
  // Cannot use fake dead pid (would be pruned by listAliveInstances). Use second live entry with process.pid distinct token:
  rmSync(join(partDir, `999999999-deadbeef.sock`), { force: true });
  const liveBrokenToken = `${process.pid}-cafebabe`;
  writeFileSync(join(partDir, `${liveBrokenToken}.sock`), "broken");
  writeFileSync(join(partDir, `${liveBrokenToken}.json`), JSON.stringify({ pid: process.pid, socketPath: join(partDir, `${liveBrokenToken}.sock`), cwd: tmp, startedAt: Date.now() }));
  // Ensure srv2 is only other record (srv from earlier is in different dir so not in partDir)
  const srv2Records = readdirSync(partDir).filter((f: string) => f.endsWith(".json"));
  assert.equal(srv2Records.length, 2, `partDir must have exactly 2 instance records, got ${srv2Records}`);
  const partTextFresh = await runCliAsync(["revoke"], partDir);
  assert.equal(partTextFresh.code, 1);
  assert.ok(partTextFresh.stdout.includes("[已确认]"), partTextFresh.stdout);
  assert.ok(partTextFresh.stdout.includes("[未确认]"), partTextFresh.stdout);
  assert.ok(partTextFresh.stdout.includes("部分实例已确认撤销、其余未确认"), partTextFresh.stdout);

  // (3) Timeout of sendControlRequest on silent socket
  const silentSock = join(tmp, "silent.sock");
  const socketsSet = new Set<any>();
  const silentSrv = createNetServer((c) => { socketsSet.add(c); c.on("close", () => socketsSet.delete(c)); });
  await new Promise<void>((r) => silentSrv.listen(silentSock, () => r()));
  t.after(() => { for (const s of socketsSet) s.destroy(); silentSrv.close(); });
  const t0 = Date.now();
  const timeoutRes = await sendControlRequest(silentSock, { cmd: "status" }, 250);
  assert.equal(timeoutRes.transportOk, false);
  assert.equal(timeoutRes.errorKind, "timeout");
  assert.ok(Date.now() - t0 >= 200 && Date.now() - t0 < 2000);

  // (4) Unreachable --pid whose OS process is alive (this test runner) and has no metadata in empty dir
  const emptyDir = join(tmp, "empty-ctl");
  const stLiveUnreach = await runCliAsync(["status", "--pid", String(process.pid)], emptyDir);
  assert.equal(stLiveUnreach.code, 1);
  assert.ok(stLiveUnreach.stdout.includes("状态未知") || stLiveUnreach.stdout.includes("无法确认授权状态"));
  assert.equal(stLiveUnreach.stdout.includes("当前无有效只读授权"), false);
  const revLiveUnreach = await runCliAsync(["revoke", "--pid", String(process.pid), "--json"], emptyDir);
  assert.equal(revLiveUnreach.code, 1);
  assert.equal(revLiveUnreach.json.ok, false);

  // Dead process PID -> truthful process-exit termination message (not vague claim)
  const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"]);
  const deadPid = deadChild.pid!;
  await new Promise<void>((r) => deadChild.on("close", () => r()));
  const revDead = await runCliAsync(["revoke", "--pid", String(deadPid), "--json"], emptyDir);
  assert.equal(revDead.code, 0);
  assert.equal(revDead.json.verifiedByProcessExit, true);
});

test("R03-3 status 与业务可用性一致（磁盘身份变化时 status 也立即反映失效）", async (t) => {
  const tmp = tempDir(t);
  const wsA = join(tmp, "ws-A"); await initWorkspaceFixture(wsA, "ent-A");
  const server = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: realpathSync(wsA), dialogRunner: async () => ({ kind: "approved" }) });
  assert.equal((await callInspect(server)).body.status, "ok");
  const idP = join(realpathSync(wsA), ".sfde/workspace.json");
  const raw = JSON.parse(readFileSync(idP, "utf8")); raw.workspaceId = "wsid-replaced-other";
  writeFileSync(idP, JSON.stringify(raw));
  const st = await server.handleControlCommand({ cmd: "status" });
  assert.notEqual(st.status.state, "active", "status must not claim active authorization after workspaceId replacement");
  assert.equal(st.status.state, "revoked_or_denied");
  assert.equal((await callInspect(server)).body.status, "blocked");
});

test("R04 使用说明安装指引：目录安装已验证、ZIP 先解压（Not a directory 说明）、Desktop ZIP NOT_PROVED、Node 基线与 --context 说明", () => {
  const srcGuide = readFileSync(join(repoRoot, "adapters/qoder/USER-GUIDE-MCP.md"), "utf8");
  const pkgGuide = readFileSync(join(pkgRoot, "adapters/qoder/USER-GUIDE-MCP.md"), "utf8");
  assert.equal(srcGuide, pkgGuide, "packaged guide matches source guide");
  assert.ok(srcGuide.includes(">=24.21.0"));
  assert.ok(srcGuide.includes("plugins install <插件目录>"));
  assert.ok(srcGuide.includes("请先解压") || srcGuide.includes("先解压"));
  assert.ok(srcGuide.includes("Not a directory"));
  assert.ok(srcGuide.includes("NOT_PROVED"));
  assert.ok(srcGuide.includes("批准前") && srcGuide.includes("不读取"));
  assert.ok(srcGuide.includes("--context"));
});

test("R02-1b 文件读取顺序实证：readFileSync 埋点验证身份内容读取发生在用户同意返回之后且拒绝时 0 读取", async (t) => {
  const fsMod = await import("node:fs");
  const modMod = await import("node:module");
  const origRead = fsMod.default.readFileSync;
  const wsR = mkdtempSync(join(tmpdir(), "sfde-ro-order-"));
  t.after(() => { try { fsMod.default.readFileSync = origRead; modMod.syncBuiltinESMExports(); } catch {} try { rmSync(wsR, { recursive: true, force: true }); } catch {} });
  const wsA = join(wsR, "ws-A");
  mkdirSync(wsA, { recursive: true });
  // initialize fixture BEFORE installing read spy so fixture init itself is not counted
  const wsInitReal = await initWorkspaceFixtureForOrder(wsA);
  const events: string[] = [];
  fsMod.default.readFileSync = function (p: any, ...rest: any[]) {
    const s = String(p);
    if (s.endsWith(".sfde/workspace.json") || s.includes("workspace.json")) {
      // Only record target workspace identity reads (ignore unrelated package jsons)
      if (s.startsWith(wsInitReal)) events.push("read_identity_content");
    }
    return (origRead as any).call(this, p, ...rest);
  };
  modMod.syncBuiltinESMExports();
  try {
    let mode = "approved";
    const server = new WorkspaceMcpServer({
      packageRoot: pkgRoot, enableControlSocket: false, cwd: wsInitReal,
      dialogRunner: async (input: any) => { events.push(`dialog_shown:${input.candidateLabel}`); events.push("dialog_return_" + mode); return { kind: mode }; },
    });
    const r1 = await callInspect(server);
    assert.equal(r1.body.status, "ok", JSON.stringify(r1.body));
    const idxDialog = events.indexOf("dialog_return_approved");
    const idxRead = events.indexOf("read_identity_content");
    assert.ok(idxDialog >= 0 && idxRead > idxDialog, `identity content read must happen after dialog approval return: ${JSON.stringify(events)}`);

    // Denial path on fresh context/server: zero identity content read of target workspace
    events.length = 0;
    mode = "denied";
    const server2 = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: wsInitReal, dialogRunner: async () => { events.push("dialog_denied_return"); return { kind: "denied" }; } });
    const r2 = await callInspect(server2);
    assert.equal(r2.body.status, "blocked");
    assert.equal(events.filter((e) => e === "read_identity_content").length, 0, "rejected approval must perform zero identity content reads: " + JSON.stringify(events));
  } finally {
    fsMod.default.readFileSync = origRead;
    modMod.syncBuiltinESMExports();
  }
});

async function initWorkspaceFixtureForOrder(root: string) {
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const ref = broker.addBinding({ host: "qoder", sessionId: "fixture-order", projectScope: "p1", allowedRoots: [realpathSync(root)], actions: ["workspace.write"], expiresAt: Date.now() + 60_000, enterpriseRef: "ent-order-verified" });
  const out = await runCliRequest({
    registry: createDefaultRegistry(pkgRoot), argv: ["workspace", "init"], packageRoot: pkgRoot,
    rawInput: JSON.stringify({ contractVersion: 1, requestId: "ord-init", operationKey: "ord-init-1", bindingRef: ref, input: { layoutVersion: 1 } }),
    bindingResolver: broker.createOperationResolver(requiredActionForOperation), hostContext: { baseDir: root, allowedRoots: [root] },
  });
  broker.revoke(ref);
  assert.equal(out.response.status, "ok");
  return realpathSync(root);
}
