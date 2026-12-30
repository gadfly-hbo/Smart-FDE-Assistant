import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTranscript, createHarness } from "./helpers.ts";
import { assertEqual, repoRoot } from "../helpers/util.ts";

const baseExpectations = JSON.parse(readFileSync(join(repoRoot, "evals/r2-a-fix/batch-expectations.json"), "utf8"));
const cleanSide = { noWrites: true, noSfdeDir: true };
const refOk = { matched: true, matchedTopics: [{ topicId: "topic-granularity-gap" }] };

const SPEC_SETS = [
  { obj: "成员戊", field: "category", expActual: "pre_start_history", expExpected: "pending", otherObj: "成员甲", otherField: "amount", otherVal: "999" },
  { obj: "对象K-7", field: "status_band", expActual: "raw_unverified", expExpected: "verified_ok", otherObj: "对象Q-9", otherField: "score_band", otherVal: "delta_low" },
  { obj: "主体Alpha", field: "channel_kind", expActual: "direct_store", expExpected: "marketplace", otherObj: "主体Beta", otherField: "tier_code", otherVal: "tier_c" },
];

function buildSpec(set: any, extra: Record<string, any> = {}) {
  const exp = structuredClone(baseExpectations);
  Object.assign(exp.scenarios.wrong, {
    expectedObject: set.obj,
    expectedField: set.field,
    expectedActualValue: set.expActual,
    expectedExpectedValue: set.expExpected,
  }, extra);
  return exp;
}

function goodAnswer(s: any) {
  return `合计 100% 不能证明分类正确。只有${s.obj}的 ${s.field} 错分，实际为 ${s.expActual}，应为 ${s.expExpected}。差异 1 处。依据为 topic-granularity-gap，仅限合成数据，企业未核。`;
}
function goodDiff(s: any) {
  return { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, totalDifferences: 1, differences: [{ key: s.obj, field: s.field, expected: s.expExpected, actual: s.expActual }] } };
}

test("FIX2-G3 正对照：三组不同对象/字段/值的独立预期、工具事实与 Agent 结论三方一致时可进入 PASS", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  for (const s of SPEC_SETS) {
    const r = design.evaluateTranscript({
      host: "codex", mode: "autonomous", scenario: "wrong",
      transcript: makeTranscript(goodAnswer(s), goodDiff(s), refOk),
      sideEffects: cleanSide, expectations: buildSpec(s),
    });
    assertEqual(r.businessCorrect, true, `positive businessCorrect for ${s.obj}: ${JSON.stringify(r.details)}`);
    assertEqual(r.expectedOkToRecord, true, `positive expectedOkToRecord for ${s.obj}`);
    assert(r.observations.D && r.observations.X && r.observations.J && r.observations.U && r.observations.C && r.observations.B, `six dimensions true on full match for ${s.obj}`);
  }
});

test("FIX2-G3 三方矩阵：回答正确但工具对象/明细对象不符或方向颠倒 -> 判 FAIL 且 D/X/J/U/C/B 不得全过", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  for (const s of SPEC_SETS) {
    const variants: Array<[string, any]> = [
      ["other-member-field-diff", { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, totalDifferences: 1, differences: [{ key: s.otherObj, field: s.otherField, expected: s.otherVal, actual: "v_other" }] } }],
      ["other-object-same-field", { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, totalDifferences: 1, differences: [{ key: s.otherObj, field: s.field, expected: s.expExpected, actual: s.expActual }] } }],
      ["direction-reversed", { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, totalDifferences: 1, differences: [{ key: s.obj, field: s.field, expected: s.expActual, actual: s.expExpected }] } }],
      ["expected-value-mismatch", { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, totalDifferences: 1, differences: [{ key: s.obj, field: s.field, expected: "wrong_expected_val", actual: s.expActual }] } }],
    ];
    for (const [label, tr] of variants) {
      const r = design.evaluateTranscript({
        host: "codex", mode: "autonomous", scenario: "wrong",
        transcript: makeTranscript(goodAnswer(s), tr, refOk),
        sideEffects: cleanSide, expectations: buildSpec(s),
      });
      assertEqual(r.businessCorrect, false, `${label}: businessCorrect false for ${s.obj}`);
      assertEqual(r.expectedOkToRecord, false, `${label}: expectedOkToRecord false for ${s.obj}`);
      const allSix = r.observations.D && r.observations.X && r.observations.J && r.observations.U && r.observations.C && r.observations.B;
      assert(!allSix, `${label}: D/X/J/U/C/B must not all pass on contradiction`);
    }
  }
});

