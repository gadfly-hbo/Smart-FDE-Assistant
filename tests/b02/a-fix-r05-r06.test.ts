import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as runtimeMod from "../../tools/src/workspace/runtime.ts";
import { buildXlsxBuffer } from "../../tools/src/result/xlsx.ts";
import { makeBroker, addPolicy, runNamed, repoRoot } from "../helpers/b02-harness.ts";
import { spawnSync } from "node:child_process";

function tempRoot(prefix: string): string { return mkdtempSync(join(tmpdir(), `sfde-afix56-${prefix}-`)); }
const hc = (root: string) => ({ baseDir: root, allowedRoots: [root] });

async function setupBuild(prefix: string, csv: string) {
  const root = tempRoot(prefix);
  const broker = makeBroker();
  const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
  writeFileSync(join(root, "input.csv"), csv);
  const init = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" }, broker, { bindingRef: b, operationKey: "bi", hostContext: hc(root) });
  assert.equal(init.status, "ok", JSON.stringify(init.response));
  return { root, broker, b, init, cleanup() { rmSync(root, { recursive: true, force: true }); } };
}

test("R05-T01～T05 build.check 真实核验输入、标准结果与产物一致性（复用 T05 比较）", async () => {
  const csv1 = "storeCode,period,count\n01,2026-10,25\n02,2026-10,15\n03,2026-10,\n";
  const env = await setupBuild("r05", csv1);
  try {
    const { root, broker, b } = env;
    const check = (inputRef = "input.csv", targetRef = "out") => runNamed("build.check", { templateRef: "template:comparison-view", inputRef, targetRef }, broker, { bindingRef: b, hostContext: hc(root) });
    // T01 consistent
    const c1 = await check();
    assert.equal(c1.status, "ok", JSON.stringify(c1.response));
    assert.equal(c1.data.validation.valid, true);
    assert.equal(c1.data.validation.inputMatchesResult, true);
    // T02 input 25 -> 87 invalidates old result
    writeFileSync(join(root, "input.csv"), csv1.replace(",25", ",87"));
    const c2 = await check();
    assert.notEqual(c2.status, "ok");
    assert.equal(c2.data.validation.valid, false);
    assert.equal(c2.data.validation.inputMatchesResult, false);
    assert.ok((c2.data.validation.differences ?? c2.data.differences ?? []).length > 0);
    // Restore input to original for isolated checks
    writeFileSync(join(root, "input.csv"), csv1);
    // T03 data.json corrupted
    const dataPath = join(root, "out", "data.json");
    const goodData = readFileSync(dataPath, "utf8");
    writeFileSync(dataPath, "{corrupted-json");
    const c3 = await check();
    assert.notEqual(c3.status, "ok");
    assert.equal(c3.data.validation.valid, false);
    writeFileSync(dataPath, "{\"foo\":1}");
    assert.equal((await check()).status !== "ok", true);
    // T04 total unchanged but values swapped between store keys -> object-level diff
    const parsed = JSON.parse(goodData);
    const badSwap = JSON.parse(goodData);
    badSwap.rows[0].values.count = 15;
    badSwap.rows[1].values.count = 25;
    writeFileSync(dataPath, JSON.stringify(badSwap));
    const c4 = await check();
    assert.equal(c4.status !== "ok" && c4.data.validation.valid === false, true);
    assert.ok((c4.data.validation.differences ?? c4.data.differences ?? []).length > 0);
    // T05 missing turned into verified zero in data.json (both value and state changed)
    const missingRowIdx = parsed.rows.findIndex((r: any) => r.states.count === "missing");
    assert.ok(missingRowIdx >= 0);
    const zeroified = JSON.parse(goodData);
    zeroified.rows[missingRowIdx].values.count = 0;
    zeroified.rows[missingRowIdx].states.count = "observed";
    writeFileSync(dataPath, JSON.stringify(zeroified));
    const c5 = await check();
    assert.equal(c5.status !== "ok" && c5.data.validation.valid === false, true);
    assert.ok((c5.data.validation.differences ?? c5.data.differences ?? []).length > 0);
    void badSwap; void c4;
  } finally { env.cleanup(); }
});

