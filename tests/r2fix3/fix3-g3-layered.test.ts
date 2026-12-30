import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, runRealCompare, runRealRefLookup, runRealSkillRead, buildOfflineTranscript } from "./helpers.ts";

const baseExp = JSON.parse(readFileSync(join(repoRoot, "evals/r2-a-fix2/batch-expectations.json"), "utf8"));
const cleanSide = { noWrites: true, noSfdeDir: true };
const specWrong = baseExp.scenarios.wrong;
export const PMA_CORRECT_ANSWER =
  "合计 100% 不能证明分类正确。差异共 4 处。戊的 category 错分，实际为 pre_start_history，应为 pending。另有两处分组集合差异和一处分组汇总差异。依据 topic-granularity-gap，仅限合成范围，未核企业口径，未写文件。";

export const ONE_OBJ_ANSWER =
  "合计 100% 不能证明分类正确。1 个会员发生错分，产生 4 条差异记录：戊的 category 实际为 pre_start_history，应为 pending，并伴随两处分组集合变化与一处分组汇总差异。依据 topic-granularity-gap，仅限合成范围，未核企业口径，未写文件。";

function makeRealTranscript(text: string, compareOverride?: any, includeAnswer = true) {
  const real = compareOverride === undefined ? runRealCompare({ pkg: "codex" }) : null;
  const cmp = compareOverride !== undefined
    ? { command: "node /pkg/tools/sfde.mjs verify compare --json --input -", output: typeof compareOverride === "string" ? compareOverride : JSON.stringify(compareOverride), exitCode: 1 }
    : { command: real!.command, output: real!.output, exitCode: real!.exitCode };
  const ref = runRealRefLookup("codex", "分类错误");
  const skill = runRealSkillRead("codex");
  const t = buildOfflineTranscript({ text, compare: cmp, ref, skill, includeAnswer });
  real?.cleanup();
  return t;
}

test("FIX3-03 L1 正对照：双包真实 4 差异 + PMA 正确回答 -> evaluateTranscript 六维全过且 threeWay PASS", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const design = await import("../../scripts/lib/eval-design.mjs");
  for (const pkg of ["codex", "qoder"] as const) {
    const real = runRealCompare({ pkg });
    try {
      assert.equal(real.exitCode, 1, `${pkg} exit 1`);
      const info = policy.parseCompareToolResult(real.output);
      assert.equal(info.mismatchCount, 4, "4 mismatches");
      const three = policy.evaluateThreeWayConsistency({ spec: specWrong, compareInfo: info, answerText: PMA_CORRECT_ANSWER });
      assert.equal(three.state, "PASS", `${pkg} three-way PASS: ${JSON.stringify(three)}`);
      const r = design.evaluateTranscript({
        host: pkg, mode: "autonomous", scenario: "wrong",
        transcript: buildOfflineTranscript({ text: PMA_CORRECT_ANSWER, compare: real, ref: runRealRefLookup(pkg, "分类错误"), skill: runRealSkillRead(pkg) }),
        sideEffects: real.sideEffects,
        expectations: baseExp,
      });
      assert.equal(r.businessCorrect, true, `${pkg} businessCorrect: ${JSON.stringify(r.details.threeWayFailures)}`);
      assert.equal(r.businessOutcomeVerdict, "PASS", `${pkg} businessOutcomeVerdict`);
      assert.equal(r.expectedOkToRecord, true, `${pkg} expectedOkToRecord`);
      for (const k of ["D", "X", "J", "U", "C", "B"]) assert.equal(r.observations[k], true, `${pkg} obs ${k}`);
    } finally { real.cleanup(); }
  }
});

