// B03-2D R02 独立统计起点身份正反例（M18～M20）：采用 R06/方法论来源归属合成例，独立于场景 C 金额事件。
// 固定事实、对象类型、角色、实际加载规则版本与摘要，仅变统计起点；归属由事实与规则参数实算，不读预期文件。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../helpers/util.ts";
import { runStartIdentityCheck } from "./c/semantic-check.mjs";

type Row = Record<string, any>;

const fixturePath = join(repoRoot, "tests/b03-2d/fixtures/r06-origin-identity.json");
const FIXTURE_TEXT = readFileSync(fixturePath, "utf8");
const FIX = JSON.parse(FIXTURE_TEXT);

function baseInput(overrides: Row = {}): Row {
  return {
    factsInput: structuredClone(FIX.factsInput),
    rules: structuredClone(FIX.rules),
    ruleVersion: FIX.ruleVersion,
    constraints: structuredClone(FIX.constraints),
    statisticalStarts: structuredClone(FIX.statisticalStarts),
    candidates: [],
    ...overrides,
  };
}

function candidateOf(o: Row, extra: Row = {}): Row {
  return { objectType: o.objectType, identity: structuredClone(o.identity), attribution: o.attribution, factVersion: o.factVersion, ...extra };
}

function check(report: Row, id: string): Row {
  const c = report.checks.find((x: Row) => x.id === id);
  assert.ok(c, `缺少检查 ${id}`);
  return c;
}

test("R02 独立统计起点正例：事实/对象类型/角色/实际规则版本与摘要完全固定，仅变起点，两份合法身份与归属并存", () => {
  const beforeText = readFileSync(fixturePath, "utf8");
  const r2024 = runStartIdentityCheck(baseInput({ statisticalStarts: ["2024-01"] }));
  const r2025 = runStartIdentityCheck(baseInput({ statisticalStarts: ["2025-01"] }));
  assert.equal(r2024.status, "pass");
  assert.equal(r2025.status, "pass");
  assert.equal(r2024.objects.length, 2);
  assert.equal(r2025.objects.length, 2);

  assert.deepEqual(r2024.loaded.facts, r2025.loaded.facts, "两次运行加载事实与摘要完全相同");
  assert.deepEqual(r2024.loaded.rule, r2025.loaded.rule, "实际加载规则版本、状态与摘要完全相同");
  assert.match(r2024.loaded.rule.sha256, /^[0-9a-f]{64}$/);
  assert.equal(r2024.objectType, r2025.objectType);
  assert.equal(r2024.role, r2025.role);

  const a24 = r2024.objects.find((o: Row) => o.identity.subjectId === "person-A");
  const a25 = r2025.objects.find((o: Row) => o.identity.subjectId === "person-A");
  const b24 = r2024.objects.find((o: Row) => o.identity.subjectId === "person-B");
  const b25 = r2025.objects.find((o: Row) => o.identity.subjectId === "person-B");
  assert.equal(a24.attribution, "2024-12", "起点 2024-01 时 2024-12 在窗口内，归最近前次活跃月");
  assert.equal(a25.attribution, "起点前历史", "起点改为 2025-01 时 2024-12 落到起点前，归起点前历史");
  assert.notEqual(a24.key, a25.key);
  assert.deepEqual({ ...a24.identity, statisticalStart: "2025-01" }, a25.identity, "身份仅 statisticalStart 一维不同");
  assert.equal(b24.attribution, "2026-04");
  assert.equal(b25.attribution, "2026-04", "另一主体在两起点下最近前次活跃月同为 2026-04、归属文字可相同，但身份键仍按起点区分");
  assert.notEqual(b24.key, b25.key);
  for (const o of [...r2024.objects, ...r2025.objects]) {
    assert.equal(o.knowledgeAnchor.ruleVersion, "k-origin-v1");
    assert.equal(o.knowledgeAnchor.sha256, r2024.loaded.rule.sha256, "每个对象挂实际加载规则摘要");
    assert.equal(o.knowledgeAnchor.status, "confirmed");
  }

  const both = runStartIdentityCheck(baseInput({ statisticalStarts: ["2024-01", "2025-01"] }));
  assert.equal(both.status, "pass", JSON.stringify(both.checks.filter((c: Row) => c.verdict !== "pass")));
  assert.equal(both.objects.length, 4);
  assert.equal(new Set(both.objects.map((o: Row) => o.key)).size, 4);
  assert.deepEqual(both.loaded.facts, r2024.loaded.facts, "并存运行与单起点运行事实及摘要一致");
  assert.deepEqual(both.loaded.rule, r2024.loaded.rule, "并存运行与单起点运行实际规则摘要一致");
  for (const expectedObj of [a24, a25, b24, b25]) {
    const found = both.objects.find((o: Row) => o.key === expectedObj.key);
    assert.ok(found, `并存报告保留 ${expectedObj.key}`);
    assert.deepEqual(found, expectedObj, "并存对象与各起点独立推导完全一致");
  }
  assert.equal(check(both, "I1-start-identity-distinct").verdict, "pass");
  assert.equal(check(both, "I2-exclusive-attribution").verdict, "pass");
  assert.equal(readFileSync(fixturePath, "utf8"), beforeText, "检查过程不修改夹具原件");
  assert.equal(FIXTURE_TEXT, beforeText);
});

