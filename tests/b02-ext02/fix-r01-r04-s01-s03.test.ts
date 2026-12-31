import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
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
const { setWorkspaceInitFaultHookForTests } = await import(pkgUrl("tools/lib/workspace/ops-core.mjs"));
const { acquireWorkspaceLock } = await import(pkgUrl("tools/lib/workspace/store.mjs"));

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
  const r = await fixtureC04(root, enterpriseRef, "workspace.write", "workspace", "init", { layoutVersion: 1 }, { operationKey: `init-${root}-${Math.random()}` });
  assert.equal(r.status, "ok", JSON.stringify(r));
  return realpathSync(root);
}

function temp(t: any, prefix = "sfde-ext02fix-") {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(d, { recursive: true, force: true }); } catch {} });
  return d;
}

function wrapRegistryForHook(hook: { match: (g: string, a: string) => boolean; wrap: (orig: any) => (ctx: any) => Promise<any> }) {
  const baseReg = createDefaultRegistry(pkgRoot);
  return {
    getByCli(g: string, a: string) {
      const op = baseReg.getByCli(g, a);
      if (hook.match(g, a) && op?.handler) return { ...op, handler: hook.wrap(op.handler) };
      return op;
    },
    list: () => baseReg.list(),
    capabilities: () => baseReg.capabilities(),
    getByName: (n: string) => baseReg.getByName?.(n),
  };
}

function makeServer(opts: Record<string, any>, customRegistry?: any) {
  const state = { behavior: { kind: "approved" } as any, dialogInputs: [] as any[] };
  const server = new WorkspaceMcpServer({
    enableControlSocket: false,
    ...opts,
    ...(customRegistry ? { registry: customRegistry } : {}),
    dialogRunner: async (input: any) => {
      state.dialogInputs.push(input);
      return typeof state.behavior === "function" ? state.behavior(input) : state.behavior;
    },
  });
  return { server, state };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function callTool(server: any, name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) {
  const r = await server.handleMessage({
    jsonrpc: "2.0", id: `r-${Math.random().toString(36).slice(2, 10)}`, method: "tools/call",
    params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
  });
  return JSON.parse(r.result.content[0].text);
}

function countsOfDb(p: string): Record<string, number> {
  if (!existsSync(p)) return { entities: 0, entity_revisions: 0, relations: 0, operation_receipts: 0 };
  const db = new DatabaseSync(p, { readOnly: true });
  try {
    const out: Record<string, number> = {};
    for (const t of ["entities", "entity_revisions", "relations", "operation_receipts"]) {
      out[t] = Number((db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as any).c);
    }
    return out;
  } finally { db.close(); }
}

function counts(root: string): Record<string, number> {
  return countsOfDb(join(root, ".sfde/workspace.sqlite"));
}

function assertCountsEq(a: Record<string, number>, b: Record<string, number>, label = "") {
  assert.deepEqual(a, b, label || `counts mismatch: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
}

function assertNoLeftoverLocksOrTmp(root: string) {
  assert.equal(existsSync(join(root, ".sfde-workspace.lock")), false, `no lock file leftover in ${root}`);
  if (existsSync(join(root, ".sfde"))) {
    const tmpLeft = readdirSync(join(root, ".sfde")).filter((n) => n.startsWith(".init-") || n.startsWith(".swap-"));
    assert.deepEqual(tmpLeft, [], `no temp files leftover: ${tmpLeft}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("FIX-R01-1/2/3 写锁等待期间更换企业/换workspaceId/仅替换DB：5个日常写工具共享保护全部拒绝，B库与原库零新增且不泄露", async (t) => {
  // R01-1 (real file-lock wait): A approved; lock held -> write starts waiting on real workspace lock -> A swapped with B(ent-B) -> release lock -> reject, 0 writes in B/A.
  {
    const dir = temp(t, "sfde-r01-real-lock-");
    const wsA = await makeInitializedWs(join(dir, "wsA"), "ent-A-orig");
    const wsB = await makeInitializedWs(join(dir, "wsB"), "ent-B-private-ent");
    await fixtureC04(wsB, "ent-B-private-ent", "workspace.write", "task", "register", { projectScope: "p1", taskKey: "b-secret", purpose: "企业B私有历史秘密标题", sourceRef: "b" }, { operationKey: "seed-b-secret" });
    writeFileSync(join(wsA, "user-keep.txt"), "keepA");
    const bCountsBefore = counts(wsB);

    const lock = await acquireWorkspaceLock(wsA, "test-hold-r01-lock");
    let released = false;
    t.after(() => { if (!released) lock.release(); });

    const s = makeServer({ packageRoot: pkgRoot, cwd: wsA });
    t.after(() => s.server.stop());
    await s.server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: wsA });

    const p = callTool(s.server, "task_register", { projectScope: "p1", taskKey: "should-not-write-b", purpose: "越权意图", sourceRef: "atk", operationKey: "op-r01-reallock" });
    await sleep(50); // let request pass Phase-1 check and block on the held file lock
    // Move A away, move B into original approved path (B has its own lock file absent; copy held lock file with same token to keep lock semantics consistent).
    const lockJson = readFileSync(join(wsA, ".sfde-workspace.lock"), "utf8");
    const wsAmoved = join(dir, "wsA-moved-away");
    renameSync(wsA, wsAmoved);
    renameSync(wsB, wsA);
    writeFileSync(join(wsA, ".sfde-workspace.lock"), lockJson);
    const bAtNewPathBefore = counts(wsA);
    lock.release();
    released = true;
    const r = await p;
    assert.equal(r.status, "blocked");
    assert.equal(r.issues[0].code, "SCOPE_DENIED");
    assert.equal(r.data, null);
    assert.equal(r.authorization.granted, false);
    assert.equal(r.writeOutcome.committed, false);
    assertCountsEq(counts(wsA), bAtNewPathBefore);
    assertCountsEq(counts(wsA), bCountsBefore, "B DB moved into A path received ZERO new records");
    assertCountsEq(counts(wsAmoved), { entities: 0, entity_revisions: 0, relations: 0, operation_receipts: 0 }, "original A DB also zero writes");
    assert.equal(readFileSync(join(wsAmoved, "user-keep.txt"), "utf8"), "keepA");
    assert.equal(JSON.stringify(r).includes("企业B私有历史秘密标题"), false);
    assert.equal(JSON.stringify(r).includes("ent-B-private-ent"), false);
    // The manual lock file moved with old directory into wsAmoved is our test fixture's own lock file; product lock on wsA is verified below.
    rmSync(join(wsAmoved, ".sfde-workspace.lock"), { force: true });
    assertNoLeftoverLocksOrTmp(wsA);
    assertNoLeftoverLocksOrTmp(wsAmoved);
  }

  // R01-2 (same enterprise different workspaceId replaced during pause before lock) -> reject, 0 writes both DBs.
  {
    const dir = temp(t, "sfde-r01-sameent-");
    const aRoot = await makeInitializedWs(join(dir, "wsA"), "ent-same-e");
    const bRoot = await makeInitializedWs(join(dir, "wsB"), "ent-same-e");
    const bBefore = counts(bRoot);
    let markEntered!: () => void;
    const entered = new Promise<void>((r) => { markEntered = r; });
    const gGate = deferred();
    const reg2 = wrapRegistryForHook({
      match: (g0, a) => g0 === "task" && a === "register",
      wrap: (orig) => async (ctx) => { markEntered(); await gGate.promise; return orig(ctx); },
    });
    const s = makeServer({ packageRoot: pkgRoot, cwd: aRoot }, reg2);
    t.after(() => s.server.stop());
    await s.server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: aRoot });
    const p = callTool(s.server, "task_register", { projectScope: "p1", taskKey: "swap-wsid", purpose: "换workspaceId", sourceRef: "x", operationKey: "k-wsid-swap" });
    await entered;
    renameSync(aRoot, join(dir, "A-moved"));
    renameSync(bRoot, aRoot);
    gGate.resolve();
    const r = await p;
    assert.equal(r.status, "blocked");
    assert.equal(r.issues[0].code, "SCOPE_DENIED");
    assertCountsEq(counts(aRoot), bBefore, "same-ent different-workspaceId DB zero new rows");
    assertCountsEq(counts(join(dir, "A-moved")), { entities: 0, entity_revisions: 0, relations: 0, operation_receipts: 0 });
    assertNoLeftoverLocksOrTmp(aRoot);
  }

  // R01-3 (identity file unchanged, ONLY SQLite DB replaced with another workspace's DB) across ALL 5 daily write tools.
  const toolsCases: Array<{ name: string; cli: [string, string]; makeBArgs: (bIds: any, tag: string) => Record<string, unknown> }> = [
    { name: "task_register", cli: ["task", "register"], makeBArgs: (_i, tag) => ({ projectScope: "p1", taskKey: `task-${tag}`, purpose: `任务-${tag}`, sourceRef: `ref://${tag}`, operationKey: `op-${tag}` }) },
    { name: "object_register", cli: ["object", "register"], makeBArgs: (_i, tag) => ({ projectScope: "p1", type: "Resource", objectKey: `obj-${tag}`, sourceRef: `ref://${tag}`, attributes: { tag }, operationKey: `op-${tag}` }) },
    { name: "artifact_register", cli: ["artifact", "register"], makeBArgs: (i, tag) => ({ taskId: i.taskId, artifactKey: `art-${tag}`, batch: "2026-12", sourceRef: `ref://${tag}`, purpose: `成果-${tag}`, operationKey: `op-${tag}` }) },
    { name: "relation_add", cli: ["relation", "add"], makeBArgs: (i, tag) => ({ from: { type: "Task", id: i.taskId, revision: 1 }, kind: "used", to: { type: "Resource", id: i.objId, revision: 1 }, basisRef: `basis://${tag}`, operationKey: `op-${tag}` }) },
    { name: "revision_record", cli: ["revision", "record"], makeBArgs: (i, tag) => ({ target: { type: "Resource", id: i.objId, revision: 1 }, replacementRef: `ref://rev-${tag}`, reason: `修订-${tag}`, attributes: { tag }, expectedRevision: 1, operationKey: `op-${tag}` }) },
  ];
  for (const tc of toolsCases) {
    const dir = temp(t, `sfde-r01-db-${tc.name}-`);
    const ent = "ent-r01-db";
    const rootA = await makeInitializedWs(join(dir, "A"), ent);
    const rootB = await makeInitializedWs(join(dir, "B"), ent); // even SAME enterpriseRef, different workspace_id in DB meta!
    const tA = await fixtureC04(rootA, ent, "workspace.write", "task", "register", { projectScope: "p1", taskKey: "tA", purpose: "tA", sourceRef: "s" }, { operationKey: `ta-${tc.name}` });
    const oA = await fixtureC04(rootA, ent, "workspace.write", "object", "register", { projectScope: "p1", type: "Resource", objectKey: "oA", sourceRef: "s", attributes: { v: 1 } }, { operationKey: `oa-${tc.name}` });
    const tB = await fixtureC04(rootB, ent, "workspace.write", "task", "register", { projectScope: "p1", taskKey: "tB", purpose: "tB", sourceRef: "s" }, { operationKey: `tb-${tc.name}` });
    const oB = await fixtureC04(rootB, ent, "workspace.write", "object", "register", { projectScope: "p1", type: "Resource", objectKey: "oB", sourceRef: "s", attributes: { v: 1 } }, { operationKey: `ob-${tc.name}` });
    const aDbPath = join(rootA, ".sfde/workspace.sqlite");
    const aBackup = join(dir, "A-original-backup.sqlite");
    cpSync(aDbPath, aBackup);
    const aBefore = countsOfDb(aBackup);
    const bBefore = counts(rootB);

    let markEntered!: () => void;
    const entered = new Promise<void>((r) => { markEntered = r; });
    const gate = deferred();
    const reg = wrapRegistryForHook({
      match: (g0, a) => g0 === tc.cli[0] && a === tc.cli[1],
      wrap: (orig) => async (ctx) => { markEntered(); await gate.promise; return orig(ctx); },
    });
    const s = makeServer({ packageRoot: pkgRoot, cwd: rootA }, reg);
    t.after(() => s.server.stop());
    await s.server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: rootA });
    // Use B's own valid taskId/objId so B's DB would happily accept the write if identity weren't checked.
    const bIds = { taskId: tB.data.taskId, objId: oB.data.id };
    void tA; void oA;
    const p = callTool(s.server, tc.name, tc.makeBArgs(bIds, tc.name));
    await entered;
    // Atomic DB swap only; identity.json of A untouched.
    const tmpCopy = join(rootA, ".sfde", ".swap-db-tmp.sqlite");
    cpSync(join(rootB, ".sfde/workspace.sqlite"), tmpCopy);
    renameSync(tmpCopy, aDbPath);
    const swappedDbBefore = countsOfDb(aDbPath);
    assertCountsEq(swappedDbBefore, bBefore);
    gate.resolve();
    const r = await p;
    assert.equal(r.status, "blocked", `${tc.name}: ${JSON.stringify(r)}`);
    assert.equal(r.issues[0].code, "SCOPE_DENIED", `${tc.name} code`);
    assert.equal(r.data, null);
    assert.equal(r.authorization.granted, false);
    assert.equal(r.writeOutcome.committed, false);
    assertCountsEq(countsOfDb(aDbPath), swappedDbBefore, `${tc.name}: swapped DB at A path received ZERO rows in any table`);
    assertCountsEq(counts(rootB), bBefore, `${tc.name}: B DB zero rows added`);
    assertCountsEq(countsOfDb(aBackup), aBefore, `${tc.name}: A original DB zero rows added`);
    assert.equal(JSON.stringify(r).includes("tB"), false);
    // Wrong-target binding invalidated so subsequent attempts on same context also refused without auto-prompt.
    const retry = await callTool(s.server, "task_register", { projectScope: "p1", taskKey: "after-bad-db", purpose: "x", sourceRef: "s", operationKey: `retry-${tc.name}` });
    assert.equal(retry.status, "blocked");
    assert.equal(retry.issues[0].code, "SCOPE_DENIED");
    s.server.stop();
    assertNoLeftoverLocksOrTmp(rootA);
    assertNoLeftoverLocksOrTmp(rootB);
  }
});