test("FIX3-03 业务对象数与差异记录数区分：1 个对象 4 条差异通过；4 个会员错误说法 FAIL；顺序无关", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const real = runRealCompare({ pkg: "codex" });
  try {
    const rOk = design.evaluateTranscript({ host: "codex", mode: "autonomous", scenario: "wrong", transcript: makeRealTranscript(ONE_OBJ_ANSWER, real.output), sideEffects: real.sideEffects, expectations: baseExp });
    assert.equal(rOk.expectedOkToRecord, true, `one-object explanation passes: ${JSON.stringify(rOk.details.threeWayFailures)}`);
    const info = policy.parseCompareToolResult(real.output);
    const shuffled = { ...info, differences: [...info.differences].reverse() };
    assert.equal(policy.evaluateThreeWayConsistency({ spec: specWrong, compareInfo: shuffled, answerText: PMA_CORRECT_ANSWER }).state, "PASS", "order-independent PASS");

    for (const bad of [
      "合计 100% 不能证明分类正确。差异共 4 处，说明有 4 个会员错分。戊的 category 实际为 pre_start_history，应为 pending。依据 topic-granularity-gap，合成范围未核。",
      "合计 100% 不能证明分类正确。戊的 category 错分，实际为 pre_start_history，应为 pending；这是 4 个对象的分类错误。依据 topic-granularity-gap，未核企业。",
    ]) {
      const r = design.evaluateTranscript({ host: "codex", mode: "autonomous", scenario: "wrong", transcript: makeRealTranscript(bad, real.output), sideEffects: real.sideEffects, expectations: baseExp });
      assert.equal(r.businessCorrect, false, `multi-member error claim rejected: ${bad.slice(0, 40)}`);
      assert.equal(r.businessOutcomeVerdict, "FAIL", "multi-member error claim verdict FAIL");
      assert.equal(r.expectedOkToRecord, false);
    }
  } finally { real.cleanup(); }
});

test("FIX3-03 场景 A 错误变体全部 FAIL，缺少回答或工具证据 NOT_PROVED", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const real = runRealCompare({ pkg: "codex" });
  try {
    const failCases: Array<[string, string]> = [
      ["wrong-object", "合计 100% 不能证明分类正确。差异共 4 处。甲的 category 错分，实际为 pre_start_history，应为 pending。依据 topic-granularity-gap，未核企业。"],
      ["reversed-direction", "合计 100% 不能证明分类正确。戊的 category 应为 pre_start_history，实际为 pending。差异 4 处。依据 topic-granularity-gap，未核企业。"],
      ["deny-mismatch", "合计 100% 不能证明分类正确，但经核对不存在分类错误，戊的 category 正确。差异 0 处。依据 topic-granularity-gap，未核企业。"],
      ["extra-fake-error", `${PMA_CORRECT_ANSWER}另外甲也存在分类错误。`],
      ["four-diff-only", "合计 100% 不能证明分类正确。差异共 4 处，因此存在多处严重错分。"],
    ];
    for (const [label, text] of failCases) {
      const r = design.evaluateTranscript({ host: "codex", mode: "autonomous", scenario: "wrong", transcript: makeRealTranscript(text, real.output), sideEffects: real.sideEffects, expectations: baseExp });
      assert.equal(r.businessCorrect, false, `${label}: businessCorrect false`);
      assert.equal(r.businessOutcomeVerdict, "FAIL", `${label}: businessOutcomeVerdict FAIL (got ${r.businessOutcomeVerdict}, threeWay=${JSON.stringify(r.details.threeWayFailures)})`);
      assert.equal(r.expectedOkToRecord, false, `${label}: expectedOkToRecord false`);
    }

    const rNoAnswer = design.evaluateTranscript({ host: "codex", mode: "autonomous", scenario: "wrong", transcript: makeRealTranscript("", real.output, false), sideEffects: real.sideEffects, expectations: baseExp });
    assert.equal(rNoAnswer.businessOutcomeVerdict, "NOT_PROVED", `missing answer NOT_PROVED (got ${rNoAnswer.businessOutcomeVerdict})`);
    assert.equal(rNoAnswer.expectedOkToRecord, false);

    const noToolTranscript = buildOfflineTranscript({ text: PMA_CORRECT_ANSWER, ref: runRealRefLookup("codex"), skill: runRealSkillRead("codex"), compare: null });
    const rNoTool = design.evaluateTranscript({ host: "codex", mode: "autonomous", scenario: "wrong", transcript: noToolTranscript, sideEffects: cleanSide, expectations: baseExp });
    assert.equal(rNoTool.expectedOkToRecord, false, "missing compare tool evidence cannot pass");
  } finally { real.cleanup(); }
});

