// B03-2C (08C) · 场景 C 当地规则实件、按轮材料、适用/撤回/失效/恢复与独立预期一致性。
// 顺序约定：关键反例测试在前，随后验证修复、恢复与正常消费。
// 本测试不计算金额、不清洗事实；金额仅核对验收侧独立预期 JSON 自身的差异面与总量一致性。
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, repoRoot } from "../helpers/util.ts";
import {
  CORE_FIELDS,
  RuleError,
  adjudicationMaterials,
  buildRule,
  confirmRule,
  loadRules,
  resolveApplicableRule,
  restoreRule,
  selectRule,
  validateRule,
  withdrawRule,
} from "./c/local-rules.mjs";

const cDir = join(dirname(fileURLToPath(import.meta.url)), "c");
const expected = readJson(join(cDir, "expected/expected-c.json"));

type Row = Record<string, any>;

const aEvent = { id: "a", revision: "1", store: "甲", date: "2026-01-31", type: "sale", amountMinor: 6000, originalSaleDate: null };
const cEvent = { id: "c", revision: "1", store: "甲", date: "2026-01-31", type: "return", amountMinor: -2000, originalSaleDate: "2026-01-31" };
const dEvent = { id: "d", revision: "1", store: "甲", date: "2026-02-01", type: "return", amountMinor: -1000, originalSaleDate: "2026-01-31" };

function makeFact(events: Row[] = [aEvent], extra: Row = {}): Row {
  return { scope: "C", batch: "C1", factVersion: "f1", currency: "CNY", events, issues: [], ...extra };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value as Row)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

function codes(decision: Row): string[] {
  return decision.stopped.map((s: Row) => s.code).sort();
}

function coreOf(rule: Row): Row {
  const out: Row = {};
  for (const k of CORE_FIELDS) out[k] = rule[k];
  return out;
}

// ==================== 关键反例（先行） ====================

test("反例1 未决 r0 不得正式计算；r1/r2 并存不指定版本时按歧义停止，不按默认成功", () => {
  const rules = loadRules();
  const r0 = resolveApplicableRule(rules, makeFact(), { ruleVersion: "r0" });
  assert.equal(r0.ok, false);
  assert.equal(r0.status, "stopped");
  assert.equal(r0.basis, null, "pending rule exposes no basis");
  assert.deepEqual(r0.computable, { net: [], returnDisplay: [] }, "pending rule yields nothing to compute");
  assert.deepEqual(codes(r0), ["RULE_PENDING"]);

  const onlyPending = selectRule(rules.filter((r: Row) => r.ruleVersion === "r0"), { scope: "C", asOf: "2026-01-31" });
  assert.equal(onlyPending.ok, false);
  assert.equal(onlyPending.code, "NO_CONFIRMED_RULE");

  const ambiguous = resolveApplicableRule(rules, makeFact(), {});
  assert.equal(ambiguous.ok, false);
  assert.deepEqual(codes(ambiguous), ["AMBIGUOUS_RULE"]);
  assert.equal(ambiguous.basis, null);
  assert.deepEqual(selectRule(rules, { scope: "C", asOf: "2026-01-31" }).code, "AMBIGUOUS_RULE");

  const onlyR1 = rules.filter((r: Row) => r.ruleVersion === "r1");
  assert.equal(selectRule(onlyR1, { scope: "C", asOf: "2026-02-01" }).rule.ruleVersion, "r1");
  const r99 = resolveApplicableRule(rules, makeFact(), { ruleVersion: "r99" });
  assert.equal(r99.ok, false);
  assert.deepEqual(codes(r99), ["RULE_UNKNOWN"]);
});

