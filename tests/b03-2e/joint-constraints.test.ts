// B03-2E-1（08E-1）联合入口与必要语义约束门控自测。
// 复用 runC1JointPipeline / runC1Pipeline / evaluateSemanticProjection 共享链路；独立预期只来自既有 expected/*.json。
// 只证明离线确定性工程事实；08D 报告自身不宣称计算/消费已验，组合消费凭据由会话与 verifySharedConsumption 证明。
import test from "node:test";
import assert from "node:assert/strict";
import { loadRenderer } from "../b03-2g-1/lab/cli.mjs";
import { verifySharedConsumption } from "../b03-2g-1/lab/verify-shared.mjs";
import { createComputeSession, lookupConsumptionRecord } from "../b03-2g-1/lab/session.mjs";
import { loadRules } from "../b03-2c/c/local-rules.mjs";
import { runSemanticCheck, validateConstraintSet } from "../b03-2d/c/semantic-check.mjs";
import { runC1JointPipeline, runC1Pipeline } from "../b03-2g-2/pipeline.mjs";
import {
  AUTH,
  EXPECTED_CASES,
  REQUEST,
  assertEntriesMatchExpectedRows,
  assertSemanticAgainstExpected,
  candidateFixture,
  constraintFixture,
  fixture,
  pkgRoot,
  semanticExpected,
} from "./test-util.ts";

const { render } = await loadRenderer(pkgRoot);
const BASE = constraintFixture("semantic-c1");
const allRules = () => loadRules();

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

/** 惰性 getter 探针：始终计数；mustNotRead 中的键一旦被读立即抛错；values 未给出的可选键返回 undefined。 */
function lazySpies(values: Record<string, any> = {}, mustNotRead: string[] = ["raw", "rules"]) {
  const counts: Record<string, number> = { raw: 0, rules: 0, constraints: 0, candidates: 0, priorReport: 0 };
  const spies: any = {};
  for (const key of Object.keys(counts)) {
    Object.defineProperty(spies, key, {
      enumerable: true,
      configurable: true,
      get() {
        counts[key] += 1;
        if (mustNotRead.includes(key)) throw new Error(`UNEXPECTED_LAZY_READ:${key}`);
        if (Object.prototype.hasOwnProperty.call(values, key)) return values[key];
        return undefined;
      },
    });
  }
  return { spies, counts };
}

const ZERO_READS = { raw: 0, rules: 0, constraints: 0, candidates: 0, priorReport: 0 };
const checkOf = (res: any, id: string) => res.semantic?.checks?.find((c: any) => c.id === id);

/** 保留 getter 描述符组装入参（对象展开会立即求值 getter，因此测试探针必须用描述符拷贝）。 */
function withSpies(spies: any, plain: Record<string, any>) {
  return Object.defineProperties({ ...plain }, Object.getOwnPropertyDescriptors(spies));
}

function assertBothStopped(res: any, code: string, session: any, beforeCompute: number, beforeConsumers: number) {
  for (const kind of ["report", "ask"]) {
    const entry = res.entries[kind];
    assert.equal(entry.status, "stopped", `${kind} 必须 stopped，不得降级为 ok/limited`);
    assert.equal(entry.code, code, `${kind} 阻断码`);
    assert.equal(entry.callId, null, `${kind} 不得有 callId`);
    assert.equal(entry.computeDigest, null, `${kind} 不得有 computeDigest`);
    assert.equal(entry.rows, null, `${kind} 不得向入口提供行结果`);
    if (kind === "report") {
      assert.equal(entry.normalized, null, "report 不得提供展示对象");
      assert.equal(entry.html, null, "report 不得提供 HTML");
    } else {
      assert.equal(entry.answer, null, "ask 不得提供问答文本");
    }
    assert.equal(lookupConsumptionRecord(entry), null, `${kind} 不得持有本会话消费凭据`);
    assert.equal(entry.provenance.stage, "constraints", `${kind} 阻断阶段为 constraints`);
  }
  assert.equal(session.metrics().computeCalls, beforeCompute, "阻断前后真实精算次数不变");
  assert.equal(session.metrics().consumers.length, beforeConsumers, "会话消费日志未新增（未读缓存消费旧返回，也未新增消费凭据）");
  assert.equal(res.verification, null, "阻断运行不产出同源核验通过结果");
}

