import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { makeBroker, addPolicy, runNamed, repoRoot } from "../helpers/b02-harness.ts";
import * as buildOps from "../../tools/src/build/ops.ts";

const BOUND_SPAWN = join(repoRoot, "tests/helpers/b02-bound-spawn.ts");
const hc = (root: string) => ({ baseDir: root, allowedRoots: [root] });
const tempRoot = (p: string) => mkdtempSync(join(tmpdir(), `sfde-b02patch-${p}-`));
const CSV = "storeCode,period,count\n01,2026-10,25\n02,2026-10,15\n03,2026-10,\n";
const FIVE_FILES = ["template.json", "data.json", "render.mjs", "report.html", ".sfde-build-receipt.json"];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function setupBuildEnv(prefix: string) {
  const root = tempRoot(prefix);
  const broker = makeBroker();
  const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
  writeFileSync(join(root, "input.csv"), CSV);
  return { root, broker, b, cleanup() { rmSync(root, { recursive: true, force: true }); } };
}

function shaOfFiles(targetDir: string, names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of names) out[n] = readFileSync(join(targetDir, n)).toString("base64");
  return out;
}

function runSpawn(specPath: string): Promise<{ status: string; code: string | null }> {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [BOUND_SPAWN, specPath], { cwd: repoRoot });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", () => {
      try {
        const j = JSON.parse(out.trim());
        res({ status: j.status, code: j.response?.issues?.[0]?.code ?? null });
      } catch (e) { rej(new Error(`spawn parse failed: ${out} / ${err} / ${e}`)); }
    });
  });
}

function writeBuildSpawnSpec(root: string, name: string, envelope: Record<string, unknown>): string {
  const p = join(root, `spec-${name}.json`);
  writeFileSync(p, JSON.stringify({
    requestId: `req-${name}`, policy: { allowedRoots: [root], enterpriseRef: "ent-a", projectScope: "p1" },
    argv: ["build", "init"], envelope, hostContext: hc(root),
  }));
  return p;
}

// ---------------- PATCH-01 ----------------

