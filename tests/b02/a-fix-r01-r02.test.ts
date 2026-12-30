import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import * as opsCore from "../../tools/src/workspace/ops-core.ts";
import * as storeMod from "../../tools/src/workspace/store.ts";
import { makeBroker, addPolicy, runNamed, repoRoot } from "../helpers/b02-harness.ts";

function tempRoot(prefix: string): string { return mkdtempSync(join(tmpdir(), `sfde-afix-${prefix}-`)); }
const hcFor = (root: string) => ({ baseDir: root, allowedRoots: [root] });
const SPAWN = join(repoRoot, "tests/helpers/b02-bound-spawn.ts");

function spawnOp(name: string, root: string, enterpriseRef: string, argv: [string, string], input: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sfde-afix-spec-"));
  const specPath = join(dir, "spec.json");
  writeFileSync(specPath, JSON.stringify({
    policy: { enterpriseRef, projectScope: "*", allowedRoots: [root], actions: ["*"], sessionId: `sess-${name}` },
    argv,
    envelope: { contractVersion: 1, requestId: `req-${name}-${Math.random().toString(36).slice(2, 7)}`, operationKey: name, input },
  }));
  return new Promise<any>((resolveRun) => {
    const child = spawn(process.execPath, [SPAWN, specPath], { cwd: repoRoot, env: { ...process.env, ...extraEnv } });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("close", (code) => {
      rmSync(dir, { recursive: true, force: true });
      const line = out.trim().split("\n").pop() ?? "";
      try { resolveRun({ code, ...JSON.parse(line) }); } catch { resolveRun({ code, status: "parse_error", raw: out.slice(0, 300), err: err.slice(0, 300) }); }
    });
  });
}