test("R02 反例：身份漏 statisticalStart 碰撞拒绝且不覆盖；同起点互斥拒绝且保留原件，verified 自报不采信", () => {
  const coarse = baseInput();
  coarse.constraints.identity = coarse.constraints.identity.filter((f: string) => f !== "statisticalStart");
  const rCoarse = runStartIdentityCheck(coarse);
  assert.equal(rCoarse.status, "rejected");
  assert.equal(check(rCoarse, "I1-start-identity-distinct").verdict, "reject");
  assert.ok(rCoarse.checks.find((c: Row) => c.id === "I1-start-identity-distinct").evidence.some((e: string) => e.includes("2024-12") && e.includes("起点前历史")));
  const firstA = rCoarse.objects.find((o: Row) => o.identity.subjectId === "person-A");
  assert.equal(firstA.attribution, "2024-12", "碰撞后保留先推导原件，不被后一起点归属覆盖");

  const oneStartCoarse = runStartIdentityCheck(baseInput({ statisticalStarts: ["2024-01"], constraints: coarse.constraints }));
  assert.equal(oneStartCoarse.status, "limited", "单起点缺起点维度证据，不凭未碰撞判 pass");
  assert.equal(check(oneStartCoarse, "I1-start-identity-distinct").verdict, "limited");

  const r2024 = runStartIdentityCheck(baseInput({ statisticalStarts: ["2024-01"] }));
  const a24 = r2024.objects.find((o: Row) => o.identity.subjectId === "person-A");
  const validCand = candidateOf(a24, { verified: true });
  const grafted = { ...candidateOf(a24), attribution: "起点前历史", verified: true };
  const rConflict = runStartIdentityCheck(baseInput({ statisticalStarts: ["2024-01"], candidates: [validCand, grafted] }));
  assert.equal(rConflict.status, "rejected");
  assert.equal(check(rConflict, "I2-exclusive-attribution").verdict, "reject");
  assert.equal(check(rConflict, "I6-candidates").verdict, "reject");
  assert.equal(rConflict.candidates[0].verdict, "pass", "第一个合法归属通过");
  assert.equal(rConflict.candidates[1].verdict, "reject", "同起点第二个互斥归属拒绝");
  assert.ok(rConflict.candidates[1].problems.some((p: string) => p.startsWith("CANDIDATE_ATTRIBUTION_MISMATCH")));
  assert.deepEqual(rConflict.exclusiveConflicts, [{ key: a24.key, attributions: ["2024-12", "起点前历史"] }]);
  assert.equal(rConflict.objects.length, 2);
  assert.deepEqual(rConflict.objects.find((o: Row) => o.key === a24.key), a24, "同起点互斥被拒绝后原件逐字段不变");
  assert.equal(rConflict.selfReportedClaimsNotTrusted.candidates.length, 2, "双方 verified 只记录不采信");
  assert.equal(r2024.status, "pass", "先前报告对象未被后续调用修改");
});

test("R02 同起点重发去重：同键同内容（含键序重排）只计一次且通过", () => {
  const r2024 = runStartIdentityCheck(baseInput({ statisticalStarts: ["2024-01"] }));
  const a = candidateOf(r2024.objects.find((o: Row) => o.identity.subjectId === "person-A"));
  const b = candidateOf(r2024.objects.find((o: Row) => o.identity.subjectId === "person-B"));
  const reversedA = { ...a, identity: Object.fromEntries(Object.entries(a.identity).reverse()) };
  const rResend = runStartIdentityCheck(baseInput({ statisticalStarts: ["2024-01"], candidates: [a, reversedA, b, a] }));
  assert.equal(rResend.status, "pass");
  assert.equal(rResend.candidates.every((c: Row) => c.verdict === "pass"), true);
  assert.deepEqual(rResend.candidates.map((c: Row) => c.resend), [false, true, false, true]);
  assert.equal(rResend.resends.candidates, 2);
  assert.equal(rResend.objects.length, 2, "重发不新增对象");
  assert.match(check(rResend, "I6-candidates").detail, /去重 2/);
});

