import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const { acquireWorkspaceLock } = await import(pkgUrl("tools/lib/workspace/store.mjs"));
const { readIdentityBinding } = await import(pkgUrl("tools/lib/approval/native-dialog.mjs"));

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

async function makeInitializedWs(root: string, enterpriseRef: string) {
  const r = await fixtureC04(root, enterpriseRef, "workspace.write", "workspace", "init", { layoutVersion: 1 }, { operationKey: `init-${root}` });
  assert.equal(r.status, "ok", JSON.stringify(r));
  return realpathSync(root);
}

function temp(t: any, prefix = "sfde-ext02c-") {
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

function tableCount(root: string, table: string): number {
  const db = new DatabaseSync(join(root, ".sfde/workspace.sqlite"), { readOnly: true });
  try { return Number((db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as any).c); } finally { db.close(); }
}

test("C04-阶段1 写入进入执行前授权已失效：拒绝执行、C04 handler 未调用、零写入", async (t) => {
  const dir = temp(t);
  const ws = await makeInitializedWs(join(dir, "wsP1"), "ent-c04-p1");
  let c04WriteCalls = 0;
  const baseReg = createDefaultRegistry(pkgRoot);
  const reg = {
    getByCli(g: string, a: string) {
      const op = baseReg.getByCli(g, a);
      if (g === "task" && a === "register" && op?.handler) {
        return { ...op, handler: async (ctx: any) => { c04WriteCalls += 1; return op.handler(ctx); } };
      }
      return op;
    },
    list: () => baseReg.list(),
    capabilities: () => baseReg.capabilities(),
    getByName: (n: string) => baseReg.getByName?.(n),
  };
  const { server } = makeServer({ packageRoot: pkgRoot, cwd: ws, registry: reg });
  await server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: ws });
  // Revoke directly between approval and tool execution (also covers expiry/grant replacement before execution).
  await server.handleControlCommand({ cmd: "revoke" });
  const r = await callTool(server, "task_register", { projectScope: "p1", taskKey: "p1-task", purpose: "x", sourceRef: "s", operationKey: "k-p1-1" });
  assert.equal(r.status, "blocked");
  assert.equal(r.issues[0].code, "SCOPE_DENIED");
  assert.equal(r.data, null);
  assert.equal(c04WriteCalls, 0, "C04 write handler never entered");
  assert.equal(tableCount(ws, "entities"), 0);
  assert.equal(tableCount(ws, "operation_receipts"), 0);
  server.stop();
});

test("C04-阶段2 写入执行期间尚未提交：COMMIT 边界重新检查发现授权失效 -> 事务回滚零副作用且如实报 committed:false", async (t) => {
  const dir = temp(t);
  const ws = await makeInitializedWs(join(dir, "wsP2"), "ent-c04-p2");
  const { server } = makeServer({ packageRoot: pkgRoot, cwd: ws });
  await server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: ws });

  const ck = server.store.processKey();
  const origIsCurrent = server.store.isGrantStillCurrent.bind(server.store);
  let checks = 0;
  // Call sequence in adapter: #1 Phase-1 pre-exec, #2 lock-acquired, #3 db_opened, #4 tx_begun, #5 pre-COMMIT (after INSERT executed).
  server.store.isGrantStillCurrent = (contextKey: string, grantId: string) => {
    checks += 1;
    if (checks === 5) {
      assert.equal(contextKey, ck);
      server.store.revokeContext(contextKey);
    }
    return origIsCurrent(contextKey, grantId);
  };
  t.after(() => { server.store.isGrantStillCurrent = origIsCurrent; });

  const r = await callTool(server, "task_register", { projectScope: "p1", taskKey: "rollback-task", purpose: "应被回滚", sourceRef: "s", operationKey: "k-p2-rollback" });
  server.store.isGrantStillCurrent = origIsCurrent;
  assert.ok(checks >= 5, `expected commit-boundary check reached, got ${checks}`);
  assert.equal(r.status, "blocked");
  assert.equal(r.issues[0].code, "SCOPE_DENIED");
  assert.equal(r.data, null);
  assert.equal(r.writeOutcome.committed, false, "rolled back transaction truthfully reported committed:false");
  assert.equal(tableCount(ws, "entities"), 0, "INSERT inside transaction was rolled back on pre-COMMIT authorization check failure");
  assert.equal(tableCount(ws, "operation_receipts"), 0, "receipt row also rolled back");

  // Re-approve after revoke and verify clean write works normally.
  await server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: ws });
  const okAfter = await callTool(server, "task_register", { projectScope: "p1", taskKey: "after-recovery", purpose: "恢复后正常", sourceRef: "s", operationKey: "k-p2-ok" });
  assert.equal(okAfter.status, "ok");
  assert.equal(tableCount(ws, "entities"), 1);
  server.stop();
});