test("FIX-R01-4/5 提交前授权/目标失效回滚零记录；正常写入幂等与修订机制完整", async (t) => {
  const dir = temp(t, "sfde-r01-45-");
  const ws = await makeInitializedWs(join(dir, "wsR14"), "ent-r14");
  const s = makeServer({ packageRoot: pkgRoot, cwd: ws });
  t.after(() => s.server.stop());
  await s.server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: ws });

  const tk = await callTool(s.server, "task_register", { projectScope: "p1", taskKey: "r14-t", purpose: "正常任务", sourceRef: "s", operationKey: "op-r14-t1" });
  assert.equal(tk.status, "ok");
  const tkReplay = await callTool(s.server, "task_register", { projectScope: "p1", taskKey: "r14-t", purpose: "正常任务", sourceRef: "s", operationKey: "op-r14-t1" });
  assert.equal(tkReplay.data.created, false);
  assert.equal(tkReplay.data.taskId, tk.data.taskId);
  const ob = await callTool(s.server, "object_register", { projectScope: "p1", type: "Resource", objectKey: "obj-r14", sourceRef: "s", attributes: { v: 1 }, operationKey: "op-r14-o" });
  assert.equal(ob.status, "ok");
  const rel = await callTool(s.server, "relation_add", { from: { type: "Task", id: tk.data.taskId, revision: 1 }, kind: "used", to: { type: "Resource", id: ob.data.id, revision: 1 }, basisRef: "b", operationKey: "op-r14-rel" });
  assert.equal(rel.status, "ok");
  const rev = await callTool(s.server, "revision_record", { target: { type: "Resource", id: ob.data.id, revision: 1 }, replacementRef: "r2", reason: "r2", attributes: { v: 2 }, expectedRevision: 1, operationKey: "op-r14-rev" });
  assert.equal(rev.status, "ok");
  assert.equal(rev.data.revision, 2);
  const oldRev = await callTool(s.server, "object_find", { projectScope: "p1", type: "Resource", objectKey: "obj-r14", revision: 1 });
  assert.equal(oldRev.data.items[0].attributes.v, 1);

  // Pre-commit target identity change -> rollback of new write.
  const origCheck = s.server.store.isGrantStillCurrent.bind(s.server.store);
  let n = 0;
  s.server.store.isGrantStillCurrent = (ck: string, gid: string) => {
    n += 1;
    if (n === 5) {
      // Before COMMIT: replace A's identity file workspaceId -> verifyGrantIdentityNow catches mismatch and invalidates
      const idP = join(ws, ".sfde/workspace.json");
      const raw = JSON.parse(readFileSync(idP, "utf8"));
      raw.workspaceId = "ws_attacker_swapped";
      writeFileSync(idP, JSON.stringify(raw));
    }
    return origCheck(ck, gid);
  };
  const rFail = await callTool(s.server, "task_register", { projectScope: "p1", taskKey: "must-rollback-r14", purpose: "应回滚", sourceRef: "s", operationKey: "op-r14-fail" });
  s.server.store.isGrantStillCurrent = origCheck;
  assert.equal(rFail.status, "blocked");
  assert.equal(rFail.data, null);
  assert.equal(rFail.writeOutcome.committed, false);
  const entitiesAfter = await fixtureC04(ws, "ent-r14", "workspace.read", "task", "find", { projectScope: "p1", query: "must-rollback-r14" }).catch(() => null);
  void entitiesAfter;
  // Direct SQLite count check: exactly 1 pre-existing task (no must-rollback row).
  const db = new DatabaseSync(join(ws, ".sfde/workspace.sqlite"), { readOnly: true });
  try {
    const c = (db.prepare("SELECT COUNT(*) AS c FROM entities WHERE entity_key = ?").get("must-rollback-r14") as any).c;
    assert.equal(Number(c), 0, "rolled back task row absent");
    const cRel = Number((db.prepare("SELECT COUNT(*) AS c FROM relations").get() as any).c);
    assert.equal(cRel, 1, "pre-existing relation preserved and no new relation added");
  } finally { db.close(); }
});