test("PATCH-01-T01/T07 两独立进程多轮竞争同一全新目标：至少一方成功且最终工程完整可核、非占有方不报错删除", async () => {
  for (let round = 0; round < 3; round++) {
    const env = await setupBuildEnv(`t01-${round}`);
    try {
      const keys = ["ka", "kb", "kc", "kd"].map((k) => `${k}-${round}`);
      const specs = keys.map((k) => writeBuildSpawnSpec(env.root, k, { operationKey: k, input: { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" } }));
      const results = await Promise.all(specs.map(runSpawn));
      assert.ok(results.some((r) => r.status === "ok"), `at least one succeeds: ${JSON.stringify(results)}`);
      for (const r of results) {
        if (r.status !== "ok") assert.deepEqual(r, { status: "blocked", code: "TARGET_EXISTS" }, `loser must be clean TARGET_EXISTS not WRITE_FAILED: ${JSON.stringify(r)}`);
      }
      const target = join(env.root, "out");
      for (const f of FIVE_FILES) assert.equal(existsSync(join(target, f)), true, `missing ${f}`);
      const chk = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" }, env.broker, { bindingRef: env.b, hostContext: hc(env.root) });
      assert.equal(chk.status, "ok", JSON.stringify(chk.response));
      assert.equal(chk.data.validation.valid, true);
    } finally { env.cleanup(); }
  }
});

test("PATCH-01-T02 受控交错：A 检查后暂缓（before_lock）→ B 完成并确认 5 文件 → A 恢复，B 的全部产物保持不变", async () => {
  const setHook = (buildOps as any).setBuildInitTestHookForTests;
  assert.equal(typeof setHook, "function", "controlled interleaving hook setBuildInitTestHookForTests required");
  const env = await setupBuildEnv("t02");
  const aAtHook = deferred(), releaseA = deferred();
  let hookFired = 0;
  try {
    setHook(async (stage: string, info: { operationKey?: string }) => {
      if (stage === "before_lock" && info.operationKey === "op-A") {
        hookFired += 1;
        aAtHook.resolve();
        await releaseA.promise;
      }
    });
    const inputA = { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" };
    const pA = runNamed("build.init", inputA, env.broker, { bindingRef: env.b, operationKey: "op-A", hostContext: hc(env.root) });
    await aAtHook.promise;
    const bRes = await runNamed("build.init", inputA, env.broker, { bindingRef: env.b, operationKey: "op-B", hostContext: hc(env.root) });
    assert.equal(bRes.status, "ok", JSON.stringify(bRes.response));
    const target = join(env.root, "out");
    for (const f of FIVE_FILES) assert.equal(existsSync(join(target, f)), true, `B file ${f} must exist before A resumes`);
    const beforeSha = shaOfFiles(target, FIVE_FILES);
    releaseA.resolve();
    const aRes = await pA;
    assert.equal(hookFired, 1, "controlled pause hook actually executed");
    assert.notEqual(aRes.status, "ok");
    assert.equal(aRes.status, "blocked");
    assert.equal(aRes.issues[0].code, "TARGET_EXISTS");
    assert.deepEqual(shaOfFiles(target, FIVE_FILES), beforeSha, "B's 5 files byte-identical after A resumes");
    const chk = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" }, env.broker, { bindingRef: env.b, hostContext: hc(env.root) });
    assert.equal(chk.status, "ok");
    assert.equal(chk.data.validation.valid, true);
  } finally { setHook(null); releaseA.resolve(); env.cleanup(); }
});

test("PATCH-01-T03 相同 operationKey 重复与并发调用保持幂等且不破坏已有工程", async () => {
  const env = await setupBuildEnv("t03");
  try {
    const input = { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" };
    const r1 = await runNamed("build.init", input, env.broker, { bindingRef: env.b, operationKey: "same-key", hostContext: hc(env.root) });
    assert.equal(r1.status, "ok");
    assert.equal(r1.data.created, true);
    const before = shaOfFiles(join(env.root, "out"), FIVE_FILES);
    const [c1, c2] = await Promise.all([
      runNamed("build.init", input, env.broker, { bindingRef: env.b, operationKey: "same-key", hostContext: hc(env.root) }),
      runNamed("build.init", input, env.broker, { bindingRef: env.b, operationKey: "same-key", hostContext: hc(env.root) }),
    ]);
    assert.equal(c1.status, "ok", JSON.stringify(c1.response));
    assert.equal(c2.status, "ok", JSON.stringify(c2.response));
    assert.equal(c1.data.created, false);
    assert.equal(c2.data.created, false);
    assert.deepEqual(shaOfFiles(join(env.root, "out"), FIVE_FILES), before);
    // Six concurrent same-key same-input requests on a brand-new target must ALL return ok (1 created:true, rest created:false) without in-flight TARGET_EXISTS
    const conc6 = await Promise.all(Array.from({ length: 6 }, () =>
      runNamed("build.init", { ...input, targetRef: "out-conc6" }, env.broker, { bindingRef: env.b, operationKey: "conc-same-key", hostContext: hc(env.root) })));
    assert.ok(conc6.every((r) => r.status === "ok"), `all in-flight same-key callers must get replay ok: ${JSON.stringify(conc6.map((r) => [r.status, r.issues?.[0]?.code]))}`);
    assert.equal(conc6.filter((r) => r.data.created === true).length, 1);
    assert.equal(conc6.filter((r) => r.data.created === false).length, 5);
  } finally { env.cleanup(); }
});

test("PATCH-01-T04 不同操作键不同输入竞争同一目标：无静默覆盖、无混合产物，恰一份输入与产物一致", async () => {
  const setHook = (buildOps as any).setBuildInitTestHookForTests;
  const env = await setupBuildEnv("t04");
  try {
    writeFileSync(join(env.root, "in-a.csv"), "storeCode,period,count\n01,2026-10,11\n");
    writeFileSync(join(env.root, "in-b.csv"), "storeCode,period,count\n01,2026-10,99\n");
    // Sequential controlled race via hook: A pauses before lock, B runs to completion, then A resumes with different input/key
    const aAtHook = deferred(), releaseA = deferred();
    setHook(async (stage: string, info: { operationKey?: string }) => {
      if (stage === "before_lock" && info.operationKey === "key-A") { aAtHook.resolve(); await releaseA.promise; }
    });
    const pA = runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "in-a.csv", targetRef: "out" }, env.broker, { bindingRef: env.b, operationKey: "key-A", hostContext: hc(env.root) });
    await aAtHook.promise;
    const rB = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "in-b.csv", targetRef: "out" }, env.broker, { bindingRef: env.b, operationKey: "key-B", hostContext: hc(env.root) });
    releaseA.resolve();
    const rA = await pA;
    setHook(null);
    assert.equal(rB.status, "ok", JSON.stringify(rB.response));
    assert.equal(rA.status, "blocked");
    assert.equal(rA.issues[0].code, "TARGET_EXISTS");
    const chkA = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "in-a.csv", targetRef: "out" }, env.broker, { bindingRef: env.b, hostContext: hc(env.root) });
    const chkB = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "in-b.csv", targetRef: "out" }, env.broker, { bindingRef: env.b, hostContext: hc(env.root) });
    assert.equal(chkB.status, "ok");
    assert.notEqual(chkA.status, "ok", "input A must not match B's artifacts (no mixed/overwrite)");
  } finally { setHook(null); env.cleanup(); }
});

