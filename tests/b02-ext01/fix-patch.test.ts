import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { createServer as createNetServer } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "../..");
const pkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
const pkgUrl = (rel: string) => pathToFileURL(join(pkgRoot, rel)).href;
const { WorkspaceMcpServer } = await import(pkgUrl("tools/lib/mcp/server.mjs"));
const { readIdentityBinding } = await import(pkgUrl("tools/lib/approval/native-dialog.mjs"));
const { HostBindingBroker, requiredActionForOperation } = await import(pkgUrl("tools/lib/core/binding.mjs"));
const { runCliRequest } = await import(pkgUrl("tools/lib/core/contract.mjs"));
const { createDefaultRegistry } = await import(pkgUrl("tools/lib/operations/c04-ops.mjs"));

async function initWs(root: string, enterpriseRef: string) {
  mkdirSync(root, { recursive: true });
  const real = realpathSync(root);
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const ref = broker.addBinding({ host: "qoder", sessionId: "fixture", projectScope: "p1", allowedRoots: [real], actions: ["workspace.write"], expiresAt: Date.now() + 60_000, enterpriseRef });
  const out = await runCliRequest({
    registry: createDefaultRegistry(pkgRoot), argv: ["workspace", "init"], packageRoot: pkgRoot,
    rawInput: JSON.stringify({ contractVersion: 1, requestId: `fi-${Math.random()}`, operationKey: `op-${Math.random()}`, bindingRef: ref, input: { layoutVersion: 1 } }),
    bindingResolver: broker.createOperationResolver(requiredActionForOperation), hostContext: { baseDir: real, allowedRoots: [real] },
  });
  broker.revoke(ref);
  assert.equal(out.response.status, "ok");
  return real;
}

function temp(t: any, prefix = "sfde-patch-") {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(d, { recursive: true, force: true }); } catch {} });
  return d;
}

function deferred() {
  let resolve!: (v: any) => void;
  const promise = new Promise<any>((r) => { resolve = r; });
  return { promise, resolve };
}

async function callInspect(server: any, meta?: Record<string, unknown>) {
  const r = await server.handleMessage({ jsonrpc: "2.0", id: `c-${Math.random()}`, method: "tools/call", params: { name: "workspace_inspect", arguments: {}, ...(meta ? { _meta: meta } : {}) } });
  return { mcp: r, body: JSON.parse(r.result.content[0].text) };
}

/** In-place edit preserving inode and updating identity JSON + SQLite meta so C04 itself would accept it. */
function rewriteIdentityInPlace(rootReal: string, newEnterprise: string, newWorkspaceId: string) {
  const idPath = join(rootReal, ".sfde/workspace.json");
  const inoBefore = lstatSync(idPath).ino;
  const raw = JSON.parse(readFileSync(idPath, "utf8"));
  raw.enterpriseRef = newEnterprise;
  raw.workspaceId = newWorkspaceId;
  writeFileSync(idPath, JSON.stringify(raw)); // in-place same inode
  const db = new DatabaseSync(join(rootReal, ".sfde/workspace.sqlite"));
  try {
    db.prepare("UPDATE workspace_meta SET value = ? WHERE key = 'workspace_id'").run(newWorkspaceId);
    db.prepare("UPDATE workspace_meta SET value = ? WHERE key = 'enterprise_ref'").run(newEnterprise);
  } finally { db.close(); }
  assert.equal(lstatSync(idPath).ino, inoBefore, "in-place edit must preserve inode");
}

test("P01 批准等待期同 inode 原位变化（同企业换 workspaceId 与跨企业）拒绝；正常批准及重新批准恢复", async (t) => {
  const tmp = temp(t);
  for (const scenario of ["same_ent_diff_wsid", "diff_ent_diff_wsid"] as const) {
    const wsA = await initWs(join(tmp, `wsA-${scenario}`), "ent-orig");
    const wsDonor = await initWs(join(tmp, `wsD-${scenario}`), scenario === "same_ent_diff_wsid" ? "ent-orig" : "ent-other");
    const donorMeta = readFileSync(join(wsDonor, ".sfde/workspace.json"), "utf8");
    const donorId = JSON.parse(donorMeta).workspaceId;
    let c04Calls = 0;
    const baseReg = createDefaultRegistry(pkgRoot);
    const reg = { ...baseReg, getByCli(g: string, a: string) { const op = baseReg.getByCli(g, a); if (g === "workspace" && a === "inspect" && op?.handler) return { ...op, handler: async (ctx: any) => { c04Calls += 1; return op.handler(ctx); } }; return op; }, list: () => baseReg.list(), capabilities: () => baseReg.capabilities() };
    const server = new WorkspaceMcpServer({
      packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA, registry: reg,
      dialogRunner: async () => {
        rewriteIdentityInPlace(wsA, JSON.parse(readFileSync(join(wsDonor, ".sfde/workspace.json"), "utf8")).enterpriseRef, donorId);
        return { kind: "approved" };
      },
    });
    const r = await callInspect(server);
    assert.equal(r.body.status, "blocked");
    assert.equal(r.body.issues[0].code, "SCOPE_DENIED");
    assert.equal(r.body.exitCode, 3);
    assert.equal(r.body.data, null);
    assert.equal(r.body.authorization.granted, false);
    assert.equal(server.store.getActiveGrant(server.store.processKey()), null, "must not establish grant on changed workspace");
    assert.equal(c04Calls, 0, "C04 never executed on unapproved changed workspace");

    // Recovery: user explicitly re-approves legal target (now stable) -> normal ok
  }
});