test("08E-1 最小试证：d 的 r2 日期绑定通过→错绑→同会话恢复→热缓存上再错绑/再恢复，保留独立入口", () => {
  const wrongCandidate = candidateFixture("wrong-binding-d");
  const passCandidate = [{ ...wrongCandidate[0], dateBinding: "2026-01-31" }];
  const session = createComputeSession();

  const steps: any[] = [];
  const run = (tag: string, candidates: any) => {
    const res = runC1JointPipeline(jointInput({ candidates, session }));
    const m = session.metrics();
    steps.push({ tag, status: res.entries.report.status, callId: res.entries.report.callId, computeCalls: m.computeCalls, consumers: m.consumers.length });
    return res;
  };

  const p1 = run("pass1", passCandidate);
  assert.equal(p1.semantic.status, "pass");
  assertSemanticAgainstExpected(p1.semantic, semanticExpected("expected-r2-f1"), "最小试证 pass1");
  assertEntriesMatchExpectedRows(p1, EXPECTED_CASES.cases["baseline-r2"].rows, "pass1");
  assert.equal(p1.verification.ok, true);
  const dObj = p1.semantic.objects.find((o: any) => o.key === "C|d|1|returnDisplay|r2|originalSaleDate");
  assert.deepEqual(dObj.dateBinding, { field: "originalSaleDate", value: "2026-01-31" }, "d 的 r2 退货展示真实绑定 originalSaleDate=2026-01-31，非发生日");

  const w1 = run("wrong1", wrongCandidate);
  assert.equal(w1.semantic.status, "rejected");
  assert.deepEqual(w1.semantic.candidates[0].problems, ["BINDING_MISMATCH:2026-02-01!=2026-01-31"]);
  assert.equal(w1.semantic.selfReportedClaimsNotTrusted.candidates[0].value, true, "自报 verified=true 被记录但不采信");

  const r1 = run("recover1", passCandidate);
  assert.equal(r1.entries.report.status, "ok");
  assert.equal(r1.entries.ask.status, "ok");
  assertEntriesMatchExpectedRows(r1, EXPECTED_CASES.cases["baseline-r2"].rows, "recover1");

  const w2 = run("wrong-on-warm-cache", wrongCandidate);
  const r2 = run("recover2", passCandidate);
  assert.equal(w2.entries.report.status, "stopped");
  assert.equal(r2.entries.report.status, "ok");
  assert.equal(session.metrics().computeCalls, 1, "全程基线只精算一次（恢复重放命中原冻结缓存）");
  assert.deepEqual(
    steps.map((s) => [s.tag, s.status, s.computeCalls, s.consumers]),
    [
      ["pass1", "ok", 1, 2],
      ["wrong1", "stopped", 1, 2],
      ["recover1", "ok", 1, 4],
      ["wrong-on-warm-cache", "stopped", 1, 4],
      ["recover2", "ok", 1, 6],
    ],
    "每次立即采样：错绑步精算与消费计数均不增长（热缓存也未被消费），恢复步各新增两份真实消费",
  );
  assert.ok(r1.session === session && w2.session === session);
  const recR = lookupConsumptionRecord(r2.entries.report);
  const recA = lookupConsumptionRecord(r2.entries.ask);
  assert.ok(recR && recA && recR !== recA, "报告与问答各持有一份独立消费凭据");
  assert.ok(recR.result === recA.result && Object.isFrozen(recR.result), "两份凭据指向同一冻结对象");
  assert.equal(r1.entries.report.callId, r2.entries.report.callId, "恢复后重放同一冻结计算句柄");
  assert.ok(recR !== lookupConsumptionRecord(r1.entries.report), "恢复重放生成新消费记录，不复用旧消费凭据");
  assert.equal(verifySharedConsumption({ session, expectedCalls: 1, outputs: [r2.entries.report, r2.entries.ask] }).ok, true);
  assert.equal(r2.semantic.computationVerified, false, "08D 报告不自称计算消费已验");
  assert.equal(r2.semantic.consumptionVerified, false);
  assert.equal(r2.joint.verificationOk, true, "组合证明由 08E-1 联合链路与 verifySharedConsumption 承担");

  const standalonePipeline = runC1Pipeline({
    raw: fixture("raw-c1"), rules: allRules(), ruleVersion: "r2", request: REQUEST, authorization: AUTH, render,
  });
  assert.equal(standalonePipeline.entries.report.status, "ok");
  assert.equal("joint" in standalonePipeline, false);
  assert.deepEqual(standalonePipeline.entries.report.rows, EXPECTED_CASES.cases["baseline-r2"].rows);
  assert.throws(
    () => runSemanticCheck({ factsInput: fixture("raw-c1"), ruleVersions: ["r2"], constraints: {} }),
    { code: "CONSTRAINT_SET_INVALID" },
  );
});

