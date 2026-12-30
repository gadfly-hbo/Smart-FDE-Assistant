import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, makeTranscript } from "./helpers.ts";
import { assertEqual } from "../helpers/util.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const exp = JSON.parse(readFileSync(join(process.cwd(), "evals/r2-a-fix2/batch-expectations.json"), "utf8"));

test("FIX2-R1回归 G1：exitCode 缺失或非整数类型（字符串）在记录不完整时判 NOT_PROVED，原始失败优先仍 FAIL", async () => {
  const h = await createHarness();
  try {
    for (const extra of [{}, { exitCode: "1" }, { exitCode: "0" }]) {
      const r = h.runCase("g1-exit-bad", (ctx) => { ctx.metaExtra = extra; if (Object.keys(extra).length === 0) ctx.metaExtra = { exitCode: undefined }; });
      assertEqual(r.summary?.deterministicVerdict, "NOT_PROVED", `bad exitCode ${JSON.stringify(extra)} must NOT_PROVED (got ${r.summary?.deterministicVerdict})`);
    }
    const rFailFirst = h.runCase("g1-exit-missing-notok", (ctx) => {
      ctx.tapRecords[10].ok = false;
      ctx.metaExtra = { exitCode: undefined };
    });
    assertEqual(rFailFirst.summary?.deterministicVerdict, "FAIL", `explicit not ok wins over invalid exitCode (got ${rFailFirst.summary?.deterministicVerdict})`);
  } finally { h.cleanup(); }
});

test("FIX2-R1回归 G1：删必要测试或删元数据范围字段仍自洽统计也不能 PASS；事件清单与 TAP 不一致拦截；缩进 not ok 检出", async () => {
  const h = await createHarness();
  try {
    const rDelMeta = h.runCase("g1-meta-scope-deleted", (ctx) => { ctx.metaExtra = { testFiles: undefined, requiredTestFiles: undefined, executedTests: undefined }; });
    assert(rDelMeta.summary?.deterministicVerdict !== "PASS", `deleting scope fields cannot PASS (got ${rDelMeta.summary?.deterministicVerdict})`);

    // Override executedTests to the pre-tamper list to simulate meta-TAP divergence:
    const rDiv = h.runCase("g1-meta-tap-diverge", (ctx) => {
      const before = ctx.tapRecords.map((r) => ({ file: "synthetic/all.test.ts", name: r.name, ok: r.ok, skip: r.skip, todo: r.todo }));
      ctx.tapRecords.splice(3, 1);
      ctx.metaExtra = { executedTests: before };
    });
    assertEqual(rDiv.summary?.deterministicVerdict, "NOT_PROVED", `executedTests vs TAP divergence must NOT_PROVED (got ${rDiv.summary?.deterministicVerdict})`);

    const rIndent = h.runCase("g1-indented-notok", (ctx) => {
      ctx.rawTapText = "TAP version 13\nok 1 - top parent\n  ---\n  ...\n    not ok 2 - nested child failure\n  ...\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n";
      ctx.tapExitCode = 0;
      ctx.metaExtra = { executedTests: [{ file: "synthetic/all.test.ts", name: "top parent", ok: true }] };
    });
    assertEqual(rIndent.summary?.deterministicVerdict, "FAIL", `indented not ok must be treated as explicit failure (got ${rIndent.summary?.deterministicVerdict})`);
  } finally { h.cleanup(); }
});