test("P01b 原位变化拒绝后用户重新明确批准合法目标恢复正常 + 原空间未变化正常批准", async (t) => {
  const tmp = temp(t);
  const wsA = await initWs(join(tmp, "rec-A"), "ent-A");
  let mutate = true;
  let dialogCalls = 0;
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA,
    dialogRunner: async () => {
      dialogCalls += 1;
      if (mutate) rewriteIdentityInPlace(wsA, "ent-B-changed", "wsid-new-inplace");
      return { kind: "approved" };
    },
  });
  const r1 = await callInspect(server);
  assert.equal(r1.body.status, "blocked");
  assert.equal(r1.body.data, null);
  mutate = false;
  const reApprove = await server.handleControlCommand({ cmd: "approve", candidateRoot: wsA });
  assert.equal(reApprove.approved, true);
  assert.equal((await callInspect(server)).body.status, "ok");
  assert.equal(dialogCalls, 2, "recovery did not require extra unnecessary dialog beyond explicit re-approve");
});

test("P02 .sfde 符号链接重定向在身份内容读取前拒绝，业务检查/状态查询无残留活动授权", async (t) => {
  const tmp = temp(t);
  const wsTarget = await initWs(join(tmp, "target-ws"), "ent-target");
  const wsOther = await initWs(join(tmp, "other-ws"), "ent-other-secret");
  // Replace target .sfde with symlink to other's .sfde
  rmSync(join(wsTarget, ".sfde"), { recursive: true, force: true });
  symlinkSync(join(wsOther, ".sfde"), join(wsTarget, ".sfde"));

  // Direct readIdentityBinding must reject at path boundary BEFORE opening target identity content
  const direct = readIdentityBinding(wsTarget);
  assert.equal(direct.ok, false);
  assert.equal(direct.reason, "path_boundary_denied");
  assert.equal(direct.binding, undefined);

  // Approval flow on symlinked root must not establish grant or read other enterprise into binding
  let sawLabel = "";
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsTarget,
    dialogRunner: async (input: any) => { sawLabel = input.candidateLabel; return { kind: "approved" }; },
  });
  const r = await callInspect(server);
  assert.equal(sawLabel, "target-ws", "pre-approval only directory label shown");
  assert.equal(r.body.status, "blocked");
  assert.equal(r.body.issues[0].code, "SCOPE_DENIED");
  assert.equal(r.body.exitCode, 3);
  assert.equal(r.body.data, null);
  assert.equal(server.store.getActiveGrant(server.store.processKey()), null, "no active grant established on .sfde symlink");

  // Existing active grant after normal approval -> later turn .sfde into symlink -> business + status reject and clear active grant
  const wsClean = await initWs(join(tmp, "clean-later"), "ent-clean");
  const s2 = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: wsClean, dialogRunner: async () => ({ kind: "approved" }) });
  assert.equal((await callInspect(s2)).body.status, "ok");
  rmSync(join(wsClean, ".sfde"), { recursive: true, force: true });
  symlinkSync(join(wsOther, ".sfde"), join(wsClean, ".sfde"));
  const biz = await callInspect(s2);
  assert.equal(biz.body.status, "blocked");
  assert.equal(biz.body.issues[0].code, "SCOPE_DENIED", "must be SCOPE_DENIED with data:null, not active grant + IDENTITY_CONFLICT");
  assert.equal(biz.body.data, null);
  assert.equal(s2.store.getActiveGrant(s2.store.processKey()), null, "old active grant invalidated on boundary failure");
  const st = await s2.handleControlCommand({ cmd: "status" });
  assert.notEqual(st.status.state, "active");
});