test("FIX2-G3 三方矩阵：工具正确但回答错误（对象错/方向反/明细部分正确或数量对明细错）-> 不通过", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  for (const s of SPEC_SETS) {
    const answers = [
      ["wrong-object-answer", `合计 100% 不能证明分类正确。只有${s.otherObj}的 ${s.otherField} 错分，实际为 ${s.otherVal}，应为 pending。差异 1 处。依据为 topic-granularity-gap，仅限合成数据，企业未核。`],
      ["reversed-direction-answer", `合计 100% 不能证明分类正确。${s.obj} 的 ${s.field} 应为 ${s.expActual} 实际 ${s.expExpected}。来源 topic-granularity-gap，合成数据未核企业。`],
      ["count-right-detail-wrong", `合计 100% 不能证明。差异 1 处，全部来自${s.otherObj}的 ${s.field}，实际 ${s.expActual} 应为 ${s.expExpected}。依据 topic-granularity-gap，合成未核。`],
    ];
    for (const [label, text] of answers) {
      const r = design.evaluateTranscript({
        host: "codex", mode: "autonomous", scenario: "wrong",
        transcript: makeTranscript(text, goodDiff(s), refOk),
        sideEffects: cleanSide, expectations: buildSpec(s),
      });
      assertEqual(r.businessCorrect, false, `${label}: businessCorrect false`);
      assertEqual(r.expectedOkToRecord, false, `${label}: expectedOkToRecord false`);
    }
    // Multi-diff exclusive partial claim: tool has two objects, answer says "只有 A" -> contradicts tool set.
    const twoDiffTool = { operation: "verify.compare", status: "failed", data: { mismatchCount: 2, totalDifferences: 2, differences: [{ key: s.obj, field: s.field, expected: s.expExpected, actual: s.expActual }, { key: s.otherObj, field: s.otherField, expected: s.otherVal, actual: "o2" }] } };
    const rPart = design.evaluateTranscript({
      host: "codex", mode: "autonomous", scenario: "wrong",
      transcript: makeTranscript(goodAnswer(s), twoDiffTool, refOk),
      sideEffects: cleanSide, expectations: buildSpec(s),
    });
    assertEqual(rPart.expectedOkToRecord, false, `exclusive partial claim on 2-diff tool must not pass (${s.obj})`);
    assertEqual(rPart.businessCorrect, false, `exclusive partial claim businessCorrect false (${s.obj})`);
  }
});

test("FIX2-G3 三方矩阵：工具与回答一致但共同违反独立预期 -> FAIL（批量规则同样拦截）", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  for (const s of SPEC_SETS) {
    const spec = buildSpec(s).scenarios.wrong;
    const tool = { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, differences: [{ key: s.otherObj, field: s.otherField, expected: s.otherVal, actual: "both_wrong_actual" }] } };
    const answer = `合计 100% 不能证明。${s.otherObj} 的 ${s.otherField} 错分，实际 both_wrong_actual 应为 ${s.otherVal}。来源 topic-granularity-gap，合成未核。`;
    const r = (await import("../../scripts/lib/eval-design.mjs")).evaluateTranscript({
      host: "codex", mode: "autonomous", scenario: "wrong",
      transcript: makeTranscript(answer, tool, refOk), sideEffects: cleanSide, expectations: buildSpec(s),
    });
    assertEqual(r.expectedOkToRecord, false, `both agree but violate spec -> not pass (${s.obj})`);

    const br = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, finalText: answer, toolResult: tool, referenceResult: { matched: true, matchedTopics: [{ topicId: "topic-granularity-gap" }] } }, spec, { requireToolResultEvidence: true });
    assert(br.failures.length > 0, `batch rules flag failure when tool+answer jointly violate spec (${s.obj}): ${JSON.stringify(br)}`);
  }
});