test("PATCH-01-T05 自身构建中途失败只清理自身新建目标，不破坏已有文件与无关目录", async () => {
  const setHook = (buildOps as any).setBuildInitTestHookForTests;
  assert.equal(typeof setHook, "function");
  const env = await setupBuildEnv("t05");
  try {
    writeFileSync(join(env.root, "keep.txt"), "user-root-data");
    mkdirSync(join(env.root, "other-proj"), { recursive: true });
    writeFileSync(join(env.root, "other-proj/keep.json"), "other-data");
    mkdirSync(join(env.root, "existing-dir"), { recursive: true });
    writeFileSync(join(env.root, "existing-dir/user.txt"), "existing-user-file");
    setHook((stage: string, info: { operationKey?: string }) => {
      if (stage === "after_files_written" && info.operationKey === "fail-key") throw new Error("injected mid-build failure");
    });
    const r = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "new-target" }, env.broker, { bindingRef: env.b, operationKey: "fail-key", hostContext: hc(env.root) });
    setHook(null);
    assert.notEqual(r.status, "ok");
    assert.equal(existsSync(join(env.root, "new-target")), false, "failed request cleans its own partial target");
    assert.equal(readFileSync(join(env.root, "keep.txt"), "utf8"), "user-root-data");
    assert.equal(readFileSync(join(env.root, "other-proj/keep.json"), "utf8"), "other-data");
    // Pre-existing directory is never owned nor deleted by a failed/blocked init
    const r2 = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "existing-dir" }, env.broker, { bindingRef: env.b, operationKey: "other-key", hostContext: hc(env.root) });
    assert.equal(r2.status, "blocked");
    assert.equal(r2.issues[0].code, "TARGET_EXISTS");
    assert.equal(readFileSync(join(env.root, "existing-dir/user.txt"), "utf8"), "existing-user-file");
  } finally { setHook(null); env.cleanup(); }
});

test("PATCH-01-T06 已有工程经用户修改后再次初始化（同键或异键）保留用户修改", async () => {
  const env = await setupBuildEnv("t06");
  try {
    const input = { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" };
    assert.equal((await runNamed("build.init", input, env.broker, { bindingRef: env.b, operationKey: "u1", hostContext: hc(env.root) })).status, "ok");
    const htmlPath = join(env.root, "out/report.html");
    writeFileSync(htmlPath, readFileSync(htmlPath, "utf8").replace("#cbd5e1", "#00ff00").replace("两期分组对比结果", "用户自定义标题"));
    writeFileSync(join(env.root, "out/user-notes.md"), "user custom notes");
    const beforeHtml = readFileSync(htmlPath);
    const replay = await runNamed("build.init", input, env.broker, { bindingRef: env.b, operationKey: "u1", hostContext: hc(env.root) });
    assert.equal(replay.status, "ok", JSON.stringify(replay.response));
    assert.equal(replay.data.created, false);
    assert.ok(readFileSync(htmlPath).equals(beforeHtml), "user style edit preserved on same-key replay");
    const otherKey = await runNamed("build.init", input, env.broker, { bindingRef: env.b, operationKey: "u2", hostContext: hc(env.root) });
    assert.equal(otherKey.status, "blocked");
    assert.equal(otherKey.issues[0].code, "TARGET_EXISTS");
    assert.ok(readFileSync(htmlPath).equals(beforeHtml));
    assert.equal(readFileSync(join(env.root, "out/user-notes.md"), "utf8"), "user custom notes");
  } finally { env.cleanup(); }
});

// ---------------- PATCH-02 ----------------

async function makePair(p: string) {
  const src = tempRoot(`${p}-src`), dst = tempRoot(`${p}-dst`);
  const broker = makeBroker();
  const bs = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [src], actions: ["*"] });
  const bd = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [dst], actions: ["*"] });
  await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bs, operationKey: "is" });
  await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bd, operationKey: "id" });
  return { src, dst, broker, bs, bd, cleanup() { rmSync(src, { recursive: true, force: true }); rmSync(dst, { recursive: true, force: true }); } };
}

async function transferManifest(env: any, manifestRel: string, sub: string) {
  mkdirSync(join(env.dst, sub), { recursive: true });
  copyFileSync(join(env.src, manifestRel), join(env.dst, sub, "manifest.json"));
  writeFileSync(join(env.dst, sub, "map.json"), JSON.stringify({ format: "sfde-handoff-mapping", formatVersion: 1, mappings: {} }));
  return { manifestRef: `${sub}/manifest.json`, mappingRef: `${sub}/map.json` };
}

async function regObj(env: any, type: string, key: string, attrs: Record<string, unknown>, which: "src" | "dst" = "src", rev?: { id: string; prev: number; replacementRef: string }) {
  const b = which === "src" ? env.bs : env.bd;
  if (rev) {
    const r = await runNamed("revision.record", { target: { type, id: rev.id, revision: rev.prev }, replacementRef: rev.replacementRef, reason: "rev", attributes: attrs }, env.broker, { bindingRef: b, operationKey: `${key}-r${rev.prev + 1}-${Math.random().toString(36).slice(2, 6)}` });
    assert.equal(r.status, "ok", JSON.stringify(r.response));
    return { id: rev.id, revision: r.data.revision };
  }
  const r = await runNamed("object.register", { projectScope: "p1", type, objectKey: key, sourceRef: `sys:${key}`, attributes: attrs }, env.broker, { bindingRef: b, operationKey: `${key}-reg` });
  assert.equal(r.status, "ok", JSON.stringify(r.response));
  return { id: r.data.id, revision: r.data.revision };
}

async function findObj(env: any, type: string, objectKey: string, which: "src" | "dst", revision?: number) {
  const b = which === "src" ? env.bs : env.bd;
  const r = await runNamed("object.find", { projectScope: "p1", type, objectKey, ...(revision !== undefined ? { revision } : {}) }, env.broker, { bindingRef: b });
  assert.equal(r.status, "ok", JSON.stringify(r.response));
  return r.data.items[0] ?? null;
}