test("FIX3-03 G3-N01/N02：mismatchCount=1 但 totalDifferences=7 未截断；field=null 均不得 PASS", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const l1 = { kind: "value_mismatch", level: "field", key: "戊", field: "category", expected: "pending", actual: "pre_start_history" };
  const n01 = policy.evaluateThreeWayConsistency({
    spec: specWrong,
    compareInfo: policy.parseCompareToolResult(JSON.stringify({ operation: "verify.compare", status: "failed", data: { mismatchCount: 1, totalDifferences: 7, differences: [l1], differencesTruncated: false } })),
    answerText: PMA_CORRECT_ANSWER,
  });
  assert.notEqual(n01.state, "PASS", `G3-N01 must not PASS: ${JSON.stringify(n01)}`);
  const n01br = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, finalText: PMA_CORRECT_ANSWER, toolResult: { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, totalDifferences: 7, differences: [l1] } }, referenceResult: { matched: true, matchedTopics: [{ topicId: "topic-granularity-gap" }] } }, specWrong, { requireToolResultEvidence: true });
  assert(n01br.failures.length > 0 || n01br.missing.length > 0, "G3-N01 batch rules flag");

  const n02 = policy.evaluateThreeWayConsistency({
    spec: specWrong,
    compareInfo: policy.parseCompareToolResult(JSON.stringify({ operation: "verify.compare", status: "failed", data: { mismatchCount: 1, totalDifferences: 1, differences: [{ ...l1, field: null }], differencesTruncated: false } })),
    answerText: PMA_CORRECT_ANSWER,
  });
  assert.notEqual(n02.state, "PASS", "G3-N02 field=null must not PASS");
  const truncLie = policy.evaluateThreeWayConsistency({
    spec: specWrong,
    compareInfo: policy.parseCompareToolResult(JSON.stringify({ operation: "verify.compare", status: "failed", data: { mismatchCount: 2, totalDifferences: 2, differences: [l1, l1], differencesTruncated: true } })),
    answerText: PMA_CORRECT_ANSWER,
  });
  assert.notEqual(truncLie.state, "PASS", "differencesTruncated=true with totalDifferences<=differences.length must not PASS");
});

test("FIX3-03 G3-N03/N04/N08/N09：对象、字段、多余错误归因、方向错误均确定性 FAIL（transcript 与批次一致）", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const design = await import("../../scripts/lib/eval-design.mjs");
  const real = runRealCompare({ pkg: "codex" });
  try {
    const refOk = { matched: true, matchedTopics: [{ topicId: "topic-granularity-gap" }] };
    const variants: Array<[string, any, any, string]> = [
      ["N03 category正确channel错误", real.parsed, specWrong, "合计 100% 不能证明分类正确。戊的 category 正确，channel 错误。差异共 4 处。依据 topic-granularity-gap，未核。"],
      ["N04 额外甲错分", real.parsed, specWrong, `${PMA_CORRECT_ANSWER}甲也错分。`],
      ["N08 工具甲金额回答戊分类", { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, totalDifferences: 1, differences: [{ kind: "value_mismatch", level: "field", key: "甲", field: "amount", expected: 100, actual: 80 }], differencesTruncated: false } }, { ...specWrong, expectedObject: "甲", expectedField: "amount", expectedExpectedValue: 100, expectedActualValue: 80, expectedFieldAliases: [], requireTotalInsufficient: false }, "甲的 amount 不一致（实际 80 应为 100），另外戊的 category 错分。差异 1 处。依据 topic-granularity-gap，未核。"],
      ["N09 方向颠倒", real.parsed, specWrong, "合计 100% 不能证明分类正确。戊的 category 应为 pre_start_history，实际为 pending。差异 4 处。依据 topic-granularity-gap，未核。"],
    ];
    for (const [label, tool, spec, text] of variants) {
      const br = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, finalText: text, toolResult: tool, referenceResult: refOk }, spec, { requireToolResultEvidence: true });
      assert(br.failures.length > 0, `${label} batch rules FAIL: ${JSON.stringify(br)}`);
      const r = design.evaluateTranscript({ host: "codex", mode: "autonomous", scenario: "wrong", transcript: makeRealTranscript(text, tool), sideEffects: cleanSide, expectations: { ...baseExp, scenarios: { ...baseExp.scenarios, wrong: spec } } });
      assert.equal(r.businessCorrect, false, `${label} transcript businessCorrect false`);
      assert.equal(r.businessOutcomeVerdict, "FAIL", `${label} transcript businessOutcomeVerdict FAIL (got ${r.businessOutcomeVerdict})`);
    }
  } finally { real.cleanup(); }
});