test("C04-阶段2b 等锁期间授权被撤销：释放锁后进入工作空间即拦截，零写入", async (t) => {
  const dir = temp(t);
  const ws = await makeInitializedWs(join(dir, "wsP2b"), "ent-c04-p2b");
  const lock = await acquireWorkspaceLock(ws, "test-hold-lock");
  let releaseOnce = true;
  t.after(() => { if (releaseOnce) lock.release(); });

  let markEntered!: () => void;
  const entered = new Promise<void>((res) => { markEntered = res; });
  const baseReg = createDefaultRegistry(pkgRoot);
  const reg = {
    getByCli(g: string, a: string) {
      const op = baseReg.getByCli(g, a);
      if (g === "task" && a === "register" && op?.handler) {
        return { ...op, handler: async (ctx: any) => { markEntered(); return op.handler(ctx); } };
      }
      return op;
    },
    list: () => baseReg.list(),
    capabilities: () => baseReg.capabilities(),
    getByName: (n: string) => baseReg.getByName?.(n),
  };
  const { server } = makeServer({ packageRoot: pkgRoot, cwd: ws, registry: reg });
  await server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: ws });
  const inflight = callTool(server, "task_register", { projectScope: "p1", taskKey: "lock-wait-task", purpose: "等锁", sourceRef: "s", operationKey: "k-lock-wait" });
  await entered; // C04 handler entered; about to block on workspace file lock held by test.
  await server.handleControlCommand({ cmd: "revoke" });
  lock.release();
  releaseOnce = false;
  const r = await inflight;
  assert.equal(r.status, "blocked");
  assert.equal(r.issues[0].code, "SCOPE_DENIED");
  assert.equal(r.writeOutcome.committed, false);
  assert.equal(tableCount(ws, "entities"), 0);
  server.stop();
});

test("C04-阶段3 写入已提交但返回前授权失效：不交付受保护 data，准确保留已提交事实，重新授权后原键幂等确认无重复", async (t) => {
  const dir = temp(t);
  const ws = await makeInitializedWs(join(dir, "wsP3"), "ent-c04-p3");
  const { server } = makeServer({ packageRoot: pkgRoot, cwd: ws });
  await server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: ws });

  const origIsCurrent = server.store.isGrantStillCurrent.bind(server.store);
  let checks = 0;
  server.store.isGrantStillCurrent = (contextKey: string, grantId: string) => {
    checks += 1;
    // #1 pre-exec, #2 lock, #3 db_opened, #4 tx_begun, #5 pre-COMMIT; #6 post-C04 stillValid -> revoke right after commit succeeded.
    if (checks === 6) server.store.revokeContext(contextKey);
    return origIsCurrent(contextKey, grantId);
  };
  t.after(() => { server.store.isGrantStillCurrent = origIsCurrent; });

  const payload = { projectScope: "p1", taskKey: "committed-during-auth-loss", purpose: "已提交但授权丢失", sourceRef: "ref:p3", operationKey: "op-key-stable-p3" };
  const r = await callTool(server, "task_register", payload);
  server.store.isGrantStillCurrent = origIsCurrent;
  assert.equal(checks >= 6, true, `expected post-return check, got ${checks}`);
  assert.equal(r.status, "blocked");
  assert.equal(r.exitCode, 3);
  assert.equal(r.issues[0].code, "SCOPE_DENIED");
  assert.equal(r.data, null, "protected business payload withheld from invalid context");
  assert.equal(r.authorization.granted, false);
  assert.equal(r.writeOutcome.committed, true, "committed fact truthfully preserved (not reported as unexecuted)");
  assert.ok(r.issues[0].message.includes("已") && r.issues[0].message.includes("operationKey"));

  // Verify actual SQLite side effect on disk.
  assert.equal(tableCount(ws, "entities"), 1, "committed row exists on disk despite blocked response");
  assert.equal(tableCount(ws, "operation_receipts"), 1);

  // Re-authorize and retry with SAME operationKey + content -> returns existing record without duplicate.
  const reAp = await server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: ws });
  assert.equal(reAp.approved, true);
  const replay = await callTool(server, "task_register", payload);
  assert.equal(replay.status, "ok");
  assert.equal(replay.data.created, false);
  assert.equal(tableCount(ws, "entities"), 1, "retry after re-auth did not create duplicate record");
  server.stop();
});

test("C04 在途只读授权失效丢弃迟到结果（read 侧与写侧对称核验）", async (t) => {
  const dir = temp(t);
  const ws = await makeInitializedWs(join(dir, "wsR"), "ent-c04-r");
  const baseReg = createDefaultRegistry(pkgRoot);
  const reg = {
    getByCli(g: string, a: string) {
      const op = baseReg.getByCli(g, a);
      if (g === "task" && a === "find" && op?.handler) {
        return { ...op, handler: async (ctx: any) => { const out = await op.handler(ctx); await new Promise((r) => setTimeout(r, 40)); return out; } };
      }
      return op;
    },
    list: () => baseReg.list(),
    capabilities: () => baseReg.capabilities(),
    getByName: (n: string) => baseReg.getByName?.(n),
  };
  const { server } = makeServer({ packageRoot: pkgRoot, cwd: ws, registry: reg });
  await server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: "p1", candidateRoot: ws });
  const inflight = callTool(server, "task_find", { projectScope: "p1", query: "" });
  setTimeout(() => { void server.handleControlCommand({ cmd: "revoke" }); }, 10);
  const r = await inflight;
  assert.equal(r.status, "blocked");
  assert.equal(r.data, null);
  assert.equal(r.issues[0].code, "SCOPE_DENIED");
  server.stop();
});

