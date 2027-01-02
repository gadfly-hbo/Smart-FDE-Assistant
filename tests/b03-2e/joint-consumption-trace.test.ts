// B03-2E-1（08E-1）联合消费、溯源与写出保护自测。
// 全部离线合成材料与既有独立预期；不从被测计算反推预期。工程自测，不代签独立复核或产品验收。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRenderer } from "../b03-2g-1/lab/cli.mjs";
import { verifySharedConsumption } from "../b03-2g-1/lab/verify-shared.mjs";
import { createComputeSession, lookupConsumptionRecord } from "../b03-2g-1/lab/session.mjs";
import { confirmRule, loadRules, restoreRule, withdrawRule } from "../b03-2c/c/local-rules.mjs";
import { runSemanticCheck } from "../b03-2d/c/semantic-check.mjs";
import { runC1JointPipeline } from "../b03-2g-2/pipeline.mjs";
import { runCli } from "../b03-2g-2/cli.mjs";
import { rawVariant } from "../b03-2g-2/variants.mjs";
import { makeTempDir, readJson, repoRoot } from "../helpers/util.ts";
import {
  AUTH,
  EXPECTED_CASES,
  EXPECTED_C,
  EXPECTED_FACTS,
  REQUEST,
  assertEntriesMatchExpectedRows,
  assertSemanticAgainstExpected,
  constraintFixture,
  fixture,
  pkgRoot,
  runT05,
  semanticExpected,
  visibleHtml,
} from "./test-util.ts";

const { render } = await loadRenderer(pkgRoot);
const BASE = constraintFixture("semantic-c1");
const allRules = () => loadRules();
const rowAt = (rows: any[], store: string, date: string) => {
  const r = rows.find((x) => x.store === store && x.date === date);
  assert.ok(r, `行 ${store} ${date} 存在`);
  return r;
};

function jointInput(overrides: Record<string, any> = {}) {
  return {
    raw: fixture("raw-c1"),
    rules: allRules(),
    ruleVersion: "r2",
    request: structuredClone(REQUEST),
    authorization: { ...AUTH },
    constraints: structuredClone(BASE),
    render,
    ...overrides,
  };
}

test("08E-1 全链路溯源：从报告可见单元格与真实问答行回到同一冻结返回、两份消费凭据、事件/排除、批次/修订/规则/约束与检查对象", () => {
  const session = createComputeSession();
  const res = runC1JointPipeline(jointInput({ session, expectedCalls: 1 }));
  const spec = EXPECTED_CASES.cases["baseline-r2"];
  const report = res.entries.report;
  const ask = res.entries.ask;

  assert.equal(report.status, "ok");
  assert.equal(ask.status, "ok");
  assertEntriesMatchExpectedRows(res, spec.rows, "baseline-r2 溯源");

  // 1. 两份真实消费凭据 → 同一 session、同一冻结返回对象、两个不同凭据/消费记录
  const recR = lookupConsumptionRecord(report);
  const recA = lookupConsumptionRecord(ask);
  assert.ok(recR && recA, "两份输出均有会话内部凭据（非拼装对象）");
  assert.notEqual(recR, recA, "不是重复使用同一消费凭据");
  assert.equal(recR.session, session);
  assert.equal(recA.session, session);
  assert.equal(recR.consumer, "report");
  assert.equal(recA.consumer, "ask");
  assert.equal(recR.revoked, false);
  assert.equal(recA.revoked, false);
  assert.equal(recR.result, recA.result, "两份凭据指向会话内同一个冻结结果对象");
  assert.ok(Object.isFrozen(recR.result) && Object.isFrozen(recR.result.rows));
  assert.equal(report.callId, recR.callId);
  assert.equal(ask.callId, recA.callId);
  assert.equal(report.computeDigest, recR.result.computeDigest);
  assert.equal(ask.computeDigest, recA.result.computeDigest);
  assert.deepEqual(recR.result.rows, spec.rows, "会话内冻结真值行与独立预期一致");
  assert.deepEqual(report.sharedRows, ask.sharedRows);
  assert.deepEqual(report.sharedRows, recR.result.rows);

  const metrics = session.metrics();
  assert.equal(metrics.computeCalls, 1);
  assert.deepEqual(
    metrics.consumers,
    [
      { consumer: "report", callId: report.callId, computeDigest: report.computeDigest },
      { consumer: "ask", callId: ask.callId, computeDigest: ask.computeDigest },
    ],
    "会话消费日志恰有本次 report 与 ask 两次消费调用",
  );
  assert.equal(res.verification.ok, true);
  assert.equal(verifySharedConsumption({ session, expectedCalls: 1, outputs: [report, ask] }).ok, true);

  // 2. 输入事件、重发对账、排除项、批次与修订
  assert.deepEqual(res.facts.events, EXPECTED_FACTS.events, "08B 实际转换事件等于 08B 独立预期 expected-verified-facts.json");
  assert.equal(res.facts.reconciliation.sourceRows, 6);
  assert.equal(res.facts.reconciliation.resendDropped, 1, "b 重发只计一次");
  assert.equal(res.facts.reconciliation.validEventRows, 5);
  const rec = res.facts.reconciliation;
  assert.equal(rec.validEventRows + rec.quarantinedRows + rec.resendDropped + rec.supersededDropped, rec.sourceRows, "行数对账闭合");
  assert.deepEqual(res.joint.inputEventKeys, ["a@1", "b@1", "c@1", "d@1", "e@1"]);
  assert.deepEqual(res.joint.excluded.byDecision, []);
  assert.deepEqual(res.joint.excluded.stops, []);
  assert.equal(res.joint.batch, "C1");
  assert.equal(res.joint.factVersion, "f1");
  assert.equal(res.joint.purpose, "daily-net");
  assert.deepEqual(res.joint.stores, REQUEST.stores);
  assert.deepEqual(res.joint.dates, REQUEST.dates);

  // 3. 规则与有效依据（实际选中的 r2 对象与 basis/effective/摘要/裁决材料引用）
  assert.equal(res.joint.rule.ruleVersion, "r2");
  assert.equal(res.joint.rule.ruleStatus, "confirmed");
  assert.deepEqual(res.joint.rule.basis, { net: "eventDate", returnDisplay: "originalSaleDate" });
  assert.deepEqual(res.joint.rule.effective, { from: "2026-01-31", to: "2026-02-01" });
  assert.equal(res.joint.rule.sha256, res.semantic.loaded.rules.ruleDigests.r2);
  assert.match(res.joint.rule.sha256, /^[0-9a-f]{64}$/);
  const r2Rule = allRules().find((r: any) => r.ruleVersion === "r2");
  assert.deepEqual(res.joint.rule.evidence, r2Rule.evidence);

  // 4. 约束标识、内容与检查对象；与独立 runSemanticCheck 在同一输入上判定一致
  assert.equal(res.joint.constraints.constraintSetId, BASE.constraintSetId);
  assert.equal(res.joint.constraints.sha256, res.semantic.loaded.constraints.sha256);
  assert.deepEqual(res.joint.constraints.content.objectTypes, BASE.objectTypes);
  assert.deepEqual(res.joint.constraints.content.constraints, BASE.constraints);
  assert.deepEqual(res.joint.constraints.checkedObjectKeys, res.semantic.objects.map((o: any) => o.key));
  const expR2 = semanticExpected("expected-r2-f1");
  assert.deepEqual(res.joint.constraints.checkedObjectKeys, expR2.objectKeys);
  assertSemanticAgainstExpected(res.semantic, expR2, "联合语义报告");

  const standalone = runSemanticCheckLocal();
  assert.deepEqual(res.semantic.checks, standalone.checks, "共享投影 checks 与 08D 独立入口在相同全量输入上逐项一致");
  assert.deepEqual(res.semantic.objects, standalone.objects, "共享投影 objects 与 08D 独立入口逐字段一致");

  // 5. 入口 provenance 与组合记录相互指向；08D 不自称计算/消费，联合组合证明由本轮承担
  for (const entry of [report, ask]) {
    assert.equal(entry.provenance.constraintSetId, BASE.constraintSetId);
    assert.equal(entry.provenance.constraintsSha256, res.joint.constraints.sha256);
    assert.equal(entry.provenance.semanticStatus, "pass");
    assert.equal(entry.provenance.batch, "C1");
    assert.equal(entry.provenance.ruleVersion, "r2");
    assert.deepEqual(entry.provenance.basis, res.decision.basis);
    assert.deepEqual(entry.provenance.computeInput.eventIds, res.joint.inputEventIds);
  }
  assert.equal(res.semantic.computationVerified, false);
  assert.equal(res.semantic.consumptionVerified, false);
  assert.deepEqual(res.joint.semanticSelfClaim, { computationVerified: false, consumptionVerified: false });
  assert.equal(res.joint.verificationOk, true);
  assert.equal(res.joint.consumption.sharedFrozenObject, true);
  assert.equal(res.joint.consumption.distinctReceipts, true);

  // 溯源组合记录为纯 JSON（不含 session 函数或闭包），可直接持久化核对
  assert.deepEqual(JSON.parse(JSON.stringify(res.joint)), res.joint);

  const t05 = runT05(report.rows, spec.rows, "baseline-r2-joint");
  assert.equal(t05.status, "ok", JSON.stringify(t05.issues));
  assert.equal(t05.data.mismatchCount, 0);
});