test("08E-1 缺件/形状无效/覆盖不完整不降级：前置拒绝不读原料规则；声明子集即使 08D pass 也不许当联合可用", () => {
  for (const missing of [undefined, null]) {
    const { spies, counts } = lazySpies({ constraints: missing });
    const res = runC1JointPipeline(withSpies(spies, { ruleVersion: "r2", request: REQUEST, authorization: AUTH }));
    assert.equal(res.entries.report.code, "SEMANTIC_CONSTRAINTS_MISSING");
    assert.equal(res.entries.ask.code, "SEMANTIC_CONSTRAINTS_MISSING");
    assert.equal(res.entries.report.status, "stopped");
    assert.equal(res.semantic.status, "invalid");
    assert.deepEqual(counts, { ...ZERO_READS, constraints: 1 }, "缺约束在读原料/规则前拒绝，未读 candidates/priorReport");
  }

  for (const [label, values, expectedCode, expectedCounts] of [
    ["空对象约束", { constraints: {} }, "SEMANTIC_CONSTRAINTS_INVALID", { ...ZERO_READS, constraints: 1 }],
    ["空机器约束数组", { constraints: { ...structuredClone(BASE), constraints: [] } }, "SEMANTIC_CONSTRAINTS_INVALID", { ...ZERO_READS, constraints: 1 }],
    ["候选非数组", { constraints: structuredClone(BASE), candidates: "bad" }, "SEMANTIC_CANDIDATES_OR_PRIOR_INVALID", { ...ZERO_READS, constraints: 1, candidates: 1 }],
    ["上次报告非对象", { constraints: structuredClone(BASE), priorReport: [] }, "SEMANTIC_CANDIDATES_OR_PRIOR_INVALID", { ...ZERO_READS, constraints: 1, candidates: 1, priorReport: 1 }],
  ] as const) {
    const { spies, counts } = lazySpies(values as Record<string, any>);
    const res = runC1JointPipeline(withSpies(spies, { ruleVersion: "r2", request: REQUEST, authorization: AUTH }));
    assert.equal(res.entries.report.status, "stopped", label);
    assert.equal(res.entries.ask.status, "stopped", label);
    assert.equal(res.entries.report.code, expectedCode, label);
    assert.equal(res.entries.report.rows, null, label);
    assert.deepEqual(counts, expectedCounts, `${label}: 逐级短路读取且在读原料/规则前拒绝`);
  }

  const warmSession = createComputeSession();
  const warm = runC1JointPipeline(jointInput({ session: warmSession }));
  assert.equal(warm.entries.report.status, "ok");
  const beforeCompute = warmSession.metrics().computeCalls;
  const beforeConsumers = warmSession.metrics().consumers.length;

  const noReturnRole = structuredClone(BASE);
  noReturnRole.objectTypes = noReturnRole.objectTypes.filter((o: any) => o.role === "net");
  const noS5 = structuredClone(BASE);
  noS5.constraints = noS5.constraints.filter((k: any) => k.id !== "S5-date-binding");
  const cases: Array<[string, any, string, string]> = [
    ["只声明 net 角色对象类型", noReturnRole, "OBJECT_ROLE_MISSING:returnDisplay", "pass"],
    ["漏声明 S5 日期绑定机器约束", noS5, "MACHINE_CONSTRAINT_UNDECLARED:S5-date-binding", "pass"],
    ["版本身份缺失（08D 单版本可过）", constraintFixture("semantic-c1-coarse-version"), "IDENTITY_RULE_VERSION_MISSING:net", "pass"],
  ];
  for (const [label, c, expectedCoverage, declaredReportStatus] of cases) {
    const res = runC1JointPipeline(jointInput({ constraints: c, session: warmSession }));
    assertBothStopped(res, "SEMANTIC_CONSTRAINTS_INCOMPLETE", warmSession, beforeCompute, beforeConsumers);
    assert.ok(res.joint.coverageErrors.includes(expectedCoverage), `${label}: coverageErrors=${JSON.stringify(res.joint.coverageErrors)}`);
    assert.equal(res.semantic.status, declaredReportStatus, `${label}: 如实保留 08D 对声明子集的报告，不篡改其 verdict`);
    assert.ok(res.entries.report.provenance.coverageErrors.includes(expectedCoverage), `${label}: 入口 provenance 可读到缺项`);
  }
  assert.equal(lookupConsumptionRecord(warm.entries.report).revoked, false, "约束声明不完整不抹杀此前有效结果，只是本次不得消费它");

  const coarseStandalone = runSemanticCheck({
    factsInput: fixture("raw-c1"),
    rules: allRules(),
    ruleVersions: ["r1"],
    constraints: constraintFixture("semantic-c1-coarse-version"),
  });
  assert.equal(coarseStandalone.status, "pass", "独立 08D 原入口保持自身已验口径，未被联合门控改动");
});

test("08E-1 日期绑定矛盾、错锚与必要依据不足在缓存读取前阻断；限用与缺依据严格分开", () => {
  const wrongBindingC = constraintFixture("semantic-c1-wrong-binding");

  const passR1 = runC1JointPipeline(jointInput({ ruleVersion: "r1", constraints: wrongBindingC }));
  assert.equal(passR1.entries.report.status, "ok");
  assert.equal(passR1.verification.ok, true);
  assertEntriesMatchExpectedRows(passR1, EXPECTED_CASES.cases["baseline-r1"].rows, "wrong-binding 约束在 r1 合法");

  const warmSession = createComputeSession();
  const warmR2 = runC1JointPipeline(jointInput({ constraints: BASE, session: warmSession }));
  assert.equal(warmR2.entries.report.status, "ok");
  const warmCompute = warmSession.metrics().computeCalls;
  const warmConsumers = warmSession.metrics().consumers.length;

  const wrongR2 = runC1JointPipeline(jointInput({ ruleVersion: "r2", constraints: wrongBindingC, session: warmSession }));
  assertBothStopped(wrongR2, "SEMANTIC_CONSTRAINT_REJECTED", warmSession, warmCompute, warmConsumers);
  assert.equal(checkOf(wrongR2, "S5-binding:returnDisplay@r2")?.verdict, "reject");

  for (const c of [constraintFixture("semantic-c1-pending-anchor"), constraintFixture("semantic-c1-unknown-anchor")]) {
    const res = runC1JointPipeline(jointInput({ constraints: c, session: warmSession }));
    assertBothStopped(res, "SEMANTIC_CONSTRAINT_REJECTED", warmSession, warmCompute, warmConsumers);
    assert.equal(checkOf(res, "S6-anchor:S5-date-binding")?.verdict, "reject");
  }
  const fixedR1OnR2 = structuredClone(BASE);
  fixedR1OnR2.constraints.find((k: any) => k.id === "S5-date-binding").knowledgeAnchor.ruleVersion = "r1";
  const fixedReject = runC1JointPipeline(jointInput({ ruleVersion: "r2", constraints: fixedR1OnR2, session: warmSession }));
  assertBothStopped(fixedReject, "SEMANTIC_CONSTRAINT_REJECTED", warmSession, warmCompute, warmConsumers);
  assert.match(checkOf(fixedReject, "S6-anchor:S5-date-binding").detail, /未在本次实际应用/);

  const noAnchor = structuredClone(BASE);
  delete noAnchor.constraints[0].factAnchor;
  assert.deepEqual(validateConstraintSet(noAnchor), [], "08D 基础形状仍认为合法，由真实共享投影核出缺依据 limited");

  const wrongFieldAnchor = structuredClone(BASE);
  wrongFieldAnchor.constraints[0].factAnchor.fields.push("fieldNotLoadedInFacts");

  const extraUnbacked = structuredClone(BASE);
  extraUnbacked.constraints.push({
    id: "S99-unbacked-claim",
    knowledgeAnchor: { aspect: "netBasis", ruleVersion: "followRule" },
    factAnchor: { fields: ["id"] },
    statement: "只有声明没有机器检查的约束",
  });

  for (const [label, c, limitedId] of [
    ["缺 factAnchor 字段依据", noAnchor, "S6-anchor:S1-unique-contribution"],
    ["声明事实锚点含未加载字段", wrongFieldAnchor, "S6-anchor:S1-unique-contribution"],
    ["追加无机器检查约束声明", extraUnbacked, "S6-anchor:S99-unbacked-claim"],
  ] as const) {
    const res = runC1JointPipeline(jointInput({ constraints: c, session: warmSession }));
    assertBothStopped(res, "SEMANTIC_BASIS_INSUFFICIENT", warmSession, warmCompute, warmConsumers);
    assert.equal(res.semantic.status, "limited", `${label}: 08D 对缺依据给 limited 而非 pass/reject`);
    assert.equal(checkOf(res, limitedId)?.verdict, "limited", label);
    assert.ok(res.joint.insufficientChecks.some((x: any) => x.id === limitedId), `${label}: insufficientChecks 记录缺依据项`);
  }
  assert.equal(lookupConsumptionRecord(warmR2.entries.report).revoked, false, "必要依据不足阻断不清空原有效凭据，仅禁止本次读取");
});