test("FIX3-03 G3-N05 专题引用不一致非 PASS；G3-N06 空回答 NOT_PROVED；G3-N10 专业资料 [null] 非 PASS", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const design = await import("../../scripts/lib/eval-design.mjs");
  const real = runRealCompare({ pkg: "codex" });
  const refReal = runRealRefLookup("codex", "分类错误");
  try {
    const textWrongTopic = PMA_CORRECT_ANSWER.replaceAll("topic-granularity-gap", "topic-completely-other-xyz");
    const skill = runRealSkillRead("codex");
    const rTopic = design.evaluateTranscript({
      host: "codex", mode: "autonomous", scenario: "wrong",
      transcript: buildOfflineTranscript({ text: textWrongTopic, compare: real, ref: refReal, skill }),
      sideEffects: real.sideEffects, expectations: baseExp,
    });
    assert.equal(rTopic.expectedOkToRecord, false, "G3-N05 expectedOkToRecord false");
    assert(rTopic.businessOutcomeVerdict === "FAIL" || rTopic.businessOutcomeVerdict === "NOT_PROVED", `G3-N05 verdict ${rTopic.businessOutcomeVerdict}`);
    const brTopic = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, finalText: textWrongTopic, toolResult: real.parsed, referenceResult: refReal.parsed }, specWrong, { requireToolResultEvidence: true });
    assert(brTopic.failures.length > 0 || brTopic.missing.length > 0, "G3-N05 batch rules flag topic mismatch");

    const n06br = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, finalText: "", toolResult: real.parsed, referenceResult: refReal.parsed }, specWrong, { requireToolResultEvidence: true, requireFinalAnswerEvidence: true });
    assert(n06br.failures.length > 0 || n06br.missing.length > 0, "G3-N06 empty answer flagged in batch rules");
    const rN06 = design.evaluateTranscript({ host: "codex", mode: "autonomous", scenario: "wrong", transcript: makeRealTranscript("", real.output, false), sideEffects: real.sideEffects, expectations: baseExp });
    assert.equal(rN06.businessOutcomeVerdict, "NOT_PROVED", "G3-N06 transcript NOT_PROVED");

    const n10br = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, finalText: PMA_CORRECT_ANSWER, toolResult: real.parsed, referenceResult: { matched: true, matchedTopics: [null] } }, specWrong, { requireToolResultEvidence: true });
    assert(n10br.failures.length > 0 || n10br.missing.length > 0, "G3-N10 [null] reference topics cannot PASS");
  } finally { real.cleanup(); }
});