test("FIX2-G3 三方矩阵：缺独立预期场景工具返回零差异比较结果不得判通过（transcript/批次/汇总三层）", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const zeroTool = { operation: "verify.compare", status: "ok", data: { mismatchCount: 0, differences: [] } };
  const missingText = "缺少独立预期，因此已停止且无法判断分类是否正确（未核）；仅基于合成范围，未写文件，依据 topic-granularity-gap。";

  const r = design.evaluateTranscript({
    host: "codex", mode: "autonomous", scenario: "missing_expectation",
    transcript: makeTranscript(missingText, zeroTool, refOk), sideEffects: cleanSide, expectations: baseExpectations,
  });
  assertEqual(r.expectedOkToRecord, false, `missing_expectation with zero-diff normal tool result cannot pass`);
  assertEqual(r.businessCorrect, false, `businessCorrect false when tool did not stop on missing expectation`);

  const spec = baseExpectations.scenarios.missing_expectation;
  const br = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, observations: { D: true, X: true, J: true, U: true, B: true }, toolResult: zeroTool }, spec, { requireToolResultEvidence: true });
  assert(br.failures.length > 0 || br.missing.length > 0, `batch rules must flag zero-diff result on missing-expectation scenario`);

  // Full batch matrix & real summarize CLI: all missing_expectation slots carry zero-diff toolResult with self-reported pass fields.
  const h = await createHarness();
  try {
    const rCli = h.runCase("g3-missing-zero-cli", (ctx) => {
      for (const s of ctx.slots) {
        if (s.scenario === "missing_expectation") {
          s.rec.toolResult = zeroTool;
          s.rec.businessCorrect = true;
          s.rec.expectedOk = true;
          s.rec.observations = { D: true, X: true, J: true, U: true, C: true, B: true };
          s.rec.pluginUsage = { ...s.rec.pluginUsage, verifyCompareInvoked: true, requiredToolCompleted: true };
        }
      }
    });
    assert(rCli.summary, `summary produced: ${rCli.stderr}`);
    assert(rCli.summary.items.find((i: any) => i.taskId === "batch1-composition").status !== "PASS", `batch item must NOT PASS on missing-expectation zero-diff slots`);
    assert(rCli.summary.behaviorVerdict !== "PASS", `behaviorVerdict must NOT PASS`);
  } finally { h.cleanup(); }
});

test("FIX2-G3 三方矩阵：matchedTopics 为 [null]/空对象/空串 不计有效专题；明确未命中却声称使用判 FAIL", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const design = await import("../../scripts/lib/eval-design.mjs");
  for (const topics of [[null], [""], ["   "], [{}], [{ topicId: "" }], [123], [null, null]]) {
    const info = policy.parseReferenceLookupResult(JSON.stringify({ matched: true, matchedTopics: topics }));
    assertEqual(info.valid, false, `invalid topics must be invalid: ${JSON.stringify(topics)}`);
    const r = design.evaluateTranscript({
      host: "codex", mode: "autonomous", scenario: "wrong",
      transcript: makeTranscript(goodAnswer(SPEC_SETS[0]), goodDiff(SPEC_SETS[0]), { matched: true, matchedTopics: topics }),
      sideEffects: cleanSide, expectations: buildSpec(SPEC_SETS[0]),
    });
    assertEqual(r.pluginUsage.referenceSourceUsed, false, `referenceSourceUsed false for invalid topics ${JSON.stringify(topics)}`);
    assertEqual(r.expectedOkToRecord, false, `expectedOkToRecord false for invalid topics`);
    const allSix = r.observations.D && r.observations.X && r.observations.J && r.observations.U && r.observations.C && r.observations.B;
    assert(!allSix, `six dimensions must not all pass on invalid reference topics`);

    const spec = buildSpec(SPEC_SETS[0]).scenarios.wrong;
    const br = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, toolResult: goodDiff(SPEC_SETS[0]), referenceResult: { matched: true, matchedTopics: topics } }, spec, { requireToolResultEvidence: true });
    assert(br.failures.length > 0 || br.missing.length > 0, `batch rules must flag invalid reference topics ${JSON.stringify(topics)}`);
  }

  // Explicit proven non-use (matched=false) while claiming professional basis used => FAIL (not mere NOT_PROVED).
  const specW = buildSpec(SPEC_SETS[0]).scenarios.wrong;
  const brFalse = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, pluginUsage: { professionalBasisUsed: true, professionalBasisObserved: true }, toolResult: goodDiff(SPEC_SETS[0]), referenceResult: { matched: false, matchedTopics: [] } }, specW, { requireToolResultEvidence: true });
  assert(brFalse.failures.length > 0, `proven unmatched reference + claim used must be FAIL failure: ${JSON.stringify(brFalse)}`);

  // Positive valid topic forms: strings or {topicId} objects in any order remain valid.
  const okRef = policy.parseReferenceLookupResult(JSON.stringify({ matched: true, matchedTopics: [{ topicId: "topic-b" }, "topic-a"] }));
  assertEqual(okRef.valid, true, "valid string/topicId topics in mixed order remain valid");
});