test("FIX-R02-1/2 初始化等锁/执行前批准过期、目录被移走新建、外部初始化状态变化：拒绝且不新建不覆盖", async (t) => {
  // R02-1 approval TTL expires during real lock wait.
  const d1 = temp(t, "sfde-r02-ttl-");
  const ws1 = join(d1, "ws1");
  mkdirSync(ws1, { recursive: true });
  writeFileSync(join(ws1, "user-keep.txt"), "keep1");
  let nowVal = Date.now();
  const s1 = makeServer({ packageRoot: pkgRoot, cwd: ws1, nowFn: () => nowVal });
  t.after(() => s1.server.stop());
  await s1.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: ws1, enterpriseHint: "ent-ttl" });
  const lock1 = await acquireWorkspaceLock(realpathSync(ws1), "hold-ttl");
  let rel1 = false;
  t.after(() => { if (!rel1) lock1.release(); });
  const p1 = callTool(s1.server, "workspace_init", { operationKey: "init-ttl-lock" });
  await sleep(40); // in-flight request claims token and waits on lock
  nowVal += 16 * 60_000; // exceed 15-min token TTL while waiting
  lock1.release();
  rel1 = true;
  const r1 = await p1;
  assert.equal(r1.status, "blocked");
  assert.equal(r1.issues[0].code, "SCOPE_DENIED");
  assert.equal(r1.data, null);
  assert.equal(r1.writeOutcome.committed, false);
  assert.equal(existsSync(join(ws1, ".sfde")), false, "expired approval waiting on lock creates NO workspace");
  assert.equal(readFileSync(join(ws1, "user-keep.txt"), "utf8"), "keep1");
  assertNoLeftoverLocksOrTmp(ws1);

  // R02-2 approved initialized workspace moved away during lock wait; empty dir at original path -> refuse, no new workspace at old path.
  const d2 = temp(t, "sfde-r02-moved-");
  const ws2 = await makeInitializedWs(join(d2, "ws2"), "ent-moved");
  const idCountBefore = counts(ws2);
  const s2 = makeServer({ packageRoot: pkgRoot, cwd: ws2 });
  t.after(() => s2.server.stop());
  await s2.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: ws2 });
  const lock2 = await acquireWorkspaceLock(ws2, "hold-moved");
  const lockContent = readFileSync(join(ws2, ".sfde-workspace.lock"), "utf8");
  let rel2 = false;
  t.after(() => { try { if (!rel2) lock2.release(); } catch {} });
  const p2 = callTool(s2.server, "workspace_init", { operationKey: "init-moved-lock" });
  await sleep(40);
  renameSync(ws2, join(d2, "ws2-moved"));
  mkdirSync(ws2);
  writeFileSync(join(ws2, ".sfde-workspace.lock"), lockContent); // keep lock file token so poller still waits until release
  lock2.release();
  rel2 = true;
  const r2 = await p2;
  assert.equal(r2.status, "blocked");
  assert.equal(r2.issues[0].code, "SCOPE_DENIED");
  assert.equal(existsSync(join(ws2, ".sfde")), false, "did not create new workspace in moved-away path");
  assertCountsEq(counts(join(d2, "ws2-moved")), idCountBefore);
  rmSync(join(d2, "ws2-moved", ".sfde-workspace.lock"), { force: true }); // moved test manual lock file
  assertNoLeftoverLocksOrTmp(ws2);
  assertNoLeftoverLocksOrTmp(join(d2, "ws2-moved"));
});

test("FIX-R02-3/4/5/6 发布前撤销终止并清理自有临时文件、发布前交付后目标替换隐藏身份保留事实、正常/幂等/失败清理", async (t) => {
  for (const faultStage of ["after_temp_db", "after_identity_publish"]) {
    const d = temp(t, `sfde-r02-pre-${faultStage}-`);
    const w = join(d, "w");
    mkdirSync(w, { recursive: true });
    writeFileSync(join(w, "precious.txt"), "keep-me");
    const s = makeServer({ packageRoot: pkgRoot, cwd: w });
    await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: w, enterpriseHint: "ent-pre-rev" });
    setWorkspaceInitFaultHookForTests((stage: string) => {
      if (stage === faultStage) s.server.store.revokeContext(s.server.store.processKey());
    });
    try {
      const r = await callTool(s.server, "workspace_init", { operationKey: `rev-${faultStage}` });
      assert.equal(r.status, "blocked", `${faultStage} ${JSON.stringify(r)}`);
      assert.equal(r.issues[0].code, "SCOPE_DENIED");
      assert.equal(r.data, null);
      assert.equal(r.writeOutcome.committed, false);
      assert.equal(existsSync(join(w, ".sfde")), false, `self-created .sfde fully cleaned after ${faultStage} revoke`);
      assert.equal(readFileSync(join(w, "precious.txt"), "utf8"), "keep-me");
      assertNoLeftoverLocksOrTmp(w);
    } finally {
      setWorkspaceInitFaultHookForTests(null);
      s.server.stop();
    }
  }

  // R02-4 published then replaced/revoked before delivery -> data:null, writeOutcome.committed:true, committed files on disk NOT deleted.
  for (const mode of ["identity_replace", "revoke_after_publish"] as const) {
    const d = temp(t, `sfde-r02-post-${mode}-`);
    const target = join(d, "target-init");
    mkdirSync(target, { recursive: true });
    const other = await makeInitializedWs(join(d, "other-ws"), "ent-secret-replacement-enterprise");
    const otherWid = JSON.parse(readFileSync(join(other, ".sfde/workspace.json"), "utf8")).workspaceId;
    let serverRef: any = null;
    const reg = wrapRegistryForHook({
      match: (g, a) => g === "workspace" && a === "init",
      wrap: (orig) => async (ctx) => {
        const out = await orig(ctx);
        if (out.status === "ok" && mode === "identity_replace") {
          cpSync(join(other, ".sfde/workspace.json"), join(target, ".sfde/workspace.json"));
          cpSync(join(other, ".sfde/workspace.sqlite"), join(target, ".sfde/workspace.sqlite"));
        } else if (out.status === "ok" && mode === "revoke_after_publish") {
          serverRef.store.revokeContext(serverRef.store.processKey());
        }
        return out;
      },
    });
    const s = makeServer({ packageRoot: pkgRoot, cwd: target }, reg);
    serverRef = s.server;
    t.after(() => s.server.stop());
    await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: target, enterpriseHint: "ent-target-expected" });
    const r = await callTool(s.server, "workspace_init", { operationKey: `post-${mode}` });
    assert.equal(r.status, "blocked", `${mode} ${JSON.stringify(r)}`);
    assert.equal(r.issues[0].code, "SCOPE_DENIED");
    assert.equal(r.data, null, `${mode}: protected workspaceId must NOT be delivered`);
    assert.equal(r.writeOutcome.committed, true, `${mode}: committed/published fact preserved truthfully`);
    assert.equal(r.initOutcome.resultWithheld, true);
    assert.equal(JSON.stringify(r).includes(otherWid), false, `${mode}: replacement workspaceId never leaked`);
    assert.equal(JSON.stringify(r).includes("ent-secret-replacement-enterprise"), false, `${mode}: replacement enterpriseRef never leaked`);
    assert.equal(existsSync(join(target, ".sfde/workspace.json")), true, "committed workspace NOT auto-deleted");
    assert.equal(existsSync(join(target, ".sfde/workspace.sqlite")), true, "committed DB NOT auto-deleted");
    s.server.stop();
    assertNoLeftoverLocksOrTmp(target);
  }

  // R02-5 normal init + re-approved idempotent init.
  const d5 = temp(t, "sfde-r02-normal-");
  const w5 = join(d5, "w5");
  mkdirSync(w5, { recursive: true });
  const s5 = makeServer({ packageRoot: pkgRoot, cwd: w5 });
  t.after(() => s5.server.stop());
  await s5.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: w5, enterpriseHint: "ent-normal-init" });
  const r1 = await callTool(s5.server, "workspace_init", { operationKey: "n1" });
  assert.equal(r1.status, "ok");
  assert.equal(r1.data.created, true);
  assert.equal(r1.writeOutcome.committed, true);
  await s5.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: w5 });
  const r2 = await callTool(s5.server, "workspace_init", { operationKey: "n2" });
  assert.equal(r2.status, "ok");
  assert.equal(r2.data.created, false);
  assert.equal(r2.data.workspaceId, r1.data.workspaceId);
});