function runSemanticCheckLocal() {
  return runSemanticCheck({ factsInput: fixture("raw-c1"), rules: allRules(), ruleVersions: ["r2"], constraints: structuredClone(BASE) });
}

test("08E-1 正常切换 r1/r2 与回切缓存命中：总量相同陷阱被逐日列识破，1 月 31 日已发布视图不回写，二次扣减不出现", () => {
  const session = createComputeSession();
  const r1 = runC1JointPipeline(jointInput({ ruleVersion: "r1", session, expectedCalls: 1 }));
  const r2 = runC1JointPipeline(jointInput({ ruleVersion: "r2", session, expectedCalls: 2 }));
  const r1Back = runC1JointPipeline(jointInput({ ruleVersion: "r1", session, expectedCalls: 2 }));

  assert.equal(r1.entries.report.status, "ok");
  assert.equal(r2.entries.report.status, "ok");
  assert.equal(r1Back.entries.report.status, "ok");
  assertEntriesMatchExpectedRows(r1, EXPECTED_CASES.cases["baseline-r1"].rows, "r1 基线");
  assertEntriesMatchExpectedRows(r2, EXPECTED_CASES.cases["baseline-r2"].rows, "r2 对照");
  assertEntriesMatchExpectedRows(r1Back, EXPECTED_CASES.cases["baseline-r1"].rows, "回切 r1 命中缓存");
  assertSemanticAgainstExpected(r1.semantic, semanticExpected("expected-r1-f1"), "r1 semantic");
  assertSemanticAgainstExpected(r2.semantic, semanticExpected("expected-r2-f1"), "r2 semantic");

  assert.notEqual(r1.entries.report.callId, r2.entries.report.callId);
  assert.equal(r1Back.entries.report.callId, r1.entries.report.callId, "回切 r1 复用原冻结计算 callId");
  assert.equal(session.metrics().computeCalls, 2, "r1→r2→r1 共精算两次，第三次命中缓存");
  assert.equal(lookupConsumptionRecord(r1Back.entries.report).result, lookupConsumptionRecord(r1.entries.report).result);
  assert.ok(lookupConsumptionRecord(r1Back.entries.report) !== lookupConsumptionRecord(r1.entries.report));

  // 已发布 r1 视图对象未被 r2 或回切改写
  assert.ok(Object.isFrozen(lookupConsumptionRecord(r1.entries.report).result));
  assert.deepEqual(lookupConsumptionRecord(r1.entries.report).result.rows, EXPECTED_CASES.cases["baseline-r1"].rows);
  const pub = EXPECTED_C.publishedView20260131;
  const pubRow = rowAt(r1.entries.report.rows, pub.store, pub.date);
  assert.equal(pubRow.netMinor, pub.netMinor);
  assert.equal(pubRow.returnDisplayMinor, pub.returnDisplayMinor);
  assert.equal(pub.ruleVersion, "r1");
  assert.equal(r2.entries.report.rows.find((x: any) => x.store === pub.store && x.date === pub.date).returnDisplayMinor, 3000, "r2 另算新冻结视图不改写 r1 已发布行");

  // 对照 08C 独立预期 expected-c.json 与 09B-2 totalsOnlyTrap / oldTableDoubleDeduction
  for (const [name, res, exp] of [["baseline", r1, EXPECTED_C.baseline], ["variant", r2, EXPECTED_C.variant]] as const) {
    for (const er of exp.rows) {
      const actual = rowAt(res.entries.ask.rows, er.store, er.date);
      assert.equal(actual.netMinor, er.netMinor, `${name} 08C 独立预期净额`);
      assert.equal(actual.returnDisplayMinor, er.returnDisplayMinor, `${name} 08C 独立预期展示`);
    }
    const nonNullSum = (field: string) => res.entries.report.rows.reduce((acc: number, r: any) => acc + (r[field] ?? 0), 0);
    assert.equal(nonNullSum("netMinor"), exp.sum.netMinor);
    assert.equal(nonNullSum("returnDisplayMinor"), exp.sum.returnDisplayMinor);
  }

  const sumJia = (rows: any[], field: string) => rows.filter((r: any) => r.store === "甲" && r[field] !== null).reduce((a: number, r: any) => a + r[field], 0);
  assert.equal(sumJia(r1.entries.report.rows, "netMinor"), EXPECTED_CASES.totalsOnlyTrap["甲两日合计"].netMinor);
  assert.equal(sumJia(r2.entries.report.rows, "netMinor"), EXPECTED_CASES.totalsOnlyTrap["甲两日合计"].netMinor);
  assert.equal(sumJia(r1.entries.report.rows, "returnDisplayMinor"), EXPECTED_CASES.totalsOnlyTrap["甲两日合计"].returnDisplayMinor);
  assert.equal(sumJia(r2.entries.report.rows, "returnDisplayMinor"), EXPECTED_CASES.totalsOnlyTrap["甲两日合计"].returnDisplayMinor);
  assert.notEqual(rowAt(r1.entries.report.rows, "甲", "2026-01-31").returnDisplayMinor, rowAt(r2.entries.report.rows, "甲", "2026-01-31").returnDisplayMinor);
  assert.notEqual(r1.entries.report.computeDigest, r2.entries.report.computeDigest);

  const old = EXPECTED_CASES.oldTableDoubleDeduction;
  assert.notEqual(rowAt(r1.entries.report.rows, "甲", "2026-01-31").netMinor, old["甲@2026-01-31"].r1);
  assert.notEqual(rowAt(r2.entries.report.rows, "甲", "2026-01-31").netMinor, old["甲@2026-01-31"].r2);
  assert.notEqual(rowAt(r1.entries.report.rows, "甲", "2026-02-01").netMinor, old["甲@2026-02-01"].r1);
  assert.notEqual(rowAt(r2.entries.report.rows, "甲", "2026-02-01").netMinor, old["甲@2026-02-01"].r2);
  assert.equal(rowAt(r1.entries.report.rows, "乙", "2026-01-31").netMinor, null, "无已核事件是缺失而非 0");
  assert.equal(rowAt(r1.entries.report.rows, "乙", "2026-02-01").netMinor, 0, "已核零是 0 而非缺失");

  assert.equal(runT05(r1.entries.report.rows, EXPECTED_CASES.cases["baseline-r1"].rows, "joint-r1-pos").status, "ok");
  assert.equal(runT05(r2.entries.report.rows, EXPECTED_CASES.cases["baseline-r2"].rows, "joint-r2-pos").status, "ok");
  const cross = runT05(r2.entries.report.rows, EXPECTED_CASES.cases["baseline-r1"].rows, "joint-r2-vs-r1-neg");
  assert.equal(cross.status, "failed", "r2 总量同但列分布错，T05 对照 r1 独立预期必须判失败");
  assert.ok(cross.data.differences.some((d: any) => d.field === "returnDisplayMinor" && d.key?.store === "甲" && d.key?.date === "2026-01-31"));
});