test("PATCH-02-T01/T02/T09 Verification 显式指向历史修订 1（q3），目标当前修订为 2（q4），恢复保持真实指向且篡改可识别", async () => {
  const env = await makePair("p2t1");
  try {
    const q = await regObj(env, "Resource", "query-q", { providerVersion: "q3", owner: "p", entryRef: "monthly" });
    await regObj(env, "Resource", "query-q", { providerVersion: "q4", owner: "p", entryRef: "monthly" }, "src", { id: q.id, prev: 1, replacementRef: "sys:q4" });
    const v = await regObj(env, "Verification", "ver-q3", { runId: "r1", caseId: "c1", target: { type: "Resource", id: q.id, revision: 1 }, expectedRef: "e", observedRef: "o", verdict: "PASS" });
    // Only select Resource current (rev2) + Verification; prepare must also carry referenced Resource rev1
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Resource", id: q.id, revision: 2 }, { type: "Verification", id: v.id, revision: 1 }] }, targetRef: "h/m.json" }, env.broker, { bindingRef: env.bs, operationKey: "hp" });
    assert.equal(prep.status, "ok", JSON.stringify(prep.response));
    const refs = await transferManifest(env, "h/m.json", "in");
    const rest = await runNamed("handoff.restore", refs, env.broker, { bindingRef: env.bd, operationKey: "hr" });
    assert.equal(rest.status, "ok", JSON.stringify(rest.response));
    const localQ = await findObj(env, "Resource", "query-q", "dst");
    const localV = await findObj(env, "Verification", "ver-q3", "dst");
    assert.equal(localQ.currentRevision, 2, "both historical q3 and q4 restored");
    assert.notEqual(localV.attributes.target.id, q.id, "source local object id converted to target local id");
    assert.equal(localV.attributes.target.id, localQ.id);
    assert.equal(typeof localV.attributes.target.revision, "number", "target revision preserved as number");
    const pointed = (await runNamed("object.find", { projectScope: "p1", type: "Resource", id: localV.attributes.target.id, revision: localV.attributes.target.revision }, env.broker, { bindingRef: env.bd })).data.items[0];
    assert.equal(pointed.attributes.providerVersion, "q3", "points to original q3 historical revision content, not latest q4");
    const ver = await runNamed("handoff.verify", refs, env.broker, { bindingRef: env.bd });
    const vCheck = ver.data.checks.find((c: any) => c.id === v.id);
    assert.equal(vCheck.recordState, "matched", JSON.stringify(vCheck));
    assert.equal(vCheck.layers.record, "matched");

    // PATCH-02-T09: corrupt restored local Verification revision 1's reference to point at local rev 2 (q4) instead of rev 1 (q3)
    const db = new DatabaseSync(join(env.dst, ".sfde", "workspace.sqlite"));
    try {
      const row = db.prepare("SELECT payload_json FROM entity_revisions WHERE id = ? AND revision = 1").get(localV.id) as { payload_json: string };
      const payload = JSON.parse(row.payload_json);
      payload.attributes.target = { type: "Resource", id: localQ.id, revision: 2 };
      db.prepare("UPDATE entity_revisions SET payload_json = ? WHERE id = ? AND revision = 1").run(JSON.stringify(payload), localV.id);
    } finally { db.close(); }
    const ver2 = await runNamed("handoff.verify", refs, env.broker, { bindingRef: env.bd });
    assert.notEqual(ver2.status, "ok");
    const vCheck2 = ver2.data.checks.find((c: any) => c.id === v.id);
    assert.equal(vCheck2.recordState, "mismatch", JSON.stringify(vCheck2));
    assert.equal(vCheck2.state, "mismatch");
    assert.ok(ver2.data.conflicts.some((c: any) => c.id === v.id || c.entityKey === "ver-q3"));
  } finally { env.cleanup(); }
});

test("PATCH-02-T03 来源修订号与目标本地修订号不同：按内容/映射关系恢复而非照搬来源修订号", async () => {
  const env = await makePair("p2t3");
  try {
    const q = await regObj(env, "Resource", "query-q", { providerVersion: "q3" });
    await regObj(env, "Resource", "query-q", { providerVersion: "q4" }, "src", { id: q.id, prev: 1, replacementRef: "sys:q4" });
    await regObj(env, "Resource", "query-q", { providerVersion: "q5" }, "src", { id: q.id, prev: 2, replacementRef: "sys:q5" });
    const v = await regObj(env, "Verification", "ver-q4", { target: { type: "Resource", id: q.id, revision: 2 }, verdict: "PASS" });
    // Pre-populate dst Resource with local rev1 = q4 content directly (so source rev2 maps to local rev1, NOT source number 2)
    await regObj(env, "Resource", "query-q", { providerVersion: "q4" }, "dst");
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Resource", id: q.id, revision: 3 }, { type: "Verification", id: v.id, revision: 1 }] }, targetRef: "h/m.json" }, env.broker, { bindingRef: env.bs, operationKey: "hp" });
    assert.equal(prep.status, "ok", JSON.stringify(prep.response));
    const refs = await transferManifest(env, "h/m.json", "in");
    const rest = await runNamed("handoff.restore", refs, env.broker, { bindingRef: env.bd, operationKey: "hr" });
    assert.equal(rest.status, "ok", JSON.stringify(rest.response));
    const localV = await findObj(env, "Verification", "ver-q4", "dst");
    assert.notEqual(localV.attributes.target.revision, 2, "target local revision number differs from source revision 2");
    const pointed = (await runNamed("object.find", { projectScope: "p1", type: "Resource", id: localV.attributes.target.id, revision: localV.attributes.target.revision }, env.broker, { bindingRef: env.bd })).data.items[0];
    assert.equal(pointed.attributes.providerVersion, "q4", "mapped local revision still has q4 content");
    const ver = await runNamed("handoff.verify", refs, env.broker, { bindingRef: env.bd });
    const vCheck = ver.data.checks.find((c: any) => c.id === v.id);
    assert.equal(vCheck.recordState, "matched", JSON.stringify(vCheck));
  } finally { env.cleanup(); }
});