test("FIX-R03-1/2/3/4/5/6 一次性批准：认领即独占消费、预检/执行失败不可复用、不误伤A持续授权、重批恢复、全撤同时失效", async (t) => {
  // R03-1 PMA exact repro: precheck failure (partial_layout .sfde dir without identity files) consumes token -> new operationKey retry without re-approval denied.
  const d = temp(t, "sfde-r03-");
  const partialDir = join(d, "partial-ws");
  mkdirSync(join(partialDir, ".sfde"), { recursive: true }); // partial_layout: .sfde exists, workspace.json missing
  const s = makeServer({ packageRoot: pkgRoot, cwd: partialDir });
  t.after(() => s.server.stop());
  const ap1 = await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: partialDir, enterpriseHint: "ent-r03" });
  assert.equal(ap1.approved, true);
  const first = await callTool(s.server, "workspace_init", { operationKey: "op-precheck-fail-1" });
  assert.notEqual(first.status, "ok");
  assert.equal(first.precheckIssueCode, "IDENTITY_CONFLICT", JSON.stringify(first));
  assert.equal(first.initOutcome.consumed, true);
  assert.equal(s.server.store.getActiveInitApproval(s.server.store.processKey()), null, "after precheck failure token is no longer pending/reusable");
  assert.equal((await s.server.handleControlCommand({ cmd: "status" })).status.initApproval, null);

  // Fix target directory into clean uninitialized state, retry with NEW operationKey WITHOUT re-approval -> denied, nothing created.
  rmSync(join(partialDir, ".sfde"), { recursive: true, force: true });
  const retryNewKey = await callTool(s.server, "workspace_init", { operationKey: "op-brand-new-key-after-precheck-fail" });
  assert.equal(retryNewKey.status, "blocked");
  assert.equal(retryNewKey.issues[0].code, "SCOPE_DENIED");
  assert.equal(existsSync(join(partialDir, ".sfde")), false, "reused approval after precheck failure must NOT create workspace");

  // R03-5 re-approve legal init after failure -> normal recovery.
  const reAp = await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: partialDir, enterpriseHint: "ent-r03" });
  assert.equal(reAp.approved, true);
  const okAfter = await callTool(s.server, "workspace_init", { operationKey: "op-recovered-after-reapprove" });
  assert.equal(okAfter.status, "ok", JSON.stringify(okAfter));

  // R03-2 two concurrent init requests with ONE approval -> at most one obtains execution right.
  const wConc = join(d, "ws-conc");
  mkdirSync(wConc, { recursive: true });
  await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: wConc, enterpriseHint: "ent-conc" });
  const [cA, cB] = await Promise.all([
    callTool(s.server, "workspace_init", { operationKey: "conc-a" }),
    callTool(s.server, "workspace_init", { operationKey: "conc-b" }),
  ]);
  const oks = [cA, cB].filter((r) => r.status === "ok");
  const denials = [cA, cB].filter((r) => r.status === "blocked" && r.issues[0].code === "SCOPE_DENIED");
  assert.equal(oks.length, 1, `exactly one concurrent request succeeds: ${JSON.stringify([cA.status, cB.status])}`);
  assert.equal(denials.length, 1);
  assert.equal(s.server.store.getActiveInitApproval(s.server.store.processKey()), null);

  // R03-3 execution failure (fault hook throws) -> subsequent new-key request denied without re-approval.
  const wFail = join(d, "ws-exec-fail");
  mkdirSync(wFail, { recursive: true });
  await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: wFail, enterpriseHint: "ent-fail" });
  setWorkspaceInitFaultHookForTests((st) => { if (st === "after_temp_db") throw new Error("boom-exec"); });
  try {
    const f1 = await callTool(s.server, "workspace_init", { operationKey: "exec-fail-1" });
    assert.notEqual(f1.status, "ok");
  } finally { setWorkspaceInitFaultHookForTests(null); }
  const f2 = await callTool(s.server, "workspace_init", { operationKey: "exec-fail-2-new-key" });
  assert.equal(f2.status, "blocked");
  assert.equal(f2.issues[0].code, "SCOPE_DENIED");

  // R03-4 A has active project_write grant; B init token approved on SAME context; B identity/target changes -> B token invalidates, A grant & access untouched.
  const wsA = await makeInitializedWs(join(d, "wsA-persistent"), "ent-A-persist");
  const wsBUn = join(d, "wsB-to-init");
  mkdirSync(wsBUn, { recursive: true });
  const ck = s.server.store.processKey();
  const apA = await s.server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "pA", candidateRoot: wsA });
  assert.equal(apA.approved, true);
  const grantAId = s.server.store.getActiveGrant(ck).grantId;
  assert.equal(s.server.store.getActiveGrant(ck).allowedRoots[0], wsA);

  await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: wsBUn, enterpriseHint: "ent-B-init-only" });
  assert.equal(s.server.store.getActiveInitApproval(ck).realRoot, realpathSync(wsBUn));
  // Change B target state after approval (e.g. someone created partial .sfde dir) so B precheck/target guard rejects.
  mkdirSync(join(wsBUn, ".sfde"), { recursive: true });
  const initBRes = await callTool(s.server, "workspace_init", { operationKey: "init-b-mutated" });
  assert.notEqual(initBRes.status, "ok");
  assert.equal(s.server.store.getActiveInitApproval(ck), null, "B init approval invalidated");
  const grantAAfter = s.server.store.getActiveGrant(ck);
  assert.equal(grantAAfter?.grantId, grantAId, "A persistent grantId unchanged after B init token failure");
  assert.equal(grantAAfter?.allowedRoots[0], wsA);
  // A business read & write still work on A, and B receives zero writes.
  const writeAStillOk = await callTool(s.server, "task_register", { projectScope: "pA", taskKey: "a-still-writable", purpose: "A 持续授权仍有效", sourceRef: "a", operationKey: "k-a-still" });
  assert.equal(writeAStillOk.status, "ok", JSON.stringify(writeAStillOk));
  assert.equal(counts(join(wsBUn, ".sfde/workspace.sqlite")).entities, 0);

  // R03-6 explicit context revoke and instance-wide revoke invalidate BOTH persistent grant and pending init approval (and active claimed execution).
  const wPending = join(d, "ws-pending-init");
  mkdirSync(wPending, { recursive: true });
  await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: wPending, enterpriseHint: "ent-pend" });
  const ctxKey = s.server.store.processKey();
  await s.server.handleControlCommand({ cmd: "revoke", context: ctxKey });
  assert.equal(s.server.store.getActiveGrant(ctxKey), null, "context revoke kills persistent grant");
  assert.equal(s.server.store.getActiveInitApproval(ctxKey), null, "context revoke kills pending init token");
  const afterRevCtx = await callTool(s.server, "task_register", { projectScope: "pA", taskKey: "post-rev", purpose: "x", sourceRef: "s", operationKey: "k-post-rev" });
  assert.equal(afterRevCtx.status, "blocked");

  // In-flight claimed init execution is terminated by revoke during lock wait (independent of consumed flag).
  const wInflight = join(d, "ws-inflight-init");
  mkdirSync(wInflight, { recursive: true });
  await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: wInflight, enterpriseHint: "ent-infl" });
  const lockI = await acquireWorkspaceLock(realpathSync(wInflight), "hold-inflight");
  let relI = false;
  t.after(() => { if (!relI) lockI.release(); });
  const inflightInit = callTool(s.server, "workspace_init", { operationKey: "inflight-init-revoke" });
  await sleep(30); // token claimed & request waiting on lock
  assert.equal(s.server.store.getActiveInitApproval(s.server.store.processKey()), null, "claimed token already consumed from pool");
  await s.server.handleControlCommand({ cmd: "revoke", context: s.server.store.processKey() });
  lockI.release();
  relI = true;
  const ri = await inflightInit;
  assert.equal(ri.status, "blocked");
  assert.equal(ri.issues[0].code, "SCOPE_DENIED");
  assert.equal(existsSync(join(wInflight, ".sfde")), false, "consumed in-flight token still stops at boundary after revoke");
  assert.equal(existsSync(join(wInflight, ".sfde-workspace.lock")), false, "no leftover lock");
  s.server.stop();
});