test("C03/C05 企业同名项目与对象不跨企业访问、身份替换拒绝且不泄露历史名称数量；拒绝后重批合法目标恢复且独立上下文不受影响", async (t) => {
  const dir = temp(t);
  const wsA = await makeInitializedWs(join(dir, "wsEntA"), "ent-A-same");
  const wsB = await makeInitializedWs(join(dir, "wsEntB"), "ent-B-same");
  // Same projectScope "shared-p" and same taskKey/objectKey in both enterprises.
  await fixtureC04(wsA, "ent-A-same", "workspace.write", "task", "register", { projectScope: "shared-p", taskKey: "same-task-key", purpose: "企业A专属秘密任务标题XY", sourceRef: "a-only-ref" }, { operationKey: "seed-a-task" });
  await fixtureC04(wsB, "ent-B-same", "workspace.write", "task", "register", { projectScope: "shared-p", taskKey: "same-task-key", purpose: "企业B正常任务标题", sourceRef: "b-only-ref" }, { operationKey: "seed-b-task" });

  const s = makeServer({ packageRoot: pkgRoot, cwd: wsA });
  const m1 = { "com.qoder/turnContext.sessionId": "ctx-ent-1" };
  const m2 = { "com.qoder/turnContext.sessionId": "ctx-ent-2" };

  await s.server.handleControlCommand({ cmd: "approve", context: "ctx-ent-1", preset: "history-read", projectScope: "shared-p", candidateRoot: wsA });
  await s.server.handleControlCommand({ cmd: "approve", context: "ctx-ent-2", preset: "history-read", projectScope: "shared-p", candidateRoot: wsB });
  const rA = await callTool(s.server, "task_find", { projectScope: "shared-p", query: "same-task-key" }, m1);
  assert.equal(rA.status, "ok");
  assert.equal(rA.data.items[0].purpose, "企业A专属秘密任务标题XY");
  assert.equal(rA.data.items[0].sourceRef, "a-only-ref");
  const rB = await callTool(s.server, "task_find", { projectScope: "shared-p", query: "same-task-key" }, m2);
  assert.equal(rB.data.items[0].purpose, "企业B正常任务标题");
  assert.equal(JSON.stringify(rB).includes("企业A专属秘密任务标题XY"), false);

  // ctx-ent-1 tries to pass entity/enterprise/path fields of wsB -> rejected and no wsB info leaked.
  const crossTry = await callTool(s.server, "task_find", { projectScope: "shared-p", query: "same-task-key", enterpriseRef: "ent-B-same", workspaceRoot: wsB }, m1);
  assert.equal(crossTry.status, "blocked");
  assert.equal(crossTry.data, null);

  // Swap identity file of wsA in place with wsB's identity -> ctx-ent-1 identity check invalidates grant, zero leakage.
  writeFileSync(join(wsA, ".sfde/workspace.json"), JSON.stringify({
    format: "sfde-workspace-identity", formatVersion: 1, layoutVersion: 1, createdAt: new Date().toISOString(),
    workspaceId: readIdentityBinding(wsB).binding.workspaceId,
    enterpriseRef: "ent-B-same",
  }));
  const afterSwap = await callTool(s.server, "task_find", { projectScope: "shared-p", query: "" }, m1);
  assert.equal(afterSwap.status, "blocked");
  assert.equal(afterSwap.issues[0].code, "SCOPE_DENIED");
  assert.equal(afterSwap.data, null);
  assert.equal(JSON.stringify(afterSwap).includes("企业A专属秘密任务标题XY"), false);
  assert.equal(JSON.stringify(afterSwap).includes("matchedInScope"), false, "no historical count leaked");
  // Independent ctx-ent-2 remains unaffected.
  assert.equal((await callTool(s.server, "task_find", { projectScope: "shared-p", query: "same-task-key" }, m2)).status, "ok");

  // C05: ctx-ent-1 rejected switch to non-approving target first (dialog denied), then re-approves legal target and recovers; m2 unaffected throughout.
  s.state.behavior = { kind: "denied" };
  const badDeny = await s.server.handleControlCommand({ cmd: "approve", context: "ctx-ent-1", preset: "history-read", projectScope: "shared-p", candidateRoot: wsA });
  assert.equal(badDeny.approved, false);
  s.state.behavior = { kind: "approved" };
  // Fix wsA back to its own identity by restoring ent-A-same (workspaceId from earlier A binding? rewrite both JSON & sqlite meta via fixture helper not needed—use new clean dir wsA2 for legal re-approval)
  const wsA2 = await makeInitializedWs(join(dir, "wsEntA2"), "ent-A2");
  await fixtureC04(wsA2, "ent-A2", "workspace.write", "task", "register", { projectScope: "shared-p", taskKey: "a2-task", purpose: "A2合法恢复任务", sourceRef: "a2" }, { operationKey: "seed-a2" });
  const reOk = await s.server.handleControlCommand({ cmd: "approve", context: "ctx-ent-1", preset: "history-read", projectScope: "shared-p", candidateRoot: wsA2 });
  assert.equal(reOk.approved, true);
  const rec = await callTool(s.server, "task_find", { projectScope: "shared-p", query: "a2-task" }, m1);
  assert.equal(rec.status, "ok");
  assert.equal(rec.data.items[0].purpose, "A2合法恢复任务");
  assert.equal((await callTool(s.server, "task_find", { projectScope: "shared-p", query: "same-task-key" }, m2)).data.items[0].purpose, "企业B正常任务标题");
  s.server.stop();
});