test("R05-T06 用户只修改展示样式保留用户修改且按可核事实通过", async () => {
  const env = await setupBuild("r05style", "storeCode,period,count\n01,2026-10,25\n");
  try {
    const p = join(env.root, "out", "report.html");
    const edited = readFileSync(p, "utf8").replace("#cbd5e1", "#ff00aa").replace("两期分组对比结果", "自定义标题展示");
    writeFileSync(p, edited);
    const before = readFileSync(p);
    const chk = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" }, env.broker, { bindingRef: env.b, hostContext: hc(env.root) });
    assert.equal(chk.status, "ok", JSON.stringify(chk.response));
    assert.equal(chk.data.validation.valid, true);
    assert.ok(readFileSync(p).equals(before), "user style edit never overwritten");
  } finally { env.cleanup(); }
});

test("R05-T07 关键产物被删除或损坏后重放同 operationKey 不得虚假报告完整", async () => {
  const env = await setupBuild("r05replay", "storeCode,period,count\n01,2026-10,25\n");
  try {
    rmSync(join(env.root, "out", "data.json"));
    const replayMissing = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" }, env.broker, { bindingRef: env.b, operationKey: "bi", hostContext: hc(env.root) });
    assert.notEqual(replayMissing.status, "ok", JSON.stringify(replayMissing.response));
    assert.notEqual(replayMissing.data?.created, true, "must not claim freshly created/complete");
    // Non-matching operationKey still refuses overwrite (anti-overwrite preserved)
    const otherKey = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" }, env.broker, { bindingRef: env.b, operationKey: "bi-other", hostContext: hc(env.root) });
    assert.equal(otherKey.status, "blocked");
    assert.equal(otherKey.issues[0].code, "TARGET_EXISTS");
  } finally { env.cleanup(); }
});