test("PATCH-02-T04 目标历史修订无法恢复（目标修订冲突/清单缺该修订）时明确报告缺口，不伪装 matched", async () => {
  // Case A: manifest omits referenced historical Resource rev1 item
  {
    const env = await makePair("p2t4a");
    try {
      const q = await regObj(env, "Resource", "query-q", { providerVersion: "q3" });
      await regObj(env, "Resource", "query-q", { providerVersion: "q4" }, "src", { id: q.id, prev: 1, replacementRef: "sys:q4" });
      const v = await regObj(env, "Verification", "ver-q3", { target: { type: "Resource", id: q.id, revision: 1 }, verdict: "PASS" });
      const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Resource", id: q.id, revision: 2 }, { type: "Verification", id: v.id, revision: 1 }] }, targetRef: "h/m.json" }, env.broker, { bindingRef: env.bs, operationKey: "hp" });
      assert.equal(prep.status, "ok");
      const refs = await transferManifest(env, "h/m.json", "in");
      // Remove Resource rev1 item from manifest file (Verification payloadDigest unchanged and valid)
      const mfPath = join(env.dst, "in/manifest.json");
      const mf = JSON.parse(readFileSync(mfPath, "utf8"));
      mf.items = mf.items.filter((i: any) => !(i.type === "Resource" && i.revision === 1));
      writeFileSync(mfPath, JSON.stringify(mf, null, 2));
      const rest = await runNamed("handoff.restore", refs, env.broker, { bindingRef: env.bd, operationKey: "hr" });
      assert.notEqual(rest.status, "ok", JSON.stringify(rest.response));
      assert.ok(rest.data.unresolved.some((u: any) => u.id === v.id), `Verification listed in unresolved: ${JSON.stringify(rest.data.unresolved)}`);
      const localV = await findObj(env, "Verification", "ver-q3", "dst");
      if (localV) assert.notEqual(localV.attributes.target?.revision, undefined, "must never restore with wrong/unverified revision");
      const ver = await runNamed("handoff.verify", refs, env.broker, { bindingRef: env.bd });
      const vc = ver.data.checks.find((c: any) => c.id === v.id);
      assert.notEqual(vc.recordState, "matched");
      assert.notEqual(vc.state, "matched");
    } finally { env.cleanup(); }
  }
  // Case B: target pre-existing entity content conflicts with referenced source rev1 so source rev1 not restored
  {
    const env = await makePair("p2t4b");
    try {
      const q = await regObj(env, "Resource", "query-q", { providerVersion: "q3" });
      const v = await regObj(env, "Verification", "ver-q3b", { target: { type: "Resource", id: q.id, revision: 1 }, verdict: "PASS" });
      await regObj(env, "Resource", "query-q", { providerVersion: "DIFFERENT-q3" }, "dst");
      const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Resource", id: q.id, revision: 1 }, { type: "Verification", id: v.id, revision: 1 }] }, targetRef: "h/m.json" }, env.broker, { bindingRef: env.bs, operationKey: "hp" });
      const refs = await transferManifest(env, "h/m.json", "in");
      const rest = await runNamed("handoff.restore", refs, env.broker, { bindingRef: env.bd, operationKey: "hr" });
      assert.notEqual(rest.status, "ok");
      assert.ok(rest.data.unresolved.some((u: any) => u.id === v.id), "Verification referencing unrestored rev reported unresolved");
      const localV = await findObj(env, "Verification", "ver-q3b", "dst");
      assert.equal(localV, null, "Verification not materialized pointing at conflicting revision content");
    } finally { env.cleanup(); }
  }
});