test("R01-T01/T05 同进程两个相同身份并发 init：仅一套完整工作空间且立即可用", async () => {
  for (let round = 0; round < 5; round++) {
    const root = tempRoot("r01t1");
    try {
      const broker = makeBroker();
      const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
      const [r1, r2] = await Promise.all([
        runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: `i1-${round}` }),
        runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: `i2-${round}` }),
      ]);
      assert.equal(r1.status, "ok", JSON.stringify(r1.response));
      assert.equal(r2.status, "ok", JSON.stringify(r2.response));
      assert.equal(r1.data.workspaceId, r2.data.workspaceId, "both share the single workspace identity");
      assert.equal([r1.data.created, r2.data.created].filter(Boolean).length, 1, "exactly one created=true");
      assert.deepEqual(readdirSync(join(root, ".sfde")).sort(), ["workspace.json", "workspace.sqlite"]);
      assert.equal((await runNamed("workspace.inspect", {}, broker, { bindingRef: b })).data.initialized, true);
      assert.equal((await runNamed("workspace.doctor", {}, broker, { bindingRef: b })).status, "ok");
      const tr = await runNamed("task.register", { projectScope: "p1", taskKey: `tk-${round}`, purpose: "p", sourceRef: "s" }, broker, { bindingRef: b, operationKey: `t-${round}` });
      assert.equal(tr.status, "ok");
      assert.equal((await runNamed("task.find", { projectScope: "p1", query: `tk-${round}` }, broker, { bindingRef: b })).data.items.length, 1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("R01-T02 两个独立进程并发 init：失败或后到请求不破坏成功结果（重复验证）", async () => {
  for (let round = 0; round < 5; round++) {
    const root = tempRoot("r01t2");
    try {
      const [a, b] = await Promise.all([
        spawnOp(`pinit-a-${round}`, root, "ent-a", ["workspace", "init"], { layoutVersion: 1 }),
        spawnOp(`pinit-b-${round}`, root, "ent-a", ["workspace", "init"], { layoutVersion: 1 }),
      ]);
      for (const r of [a, b]) assert.equal(r.status, "ok", `both serialized init succeed: ${JSON.stringify(r.response ?? r)}`);
      assert.equal(a.response.data.workspaceId, b.response.data.workspaceId);
      const broker = makeBroker();
      const bind = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
      assert.equal((await runNamed("workspace.doctor", {}, broker, { bindingRef: bind })).status, "ok");
      assert.equal(existsSync(join(root, ".sfde", "workspace.json")), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("R01-T03 不同企业竞争同一目录：不混用身份、不覆盖已成功空间", async () => {
  for (let round = 0; round < 4; round++) {
    const root = tempRoot("r01t3");
    try {
      const [a, b] = await Promise.all([
        spawnOp(`ent-a-${round}`, root, "ent-a", ["workspace", "init"], { layoutVersion: 1 }),
        spawnOp(`ent-b-${round}`, root, "ent-b", ["workspace", "init"], { layoutVersion: 1 }),
      ]);
      const statuses = [a.status, b.status];
      assert.ok(statuses.filter((s) => s === "ok").length === 1, `exactly one enterprise wins init: ${JSON.stringify(statuses)}`);
      const loser = a.status === "ok" ? b : a;
      assert.equal(loser.status, "blocked");
      assert.ok(["SCOPE_DENIED", "IDENTITY_CONFLICT"].includes(loser.response?.issues?.[0]?.code));
      const idFile = JSON.parse(readFileSync(join(root, ".sfde", "workspace.json"), "utf8"));
      const winnerEnt = a.status === "ok" ? "ent-a" : "ent-b";
      assert.equal(idFile.enterpriseRef, winnerEnt, "identity file belongs to single winner");
      const db = new DatabaseSync(join(root, ".sfde", "workspace.sqlite"), { readOnly: true });
      const metaEnt = db.prepare("SELECT value FROM workspace_meta WHERE key='enterprise_ref'").get().value;
      db.close();
      assert.equal(metaEnt, winnerEnt, "db meta matches identity file");
      const broker = makeBroker();
      const wb = addPolicy(broker, { enterpriseRef: winnerEnt, projectScope: "p1", allowedRoots: [root], actions: ["*"] });
      assert.equal((await runNamed("workspace.doctor", {}, broker, { bindingRef: wb })).status, "ok");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("R01-T04 初始化中途注入失败：仅清理自身本次创建的资源，不动用户文件", async () => {
  const hookSetter = (opsCore as any).setWorkspaceInitFaultHookForTests;
  assert.equal(typeof hookSetter, "function", "fault hook available for deterministic failure injection");
  for (const stage of ["after_temp_db", "after_identity_publish"]) {
    const root = tempRoot("r01t4");
    writeFileSync(join(root, "user-keep.txt"), "user-owned");
    mkdirSync(join(root, ".sfde"), { recursive: true });
    writeFileSync(join(root, ".sfde", "user-custom.txt"), "inside-sfde-user-file");
    // Pre-existing partial structure must be refused without deleting user content
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    const partialInit = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: `p-${stage}` });
    assert.equal(partialInit.status, "blocked");
    assert.equal(readFileSync(join(root, ".sfde", "user-custom.txt"), "utf8"), "inside-sfde-user-file");
    rmSync(root, { recursive: true, force: true });

    // Clean uninitialized root with user file; inject failure mid-init
    const cleanRoot = tempRoot("r01t4clean");
    writeFileSync(join(cleanRoot, "user-keep.txt"), "user-owned");
    try {
      let injected = 0;
      const bClean = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [cleanRoot], actions: ["*"] });
      hookSetter((hookStage: string) => { if (hookStage === stage) { injected += 1; throw new Error("INJECTED_INIT_FAULT"); } });
      try {
        const r = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bClean, operationKey: `f-${stage}` });
        assert.ok(r.status === "failed" || r.status === "blocked");
        assert.ok(injected >= 1, `fault hook actually invoked for ${stage}`);
      } finally { hookSetter(null); }
      assert.equal(readFileSync(join(cleanRoot, "user-keep.txt"), "utf8"), "user-owned");
      assert.equal(existsSync(join(cleanRoot, ".sfde", "workspace.json")), false, "no half-published identity left");
      assert.equal(existsSync(join(cleanRoot, ".sfde", "workspace.sqlite")), false, "no partial database left");
      const leftovers = existsSync(join(cleanRoot, ".sfde")) ? readdirSync(join(cleanRoot, ".sfde")) : [];
      assert.deepEqual(leftovers, [], "no init temp files left");
    } finally { rmSync(cleanRoot, { recursive: true, force: true }); }
  }
});

test("R01-T06/S24 重复初始化与并发独立写事务不被误判为可重入", async () => {
  const root = tempRoot("r01t6");
  try {
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    const first = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "i1" });
    const dbPath = join(root, ".sfde", "workspace.sqlite");
    const ino = readFileSync(dbPath).subarray(0, 64).toString("hex");
    const again = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "i2" });
    assert.equal(again.status, "ok");
    assert.equal(again.data.created, false);
    assert.equal(again.data.workspaceId, first.data.workspaceId);
    assert.equal(readFileSync(dbPath).subarray(0, 64).toString("hex"), ino);
    // S24: independent concurrent transactions in same process must serialize (no false reentrant sharing)
    const res = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      runNamed("task.register", { projectScope: "p1", taskKey: `concurrent-${i}`, purpose: "p", sourceRef: "s" }, broker, { bindingRef: b, operationKey: `ct-${i}` })));
    assert.ok(res.every((r) => r.status === "ok"), JSON.stringify(res.map((r) => [r.status, r.issues])));
    assert.equal((await runNamed("task.find", { projectScope: "p1", query: "concurrent-" }, broker, { bindingRef: b })).data.items.length, 6);
    assert.equal(typeof storeMod.withWorkspaceLock, "function", "ALS-scoped non-reentrant lock helper exported");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("R02-T01～T07 企业身份及作用域统一执行（含 build.init/build.check、身份不一致、独立目录、授权收缩重放）", async () => {
  const rootA = tempRoot("r02a");
  const rootIndep = tempRoot("r02ind");
  const rootOther = tempRoot("r02other");
  try {
    const broker = makeBroker();
    const ba = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [rootA], actions: ["*"] });
    const bb = addPolicy(broker, { enterpriseRef: "ent-b", projectScope: "p1", allowedRoots: [rootA], actions: ["*"] });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: ba, operationKey: "ia" })).status, "ok");
    writeFileSync(join(rootA, "input.csv"), "storeCode,period,count\n01,2026-10,987654\n02,2026-10,15\n");
    const hcA = hcFor(rootA);
    // R02-T01: ent-a legal
    const initA = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "build-a" }, broker, { bindingRef: ba, operationKey: "b-a", hostContext: hcA });
    assert.equal(initA.status, "ok", JSON.stringify(initA.response));
    // R02-T02/T03: ent-b build.init/check denied, zero writes, no leak
    const initB = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "build-b" }, broker, { bindingRef: bb, operationKey: "b-b", hostContext: hcA });
    assert.equal(initB.status, "blocked");
    assert.equal(initB.issues[0].code, "SCOPE_DENIED");
    assert.equal(existsSync(join(rootA, "build-b")), false);
    const chkB = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "build-a" }, broker, { bindingRef: bb, hostContext: hcA });
    assert.equal(chkB.status, "blocked");
    assert.equal(chkB.issues[0].code, "SCOPE_DENIED");
    assert.equal(JSON.stringify(chkB.response).includes("987654"), false, "denied build.check leaks no business values");
    // R02-T04: same enterprise but project outside binding scope
    const p2Binding = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p2", allowedRoots: [rootA], actions: ["*"] });
    const projDenied = await runNamed("build.init", { templateRef: "template:comparison-view", projectScope: "p1", inputRef: "input.csv", targetRef: "build-p" }, broker, { bindingRef: p2Binding, operationKey: "b-p", hostContext: hcA });
    assert.equal(projDenied.status, "blocked");
    assert.equal(projDenied.issues[0].code, "SCOPE_DENIED");
    // Input path escape outside binding allowedRoots via hostContext widening must fail
    writeFileSync(join(rootOther, "secret.csv"), "storeCode,period,count\n09,2026-10,1\n");
    const pathEscape = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: join(rootOther, "secret.csv"), targetRef: "build-esc" }, broker, { bindingRef: ba, operationKey: "b-esc", hostContext: { baseDir: rootA, allowedRoots: [rootA, rootOther] } });
    assert.equal(pathEscape.status, "blocked");
    assert.equal(existsSync(join(rootA, "build-esc")), false);
    // R02-T06: independent non-FDE product directory works without workspace init
    writeFileSync(join(rootIndep, "in.csv"), "storeCode,period,count\n01,2026-10,10\n");
    const biInd = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "in.csv", targetRef: "view" }, broker, { bindingRef: addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [rootIndep], actions: ["*"] }), operationKey: "bi-ind", hostContext: hcFor(rootIndep) });
    assert.equal(biInd.status, "ok");
    const bcInd = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "in.csv", targetRef: "view" }, broker, { bindingRef: addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [rootIndep], actions: ["*"] }), hostContext: hcFor(rootIndep) });
    assert.equal(bcInd.status, "ok", JSON.stringify(bcInd.response));
    assert.equal(existsSync(join(rootIndep, ".sfde")), false, "independent directory not forced to create FDE database");
    // R02-T05: DB meta tampered vs identity file -> consistent refusal across ops
    const db = new DatabaseSync(join(rootA, ".sfde", "workspace.sqlite"));
    db.prepare("UPDATE workspace_meta SET value='ws_tampered' WHERE key='workspace_id'").run();
    db.close();
    const affected = await Promise.all([
      runNamed("task.find", { projectScope: "p1", query: "x" }, broker, { bindingRef: ba }),
      runNamed("object.find", { projectScope: "p1", type: "Resource", objectKey: "k" }, broker, { bindingRef: ba }),
      runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "build-t" }, broker, { bindingRef: ba, operationKey: "b-t", hostContext: hcA }),
      runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "build-a" }, broker, { bindingRef: ba, hostContext: hcA }),
      runNamed("artifact.find", { projectScope: "p1", query: "x" }, broker, { bindingRef: ba }),
      runNamed("relation.add", { from: { type: "Task", id: "a", revision: 1 }, kind: "used", to: { type: "Task", id: "b", revision: 1 }, basisRef: "x" }, broker, { bindingRef: ba, operationKey: "rel-mm" }),
      runNamed("trace.show", { target: { type: "Task", id: "a", revision: 1 } }, broker, { bindingRef: ba }),
      runNamed("impact.show", { target: { type: "Task", id: "a", revision: 1 } }, broker, { bindingRef: ba }),
      runNamed("handoff.inspect", { manifestRef: "input.csv" }, broker, { bindingRef: ba }),
      runNamed("workspace.doctor", {}, broker, { bindingRef: ba }),
    ]);
    for (const r of affected) {
      assert.equal(r.status, "blocked", JSON.stringify(r.response));
      assert.ok(["SCOPE_DENIED", "IDENTITY_CONFLICT"].includes(r.issues[0].code), r.issues[0].code);
    }
    assert.equal(existsSync(join(rootA, "build-t")), false);
    // R02-T07: replay after revoke/expire/action shrink must not use old authorization
    const root2 = tempRoot("r02replay");
    try {
      const b2 = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root2], actions: ["*"] });
      await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b2, operationKey: "i2" });
      writeFileSync(join(root2, "in.csv"), "storeCode,period,count\n01,2026-10,5\n");
      await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "in.csv", targetRef: "out" }, broker, { bindingRef: b2, operationKey: "replay-op", hostContext: hcFor(root2) });
      await runNamed("task.register", { projectScope: "p1", taskKey: "rk", purpose: "p", sourceRef: "s" }, broker, { bindingRef: b2, operationKey: "replay-task" });
      broker.revoke(b2);
      const afterRevoke = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "in.csv", targetRef: "out" }, broker, { bindingRef: b2, operationKey: "replay-op", hostContext: hcFor(root2) });
      const taskAfterRevoke = await runNamed("task.register", { projectScope: "p1", taskKey: "rk", purpose: "p", sourceRef: "s" }, broker, { bindingRef: b2, operationKey: "replay-task" });
      assert.equal(afterRevoke.status, "blocked");
      assert.equal(afterRevoke.issues[0].code, "SCOPE_DENIED");
      assert.equal(taskAfterRevoke.status, "blocked");
      const b3 = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root2], actions: ["workspace.read"] });
      await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "in.csv", targetRef: "out" }, broker, { bindingRef: b2, operationKey: "x" });
      const noBuildWrite = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "in.csv", targetRef: "out" }, broker, { bindingRef: b3, operationKey: "replay-op", hostContext: hcFor(root2) });
      assert.equal(noBuildWrite.status, "blocked");
      assert.equal(noBuildWrite.issues[0].code, "SCOPE_DENIED");
    } finally { rmSync(root2, { recursive: true, force: true }); }
  } finally {
    rmSync(rootA, { recursive: true, force: true }); rmSync(rootIndep, { recursive: true, force: true }); rmSync(rootOther, { recursive: true, force: true });
  }
});