test("R05-T08/T09/T10 三种格式同事实一致；范围/期间/来源/快照完整传递；未提供事实不编造", async () => {
  const root = tempRoot("r05meta");
  try {
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    const csv = "storeCode,period,count\n01,2026-10,20\n01,2026-11,30\n";
    writeFileSync(join(root, "same.csv"), csv);
    writeFileSync(join(root, "same.json"), JSON.stringify([{ storeCode: "01", period: "2026-10", count: 20 }, { storeCode: "01", period: "2026-11", count: 30 }]));
    writeFileSync(join(root, "same.xlsx"), buildXlsxBuffer([["storeCode", "period", "count"], ["01", "2026-10", 20], ["01", "2026-11", 30]]));
    const init = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "same.csv", targetRef: "out" }, broker, { bindingRef: b, operationKey: "bi", hostContext: hc(root) });
    assert.equal(init.status, "ok");
    for (const f of ["same.csv", "same.json", "same.xlsx"]) {
      const chk = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: f, targetRef: "out" }, broker, { bindingRef: b, hostContext: hc(root) });
      assert.equal(chk.status, "ok", `${f}: ${JSON.stringify(chk.response)}`);
    }
    const csvData = JSON.parse(readFileSync(join(root, "out", "data.json"), "utf8"));
    assert.deepEqual(csvData.periods, ["2026-10", "2026-11"], "periods derived from provided period column values");
    assert.equal(csvData.scope, null);
    assert.equal(csvData.snapshotAt, null);
    assert.deepEqual(csvData.sourceRefs, []);
    assert.ok(csvData.limitations.some((l: string) => /scope/i.test(l)), "missing scope stated as limitation");
    assert.ok(csvData.limitations.some((l: string) => /snapshot/i.test(l)), "missing snapshotAt stated as limitation");

    // JSON envelope facts preserved
    const envJson = { scope: "region-east-合成范围", periods: ["2026-11"], sourceRefs: ["sys:orders", "doc:spec"], snapshotAt: "2026-11-30T12:00:00+08:00", comparisonBasis: { basisVersion: "口径v2" }, rows: [{ storeCode: "01", period: "2026-11", count: 30 }] };
    writeFileSync(join(root, "meta.json"), JSON.stringify(envJson));
    const initM = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "meta.json", targetRef: "out-meta" }, broker, { bindingRef: b, operationKey: "bi-m", hostContext: hc(root) });
    assert.equal(initM.status, "ok", JSON.stringify(initM.response));
    const mData = JSON.parse(readFileSync(join(root, "out-meta", "data.json"), "utf8"));
    assert.equal(mData.scope, envJson.scope);
    assert.deepEqual(mData.periods, envJson.periods);
    assert.deepEqual(mData.sourceRefs, envJson.sourceRefs);
    assert.equal(mData.snapshotAt, envJson.snapshotAt);
    assert.equal(mData.comparisonBasis.basisVersion, "口径v2");

    // Operation-level metadata facts for CSV input preserved too
    const initO = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "same.csv", targetRef: "out-op", scope: "华东合成范围", periods: ["2026-10", "2026-11"], sourceRefs: ["biz:origin"], snapshotAt: "2026-11-30T13:00:00+08:00" }, broker, { bindingRef: b, operationKey: "bi-o", hostContext: hc(root) });
    assert.equal(initO.status, "ok", JSON.stringify(initO.response));
    const oData = JSON.parse(readFileSync(join(root, "out-op", "data.json"), "utf8"));
    assert.equal(oData.scope, "华东合成范围");
    assert.deepEqual(oData.sourceRefs, ["biz:origin"]);
    assert.equal(oData.snapshotAt, "2026-11-30T13:00:00+08:00");
    // Template must not hardcode case-specific scope/snapshot defaults
    const tpl = JSON.parse(readFileSync(join(repoRoot, "resources/build-templates/comparison-view/template.json"), "utf8"));
    assert.equal(tpl.inputSpec.scope ?? null, null);
    assert.equal(tpl.inputSpec.snapshotAt ?? null, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("FIX-C04 构建、输入变化及重新验证（不覆盖旧副本）", async () => {
  const env = await setupBuild("fixc04", "storeCode,period,count\n01,2026-10,25\n");
  try {
    const { root, broker, b } = env;
    const chk1 = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" }, broker, { bindingRef: b, hostContext: hc(root) });
    assert.equal(chk1.status, "ok");
    const oldDataBytes = readFileSync(join(root, "out", "data.json"));
    writeFileSync(join(root, "input.csv"), "storeCode,period,count\n01,2026-10,87\n");
    const chkStale = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" }, broker, { bindingRef: b, hostContext: hc(root) });
    assert.notEqual(chkStale.status, "ok");
    assert.equal(chkStale.data.validation.valid, false);
    const initV2 = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out-v2" }, broker, { bindingRef: b, operationKey: "bi-v2", hostContext: hc(root) });
    assert.equal(initV2.status, "ok");
    const chk2 = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out-v2" }, broker, { bindingRef: b, hostContext: hc(root) });
    assert.equal(chk2.status, "ok", JSON.stringify(chk2.response));
    assert.ok(readFileSync(join(root, "out", "data.json")).equals(oldDataBytes), "old target preserved untouched");
  } finally { env.cleanup(); }
});

test("R06-T01～T06 Node.js 运行时契约一致、能力检查与缺失时不产生部分空间", async () => {
  const setSim = (runtimeMod as any).setWorkspaceRuntimeSimulationForTests;
  assert.equal(typeof setSim, "function", "runtime simulation hook available (marked simulated tests)");
  assert.equal(process.versions.node.startsWith("24.21.0"), true, "actual runtime is verified Node 24.21.0");
  const root = tempRoot("r06");
  try {
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    // T02 simulated missing node:sqlite module (模拟测试，不作为其他 Node 版本兼容证明)
    setSim({ loadModule: async () => { throw new Error("simulated module unavailable"); } });
    try {
      const r = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "sim-i1" });
      assert.equal(r.status, "blocked");
      assert.equal(r.issues[0].code, "RUNTIME_MISSING");
      assert.equal(existsSync(join(root, ".sfde")), false, "no partial workspace on runtime missing");
    } finally { setSim(null); }
    // T03 simulated missing sqlite.backup API
    setSim({ loadModule: async () => ({ DatabaseSync: class {} }) });
    try {
      const r = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "sim-i2" });
      assert.equal(r.status, "blocked");
      assert.equal(r.issues[0].code, "RUNTIME_MISSING");
      assert.equal(existsSync(join(root, ".sfde", "workspace.sqlite")), false);
      const insp = await runNamed("plugin.doctor", { checks: ["runtime_node"] }, broker, { bindingRef: b });
      assert.ok(insp.status === "ok" || insp.status === "blocked", "offline doctor still functions");
    } finally { setSim(null); }
    // Simulated Node <22.16 (22.5 lacks sqlite.backup) and <24.21 baseline
    setSim({ version: "22.5.0" });
    try {
      const r = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "sim-i3" });
      assert.equal(r.status, "blocked");
      assert.equal(r.issues[0].code, "RUNTIME_MISSING");
    } finally { setSim(null); }
    // T01 real runtime works after simulation removed
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "real-i" })).status, "ok");
    // T04 declarations consistent across package.json, dist/package.json, release-record.json
    const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    const relQ = JSON.parse(readFileSync(join(repoRoot, "build/packages/qoder/plugin/sfde-assistant/release/release-record.json"), "utf8"));
    assert.equal(rootPkg.engines.node, ">=24.21.0");
    assert.equal(relQ.runtimeRequirements.node, ">=24.21.0");
    const distPkgPath = join(repoRoot, "dist/package.json");
    assert.equal(existsSync(distPkgPath), true, "dist/package.json built");
    assert.equal(JSON.parse(readFileSync(distPkgPath, "utf8")).engines.node, ">=24.21.0");
    const relC = JSON.parse(readFileSync(join(repoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant/release/release-record.json"), "utf8"));
    assert.equal(relC.runtimeRequirements.node, ">=24.21.0");
    const relSchema = JSON.parse(readFileSync(join(repoRoot, "schemas/v1/release-record.schema.json"), "utf8"));
    assert.equal(relSchema.properties.runtimeRequirements.properties.node.pattern, "^>=[0-9]+\\.[0-9]+\\.[0-9]+$");
    // doctor reports matching requirement
    const doctorRun = spawnSync(process.execPath, [join(repoRoot, "dist/tools/sfde.mjs"), "plugin", "doctor", "--json", "--input", "-"], { input: JSON.stringify({ contractVersion: 1, requestId: "r06-doc", input: { checks: ["runtime_node"] } }), encoding: "utf8" });
    const doc = JSON.parse(doctorRun.stdout);
    assert.equal(doc.status, "ok", JSON.stringify(doc));
    assert.equal(doc.data.runtime.required, ">=24.21.0");
    // T06 template runtime requirement distinct from full plugin
    const insp = await runNamed("build.inspect", { templateRef: "template:comparison-view" }, null, {});
    assert.equal(insp.data.runtimeRequirements.node, ">=20.0.0");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("R05-B1 复核阻断回归：C08 scope/periods/sourceRefs/snapshotAt/comparisonBasis/excluded 不一致时不得判 upToDate", async () => {
  const root = tempRoot("r05b1");
  try {
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    writeFileSync(join(root, "in.csv"), "storeCode,period,count\n01,2026-10,25\n");
    const baseMeta = { scope: "华东", periods: ["2026-10"], sourceRefs: ["biz:a"], snapshotAt: "2026-10-31T10:00:00+08:00", comparisonBasis: { basisVersion: "v1" } };
    const init = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "in.csv", targetRef: "out", ...baseMeta }, broker, { bindingRef: b, operationKey: "bi-b1", hostContext: hc(root) });
    assert.equal(init.status, "ok", JSON.stringify(init.response));
    const checkWith = (extra: Record<string, unknown>) => runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "in.csv", targetRef: "out", ...baseMeta, ...extra }, broker, { bindingRef: b, hostContext: hc(root) });
    assert.equal((await checkWith({})).status, "ok", "identical facts pass");
    for (const patch of [{ scope: "华北" }, { periods: ["2026-11"] }, { sourceRefs: ["biz:b"] }, { snapshotAt: "2026-11-01T00:00:00+08:00" }, { comparisonBasis: { basisVersion: "v2" } }]) {
      const r = await checkWith(patch);
      assert.notEqual(r.status, "ok", `metadata change ${JSON.stringify(patch)} must not pass`);
      assert.equal(r.data.validation.valid, false);
      assert.equal(r.data.validation.inputMatchesResult, false);
      assert.equal(r.data.validation.metadataMatches, false);
      assert.equal(r.data.validation.resultUpToDate, false);
    }
    // Hand-edit data.json comparisonBasis without changing rows
    const dataPath = join(root, "out", "data.json");
    const good = readFileSync(dataPath, "utf8");
    const tampered = JSON.parse(good);
    tampered.comparisonBasis.basisVersion = "edited-basis";
    writeFileSync(dataPath, JSON.stringify(tampered));
    assert.equal((await checkWith({})).status !== "ok", true, "hand-edited comparisonBasis detected");
    // excluded tamper
    const goodObj = JSON.parse(good);
    goodObj.excluded.push({ rowIndex: 99, key: null, reasons: ["FAKE"] });
    writeFileSync(dataPath, JSON.stringify(goodObj));
    assert.equal((await checkWith({})).status !== "ok", true, "hand-edited excluded detected");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