test("PATCH-02-T05/T06/T07 Handover 修订语义保持；未指定修订不补造；外部版本/普通字符串/业务标识保持原意", async () => {
  const env = await makePair("p2t567");
  try {
    const q = await regObj(env, "Resource", "res-x", { providerVersion: "v-source" });
    await regObj(env, "Resource", "res-x", { providerVersion: "v-next" }, "src", { id: q.id, prev: 1, replacementRef: "sys:vnext" });
    const h = await regObj(env, "Handover", "hov-1", { target: { type: "Resource", id: q.id, revision: 1 }, state: "proposed" });
    const vNoRev = await regObj(env, "Verification", "ver-norev", { target: { type: "Resource", id: q.id }, providerVersionNote: "external-q3-version", verdict: "PASS", expectedRef: `${q.id}@1` });
    const vPlain = await regObj(env, "Verification", "ver-plain", { target: "report-r1", verdict: "PASS", expectedRef: "q3" });
    const vExtTarget = await regObj(env, "Verification", "ver-exttarget", { target: { type: "ExternalSystem", id: "EXT-9", revision: "v2026" }, verdict: "PASS" });
    const exp = await regObj(env, "Experience", "exp-1", { purpose: "p", conditions: [`${q.id}@1`], alternative: "external-v9", costBasis: "q3" });
    const ids = [h, vNoRev, vPlain, vExtTarget, exp];
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Handover", id: ids[0].id, revision: 1 }, { type: "Verification", id: ids[1].id, revision: 1 }, { type: "Verification", id: ids[2].id, revision: 1 }, { type: "Verification", id: ids[3].id, revision: 1 }, { type: "Experience", id: exp.id, revision: 1 }, { type: "Resource", id: q.id, revision: 2 }] }, targetRef: "h/m.json" }, env.broker, { bindingRef: env.bs, operationKey: "hp" });
    assert.equal(prep.status, "ok", JSON.stringify(prep.response));
    const refs = await transferManifest(env, "h/m.json", "in");
    const rest = await runNamed("handoff.restore", refs, env.broker, { bindingRef: env.bd, operationKey: "hr" });
    assert.equal(rest.status, "ok", JSON.stringify(rest.response));
    const localQ = await findObj(env, "Resource", "res-x", "dst");
    const lh = await findObj(env, "Handover", "hov-1", "dst");
    assert.equal(typeof lh.attributes.target.revision, "number");
    const hTargetRev = (await runNamed("object.find", { projectScope: "p1", type: "Resource", id: lh.attributes.target.id, revision: lh.attributes.target.revision }, env.broker, { bindingRef: env.bd })).data.items[0];
    assert.equal(hTargetRev.attributes.providerVersion, "v-source");
    const lvNoRev = await findObj(env, "Verification", "ver-norev", "dst");
    assert.equal(lvNoRev.attributes.target.id, localQ.id);
    assert.equal("revision" in lvNoRev.attributes.target, false, "unpinned ref must not fabricate revision");
    assert.equal(lvNoRev.attributes.expectedRef, `${q.id}@1`, "plain string containing id@rev not rewritten");
    assert.equal((await findObj(env, "Verification", "ver-plain", "dst")).attributes.target, "report-r1");
    assert.deepEqual((await findObj(env, "Verification", "ver-exttarget", "dst")).attributes.target, { type: "ExternalSystem", id: "EXT-9", revision: "v2026" });
    const le = await findObj(env, "Experience", "exp-1", "dst");
    assert.deepEqual(le.attributes.conditions, [`${q.id}@1`]);
    assert.equal(le.attributes.alternative, "external-v9");
  } finally { env.cleanup(); }
});

test("PATCH-02-T08 重复导入不产生重复修订、错误引用或重复关系", async () => {
  const env = await makePair("p2t8");
  try {
    const q = await regObj(env, "Resource", "query-r", { providerVersion: "q3" });
    await regObj(env, "Resource", "query-r", { providerVersion: "q4" }, "src", { id: q.id, prev: 1, replacementRef: "sys:q4" });
    const v = await regObj(env, "Verification", "ver-r", { target: { type: "Resource", id: q.id, revision: 1 }, verdict: "PASS" });
    const t = (await runNamed("task.register", { projectScope: "p1", taskKey: "tk-p2", purpose: "p", sourceRef: "s" }, env.broker, { bindingRef: env.bs, operationKey: "tk" })).data;
    await runNamed("relation.add", { from: { type: "Verification", id: v.id, revision: 1 }, kind: "verified-by", to: { type: "Resource", id: q.id, revision: 1 }, basisRef: "b1" }, env.broker, { bindingRef: env.bs, operationKey: "rel1" });
    await runNamed("relation.add", { from: { type: "Task", id: t.taskId, revision: 1 }, kind: "used", to: { type: "Resource", id: q.id, revision: 1 }, basisRef: "b2" }, env.broker, { bindingRef: env.bs, operationKey: "rel2" });
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Task", id: t.taskId, revision: 1 }, { type: "Resource", id: q.id, revision: 2 }, { type: "Verification", id: v.id, revision: 1 }] }, targetRef: "h/m.json" }, env.broker, { bindingRef: env.bs, operationKey: "hp" });
    assert.equal(prep.status, "ok");
    const refs = await transferManifest(env, "h/m.json", "in");
    const r1 = await runNamed("handoff.restore", refs, env.broker, { bindingRef: env.bd, operationKey: "hr1" });
    const r2 = await runNamed("handoff.restore", refs, env.broker, { bindingRef: env.bd, operationKey: "hr2" });
    assert.equal(r1.status, "ok");
    assert.equal(r2.status, "ok", JSON.stringify(r2.response));
    assert.ok(r2.data.items.every((i: any) => i.created === false));
    assert.equal(r2.data.relationsCreated, 0);
    const localQ = await findObj(env, "Resource", "query-r", "dst");
    assert.equal(localQ.currentRevision, 2, "no extra revisions appended on repeat import");
    const localV = await findObj(env, "Verification", "ver-r", "dst");
    assert.equal(localV.currentRevision, 1);
    assert.equal(localV.attributes.target.revision, 1);
    const imp = await runNamed("impact.show", { target: { type: "Resource", id: localQ.id, revision: 1 } }, env.broker, { bindingRef: env.bd });
    const usedSources = imp.data.paths.filter((p: any) => p.end && p.end.type).map((p: any) => p.end.id);
    assert.equal(new Set(usedSources).size, usedSources.length, "no duplicate relation edges duplicated in graph");
  } finally { env.cleanup(); }
});

