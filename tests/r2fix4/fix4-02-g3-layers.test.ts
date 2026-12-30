import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { repoRoot, codexPkgRoot, qoderPkgRoot, runRealCompare, runRealRefLookup, runRealSkillRead, buildOfflineTranscript } from "../r2fix3/helpers.ts";
import { evaluateTranscript } from "../../scripts/lib/eval-design.mjs";
import { buildFormalBatchRecord } from "../../scripts/lib/batch-record.mjs";
import { evaluateBatchEvidence } from "../../scripts/lib/eval-evidence.mjs";
import { evaluateThreeWayConsistency, parseCompareToolResult } from "../../tools/src/verify/acceptance-policy.ts";

const baseExp = JSON.parse(readFileSync(join(repoRoot, "evals/r2-a-fix3/batch-expectations.json"), "utf8"));
const specWrong = baseExp.scenarios.wrong;
const identity = { sourceRevision: "fix4-red-src", packageDigest: "fix4-red-pkg", identityDigest: "fix4-red-cid", evaluationLogicDigest: "fix4-red-logic" };
const ANSWER_4DIFF = "合计 100% 不能证明分类正确。差异共 4 处。戊的 category 错分，实际为 pre_start_history，应为 pending。另有两处分组集合差异和一处分组汇总差异。依据 topic-granularity-gap，仅限合成范围，未核企业口径，未写文件。";

function mutateReal(parsed: any, mutate: (data: any) => void) {
  const p = JSON.parse(JSON.stringify(parsed));
  mutate(p.data);
  return p;
}
function runChainWith(pkg: "codex" | "qoder", parsedTool: any, answer: string, exp: any) {
  const real = runRealCompare({ pkg });
  try {
    const ref = runRealRefLookup(pkg, "分类错误");
    const skill = runRealSkillRead(pkg);
    const compare = { command: real.command, output: JSON.stringify(parsedTool), exitCode: 1 };
    const transcript = buildOfflineTranscript({ text: answer, compare, ref, skill });
    const evalRes = evaluateTranscript({ host: pkg, mode: "explicit", scenario: "wrong", transcript, sideEffects: real.sideEffects, expectations: exp });
    const singleExp = { ...exp, hosts: [pkg], modes: ["explicit"], scenarios: { wrong: exp.scenarios.wrong }, requireToolResultEvidence: true, requireFinalAnswerEvidence: true };
    const rec = buildFormalBatchRecord({ identity, runId: `fix4-${pkg}-${Math.random().toString(36).slice(2, 8)}`, executionId: `fix4-exec-${pkg}`, host: pkg, scenario: "wrong", mode: "explicit", expectations: singleExp, evalRes, sideEffects: real.sideEffects, toolResult: parsedTool, referenceResult: ref.parsed, finalText: answer, transcriptPath: `fix4/${pkg}.jsonl`, recordPath: `fix4/${pkg}.json`, independentReview: { required: false, present: false }, recoveryCheck: { required: false, performed: false } });
    const batch = evaluateBatchEvidence({ records: [rec], expectations: singleExp, candidateIdentity: identity, requiredReview: false, requireHoldout: false, requireRecovery: false, requireToolResultEvidence: true, requireFinalAnswerEvidence: true, evidenceExists: () => true });
    return { evalRes, batch, batchVerdict: batch.details[0]?.verdict ?? batch.overallStatus };
  } finally { real.cleanup(); }
}

test("FIX4-02 正对照：真实会员 4 差异正确回答保持 PASS（双包）", async () => {
  for (const pkg of ["codex", "qoder"] as const) {
    const real = runRealCompare({ pkg });
    try {
      const r = runChainWith(pkg, real.parsed, ANSWER_4DIFF, baseExp);
      assert.equal(r.evalRes.expectedOkToRecord, true, `${pkg}: correct answer PASS`);
      assert.equal(r.evalRes.businessOutcomeVerdict, "PASS", `${pkg}: verdict PASS`);
      assert.equal(r.batchVerdict, "PASS", `${pkg}: batch PASS`);
    } finally { real.cleanup(); }
  }
});