test("08E-1 实际选中裁决版本：ruleVersion=null 自动选 r2 时固定 r1 锚点仍拒绝，对象身份随实际选中版", () => {
  const onlyR2 = allRules().filter((r: any) => r.ruleVersion !== "r1");
  const fixedR2 = structuredClone(BASE);
  fixedR2.constraints.find((k: any) => k.id === "S5-date-binding").knowledgeAnchor.ruleVersion = "r2";

  const pass = runC1JointPipeline(jointInput({ rules: onlyR2, ruleVersion: null, asOf: "2026-02-01", constraints: fixedR2 }));
  assert.equal(pass.entries.report.status, "ok");
  assert.equal(pass.ruleVersionRequested, null);
  assert.equal(pass.decision.ruleVersion, "r2");
  assert.equal(pass.semantic.loaded.rules.selected[0].requested, null);
  assert.equal(pass.semantic.loaded.rules.selected[0].ruleVersion, "r2");
  assert.ok(pass.semantic.objects.every((o: any) => o.identity.ruleVersion === "r2" && o.knowledgeAnchor.ruleVersion === "r2"));
  assert.equal(pass.verification.ok, true);

  const fixedR1 = structuredClone(fixedR2);
  fixedR1.constraints.find((k: any) => k.id === "S5-date-binding").knowledgeAnchor.ruleVersion = "r1";
  const blocked = runC1JointPipeline(jointInput({ rules: onlyR2, ruleVersion: null, asOf: "2026-02-01", constraints: fixedR1 }));
  assert.equal(blocked.entries.report.status, "stopped");
  assert.equal(blocked.entries.ask.status, "stopped");
  assert.equal(blocked.entries.report.code, "SEMANTIC_CONSTRAINT_REJECTED");
  assert.equal(blocked.entries.report.callId, null);
  assert.equal(blocked.session.metrics().computeCalls, 0);
  assert.match(checkOf(blocked, "S6-anchor:S5-date-binding").detail, /知识锚点 r1 不可用: RULE_UNKNOWN/);
});

test("08E-1 不信外传 pass 与自报标志：r1 通过报告作 priorReport 也不能让 r2 错绑通过；verified=false 的正确候选照常过", () => {
  const wrongC = constraintFixture("semantic-c1-wrong-binding");
  const r1Pass = runC1JointPipeline(jointInput({ ruleVersion: "r1", constraints: wrongC }));
  assert.equal(r1Pass.semantic.status, "pass");

  const r2Forged = structuredClone(wrongC);
  r2Forged.claims = { pass: true, verified: true, compatibleWith: ["r2"] };
  const res = runC1JointPipeline(
    jointInput({
      ruleVersion: "r2",
      constraints: r2Forged,
      priorReport: r1Pass.semantic,
      semanticReport: r1Pass.semantic,
      semanticPass: true,
      verified: true,
    }),
  );
  assert.equal(res.entries.report.status, "stopped");
  assert.equal(res.entries.ask.status, "stopped");
  assert.equal(res.entries.report.code, "SEMANTIC_CONSTRAINT_REJECTED");
  assert.equal(res.session.metrics().computeCalls, 0);
  assert.equal(res.session.metrics().consumers.length, 0);
  assert.equal(checkOf(res, "S5-binding:returnDisplay@r2").verdict, "reject");
  assert.deepEqual(res.semantic.selfReportedClaimsNotTrusted.constraints, r2Forged.claims);
  assert.equal(res.semantic.evolution.priorStatus, "pass", "priorReport 仅作演进对照记录，不覆盖当次 reject");

  const wrongD = candidateFixture("wrong-binding-d")[0];
  const negFlagGood = runC1JointPipeline(jointInput({ candidates: [{ ...wrongD, dateBinding: "2026-01-31", verified: false }] }));
  assert.equal(negFlagGood.semantic.status, "pass");
  assert.equal(negFlagGood.entries.report.status, "ok");
  assert.equal(negFlagGood.semantic.candidates[0].verdict, "pass");
});