test("C02 新上下文必须重新批准且不继承旧授权，批准后可按业务键找回既有持久化记录", async (t) => {
  const dir = temp(t);
  const ws = await makeInitializedWs(join(dir, "wsC02"), "ent-c02");
  const s = makeServer({ packageRoot: pkgRoot, cwd: ws });
  await s.server.handleControlCommand({ cmd: "approve", context: "session-one", preset: "write", projectScope: "proj-x", candidateRoot: ws });
  const m1 = { "com.qoder/turnContext.sessionId": "session-one" };
  const m2 = { "com.qoder/turnContext.sessionId": "session-two" };
  const created = await callTool(s.server, "task_register", { projectScope: "proj-x", taskKey: "cross-sess-task", purpose: "跨会话接续任务", sourceRef: "ref:sess", operationKey: "op-c02-t" }, m1);
  assert.equal(created.status, "ok");
  const g1 = s.server.store.getActiveGrant("sid:session-one").grantId;

  // session-two has its own key: two distinct sids exist so no process fallback; without its own approval it is denied.
  const before = await callTool(s.server, "task_find", { projectScope: "proj-x", query: "cross-sess-task" }, m2);
  assert.equal(before.status, "blocked");
  assert.equal(before.issues[0].code, "SCOPE_DENIED");

  const ap2 = await s.server.handleControlCommand({ cmd: "approve", context: "session-two", preset: "history-read", projectScope: "proj-x", candidateRoot: ws });
  assert.equal(ap2.approved, true);
  const after = await callTool(s.server, "task_find", { projectScope: "proj-x", query: "cross-sess-task" }, m2);
  assert.equal(after.status, "ok");
  assert.equal(after.data.items[0].taskId, created.data.taskId);
  assert.notEqual(s.server.store.getActiveGrant("sid:session-two").grantId, g1, "new context received its own fresh grant");
  assert.equal((await callTool(s.server, "task_register", { projectScope: "proj-x", taskKey: "t2", purpose: "x", sourceRef: "s", operationKey: "k2" }, m2)).status, "blocked", "session-two only has read, not write");
  s.server.stop();
});