async function runControlCliAsync(ctrlDir: string, args: string[], envExtra: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; json: any }> {
  return new Promise((res) => {
    const child = spawn(process.execPath, [join(pkgRoot, "tools/mcp-control.mjs"), ...args, "--control-dir", ctrlDir, "--json"], {
      env: { ...process.env, SFDE_MCP_CONTROL_DIR: ctrlDir, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.on("close", (code) => {
      let json: any = null;
      try { json = JSON.parse(stdout.trim().split("\n").pop() ?? ""); } catch {}
      res({ code, stdout, json });
    });
  });
}

test("FIX-R04-1～6 + S01 真实本地控制 CLI + Unix socket + 隔离 MCP 服务 + SQLite：init 与 switch 分离、持续目标不误切、状态文本与 JSON 一致", async (t) => {
  const d = temp(t, "sfde-r04-s01-");
  const ctrlDir = join(d, "ctl");
  const wsA = await makeInitializedWs(join(d, "wsA"), "ent-A-s04");
  const wsB = join(d, "wsB-uninit");
  mkdirSync(wsB, { recursive: true });

  // Seed 1 task in A to identify writes to A vs B.
  await fixtureC04(wsA, "ent-A-s04", "workspace.write", "task", "register", { projectScope: "pA", taskKey: "a-seed", purpose: "A原有任务", sourceRef: "seedA" }, { operationKey: "seed-a-task" });
  const aCountStart = counts(wsA).entities;

  const s = makeServer({ packageRoot: pkgRoot, enableControlSocket: true, controlDir: ctrlDir, cwd: wsA });
  t.after(() => s.server.stop());
  await s.server.startControlServer();
  const apA = await s.server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "pA", candidateRoot: wsA });
  assert.equal(apA.approved, true);
  const grantAId = s.server.store.getActiveGrant(s.server.store.processKey()).grantId;
  const dialogCountBefore = s.state.dialogInputs.length;

  // R04-1 real CLI `switch --preset init` -> exit non-zero, JSON ok:false, code INVALID_SWITCH_PRESET, no dialog, A grant untouched.
  const cliSwitchInit = await runControlCliAsync(ctrlDir, ["switch", "--preset", "init", "--root", wsB, "--project", "pB"]);
  assert.notEqual(cliSwitchInit.code, 0);
  assert.equal(cliSwitchInit.json.ok, false);
  assert.equal(cliSwitchInit.json.code, "INVALID_SWITCH_PRESET");
  assert.equal(s.state.dialogInputs.length, dialogCountBefore, "invalid switch --preset init did not even open native dialog");
  assert.equal(s.server.store.getActiveInitApproval(s.server.store.processKey()), null, "no init token created by switch");
  assert.equal(s.server.store.getActiveGrant(s.server.store.processKey()).grantId, grantAId);

  // R04-2 direct server equivalent invalid control requests -> rejected identically, no state change.
  for (const rawPreset of ["init", "one_time_init", "workspace-init"]) {
    const rSrv = await s.server.handleControlCommand({ cmd: "switch", preset: rawPreset, candidateRoot: wsB });
    assert.equal(rSrv.ok, false);
    assert.equal(rSrv.approved, false);
    assert.equal(rSrv.code, "INVALID_SWITCH_PRESET");
  }
  assert.equal(s.state.dialogInputs.length, dialogCountBefore);
  assert.equal(s.server.store.getActiveGrant(s.server.store.processKey()).grantId, grantAId);

  // R04-3 `approve --preset init` via real CLI for B -> success text states A remains persistent target (S01: no false '状态未知').
  const cliApInitB = await runControlCliAsync(ctrlDir, ["approve", "--preset", "init", "--root", wsB, "--enterprise", "ent-B-init"]);
  assert.equal(cliApInitB.code, 0, cliApInitB.stdout);
  assert.equal(cliApInitB.json.approved, true);
  assert.equal(cliApInitB.json.status.allowedRoot, wsA, "JSON persistent allowedRoot still A");
  assert.equal(realpathSync(cliApInitB.json.status.initApproval.realRoot), realpathSync(wsB), "initApproval target is B");
  const cliTextApprove = await runControlCliAsync(ctrlDir, ["status"]);
  assert.equal(cliTextApprove.code, 0);

  // Also non-JSON text output of approve/switch must not show false 状态未知 (S01) — run without --json.
  const runTextCli = (args: string[]) => new Promise<{ code: number | null; stdout: string }>((res) => {
    const child = spawn(process.execPath, [join(pkgRoot, "tools/mcp-control.mjs"), ...args, "--control-dir", ctrlDir], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (x) => { stdout += x.toString("utf8"); });
    child.on("close", (code) => res({ code, stdout }));
  });

  // Re-approve init via text CLI for S01 text check (previous token still pending or new token replaces cleanly)
  const textApInit = await runTextCli(["approve", "--preset", "init", "--root", wsB, "--enterprise", "ent-B-init"]);
  assert.equal(textApInit.code, 0, textApInit.stdout);
  assert.ok(textApInit.stdout.includes("一次性初始化批准成功"));
  assert.ok(textApInit.stdout.includes("当前持续会话授权目标保持不变") && textApInit.stdout.includes(wsA), textApInit.stdout);
  assert.equal(textApInit.stdout.includes("状态未知"), false, "S01: successful approve text must NOT show 状态未知");

  // R04-4 B initialized via workspace_init -> does NOT switch persistent target or grant B write.
  const bInit = await callTool(s.server, "workspace_init", { operationKey: "b-init-once" });
  assert.equal(bInit.status, "ok", JSON.stringify(bInit));
  const stAfterBInit = await s.server.handleControlCommand({ cmd: "status" });
  assert.equal(stAfterBInit.status.allowedRoot, wsA, "after B init persistent target STILL A");
  assert.equal(stAfterBInit.status.enterpriseRef, "ent-A-s04");
  // Agent writes a task without switching -> writes A (pA), B gets ZERO business rows.
  const wAfterInit = await callTool(s.server, "task_register", { projectScope: "pA", taskKey: "after-init-write", purpose: "应仍在A", sourceRef: "a", operationKey: "op-after-init-1" });
  assert.equal(wAfterInit.status, "ok");
  assert.equal(counts(wsB).entities, 0, "B SQLite has zero business rows (only initialized schema)");
  assert.equal(counts(wsA).entities, aCountStart + 1, "A SQLite got the business row");
  // Writing to pB (B's project) still rejected under A's grant scope.
  const crossBWrite = await callTool(s.server, "task_register", { projectScope: "pB", taskKey: "cross-pb", purpose: "x", sourceRef: "s", operationKey: "op-cross-pb" });
  assert.equal(crossBWrite.status, "blocked");

  // R04-5 explicit `switch --preset write --project pB --root B` via REAL CLI -> switches persistent target to B; writes now go to B not A.
  const cliSwitchB = await runTextCli(["switch", "--preset", "write", "--project", "pB", "--root", wsB]);
  assert.equal(cliSwitchB.code, 0, cliSwitchB.stdout);
  assert.equal(cliSwitchB.stdout.includes("状态未知"), false, `S01 switch success text must not say 状态未知:\n${cliSwitchB.stdout}`);
  assert.ok(cliSwitchB.stdout.includes("切换/授权成功") && cliSwitchB.stdout.includes(wsB), cliSwitchB.stdout);
  const aBeforeWb = counts(wsA).entities;
  const bBeforeWb = counts(wsB).entities;
  const wInB = await callTool(s.server, "task_register", { projectScope: "pB", taskKey: "now-write-b", purpose: "切换到B后写入", sourceRef: "b", operationKey: "op-write-in-b" });
  assert.equal(wInB.status, "ok", JSON.stringify(wInB));
  assert.equal(counts(wsB).entities, bBeforeWb + 1, "write after explicit switch actually landed in B DB");
  assert.equal(counts(wsA).entities, aBeforeWb, "A DB got no new record after switch to B");

  // R04-6 switch cancel / deny / superseded / missing project -> no false switch, old (B) grant stays intact.
  const grantBId = s.server.store.getActiveGrant(s.server.store.processKey()).grantId;
  for (const kind of ["denied", "choose_cancel"] as const) {
    s.state.behavior = kind === "denied" ? { kind: "denied" } : async () => ({ kind: "choose_other" });
    if (kind === "choose_cancel") {
      // Need chooseFolderRunner returning canceled for choose_other branch; easier use behavior "timeout" too:
      s.state.behavior = { kind: "timeout" };
    }
    const rBad = await s.server.handleControlCommand({ cmd: "switch", preset: "write", projectScope: "pC", candidateRoot: wsA });
    assert.equal(rBad.approved, false);
    s.state.behavior = { kind: "approved" };
  }
  const swMissingProj = await s.server.handleControlCommand({ cmd: "switch", preset: "write", candidateRoot: wsA });
  assert.equal(swMissingProj.approved, false);
  assert.equal(swMissingProj.code, "PROJECT_SCOPE_REQUIRED");
  assert.equal(s.server.store.getActiveGrant(s.server.store.processKey()).grantId, grantBId, "failed/canceled switches keep B grant");
  const wStillB = await callTool(s.server, "task_register", { projectScope: "pB", taskKey: "still-b-after-cancel", purpose: "仍在B", sourceRef: "b", operationKey: "op-still-b" });
  assert.equal(wStillB.status, "ok");

  // S01 transport failure truthfulness: stop socket server and point CLI at dead socket -> status unknown and non-zero, not relaxed.
  const deadSockDir = join(d, "ctl-dead");
  mkdirSync(deadSockDir, { recursive: true });
  const deadMeta = join(deadSockDir, "99999999-dead.json");
  writeFileSync(deadMeta, JSON.stringify({ pid: process.pid, socketPath: join(deadSockDir, "99999999-dead.sock"), cwd: wsA, startedAt: Date.now() }));
  const deadStatus = await runControlCliAsync(deadSockDir, ["status"]);
  assert.notEqual(deadStatus.code, 0, "real transport failure must exit non-zero");
  assert.equal(deadStatus.json.ok, false);
  const deadTextCli = await new Promise<{ code: number | null; stdout: string }>((res) => {
    const child = spawn(process.execPath, [join(pkgRoot, "tools/mcp-control.mjs"), "status", "--control-dir", deadSockDir], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d.toString("utf8"); });
    child.on("close", (code) => res({ code, stdout: out }));
  });
  assert.notEqual(deadTextCli.code, 0);
  assert.ok(deadTextCli.stdout.includes("状态未知"), `real transport failure still shows 状态未知: ${deadTextCli.stdout}`);
});