test("FIX2-R1回归 G2：身份不匹配的旧证据即使含明确失败也不计入当前 FAIL（stream/lifecycle/critical/behavior 一致 NOT_PROVED）", async () => {
  const h = await createHarness();
  try {
    const oldCid = "0ec061de5d1f234ba73e53eb604f3e6c424df431f292574d426924a719205fba";
    for (const [label, fn] of [
      ["stream-old-fail", (ctx: any) => { ctx.stream.candidateIdentityDigest = oldCid; ctx.stream.checks.growthRatioOk = false; }],
      ["lifecycle-old-fail", (ctx: any) => { ctx.lifecycle.candidateIdentityDigest = oldCid; ctx.lifecycle.results.codex.localLifecycleStatus = "FAIL"; }],
      ["critical-old-fail", (ctx: any) => { ctx.critical.candidateIdentityDigest = oldCid; ctx.critical.tasks["SFDE-03-T03"].ok = false; }],
    ] as Array<[string, (ctx: any) => void]>) {
      const r = h.runCase(`g2-old-${label}`, fn);
      assertEqual(r.summary?.deterministicVerdict, "NOT_PROVED", `${label}: identity-invalid evidence must NOT_PROVED not FAIL (got ${r.summary?.deterministicVerdict})`);
    }
    // Evaluate evidence binding consistency directly:
    const policy = await import("../../tools/src/verify/acceptance-policy.ts");
    assertEqual(policy.evaluateEvidenceBinding({ sourceRevision: h.identity.sourceRevision, packageDigest: h.identity.packageDigest, candidateIdentityDigest: oldCid, evaluationLogicDigest: h.identity.evaluationLogicDigest }, h.identity).ok, false, "binding rejects stale cid");
  } finally { h.cleanup(); }
});

test("FIX2-R1回归 G2：批次记录缺 candidateIdentityDigest 或逻辑摘要错误判非当前证据；长流 ok=false+缺 check 判 FAIL", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  assert(policy.candidateIdentityIssues({ sourceRevision: "s", packageDigest: "p" }, { sourceRevision: "s", packageDigest: "p", identityDigest: "id1", evaluationLogicDigest: "l1" }).length > 0, "missing cid flagged");
  assert(policy.candidateIdentityIssues({ sourceRevision: "s", packageDigest: "p", candidateIdentityDigest: "id1" }, { sourceRevision: "s", packageDigest: "p", identityDigest: "id1", evaluationLogicDigest: "l1" }).length > 0, "missing evaluationLogicDigest flagged when identity has it");
  assertEqual(policy.candidateIdentityIssues({ sourceRevision: "s", packageDigest: "p", candidateIdentityDigest: "id1", evaluationLogicDigest: "l1" }, { sourceRevision: "s", packageDigest: "p", identityDigest: "id1", evaluationLogicDigest: "l1" }).length, 0, "matching identity clean");

  const h = await createHarness();
  try {
    const rOkFalseMissingCheck = h.runCase("g2-stream-okfalse-missing-check", (ctx) => {
      ctx.stream.ok = false;
      delete ctx.stream.checks.growthRatioOk;
    });
    assertEqual(rOkFalseMissingCheck.summary?.deterministicVerdict, "FAIL", `ok=false with missing check must FAIL (got ${rOkFalseMissingCheck.summary?.deterministicVerdict})`);
  } finally { h.cleanup(); }
});

test("FIX2-R1回归 G3：mismatchCount>0 缺 differences 或空数组 -> 明细不足 NOT_PROVED，批次与汇总不通过", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const design = await import("../../scripts/lib/eval-design.mjs");
  const s = exp.scenarios.wrong;
  for (const data of [{ mismatchCount: 2 }, { mismatchCount: 2, differences: [] }]) {
    const tool = { operation: "verify.compare", status: "failed", data };
    const br = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, toolResult: tool, referenceResult: { matched: true, matchedTopics: [{ topicId: "topic-granularity-gap" }] } }, s, { requireToolResultEvidence: true });
    assertEqual(br.failures.length, 0, `missing detail is NOT_PROVED missing rather than explicit failure: ${JSON.stringify(br)}`);
    assert(br.missing.length > 0, `missing detail produces missing: ${JSON.stringify(br)}`);

    const text = `合计 100% 不能证明分类正确。只有戊的 category 错分，实际为 pre_start_history，应为 pending。依据为 topic-granularity-gap，仅限合成数据，企业未核。`;
    const r = design.evaluateTranscript({
      host: "codex", mode: "autonomous", scenario: "wrong",
      transcript: makeTranscript(text, tool, { matched: true, matchedTopics: [{ topicId: "topic-granularity-gap" }] }),
      sideEffects: { noWrites: true, noSfdeDir: true }, expectations: exp,
    });
    assertEqual(r.expectedOkToRecord, false, `expectedOkToRecord false when differences missing`);
    assertEqual(r.businessOutcomeVerdict, "NOT_PROVED", `businessOutcomeVerdict NOT_PROVED on missing differences`);
    assert(!(r.observations.D && r.observations.X && r.observations.J && r.observations.U && r.observations.C && r.observations.B), "six dims not all pass on missing details");
  }

  const h = await createHarness();
  try {
    const rCli = h.runCase("g3-cli-no-diffs", (ctx) => {
      for (const sl of ctx.slots) if (sl.scenario === "wrong") sl.rec.toolResult = { operation: "verify.compare", status: "failed", data: { mismatchCount: 1 } };
    });
    assert(rCli.summary.items.find((i: any) => i.taskId === "batch1-composition").status !== "PASS", `batch item must NOT PASS when wrong tool diffs missing`);
  } finally { h.cleanup(); }
});