test("08E-1 独立预期变体矩阵：f2 修订变更、+15、零退货、窄门店/窄日期的逐日金额与状态在两端和缓存重放一致", () => {
  const caseInputs: Record<string, any> = {
    "changed-r1": { raw: fixture("changed-c1"), ruleVersion: "r1" },
    "changed-r2": { raw: fixture("changed-c1"), ruleVersion: "r2" },
    "plus15-r1": { raw: rawVariant("plus15"), ruleVersion: "r1" },
    "plus15-r2": { raw: rawVariant("plus15"), ruleVersion: "r2" },
    "zero-return-r1": { raw: fixture("zero-return-c1"), ruleVersion: "r1" },
    "zero-return-r2": { raw: fixture("zero-return-c1"), ruleVersion: "r2" },
    "narrow-store-r1": { raw: fixture("raw-c1"), ruleVersion: "r1", request: EXPECTED_CASES.cases["narrow-store-r1"].request },
    "narrow-date-r1": { raw: fixture("raw-c1"), ruleVersion: "r1", request: EXPECTED_CASES.cases["narrow-date-r1"].request },
  };
  for (const [name, input] of Object.entries(caseInputs)) {
    const spec = EXPECTED_CASES.cases[name];
    const session = createComputeSession();
    const req = input.request ?? spec.request ?? REQUEST;
    const res = runC1JointPipeline(jointInput({ ...input, request: req, session, expectedCalls: 1 }));
    assert.equal(res.entries.report.status, spec.status, `${name} report 状态`);
    assert.equal(res.entries.ask.status, spec.status, `${name} ask 状态`);
    assertEntriesMatchExpectedRows(res, spec.rows, `${name}`);
    assert.equal(res.entries.report.factVersion, spec.factVersion);
    assert.equal(res.joint.factVersion, spec.factVersion);
    assert.equal(res.decision.basis.net, spec.basis.net);
    assert.equal(res.decision.basis.returnDisplay, spec.basis.returnDisplay);
    const frozen = lookupConsumptionRecord(res.entries.report).result;
    assert.equal(frozen.eventsApplied, spec.eventsApplied, `${name} 实际进入精算事件数`);
    assert.equal(res.joint.inputEventIds.length, spec.eventsApplied);
    assert.equal(frozen.netBasis, spec.basis.net);
    assert.equal(frozen.returnBasis, spec.basis.returnDisplay);
    if (spec.limitations) {
      for (const [code, fields] of Object.entries(spec.limitations)) {
        const item = frozen.limitations.find((l: any) => l.code === code);
        assert.ok(item, `${name} 冻结 limitations 含 ${code}`);
        for (const [k, v] of Object.entries(fields as any)) assert.deepEqual(item[k], v, `${name}.${code}.${k}`);
        assert.ok(res.entries.ask.answer.includes(code), `${name} 问答可见 ${code}`);
        assert.ok(visibleHtml(res.entries.report.html).includes(code), `${name} 报告可见 HTML 含 ${code}`);
      }
    }
    if (spec.reconciliation) {
      for (const [k, v] of Object.entries(spec.reconciliation)) assert.equal(res.facts.reconciliation[k], v, `${name} 对账 ${k}`);
    }
    if (name.startsWith("changed")) {
      assert.ok(res.joint.inputEventKeys.includes("c@2"), `${name} 使用 c 的修订 2`);
      assert.ok(!res.joint.inputEventKeys.includes("c@1"), `${name} 不把已被替代的 c 修订 1 送入计算`);
    }
    if (name.startsWith("zero-return")) {
      const zeroDate = spec.basis.returnDisplay === "originalSaleDate" ? "2026-01-31" : "2026-02-01";
      const otherDate = zeroDate === "2026-01-31" ? "2026-02-01" : "2026-01-31";
      const zero = rowAt(res.entries.report.rows, "乙", zeroDate);
      assert.equal(zero.returnDisplayMinor, 0);
      assert.equal(zero.returnDisplayState, "observed", "有零退货为 observed 0");
      const empty = rowAt(res.entries.report.rows, "乙", otherDate);
      assert.equal(empty.returnDisplayMinor, null);
      assert.equal(empty.returnDisplayState, "empty");
      assert.equal(rowAt(res.entries.report.rows, "乙", "2026-01-31").netMinor, null, "乙 01-31 无销售事件净额为缺失而非 0");
      assert.equal(rowAt(res.entries.report.rows, "乙", "2026-02-01").netMinor, 0, "乙 02-01 销售已核零净额为 0");
    }
    assert.equal(res.verification.ok, true, `${name} 联合 verification`);
    assert.equal(verifySharedConsumption({ session, expectedCalls: 1, outputs: [res.entries.report, res.entries.ask] }).ok, true);

    // 同会话原样重放：命中缓存不重复精算，两端仍各拿新消费凭据
    const again = runC1JointPipeline(jointInput({ ...input, request: req, session, expectedCalls: 1 }));
    assert.equal(session.metrics().computeCalls, 1, `${name} 重放不重复精算`);
    assert.equal(again.entries.report.callId, res.entries.report.callId);
    assert.ok(lookupConsumptionRecord(again.entries.report) !== lookupConsumptionRecord(res.entries.report));
    assertEntriesMatchExpectedRows(again, spec.rows, `${name} 重放`);
  }

  assert.equal(runT05(runC1JointPipeline(jointInput({ raw: fixture("zero-return-c1"), ruleVersion: "r2" })).entries.report.rows, EXPECTED_CASES.cases["zero-return-r2"].rows, "zero-r2").status, "ok");
  assert.equal(runT05(runC1JointPipeline(jointInput({ raw: fixture("changed-c1"), ruleVersion: "r2" })).entries.report.rows, EXPECTED_CASES.cases["changed-r2"].rows, "changed-r2").status, "ok");
});