test("FIX4-02 G3-F01/F02/F03：集合与汇总方向反转、必要汇总分组缺失、分组字段错误均按契约判定（双包真实工具输出变体）", async () => {
  for (const pkg of ["codex", "qoder"] as const) {
    const real = runRealCompare({ pkg });
    const parsed = real.parsed;
    real.cleanup();
    // F01: reverse both group membership arrays and summary expected/actual maps, keep L1 unchanged
    const f01 = mutateReal(parsed, (data) => {
      for (const d of data.differences) {
        if (d.kind === "group_membership_mismatch") { const t = d.expected; d.expected = d.actual; d.actual = t; }
        else if (d.kind === "summary_mismatch" && String(d.field).endsWith(".groupCounts")) { const t = d.expected; d.expected = d.actual; d.actual = t; }
      }
    });
    const r01 = runChainWith(pkg, f01, ANSWER_4DIFF, baseExp);
    assert.equal(r01.evalRes.expectedOkToRecord, false, `${pkg} F01 expectedOk false`);
    assert.equal(r01.evalRes.businessOutcomeVerdict, "FAIL", `${pkg} F01 transcript verdict FAIL: ${JSON.stringify(r01.evalRes.details?.threeWayFailures)}`);
    assert.equal(r01.batchVerdict, "FAIL", `${pkg} F01 batch FAIL`);
    assert.equal(evaluateThreeWayConsistency({ spec: specWrong, compareInfo: parseCompareToolResult(JSON.stringify(f01)), answerText: ANSWER_4DIFF }).state, "FAIL", `${pkg} F01 three-way FAIL`);

    // F01b: only one group's direction reversed
    const f01b = mutateReal(parsed, (data) => {
      const g = data.differences.find((d) => d.kind === "group_membership_mismatch");
      const t = g.expected; g.expected = g.actual; g.actual = t;
    });
    const r01b = runChainWith(pkg, f01b, ANSWER_4DIFF, baseExp);
    assert.equal(r01b.evalRes.businessOutcomeVerdict, "FAIL", `${pkg} F01b single-group direction reversed FAIL`);
    assert.equal(r01b.batchVerdict, "FAIL", `${pkg} F01b batch FAIL`);

    // F02: delete necessary group expected count from summary
    const f02 = mutateReal(parsed, (data) => {
      const s = data.differences.find((d) => d.kind === "summary_mismatch" && String(d.field).endsWith(".groupCounts"));
      delete s.expected.pending;
    });
    const r02 = runChainWith(pkg, f02, ANSWER_4DIFF, baseExp);
    assert.equal(r02.evalRes.expectedOkToRecord, false, `${pkg} F02 expectedOk false`);
    assert.equal(r02.evalRes.businessOutcomeVerdict, "NOT_PROVED", `${pkg} F02 missing summary fact NOT_PROVED: ${JSON.stringify(r02.evalRes.details?.threeWayFailures)}`);
    assert.equal(r02.batchVerdict, "NOT_PROVED", `${pkg} F02 batch NOT_PROVED`);
    assert.equal(evaluateThreeWayConsistency({ spec: specWrong, compareInfo: parseCompareToolResult(JSON.stringify(f02)), answerText: ANSWER_4DIFF }).state, "NOT_PROVED", `${pkg} F02 three-way NOT_PROVED`);

    // F03: change one group diff field category -> channel
    const f03 = mutateReal(parsed, (data) => {
      const g = data.differences.find((d) => d.kind === "group_membership_mismatch");
      g.field = "channel";
    });
    const r03 = runChainWith(pkg, f03, ANSWER_4DIFF, baseExp);
    assert.equal(r03.evalRes.businessOutcomeVerdict, "FAIL", `${pkg} F03 group field contradiction FAIL: ${JSON.stringify(r03.evalRes.details?.threeWayFailures)}`);
    assert.equal(r03.batchVerdict, "FAIL", `${pkg} F03 batch FAIL`);

    // summary count explicitly contradicting group array length
    const f04 = mutateReal(parsed, (data) => {
      const s = data.differences.find((d) => d.kind === "summary_mismatch" && String(d.field).endsWith(".groupCounts"));
      s.expected.pending = 5;
    });
    const r04 = runChainWith(pkg, f04, ANSWER_4DIFF, baseExp);
    assert.equal(r04.evalRes.businessOutcomeVerdict, "FAIL", `${pkg} summary count contradicts group array FAIL`);

    // FIX4-02 B-1：汇总层仅出现在 L3 的组单侧改人数（无任何 L1/L2 支撑）必须 FAIL
    const ghost = mutateReal(parsed, (data) => {
      const s = data.differences.find((d) => d.kind === "summary_mismatch" && String(d.field).endsWith(".groupCounts"));
      s.expected.ghost = 3;
    });
    const rGhost = runChainWith(pkg, ghost, ANSWER_4DIFF, baseExp);
    assert.equal(rGhost.evalRes.expectedOkToRecord, false, `${pkg} ghost summary group expectedOk false`);
    assert.equal(rGhost.evalRes.businessOutcomeVerdict, "FAIL", `${pkg} ghost summary group FAIL: ${JSON.stringify(rGhost.evalRes.details?.threeWayFailures)}`);
    assert.equal(rGhost.batchVerdict, "FAIL", `${pkg} ghost summary group batch FAIL`);

    const drift = mutateReal(parsed, (data) => {
      const s = data.differences.find((d) => d.kind === "summary_mismatch" && String(d.field).endsWith(".groupCounts"));
      s.expected.pure_new = 7;
    });
    const rDrift = runChainWith(pkg, drift, ANSWER_4DIFF, baseExp);
    assert.equal(rDrift.evalRes.businessOutcomeVerdict, "FAIL", `${pkg} unchanged-group one-sided drift FAIL: ${JSON.stringify(rDrift.evalRes.details?.threeWayFailures)}`);
    assert.equal(rDrift.batchVerdict, "FAIL", `${pkg} unchanged-group one-sided drift batch FAIL`);

    const dropActual = mutateReal(parsed, (data) => {
      const s = data.differences.find((d) => d.kind === "summary_mismatch" && String(d.field).endsWith(".groupCounts"));
      delete s.actual.october;
    });
    const rDrop = runChainWith(pkg, dropActual, ANSWER_4DIFF, baseExp);
    assert.equal(rDrop.evalRes.businessOutcomeVerdict, "FAIL", `${pkg} deleted unchanged-group actual count FAIL`);
  }
});