test("P03 显式会话撤销/拒绝/身份失效不得继承进程授权（精确复现 PMA 6 步表及关闭矩阵）", async (t) => {
  const tmp = temp(t);
  const wsA = await initWs(join(tmp, "p3-A"), "ent-p3-A");
  const wsB = await initWs(join(tmp, "p3-B"), "ent-p3-B");
  const metaX = { "com.qoder/turnContext.sessionId": "X" };
  const metaY = { "com.qoder/turnContext.sessionId": "Y" };
  let allowDialog = true;
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA,
    dialogRunner: async () => ({ kind: allowDialog ? "approved" : "denied" }),
  });
  const processKey = server.store.processKey();

  // Step 1: Session X gets A grant
  assert.equal((await server.handleControlCommand({ cmd: "approve", context: "X", candidateRoot: wsA })).approved, true);
  assert.equal((await callInspect(server, metaX)).body.status, "ok");

  // Step 2: Explicitly revoke session X
  const rev = await server.handleControlCommand({ cmd: "revoke", context: "X" });
  assert.equal(rev.ok, true);

  // Step 3: Session X calls again -> SCOPE_DENIED
  assert.equal((await callInspect(server, metaX)).body.status, "blocked");

  // Session Y gets its own independent A grant (to verify independence from X revocation & process approval)
  assert.equal((await server.handleControlCommand({ cmd: "approve", context: "Y", candidateRoot: wsA })).approved, true);
  assert.equal((await callInspect(server, metaY)).body.status, "ok");

  // Step 4: Approve workspace B explicitly on process context
  const procApprove = await server.handleControlCommand({ cmd: "approve", context: processKey, candidateRoot: wsB });
  assert.equal(procApprove.approved, true, "process context itself can be approved");

  // Step 5: status for session X must NOT show active
  const stX = await server.handleControlCommand({ cmd: "status", context: "X" });
  assert.equal(stX.status.state, "revoked_or_denied", `X status must be revoked_or_denied, got ${JSON.stringify(stX.status)}`);
  const stY = await server.handleControlCommand({ cmd: "status", context: "Y" });
  assert.equal(stY.status.state, "active");
  assert.equal(stY.status.allowedRoot, wsA, "independent session Y unaffected by X revoke or process B approval");

  // Step 6: Session X calls again -> blocked / granted:false (NOT ok)
  const xCall = await callInspect(server, metaX);
  assert.equal(xCall.body.status, "blocked");
  assert.equal(xCall.body.issues[0].code, "SCOPE_DENIED");
  assert.equal(xCall.body.authorization.granted, false);

  // Non-meta business call on process context can use process B grant (compatibility preserved for process-level calls)
  assert.equal((await callInspect(server)).body.status, "ok");

  // X gets a NEW explicit approval for session X -> X recovers with its own chosen scope (wsB)
  const xRe = await server.handleControlCommand({ cmd: "approve", context: "X", candidateRoot: wsB });
  assert.equal(xRe.approved, true);
  assert.equal(xRe.status.contextKey, "sid:X");
  const xAfterRe = await callInspect(server, metaX);
  assert.equal(xAfterRe.body.status, "ok");
  assert.equal(xAfterRe.body.authorization.granted, true);
  // Y still on A unaffected by X's new approval on B (process Y independent)
  assert.equal((await callInspect(server, metaY)).body.status, "ok");

  // Scenario: X identity invalidated then process re-approved: X must not recover (independent fresh workspace)
  const wsX2 = await initWs(join(tmp, "p3-X2"), "ent-p3-X2");
  const sIdem = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: wsX2, dialogRunner: async () => ({ kind: "approved" }) });
  assert.equal((await sIdem.handleControlCommand({ cmd: "approve", context: "X", candidateRoot: wsX2 })).approved, true);
  rewriteIdentityInPlace(wsX2, "ent-p3-X2", "wsid-changed-for-X");
  assert.equal((await callInspect(sIdem, metaX)).body.status, "blocked", "X identity mismatch blocks");
  assert.equal((await sIdem.handleControlCommand({ cmd: "approve", context: sIdem.store.processKey(), candidateRoot: wsB })).approved, true);
  assert.notEqual((await sIdem.handleControlCommand({ cmd: "status", context: "X" })).status.state, "active");
  assert.equal((await callInspect(sIdem, metaX)).body.status, "blocked", "identity-invalidated X must not recover via process grant");

  // Scenario: X explicitly denied (no prior grant) then process approved -> X remains denied
  const wsXd = await initWs(join(tmp, "p3-Xd"), "ent-p3-Xd");
  let denyX = true;
  const sDeny = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: wsXd, dialogRunner: async () => ({ kind: denyX ? "denied" : "approved" }) });
  assert.equal((await callInspect(sDeny, metaX)).body.status, "blocked");
  assert.equal((await sDeny.handleControlCommand({ cmd: "status", context: "X" })).status.state, "revoked_or_denied");
  denyX = false;
  assert.equal((await sDeny.handleControlCommand({ cmd: "approve", context: sDeny.store.processKey(), candidateRoot: wsB })).approved, true);
  assert.equal((await callInspect(sDeny, metaX)).body.status, "blocked", "explicitly rejected X must not inherit process approval");

  // Normal single-session flow with no _meta: lazy approve -> repeat reuse no extra prompt
  const wsSingle = await initWs(join(tmp, "p3-single"), "ent-p3-single");
  let singleDialogs = 0;
  const sSingle = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: wsSingle, dialogRunner: async () => { singleDialogs += 1; return { kind: "approved" }; } });
  assert.equal((await callInspect(sSingle)).body.status, "ok");
  assert.equal((await callInspect(sSingle)).body.status, "ok");
  assert.equal(singleDialogs, 1);
  void cpSync;
});