test("08E-1 真缺原日、已知越窗与同版冲突严格分开：限用只给有依据净额与准确可见原因，冲突值不进任何入口，恢复重验", () => {
  // A. 真缺原销售日：d 的展示列停止、净额保留，上游 ORIGINAL_SALE_DATE_UNVERIFIED 与裁决 MISSING_ORIGINAL_SALE_DATE 均可见
  const missing = runC1JointPipeline(jointInput({ raw: rawVariant("missing-link"), ruleVersion: "r2" }));
  assert.equal(missing.entries.report.status, "limited");
  assert.equal(missing.entries.ask.status, "limited");
  assertEntriesMatchExpectedRows(missing, EXPECTED_CASES.cases["missing-link-r2"].rows, "missing-link-r2");
  assert.equal(missing.decision.displayComplete, false, "真缺原销售日展示完整性待核");
  assert.deepEqual(missing.decision.computable.returnDisplay, ["c"]);
  assert.ok(missing.semantic.checks.filter((c: any) => c.id.startsWith("S6-anchor:")).every((c: any) => c.verdict === "pass"), "局部缺原单不破坏约束双锚点本身，全部 S6-anchor 仍 pass");
  const missingF1 = runC1JointPipeline(
    jointInput({ raw: readJson(join(repoRoot, "tests/b03-2d/fixtures/raw-c1-d-original-missing.json")), ruleVersion: "r2" }),
  );
  assertSemanticAgainstExpected(missingF1.semantic, semanticExpected("expected-r2-f1-d-original-missing"), "08D 配套 f1 缺原单预期");
  assertEntriesMatchExpectedRows(missingF1, EXPECTED_CASES.cases["missing-link-r2"].rows, "f1 缺原单可见行金额与 f4 变体一致");
  const missingHtml = visibleHtml(missing.entries.report.html);
  for (const code of ["MISSING_ORIGINAL_SALE_DATE", "RETURN_ORIGINAL_LINK_MISSING", "ORIGINAL_SALE_DATE_UNVERIFIED", "FACTS_ISSUES"]) {
    assert.ok(missingHtml.includes(code), `missing 报告可见 ${code}`);
    assert.ok(missing.entries.ask.answer.includes(code), `missing 问答可见 ${code}`);
  }
  assert.ok(!missing.entries.ask.answer.includes("OUT_OF_WINDOW"), "真缺原日不冒充已知越窗");
  const missLinkLim = lookupConsumptionRecord(missing.entries.report).result.limitations.find((l: any) => l.code === "RETURN_ORIGINAL_LINK_MISSING");
  assert.equal(missLinkLim.pendingReturnMinor, 1000);
  assert.deepEqual(missLinkLim.attributableReturnMinorByDate, { "2026-01-31": 2000 }, "披露有依据可归集局部金额 2000 与待核金额 1000");
  assert.equal(missLinkLim.eventIds.join(","), "d");

  // B. 已知发生日越窗：g(02-02 发生、原销售日 01-31) 行级 OUT_OF_WINDOW 排除，01-31 展示仍是 3000 不被污染，02-01 为正常留空而非 incomplete
  const outWin = runC1JointPipeline(jointInput({ raw: rawVariant("out-of-window"), ruleVersion: "r2" }));
  assert.equal(outWin.entries.report.status, "limited");
  assert.equal(outWin.entries.ask.status, "limited");
  assertEntriesMatchExpectedRows(outWin, EXPECTED_CASES.cases["out-of-window-r2"].rows, "out-of-window-r2");
  assert.equal(outWin.decision.displayComplete, true, "行级越窗排除后剩余展示已核完整（displayComplete=true）");
  assert.equal(outWin.facts.issues.length, 0);
  assert.deepEqual(
    outWin.semantic.checks.filter((c: any) => c.verdict !== "pass").map((c: any) => ({ id: c.id, verdict: c.verdict })),
    [{ id: "S5-row:r2:g", verdict: "limited" }],
    "语义侧只有局部 S5-row 限用，无锚点缺依据",
  );
  assert.deepEqual(outWin.joint.excluded.byDecision, ["g"]);
  assert.deepEqual([...outWin.joint.inputEventIds].sort(), ["a", "b", "c", "d", "e"]);
  assert.ok(outWin.joint.excluded.stops.some((s: any) => s.code === "OUT_OF_WINDOW" && s.eventIds.join(",") === "g"));
  assert.ok(visibleHtml(outWin.entries.report.html).includes("OUT_OF_WINDOW"));
  assert.ok(outWin.entries.ask.answer.includes("OUT_OF_WINDOW"));
  assert.ok(!outWin.entries.ask.answer.includes("MISSING_ORIGINAL_SALE_DATE"), "已知越窗不冒充真缺原单");
  assert.ok(!outWin.entries.ask.answer.includes("RETURN_ORIGINAL_LINK_MISSING"));
  assert.equal(rowAt(outWin.entries.report.rows, "甲", "2026-01-31").returnDisplayMinor, 3000, "越窗 g 的 700 未混入 1 月 31 日退货展示");

  // C. 同修订异值冲突：08B 隔离 b 两行，只保留无冲突事件；冲突值既不净额扣减也不展示，准确冲突码两端可见
  const conflict = runC1JointPipeline(jointInput({ raw: fixture("conflict-c1"), ruleVersion: "r1" }));
  assert.equal(conflict.entries.report.status, "limited");
  assert.equal(conflict.entries.ask.status, "limited");
  assertEntriesMatchExpectedRows(conflict, EXPECTED_CASES.cases["conflict-r1"].rows, "conflict-r1");
  assert.deepEqual(conflict.facts.events.map((e: any) => e.id), ["a", "c", "d", "e"]);
  assert.deepEqual(conflict.joint.inputEventIds, ["a", "c", "d", "e"], "冲突事件 b 未进入 computeFacts 与任何精算输入");
  assert.ok(!conflict.computeFacts.events.some((e: any) => e.id === "b"));
  assert.equal(conflict.computeFacts.events.length, 4);
  for (const [k, v] of Object.entries(EXPECTED_CASES.cases["conflict-r1"].reconciliation)) {
    assert.equal(conflict.facts.reconciliation[k], v, `conflict 对账 ${k}`);
  }
  const cRec = conflict.facts.reconciliation;
  assert.equal(cRec.validEventRows + cRec.quarantinedRows + cRec.resendDropped + cRec.supersededDropped, cRec.sourceRows);
  assert.equal(rowAt(conflict.entries.report.rows, "甲", "2026-01-31").netMinor, 4000, "甲 01-31 净额仅 a(6000)-c(2000)=4000，不含冲突 b 的 6000 或 6500");
  assert.ok(visibleHtml(conflict.entries.report.html).includes("SAME_REVISION_CONFLICT"), "报告可见 HTML 披露具体冲突码而非仅 FACTS_ISSUES");
  assert.ok(conflict.entries.ask.answer.includes("SAME_REVISION_CONFLICT"), "问答可见文本披露具体冲突码");
  assert.equal(conflict.verification.ok, true);

  // D. 缺原单恢复基线并带 priorReport：08D 标出需重验，实际已重推并通过；d 的 r2 展示对象在演进中标为新增
  const session = createComputeSession();
  const beforeMissing = runC1JointPipeline(jointInput({ raw: rawVariant("missing-link"), ruleVersion: "r2", session }));
  assert.equal(beforeMissing.entries.report.status, "limited");
  const recovered = runC1JointPipeline(jointInput({ raw: fixture("raw-c1"), ruleVersion: "r2", priorReport: beforeMissing.semantic, session }));
  assert.equal(recovered.entries.report.status, "ok");
  assert.equal(recovered.entries.ask.status, "ok");
  assert.equal(recovered.semantic.status, "pass");
  assert.equal(recovered.semantic.evolution.priorStatus, "limited");
  assert.equal(recovered.semantic.evolution.requiresRevalidation, true, "从 limited 恢复后首跑标记重验且已按当前实际输入重推");
  assert.ok(recovered.semantic.evolution.newObjects.includes("C|d|1|returnDisplay|r2|originalSaleDate"));
  assertEntriesMatchExpectedRows(recovered, EXPECTED_CASES.cases["baseline-r2"].rows, "缺原单恢复基线");
  assert.equal(recovered.verification.ok, true);
});

test("08E-1 未决/歧义/asOf 越窗与规则撤回恢复：不回落旧口径、不读热缓存、确认恢复后重验且原文件不变", () => {
  // 未决 r0、歧义 auto、asOf 超窗
  const pending = runC1JointPipeline(jointInput({ ruleVersion: "r0" }));
  assert.equal(pending.entries.report.status, "stopped");
  assert.equal(pending.entries.ask.status, "stopped");
  assert.equal(pending.entries.report.code, "RULE_PENDING");
  assert.equal(pending.entries.report.callId, null);
  assert.equal(pending.session.metrics().computeCalls, 0);
  assert.equal(pending.semantic.status, "not-evaluated");
  const expPending = EXPECTED_C.decisionCases.find((c: any) => c.ruleVersion === "r0").expect;
  assert.equal(pending.decision.status, expPending.status);
  assert.equal(pending.decision.ruleStatus, expPending.ruleStatus);
  assert.equal(pending.decision.basis, expPending.basis);
  assert.deepEqual(pending.decision.stopped.map((s: any) => s.code), expPending.stoppedCodes);

  const ambiguous = runC1JointPipeline(jointInput({ ruleVersion: null }));
  assert.equal(ambiguous.entries.report.status, "stopped");
  assert.equal(ambiguous.entries.report.code, "AMBIGUOUS_RULE");
  assert.equal(ambiguous.session.metrics().computeCalls, 0);
  const expAmb = EXPECTED_C.decisionCases.find((c: any) => c.ruleVersion === null).expect;
  assert.deepEqual(ambiguous.decision.stopped.map((s: any) => s.code), expAmb.stoppedCodes);

  const asOfOut = runC1JointPipeline(jointInput({ ruleVersion: "r2", asOf: "2026-02-05" }));
  assert.equal(asOfOut.entries.report.status, "stopped");
  assert.equal(asOfOut.entries.ask.status, "stopped");
  assert.equal(asOfOut.entries.report.code, "OUT_OF_WINDOW");
  assert.equal(asOfOut.session.metrics().computeCalls, 0);

  // 热缓存已在手时撤回 r2：整批停止且不消费原 r2 缓存，不回落 r1；恢复后重验并重算（规则 history 入键）
  const session = createComputeSession();
  const warm = runC1JointPipeline(jointInput({ session }));
  assert.equal(warm.entries.report.status, "ok");
  const rules = allRules();
  const metaW = { by: "管理报表负责人（合成角色）", at: "2026-02-04", reason: "联合供给撤回核验" };
  const withdrawnRules = withdrawRule(rules, "r2", metaW);
  const withdrawn = runC1JointPipeline(jointInput({ rules: withdrawnRules, ruleVersion: "r2", session }));
  assert.equal(withdrawn.entries.report.status, "stopped");
  assert.equal(withdrawn.entries.ask.status, "stopped");
  assert.equal(withdrawn.entries.report.code, "RULE_WITHDRAWN");
  assert.equal(withdrawn.entries.report.rows, null);
  assert.equal(withdrawn.entries.ask.answer, null);
  assert.equal(withdrawn.session.metrics().computeCalls, 1, "撤回不触发精算");
  assert.equal(withdrawn.session.metrics().consumers.length, 2, "撤回运行未消费热缓存中的旧 r2 返回（消费日志仍只有最初 2 条）");
  assert.equal(withdrawn.decision.basis, null);
  assert.ok(withdrawn.decision.stopped[0].candidates.some((c: string) => c.startsWith("r1:confirmed")), "r1 仍已确认但不得自动回落");

  const restoredRules = restoreRule(withdrawnRules, "r2", { by: "管理报表负责人（合成角色）", at: "2026-02-05", reason: "依据复核后恢复" });
  const restored = runC1JointPipeline(jointInput({ rules: restoredRules, ruleVersion: "r2", priorReport: warm.semantic, session }));
  assert.equal(restored.entries.report.status, "ok");
  assert.equal(restored.entries.ask.status, "ok");
  assert.equal(restored.semantic.status, "pass");
  assert.equal(restored.semantic.evolution.rulesChanged, true, "撤回/恢复改变规则 history 摘要，演进如实标规则变化");
  assert.equal(restored.semantic.evolution.requiresRevalidation, true);
  assert.equal(restored.rule.history.length, 2);
  assert.equal(session.metrics().computeCalls, 2, "恢复规则对象变化后重新精算一次");
  assert.equal(restored.entries.report.computeDigest, warm.entries.report.computeDigest, "金额与 r2 基线一致");
  assertEntriesMatchExpectedRows(restored, EXPECTED_CASES.cases["baseline-r2"].rows, "规则恢复后 r2 行");
  assert.equal(restored.verification.ok, true);

  // confirmRule：未决 r0 经 08C 原确认入口补齐 r1 定义后可在同一联合入口计算，且实际选版为 r0；磁盘规则文件未改
  const r1 = allRules().find((r: any) => r.ruleVersion === "r1");
  const definition = {
    effectiveFrom: r1.effectiveFrom,
    effectiveTo: r1.effectiveTo,
    netBasis: r1.netBasis,
    returnBasis: r1.returnBasis,
    currency: r1.currency,
    adjudicator: r1.adjudicator,
    decidedOn: r1.decidedOn,
    evidence: r1.evidence,
    display: r1.display,
    note: r1.note,
  };
  const confirmedRules = confirmRule(allRules(), "r0", definition, { by: "门店运营负责人（合成角色）", at: "2026-02-10", reason: "业务方确认基线口径" });
  const confirmed = runC1JointPipeline(jointInput({ rules: confirmedRules, ruleVersion: "r0", constraints: BASE }));
  assert.equal(confirmed.entries.report.status, "ok");
  assert.equal(confirmed.entries.ask.status, "ok");
  assert.equal(confirmed.decision.ruleVersion, "r0");
  assert.equal(confirmed.semantic.loaded.rules.selected[0].ruleVersion, "r0");
  assert.equal(confirmed.joint.rule.ruleVersion, "r0");
  assert.ok(confirmed.semantic.objects.every((o: any) => o.identity.ruleVersion === "r0"));
  assert.ok(confirmed.semantic.objects.filter((o: any) => o.objectType === "returnDisplay").every((o: any) => o.identity.basis === "eventDate" && o.dateBinding.field === "date"));
  assertEntriesMatchExpectedRows(confirmed, EXPECTED_CASES.cases["baseline-r1"].rows, "r0 确认后按确认定义计算");
  assert.equal(confirmed.verification.ok, true);
  assert.equal(allRules().find((r: any) => r.ruleVersion === "r0").status, "pending", "08C 转换返回新数组，磁盘 r0 规则实件未被改写");
});