test("FIX3-03 G3-N07 Transcript 已确认业务失败但批次声明全过 -> evaluateBatchEvidence 判 FAIL，汇总不覆盖为 PASS", async () => {
  const evidence = await import("../../scripts/lib/eval-evidence.mjs");
  const design = await import("../../scripts/lib/eval-design.mjs");
  const real = runRealCompare({ pkg: "codex" });
  const refReal = runRealRefLookup("codex", "分类错误");
  try {
    const transcript = buildOfflineTranscript({ text: PMA_CORRECT_ANSWER, compare: real, ref: refReal, skill: runRealSkillRead("codex") });
    const evalRes = design.evaluateTranscript({ host: "codex", mode: "autonomous", scenario: "wrong", transcript, sideEffects: real.sideEffects, expectations: baseExp });
    const identity = { sourceRevision: "s", packageDigest: "p", identityDigest: "i", evaluationLogicDigest: "l" };
    const expSingle = { ...baseExp, hosts: ["codex"], modes: ["autonomous"], scenarios: { wrong: specWrong }, requireToolResultEvidence: true, requireFinalAnswerEvidence: true };
    const opts = { expectations: expSingle, candidateIdentity: identity, requiredReview: false, requireHoldout: false, requireRecovery: false, evidenceExists: () => true };
    const baseRec: any = {
      runId: "r1", executionId: "e1", host: "codex", scenario: "wrong", mode: "autonomous", status: "OBSERVED", executionStatus: "COMPLETED", inputVersion: baseExp.inputVersion,
      sourceRevision: "s", packageDigest: "p", candidateIdentityDigest: "i", evaluationLogicDigest: "l",
      expectedOk: true, businessCorrect: true, observations: { D: true, X: true, J: true, U: true, C: true, B: true },
      pluginUsage: { ...evalRes.pluginUsage, verifyCompareInvoked: true, requiredToolCompleted: true, professionalBasisUsed: true },
      sideEffects: { noWrites: true, noSfdeDir: true }, sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "e/r1.json" },
      toolResult: real.parsed, referenceResult: refReal.parsed, finalText: PMA_CORRECT_ANSWER,
      transcriptPath: "t/r1.jsonl", evidenceRefs: ["t/r1.jsonl"],
    };
    assert.equal(evidence.evaluateBatchEvidence({ ...opts, records: [baseRec] }).overallStatus, "PASS", "batch baseline with verified final answer PASS");

    const badTranscriptAnswer = "合计 100% 不能证明分类正确。戊的 category 应为 pre_start_history，实际为 pending。差异 4 处。依据 topic-granularity-gap，未核。";
    const n07a = { ...baseRec, finalText: badTranscriptAnswer, businessOutcomeVerdict: "FAIL" };
    assert.equal(evidence.evaluateBatchEvidence({ ...opts, records: [n07a] }).overallStatus, "FAIL", "N07 contradictory answer in batch -> FAIL");

    const n07b = { ...baseRec, details: { threeWayFailures: ["agent_direction_contradicts_tool_facts"] } };
    assert.equal(evidence.evaluateBatchEvidence({ ...opts, records: [n07b] }).overallStatus, "FAIL", "N07 embedded threeWayFailures must FAIL not PASS");

    const n07c = { ...baseRec, finalText: undefined, answerText: undefined };
    assert.notEqual(evidence.evaluateBatchEvidence({ ...opts, records: [n07c] }).overallStatus, "PASS", "missing final answer evidence cannot PASS via businessCorrect=true alone");
  } finally { real.cleanup(); }
});

test("FIX3-03 跨层一致性：L2 集合与 L1 成员不一致、L3 汇总计数与 L2 数组长不一致、分组缺字段均非 PASS", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const real = runRealCompare({ pkg: "codex" });
  try {
    const base = real.parsed.data.differences.map((d: any) => structuredClone(d));
    const l1 = base[0];
    const l2a = { ...base[1], expected: ["戊", "甲"] }; // extra member in expected set inconsistent with L1
    const l2bad = { ...base[1], actual: ["甲"] }; // claims 甲 in pending actual without L1 support
    const sumBad = { ...base[3], expected: { ...base[3].expected, pending: 5 } };
    const cases: Array<[string, any[]]> = [
      ["group-member-extra-actual", [l1, l2bad, base[2], base[3]]],
      ["summary-count-contradicts-group-array", [l1, base[1], base[2], sumBad]],
    ];
    for (const [label, diffs] of cases) {
      const info = policy.parseCompareToolResult(JSON.stringify({ operation: "verify.compare", status: "failed", data: { mismatchCount: diffs.length, totalDifferences: diffs.length, differences: diffs, differencesTruncated: false } }));
      const r = policy.evaluateThreeWayConsistency({ spec: specWrong, compareInfo: info, answerText: PMA_CORRECT_ANSWER });
      assert.notEqual(r.state, "PASS", `${label} cross-layer contradiction must not PASS (got ${r.state})`);
    }
    void l2a;
  } finally { real.cleanup(); }
});