const MCP_SERVER_PATH = join(pkgRoot, "tools/lib/mcp/server.mjs");
const MCP_CONTROL_PATH = join(pkgRoot, "tools/mcp-control.mjs");

function buildChildHarnessSource() {
  return `
import { createInterface } from "node:readline";
import { renameSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
const cfg = JSON.parse(process.argv[1]);
const mod = await import(pathToFileURL(cfg.serverPath).href);
const server = new mod.WorkspaceMcpServer({
  packageRoot: cfg.packageRoot,
  controlDir: cfg.controlDir,
  cwd: cfg.wsReal,
  dialogRunner: async () => ({ kind: "approved" }),
});
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
await server.startControlServer();
const ap = await server.handleControlCommand({ cmd: "approve", candidateRoot: cfg.wsReal });
send({ event: "ready", pid: process.pid, approved: ap.approved });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on("line", (line) => {
  if (!line.trim()) return;
  chain = chain.then(async () => {
    const m = JSON.parse(line);
    if (m.cmd === "inspect") {
      const r = await server.handleMessage({ jsonrpc: "2.0", id: "h", method: "tools/call", params: { name: "workspace_inspect", arguments: {} } });
      const b = JSON.parse(r.result.content[0].text);
      send({ replyTo: m.id, status: b.status, code: b.issues?.[0]?.code ?? null, granted: b.authorization?.granted === true });
    } else if (m.cmd === "disconnect") {
      const sp = server.controlSocketPath;
      if (existsSync(sp)) renameSync(sp, sp + ".off");
      send({ replyTo: m.id, disconnected: true });
    } else if (m.cmd === "reconnect") {
      const sp = server.controlSocketPath;
      if (existsSync(sp + ".off")) renameSync(sp + ".off", sp);
      send({ replyTo: m.id, reconnected: true });
    } else if (m.cmd === "reauthorize") {
      const r = await server.handleControlCommand({ cmd: "approve", candidateRoot: cfg.wsReal });
      send({ replyTo: m.id, approved: r.approved === true });
    } else if (m.cmd === "quit") {
      server.stop();
      send({ replyTo: m.id, bye: true });
      process.exit(0);
    }
  }).catch((e) => send({ error: String(e?.message ?? e) }));
});
`;
}

class ChildNode {
  child: any;
  pending = new Map<number, any>();
  seq = 0;
  ready: Promise<any>;
  constructor(cfg: Record<string, unknown>, src: string) {
    this.child = spawn(process.execPath, ["--input-type=module", "-e", src, JSON.stringify(cfg)], { stdio: ["pipe", "pipe", "pipe"] });
    this.stderrBuf = "";
    this.child.stderr.on("data", (d: any) => { this.stderrBuf = (this.stderrBuf + d.toString()).slice(-2000); });
    let onReady!: (v: any) => void, onReadyErr!: (e: any) => void;
    this.ready = new Promise((r, j) => { onReady = r; onReadyErr = j; });
    this.child.on("exit", (code: any) => {
      const err = new Error(`child exited code=${code} stderr=${this.stderrBuf}`);
      onReadyErr(err);
      for (const [, cb] of this.pending) cb({ error: err.message, timedOutError: true });
      this.pending.clear();
    });
    createInterface({ input: this.child.stdout }).on("line", (l: string) => {
      if (!l.trim()) return;
      try {
        const m = JSON.parse(l);
        if (m.event === "ready") onReady(m);
        if (m.replyTo !== undefined && this.pending.has(m.replyTo)) {
          this.pending.get(m.replyTo)(m);
          this.pending.delete(m.replyTo);
        }
      } catch {}
    });
  }
  req(cmd: string, extra: Record<string, unknown> = {}) {
    const id = ++this.seq;
    return new Promise<any>((res, rej) => {
      const t = setTimeout(() => rej(new Error(`child req timeout: ${cmd}`)), 15000);
      this.pending.set(id, (m: any) => { clearTimeout(t); res(m); });
      this.child.stdin.write(`${JSON.stringify({ id, cmd, ...extra })}\n`);
    });
  }
  kill() {
    try { this.child.kill("SIGKILL"); } catch {}
  }
}