// ---------------- PATCH-03 ----------------

function editEmbedded(html: string, fn: (emb: any) => void): string {
  const marker = '<script type="application/json" id="sfde-result">';
  const s = html.indexOf(marker) + marker.length;
  const e = html.indexOf("</script>", s);
  assert.ok(s > marker.length && e > s, "embedded script block present");
  const emb = JSON.parse(html.slice(s, e));
  fn(emb);
  return html.slice(0, s) + JSON.stringify(emb) + html.slice(e);
}

async function setupP3Target(prefix: string) {
  const env = await setupBuildEnv(prefix);
  const initInput = { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out", scope: "华东门店", sourceRefs: ["biz:orders"], snapshotAt: "2026-10-31T10:00:00+08:00", comparisonBasis: { basisVersion: "v1" } };
  const init = await runNamed("build.init", initInput, env.broker, { bindingRef: env.b, operationKey: "bi-p3", hostContext: hc(env.root) });
  assert.equal(init.status, "ok", JSON.stringify(init.response));
  return { ...env, initInput, htmlPath: join(env.root, "out/report.html") };
}

test("PATCH-03-T01 输入、data.json 与展示嵌入结果一致时正常通过", async () => {
  const env = await setupP3Target("p3t01");
  try {
    const chk = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out", scope: "华东门店", sourceRefs: ["biz:orders"], snapshotAt: "2026-10-31T10:00:00+08:00", comparisonBasis: { basisVersion: "v1" } }, env.broker, { bindingRef: env.b, hostContext: hc(env.root) });
    assert.equal(chk.status, "ok", JSON.stringify(chk.response));
    assert.equal(chk.data.validation.valid, true);
    assert.equal(chk.data.validation.displayConsistent, "matched");
  } finally { env.cleanup(); }
});

const P3_MUTATIONS: Array<{ caseId: string; name: string; fn: (emb: any) => void }> = [
  { caseId: "PATCH-03-T02", name: "单位 人->万元", fn: (e) => { e.columns.find((c: any) => c.name === "count").unit = "万元"; } },
  { caseId: "PATCH-03-T03", name: "scope 变化", fn: (e) => { e.scope = "另一个统计范围"; } },
  { caseId: "PATCH-03-T04", name: "eligibleCount 改为 0", fn: (e) => { e.eligibleCount = 0; } },
  { caseId: "PATCH-03-T05-periods", name: "periods 变化", fn: (e) => { e.periods = ["2099-01"]; } },
  { caseId: "PATCH-03-T05-sourceRefs", name: "sourceRefs 变化", fn: (e) => { e.sourceRefs = ["biz:other"]; } },
  { caseId: "PATCH-03-T05-snapshotAt", name: "snapshotAt 变化", fn: (e) => { e.snapshotAt = "2099-01-01T00:00:00Z"; } },
  { caseId: "PATCH-03-T06-comparisonBasis", name: "comparisonBasis 变化", fn: (e) => { e.comparisonBasis = { ...e.comparisonBasis, basisVersion: "tampered" }; } },
  { caseId: "PATCH-03-T06-excluded", name: "excluded 变化", fn: (e) => { e.excluded.push({ rowIndex: 99, key: null, reasons: ["FAKE"] }); } },
  { caseId: "PATCH-03-T07", name: "业务值对调但总数不变", fn: (e) => { const a = e.rows[0].values.count, b = e.rows[1].values.count; e.rows[0].values.count = b; e.rows[1].values.count = a; } },
  { caseId: "PATCH-03-T08", name: "缺失与零状态互换", fn: (e) => { const r = e.rows.find((x: any) => x.states.count === "missing"); r.values.count = 0; r.states.count = "observed"; } },
  { caseId: "PATCH-03-T07-rowkey", name: "row.key 身份字段被篡改（values 不变）", fn: (e) => { e.rows[0].key.storeCode = "99"; } },
  { caseId: "PATCH-03-T07-rowindex", name: "row.rowIndex 被篡改", fn: (e) => { e.rows[0].rowIndex = 99; } },
  { caseId: "PATCH-03-T02-type", name: "字段类型/语义变化", fn: (e) => { e.columns.find((c: any) => c.name === "count").type = "string"; } },
  { caseId: "PATCH-03-T11", name: "不兼容 schemaVersion=99", fn: (e) => { e.schemaVersion = 99; } },
  { caseId: "PATCH-03-T11b", name: "结构缺 rows 字段", fn: (e) => { delete e.rows; } },
];

test("PATCH-03-T02～T08/T11 参数化：仅改展示嵌入结果的业务事实一律识别不一致并给出字段级差异", async () => {
  for (const m of P3_MUTATIONS) {
    const env = await setupP3Target(`p3-${m.caseId}`);
    try {
      writeFileSync(env.htmlPath, editEmbedded(readFileSync(env.htmlPath, "utf8"), m.fn));
      const inputBefore = readFileSync(join(env.root, "input.csv"));
      const dataBefore = readFileSync(join(env.root, "out/data.json"));
      const chkInput = { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out", scope: "华东门店", sourceRefs: ["biz:orders"], snapshotAt: "2026-10-31T10:00:00+08:00", comparisonBasis: { basisVersion: "v1" } };
      const chk = await runNamed("build.check", chkInput, env.broker, { bindingRef: env.b, hostContext: hc(env.root) });
      assert.notEqual(chk.status, "ok", `${m.name}: status must not be ok`);
      assert.equal(chk.data.validation.valid, false, `${m.name}: valid false`);
      assert.notEqual(chk.data.validation.displayConsistent, "matched", `${m.name}: displayConsistent not matched`);
      assert.ok(chk.data.validation.mismatchCount > 0, `${m.name}: mismatchCount > 0`);
      assert.ok(Array.isArray(chk.data.validation.differences) && chk.data.validation.differences.length > 0, `${m.name}: locating differences present`);
      // PATCH-03-T12: build.init replay must agree with build.check and never overwrite tampered display
      const beforeReplay = readFileSync(env.htmlPath);
      const replay = await runNamed("build.init", chkInput, env.broker, { bindingRef: env.b, operationKey: "bi-p3", hostContext: hc(env.root) });
      assert.notEqual(replay.status, "ok", `${m.name}: build.init replay must not return ok`);
      assert.equal(replay.data?.created === true, false);
      assert.ok(readFileSync(env.htmlPath).equals(beforeReplay), `${m.name}: replay does not overwrite user display`);
      assert.ok(readFileSync(join(env.root, "input.csv")).equals(inputBefore));
      assert.ok(readFileSync(join(env.root, "out/data.json")).equals(dataBefore));
    } finally { env.cleanup(); }
  }
});

test("PATCH-03-T09 仅修改样式/标题/布局时保留可核验成功结果且不覆盖用户文件", async () => {
  const env = await setupP3Target("p3t09");
  try {
    const edited = readFileSync(env.htmlPath, "utf8")
      .replace("#cbd5e1", "#123456")
      .replace("<title>两期分组对比结果</title>", "<title>我的业务周报</title>")
      .replace('<table id="result-table">', '<section class="custom"><table id="result-table">')
      .replace("</body>", "</section><footer>备注</footer></body>");
    writeFileSync(env.htmlPath, edited);
    const chk = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out", scope: "华东门店", sourceRefs: ["biz:orders"], snapshotAt: "2026-10-31T10:00:00+08:00", comparisonBasis: { basisVersion: "v1" } }, env.broker, { bindingRef: env.b, hostContext: hc(env.root) });
    assert.equal(chk.status, "ok", JSON.stringify(chk.response));
    assert.equal(chk.data.validation.valid, true);
    assert.equal(chk.data.validation.displayConsistent, "matched");
    assert.equal(chk.data.validation.displayModified, true);
    assert.ok(chk.data.limitations.some((l: string) => /embedded_normalized_result_only/.test(l)));
    assert.ok(readFileSync(env.htmlPath, "utf8").includes("我的业务周报"), "style edit not overwritten");
  } finally { env.cleanup(); }
});

test("PATCH-03-T10 展示嵌入结果缺失、JSON 损坏或结构无效时不得判 matched/valid", async () => {
  for (const mode of ["missing_block", "corrupt_json", "empty_object"]) {
    const env = await setupP3Target(`p3t10-${mode}`);
    try {
      const html = readFileSync(env.htmlPath, "utf8");
      let next = html;
      if (mode === "missing_block") next = html.replace(/<script type="application\/json" id="sfde-result">[\s\S]*?<\/script>/, "");
      else if (mode === "corrupt_json") next = editEmbedded(html, () => {});
      if (mode === "corrupt_json") {
        const marker = '<script type="application/json" id="sfde-result">';
        const s = html.indexOf(marker) + marker.length;
        const e = html.indexOf("</script>", s);
        next = html.slice(0, s) + "{corrupt" + html.slice(e);
      } else if (mode === "empty_object") {
        next = editEmbedded(html, (e) => { for (const k of Object.keys(e)) delete e[k]; });
      }
      writeFileSync(env.htmlPath, next);
      const chk = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out", scope: "华东门店", sourceRefs: ["biz:orders"], snapshotAt: "2026-10-31T10:00:00+08:00", comparisonBasis: { basisVersion: "v1" } }, env.broker, { bindingRef: env.b, hostContext: hc(env.root) });
      assert.notEqual(chk.status, "ok", mode);
      assert.equal(chk.data.validation.valid, false, mode);
      assert.notEqual(chk.data.validation.displayConsistent, "matched", mode);
      if (mode === "missing_block") {
        assert.equal(chk.status, "partial");
        assert.equal(chk.data.validation.displayConsistent, "unverified");
      }
    } finally { env.cleanup(); }
  }
});