test("C06 真实 stdio MCP 子进程 + Unix socket + mcp-control CLI：完整协议往返、撤销、EOF 退出清理、重启后授权不保留但业务数据保留", async (t) => {
  const dir = temp(t, "sfde-ext02-e2e-");
  const controlDir = join(dir, "ctl");
  const decisionFile = join(dir, "dialog-decision.json");
  const ws = join(dir, "ws-e2e");
  mkdirSync(ws, { recursive: true });
  writeFileSync(decisionFile, JSON.stringify({ kind: "approved" }));

  const childScript = `
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { WorkspaceMcpServer } from ${JSON.stringify(pkgUrl("tools/lib/mcp/server.mjs"))};
const [packageRoot, controlDir, decisionFile] = process.argv.slice(1);
const server = new WorkspaceMcpServer({
  packageRoot,
  controlDir,
  cwd: process.cwd(),
  dialogRunner: async () => JSON.parse(readFileSync(decisionFile, "utf8")),
});
await server.startControlServer();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on("line", (line) => {
  if (!line.trim()) return;
  chain = chain.then(async () => {
    const msg = JSON.parse(line);
    const resp = await server.handleMessage(msg);
    if (resp) process.stdout.write(JSON.stringify(resp) + "\\n");
  }).catch(() => {});
});
const shutdown = () => { server.stop(); process.exit(0); };
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
`;

  function startChild(cwd: string) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", childScript, pkgRoot, controlDir, decisionFile], {
      cwd, stdio: ["pipe", "pipe", "pipe"],
    });
    const pending = new Map<string, { resolve: (v: any) => void; reject: (e: any) => void }>();
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      try {
        const m = JSON.parse(line);
        const p = pending.get(String(m.id));
        if (p) { pending.delete(String(m.id)); p.resolve(m); }
      } catch {}
    });
    let seq = 0;
    const rpc = (method: string, params?: Record<string, unknown>) =>
      new Promise<any>((res, rej) => {
        const id = `c-${++seq}`;
        const timer = setTimeout(() => { pending.delete(id); rej(new Error(`MCP ${method} timeout; stderr=${stderr}`)); }, 30_000);
        pending.set(id, { resolve: (v) => { clearTimeout(timer); res(v); }, reject: (e) => { clearTimeout(timer); rej(e); } });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
      });
    const exitPromise = new Promise<number>((res) => child.once("exit", (code) => res(code ?? -1)));
    return { child: child as ChildProcessWithoutNullStreams, rpc, exitPromise, getStderr: () => stderr };
  }

  function runControlCli(args: string[]) {
    const r = spawnSync(process.execPath, [join(pkgRoot, "tools/mcp-control.mjs"), ...args, "--control-dir", controlDir, "--json"], {
      encoding: "utf8", cwd: ws, timeout: 30_000,
    });
    return { code: r.status, json: r.stdout.trim() ? JSON.parse(r.stdout.trim().split("\n").pop()!) : null, stdout: r.stdout, stderr: r.stderr };
  }

  const c1 = startChild(ws);
  t.after(() => { try { if (c1.child.exitCode === null) c1.child.kill("SIGKILL"); } catch {} });

  const init1 = await c1.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ext02-test", version: "1" } });
  assert.equal(init1.result.serverInfo.name, "sfde-workspace-mcp");
  const list = await c1.rpc("tools/list");
  assert.equal(list.result.tools.length, 12);

  // Lazy inspect prompt on real child stdio -> native substitute approves -> ok not_initialized.
  const insp = await c1.rpc("tools/call", { name: "workspace_inspect", arguments: {} });
  const inspBody = JSON.parse(insp.result.content[0].text);
  assert.equal(inspBody.status, "ok");
  assert.equal(inspBody.data.initialized, false);
  assert.equal(existsSync(join(ws, ".sfde")), false);

  // Real init approval via mcp-control CLI + workspace_init via stdio MCP.
  const apInit = runControlCli(["approve", "--preset", "init", "--root", realpathSync(ws), "--enterprise", "ent-e2e-child"]);
  assert.equal(apInit.code, 0, apInit.stdout + apInit.stderr);
  const initCall = await c1.rpc("tools/call", { name: "workspace_init", arguments: { operationKey: "op-e2e-init" } });
  const initCallBody = JSON.parse(initCall.result.content[0].text);
  assert.equal(initCallBody.status, "ok", JSON.stringify(initCallBody));
  assert.equal(initCallBody.data.created, true);

  // Real mcp-control CLI over real Unix socket approves project_write on now-initialized workspace.
  const st1 = runControlCli(["status"]);
  assert.equal(st1.code, 0, st1.stdout + st1.stderr);
  const apW = runControlCli(["approve", "--preset", "write", "--project", "member-p", "--root", ws]);
  assert.equal(apW.code, 0, apW.stdout + apW.stderr);
  assert.equal(apW.json.approved, true);
  const st2 = runControlCli(["status"]);
  assert.equal(st2.code, 0);
  assert.equal(st2.json.results[0].result.status.preset, "project_write");
  assert.equal(st2.json.results[0].result.status.projectScope, "member-p");
  assert.equal(st2.json.results[0].result.status.approvedOperations.length, 11);

  // Real stdio task_register writes into real SQLite.
  const reg = await c1.rpc("tools/call", { name: "task_register", arguments: { projectScope: "member-p", taskKey: "e2e-task-key", purpose: "端到端持久化任务", sourceRef: "ref:e2e", operationKey: "op-e2e-t1" } });
  const regBody = JSON.parse(reg.result.content[0].text);
  assert.equal(regBody.status, "ok", JSON.stringify(regBody));
  assert.equal(tableCount(realpathSync(ws), "entities"), 1);

  // Unopened op over stdio blocked.
  const bk = await c1.rpc("tools/call", { name: "workspace_backup", arguments: {} });
  assert.equal(JSON.parse(bk.result.content[0].text).status, "blocked");

  // Revoke via real mcp-control CLI -> subsequent write over stdio blocked, no auto-popup revival.
  const rv = runControlCli(["revoke", "--all"]);
  assert.equal(rv.code, 0, rv.stdout + rv.stderr);
  const afterRevoke = await c1.rpc("tools/call", { name: "task_register", arguments: { projectScope: "member-p", taskKey: "e2e-after-revoke", purpose: "x", sourceRef: "s", operationKey: "op-e2e-after" } });
  assert.equal(JSON.parse(afterRevoke.result.content[0].text).issues[0].code, "SCOPE_DENIED");

  // EOF closes child cleanly and removes control socket files.
  c1.child.stdin.end();
  const code1 = await c1.exitPromise;
  assert.equal(code1, 0, c1.getStderr());
  const leftoverSockets = existsSync(controlDir) ? readdirSync(controlDir).filter((f) => f.endsWith(".sock") || f.endsWith(".json")) : [];
  assert.deepEqual(leftoverSockets, [], "control socket and meta files cleaned on exit");
  assert.equal(tableCount(realpathSync(ws), "entities"), 1, "business records persist on disk after MCP exit");

  // Restart new child #2: no inherited authorization, task_find denied until re-approved.
  writeFileSync(decisionFile, JSON.stringify({ kind: "denied" }));
  const c2 = startChild(ws);
  t.after(() => { try { if (c2.child.exitCode === null) c2.child.kill("SIGKILL"); } catch {} });
  await c2.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ext02-test2", version: "1" } });
  const deniedNew = await c2.rpc("tools/call", { name: "task_find", arguments: { projectScope: "member-p", query: "e2e-task-key" } });
  const deniedBody = JSON.parse(deniedNew.result.content[0].text);
  assert.equal(deniedBody.status, "blocked");
  assert.equal(deniedBody.issues[0].code, "SCOPE_DENIED", "restarted MCP does not inherit prior session authorization");

  writeFileSync(decisionFile, JSON.stringify({ kind: "approved" }));
  const apR = runControlCli(["approve", "--preset", "history-read", "--project", "member-p", "--root", realpathSync(ws)]);
  assert.equal(apR.code, 0, apR.stdout + apR.stderr);
  const found = await c2.rpc("tools/call", { name: "task_find", arguments: { projectScope: "member-p", query: "e2e-task-key" } });
  const foundBody = JSON.parse(found.result.content[0].text);
  assert.equal(foundBody.status, "ok");
  assert.equal(foundBody.data.items.length, 1);
  assert.equal(foundBody.data.items[0].purpose, "端到端持久化任务");
  c2.child.stdin.end();
  assert.equal(await c2.exitPromise, 0, c2.getStderr());
});