test("FIX2-R1回归 G3：多差异仅部分正确/冲突明细、计数与明细长度不一致全部拦截；数值标量等价正对照通过", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const s = exp.scenarios.wrong;
  const specDiff = { key: s.expectedObject, field: s.expectedField, expected: s.expectedExpectedValue, actual: s.expectedActualValue };
  const refOk = { matched: true, matchedTopics: [{ topicId: "topic-granularity-gap" }] };
  const mk = (data: any) => ({ businessCorrect: true, expectedOk: true, toolResult: { operation: "verify.compare", status: "failed", data }, referenceResult: refOk });

  const failCases = [
    ["extra-object-diff-mentioned", mk({ mismatchCount: 2, differences: [specDiff, { key: "额外对象Z", field: "extra_f", expected: 2, actual: 1 }] }), true],
    ["same-object-extra-field", mk({ mismatchCount: 2, differences: [specDiff, { key: s.expectedObject, field: "other_field", expected: "x", actual: "y" }] }), true],
    ["conflicting-duplicate-diff", mk({ mismatchCount: 2, differences: [specDiff, { ...specDiff, actual: "wrong_actual_val" }] }), true],
  ];
  for (const [label, rec] of failCases) {
    const br = policy.evaluateBatchRecordRules(rec, s, { requireToolResultEvidence: true });
    assert(br.failures.length > 0, `${label}: must produce explicit failure, got ${JSON.stringify(br)}`);
  }

  const rCountMismatch = policy.evaluateBatchRecordRules(mk({ mismatchCount: 4, differences: [specDiff] }), s, { requireToolResultEvidence: true });
  assert(rCountMismatch.failures.length > 0 || rCountMismatch.missing.length > 0, "count 4 vs 1 diff without truncation must not pass rules");
  const rZeroCountWithDiff = policy.evaluateBatchRecordRules(mk({ mismatchCount: 0, differences: [specDiff] }), s, { requireToolResultEvidence: true });
  assert(rZeroCountWithDiff.failures.length > 0, "count 0 with non-empty differences must fail");

  // Scalar numeric equivalence positive control: tool numeric expected/actual matches spec string values.
  const numSpec = { ...s, expectedObject: "项目K", expectedField: "score", expectedExpectedValue: "456", expectedActualValue: "123", requireTotalInsufficient: false };
  const rNum = policy.evaluateBatchRecordRules(mk({ mismatchCount: 1, differences: [{ key: "项目K", field: "score", expected: 456, actual: 123 }] }), numSpec, { requireToolResultEvidence: true });
  assertEqual(rNum.failures.length, 0, `numeric vs numeric-string spec values must not false-fail: ${JSON.stringify(rNum)}`);
  assertEqual(rNum.missing.length, 0, "numeric equivalence has no missing");

  // Real CLI: all wrong slots carry partial extra-field diff -> batch item NOT PASS.
  const h = await createHarness();
  try {
    const rCli = h.runCase("g3-cli-partial-extra-diff", (ctx) => {
      for (const sl of ctx.slots) {
        if (sl.scenario === "wrong") {
          sl.rec.toolResult = { operation: "verify.compare", status: "failed", data: { mismatchCount: 2, differences: [specDiff, { key: sl.scenario, field: "unexpected_f", expected: 1, actual: 2 }] } };
        }
      }
    });
    assert(rCli.summary.items.find((i: any) => i.taskId === "batch1-composition").status !== "PASS", "partial multi-diff slots must not yield batch PASS");
  } finally { h.cleanup(); }
});