test("08E-1 演进独立预期与约束重核：f1→f2 符合 expected-evolution，缺上次摘要保守标缺证；约束文本改变必重核且可合理命中精算缓存", () => {
  const claimsC = constraintFixture("semantic-c1-claims-f2");
  const session = createComputeSession();
  const prior = runC1JointPipeline(jointInput({ raw: fixture("raw-c1"), ruleVersion: "r2", constraints: BASE, session }));
  assert.equal(prior.semantic.status, "pass");
  const cur = runC1JointPipeline(jointInput({ raw: fixture("changed-c1"), ruleVersion: "r2", constraints: claimsC, priorReport: prior.semantic, session, expectedCalls: 2 }));
  assert.equal(cur.entries.report.status, "ok");
  assert.equal(cur.semantic.status, "pass");
  const exp = semanticExpected("expected-evolution-f1-to-f2");
  const evo = cur.semantic.evolution;
  for (const k of ["currentFactVersion", "priorFactVersion", "changedEvents", "newEvents", "removedEvents", "rulesChanged", "requiresRevalidation", "compatibilityBasis", "newObjects", "removedObjects", "sameNames"]) {
    assert.deepEqual(evo[k], exp[k], `evolution.${k} 等于独立预期`);
  }
  assert.equal(evo.constraintsChanged, true, "BASE 换 claims 约束集视为约束变化");
  assert.deepEqual([...evo.unchangedObjectKeys].sort(), [...exp.unchangedObjectKeys].sort(), "未变对象键集合与独立预期完全一致（集合无序比较、成员与数量均不放宽）");
  assert.ok(!JSON.stringify(cur.semantic.checks).includes("compatibleWith"), "自报 compatibleWith 不进入任何判定 checks");
  assert.deepEqual(cur.semantic.selfReportedClaimsNotTrusted.constraints, exp.selfReportedClaimsNotTrusted, "claims 自报兼容不被采信");
  assertEntriesMatchExpectedRows(cur, EXPECTED_CASES.cases["changed-r2"].rows, "f2 演进后两端行");
  assert.notEqual(cur.entries.report.callId, prior.entries.report.callId);
  assert.equal(cur.verification.ok, true);

  const replayNoChange = runC1JointPipeline(jointInput({ raw: fixture("changed-c1"), ruleVersion: "r2", constraints: claimsC, priorReport: cur.semantic, session, expectedCalls: 2 }));
  assert.equal(replayNoChange.semantic.evolution.requiresRevalidation, false, "同一约束集同一事实重放不要求重验");
  assert.equal(session.metrics().computeCalls, 2, "无变化重放命中原精算缓存");

  // 上次报告缺事件摘要：不伪造未变对象清单，标记证据不全并要求重验；当次已按当前事实重推
  const brokenPrior = structuredClone(runC1JointPipeline(jointInput({ raw: fixture("raw-c1"), ruleVersion: "r2", constraints: claimsC })).semantic);
  delete brokenPrior.loaded.facts.eventDigests.a;
  const brokenCur = runC1JointPipeline(jointInput({ priorReport: brokenPrior, constraints: claimsC }));
  assert.equal(brokenCur.semantic.status, "pass");
  assert.equal(brokenCur.semantic.evolution.evidenceIncomplete, true);
  assert.equal(brokenCur.semantic.evolution.requiresRevalidation, true);
  assert.ok(brokenCur.semantic.evolution.missingPriorDigestEvents.includes("a"));
  assert.ok(!brokenCur.semantic.evolution.unchangedObjectKeys.some((k: string) => k.startsWith("C|a|")), "缺摘要事件的对象不列入已证未变");
  assert.ok(brokenCur.semantic.evolution.unchangedObjectKeys.includes("C|b|1|net|r2"));
  assertEntriesMatchExpectedRows(brokenCur, EXPECTED_CASES.cases["baseline-r2"].rows, "缺上次摘要重推当前结果");

  // 约束内容/版本号改变：同一热缓存上 constraintsSha256 重新生成并写入两端 provenance，证明未沿用旧核验结论
  const cSession = createComputeSession();
  const before = runC1JointPipeline(jointInput({ constraints: BASE, session: cSession }));
  const beforeConsumers = cSession.metrics().consumers.length;
  const revC = structuredClone(BASE);
  revC.constraintSetId = "c1-semantic-v1-rev2";
  revC.constraints.find((k: any) => k.id === "S5-date-binding").statement = "修订声明文本：仍核对每个对象日期绑定字段由实际选中规则决定且落在生效区间";
  const after = runC1JointPipeline(jointInput({ constraints: revC, session: cSession, expectedCalls: 1 }));
  assert.equal(after.semantic.status, "pass");
  assert.notEqual(after.semantic.loaded.constraints.sha256, before.semantic.loaded.constraints.sha256, "约束内容变化产生新约束摘要");
  assert.equal(after.semantic.constraintSetId, "c1-semantic-v1-rev2");
  assert.equal(after.entries.report.provenance.constraintsSha256, after.semantic.loaded.constraints.sha256);
  assert.equal(after.entries.ask.provenance.constraintsSha256, after.semantic.loaded.constraints.sha256);
  assert.equal(cSession.metrics().computeCalls, 1, "精算输入未变时精算缓存可命中，但语义核验已重新执行");
  assert.equal(after.entries.report.callId, before.entries.report.callId);
  assert.equal(cSession.metrics().consumers.length, beforeConsumers + 2, "重核后产生两份新的消费记录");
  assert.equal(after.joint.constraints.content.constraints.find((k: any) => k.id === "S5-date-binding").statement, revC.constraints.find((k: any) => k.id === "S5-date-binding").statement);
  assert.equal(after.verification.ok, true);
});