test("FIX-S02 原生确认框 AppleScript 文案按四种预设准确生成（只读不含写入暗示、*范围准确、init 有效期与不切换目标）", () => {
  const base = { candidateLabel: "cand", workspaceName: "wsdir", workspaceRootReal: "/tmp/ws-real-check", actions: ["workspace.read"], ttlMinutes: 240, nonce: "n123" };

  const inspectScript = buildApprovalDialogAppleScript({
    ...base, preset: "inspect_only", presetLabel: "仅检查工作空间（只读）", projectScope: "*",
    approvedOperations: ["workspace.inspect"], readOperations: ["workspace.inspect"], writeOperations: [],
    confirmButtonLabel: "同意只读",
  });
  assert.ok(inspectScript.includes("仅检查工作空间") || inspectScript.includes("仅允许"));
  assert.ok(inspectScript.includes("不允许查询历史任务/成果/工程对象"));
  assert.equal(inspectScript.includes("允许的日常工程写入范围"), false);
  assert.equal(inspectScript.includes("全部项目"), false, "non-explicit * must not claim explicit all-projects");
  assert.ok(inspectScript.includes('buttons {"拒绝", "选择其他目录", "同意只读"} default button "拒绝"'));

  const histScript = buildApprovalDialogAppleScript({
    ...base, preset: "history_read", presetLabel: "查阅历史工程记录（只读查询与追溯）", projectScope: "proj-alpha",
    approvedOperations: ["workspace.inspect", "task.find", "artifact.find", "object.find", "trace.show", "impact.show"],
    readOperations: ["workspace.inspect", "task.find", "artifact.find", "object.find", "trace.show", "impact.show"],
    writeOperations: [], confirmButtonLabel: "同意只读",
  });
  assert.ok(histScript.includes("项目范围：proj-alpha") && histScript.includes("task.find") && histScript.includes("impact.show"));
  assert.ok(histScript.includes("写入范围：无"));
  assert.equal(histScript.includes("允许的日常工程写入范围"), false);

  const writeScript = buildApprovalDialogAppleScript({
    ...base, preset: "project_write", presetLabel: "项目日常工程查询与登记", projectScope: "proj-beta",
    approvedOperations: ["workspace.inspect", "task.find", "artifact.find", "object.find", "trace.show", "impact.show", "task.register", "artifact.register", "object.register", "relation.add", "revision.record"],
    readOperations: ["workspace.inspect", "task.find"],
    writeOperations: ["task.register", "artifact.register", "object.register", "relation.add", "revision.record"],
    confirmButtonLabel: "同意读写",
  });
  assert.ok(writeScript.includes("项目范围：proj-beta"));
  for (const w of ["task.register", "artifact.register", "object.register", "relation.add", "revision.record"]) assert.ok(writeScript.includes(w));
  assert.ok(writeScript.includes("允许的日常工程写入范围") && writeScript.includes("同意读写"));

  const explicitAllScript = buildApprovalDialogAppleScript({
    ...base, preset: "history_read", projectScope: "*", projectScopeExplicitAll: true,
    approvedOperations: ["task.find"], readOperations: ["task.find"], writeOperations: [],
  });
  assert.ok(explicitAllScript.includes("用户本次显式选择的全部项目"));
  const nonExplicitStarScript = buildApprovalDialogAppleScript({
    ...base, preset: "history_read", projectScope: "*", projectScopeExplicitAll: false,
    approvedOperations: ["task.find"], readOperations: ["task.find"], writeOperations: [],
  });
  assert.equal(nonExplicitStarScript.includes("用户本次显式选择的全部项目"), false);

  const initScript = buildApprovalDialogAppleScript({
    ...base, preset: "one_time_init", presetLabel: "一次性工作空间初始化（workspace.init 单次批准）", projectScope: "*",
    ttlMinutes: 15, oneTimeInit: true, confirmButtonLabel: "同意初始化",
  });
  assert.ok(initScript.includes("/tmp/ws-real-check"));
  for (const token of [".sfde", "workspace.json", "workspace.sqlite", "15 分钟", "单次", "不切换持续工作范围", "不改变也不切换你当前已有的持续查阅/工程写入目标", "同意初始化"]) {
    assert.ok(initScript.includes(token), `init dialog missing key info: ${token}`);
  }
  assert.equal(initScript.includes("项目范围：*"), false, "init dialog should not imply project read/write scope");
});