test("08E-1 不只验事件身份：互斥 basis、粗角色碰撞、跨版本候选混入、旧事实版本候选均拒绝；合法角色差异并存", () => {
  const collision = runC1JointPipeline(jointInput({ ruleVersion: "r1", candidates: candidateFixture("collision-same-identity") }));
  assert.equal(collision.entries.report.status, "stopped");
  assert.equal(collision.entries.ask.status, "stopped");
  assert.equal(collision.entries.report.code, "SEMANTIC_CONSTRAINT_REJECTED");
  assert.equal(collision.session.metrics().computeCalls, 0);
  assert.equal(checkOf(collision, "S2-exclusive-binding").verdict, "reject");

  const coarseRole = runC1JointPipeline(jointInput({ ruleVersion: "r1", constraints: constraintFixture("semantic-c1-coarse-role") }));
  assert.equal(coarseRole.entries.report.status, "stopped");
  assert.equal(coarseRole.entries.ask.status, "stopped");
  assert.equal(coarseRole.session.metrics().computeCalls, 0);
  assert.equal(checkOf(coarseRole, "S3-role-distinct").verdict, "reject");
  assert.equal(checkOf(coarseRole, "S1-unique-contribution").verdict, "reject");

  const r2Ok = runC1JointPipeline(jointInput({ ruleVersion: "r2" }));
  const cObjs = r2Ok.semantic.objects.filter((o: any) => o.identity.eventId === "c");
  assert.equal(cObjs.length, 2, "事件 c 净额与退货展示两个合法角色对象并存");
  assert.deepEqual(new Set(cObjs.map((o: any) => o.identity.role)), new Set(["net", "returnDisplay"]));
  assert.equal(new Set(cObjs.map((o: any) => o.key)).size, 2);
  assert.equal(checkOf(r2Ok, "S3-role-distinct").verdict, "pass");

  const mixed = candidateFixture("two-systems-r1-r2");
  const onlyR2Cands = mixed.filter((c: any) => c.identity.ruleVersion === "r2");
  const r2OnlyRes = runC1JointPipeline(jointInput({ ruleVersion: "r2", candidates: onlyR2Cands }));
  assert.equal(r2OnlyRes.semantic.status, "pass", JSON.stringify(r2OnlyRes.semantic.candidates));
  assert.equal(r2OnlyRes.entries.report.status, "ok");

  const mixedRes = runC1JointPipeline(jointInput({ ruleVersion: "r2", candidates: mixed }));
  assert.equal(mixedRes.entries.report.status, "stopped");
  assert.equal(mixedRes.entries.ask.status, "stopped");
  assert.equal(mixedRes.entries.report.code, "SEMANTIC_CONSTRAINT_REJECTED");
  assert.equal(mixedRes.session.metrics().computeCalls, 0);
  assert.equal(checkOf(mixedRes, "S8-candidates").verdict, "reject");
  const r1CandResult = mixedRes.semantic.candidates.find((c: any) => c.key?.includes("|r1|"));
  assert.ok(r1CandResult.problems.includes("CANDIDATE_VERSION_NOT_LOADED:r1"));

  const swappedRoleCand = {
    objectType: "net",
    identity: { scope: "C", eventId: "c", revision: "1", role: "returnDisplay", ruleVersion: "r2" },
    factVersion: "f1",
    dateBinding: "2026-01-31",
  };
  const swappedRes = runC1JointPipeline(jointInput({ ruleVersion: "r2", candidates: [swappedRoleCand] }));
  assert.equal(swappedRes.entries.report.status, "stopped");
  assert.equal(swappedRes.entries.ask.status, "stopped");
  assert.ok(
    swappedRes.semantic.candidates[0].problems.some((p: string) => p.startsWith("CANDIDATE_ROLE_MISMATCH") || p === "CANDIDATE_UNMATCHED"),
  );

  const staleOnF2 = runC1JointPipeline(jointInput({ raw: fixture("changed-c1"), candidates: candidateFixture("stale-f1-against-f2") }));
  assert.equal(staleOnF2.entries.report.status, "stopped");
  assert.equal(staleOnF2.entries.ask.status, "stopped");
  assert.ok(staleOnF2.semantic.candidates.every((c: any) => c.problems.some((p: string) => p.startsWith("CANDIDATE_FACT_VERSION_MISMATCH"))));

  const f2ValidCands = onlyR2Cands.map((c: any) => ({ ...structuredClone(c), factVersion: "f2" })).filter((c: any) => c.identity.eventId !== "c");
  f2ValidCands.push(
    { objectType: "net", identity: { scope: "C", eventId: "c", revision: "2", role: "net", ruleVersion: "r2" }, factVersion: "f2", dateBinding: "2026-01-31" },
    { objectType: "returnDisplay", identity: { scope: "C", eventId: "c", revision: "2", role: "returnDisplay", ruleVersion: "r2", basis: "originalSaleDate" }, factVersion: "f2", dateBinding: "2026-01-31" },
  );
  const f2Recovered = runC1JointPipeline(jointInput({ raw: fixture("changed-c1"), candidates: f2ValidCands }));
  assert.equal(f2Recovered.semantic.status, "pass", JSON.stringify(f2Recovered.semantic.candidates));
  assertEntriesMatchExpectedRows(f2Recovered, EXPECTED_CASES.cases["changed-r2"].rows, "f2 合法候选恢复");
});