test("08E-1 正反顺序观察真实计算次数与副作用：r1↔r2 换序与 valid/冲突先后序结果一致、冲突从不计精算", () => {
  const fwd = createComputeSession();
  const f1 = runC1JointPipeline(jointInput({ ruleVersion: "r1", session: fwd, expectedCalls: 1 }));
  const f2 = runC1JointPipeline(jointInput({ ruleVersion: "r2", session: fwd, expectedCalls: 2 }));

  const rev = createComputeSession();
  const r2 = runC1JointPipeline(jointInput({ ruleVersion: "r2", session: rev, expectedCalls: 1 }));
  const r1 = runC1JointPipeline(jointInput({ ruleVersion: "r1", session: rev, expectedCalls: 2 }));

  assert.equal(fwd.metrics().computeCalls, 2);
  assert.equal(rev.metrics().computeCalls, 2);
  assert.equal(r1.entries.report.computeDigest, f1.entries.report.computeDigest);
  assert.equal(r2.entries.report.computeDigest, f2.entries.report.computeDigest);
  assertEntriesMatchExpectedRows(r1, EXPECTED_CASES.cases["baseline-r1"].rows, "反序 r1");
  assertEntriesMatchExpectedRows(r2, EXPECTED_CASES.cases["baseline-r2"].rows, "反序 r2");
  assert.notEqual(lookupConsumptionRecord(r1.entries.report).result, lookupConsumptionRecord(f1.entries.report).result, "不同会话各自冻结，不跨会话转发凭据");

  const badC = constraintFixture("semantic-c1-wrong-binding"); // r2 下拒绝
  // 顺序 A：valid → conflict → valid
  const sA = createComputeSession();
  const a1 = runC1JointPipeline(jointInput({ session: sA }));
  assert.equal(sA.metrics().computeCalls, 1);
  assert.equal(sA.metrics().consumers.length, 2);
  const aBad = runC1JointPipeline(jointInput({ constraints: badC, session: sA }));
  assert.equal(aBad.entries.report.status, "stopped");
  assert.equal(aBad.entries.ask.status, "stopped");
  assert.equal(sA.metrics().computeCalls, 1);
  assert.equal(sA.metrics().consumers.length, 2);
  const a2 = runC1JointPipeline(jointInput({ session: sA }));
  assert.equal(sA.metrics().computeCalls, 1);
  assert.equal(sA.metrics().consumers.length, 4);

  // 顺序 B：conflict first → valid
  const sB = createComputeSession();
  const bBad = runC1JointPipeline(jointInput({ constraints: badC, session: sB }));
  assert.equal(bBad.entries.report.status, "stopped");
  assert.equal(bBad.entries.ask.status, "stopped");
  assert.equal(sB.metrics().computeCalls, 0);
  assert.equal(sB.metrics().consumers.length, 0);
  const b1 = runC1JointPipeline(jointInput({ session: sB }));
  assert.equal(sB.metrics().computeCalls, 1);
  assert.equal(sB.metrics().consumers.length, 2);

  assert.equal(a2.entries.report.computeDigest, b1.entries.report.computeDigest);
  assert.deepEqual(a2.entries.report.rows, b1.entries.report.rows);
  assert.deepEqual(a2.entries.ask.rows, b1.entries.ask.rows);
  assert.equal(a2.verification.ok, true);
  assert.equal(b1.verification.ok, true);
  assert.equal(lookupConsumptionRecord(a2.entries.report).result, lookupConsumptionRecord(a1.entries.report).result, "顺序 A 恢复后回到冲突前同一冻结计算，未拼接冲突中间态");
});

test("08E-1 旧结果拼接/跨会话同值/跨调用拼接/弃用与篡改均过不了共享核验；联合不采信传入成品", () => {
  const sA = createComputeSession();
  const sB = createComputeSession();
  const a1 = runC1JointPipeline(jointInput({ ruleVersion: "r1", session: sA }));
  const a2 = runC1JointPipeline(jointInput({ ruleVersion: "r2", session: sA }));
  const b1 = runC1JointPipeline(jointInput({ ruleVersion: "r1", session: sB }));
  assert.equal(a1.entries.report.computeDigest, b1.entries.report.computeDigest, "跨会话两次独立计算确实同值同摘要（制造同值陷阱）");

  assert.equal(verifySharedConsumption({ session: sA, outputs: [a1.entries.report, a1.entries.ask] }).ok, true);

  // 1. 跨会话拼接：同值同 digest，但凭据属于另一会话 → 拒绝
  const crossSession = verifySharedConsumption({ session: sA, outputs: [a1.entries.report, b1.entries.ask] });
  assert.equal(crossSession.ok, false);
  assert.ok(crossSession.issues.some((i: any) => i.code === "DISCARDED_RETURN"));

  // 2. 同会话跨调用拼接：r1 报告 + r2 问答（同会话但不同冻结返回）→ DIGEST_MISMATCH
  const crossCall = verifySharedConsumption({ session: sA, outputs: [a1.entries.report, a2.entries.ask] });
  assert.equal(crossCall.ok, false);
  assert.ok(crossCall.issues.some((i: any) => i.code === "DIGEST_MISMATCH"));

  // 3. 展开拷贝丢失非枚举消费令牌 → DISCARDED_RETURN
  const spreadFake = { ...a1.entries.ask };
  assert.equal(lookupConsumptionRecord(spreadFake), null);
  const spreadVer = verifySharedConsumption({ session: sA, outputs: [a1.entries.report, spreadFake] });
  assert.equal(spreadVer.ok, false);
  assert.ok(spreadVer.issues.some((i: any) => i.code === "DISCARDED_RETURN"));

  // 4. 纯字段拼装同值对象（复制 callId/computeDigest/rows/answer）无凭据 → DISCARDED_RETURN
  const assembled = {
    kind: "ask",
    status: a1.entries.ask.status,
    callId: a1.entries.ask.callId,
    computeDigest: a1.entries.ask.computeDigest,
    rows: structuredClone(a1.entries.ask.rows),
    sharedRows: structuredClone(a1.entries.ask.sharedRows),
    limitations: structuredClone(a1.entries.ask.limitations),
    answer: a1.entries.ask.answer,
  };
  assert.equal(verifySharedConsumption({ session: sA, outputs: [a1.entries.report, assembled] }).ok, false);

  // 5. 改可见文本/行后核验拒绝，恢复原文后再验通过（对照只改单变量）
  const sT = createComputeSession();
  const tRes = runC1JointPipeline(jointInput({ session: sT }));
  assert.ok(tRes.entries.ask.answer.includes("净额 10000 分"));
  const origAnswer = tRes.entries.ask.answer;
  tRes.entries.ask.answer = origAnswer.replace("净额 10000 分", "净额 99999 分");
  const tamperedAns = verifySharedConsumption({ session: sT, outputs: [tRes.entries.report, tRes.entries.ask] });
  assert.equal(tamperedAns.ok, false);
  assert.ok(tamperedAns.issues.some((i: any) => i.code === "DISCARDED_RETURN"));
  tRes.entries.ask.answer = origAnswer;
  assert.equal(verifySharedConsumption({ session: sT, outputs: [tRes.entries.report, tRes.entries.ask] }).ok, true, "恢复原文本后同一凭据核验恢复通过");

  const origRows = tRes.entries.report.rows;
  tRes.entries.report.rows = origRows.map((r: any) => ({ ...r, netMinor: 1 }));
  const tamperedRows = verifySharedConsumption({ session: sT, outputs: [tRes.entries.report, tRes.entries.ask] });
  assert.equal(tamperedRows.ok, false);
  assert.ok(tamperedRows.issues.some((i: any) => i.code === "DISCARDED_RETURN"));
  tRes.entries.report.rows = origRows;
  assert.equal(verifySharedConsumption({ session: sT, outputs: [tRes.entries.report, tRes.entries.ask] }).ok, true);

  // 6. 调用后弃用/传入旧成品：调用方塞 entries 成品也不会被联合入口转发为新结果；新输出只属于本次 session
  const sFresh = createComputeSession();
  const fresh = runC1JointPipeline(jointInput({ session: sFresh, entries: { report: a1.entries.report, ask: a1.entries.ask }, outputs: [b1.entries.report] }));
  assert.notEqual(fresh.entries.report, a1.entries.report);
  assert.notEqual(fresh.entries.ask, b1.entries.ask);
  assert.equal(lookupConsumptionRecord(fresh.entries.report).session, sFresh);
  assert.equal(lookupConsumptionRecord(fresh.entries.ask).session, sFresh);
  assert.equal(verifySharedConsumption({ session: sFresh, expectedCalls: 1, outputs: [fresh.entries.report, fresh.entries.ask] }).ok, true);
});