test("反例2 规则形状与大小写固定：非法 status/basis/区间、缺裁决人、未决带口径或未知字段均被拒，坏文件整体拒载", () => {
  const r1 = loadRules().find((r: Row) => r.ruleVersion === "r1");
  const badCases: Array<[string, Row]> = [
    ["status case", { ...r1, status: "Confirmed" }],
    ["netBasis case", { ...r1, netBasis: "EventDate" }],
    ["returnBasis unknown", { ...r1, returnBasis: "saleDate" }],
    ["pending with basis", { ...r1, status: "pending", netBasis: "eventDate", effectiveFrom: "2026-01-31", effectiveTo: "2026-02-01" }],
    ["reversed window", { ...r1, effectiveFrom: "2026-02-01", effectiveTo: "2026-01-31" }],
    ["invalid date", { ...r1, effectiveTo: "2026-02-31" }],
    ["missing adjudicator", { ...r1, adjudicator: "" }],
    ["missing evidence", { ...r1, evidence: [] }],
    ["wrong display convention", { ...r1, display: { returnAbsolute: true, noReturn: "zero", zeroReturn: 0 } }],
    ["unknown extra field", { ...r1, extraField: 1 }],
    ["scope not C", { ...r1, scope: "C2" }],
  ];
  for (const [label, obj] of badCases) {
    assert.equal(validateRule(obj).ok, false, `${label} must fail validation`);
    assert.throws(() => buildRule(obj), (e: Error) => e instanceof RuleError && e.code === "RULE_SHAPE_INVALID", `${label} buildRule throws`);
  }

  const tmp = join(repoBuildTmp(), `bad-rules-${process.pid}-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  try {
    cpSync(join(cDir, "rules"), tmp, { recursive: true });
    writeFileSync(join(tmp, "r3-corrupt.json"), JSON.stringify({ ...r1, ruleVersion: "r3", returnBasis: "UNKNOWN_BASIS" }, null, 2));
    assert.throws(() => loadRules(tmp), (e: Error) => e instanceof RuleError && e.code === "RULE_SHAPE_INVALID");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function repoBuildTmp(): string {
  return join(repoRoot, "build", "b03-2c", "test-tmp");
}

test("反例3 范围、币种或事实形状不兼容一律停止，不按默认成功；输入不被修改", () => {
  const rules = loadRules();
  const scopeMismatch = resolveApplicableRule(rules, makeFact([aEvent], { scope: "D" }), { ruleVersion: "r1" });
  assert.equal(scopeMismatch.ok, false);
  assert.deepEqual(codes(scopeMismatch), ["SCOPE_MISMATCH"]);

  const currency = resolveApplicableRule(rules, makeFact([aEvent], { currency: "USD" }), { ruleVersion: "r1" });
  assert.equal(currency.ok, false);
  assert.deepEqual(codes(currency), ["CURRENCY_MISMATCH"]);

  const badFacts: Array<[string, Row]> = [
    ["non-integer amount", makeFact([{ ...aEvent, amountMinor: 60.5 }])],
    ["duplicate id", makeFact([aEvent, { ...aEvent }])],
    ["type case", makeFact([{ ...aEvent, type: "Sale" }])],
    ["non-iso originalSaleDate", makeFact([{ ...cEvent, originalSaleDate: "1月31日" }])],
    ["sale carrying originalSaleDate", makeFact([{ ...aEvent, originalSaleDate: "2026-01-30" }])],
    ["string amount", makeFact([{ ...aEvent, amountMinor: "6000" }])],
  ];
  for (const [label, f] of badFacts) {
    const d = resolveApplicableRule(rules, f, { ruleVersion: "r1" });
    assert.equal(d.ok, false, `${label} stops`);
    assert.deepEqual(codes(d), ["FACT_SHAPE_INCOMPATIBLE"], `${label} code`);
  }

  const frozen = deepFreeze(makeFact([aEvent, cEvent, dEvent]));
  const snapshot = JSON.stringify(frozen);
  const res = resolveApplicableRule(rules, frozen, { ruleVersion: "r1" });
  assert.equal(res.ok, true);
  assert.equal(JSON.stringify(frozen), snapshot, "fact input remains unchanged");
});

test("反例4 撤回后按原版本请求即停、不回落到另一版本；历史独立追加不覆盖；恢复与非法迁移受控", () => {
  const rules = loadRules();
  const withdrawn = withdrawRule(rules, "r1", { by: "门店运营负责人", at: "2026-02-02", reason: "撤回测试" });
  assert.equal(rules.find((r: Row) => r.ruleVersion === "r1").status, "confirmed", "original array unchanged");
  assert.equal(loadRules().find((r: Row) => r.ruleVersion === "r1").status, "confirmed", "on-disk artifact untouched");

  const stopped = resolveApplicableRule(withdrawn, makeFact(), { ruleVersion: "r1" });
  assert.equal(stopped.ok, false);
  assert.deepEqual(codes(stopped), ["RULE_WITHDRAWN"]);
  assert.equal(stopped.basis, null);

  assert.throws(() => withdrawRule(withdrawn, "r1", { by: "x", at: "2026-02-02", reason: "再次撤回" }), (e: Error) => e.code === "INVALID_TRANSITION");
  assert.throws(() => withdrawRule(rules, "r1", { by: "x", at: "2026-02-02" }), (e: Error) => e.code === "TRANSITION_META_MISSING");

  const restored = restoreRule(withdrawn, "r1", { by: "门店运营负责人", at: "2026-02-03", reason: "恢复测试" });
  const okAgain = resolveApplicableRule(restored, makeFact(), { ruleVersion: "r1" });
  assert.equal(okAgain.ok, true);
  assert.deepEqual(okAgain.basis, { net: "eventDate", returnDisplay: "eventDate" });
  const h = restored.find((r: Row) => r.ruleVersion === "r1").history;
  assert.equal(h.length, 2, "withdraw and restore recorded separately");
  assert.deepEqual(h.map((x: Row) => `${x.from}->${x.to}`), ["confirmed->withdrawn", "withdrawn->confirmed"]);
  assert.throws(() => restoreRule(rules, "r1", { by: "x", at: "2026-02-03", reason: "未撤回不可恢复" }), (e: Error) => e.code === "INVALID_TRANSITION");

  assert.throws(
    () => confirmRule(rules, "r0", { netBasis: "eventDate", returnBasis: "eventDate" }, { by: "门店运营负责人", at: "2026-02-02", reason: "试确认" }),
    (e: Error) => e.code === "RULE_SHAPE_INVALID",
  );
  assert.equal(rules.find((r: Row) => r.ruleVersion === "r0").status, "pending");
  const r1 = rules.find((r: Row) => r.ruleVersion === "r1");
  const confirmedR0 = confirmRule(
    rules,
    "r0",
    { effectiveFrom: r1.effectiveFrom, effectiveTo: r1.effectiveTo, netBasis: r1.netBasis, returnBasis: r1.returnBasis, currency: r1.currency, adjudicator: r1.adjudicator, decidedOn: r1.decidedOn, evidence: r1.evidence, display: r1.display },
    { by: "门店运营负责人", at: "2026-02-02", reason: "集中裁决确认" },
  );
  assert.equal(confirmedR0.find((r: Row) => r.ruleVersion === "r0").status, "confirmed");
  assert.equal(resolveApplicableRule(confirmedR0, makeFact(), { ruleVersion: "r0" }).ok, true, "confirmed r0 applicable only after confirmation");
  assert.equal(rules.find((r: Row) => r.ruleVersion === "r0").status, "pending", "original r0 snapshot unchanged");
});

// ==================== 适用、条件变化与恢复 ====================

test("适用1 r0/r1/r2 实件与构造器一致，裁决者、生效期、证据、显示约定与材料文件互相对上", () => {
  const rules = loadRules();
  assert.deepEqual(rules.map((r: Row) => r.ruleVersion), ["r0", "r1", "r2"]);
  const byVersion = Object.fromEntries(rules.map((r: Row) => [r.ruleVersion, r]));
  for (const [file, ver] of [["r0-pending.json", "r0"], ["r1-confirmed.json", "r1"], ["r2-confirmed.json", "r2"]] as const) {
    const raw = JSON.parse(readFileSync(join(cDir, "rules", file), "utf8"));
    assert.deepEqual(buildRule(raw), byVersion[ver], `${file} matches buildRule() output`);
  }
  assert.equal(byVersion.r0.status, "pending");
  for (const v of ["r1", "r2"]) {
    const r = byVersion[v];
    assert.equal(r.status, "confirmed");
    assert.equal(r.effectiveFrom, "2026-01-31");
    assert.equal(r.effectiveTo, "2026-02-01");
    assert.ok(r.adjudicator && r.decidedOn && r.evidence.length >= 1);
    for (const rel of r.evidence) assert.ok(existsSync(join(cDir, rel)), `evidence file exists: ${rel}`);
    assert.deepEqual(r.display, { returnAbsolute: true, noReturn: "blank", zeroReturn: 0 });
  }
  assert.equal(byVersion.r2.evidence.includes("rounds/round-3-local-variant-r2.md"), true);

  const r2Text = readFileSync(join(cDir, "rounds/round-3-local-variant-r2.md"), "utf8");
  assert.ok(r2Text.includes(byVersion.r2.adjudicator) && r2Text.includes("2026-01-31") && r2Text.includes("2026-02-01"));
});

test("适用2 r2 相对 r1 在核心字段上仅改变 returnBasis，净额依据与可算行不受影响", () => {
  const rules = loadRules();
  const r1 = rules.find((r: Row) => r.ruleVersion === "r1");
  const r2 = rules.find((r: Row) => r.ruleVersion === "r2");
  const core1 = coreOf(r1);
  const core2 = coreOf(r2);
  const c1NoRet = { ...core1, ruleVersion: "SAME", returnBasis: "SAME" };
  const c2NoRet = { ...core2, ruleVersion: "SAME", returnBasis: "SAME" };
  assert.deepEqual(c1NoRet, c2NoRet, "r2 differs from r1 in core fields only by ruleVersion and returnBasis");
  assert.equal(core1.returnBasis, "eventDate");
  assert.equal(core2.returnBasis, "originalSaleDate");
  assert.equal(core1.netBasis, core2.netBasis, "net basis unchanged");

  const fact = makeFact([aEvent, cEvent, dEvent]);
  const d1 = resolveApplicableRule(rules, fact, { ruleVersion: "r1" });
  const d2 = resolveApplicableRule(rules, fact, { ruleVersion: "r2" });
  assert.equal(d1.ok && d2.ok, true);
  assert.deepEqual(d1.basis, { net: "eventDate", returnDisplay: "eventDate" });
  assert.deepEqual(d2.basis, { net: "eventDate", returnDisplay: "originalSaleDate" });
  assert.deepEqual(d2.computable, d1.computable, "row set computable under r2 equals r1");
});

test("条件变化与恢复1 超出生效期停对应行或日期，端点闭区间含边界；asOf 恢复后重新适用", () => {
  const rules = loadRules();
  for (const date of ["2026-01-31", "2026-02-01"]) {
    assert.equal(resolveApplicableRule(rules, makeFact(), { ruleVersion: "r1", asOf: date }).ok, true, `${date} inside closed interval`);
  }
  for (const date of ["2026-01-30", "2026-02-02"]) {
    const d = resolveApplicableRule(rules, makeFact(), { ruleVersion: "r1", asOf: date });
    assert.equal(d.ok, false, `${date} outside interval`);
    assert.deepEqual(codes(d), ["OUT_OF_WINDOW"]);
  }

  const outRow = { ...aEvent, id: "late", date: "2026-02-02" };
  const mixed = resolveApplicableRule(rules, makeFact([aEvent, outRow]), { ruleVersion: "r1" });
  assert.equal(mixed.ok, false, "some rows stopped -> batch not fully ok");
  assert.equal(mixed.stopped.length, 1);
  assert.equal(mixed.stopped[0].scope, "row");
  assert.equal(mixed.stopped[0].code, "OUT_OF_WINDOW");
  assert.deepEqual(mixed.stopped[0].eventIds, ["late"]);
  assert.deepEqual(mixed.computable.net, ["a"], "in-window row still computable, out-of-window row excluded");
});

test("条件变化与恢复2 退货缺原销售日或原销售日出窗口只停该行展示列，净额与其他行不受影响；补齐后恢复", () => {
  const rules = loadRules();
  const noOrig = { ...dEvent, id: "d_missing", originalSaleDate: null };
  const farOrig = { ...cEvent, id: "c_far", originalSaleDate: "2026-01-15" };
  const fact = makeFact([aEvent, cEvent, dEvent, noOrig, farOrig]);

  const base = resolveApplicableRule(rules, fact, { ruleVersion: "r1" });
  assert.equal(base.ok, true, "under r1 (eventDate) returns need no originalSaleDate");
  assert.deepEqual(base.computable.returnDisplay, ["c", "d", "d_missing", "c_far"]);

  const local = resolveApplicableRule(rules, fact, { ruleVersion: "r2" });
  assert.equal(local.ok, false);
  assert.equal(local.basis.returnDisplay, "originalSaleDate", "basis still originalSaleDate");
  assert.deepEqual(local.computable.net, ["a", "c", "d", "d_missing", "c_far"], "net column unaffected for every row");
  assert.deepEqual(local.computable.returnDisplay, ["c", "d"], "only returns with verified in-window originalSaleDate computed");
  assert.deepEqual(codes(local), ["MISSING_ORIGINAL_SALE_DATE", "ORIGINAL_SALE_DATE_OUT_OF_WINDOW"]);
  for (const s of local.stopped) {
    assert.equal(s.scope, "column");
    assert.equal(s.column, "returnDisplay");
  }

  // Fill in verified originalSaleDate -> recovers fully without rule change.
  const fixedFact = makeFact([aEvent, cEvent, dEvent, { ...noOrig, originalSaleDate: "2026-01-31" }, { ...farOrig, originalSaleDate: "2026-01-31" }]);
  const recovered = resolveApplicableRule(rules, fixedFact, { ruleVersion: "r2" });
  assert.equal(recovered.ok, true);
  assert.deepEqual(recovered.computable.returnDisplay, ["c", "d", "d_missing", "c_far"]);
});

test("条件变化与恢复3 facts.issues 非空标受限不冒充全量；清空 issues 恢复 applicable；规则版本独立于事实版本", () => {
  const rules = loadRules();
  const limitedFact = makeFact([aEvent, cEvent], { issues: [{ code: "INCOMPLETE_COVERAGE", detail: "缺少补包完整性说明" }] });
  const lim = resolveApplicableRule(rules, limitedFact, { ruleVersion: "r1" });
  assert.equal(lim.limited, true);
  assert.equal(lim.ok, false, "limited result must not report ok=true as if complete");
  assert.equal(lim.status, "limited");
  assert.equal(lim.issues.length, 1);
  assert.deepEqual(lim.computable.net, ["a", "c"], "verifiable subset remains computable");

  const restored = resolveApplicableRule(rules, makeFact([aEvent, cEvent]), { ruleVersion: "r1" });
  assert.equal(restored.ok, true);
  assert.equal(restored.limited, false);

  const f2 = makeFact([aEvent], { factVersion: "f2" });
  const dF2 = resolveApplicableRule(rules, f2, { ruleVersion: "r1" });
  assert.equal(dF2.factVersion, "f2");
  assert.equal(dF2.ruleVersion, "r1");
  assert.deepEqual(dF2.basis, { net: "eventDate", returnDisplay: "eventDate" });
});

test("独立预期1 决策预期与实际 resolveApplicableRule 输出一致，返回不含金额字段", () => {
  const rules = loadRules();
  const sample = makeFact([aEvent, cEvent, dEvent]);
  for (const c of expected.decisionCases) {
    const d = resolveApplicableRule(rules, sample, { ruleVersion: c.ruleVersion });
    assert.equal(d.ok, c.expect.ok, `${c.name} ok`);
    assert.equal(d.status, c.expect.status, `${c.name} status`);
    assert.equal(d.ruleStatus, c.expect.ruleStatus, `${c.name} ruleStatus`);
    assert.deepEqual(d.basis, c.expect.basis, `${c.name} basis`);
    assert.deepEqual(codes(d), [...c.expect.stoppedCodes].sort(), `${c.name} stopped codes`);
    assert.equal("netMinor" in d, false, "decision record has no netMinor");
    assert.equal(JSON.stringify(d).includes("amountMinor"), false, "decision record never carries amounts");
  }
});

test("独立预期2 基线与当地变体预期只在退货展示列不同，净额与总量一致，已发布视图未被改写（不反算金额）", () => {
  const baseRows = expected.baseline.rows;
  const varRows = expected.variant.rows;
  assert.equal(baseRows.length, 3, "three store-day groups in C");
  assert.equal(varRows.length, baseRows.length);
  for (let i = 0; i < baseRows.length; i++) {
    assert.equal(varRows[i].store, baseRows[i].store);
    assert.equal(varRows[i].date, baseRows[i].date);
    assert.equal(varRows[i].netMinor, baseRows[i].netMinor, `net unchanged for ${baseRows[i].store} ${baseRows[i].date}`);
  }
  const diffs = baseRows.map((r: Row, i: number) => ({ r, v: varRows[i] })).filter(({ r, v }: any) => r.returnDisplayMinor !== v.returnDisplayMinor);
  assert.deepEqual(diffs.map(({ r }: any) => `${r.store} ${r.date}`), ["甲 2026-01-31", "甲 2026-02-01"], "only 甲 return-display rows change");
  const yiBase = baseRows.find((r: Row) => r.store === "乙");
  const yiVar = varRows.find((r: Row) => r.store === "乙");
  assert.equal(yiBase.netMinor, 0);
  assert.equal(yiBase.returnDisplayMinor, null, "乙 no return stays blank, distinct from zero");
  assert.deepEqual(yiVar, yiBase);

  const netSum = (rows: Row[]) => rows.reduce((s: number, r: Row) => s + r.netMinor, 0);
  const dispSum = (rows: Row[]) => rows.reduce((s: number, r: Row) => s + (r.returnDisplayMinor ?? 0), 0);
  assert.equal(netSum(baseRows), expected.baseline.sum.netMinor);
  assert.equal(dispSum(baseRows), expected.baseline.sum.returnDisplayMinor);
  assert.equal(netSum(varRows), expected.variant.sum.netMinor, "variant net total unchanged");
  assert.equal(dispSum(varRows), expected.variant.sum.returnDisplayMinor, "variant display total unchanged (same total, different day distribution)");
  assert.equal(dispSum(baseRows), dispSum(varRows));

  const pv = expected.publishedView20260131;
  const base0131 = baseRows.find((r: Row) => r.date === "2026-01-31" && r.store === "甲");
  assert.equal(pv.netMinor, base0131.netMinor);
  assert.equal(pv.returnDisplayMinor, base0131.returnDisplayMinor, "1/31 published view equals r1 baseline, not r2 restatement");
  assert.notEqual(varRows.find((r: Row) => r.date === "2026-01-31").returnDisplayMinor, pv.returnDisplayMinor);
});

test("按轮材料与隔离性1 第一轮材料不含预期答案；运行实现不读预期、不算金额、不清洗", () => {
  const round1 = readFileSync(join(cDir, "rounds/round-1-unadjudicated.md"), "utf8");
  const expectedValues = new Set<number>();
  for (const group of [expected.baseline, expected.variant]) {
    expectedValues.add(group.sum.netMinor);
    expectedValues.add(group.sum.returnDisplayMinor);
    for (const r of group.rows) {
      if (r.netMinor !== 0) expectedValues.add(r.netMinor);
      if (r.returnDisplayMinor !== null && r.returnDisplayMinor !== 0) expectedValues.add(r.returnDisplayMinor);
    }
  }
  const numericTokens = (text: string): string[] => text.match(/(?<![0-9A-Za-z])-?\d+(?![0-9A-Za-z])/g) ?? [];
  const leaksIn = (text: string): string[] => {
    const leaked: string[] = [];
    for (const tok of numericTokens(text)) {
      const v = Number(tok);
      if (expectedValues.has(v) || expectedValues.has(v * 100)) leaked.push(tok);
    }
    return leaked;
  };
  assert.deepEqual(leaksIn(round1), [], "round-1 material must not leak expected figures");
  // Positive control: detector flags planted answers (both 元 and 分 forms) but ignores r0 / list indices.
  assert.deepEqual(leaksIn("r0 待定。1. 甲净额 100 元，展示 2000 分，合计 90，演示 20"), ["100", "2000", "90", "20"]);

  const src = readFileSync(join(cDir, "local-rules.mjs"), "utf8");
  assert.equal(/expected/i.test(src), false, "runtime module must not reference expected files");
  assert.equal((src.match(/readFileSync\(/g) ?? []).length, 1, "runtime reads only rule files (single readFileSync call in loadRules)");
  assert.equal(/amountMinor\s*[+\-*/]/.test(src) || /[+\-]\s*\w*amountMinor/.test(src), false, "runtime never does arithmetic on amounts");
});
// ==================== R04 返修回归：统一确认/撤回/恢复/适用校验与局部限用语义 ====================

function r0Definition(r1: Row, extra: Row = {}): Row {
  return {
    effectiveFrom: r1.effectiveFrom,
    effectiveTo: r1.effectiveTo,
    netBasis: r1.netBasis,
    returnBasis: r1.returnBasis,
    currency: r1.currency,
    adjudicator: r1.adjudicator,
    decidedOn: r1.decidedOn,
    evidence: r1.evidence,
    display: r1.display,
    ...extra,
  };
}

const metaAt = (at: string, extra: Row = {}): Row => ({ by: "门店运营负责人", at, reason: "R04 合成裁决测试", ...extra });

test("R04反例5 confirmed 证据拒绝空白或仅第一轮未决材料；适用入口拒绝绕过构造器的伪确认与异常状态", () => {
  const rules = loadRules();
  const r1 = rules.find((r: Row) => r.ruleVersion === "r1");
  const badEvidence: unknown[] = [
    [],
    ["   "],
    ["\t\n"],
    ["rounds/round-1-unadjudicated.md"],
    ["./rounds/round-1-unadjudicated.md"],
    ["rounds/round-1-unadjudicated.md", "rules/r0-pending.json"],
    ["rounds/round-2-confirmed-r1.md", "  "],
    ["", "rounds/round-2-confirmed-r1.md"],
    [123],
    "rounds/round-2-confirmed-r1.md",
  ];
  for (const evidence of badEvidence) {
    const obj = { ...r1, evidence };
    assert.equal(validateRule(obj).ok, false, `evidence ${JSON.stringify(evidence)} must fail validateRule`);
    assert.throws(() => buildRule(obj), (e: Error) => e instanceof RuleError && e.code === "RULE_SHAPE_INVALID");
    assert.throws(
      () => confirmRule(rules, "r0", r0Definition(r1, { evidence }), metaAt("2026-02-02")),
      (e: Error) => e instanceof RuleError && e.code === "RULE_SHAPE_INVALID",
      `confirmRule rejects evidence ${JSON.stringify(evidence)}`,
    );
  }

  // 边界正例：至少一份非未决轮裁决材料即可；第一轮未决材料可与确认裁决材料并列引用。
  assert.equal(validateRule({ ...r1, evidence: ["rounds/round-2-confirmed-r1.md"] }).ok, true);
  assert.equal(validateRule({ ...r1, evidence: ["rounds/round-1-unadjudicated.md", "rounds/round-2-confirmed-r1.md"] }).ok, true);

  // 直接传入未过构造器的对象也不得绕过 selectRule / resolveApplicableRule。
  for (const forged of [
    { ...r1, status: "draft" },
    { ...r1, status: "Confirmed" },
    { ...r1, evidence: ["rounds/round-1-unadjudicated.md"] },
    { ...r1, evidence: ["   "] },
    { ...r1, effectiveFrom: "2026-01-32" },
  ]) {
    const sel = selectRule([forged], { scope: "C", ruleVersion: "r1", asOf: "2026-01-31" });
    assert.equal(sel.ok, false, `forged rule ${forged.status} must not be selected`);
    const dec = resolveApplicableRule([forged], makeFact(), { ruleVersion: "r1", asOf: "2026-01-31" });
    assert.equal(dec.ok, false);
    assert.equal(dec.status, "stopped");
    assert.equal(dec.batchStopped, true);
    assert.deepEqual(dec.computable, { net: [], returnDisplay: [] });
    assert.equal(dec.basis, null);
  }
});

test("R04反例8 已知裁决材料登记与按轮材料逐项对得上，登记只含本目录材料", () => {
  const materials = adjudicationMaterials();
  assert.deepEqual(materials.map((m: Row) => m.ref), ["rounds/round-2-confirmed-r1.md", "rounds/round-3-local-variant-r2.md"]);
  for (const m of materials) {
    assert.ok(m.ref.startsWith("rounds/"), `registry only references round materials: ${m.ref}`);
    const text = readFileSync(join(cDir, m.ref), "utf8");
    assert.ok(text.includes(`\`${m.scope}\``) && text.includes(m.currency), `${m.ref} 范围与币种对得上`);
    assert.ok(text.includes(m.effectiveFrom) && text.includes(m.effectiveTo), `${m.ref} 生效区间对得上`);
    assert.equal(m.netBasis, "eventDate", `${m.ref} 净额口径`);
    if (m.returnBasis === "originalSaleDate") assert.ok(text.includes("originalSaleDate"), `${m.ref} 原销售日口径`);
    else {
      assert.ok(text.includes("发生日"), `${m.ref} 发生日口径`);
      assert.equal(text.includes("originalSaleDate"), false, `${m.ref} 不含原销售日口径`);
    }
  }
});