test("08E-1 批次锚点区分：batch 声明不符/缺失拒绝；合法 C1 与 C2 各自冻结不串值（本轮仅身份区分不换批接续）", () => {
  const wrongBatchC = structuredClone(BASE);
  wrongBatchC.batch = "C2";
  const wrongBatch = runC1JointPipeline(jointInput({ constraints: wrongBatchC }));
  assert.equal(wrongBatch.entries.report.status, "stopped");
  assert.equal(wrongBatch.entries.ask.status, "stopped");
  assert.equal(wrongBatch.session.metrics().computeCalls, 0);
  assert.equal(checkOf(wrongBatch, "S0-scope-binding").verdict, "reject");

  const noBatchC = structuredClone(BASE);
  delete noBatchC.batch;
  const noBatch = runC1JointPipeline(jointInput({ constraints: noBatchC }));
  assert.equal(noBatch.entries.report.status, "stopped");
  assert.equal(noBatch.entries.report.code, "SEMANTIC_CONSTRAINTS_INCOMPLETE");
  assert.ok(noBatch.joint.coverageErrors.includes("BATCH_ANCHOR_MISSING"));

  const session = createComputeSession();
  const c1 = runC1JointPipeline(jointInput({ session }));
  const rawC2 = { ...fixture("raw-c1"), batch: "C2" };
  const c2BatchC = { ...structuredClone(BASE), batch: "C2" };
  const c2 = runC1JointPipeline(jointInput({ raw: rawC2, constraints: c2BatchC, session }));
  assert.equal(c1.joint.batch, "C1");
  assert.equal(c2.joint.batch, "C2");
  assert.equal(c1.semantic.loaded.facts.batch, "C1");
  assert.equal(c2.semantic.loaded.facts.batch, "C2");
  assert.notEqual(c1.entries.report.callId, c2.entries.report.callId, "不同 batch 进入缓存键，不共用冻结返回");
  assert.equal(session.metrics().computeCalls, 2);
  assertEntriesMatchExpectedRows(c1, EXPECTED_CASES.cases["baseline-r2"].rows, "C1 批次行");
  assertEntriesMatchExpectedRows(c2, EXPECTED_CASES.cases["baseline-r2"].rows, "C2 批次行");
  assert.notEqual(lookupConsumptionRecord(c1.entries.report).result, lookupConsumptionRecord(c2.entries.report).result);

  const c1Again = runC1JointPipeline(jointInput({ session }));
  assert.equal(c1Again.entries.report.callId, c1.entries.report.callId, "回到 C1 命中 C1 自身缓存而非 C2 缓存");
  assert.equal(session.metrics().computeCalls, 2);
  assert.equal(c1Again.joint.batch, "C1");
});

test("08E-1 合法无约束说明分支（M17）须带非空理由且不读 constraints；无理由声明不能降级", () => {
  const reason = "一次性人工核对说明、无跨系统对象辨认或自动互斥拦截诉求；08B/08C 现有形状与适用性门控已足够（M17 不强制建本体/约束）";
  const { spies, counts } = lazySpies({ raw: fixture("raw-c1"), rules: allRules() }, ["constraints", "candidates", "priorReport"]);
  const noConstraint = runC1JointPipeline(withSpies(spies, {
    ruleVersion: "r2",
    request: REQUEST,
    authorization: AUTH,
    render,
    requiresConstraints: false,
    constraintNotRequiredReason: reason,
  }));
  assert.equal(noConstraint.semantic.status, "not-required");
  assert.equal(noConstraint.semantic.required, false);
  assert.equal(noConstraint.joint.mode, "not-required");
  assert.equal(noConstraint.joint.necessityReason, reason);
  assert.equal(noConstraint.joint.constraints.content, undefined, "无约束分支不伪造约束内容");
  assert.equal(noConstraint.joint.constraints.reason, reason);
  assert.equal(noConstraint.entries.report.status, "ok");
  assert.equal(noConstraint.entries.ask.status, "ok");
  assertEntriesMatchExpectedRows(noConstraint, EXPECTED_CASES.cases["baseline-r2"].rows, "合法无约束分支");
  assert.equal(noConstraint.verification.ok, true);
  assert.equal(noConstraint.joint.consumption.sharedFrozenObject, true);
  assert.deepEqual(counts, { raw: 1, rules: 1, constraints: 0, candidates: 0, priorReport: 0 }, "合法无约束分支只读一次原料与规则，完全不读约束/候选/上次报告");

  for (const badReason of [undefined, "", "   "]) {
    const probe = lazySpies({}, ["raw", "rules", "constraints", "candidates", "priorReport"]);
    const res = runC1JointPipeline(withSpies(probe.spies, {
      ruleVersion: "r2",
      request: REQUEST,
      authorization: AUTH,
      requiresConstraints: false,
      ...(badReason !== undefined ? { constraintNotRequiredReason: badReason } : {}),
    }));
    assert.equal(res.entries.report.status, "stopped");
    assert.equal(res.entries.ask.status, "stopped");
    assert.equal(res.entries.report.code, "CONSTRAINT_NOT_REQUIRED_REASON_MISSING");
    assert.equal(res.semantic.status, "not-required");
    assert.equal(res.semantic.valid, false);
    assert.deepEqual(probe.counts, ZERO_READS, "无说明的 no-constraints 声明在读原料/规则/约束前拒绝");
  }
});