test("FIX-C01 并发初始化后的持续使用 & FIX-C02 企业切换与工程构建隔离", async () => {
  const root = tempRoot("fixc1");
  const rootB = tempRoot("fixc2b");
  try {
    const broker = makeBroker();
    const ba = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    // FIX-C01
    await Promise.all([
      runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: ba, operationKey: "ca" }),
      runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: ba, operationKey: "cb" }),
    ]);
    const insp = await runNamed("workspace.inspect", {}, broker, { bindingRef: ba });
    assert.equal(insp.data.identityMatch, true);
    assert.equal((await runNamed("workspace.doctor", {}, broker, { bindingRef: ba })).status, "ok");
    const t = await runNamed("task.register", { projectScope: "p1", taskKey: "fc1-t", purpose: "p", sourceRef: "s1" }, broker, { bindingRef: ba, operationKey: "t1" });
    assert.equal(t.status, "ok");
    const a = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "fc1-r", batch: "2026-11", sourceRef: "file:r1", purpose: "报告" }, broker, { bindingRef: ba, operationKey: "a1" });
    assert.equal(a.status, "ok");
    assert.equal((await runNamed("artifact.find", { projectScope: "p1", query: "报告" }, broker, { bindingRef: ba })).data.items.length, 1);

    // FIX-C02
    await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: addPolicy(broker, { enterpriseRef: "ent-b", projectScope: "p1", allowedRoots: [rootB], actions: ["*"] }), operationKey: "ib" });
    const bb = addPolicy(broker, { enterpriseRef: "ent-b", projectScope: "p1", allowedRoots: [root, rootB], actions: ["*"] });
    // Force root choice: binding allowedRoots[0] is root (ent-a workspace) -> must refuse inspect/build/search
    assert.equal((await runNamed("task.find", { projectScope: "p1", query: "fc1-t" }, broker, { bindingRef: bb })).status, "blocked");
    const bChk = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "x.csv", targetRef: "." }, broker, { bindingRef: bb, hostContext: hcFor(root) });
    assert.equal(bChk.status, "blocked");
    const restoreA = await runNamed("task.find", { projectScope: "p1", query: "fc1-t" }, broker, { bindingRef: ba });
    assert.equal(restoreA.status, "ok");
    assert.equal(restoreA.data.items.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(rootB, { recursive: true, force: true }); }
});