test("08E-1 CLI 只接原入口：--constraints 走联合入口，阻断/限用/缺件/未授权/别名冲突不写出且原件零变化，不带参数保持独立原行为", async (t: any) => {
  const dir = makeTempDir("sfde-2e1-cli-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = (name: string, value: any) => {
    const p = join(dir, name);
    writeFileSync(p, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    return p;
  };
  const rawPath = w("raw.json", fixture("raw-c1"));
  const missingRawPath = w("missing-raw.json", rawVariant("missing-link"));
  const rulesPath = w("rules.json", allRules());
  const reqPath = w("request.json", REQUEST);
  const authPath = w("grant.json", AUTH);
  const revokedPath = w("revoked.json", { ...AUTH, status: "revoked" });
  const baseCPath = w("base-c.json", BASE);
  const wrongCPath = w("wrong-c.json", constraintFixture("semantic-c1-wrong-binding"));
  const insuffC = structuredClone(BASE);
  delete insuffC.constraints[0].factAnchor;
  const insuffCPath = w("insuff-c.json", insuffC);

  const baseArgs = (over: Record<string, string> = {}) => {
    const map: Record<string, string> = {
      "--raw": rawPath,
      "--rules-file": rulesPath,
      "--rule-version": "r2",
      "--request": reqPath,
      "--authorization": authPath,
      "--consumer": "both",
      "--package-root": pkgRoot,
      ...over,
    };
    return Object.entries(map).flatMap(([k, v]) => [k, v]);
  };

  // A. 联合 CLI ok：走 runC1JointPipeline 并写出含 joint/semantic/verification 的 JSON 与 10A HTML
  const okOut = join(dir, "ok-out.json");
  const okHtml = join(dir, "ok-report.html");
  const okCli = await runCli(baseArgs({ "--constraints": baseCPath, "--out": okOut, "--render-out": okHtml }), { cwd: dir });
  assert.equal(okCli.exitCode, 0, JSON.stringify(okCli.summary));
  assert.equal(okCli.summary.ok, true);
  assert.equal(okCli.summary.written.length, 2);
  const okPayload = JSON.parse(readFileSync(okOut, "utf8"));
  assert.ok(okPayload.joint && okPayload.semantic, "联合写出带组合溯源与语义报告");
  assert.equal(okPayload.verification.ok, true);
  assert.equal(okPayload.semantic.status, "pass");
  assert.equal(okPayload.semantic.computationVerified, false);
  assert.equal(okPayload.semantic.consumptionVerified, false);
  assert.deepEqual(okPayload.report.rows, EXPECTED_CASES.cases["baseline-r2"].rows);
  assert.deepEqual(okPayload.ask.rows, EXPECTED_CASES.cases["baseline-r2"].rows);
  assert.ok(readFileSync(okHtml, "utf8").includes("3000"));

  // 预置哨兵输出：记录字节与 inode/mtime，所有非 ok 写出都必须完全不动
  const sentinelOut = join(dir, "sentinel-out.json");
  const sentinelHtml = join(dir, "sentinel-report.html");
  writeFileSync(sentinelOut, "SENTINEL_JSON_V1\n", "utf8");
  writeFileSync(sentinelHtml, "SENTINEL_HTML_V1\n", "utf8");
  const stBefore = { out: statSync(sentinelOut), html: statSync(sentinelHtml) };
  const assertSentinelsUntouched = (label: string) => {
    assert.equal(readFileSync(sentinelOut, "utf8"), "SENTINEL_JSON_V1\n", `${label}: out 字节不变`);
    assert.equal(readFileSync(sentinelHtml, "utf8"), "SENTINEL_HTML_V1\n", `${label}: html 字节不变`);
    assert.equal(statSync(sentinelOut).ino, stBefore.out.ino, `${label}: out inode 不变（未替换）`);
    assert.equal(statSync(sentinelHtml).ino, stBefore.html.ino, `${label}: html inode 不变`);
    assert.equal(statSync(sentinelOut).mtimeMs, stBefore.out.mtimeMs, `${label}: out mtime 不变`);
    assert.equal(statSync(sentinelHtml).mtimeMs, stBefore.html.mtimeMs, `${label}: html mtime 不变`);
  };

  // B. 错绑拒绝 → 退出 2、written 空、哨兵与约束原件不变
  const wrongBytes = readFileSync(wrongCPath, "utf8");
  const wrongCli = await runCli(baseArgs({ "--constraints": wrongCPath, "--out": sentinelOut, "--render-out": sentinelHtml }), { cwd: dir });
  assert.equal(wrongCli.exitCode, 2);
  assert.equal(wrongCli.summary.ok, false);
  assert.deepEqual(wrongCli.summary.written, []);
  assert.ok(wrongCli.summary.statuses.every((s: any) => s.status === "stopped" && s.code === "SEMANTIC_CONSTRAINT_REJECTED"));
  assertSentinelsUntouched("错绑阻断");
  assert.equal(readFileSync(wrongCPath, "utf8"), wrongBytes);

  // C. 必要依据不足 → 不新建目标文件，目录无暂存残留
  const neverOut = join(dir, "never-out.json");
  const neverHtml = join(dir, "never-report.html");
  const insuffCli = await runCli(baseArgs({ "--constraints": insuffCPath, "--out": neverOut, "--render-out": neverHtml }), { cwd: dir });
  assert.equal(insuffCli.exitCode, 2);
  assert.ok(insuffCli.summary.statuses.every((s: any) => s.code === "SEMANTIC_BASIS_INSUFFICIENT"));
  assert.equal(existsSync(neverOut), false);
  assert.equal(existsSync(neverHtml), false);
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith(".sfde-2g1-")), [], "无暂存文件残留");
  assertSentinelsUntouched("必要依据不足阻断");

  // D. 局部限用：进程内已验证保留可算净额与原因；CLI 沿用原只写 ok 契约退出 2 不写文件
  const limCli = await runCli(baseArgs({ "--raw": missingRawPath, "--constraints": baseCPath, "--out": neverOut, "--render-out": neverHtml }), { cwd: dir });
  assert.equal(limCli.exitCode, 2);
  assert.ok(limCli.summary.statuses.every((s: any) => s.status === "limited"));
  assert.equal(existsSync(neverOut), false);
  assert.equal(existsSync(neverHtml), false);
  assertSentinelsUntouched("limited 不覆盖既有文件");

  // E. 约束文件缺失 + 原料文件也缺失：报 constraints 不可读而非 raw，证明先读约束、未读原料且未写文件
  const noCPath = join(dir, "no-such-constraints.json");
  const noRawPath = join(dir, "no-such-raw.json");
  await assert.rejects(
    runCli(baseArgs({ "--constraints": noCPath, "--raw": noRawPath, "--out": sentinelOut, "--render-out": sentinelHtml }), { cwd: dir }),
    (err: any) => {
      assert.equal(err.code, "INPUT_UNREADABLE");
      assert.ok(err.message.startsWith("constraints 不是可读 JSON"), `实际错误：${err.message}`);
      return true;
    },
  );
  assertSentinelsUntouched("约束缺件先于原料拒绝");

  // F. 撤权 + 约束文件不存在：不预读约束，直接 denied SCOPE_REVOKED（若预读 constraints 会抛 INPUT_UNREADABLE）
  const revokeCli = await runCli(
    baseArgs({ "--constraints": noCPath, "--authorization": revokedPath, "--out": sentinelOut, "--render-out": sentinelHtml }),
    { cwd: dir },
  );
  assert.equal(revokeCli.exitCode, 2);
  assert.ok(revokeCli.summary.statuses.every((s: any) => s.status === "denied" && s.code === "SCOPE_REVOKED"), JSON.stringify(revokeCli.summary));
  assertSentinelsUntouched("撤权零预读约束");

  // G. --out 指向约束文件本身或其硬链接别名 → OUTPUT_CONFLICT 拒绝覆盖原件
  const baseCBefore = readFileSync(baseCPath, "utf8");
  await assert.rejects(
    runCli(baseArgs({ "--constraints": baseCPath, "--out": baseCPath }), { cwd: dir }),
    (err: any) => err.code === "OUTPUT_CONFLICT",
  );
  const hardAlias = join(dir, "constraints-hardlink.json");
  linkSync(baseCPath, hardAlias);
  await assert.rejects(
    runCli(baseArgs({ "--constraints": baseCPath, "--out": hardAlias }), { cwd: dir }),
    (err: any) => err.code === "OUTPUT_CONFLICT",
  );
  assert.equal(readFileSync(baseCPath, "utf8"), baseCBefore, "约束原件与硬链接均未被覆盖");

  // H. 不带 --constraints：保持 09B-2 独立入口原行为，写出不含 joint/semantic
  const plainOut = join(dir, "plain-out.json");
  const plainHtml = join(dir, "plain.html");
  const plainCli = await runCli(baseArgs({ "--out": plainOut, "--render-out": plainHtml }), { cwd: dir });
  assert.equal(plainCli.exitCode, 0);
  const plainPayload = JSON.parse(readFileSync(plainOut, "utf8"));
  assert.equal("joint" in plainPayload, false);
  assert.equal("semantic" in plainPayload, false);
  assert.deepEqual(plainPayload.report.rows, EXPECTED_CASES.cases["baseline-r2"].rows);
});