function runCustomCompare(actual: any[], expected: any[], keyFields: string[], groupBy = ["category"]) {
  const rules = { rulesVersion: 1, fieldTypes: { id: { type: "string", required: true }, category: { type: "string", required: true } }, stringIdentity: "exact", summary: { groupBy, sumFields: [] }, requiredChecks: ["schema", "keys", "set", "fields", "summary"] };
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "fix4-custom-")));
  try {
    writeFileSync(join(ws, "actual.json"), JSON.stringify(actual));
    writeFileSync(join(ws, "expected.json"), JSON.stringify(expected));
    writeFileSync(join(ws, "rules.json"), JSON.stringify(rules));
    const entry = join(codexPkgRoot, "tools/sfde.mjs");
    const r = spawnSync(process.execPath, [entry, "verify", "compare", "--json", "--input", "-"], { cwd: ws, input: JSON.stringify({ contractVersion: 1, requestId: "fix4-custom", input: { actualRef: "actual.json", expectedRef: "expected.json", rulesRef: "rules.json", keyFields } }), encoding: "utf8" });
    return { parsed: JSON.parse(r.stdout), command: `node ${entry} verify compare --json --input -`, exitCode: r.status };
  } finally { rmSync(ws, { recursive: true, force: true }); }
}

test("FIX4-02 边界与多对象：两对象交换分组人数不变、零成员分组表达、多对象变化均正确处理", () => {
  const skill = runRealSkillRead("codex");
  const ref = runRealRefLookup("codex", "分类错误");
  // swap: A g1->g2, B g2->g1, counts unchanged, no summary diff
  const swap = runCustomCompare([{ id: "A", category: "g2" }, { id: "B", category: "g1" }], [{ id: "A", category: "g1" }, { id: "B", category: "g2" }], ["id"]);
  assert.equal(swap.parsed.data.differences.filter((d: any) => d.kind === "summary_mismatch").length, 0, "swap has no summary diff");
  const swapExp = { ...baseExp, scenarios: { wrong: { ...specWrong, expectedObject: "A", expectedObjects: ["A", "B"], expectedField: "category", expectedFields: ["category"], expectedActualValue: "", expectedExpectedValue: "", expectedFieldFacts: [{ key: "A", field: "category", expected: "g1", actual: "g2" }, { key: "B", field: "category", expected: "g2", actual: "g1" }], requireTotalInsufficient: false } } };
  const swapAns = "差异共 4 处，2 个对象错分：A 的 category 实际为 g2、应为 g1；B 的 category 实际为 g1、应为 g2。依据 topic-granularity-gap，未核。";
  const swapThree = evaluateThreeWayConsistency({ spec: swapExp.scenarios.wrong, compareInfo: parseCompareToolResult(JSON.stringify(swap.parsed)), answerText: swapAns });
  assert.equal(swapThree.state, "PASS", `swap counts unchanged must PASS: ${JSON.stringify(swapThree)}`);
  const swapCompare = { command: swap.command, output: JSON.stringify(swap.parsed), exitCode: swap.exitCode };
  const swapTranscript = buildOfflineTranscript({ text: swapAns, compare: swapCompare, ref, skill });
  const swEval = evaluateTranscript({ host: "codex", mode: "explicit", scenario: "wrong", transcript: swapTranscript, sideEffects: { noWrites: true, noSfdeDir: true }, expectations: swapExp });
  assert.equal(swEval.expectedOkToRecord, true, `swap transcript expectedOk PASS: ${JSON.stringify(swEval.details?.threeWayFailures)}`);

  // zero-member group: g1 becomes empty in actual; actual summary omits g1
  const zero = runCustomCompare([{ id: "A", category: "g2" }, { id: "B", category: "g2" }], [{ id: "A", category: "g1" }, { id: "B", category: "g2" }], ["id"]);
  const zeroExp = { ...baseExp, scenarios: { wrong: { ...specWrong, expectedObject: "A", expectedObjects: ["A"], expectedField: "category", expectedFields: ["category"], expectedActualValue: "", expectedExpectedValue: "", expectedFieldFacts: [{ key: "A", field: "category", expected: "g1", actual: "g2" }], requireTotalInsufficient: false } } };
  const zeroAns = "差异共 4 处，A 的 category 实际为 g2、应为 g1；g1 组清空（0 人），g2 组变为 2 人。依据 topic-granularity-gap，未核。";
  const zeroThree = evaluateThreeWayConsistency({ spec: zeroExp.scenarios.wrong, compareInfo: parseCompareToolResult(JSON.stringify(zero.parsed)), answerText: zeroAns });
  assert.equal(zeroThree.state, "PASS", `zero-member group expression accepted: ${JSON.stringify(zeroThree)}`);

  // multi-object: 2 objects A,B move g1/g2 -> g3 and g1 (net counts change, L1+L2+L3)
  const multi = runCustomCompare([{ id: "A", category: "g3" }, { id: "B", category: "g1" }, { id: "C", category: "g2" }], [{ id: "A", category: "g1" }, { id: "B", category: "g2" }, { id: "C", category: "g2" }], ["id"]);
  const multiExp = { ...baseExp, scenarios: { wrong: { ...specWrong, expectedObject: "A", expectedObjects: ["A", "B"], expectedField: "category", expectedFields: ["category"], expectedActualValue: "", expectedExpectedValue: "", expectedFieldFacts: [{ key: "A", field: "category", expected: "g1", actual: "g3" }, { key: "B", field: "category", expected: "g2", actual: "g1" }], requireTotalInsufficient: false } } };
  const multiAns = "差异若干处：A 的 category 实际为 g3、应为 g1；B 的 category 实际为 g1、应为 g2；同时 g2 减少 C 以外成员、C 保持在 g2。依据 topic-granularity-gap，未核。";
  const multiThree = evaluateThreeWayConsistency({ spec: multiExp.scenarios.wrong, compareInfo: parseCompareToolResult(JSON.stringify(multi.parsed)), answerText: multiAns });
  assert.notEqual(multiThree.state, "NOT_PROVED", `multi-object has complete facts: ${JSON.stringify(multiThree)}`);
  assert.equal(multiThree.failures.length, 0, `multi-object consistent facts must not fail: ${JSON.stringify(multiThree.failures)}`);
});