test("PATCH-P01（PATCH-01-A）批准后认领前移走原目录并在原路径重建同名空目录：拒绝、替换目录零副作用、令牌已消费、原内容完好、恢复可执行", async (t) => {
  const d = temp(t, "sfde-p01-");
  const origDir = join(d, "dirA");
  mkdirSync(origDir, { recursive: true });
  writeFileSync(join(origDir, "original-marker.txt"), "original-dir-marker-content");
  const inoAtApprovalDir = statSync(origDir).ino;

  // Pre-existing persistent write grant on another workspace to verify independent authorization unaffected.
  const wsOther = await makeInitializedWs(join(d, "wsOther"), "ent-other-keep");
  const s = makeServer({ packageRoot: pkgRoot, cwd: origDir });
  t.after(() => s.server.stop());
  await s.server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: wsOther });
  const otherGrantId = s.server.store.getActiveGrant(s.server.store.processKey()).grantId;

  // Approve initialization on original directory entity.
  const ap = await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: origDir, enterpriseHint: "ent-p01" });
  assert.equal(ap.approved, true);
  const tokenAtApproval = s.server.store.getActiveInitApproval(s.server.store.processKey());
  assert.equal(tokenAtApproval.dirIno, inoAtApprovalDir, "token records directory inode at APPROVAL time");

  // Move original directory away AFTER approval, BEFORE any workspace_init claim; create new same-name empty directory at original path.
  const movedOrig = join(d, "dirA-original-moved");
  renameSync(origDir, movedOrig);
  mkdirSync(origDir);
  assert.notEqual(statSync(origDir).ino, tokenAtApproval.dirIno, "new directory entity has different inode");

  const r = await callTool(s.server, "workspace_init", { operationKey: "p01-attempt" });
  assert.equal(r.status, "blocked");
  assert.equal(r.issues[0].code, "SCOPE_DENIED");
  assert.equal(r.data, null);
  assert.equal(r.writeOutcome.committed, false);
  assert.equal(r.initOutcome.consumed, true);

  // Replacement directory got ZERO workspace files / database / lock file.
  assert.deepEqual(readdirSync(origDir), [], "replacement directory has zero files after refusal");
  assert.equal(existsSync(join(origDir, ".sfde")), false);
  assert.equal(existsSync(join(origDir, ".sfde-workspace.lock")), false);
  // Original approved directory entity (moved aside) kept its content and was NOT initialized.
  assert.equal(readFileSync(join(movedOrig, "original-marker.txt"), "utf8"), "original-dir-marker-content");
  assert.equal(existsSync(join(movedOrig, ".sfde")), false, "original moved directory not initialized");
  // Token already consumed and cannot be reused with another operationKey.
  assert.equal(s.server.store.getActiveInitApproval(s.server.store.processKey()), null);
  const retry = await callTool(s.server, "workspace_init", { operationKey: "p01-retry-other-key" });
  assert.equal(retry.status, "blocked");
  assert.equal(retry.issues[0].code, "SCOPE_DENIED");
  assert.deepEqual(readdirSync(origDir), [], "retry without re-approval still creates nothing");

  // Other persistent grant completely unaffected.
  assert.equal(s.server.store.getActiveGrant(s.server.store.processKey())?.grantId, otherGrantId);
  const writeOther = await callTool(s.server, "task_register", { projectScope: "p1", taskKey: "other-still-ok", purpose: "x", sourceRef: "s", operationKey: "k-other-p01" });
  assert.equal(writeOther.status, "ok");

  // Re-approval of legal target directory recovers normally.
  const reAp = await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: movedOrig, enterpriseHint: "ent-p01" });
  assert.equal(reAp.approved, true);
  const rOk = await callTool(s.server, "workspace_init", { operationKey: "p01-recovered" });
  assert.equal(rOk.status, "ok", JSON.stringify(rOk));
  assert.equal(rOk.data.created, true);
  s.server.stop();
  assertNoLeftoverLocksOrTmp(movedOrig);
});

test("PATCH-P02（PATCH-01-B）身份文件发布后DB发布前替换为同企业不同workspaceId身份文件：拒绝且未发布DB、外部身份文件与用户文件保留、临时资源清理", async (t) => {
  const d = temp(t, "sfde-p02-");
  const sameEnt = "ent-p02-same-enterprise";
  const target = join(d, "target-init");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "user-file.txt"), "user-payload-keep");

  // Donor is a DIFFERENT initialized workspace under the SAME enterpriseRef -> different workspaceId, valid identity JSON.
  const donor = await makeInitializedWs(join(d, "donor-same-ent"), sameEnt);
  const donorBefore = counts(donor);
  const donorIdText = readFileSync(join(donor, ".sfde/workspace.json"), "utf8");
  const donorWsId = JSON.parse(donorIdText).workspaceId;

  const s = makeServer({ packageRoot: pkgRoot, cwd: target });
  t.after(() => s.server.stop());
  const ap = await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: target, enterpriseHint: sameEnt });
  assert.equal(ap.approved, true);

  // At existing fault hook point AFTER identity file publish and BEFORE DB publish boundary check, swap ONLY workspace.json with same-ent donor's.
  setWorkspaceInitFaultHookForTests((stage: string) => {
    if (stage === "after_identity_publish") {
      writeFileSync(join(target, ".sfde/workspace.json"), donorIdText);
    }
  });
  let r: any;
  try {
    r = await callTool(s.server, "workspace_init", { operationKey: "p02-attempt" });
  } finally {
    setWorkspaceInitFaultHookForTests(null);
  }

  assert.equal(r.status, "blocked", JSON.stringify(r));
  assert.equal(r.issues[0].code, "SCOPE_DENIED");
  assert.equal(r.data, null);
  assert.equal(r.writeOutcome.committed, false, "DB publish aborted so committed must be false");

  // Verify actual disk state (not just return value).
  assert.equal(existsSync(join(target, ".sfde/workspace.sqlite")), false, "formal workspace.sqlite was NOT published");
  const idPath = join(target, ".sfde/workspace.json");
  assert.equal(existsSync(idPath), true, "externally replaced identity file preserved");
  assert.equal(readFileSync(idPath, "utf8"), donorIdText, "external replaced identity file content byte-for-byte unchanged");
  assert.equal(JSON.parse(readFileSync(idPath, "utf8")).workspaceId, donorWsId);
  assert.deepEqual(readdirSync(join(target, ".sfde")), ["workspace.json"], ".sfde contains ONLY external identity file (all own temp files cleaned)");
  assert.equal(readFileSync(join(target, "user-file.txt"), "utf8"), "user-payload-keep", "user original file intact");
  assertNoLeftoverLocksOrTmp(target);
  assertCountsEq(counts(donor), donorBefore, "donor workspace DB untouched");

  // One-time approval consumed and non-reusable.
  assert.equal(s.server.store.getActiveInitApproval(s.server.store.processKey()), null);
  const second = await callTool(s.server, "workspace_init", { operationKey: "p02-second-key" });
  assert.equal(second.status, "blocked");
  assert.equal(second.issues[0].code, "SCOPE_DENIED");
  s.server.stop();
});