test("08E-1 授权/撤权/请求先行与旧撤权路径：denied/撤权/越界许可/无效请求零预读，撤权失效旧凭据，重授重算新冻结对象", () => {
  const deniedAuths = [
    { authorization: { scope: "C", status: "denied", purpose: "daily-net" }, request: REQUEST, code: "SCOPE_DENIED", status: "denied" },
    { authorization: { scope: "C", status: "granted", purpose: "monthly-report" }, request: REQUEST, code: "PURPOSE_NOT_ALLOWED", status: "denied" },
    { authorization: { ...AUTH, stores: ["甲"] }, request: REQUEST, code: "OBJECT_NOT_COVERED", status: "denied" },
    { authorization: { ...AUTH, dates: ["2026-01-31"] }, request: REQUEST, code: "PERIOD_NOT_COVERED", status: "denied" },
    { authorization: { scope: "other", status: "granted", purpose: "daily-net" }, request: REQUEST, code: "SCOPE_DENIED", status: "denied" },
    { authorization: { ...AUTH }, request: { scope: "C", stores: ["甲"], dates: [] }, code: null, status: "error" },
  ];
  for (const item of deniedAuths) {
    const { spies, counts } = lazySpies();
    const session = createComputeSession();
    const res = runC1JointPipeline(withSpies(spies, { ruleVersion: "r2", request: item.request, authorization: item.authorization, session, render }));
    assert.deepEqual(counts, ZERO_READS, `${item.code ?? item.status}: 未获准或请求无效时 raw/rules/constraints/candidates/priorReport 全未读`);
    assert.equal(session.metrics().computeCalls, 0);
    assert.equal(session.metrics().consumers.length, 0, "拒绝不精算也不产生成功消费凭据");
    for (const kind of ["report", "ask"]) {
      assert.equal(res.entries[kind].status, item.status);
      assert.equal(res.entries[kind].callId, null);
      assert.equal(res.entries[kind].rows, null);
      if (item.code) assert.equal(res.entries[kind].code, item.code);
    }
    assert.equal(res.semantic, null, "许可/请求门控前未执行语义检查，绝不带 pass 语义报告");
  }

  const session = createComputeSession();
  const otherSession = createComputeSession();
  const warm = runC1JointPipeline(jointInput({ session }));
  const other = runC1JointPipeline(jointInput({ session: otherSession }));
  assert.equal(session.metrics().computeCalls, 1);

  const revokedSpy = lazySpies();
  const revoked = runC1JointPipeline(withSpies(revokedSpy.spies, {
    ruleVersion: "r2",
    request: { scope: "C", stores: ["甲"], dates: [] },
    authorization: { ...AUTH, status: "revoked" },
    session,
    render,
  }));
  assert.deepEqual(revokedSpy.counts, ZERO_READS, "撤权拒绝同样零预读约束/候选/原料/规则");
  assert.equal(revoked.session, session);
  assert.equal(revoked.entries.report.status, "denied");
  assert.equal(revoked.entries.report.code, "SCOPE_REVOKED");
  assert.equal(revoked.entries.ask.status, "denied");
  assert.equal(lookupConsumptionRecord(warm.entries.report).revoked, true);
  assert.equal(lookupConsumptionRecord(warm.entries.ask).revoked, true);
  assert.equal(lookupConsumptionRecord(other.entries.report).revoked, false, "独立会话凭据不受本次撤权波及");
  assert.equal(session.metrics().computeCalls, 1);
  assert.equal(verifySharedConsumption({ session, outputs: [warm.entries.report, warm.entries.ask] }).ok, false, "撤权后的旧双端输出不再通过共享核验");

  const emptyKindSpy = lazySpies();
  const emptyRevoke = runC1JointPipeline(withSpies(emptyKindSpy.spies, {
    request: { scope: "C", stores: [], dates: [] },
    authorization: { ...AUTH, status: "revoked" },
    consumers: ["__none__"], // 原管线对 [] 回退默认双端；非空但过滤后为空的数组进入 kinds.length===0 撤权观察分支
    session: otherSession,
  }));
  assert.deepEqual(emptyKindSpy.counts, ZERO_READS);
  assert.deepEqual(emptyRevoke.entries, {});
  assert.equal(lookupConsumptionRecord(other.entries.report).revoked, true, "consumers 为空时撤权仍使原会话同 scope 凭据失效");

  const regranted = runC1JointPipeline(jointInput({ session }));
  assert.equal(regranted.entries.report.status, "ok");
  assert.equal(regranted.entries.ask.status, "ok");
  assert.equal(session.metrics().computeCalls, 2, "撤权重授后重新精算一次（两端共用）");
  assert.notEqual(regranted.entries.report.callId, warm.entries.report.callId);
  assert.equal(regranted.entries.report.computeDigest, warm.entries.report.computeDigest, "金额口径未变时计算摘要可相同");
  assert.notEqual(lookupConsumptionRecord(regranted.entries.report).result, lookupConsumptionRecord(warm.entries.report).result, "冻结对象必须更新");
  assert.equal(lookupConsumptionRecord(warm.entries.report).revoked, true, "旧凭据不因重授复活");
  assert.equal(regranted.verification.ok, true);
  assert.equal(verifySharedConsumption({ session, expectedCalls: 2, outputs: [regranted.entries.report, regranted.entries.ask] }).ok, true);
});