test("C01/§九 会员来源分析组合工程验证：单次项目批准完成初始化外全链登记、修订、追溯影响与新会话重新授权接续", async (t) => {
  const dir = temp(t, "sfde-ext02-member-src-");
  const ws = join(dir, "member-source-ws");
  mkdirSync(ws, { recursive: true });
  const proj = "member-source-proj";

  const s1 = makeServer({ packageRoot: pkgRoot, cwd: ws });
  // 1. 检查合成工作空间（未初始化 -> inspect_only 原生懒批准 -> initialized:false，零建库）
  const inspect1 = await callTool(s1.server, "workspace_inspect", {});
  assert.equal(inspect1.status, "ok");
  assert.equal(inspect1.data.initialized, false);
  assert.equal(existsSync(join(ws, ".sfde")), false);

  // 2. 单独批准初始化 -> workspace_init
  const initAp = await s1.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: ws, enterpriseHint: "ent-member-synth" });
  assert.equal(initAp.approved, true);
  const wsInitRes = await callTool(s1.server, "workspace_init", { operationKey: "ms-init-once" });
  assert.equal(wsInitRes.status, "ok", JSON.stringify(wsInitRes));
  assert.equal(wsInitRes.data.created, true);
  assert.equal(wsInitRes.data.workspaceId, readIdentityBinding(realpathSync(ws)).binding.workspaceId);

  // Original uninitialized inspect grant must NOT upgrade to read/write on the now-initialized workspace.
  const reuseAfterInit = await callTool(s1.server, "task_find", { projectScope: proj, query: "" });
  assert.equal(reuseAfterInit.status, "blocked", "original uninitialized grant invalidated, not auto-upgraded");

  // 3. 批准当前项目的工程查询与登记（一次 project_write 原生确认覆盖后续所有日常读写）
  const apWrite = await s1.server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: proj, candidateRoot: ws });
  assert.equal(apWrite.approved, true);
  const dialogCountAfterApprove = s1.state.dialogInputs.length;

  // 4. 查找已有任务和成果（初始为空，合法 ok + items:[]）
  const preTasks = await callTool(s1.server, "task_find", { projectScope: proj, query: "会员来源" });
  assert.equal(preTasks.status, "ok");
  assert.deepEqual(preTasks.data.items, []);
  const preArts = await callTool(s1.server, "artifact_find", { projectScope: proj, query: "会员来源" });
  assert.deepEqual(preArts.data.items, []);

  // 5. 登记必要的任务、对象及成果引用（只引用外部位置/版本，不复制原始会员数据）
  const task = await callTool(s1.server, "task_register", { projectScope: proj, taskKey: "member-source-monthly", purpose: "会员来源分析：分析不同来源新增会员数量及后续表现", sourceRef: "ticket://MS-2026-12", operationKey: "ms-task-reg-1" });
  assert.equal(task.status, "ok");
  const taskId = task.data.taskId;
  assert.match(taskId, /^task_/);

  const queryV1Attrs = { owner: "fde-analytics", entryRef: "warehouse://queries/member_source_v1", providerVersion: "q3", grain: "channel_month", constraint: "aggregate_only" };
  const qObj = await callTool(s1.server, "object_register", { projectScope: proj, type: "Resource", objectKey: "query/member-source-monthly", sourceRef: "warehouse://queries/member_source_v1", attributes: queryV1Attrs, operationKey: "ms-obj-q-reg-1" });
  assert.equal(qObj.status, "ok");
  const qId = qObj.data.id;
  assert.match(qId, /^obj_/);

  // Candidate-only alternative query reference (never actually used).
  const candObj = await callTool(s1.server, "object_register", { projectScope: proj, type: "Resource", objectKey: "query/member-source-alt", sourceRef: "warehouse://queries/alt_draft", attributes: { providerVersion: "draft-1", note: "仅评估未采用" }, operationKey: "ms-obj-cand-reg" });
  assert.equal(candObj.status, "ok");

  const statsArt = await callTool(s1.server, "artifact_register", { taskId, artifactKey: "artifact/member-source-stats", batch: "2026-12", sourceRef: "ref://artifacts/member_source_stats@v1", purpose: "会员来源统计成果（聚合引用）", operationKey: "ms-art-stats-reg" });
  assert.equal(statsArt.status, "ok");
  const reportArt = await callTool(s1.server, "artifact_register", { taskId, artifactKey: "artifact/member-source-report", batch: "2026-12", sourceRef: "ref://artifacts/member_source_report@v1", purpose: "会员来源分析报告", operationKey: "ms-art-report-reg" });
  assert.equal(reportArt.status, "ok");
  const briefArt = await callTool(s1.server, "artifact_register", { taskId, artifactKey: "artifact/member-source-brief", batch: "2026-12", sourceRef: "ref://artifacts/member_source_brief@v1", purpose: "会员来源经营简报", operationKey: "ms-art-brief-reg" });
  assert.equal(briefArt.status, "ok");

  // 6. 建立查询、报表、简报之间的实际使用关系（used 链）及候选关系（candidate 不计入已采用）
  const r1 = await callTool(s1.server, "relation_add", { from: { type: "Task", id: taskId, revision: 1 }, kind: "delivered", to: { type: "Artifact", id: reportArt.data.artifactId, revision: 1 }, basisRef: "ref://delivery/ms-2026-12", operationKey: "ms-rel-delivered" });
  assert.equal(r1.status, "ok");
  const r2 = await callTool(s1.server, "relation_add", { from: { type: "Artifact", id: reportArt.data.artifactId, revision: 1 }, kind: "used", to: { type: "Resource", id: qId, revision: 1 }, basisRef: "ref://usage/report-used-query-q3", operationKey: "ms-rel-report-used-q1" });
  assert.equal(r2.status, "ok");
  const r3 = await callTool(s1.server, "relation_add", { from: { type: "Artifact", id: statsArt.data.artifactId, revision: 1 }, kind: "used", to: { type: "Resource", id: qId, revision: 1 }, basisRef: "ref://usage/stats-used-query-q3", operationKey: "ms-rel-stats-used-q1" });
  assert.equal(r3.status, "ok");
  const r4 = await callTool(s1.server, "relation_add", { from: { type: "Artifact", id: briefArt.data.artifactId, revision: 1 }, kind: "used", to: { type: "Artifact", id: reportArt.data.artifactId, revision: 1 }, basisRef: "ref://usage/brief-from-report", operationKey: "ms-rel-brief-used-report" });
  assert.equal(r4.status, "ok");
  // Candidate edge: brief considered alternative query, never used it.
  const rCand = await callTool(s1.server, "relation_add", { from: { type: "Artifact", id: briefArt.data.artifactId, revision: 1 }, kind: "candidate", to: { type: "Resource", id: candObj.data.id, revision: 1 }, basisRef: "ref://considered/alt", operationKey: "ms-rel-cand" });
  assert.equal(rCand.status, "ok");
  // A second candidate edge directly on query@2 later below? Add candidate from brief to query@1 too to prove impact on query@1 doesn't invent extra paths.

  assert.equal(s1.state.dialogInputs.length, dialogCountAfterApprove, "one project approval supported all 10+ operations without per-record dialogs");

  // 7. 记录查询定义的新修订（q3 -> v4，保留修订 1）
  const qV4Attrs = { ...queryV1Attrs, entryRef: "warehouse://queries/member_source_v2", providerVersion: "v4" };
  const rev = await callTool(s1.server, "revision_record", {
    target: { type: "Resource", id: qId, revision: 1 },
    replacementRef: "warehouse://queries/member_source_v2",
    reason: "会员来源归因窗口口径修订 v4",
    attributes: qV4Attrs,
    expectedRevision: 1,
    operationKey: "ms-rev-q-v4",
  });
  assert.equal(rev.status, "ok", JSON.stringify(rev));
  assert.equal(rev.data.revision, 2);
  assert.equal(s1.state.dialogInputs.length, dialogCountAfterApprove, "revision recorded without extra approval prompt");

  // 8. 追溯使用旧修订的下游成果与影响范围
  const traceReport = await callTool(s1.server, "trace_show", { target: { type: "Artifact", id: reportArt.data.artifactId, revision: 1 } });
  assert.equal(traceReport.status, "ok");
  const traceQSteps = traceReport.data.paths.flatMap((p: any) => p.steps).filter((s: any) => s.to.id === qId);
  assert.ok(traceQSteps.length >= 1 && traceQSteps.every((s: any) => s.to.revision === 1 && s.kind === "used"), "report still traces to exact used query revision 1");

  const impactOld = await callTool(s1.server, "impact_show", { target: { type: "Resource", id: qId, revision: 1 } });
  assert.equal(impactOld.status, "ok");
  const affectedByOld = new Set(impactOld.data.paths.map((p: any) => p.end.id));
  assert.ok(affectedByOld.has(reportArt.data.artifactId) && affectedByOld.has(statsArt.data.artifactId) && affectedByOld.has(briefArt.data.artifactId), "old revision impact reaches report, stats and brief via used chain");

  const impactNew = await callTool(s1.server, "impact_show", { target: { type: "Resource", id: qId, revision: 2 } });
  assert.equal(impactNew.status, "ok");
  assert.equal(impactNew.data.paths.some((p: any) => [reportArt.data.artifactId, statsArt.data.artifactId, briefArt.data.artifactId].includes(p.end.id)), false, "new revision v4 is NOT automatically adopted by historical downstream");

  // Verify candidate-only alternative resource has NO used-based impact on brief.
  const impactCand = await callTool(s1.server, "impact_show", { target: { type: "Resource", id: candObj.data.id, revision: 1 } });
  assert.equal(impactCand.data.paths.length, 0, "candidate-only relationship does not count as adopted impact");

  const s1GrantId = s1.server.store.getActiveGrant(s1.server.store.processKey()).grantId;
  // 9. 结束当前会话（关闭 MCP 服务实例）
  s1.server.stop();

  // 10. 新上下文直接调用未重新批准 -> 不继承历史授权
  const s2 = makeServer({ packageRoot: pkgRoot, cwd: realpathSync(ws) });
  t.after(() => s2.server.stop());
  const noInherit = await callTool(s2.server, "task_find", { projectScope: proj, query: "会员来源" });
  assert.equal(noInherit.status, "blocked");
  assert.equal(noInherit.issues[0].code, "SCOPE_DENIED");

  // 11. 新上下文重新批准 -> 按业务键找回原任务与成果
  const ap2 = await s2.server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: proj, candidateRoot: realpathSync(ws) });
  assert.equal(ap2.approved, true);
  const s2GrantId = s2.server.store.getActiveGrant(s2.server.store.processKey()).grantId;
  assert.notEqual(s2GrantId, s1GrantId);

  const foundTask = await callTool(s2.server, "task_find", { projectScope: proj, query: "member-source-monthly" });
  assert.equal(foundTask.data.items.length, 1);
  assert.equal(foundTask.data.items[0].taskId, taskId);
  const foundArts = await callTool(s2.server, "artifact_find", { projectScope: proj, query: "member-source" });
  assert.equal(foundArts.data.items.length, 3);
  const foundQ = await callTool(s2.server, "object_find", { projectScope: proj, type: "Resource", objectKey: "query/member-source-monthly" });
  assert.equal(foundQ.data.items[0].id, qId);
  assert.equal(foundQ.data.items[0].revision, 2);
  assert.equal(foundQ.data.items[0].attributes.providerVersion, "v4");
  const foundQ1 = await callTool(s2.server, "object_find", { projectScope: proj, type: "Resource", objectKey: "query/member-source-monthly", revision: 1 });
  assert.equal(foundQ1.data.items[0].attributes.providerVersion, "q3");

  // 12. 识别已使用版本及需要重新验证的范围（不预置任何内部 ID，全部来自新会话按业务键查询结果）
  const traceNewBrief = await callTool(s2.server, "trace_show", { target: { type: "Artifact", id: briefArt.data.artifactId, revision: 1 } });
  const usedQueryRevs = [...new Set(traceNewBrief.data.paths.flatMap((p: any) => p.steps).filter((s: any) => s.to.id === foundQ.data.items[0].id && s.kind === "used").map((s: any) => s.to.revision))] as number[];
  assert.deepEqual(usedQueryRevs, [1], "brief chain still used query revision 1, not v4");
  const needRevalidate = impactOld.data.paths.filter((p: any) => p.end.type === "Artifact").map((p: any) => ({ id: p.end.id, usedRevision: p.end.revision }));
  assert.ok(needRevalidate.length >= 2 && needRevalidate.every((x: any) => x.usedRevision === 1));

  // Minimal reference rule: workspace contains no copied raw member dataset files.
  const sfdeEntries = readdirSync(join(ws, ".sfde")).sort();
  assert.deepEqual(sfdeEntries, ["workspace.json", "workspace.sqlite"], "only identity and SQLite DB exist; zero raw data copies");
});