function runControlCli(args: string[], controlDir: string) {
  return new Promise<any>((res) => {
    const c = spawn(process.execPath, [MCP_CONTROL_PATH, ...args, "--control-dir", controlDir], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    c.stdout.on("data", (d) => { out += d.toString(); });
    c.stderr.on("data", (d) => { err += d.toString(); });
    c.on("close", (code) => {
      let json: any = null;
      try { json = JSON.parse(out.trim()); } catch {}
      res({ code, stdout: out, stderr: err, json });
    });
  });
}

test("P04 两个真实隔离进程全部撤销：正常全撤成功、失联实例不误报成功、恢复后重撤成功（Unix socket + 子进程）", async (t) => {
  // Short controlDir on /tmp to stay well below macOS sun_path 104 limit
  const shortRoot = mkdtempSync(join("/tmp", "sfde-p04-"));
  const controlDir = join(shortRoot, "ctl");
  mkdirSync(controlDir, { mode: 0o700 });
  const wsDir = join(shortRoot, "workspaces"); mkdirSync(wsDir, { recursive: true });
  const ws1 = await initWs(join(wsDir, "ws-1"), "ent-p04-1");
  const ws2 = await initWs(join(wsDir, "ws-2"), "ent-p04-2");
  const src = buildChildHarnessSource();
  const c1 = new ChildNode({ serverPath: MCP_SERVER_PATH, packageRoot: pkgRoot, controlDir, wsReal: ws1 }, src);
  const c2 = new ChildNode({ serverPath: MCP_SERVER_PATH, packageRoot: pkgRoot, controlDir, wsReal: ws2 }, src);
  t.after(() => {
    c1.kill(); c2.kill();
    try { rmSync(shortRoot, { recursive: true, force: true }); } catch {}
  });
  const r1 = await c1.ready; const r2 = await c2.ready;
  assert.equal(r1.approved, true); assert.equal(r2.approved, true);
  assert.equal((await c1.req("inspect")).status, "ok");
  assert.equal((await c2.req("inspect")).status, "ok");

  // 1) Both reachable -> revoke --all succeeds and BOTH stop access
  const allOk = await runControlCli(["revoke", "--all", "--json"], controlDir);
  assert.equal(allOk.code, 0, allOk.stdout);
  assert.equal(allOk.json.ok, true);
  assert.equal(allOk.json.allVerified, true);
  assert.equal((await c1.req("inspect")).status, "blocked");
  assert.equal((await c2.req("inspect")).status, "blocked");

  // 2) Reauthorize both; disconnect c2 (rename socket aside, PID alive, metadata still present)
  assert.equal((await c1.req("reauthorize")).approved, true);
  assert.equal((await c2.req("reauthorize")).approved, true);
  assert.equal((await c2.req("disconnect")).disconnected, true);

  const partial = await runControlCli(["revoke", "--all", "--json"], controlDir);
  assert.equal(partial.code, 1, `must exit non-zero when one instance lost channel: ${partial.stdout}`);
  assert.equal(partial.json.ok, false);
  assert.equal(partial.json.allVerified, false);
  assert.equal(partial.json.partialFailure, true);
  const c1Entry = partial.json.results.find((r: any) => r.pid === c1.child.pid);
  const c2Entry = partial.json.results.find((r: any) => r.pid === c2.child.pid);
  assert.ok(c1Entry && c1Entry.verified === true, "reachable instance A keeps its true verified success");
  assert.ok(c2Entry && c2Entry.verified === false, "unreachable live instance B must appear as verified:false, not omitted");
  // Also non-JSON text/exit code consistency (run while c2 still disconnected)
  const partialText = await runControlCli(["revoke", "--all"], controlDir);
  assert.equal(partialText.code, 1);
  assert.ok(partialText.stdout.includes("[已确认]") && partialText.stdout.includes("[未确认]"), partialText.stdout);

  // Actual business state matches per-instance result: A blocked, B still ok (honestly reported)
  assert.equal((await c1.req("inspect")).status, "blocked");
  const bStill = await c2.req("inspect");
  assert.equal(bStill.status, "ok");
  assert.equal(bStill.granted, true);

  // 3) ALL targets unreachable -> must NOT report revoke success (partialFailure false when 0 succeeded)
  assert.equal((await c1.req("reauthorize")).approved, true);
  assert.equal((await c1.req("disconnect")).disconnected, true);
  const allLost = await runControlCli(["revoke", "--all", "--json"], controlDir);
  assert.equal(allLost.code, 1);
  assert.equal(allLost.json.ok, false);
  assert.equal(allLost.json.allVerified, false);
  assert.equal(allLost.json.partialFailure, false, "no instance verified -> partialFailure false, ok false");

  // 4) Reconnect both (restore socket path to live listener) -> revoke --all again -> confirmed all stop access
  assert.equal((await c1.req("reconnect")).reconnected, true);
  assert.equal((await c2.req("reconnect")).reconnected, true);
  const recovered = await runControlCli(["revoke", "--all", "--json"], controlDir);
  assert.equal(recovered.code, 0, recovered.stdout);
  assert.equal(recovered.json.ok, true);
  assert.equal(recovered.json.allVerified, true);
  assert.equal((await c1.req("inspect")).status, "blocked");
  assert.equal((await c2.req("inspect")).status, "blocked");
  c1.kill(); c2.kill();
});

test("P05 批准/切换过程中改选目录、取消、拒绝、请求被取代时报告与实际授权完全一致", async (t) => {
  const tmp = temp(t);
  const wsA = await initWs(join(tmp, "p5-A"), "ent-p5-A");
  const wsB = await initWs(join(tmp, "p5-B"), "ent-p5-B");
  const wsC = await initWs(join(tmp, "p5-C"), "ent-p5-C");
  const ctrlDir = join(tmp, "ctl");

  let dialogScript: Array<() => Promise<any> | any> = [];
  let nextPickedPath: string | null = null;
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: true, controlDir: ctrlDir, cwd: wsA,
    dialogRunner: async () => {
      const fn = dialogScript.shift();
      return fn ? fn() : { kind: "denied" };
    },
    chooseFolderRunner: async () => nextPickedPath ? { path: nextPickedPath } : { canceled: true },
  });
  t.after(() => server.stop());
  await server.startControlServer();

  // 1) Approve A -> user clicks choose_other -> picker returns B -> user approves B (via real socket CLI too)
  dialogScript = [() => ({ kind: "choose_other" }), ( ) => ({ kind: "approved" })];
  nextPickedPath = wsB;
  const cli1 = await runControlCli(["approve", "--root", wsA, "--json"], ctrlDir);
  assert.equal(cli1.code, 0, `CLI must report success after choosing B: ${cli1.stdout}`);
  assert.equal(cli1.json.approved, true);
  assert.equal(cli1.json.ok, true);
  const stB = server.store.getActiveGrant(server.store.processKey());
  assert.ok(stB && stB.allowedRoots[0] === wsB, "actual active grant root must be chosen B, not initial A");
  assert.equal(stB.enterpriseRef, "ent-p5-B");
  const bizB = await callInspect(server);
  assert.equal(bizB.body.status, "ok");
  assert.equal(bizB.body.authorization.granted, true);

  // 2) Switch with choose_other to C -> reports success on C and actual grant/inspect use C
  dialogScript = [() => ({ kind: "choose_other" }), () => ({ kind: "approved" })];
  nextPickedPath = wsC;
  const cliSw = await runControlCli(["switch", "--root", wsB, "--json"], ctrlDir);
  assert.equal(cliSw.code, 0);
  assert.equal(cliSw.json.approved, true);
  assert.equal(server.store.getActiveGrant(server.store.processKey()).allowedRoots[0], wsC);
  assert.equal((await callInspect(server)).body.status, "ok");

  // 3) Choose other then user rejects in second dialog -> report failure exit 1, original C active grant preserved
  dialogScript = [() => ({ kind: "choose_other" }), () => ({ kind: "denied" })];
  nextPickedPath = wsA;
  const cliDeny = await runControlCli(["approve", "--root", wsB, "--json"], ctrlDir);
  assert.equal(cliDeny.code, 1);
  assert.equal(cliDeny.json.approved, false);
  assert.equal(server.store.getActiveGrant(server.store.processKey()).allowedRoots[0], wsC);
  assert.equal((await callInspect(server)).body.status, "ok");

  // 4) Choose other then cancel folder picker -> failure exit 1, original C preserved
  nextPickedPath = null;
  dialogScript = [() => ({ kind: "choose_other" })];
  const cliCancel = await runControlCli(["approve", "--root", wsB, "--json"], ctrlDir);
  assert.equal(cliCancel.code, 1);
  assert.equal(cliCancel.json.approved, false);
  assert.equal(server.store.getActiveGrant(server.store.processKey()).allowedRoots[0], wsC);

  // 5) Old approval request superseded by newer request -> MUST NOT report success on stale one
  const slowD = deferred(); const enteredSlow = deferred();
  dialogScript = [() => { enteredSlow.resolve(true); return slowD.promise; }];
  const pOld = server.handleControlCommand({ cmd: "approve", candidateRoot: wsA });
  await enteredSlow.promise;
  dialogScript = [() => ({ kind: "approved" })];
  const pNew = server.handleControlCommand({ cmd: "approve", candidateRoot: wsB });
  const newRes = await pNew;
  assert.equal(newRes.approved, true);
  slowD.resolve({ kind: "approved" });
  const oldRes = await pOld;
  assert.equal(oldRes.approved, false, "superseded request must not report approved:true");
  assert.equal(oldRes.ok, false);
  assert.equal(oldRes.code, "SUPERSEDED");
  assert.equal(server.store.getActiveGrant(server.store.processKey()).allowedRoots[0], wsB, "newer B authorization stays active");
});