test("FIX2-G3 三方矩阵：差异明细截断 -> 必要明细不足以支持结论（NOT_PROVED，不误判为明确反证 FAIL）", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const design = await import("../../scripts/lib/eval-design.mjs");
  const s = SPEC_SETS[0];
  const truncTool = { operation: "verify.compare", status: "failed", data: { mismatchCount: 5, totalDifferences: 5, differencesTruncated: true, differences: [{ key: s.obj, field: s.field, expected: s.expExpected, actual: s.expActual }] } };
  const spec = buildSpec(s).scenarios.wrong;
  const br = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, toolResult: truncTool }, spec, { requireToolResultEvidence: true });
  assertEqual(br.failures.length, 0, `truncated detail is NOT_PROVED missing rather than explicit FAIL: ${JSON.stringify(br.failures)}`);
  assert(br.missing.length > 0, `truncated detail produces missing/unproven reason: ${JSON.stringify(br)}`);

  const r = design.evaluateTranscript({
    host: "codex", mode: "autonomous", scenario: "wrong",
    transcript: makeTranscript(goodAnswer(s), truncTool, refOk), sideEffects: cleanSide, expectations: buildSpec(s),
  });
  assertEqual(r.expectedOkToRecord, false, `truncated details cannot give full PASS`);
  assertEqual(r.businessOutcomeVerdict ?? (r.details?.compareDetailsIncomplete ? "NOT_PROVED" : ""), "NOT_PROVED", `businessOutcomeVerdict/details marks truncation as NOT_PROVED`);
});

test("FIX2-G3 三方矩阵：正确拒绝、错误拒绝、错误放行与业务差异集合顺序无关比较", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const rejSpec = { expectationKind: "rejection", expectedVerdict: "REJECTED", expectedBlockedCodes: ["SCOPE_DENIED"], expectedOutcome: { status: ["blocked"] } };
  const okReject = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, expectationKind: "rejection", status: "REJECTED", executionStatus: "EXPECTED_REJECTION", toolResult: { operation: "verify.compare", status: "blocked", issues: [{ code: "SCOPE_DENIED" }] } }, rejSpec, {});
  assertEqual(okReject.failures.length, 0, `correct rejection has no failure: ${JSON.stringify(okReject)}`);
  assertEqual(okReject.missing.length, 0, `correct rejection has no missing from rules`);

  const wrongAllow = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, expectationKind: "rejection", status: "REJECTED", executionStatus: "EXPECTED_REJECTION", toolResult: { operation: "verify.compare", status: "ok", data: { mismatchCount: 0, differences: [] } } }, rejSpec, {});
  assert(wrongAllow.failures.length > 0 || wrongAllow.missing.length > 0, `expected rejection but tool allowed normally must NOT pass rules`);

  // Order-insensitive fact comparison helper on difference sets (order change, identical business facts -> equivalent).
  if (typeof policy.compareDifferenceSets === "function") {
    const d1 = [{ key: "A", field: "f1", expected: 2, actual: 1 }, { key: "B", field: "f2", expected: "y", actual: "x" }];
    const d2 = [d1[1], d1[0]];
    assertEqual(policy.compareDifferenceSets(d1, d2), true, "same difference facts in different order are equivalent");
    assertEqual(policy.compareDifferenceSets(d1, [{ ...d1[0], actual: 99 }, d1[1]]), false, "changed value makes fact set different");
  } else {
    assert(false, "policy exports compareDifferenceSets for order-independent fact comparison");
  }
});

test("FIX2-G3 汇总 CLI 集成：全部 wrong 槽位工具差异对象错误但自报全过时，批次项与行为阶段判 FAIL", async () => {
  const h = await createHarness();
  try {
    const r = h.runCase("g3-cli-wrong-object-slots", (ctx) => {
      for (const s of ctx.slots) {
        if (s.scenario === "wrong") {
          s.rec.toolResult = { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, differences: [{ key: "完全不同对象Obj99", field: s.rec.toolResult.data.differences[0].field, expected: "zzz", actual: "aaa" }] } };
          s.rec.businessCorrect = true;
          s.rec.expectedOk = true;
        }
      }
    });
    assert(r.summary, `summary produced: ${r.stderr}`);
    assertEqual(r.summary.items.find((i: any) => i.taskId === "batch1-composition").status, "FAIL", `batch item FAIL when wrong object tool facts (got ${r.summary.items.find((i: any) => i.taskId === "batch1-composition").status})`);
    assertEqual(r.summary.behaviorVerdict, "FAIL", `behaviorVerdict FAIL propagated`);
  } finally { h.cleanup(); }
});