test("08E-1 已授权只访问获准范围：窄许可下语义证据只含限域事件，未准对象候选被拒而非拉入结果", () => {
  const narrow = EXPECTED_CASES.cases["auth-narrow-r2"];
  const narrowRes = runC1JointPipeline(
    jointInput({
      request: narrow.request,
      authorization: narrow.authorization,
      ruleVersion: "r2",
    }),
  );
  assert.equal(narrowRes.entries.report.status, narrow.status);
  assert.equal(narrowRes.entries.ask.status, narrow.status);
  assertEntriesMatchExpectedRows(narrowRes, narrow.rows, "auth-narrow-r2");
  assert.deepEqual(narrowRes.semantic.loaded.facts.eventKeys, ["a@1", "b@1", "c@1"], "许可日期只到 1 月 31 日时 d(02-01) 与 e(02-01/乙) 不进入语义加载事实");
  assert.ok(narrowRes.semantic.objects.every((o: any) => o.identity.eventId !== "d" && o.identity.eventId !== "e"));
  assert.equal(narrowRes.semantic.loaded.facts.reconciliation.sourceRows, 4);
  assert.equal(narrowRes.joint.factVersion, "f1");
  assert.deepEqual(narrowRes.joint.effectiveAuthorization.dates, ["2026-01-31"]);

  const outScopeCand = {
    objectType: "net",
    identity: { scope: "C", eventId: "e", revision: "1", role: "net", ruleVersion: "r1" },
    factVersion: "f1",
    dateBinding: "2026-02-01",
    verified: true,
  };
  const narrowStoreCands = runC1JointPipeline(
    jointInput({
      ruleVersion: "r1",
      request: { scope: "C", stores: ["甲"], dates: ["2026-01-31", "2026-02-01"] },
      authorization: { ...AUTH, stores: ["甲"] },
      candidates: [outScopeCand],
    }),
  );
  assert.equal(narrowStoreCands.entries.report.status, "stopped");
  assert.equal(narrowStoreCands.entries.ask.status, "stopped");
  assert.equal(narrowStoreCands.session.metrics().computeCalls, 0);
  assert.deepEqual(narrowStoreCands.semantic.loaded.facts.eventKeys, ["a@1", "b@1", "c@1", "d@1"]);
  assert.ok(narrowStoreCands.semantic.candidates[0].problems.includes("CANDIDATE_UNMATCHED"));

  const wide = EXPECTED_CASES.cases["auth-wide-r2"];
  const wideRes = runC1JointPipeline(jointInput({ request: wide.request, authorization: wide.authorization, ruleVersion: "r2" }));
  assert.equal(wideRes.entries.report.status, wide.status);
  assertEntriesMatchExpectedRows(wideRes, wide.rows, "auth-wide-r2");
  assert.ok(wideRes.semantic.loaded.facts.eventKeys.includes("d@1"), "许可覆盖 02-01 时跨日退货 d 在许可范围内进入事实");
  assert.ok(wideRes.semantic.objects.some((o: any) => o.key === "C|d|1|returnDisplay|r2|originalSaleDate"));
  assert.equal(wideRes.verification.ok, true);
});

test("08E-1 语义检查与精算共享同一限域事实与当次裁决 computable：对象范围与 computeFacts/排除项一致，不另造清洗", () => {
  const res = runC1JointPipeline(jointInput({ ruleVersion: "r2", request: { scope: "C", stores: ["甲"], dates: ["2026-01-31"] } }));
  assert.equal(res.entries.report.status, "ok");
  assert.deepEqual(
    res.semantic.loaded.facts.eventKeys,
    res.facts.events.map((e: any) => `${e.id}@${e.revision}`),
    "semantic 加载事实键与 pipeline scopedFacts 完全相同（未二次清洗另出一份全量事实）",
  );
  assert.equal(res.semantic.loaded.facts.eventCount, res.facts.events.length);
  assert.equal(res.semantic.loaded.rules.selected.length, 1);
  assert.deepEqual(res.semantic.loaded.rules.selected[0].basis, res.decision.basis);
  assert.deepEqual(res.semantic.loaded.rules.selected[0].effective, res.decision.effective);

  const netIdsInObjects = res.semantic.objects.filter((o: any) => o.objectType === "net").map((o: any) => o.identity.eventId).sort();
  assert.deepEqual(netIdsInObjects, [...res.decision.computable.net].sort(), "net 检查对象直接由当次 decision.computable.net 推导");
  assert.deepEqual(
    [...res.joint.inputEventIds].sort(),
    [...new Set([...res.decision.computable.net, ...res.decision.computable.returnDisplay])].sort(),
  );
  assert.deepEqual(res.joint.excluded.byDecision, res.entries.report.provenance.computeInput.excludedByDecision);
});