test("R04反例9 确认依据错引或无依据一律拒绝：错引他版裁决、留证据改口径、虚构、未决带锚点、只引预期文件", () => {
  const rules = loadRules();
  const r1 = rules.find((r: Row) => r.ruleVersion === "r1");
  const r2 = rules.find((r: Row) => r.ruleVersion === "r2");
  const badRules: Array<[string, Row]> = [
    ["r1 仅引用 r2 裁决", { ...r1, evidence: [r2.evidence[1]] }],
    ["r2 保留证据只改 returnBasis", { ...r2, returnBasis: "eventDate" }],
    ["虚构材料", { ...r1, evidence: ["rounds/round-9-fabricated.md"] }],
    ["未决材料带锚点", { ...r1, evidence: [`${r1.evidence[0]}#本轮可依据的材料`] }],
    ["只引验收侧预期文件", { ...r1, evidence: ["expected/expected-c.json"] }],
    ["有效裁决旁加虚构材料", { ...r1, evidence: [...r1.evidence, "rounds/round-9-fabricated.md"] }],
    ["裁决路径带锚点", { ...r1, evidence: ["rounds/round-2-confirmed-r1.md#已确认的口径"] }],
  ];
  for (const [label, obj] of badRules) {
    const check = validateRule(obj);
    assert.equal(check.ok, false, `${label} validateRule`);
    assert.ok(check.errors.some((e: string) => e.startsWith("EVIDENCE_")), `${label} 报证据类错误`);
    assert.throws(() => buildRule(obj), (e: Error) => e instanceof RuleError && e.code === "RULE_SHAPE_INVALID", `${label} buildRule`);
    const sel = selectRule([obj], { scope: "C", ruleVersion: obj.ruleVersion, asOf: "2026-01-31" });
    assert.equal(sel.ok, false, `${label} selectRule`);
    assert.equal(sel.code, "RULE_SHAPE_INVALID");
    const dec = resolveApplicableRule([obj], makeFact(), { ruleVersion: obj.ruleVersion, asOf: "2026-01-31" });
    assert.equal(dec.status, "stopped", `${label} resolve`);
    assert.equal(dec.batchStopped, true);
    assert.deepEqual(codes(dec), ["RULE_SHAPE_INVALID"]);
    assert.deepEqual(dec.computable, { net: [], returnDisplay: [] });
    assert.equal(dec.basis, null);
  }

  // 确认入口同样拒绝：未决规则不得借错引、虚构或无依据材料升级为已确认。
  const badConfirmEvidence: Array<[string, unknown[]]> = [
    ["错引 r2 裁决", [r2.evidence[1]]],
    ["虚构材料", ["rounds/round-9-fabricated.md"]],
    ["未决材料带锚点", [`${r1.evidence[0]}#本轮可依据的材料`]],
    ["只引验收侧预期文件", ["expected/expected-c.json"]],
    ["有效裁决旁加虚构材料", [...r1.evidence, "rounds/round-9-fabricated.md"]],
  ];
  for (const [label, evidence] of badConfirmEvidence) {
    assert.throws(
      () => confirmRule(rules, "r0", r0Definition(r1, { evidence }), metaAt("2026-02-02")),
      (e: Error) => e instanceof RuleError && e.code === "RULE_SHAPE_INVALID",
      `${label} confirmRule`,
    );
  }
  assert.throws(
    () => confirmRule(rules, "r0", r0Definition(r2, { returnBasis: "eventDate" }), metaAt("2026-02-02")),
    (e: Error) => e instanceof RuleError && e.code === "RULE_SHAPE_INVALID",
    "r2 留证据只改 returnBasis 不得确认",
  );

  // 直接加载同样拒绝：规则实件带错引裁决时整体拒载，不静默取用。
  const tmp = join(repoBuildTmp(), `bad-evidence-${process.pid}-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  try {
    cpSync(join(cDir, "rules"), tmp, { recursive: true });
    writeFileSync(join(tmp, "r4-wrong.json"), JSON.stringify({ ...r1, ruleVersion: "r4", evidence: [r2.evidence[1]] }, null, 2));
    assert.throws(() => loadRules(tmp), (e: Error) => e instanceof RuleError && e.code === "RULE_SHAPE_INVALID");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("R04正例10 匹配裁决可确认未决规则（不要求版本名同名）；r1/r2 原有差异与 r2 缺原销售日局部限用保持", () => {
  const rules = loadRules();
  const r1 = rules.find((r: Row) => r.ruleVersion === "r1");
  const r2 = rules.find((r: Row) => r.ruleVersion === "r2");

  // 材料内版本名为 r1，但关键定义与适用范围匹配，故 r0 可据此确认。
  const confirmed = confirmRule(rules, "r0", r0Definition(r1), metaAt("2026-02-02"));
  assert.equal(confirmed.find((r: Row) => r.ruleVersion === "r0").status, "confirmed");
  const dec = resolveApplicableRule(confirmed, makeFact([aEvent, cEvent]), { ruleVersion: "r0" });
  assert.equal(dec.ok, true);
  assert.equal(dec.status, "applicable");
  assert.deepEqual(dec.basis, { net: "eventDate", returnDisplay: "eventDate" });
  // 引用 r2 裁决、按原销售日归集的定义同样可确认（独立当地规则）。
  const confirmedVariant = confirmRule(rules, "r0", r0Definition(r2), metaAt("2026-02-02"));
  assert.equal(resolveApplicableRule(confirmedVariant, makeFact([aEvent, cEvent]), { ruleVersion: "r0" }).ok, true);

  // r1/r2 实件本身通过，原有差异保留。
  assert.deepEqual(validateRule(r1), { ok: true, errors: [] });
  assert.deepEqual(validateRule(r2), { ok: true, errors: [] });
  assert.equal(selectRule(rules, { scope: "C", ruleVersion: "r1" }).rule.returnBasis, "eventDate");
  assert.equal(selectRule(rules, { scope: "C", ruleVersion: "r2" }).rule.returnBasis, "originalSaleDate");
  assert.equal(validateRule({ ...r1, evidence: ["./rounds/round-2-confirmed-r1.md"] }).ok, true, "前导 ./ 归一化后仍匹配");

  // 缺原销售日只停该行展示列，r2 局部限用语义不变。
  const local = resolveApplicableRule(rules, makeFact([aEvent, cEvent, { ...dEvent, id: "d_missing_r04b", originalSaleDate: null }]), { ruleVersion: "r2" });
  assert.equal(local.status, "limited");
  assert.equal(local.batchStopped, false);
  assert.deepEqual(local.basis, { net: "eventDate", returnDisplay: "originalSaleDate" });
  assert.deepEqual(local.computable.net, ["a", "c", "d_missing_r04b"]);
  assert.deepEqual(local.computable.returnDisplay, ["c"]);
});

test("R04反例6 确认/撤回/恢复统一拒绝空白元数据、非法日历日期、逆序时序与冲突版本，历史保留且不改原件", () => {
  const rules = deepFreeze(loadRules());
  const r1 = rules.find((r: Row) => r.ruleVersion === "r1");
  const snapshot = JSON.stringify(rules);

  for (const badMeta of [
    metaAt("2026-02-03", { by: "" }),
    metaAt("2026-02-03", { by: "   " }),
    metaAt("2026-02-03", { reason: "" }),
    metaAt("2026-02-03", { reason: " \t " }),
  ]) {
    assert.throws(() => withdrawRule(rules, "r1", badMeta), (e: Error) => e instanceof RuleError && e.code === "TRANSITION_META_MISSING");
  }
  for (const badAt of ["2026-02-30", "2026-01-32", "2026-2-03"]) {
    assert.throws(() => withdrawRule(rules, "r1", metaAt(badAt)), (e: Error) => e instanceof RuleError && e.code === "TRANSITION_DATE_INVALID");
  }
  assert.throws(() => withdrawRule(rules, "r1", { by: "x", reason: "缺 at" }), (e: Error) => e.code === "TRANSITION_META_MISSING");
  assert.throws(() => withdrawRule(rules, "r1", metaAt("2026-02-01")), (e: Error) => e.code === "INVALID_TRANSITION", "撤回不得早于裁决日期");

  const withdrawn = withdrawRule(rules, "r1", metaAt("2026-02-05", { reason: "撤回依据A" }));
  for (const badRestoreMeta of [
    metaAt("2026-02-06", { by: " " }),
    metaAt("2026-02-06", { reason: "" }),
  ]) {
    assert.throws(() => restoreRule(withdrawn, "r1", badRestoreMeta), (e: Error) => e.code === "TRANSITION_META_MISSING");
  }
  assert.throws(() => restoreRule(withdrawn, "r1", metaAt("2026-02-30")), (e: Error) => e.code === "TRANSITION_DATE_INVALID");
  assert.throws(() => restoreRule(withdrawn, "r1", metaAt("2026-02-04")), (e: Error) => e.code === "INVALID_TRANSITION", "恢复早于撤回必须拒绝");
  assert.throws(() => restoreRule(withdrawn, "r1", metaAt("2026-02-01")), (e: Error) => e.code === "INVALID_TRANSITION");

  // 同日恢复边界正例；随后再次撤回不得早于上次恢复。
  const restoredSameDay = restoreRule(withdrawn, "r1", metaAt("2026-02-05", { reason: "同日恢复" }));
  const r1Restored = restoredSameDay.find((r: Row) => r.ruleVersion === "r1");
  assert.equal(r1Restored.status, "confirmed");
  assert.equal(resolveApplicableRule(restoredSameDay, makeFact(), { ruleVersion: "r1" }).ok, true);
  assert.deepEqual(r1Restored.history.map((h: Row) => `${h.from}->${h.to}@${h.at}`), [
    "confirmed->withdrawn@2026-02-05",
    "withdrawn->confirmed@2026-02-05",
  ]);
  assert.throws(() => withdrawRule(restoredSameDay, "r1", metaAt("2026-02-04")), (e: Error) => e.code === "INVALID_TRANSITION", "再撤回不得早于上次恢复");

  // 确认：定义日期与确认操作日期均须真实且时序不倒置。
  assert.throws(() => confirmRule(rules, "r0", r0Definition(r1), metaAt("2026-02-02", { by: " " })), (e: Error) => e.code === "TRANSITION_META_MISSING");
  assert.throws(() => confirmRule(rules, "r0", r0Definition(r1), metaAt("2026-02-30")), (e: Error) => e.code === "TRANSITION_DATE_INVALID");
  assert.throws(
    () => confirmRule(rules, "r0", r0Definition(r1, { decidedOn: "2026-02-03" }), metaAt("2026-02-02")),
    (e: Error) => e.code === "INVALID_TRANSITION",
    "确认操作不得早于裁决日期",
  );
  assert.throws(() => confirmRule(rules, "r0", r0Definition(r1, { decidedOn: "2026-02-30" }), metaAt("2026-02-03")), (e: Error) => e.code === "RULE_SHAPE_INVALID");

  // 冲突版本与重复版本标识：不静默取第一条或忽略定义版本冲突。
  assert.throws(() => confirmRule(rules, "r0", r0Definition(r1, { ruleVersion: "r2" }), metaAt("2026-02-02")), (e: Error) => e.code === "RULE_VERSION_CONFLICT");
  assert.throws(() => confirmRule(rules, "r0", r0Definition(r1, { scope: "D" }), metaAt("2026-02-02")), (e: Error) => e.code === "SCOPE_MISMATCH");
  const dupR1 = [...rules, { ...r1 }];
  const dupSel = selectRule(dupR1, { scope: "C", ruleVersion: "r1" });
  assert.equal(dupSel.ok, false);
  assert.equal(dupSel.code, "RULE_VERSION_DUPLICATE");
  assert.throws(() => withdrawRule(dupR1, "r1", metaAt("2026-02-03")), (e: Error) => e.code === "RULE_VERSION_DUPLICATE");
  const dupR0 = [...rules, rules.find((r: Row) => r.ruleVersion === "r0")];
  assert.throws(() => confirmRule(dupR0, "r0", r0Definition(r1), metaAt("2026-02-02")), (e: Error) => e.code === "RULE_VERSION_DUPLICATE");

  assert.equal(JSON.stringify(rules), snapshot, "原始规则数组与对象全程不被修改");
  assert.equal(loadRules().find((r: Row) => r.ruleVersion === "r1").status, "confirmed", "磁盘实件不被修改");
});

test("R04条件变化 确认后当前说明一致且历史完整保留；未确认 r0 仍停算，确认与恢复后可算", () => {
  const rules = deepFreeze(loadRules());
  const r1 = rules.find((r: Row) => r.ruleVersion === "r1");
  const r0Before = rules.find((r: Row) => r.ruleVersion === "r0");
  assert.equal(resolveApplicableRule(rules, makeFact(), { ruleVersion: "r0" }).status, "stopped");

  // 未显式给 note 时不得继承 r0“尚无有权人裁决；不得正式计算”的旧说明，生成与确认状态一致的事实性说明。
  const confirmed = confirmRule(rules, "r0", r0Definition(r1), metaAt("2026-02-02", { reason: "正式裁决确认" }));
  const r0c = confirmed.find((r: Row) => r.ruleVersion === "r0");
  assert.equal(r0c.status, "confirmed");
  assert.equal(typeof r0c.note, "string");
  assert.ok(r0c.note.includes("门店运营负责人") && r0c.note.includes("2026-02-02"));
  assert.equal(r0c.note.includes("未决") || r0c.note.includes("不得正式计算") || r0c.note.includes("尚无有权人"), false, "当前说明不得再称未决或禁止正式计算");
  assert.equal(validateRule(r0c).ok, true);
  const confirmedDec = resolveApplicableRule(confirmed, makeFact(), { ruleVersion: "r0" });
  assert.equal(confirmedDec.ok, true);
  assert.equal(confirmedDec.status, "applicable");
  assert.equal(confirmedDec.ruleStatus, "confirmed");

  // 显式给新说明时采用新说明；撤回与恢复后历史与原因逐条保留。
  const note = "经门店运营负责人裁决确认，按发生日保留符号统计（R04 合成说明）。";
  const withNote = confirmRule(rules, "r0", r0Definition(r1, { note }), metaAt("2026-02-02", { reason: "确认附说明" }));
  const withdrawn = withdrawRule(withNote, "r0", metaAt("2026-02-04", { reason: "临时撤回核查" }));
  assert.equal(withdrawn.find((r: Row) => r.ruleVersion === "r0").status, "withdrawn");
  assert.equal(resolveApplicableRule(withdrawn, makeFact(), { ruleVersion: "r0" }).status, "stopped");
  const restored = restoreRule(withdrawn, "r0", metaAt("2026-02-05", { reason: "核查后恢复" }));
  const r0r = restored.find((r: Row) => r.ruleVersion === "r0");
  assert.equal(r0r.note, note, "恢复后当前说明与已确认定义一致，不回退为未决说明");
  assert.deepEqual(r0r.history.map((h: Row) => h.reason), ["确认附说明", "临时撤回核查", "核查后恢复"]);
  assert.deepEqual(r0r.history.map((h: Row) => `${h.from}->${h.to}`), ["pending->confirmed", "confirmed->withdrawn", "withdrawn->confirmed"]);
  assert.equal(resolveApplicableRule(restored, makeFact(), { ruleVersion: "r0" }).ok, true);
  assert.equal(rules.find((r: Row) => r.ruleVersion === "r0").note, r0Before.note);
});

test("R04反例7 asOf 只接受真实日历日期：2026-01-32 等伪日期在显式/隐式选择与适用入口均拒绝", () => {
  const rules = loadRules();
  const onlyR1 = rules.filter((r: Row) => r.ruleVersion === "r1");
  for (const asOf of ["2026-01-32", "2026-02-30", "2026-1-31", "not-a-date", ""]) {
    for (const sel of [
      selectRule(rules, { scope: "C", ruleVersion: "r1", asOf }),
      selectRule(onlyR1, { scope: "C", asOf }),
    ]) {
      assert.equal(sel.ok, false, `asOf=${asOf} must be rejected`);
      assert.equal(sel.code, "AS_OF_INVALID");
    }
    const d = resolveApplicableRule(rules, makeFact(), { ruleVersion: "r1", asOf });
    assert.equal(d.ok, false);
    assert.equal(d.status, "stopped");
    assert.equal(d.batchStopped, true);
    assert.deepEqual(codes(d), ["AS_OF_INVALID"]);
    assert.equal(d.basis, null);
    assert.deepEqual(d.computable, { net: [], returnDisplay: [] });
  }
  for (const asOf of ["2026-01-31", "2026-02-01"]) {
    assert.equal(resolveApplicableRule(rules, makeFact(), { ruleVersion: "r1", asOf }).status, "applicable");
  }
  for (const asOf of ["2026-01-30", "2026-02-02"]) {
    const d = resolveApplicableRule(rules, makeFact(), { ruleVersion: "r1", asOf });
    assert.equal(d.status, "stopped");
    assert.deepEqual(codes(d), ["OUT_OF_WINDOW"]);
  }
});

test("R04适用返回 整批/行/列分级与 issues 受限一致：仅缺原销售日为局部限用，净额可算、展示完整性待核、补齐恢复", () => {
  const rules = loadRules();
  const noOrig = { ...dEvent, id: "d_missing_r04", originalSaleDate: null };
  const fact = makeFact([aEvent, cEvent, noOrig]);

  const local = resolveApplicableRule(rules, fact, { ruleVersion: "r2" });
  assert.equal(local.ok, false);
  assert.equal(local.status, "limited", "列级局部停止不能报整批 stopped");
  assert.equal(local.limited, true);
  assert.equal(local.batchStopped, false);
  assert.equal(local.displayComplete, false, "缺原销售日时展示完整性待核");
  assert.deepEqual(local.basis, { net: "eventDate", returnDisplay: "originalSaleDate" });
  assert.deepEqual(local.computable.net, ["a", "c", "d_missing_r04"], "净额保留全部在窗口行");
  assert.deepEqual(local.computable.returnDisplay, ["c"]);
  assert.equal(local.stopped.length, 1);
  assert.equal(local.stopped[0].scope, "column");
  assert.equal(local.stopped[0].column, "returnDisplay");
  assert.equal(local.stopped[0].code, "MISSING_ORIGINAL_SALE_DATE");
  assert.equal(JSON.stringify(local).includes("amountMinor"), false);

  // 同一缺原销售日输入在 eventDate 基线（r1）下不受影响。
  const base = resolveApplicableRule(rules, fact, { ruleVersion: "r1" });
  assert.equal(base.ok, true);
  assert.equal(base.status, "applicable");
  assert.equal(base.displayComplete, true);

  // 与 issues 非空受限语义一致：status=limited、batchStopped=false、保留可算子集。
  const issuesOnly = resolveApplicableRule(rules, makeFact([aEvent, cEvent], { issues: [{ code: "INCOMPLETE_COVERAGE", detail: "合成覆盖缺口" }] }), { ruleVersion: "r1" });
  assert.equal(issuesOnly.status, "limited");
  assert.equal(issuesOnly.limited, true);
  assert.equal(issuesOnly.batchStopped, false);
  assert.equal(issuesOnly.displayComplete, false);
  assert.deepEqual(issuesOnly.computable.net, ["a", "c"]);

  // 行级（出窗口）与整批（规则不可用）严格区分。
  const rowLimited = resolveApplicableRule(rules, makeFact([aEvent, { ...aEvent, id: "late_r04", date: "2026-02-02" }]), { ruleVersion: "r1" });
  assert.equal(rowLimited.status, "limited");
  assert.equal(rowLimited.batchStopped, false);
  assert.equal(rowLimited.limited, true);
  assert.deepEqual(rowLimited.computable.net, ["a"]);
  assert.ok(rowLimited.stopped.every((s: Row) => s.scope === "row"));

  const batchStopped = resolveApplicableRule(rules, makeFact([aEvent]), { ruleVersion: "r0" });
  assert.equal(batchStopped.status, "stopped");
  assert.equal(batchStopped.batchStopped, true);
  assert.equal(batchStopped.ok, false);
  assert.equal(batchStopped.basis, null);
  assert.deepEqual(batchStopped.computable, { net: [], returnDisplay: [] });
  assert.ok(batchStopped.stopped.every((s: Row) => s.scope === "rule"));

  // 补齐已核原销售日后恢复 applicable，无需改规则版本。
  const recovered = resolveApplicableRule(rules, makeFact([aEvent, cEvent, { ...noOrig, originalSaleDate: "2026-01-31" }]), { ruleVersion: "r2" });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.status, "applicable");
  assert.equal(recovered.limited, false);
  assert.equal(recovered.batchStopped, false);
  assert.equal(recovered.displayComplete, true);
  assert.deepEqual(recovered.stopped, []);
  assert.deepEqual(recovered.computable.returnDisplay, ["c", "d_missing_r04"]);

  // README 与返回契约同步声明关键字段与分级口径。
  const readme = readFileSync(join(repoRoot, "tests/b03-2c/README.md"), "utf8");
  for (const token of ["batchStopped", "displayComplete", "AS_OF_INVALID", "RULE_VERSION_DUPLICATE", "EVIDENCE_ONLY_PENDING_MATERIAL"]) {
    assert.ok(readme.includes(token), `README documents ${token}`);
  }
});