async function runControlSubprocess(args: string[], controlDir: string) {
  return new Promise<any>((res) => {
    const cliPath = join(pkgRoot, "tools/mcp-control.mjs");
    const c = spawn(process.execPath, [cliPath, ...args, "--control-dir", controlDir], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    c.stdout.on("data", (d) => { out += d.toString(); });
    c.stderr.on("data", (d) => { err += d.toString(); });
    c.on("close", (code) => { let j = null; try { j = JSON.parse(out.trim()); } catch {} res({ code, stdout: out, stderr: err, json: j }); });
  });
}

test("P03-反向 V01～V06 定向进程失效不误伤独立会话、依赖回退随失效终止、全部撤销与按目标恢复边界", async (t) => {
  const tmp = temp(t, "sfde-p03rev-");
  const wsA = await initWs(join(tmp, "A"), "ent-V-A");
  const wsB = await initWs(join(tmp, "B"), "ent-V-B");
  const wsBP = await initWs(join(tmp, "BP"), "ent-V-BP");
  const wsC = await initWs(join(tmp, "C"), "ent-V-C");
  const ctrlDir = join(tmp, "ctl");
  const metaX = { "com.qoder/turnContext.sessionId": "X" };

  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: true, controlDir: ctrlDir, cwd: wsA,
    dialogRunner: async () => ({ kind: "approved" }),
  });
  t.after(() => server.stop());
  await server.startControlServer();
  const processKey = server.store.processKey();

  // --- V01: X independent A, process independent B -> targeted revoke process via real CLI control entry -> B denied, X unchanged ---
  assert.equal((await server.handleControlCommand({ cmd: "approve", context: "X", candidateRoot: wsA })).approved, true);
  assert.equal((await server.handleControlCommand({ cmd: "approve", context: processKey, candidateRoot: wsB })).approved, true);
  const gXBefore = server.store.getActiveGrant("sid:X")!;
  const gPBefore = server.store.getActiveGrant(processKey)!;
  assert.notEqual(gXBefore.grantId, gPBefore.grantId, "independent grantIds");
  assert.equal((await callInspect(server, metaX)).body.status, "ok");
  assert.equal((await callInspect(server)).body.status, "ok");

  const cliRevokeProc = await runControlSubprocess(["revoke", "--pid", String(server.pid), "--context", processKey, "--json"], ctrlDir);
  assert.equal(cliRevokeProc.code, 0, cliRevokeProc.stdout);
  assert.equal(cliRevokeProc.json.ok, true);
  assert.equal(server.store.getActiveGrant(processKey), null, "process grant removed");
  assert.equal((await callInspect(server)).body.status, "blocked", "B via process context denied");

  const stXAfterV01 = await server.handleControlCommand({ cmd: "status", context: "X" });
  assert.equal(stXAfterV01.status.state, "active");
  const gXAfterV01 = server.store.getActiveGrant("sid:X")!;
  assert.equal(gXAfterV01.grantId, gXBefore.grantId, "X grantId unchanged");
  assert.equal(gXAfterV01.expiresAt, gXBefore.expiresAt, "X expiresAt unchanged");
  assert.equal(gXAfterV01.enterpriseRef, gXBefore.enterpriseRef, "X enterprise unchanged");
  assert.deepEqual(gXAfterV01.allowedRoots, gXBefore.allowedRoots, "X root unchanged");
  assert.equal((await callInspect(server, metaX)).body.status, "ok", "X can still inspect A");

  // --- V02: process-bound B identity invalidates -> status query on process triggers invalidation -> X still intact ---
  assert.equal((await server.handleControlCommand({ cmd: "approve", context: processKey, candidateRoot: wsBP })).approved, true);
  const idBPPath = join(realpathSync(wsBP), ".sfde/workspace.json");
  const rawBP = JSON.parse(readFileSync(idBPPath, "utf8")); rawBP.enterpriseRef = "ent-V-BP-TAMPERED";
  writeFileSync(idBPPath, JSON.stringify(rawBP));
  const stProcAfterTamper = await server.handleControlCommand({ cmd: "status", context: processKey });
  assert.notEqual(stProcAfterTamper.status.state, "active", "process grant invalidated by identity change");
  assert.equal(server.store.getActiveGrant(processKey), null);
  assert.equal(server.store.getActiveGrant("sid:X")!.grantId, gXBefore.grantId, "X grantId still unchanged after V02");
  assert.equal((await callInspect(server, metaX)).body.status, "ok", "X still accesses A after process identity invalidation");

  // --- V03: session actually depending on process fallback loses access immediately when process grant invalidated ---
  const sDep = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA,
    dialogRunner: async () => ({ kind: "approved" }),
  });
  t.after(() => sDep.stop());
  const metaDep = { "com.qoder/turnContext.sessionId": "Dep" };
  // Register session context key first (no own grant), then approve on process context only
  sDep.store.contextKeyForMeta(metaDep);
  assert.equal((await sDep.handleControlCommand({ cmd: "approve", context: sDep.store.processKey(), candidateRoot: wsB })).approved, true);
  const depBefore = await callInspect(sDep, metaDep);
  assert.equal(depBefore.body.status, "ok", "dependent session uses process fallback before revoke");
  assert.equal(depBefore.body.authorization.granted, true);
  const revProcDep = await sDep.handleControlCommand({ cmd: "revoke", context: sDep.store.processKey() });
  assert.equal(revProcDep.revoked, true);
  const depAfter = await callInspect(sDep, metaDep);
  assert.equal(depAfter.body.status, "blocked");
  assert.equal(depAfter.body.issues[0].code, "SCOPE_DENIED");
  assert.equal(depAfter.body.data, null);
  assert.equal(sDep.store.getActiveGrant("sid:Dep"), null, "fallback-dependent session loses access immediately");

  // --- V04: X explicitly revoked/invalidated, then process re-approved -> X must NOT auto-recover ---
  assert.equal((await sDep.handleControlCommand({ cmd: "approve", context: "X2", candidateRoot: wsA })).approved, true);
  assert.equal((await sDep.handleControlCommand({ cmd: "revoke", context: "X2" })).revoked, true);
  assert.equal((await sDep.handleControlCommand({ cmd: "approve", context: sDep.store.processKey(), candidateRoot: wsB })).approved, true);
  assert.equal((await callInspect(sDep, { "com.qoder/turnContext.sessionId": "X2" })).body.status, "blocked", "explicitly revoked X2 must not recover via new process grant");

  // --- V06 first part setup on main server: re-approve X (still active) target switch check, plus targeted revoke/re-approve isolated from Y ---
  assert.equal((await server.handleControlCommand({ cmd: "approve", context: "Y", candidateRoot: wsC })).approved, true);
  const gYBefore = server.store.getActiveGrant("sid:Y")!;
  // Targeted revoke of X via real CLI control entry
  const cliRevokeX = await runControlSubprocess(["revoke", "--pid", String(server.pid), "--context", "X", "--json"], ctrlDir);
  assert.equal(cliRevokeX.code, 0, cliRevokeX.stdout);
  assert.equal(server.store.getActiveGrant("sid:X"), null);
  assert.equal(server.store.getActiveGrant("sid:Y")!.grantId, gYBefore.grantId, "targeted revoke X leaves Y untouched");

  // V06: re-approve ONLY X on B -> X recovers with B, Y unchanged on C
  assert.equal((await server.handleControlCommand({ cmd: "approve", context: "X", candidateRoot: wsB })).approved, true);
  const xRecheck = await callInspect(server, metaX);
  assert.equal(xRecheck.body.status, "ok");
  assert.equal(server.store.getActiveGrant("sid:X")!.allowedRoots[0], wsB);
  assert.equal(server.store.getActiveGrant("sid:X")!.enterpriseRef, "ent-V-B");
  assert.equal(server.store.getActiveGrant("sid:Y")!.grantId, gYBefore.grantId, "Y grantId unchanged by X re-approval");
  assert.equal(server.store.getActiveGrant("sid:Y")!.expiresAt, gYBefore.expiresAt, "Y expiresAt unchanged");
  assert.equal(server.store.getActiveGrant("sid:Y")!.enterpriseRef, "ent-V-C");
  assert.deepEqual(server.store.getActiveGrant("sid:Y")!.allowedRoots, [wsC]);
  assert.equal((await callInspect(server, { "com.qoder/turnContext.sessionId": "Y" })).body.status, "ok");

  // --- V05: whole-instance revoke via real CLI revoke --all --pid -> ALL contexts deny ---
  const cliRevokeAll = await runControlSubprocess(["revoke", "--all", "--pid", String(server.pid), "--json"], ctrlDir);
  assert.equal(cliRevokeAll.code, 0);
  assert.equal(cliRevokeAll.json.allVerified, true);
  for (const ck of ["sid:X", "sid:Y", processKey]) {
    assert.equal(server.store.getActiveGrant(ck), null, `${ck} grant cleared`);
  }
  assert.equal((await callInspect(server, metaX)).body.status, "blocked");
  assert.equal((await callInspect(server, { "com.qoder/turnContext.sessionId": "Y" })).body.status, "blocked");
  assert.equal((await callInspect(server)).body.status, "blocked");
  // Even after process-only re-approval after instance-wide revoke, X/Y revoked flags are NOT auto-cleared (must re-approve each context)
  assert.equal((await server.handleControlCommand({ cmd: "approve", context: processKey, candidateRoot: wsB })).approved, true);
  assert.equal((await callInspect(server, metaX)).body.status, "blocked", "instance-revoked X must not auto-inherit re-approved process grant");
});