test("08E-1 来源未确认 pending 拒绝正式计算与恢复复验：08B 隔离问题保留，联合链路 0 精算 0 消费，recovery 后回基线", () => {
  const session = createComputeSession();
  const pending = runC1JointPipeline(jointInput({ raw: fixture("pending-c1"), ruleVersion: "r2", session }));
  assert.equal(pending.entries.report.status, "stopped");
  assert.equal(pending.entries.ask.status, "stopped");
  assert.equal(pending.entries.report.code, "FACTS_PENDING");
  assert.equal(pending.entries.report.rows, null);
  assert.equal(pending.entries.ask.answer, null);
  assert.equal(pending.entries.report.callId, null);
  assert.equal(pending.semantic.status, "not-evaluated");
  assert.equal(session.metrics().computeCalls, 0);
  assert.equal(session.metrics().consumers.length, 0);
  assert.equal(pending.facts.status, "pending");
  assert.equal(pending.facts.reconciliation.complete, false);
  const codes = pending.facts.issues.map((i: any) => i.code);
  for (const c of ["SOURCE_NOT_CONFIRMED", "SUPPLEMENT_NATURE_UNVERIFIED", "AMOUNT_INVALID", "ORIGINAL_SALE_DATE_UNVERIFIED"]) {
    assert.ok(codes.includes(c), `上游问题码保留 ${c}`);
  }
  assert.ok(!pending.facts.events.some((e: any) => e.id === "d"), "金额未核的 d 已被 08B 隔离，不进当前事实");

  // 08D 独立检查对同一 pending 原料给 limited（非 pass）且同样不宣称计算/消费；作为演进 priorReport 接入联合恢复
  const pendingSem = runSemanticCheck({ factsInput: fixture("pending-c1"), rules: allRules(), ruleVersions: ["r2"], constraints: structuredClone(BASE) });
  assert.equal(pendingSem.status, "limited");
  assert.equal(pendingSem.loaded.facts.status, "pending");
  assert.equal(pendingSem.computationVerified, false);
  assert.equal(pendingSem.consumptionVerified, false);

  const recovered = runC1JointPipeline(jointInput({ raw: fixture("recovery-c1"), ruleVersion: "r2", priorReport: pendingSem, session }));
  assert.equal(recovered.entries.report.status, "ok");
  assert.equal(recovered.entries.ask.status, "ok");
  assert.equal(recovered.semantic.status, "pass");
  assert.equal(recovered.semantic.evolution.priorStatus, "limited");
  assert.equal(recovered.semantic.evolution.requiresRevalidation, true);
  assert.equal(session.metrics().computeCalls, 1, "pending 未算，恢复后仅精算一次");
  assertEntriesMatchExpectedRows(recovered, EXPECTED_CASES.cases["baseline-r2"].rows, "recovery-c1 恢复基线");
  assert.equal(recovered.verification.ok, true);
});

test("08E-1 冲突/无关变化区分：窄请求下无关门店与无关日期增量不进语义证据且命中原缓存；范围内 +15 才改值重算", () => {
  // A. 无关门店变化：请求只含甲，额外注入乙店 yi-extra 销售（variants.mjs 既有 extra-yi）
  const narrowStoreReq = EXPECTED_CASES.cases["narrow-store-r1"].request;
  const sStore = createComputeSession();
  const cleanStore = runC1JointPipeline(jointInput({ raw: fixture("raw-c1"), ruleVersion: "r1", request: narrowStoreReq, session: sStore, expectedCalls: 1 }));
  assertEntriesMatchExpectedRows(cleanStore, EXPECTED_CASES.cases["narrow-store-r1"].rows, "窄门店 clean");
  const extraStore = runC1JointPipeline(jointInput({ raw: rawVariant("extra-yi"), ruleVersion: "r1", request: narrowStoreReq, session: sStore, expectedCalls: 1 }));
  assert.equal(extraStore.entries.report.status, "ok");
  assertEntriesMatchExpectedRows(extraStore, EXPECTED_CASES.cases["narrow-store-r1"].rows, "窄门店加乙无关增量行不变");
  assert.equal(extraStore.entries.report.computeDigest, cleanStore.entries.report.computeDigest);
  assert.equal(extraStore.entries.report.callId, cleanStore.entries.report.callId, "无关变化命中同一冻结计算缓存");
  assert.equal(sStore.metrics().computeCalls, 1, "无关门店增量不触发重算");
  assert.equal(extraStore.semantic.loaded.facts.inputSha256, cleanStore.semantic.loaded.facts.inputSha256, "限域事实完全相同，无关行未进语义证据");
  assert.deepEqual(extraStore.semantic.loaded.facts.eventKeys, ["a@1", "b@1", "c@1", "d@1"]);
  assert.ok(extraStore.semantic.objects.every((o: any) => o.identity.eventId !== "yi-extra" && o.identity.eventId !== "e"));
  assert.equal(extraStore.verification.ok, true);

  // B. 无关日期变化：r1 请求只问 01-31，额外注入 02-01 extra-0201 销售（variants.mjs 既有 extra-0201）
  const narrowDateReq = EXPECTED_CASES.cases["narrow-date-r1"].request;
  const sDate = createComputeSession();
  const cleanDate = runC1JointPipeline(jointInput({ raw: fixture("raw-c1"), ruleVersion: "r1", request: narrowDateReq, session: sDate, expectedCalls: 1 }));
  const extraDate = runC1JointPipeline(jointInput({ raw: rawVariant("extra-0201"), ruleVersion: "r1", request: narrowDateReq, session: sDate, expectedCalls: 1 }));
  assertEntriesMatchExpectedRows(extraDate, EXPECTED_CASES.cases["narrow-date-r1"].rows, "窄日期加无关日期增量行不变");
  assert.equal(extraDate.entries.report.computeDigest, cleanDate.entries.report.computeDigest);
  assert.equal(extraDate.entries.report.callId, cleanDate.entries.report.callId);
  assert.equal(sDate.metrics().computeCalls, 1);
  assert.equal(extraDate.semantic.loaded.facts.inputSha256, cleanDate.semantic.loaded.facts.inputSha256);
  assert.deepEqual(extraDate.semantic.loaded.facts.eventKeys, ["a@1", "b@1", "c@1"]);
  assert.ok(extraDate.semantic.objects.every((o: any) => o.identity.eventId !== "extra-0201"));

  // C. 相关范围内变化：同一窄门店范围内甲 02-01 新增 +15 销售会真实改净额、换摘要、重算一次，两端同向更新
  const plusNarrowRows = EXPECTED_CASES.cases["plus15-r1"].rows.filter((r: any) => r.store === "甲");
  const plusStore = runC1JointPipeline(jointInput({ raw: rawVariant("plus15"), ruleVersion: "r1", request: narrowStoreReq, session: sStore, expectedCalls: 2 }));
  assert.equal(plusStore.entries.report.status, "ok");
  assertEntriesMatchExpectedRows(plusStore, plusNarrowRows, "窄门店内甲 +15 相关变化");
  assert.notEqual(plusStore.entries.report.computeDigest, cleanStore.entries.report.computeDigest);
  assert.notEqual(plusStore.entries.report.callId, cleanStore.entries.report.callId);
  assert.equal(sStore.metrics().computeCalls, 2);
  assert.ok(plusStore.semantic.loaded.facts.eventKeys.includes("f@1"));
  assert.ok(extraStore.semantic.loaded.facts.eventKeys.every((k: string) => k !== "f@1"));
  assert.equal(plusStore.verification.ok, true);
  assert.equal(verifySharedConsumption({ session: sStore, expectedCalls: 2, outputs: [plusStore.entries.report, plusStore.entries.ask] }).ok, true);
});