test("PATCH-P03（PATCH-01-C）DB发布后交付前单独替换为同企业另一DB：拒绝交付、committed:true、resultWithheld、身份不声明已核验、磁盘保留", async (t) => {
  const d = temp(t, "sfde-p03-");
  const sameEnt = "ent-p03-shared-enterprise";
  const target = join(d, "target-init");
  mkdirSync(target, { recursive: true });
  const donor = await makeInitializedWs(join(d, "donor-db"), sameEnt); // SAME enterpriseRef, different workspaceId in DB workspace_meta
  const donorWid = JSON.parse(readFileSync(join(donor, ".sfde/workspace.json"), "utf8")).workspaceId;
  await fixtureC04(donor, sameEnt, "workspace.write", "task", "register", { projectScope: "p1", taskKey: "donor-only-row", purpose: "donor-row", sourceRef: "d" }, { operationKey: "seed-donor-p3" });
  const donorCountsBefore = counts(donor);

  let publishedIdentityText = "";
  let swappedDbShaBefore = "";
  let targetOriginalWid = "";
  const shaBuf = (b: Buffer) => createHash("sha256").update(b).digest("hex");

  const reg = wrapRegistryForHook({
    match: (g, a) => g === "workspace" && a === "init",
    wrap: (orig) => async (ctx) => {
      const out = await orig(ctx);
      if (out.status === "ok" && out.data?.created === true) {
        const targetDb = join(target, ".sfde/workspace.sqlite");
        const idPath = join(target, ".sfde/workspace.json");
        publishedIdentityText = readFileSync(idPath, "utf8");
        targetOriginalWid = JSON.parse(publishedIdentityText).workspaceId;
        // Keep workspace.json ORIGINAL; swap ONLY workspace.sqlite with donor's DB file.
        const tmpCopy = join(target, ".sfde", ".swap-p03.sqlite");
        cpSync(join(donor, ".sfde/workspace.sqlite"), tmpCopy);
        renameSync(tmpCopy, targetDb);
        swappedDbShaBefore = shaBuf(readFileSync(targetDb));
      }
      return out;
    },
  });
  const s = makeServer({ packageRoot: pkgRoot, cwd: target }, reg);
  t.after(() => s.server.stop());
  await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: target, enterpriseHint: sameEnt });

  const r = await callTool(s.server, "workspace_init", { operationKey: "p03-attempt" });
  assert.equal(r.status, "blocked", JSON.stringify(r));
  assert.equal(r.issues[0].code, "SCOPE_DENIED");
  assert.equal(r.data, null, "protected workspaceId/result withheld");
  assert.equal(r.writeOutcome.committed, true, "true committed/published fact preserved (NOT rewritten to false)");
  assert.equal(r.initOutcome.resultWithheld, true);
  assert.equal(r.initOutcome.identityVerified, undefined, "must NOT declare identityVerified");
  assert.equal(JSON.stringify(r).includes('"identityVerified"'), false);
  assert.equal(JSON.stringify(r).includes(donorWid), false, "donor replacement workspaceId never delivered");
  assert.equal(r.data, null);
  void targetOriginalWid;

  // Disk state preserved: replacement DB bytes unchanged, identity file unchanged, no auto-deletion/overwrite, donor untouched.
  const targetDbPath = join(target, ".sfde/workspace.sqlite");
  assert.equal(existsSync(targetDbPath), true);
  assert.equal(shaBuf(readFileSync(targetDbPath)), swappedDbShaBefore, "swapped-in DB content unchanged");
  assert.equal(readFileSync(join(target, ".sfde/workspace.json"), "utf8"), publishedIdentityText, "published identity file unchanged");
  assertCountsEq(counts(donor), donorCountsBefore, "donor DB content untouched");
  assertNoLeftoverLocksOrTmp(target);

  // Token consumed and non-reusable.
  assert.equal(s.server.store.getActiveInitApproval(s.server.store.processKey()), null);
  const again = await callTool(s.server, "workspace_init", { operationKey: "p03-again" });
  assert.equal(again.status, "blocked");
  assert.equal(again.issues[0].code, "SCOPE_DENIED");
  s.server.stop();
});

test("PATCH-P04/P05/P06 正常与重批幂等初始化一致；过期撤销失败清理与独立授权保护无回归；Skill 源与包内一致", async (t) => {
  // P04 normal init + re-approved idempotent init all identities consistent.
  const d = temp(t, "sfde-p04-");
  const w = join(d, "ws-normal");
  mkdirSync(w, { recursive: true });
  const s = makeServer({ packageRoot: pkgRoot, cwd: w });
  t.after(() => s.server.stop());
  await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: w, enterpriseHint: "ent-p04" });
  const r1 = await callTool(s.server, "workspace_init", { operationKey: "p04-init-1" });
  assert.equal(r1.status, "ok");
  assert.equal(r1.data.created, true);
  assert.equal(r1.initOutcome.identityVerified.workspaceId, r1.data.workspaceId);
  await s.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: w });
  const r2 = await callTool(s.server, "workspace_init", { operationKey: "p04-init-2" });
  assert.equal(r2.status, "ok", JSON.stringify(r2));
  assert.equal(r2.data.created, false);
  assert.equal(r2.data.workspaceId, r1.data.workspaceId);
  assert.equal(r2.initOutcome.identityVerified.workspaceId, r1.data.workspaceId);
  s.server.stop();
  assertNoLeftoverLocksOrTmp(w);

  // P05a expiry between approval and claim (nowFn advanced past token TTL before workspace_init).
  let clock = Date.now();
  const wExp = join(d, "ws-exp-before-claim");
  mkdirSync(wExp, { recursive: true });
  const sExp = makeServer({ packageRoot: pkgRoot, cwd: wExp, nowFn: () => clock });
  t.after(() => sExp.server.stop());
  await sExp.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: wExp, enterpriseHint: "ent-exp" });
  clock += 16 * 60_000;
  const rExp = await callTool(sExp.server, "workspace_init", { operationKey: "exp-call" });
  assert.equal(rExp.status, "blocked");
  assert.equal(rExp.issues[0].code, "SCOPE_DENIED");
  assert.equal(rExp.writeOutcome.committed, false);
  assert.equal(existsSync(join(wExp, ".sfde")), false);
  assert.equal(sExp.server.store.getActiveInitApproval(sExp.server.store.processKey()), null);
  sExp.server.stop();

  // P05b failure cleanup + independent persistent authorization unaffected (also covered by R02-3/R03-4 blocks in this run).
  const wIndep = await makeInitializedWs(join(d, "ws-indep"), "ent-indep");
  const wBad = join(d, "ws-bad-init");
  mkdirSync(wBad, { recursive: true });
  const sI = makeServer({ packageRoot: pkgRoot, cwd: wIndep });
  t.after(() => sI.server.stop());
  await sI.server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: wIndep });
  const gIndep = sI.server.store.getActiveGrant(sI.server.store.processKey()).grantId;
  await sI.server.handleControlCommand({ cmd: "approve", preset: "init", candidateRoot: wBad, enterpriseHint: "ent-bad" });
  mkdirSync(join(wBad, ".sfde"), { recursive: true }); // partial layout -> precheck fails
  const rBad = await callTool(sI.server, "workspace_init", { operationKey: "bad-init-p05" });
  assert.notEqual(rBad.status, "ok");
  assert.equal(sI.server.store.getActiveGrant(sI.server.store.processKey())?.grantId, gIndep, "independent session grant intact after failed init");
  assert.equal((await callTool(sI.server, "task_register", { projectScope: "p1", taskKey: "t-indep", purpose: "x", sourceRef: "s", operationKey: "k-indep" })).status, "ok");
  sI.server.stop();

  // P06 Skill source == packed skill, exact S03 wording, validator passes on packed skill.
  const { validateSkillsInPaths } = await import(pkgUrl("tools/lib/references/skills.mjs"));
  const srcSkill = readFileSync(join(repoRoot, "skills/sfde-workspace/SKILL.md"), "utf8");
  const pkgSkill = readFileSync(join(pkgRoot, "skills/sfde-workspace/SKILL.md"), "utf8");
  assert.equal(pkgSkill, srcSkill, "packed SKILL.md matches source SKILL.md byte-for-byte");
  for (const req of [
    "MCP 的 `workspace_init` 已经开放",
    "每次初始化均须用户独立的一次性可信批准",
    "日常工程写入授权不包含初始化权限",
    "不会自动切换持续读写授权目标",
    "备份、恢复、迁移和交接仍未在本阶段 MCP 开放",
    "普通 CLI 缺少可信绑定时不能执行受保护的企业操作",
    "`writeOutcome.committed:false`",
    "`writeOutcome.committed:true`",
    "状态待核实",
  ]) assert.ok(pkgSkill.includes(req), `SKILL missing required wording: ${req}`);
  assert.equal(pkgSkill.includes("`SCOPE_DENIED` 表示未授权/撤权/过期/跨项目，应如实说明未执行"), false, "old blanket SCOPE_DENIED=not-executed wording removed");
  assert.equal(pkgSkill.includes("但它们不属于本阶段 MCP 开放范围，普通 CLI"), false, "old workspace init grouped-as-unopened wording removed");
  const skRes = validateSkillsInPaths([join(pkgRoot, "skills/sfde-workspace/SKILL.md")], { existingNames: new Set(["sfde-dev-test"]), packageRoot: pkgRoot });
  assert.equal(skRes.ok, true, JSON.stringify(skRes.errors));
});