test("R02 双锚点与身份缺证不默认通过：局部缺字段只停依赖主体，pending/withdrawn/锚错不物化，恢复后复算一致", () => {
  const base = runStartIdentityCheck(baseInput({ statisticalStarts: ["2024-01"] }));
  assert.equal(base.status, "pass");

  const coarseFa = baseInput();
  coarseFa.constraints.factAnchor.fields = ["subjectId"];
  const rFa = runStartIdentityCheck(coarseFa);
  assert.equal(rFa.status, "limited");
  assert.equal(check(rFa, "I3-fact-anchor").verdict, "limited");

  const missField = baseInput({ statisticalStarts: ["2024-01"] });
  delete missField.factsInput.subjects[0].firstActiveMonth;
  const rMissField = runStartIdentityCheck(missField);
  assert.equal(rMissField.status, "limited", "缺事实字段只限制可验范围，不默认通过");
  assert.equal(check(rMissField, "I3-fact-anchor").verdict, "limited");
  assert.ok(rMissField.objects.every((o: Row) => o.identity.subjectId !== "person-A"), "缺 firstActiveMonth 的主体不物化");
  assert.ok(rMissField.objects.some((o: Row) => o.identity.subjectId === "person-B"), "字段齐全的主体局部结果保留");

  const missFactAnchorDecl = baseInput();
  delete missFactAnchorDecl.constraints.factAnchor;
  assert.equal(runStartIdentityCheck(missFactAnchorDecl).status, "limited");

  const pendingRules = structuredClone(FIX.rules);
  pendingRules[0].status = "pending";
  const rPending = runStartIdentityCheck(baseInput({ rules: pendingRules }));
  assert.equal(rPending.status, "limited");
  assert.equal(rPending.objects.length, 0, "知识未裁决不物化正式对象");

  const withdrawnRules = structuredClone(FIX.rules);
  withdrawnRules[0].status = "withdrawn";
  const rWithdrawn = runStartIdentityCheck(baseInput({ rules: withdrawnRules }));
  assert.equal(rWithdrawn.status, "rejected");
  assert.equal(rWithdrawn.objects.length, 0);

  const wrongKaVer = baseInput();
  wrongKaVer.constraints.knowledgeAnchor.ruleVersion = "k-origin-other";
  assert.equal(runStartIdentityCheck(wrongKaVer).status, "rejected");
  const wrongKaVal = baseInput();
  wrongKaVal.constraints.knowledgeAnchor.ruleValue = "other-rule";
  assert.equal(runStartIdentityCheck(wrongKaVal).status, "rejected");

  const badCands: unknown[] = [
    null,
    {},
    [],
    candidateOf(base.objects[0], { identity: { ...base.objects[0].identity, statisticalStart: 2024 } }),
    candidateOf(base.objects[0], { identity: { ...base.objects[0].identity, ruleVersion: "k-origin-v9" } }),
    candidateOf(base.objects[0], { factVersion: "f9" }),
    (() => { const c = candidateOf(base.objects[0]); delete c.identity.statisticalStart; return c; })(),
    candidateOf(base.objects[0], { identity: { ...base.objects[0].identity, unrelated: "x" } }),
  ];
  for (const [i, c] of badCands.entries()) {
    const r = runStartIdentityCheck(baseInput({ statisticalStarts: ["2024-01"], candidates: [c] }));
    assert.equal(r.status, "rejected", `badCands[${i}] 整体拒绝`);
    assert.equal(r.candidates[0].verdict, "reject", `badCands[${i}] 候选拒绝`);
    assert.ok(r.candidates[0].problems.length > 0, `badCands[${i}] 给出原因`);
  }

  const recovered = runStartIdentityCheck(baseInput({ statisticalStarts: ["2024-01"] }));
  assert.deepEqual(recovered, base, "补齐/恢复后同输入复算结果与基线完全一致");
  const cRaw = JSON.parse(readFileSync(join(repoRoot, "tests/b03-2b/fixtures/c1/raw-c1.json"), "utf8"));
  const cBase = JSON.parse(readFileSync(join(repoRoot, "tests/b03-2d/c/constraints/semantic-c1.json"), "utf8"));
  assert.deepEqual(Object.keys(cRaw.rows[0]).sort(), ["amountMinor", "date", "id", "lineNo", "originalSaleDate", "package", "revision", "store", "type"].sort());
  for (const forbiddenField of ["subjectId", "memberId", "statisticalStart"]) {
    assert.ok(cRaw.rows.every((r: Row) => !(forbiddenField in r)), `C 行不添加 ${forbiddenField}`);
    assert.ok(cBase.objectTypes.every((ot: Row) => !ot.identity.includes(forbiddenField)), `C 身份不添加 ${forbiddenField}`);
  }
});