test("§5.4 初始化执行中途失败：MCP 调用经 C04 按所有权清理本次自建临时文件，不删除目录原有用户文件", async (t) => {
  const { setWorkspaceInitFaultHookForTests } = await import(pkgUrl("tools/lib/workspace/ops-core.mjs"));
  const dir = temp(t, "sfde-ext02-init-fail-");
  const ws = join(dir, "ws-fail-init");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "user-keep.txt"), "do-not-delete-me");
  const { server } = makeServer({ packageRoot: pkgRoot, cwd: ws });
  const ap = await server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: ws, enterpriseHint: "ent-init-fail" });
  assert.equal(ap.approved, true);
  setWorkspaceInitFaultHookForTests((stage: string) => {
    if (stage === "after_identity_publish") throw new Error("injected failure after identity publish for ownership cleanup check");
  });
  try {
    const r = await callTool(server, "workspace_init", { operationKey: "init-fail-owned" });
    assert.equal(r.status, "failed", JSON.stringify(r));
    assert.equal(existsSync(join(ws, ".sfde")), false, "self-created .sfde removed when empty after rollback cleanup");
    assert.equal(existsSync(join(ws, "user-keep.txt")), true, "pre-existing user file untouched");
    assert.equal(tableCountSafe(ws), 0);
    assert.equal(server.store.getActiveInitApproval(server.store.processKey()), null, "failed one-time token also consumed, never silently reusable");
  } finally {
    setWorkspaceInitFaultHookForTests(null);
    server.stop();
  }
});

function tableCountSafe(root: string): number {
  return existsSync(join(root, ".sfde/workspace.sqlite")) ? tableCount(root, "entities") : 0;
}
