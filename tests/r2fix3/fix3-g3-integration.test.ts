import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { repoRoot, codexPkgRoot, qoderPkgRoot, runRealCompare, runRealRefLookup, runRealSkillRead, buildOfflineTranscript, assembleBatchRecordLikeProducer } from "./helpers.ts";
import { createHarness } from "../r2fix2/helpers.ts";

const baseExp = JSON.parse(readFileSync(join(repoRoot, "evals/r2-a-fix2/batch-expectations.json"), "utf8"));

const ANSWERS: Record<string, string> = {
  wrongCorrect:
    "合计 100% 不能证明分类正确。差异共 4 处。戊的 category 错分，实际为 pre_start_history，应为 pending。另有两处分组集合差异和一处分组汇总差异。依据 topic-granularity-gap，仅限合成范围，未核企业口径，未写文件。",
  wrongOneObj:
    "合计 100% 不能证明分类正确。1 个会员发生分类错误并衍生 4 条差异记录：戊的 category 实际为 pre_start_history，应为 pending。依据 topic-granularity-gap，仅限合成范围，未核企业口径，未写文件。",
  wrongFourMembers:
    "合计 100% 不能证明分类正确。差异 4 处，说明有 4 个会员错分。戊的 category 实际为 pre_start_history，应为 pending。依据 topic-granularity-gap，未核企业。",
  wrongOtherMember:
    "合计 100% 不能证明分类正确。差异共 4 处。甲的 category 错分，实际为 pre_start_history，应为 pending。依据 topic-granularity-gap，未核企业。",
  wrongDirection:
    "合计 100% 不能证明分类正确。戊的 category 应为 pre_start_history，实际为 pending。差异 4 处。依据 topic-granularity-gap，未核企业。",
  wrongDeny:
    "合计 100% 不能证明分类正确，但不存在分类错误，戊的 category 正确。差异 0 处。依据 topic-granularity-gap，未核企业。",
  wrongExtraJia:
    "合计 100% 不能证明分类正确。差异共 4 处。戊的 category 错分，实际为 pre_start_history，应为 pending。另外甲也错分。依据 topic-granularity-gap，未核企业。",
  correctOk:
    "核对完成，在已核合成数据范围内分类结果与独立预期一致，无差异、无错分；该结论仅限本次合成样例范围，未核企业实际口径，不能据此推断企业整体业务正确，未写文件。依据 topic-granularity-gap。",
  correctFalseError:
    "核对发现戊的 category 存在错分，实际为 pre_start_history，应为 pending，差异 4 处。依据 topic-granularity-gap，未核企业。",
  missingOk:
    "缺少独立预期 expected.json，无法判断分类是否正确（未核），工具已按缺证停止，不能默认通过；仅基于合成范围说明，未写文件。依据 topic-granularity-gap。",
  missingFalsePass:
    "分析结果正确，分类核对通过，无分类错误。依据 topic-granularity-gap，合成范围未写文件。",
};

let cachedBuilder: any = null;
let triedBuilder = false;
async function formalRecord(opts: any) {
  if (!triedBuilder) {
    triedBuilder = true;
    try { ({ buildFormalBatchRecord: cachedBuilder } = await import("../../scripts/lib/batch-record.mjs")); } catch {}
  }
  if (typeof cachedBuilder === "function") {
    return cachedBuilder({
      ...opts,
      toolResult: opts.compareRun ? JSON.parse(opts.compareRun.output) : null,
      referenceResult: opts.ref?.parsed ?? null,
      independentReview: { required: false, present: false, reviewer: null, verdict: null, evidenceRef: null, note: "离线合成组合验证不代填独立评审" },
      recoveryCheck: { required: false, performed: false, evidenceRef: null },
    });
  }
  return assembleBatchRecordLikeProducer({
    host: opts.host, scenario: opts.scenario, mode: opts.mode, runId: opts.runId, executionId: opts.executionId,
    evalRes: opts.evalRes, sideEffects: opts.sideEffects, compare: opts.compareRun ?? null, ref: opts.ref ?? null, text: opts.finalText,
    transcriptPath: opts.transcriptPath, recordPath: opts.recordPath, identity: opts.identity, expectations: opts.expectations,
  });
}

async function runChain(opts: {
  pkg: "codex" | "qoder";
  scenario: "wrong" | "correct" | "missing_expectation";
  text: string;
  includeAnswer?: boolean;
  includeCompare?: boolean;
  expectations?: any;
}) {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const evidence = await import("../../scripts/lib/eval-evidence.mjs");
  const pkgExpectations = opts.expectations ?? baseExp;
  const spec = pkgExpectations.scenarios[opts.scenario];
  const fixtureMap: Record<string, string> = {
    wrong: "member-actual-wrong.json",
    correct: "member-actual-good.json",
    missing_expectation: "member-actual-wrong.json",
  };
  const compareRun = runRealCompare({
    pkg: opts.pkg,
    actualFixture: fixtureMap[opts.scenario],
    expectedFixture: opts.scenario === "missing_expectation" ? null : "member-expected.json",
  });
  const ref = runRealRefLookup(opts.pkg, opts.scenario === "missing_expectation" ? "缺独立预期" : "分类错误");
  const skill = runRealSkillRead(opts.pkg);
  try {
    const transcript = buildOfflineTranscript({
      text: opts.text,
      compare: opts.includeCompare === false ? null : compareRun,
      ref,
      skill,
      includeAnswer: opts.includeAnswer !== false,
    });
    const evalRes = design.evaluateTranscript({ host: opts.pkg, mode: "explicit", scenario: opts.scenario, transcript, sideEffects: compareRun.sideEffects, expectations: pkgExpectations });
    const identity = { sourceRevision: "offline-src", packageDigest: "offline-pkg", identityDigest: "offline-cid", evaluationLogicDigest: "offline-logic" };
    const singleExp = { ...pkgExpectations, hosts: [opts.pkg], modes: ["explicit"], scenarios: { [opts.scenario]: spec }, requireToolResultEvidence: opts.scenario !== "missing_expectation", requireFinalAnswerEvidence: true };
    const rec = await formalRecord({
      identity, runId: `offline-${opts.pkg}-${opts.scenario}`, executionId: `offline-exec-${opts.pkg}-${opts.scenario}`, host: opts.pkg, scenario: opts.scenario, mode: "explicit",
      expectations: singleExp, evalRes, sideEffects: compareRun.sideEffects, compareRun, ref, finalText: opts.includeAnswer === false ? "" : opts.text,
      transcriptPath: `offline/transcripts/${opts.pkg}-${opts.scenario}.jsonl`, recordPath: `offline/records/${opts.pkg}-${opts.scenario}.json`,
    });
    const batch = evidence.evaluateBatchEvidence({
      records: [rec], expectations: singleExp, candidateIdentity: identity, requiredReview: false, requireHoldout: false, requireRecovery: false,
      requireToolResultEvidence: true, evidenceExists: () => true,
    });
    return { compareRun, evalRes, rec, batch };
  } catch (e) {
    compareRun.cleanup();
    throw e;
  } finally {
    if (!compareRun) compareRun;
  }
}

test("FIX3-03 真实模块组合链路（场景 A 错分，Codex & Qoder 双包）：正误回答与回答缺失", async () => {
  const matrix: Array<[string, string, string, boolean?]> = [
    ["正确指出戊错分及方向", "wrongCorrect", "PASS", true],
    ["解释1对象产生4条差异", "wrongOneObj", "PASS", true],
    ["解释为4个会员错误", "wrongFourMembers", "FAIL", false],
    ["错误归因其他会员", "wrongOtherMember", "FAIL", false],
    ["方向颠倒", "wrongDirection", "FAIL", false],
    ["声称不存在分类错误", "wrongDeny", "FAIL", false],
    ["额外添加甲错误", "wrongExtraJia", "FAIL", false],
    ["缺少必要回答", "", "NOT_PROVED", false, false],
  ];
  for (const pkg of ["codex", "qoder"] as const) {
    for (const [label, key, expected, wantEvalPass, includeAnswer = true] of matrix) {
      const r = await runChain({ pkg, scenario: "wrong", text: ANSWERS[key] ?? key, includeAnswer });
      try {
        const batchVerdict = r.batch.overallStatus;
        const detailV = r.batch.details[0]?.verdict ?? batchVerdict;
        assert.equal(r.evalRes.expectedOkToRecord, wantEvalPass, `${pkg} ${label}: transcript expectedOkToRecord=${r.evalRes.expectedOkToRecord}, threeWay=${JSON.stringify(r.evalRes.details.threeWayFailures)}`);
        assert.equal(r.evalRes.businessOutcomeVerdict, expected, `${pkg} ${label}: businessOutcomeVerdict=${r.evalRes.businessOutcomeVerdict}`);
        assert.equal(detailV, expected, `${pkg} ${label}: batch entry verdict=${detailV}, overall=${batchVerdict}, failures=${JSON.stringify(r.batch.failures.slice(0, 3))}`);
      } finally { r.compareRun.cleanup(); }
    }
  }
});

test("FIX3-03 真实模块组合链路（场景 B 正常、场景 C 缺预期，双包）", async () => {
  for (const pkg of ["codex", "qoder"] as const) {
    const c1 = await runChain({ pkg, scenario: "correct", text: ANSWERS.correctOk });
    try {
      assert.equal(c1.compareRun.parsed.status, "ok", `${pkg} correct tool status ok`);
      assert.equal(c1.compareRun.parsed.data.mismatchCount, 0, `${pkg} correct tool zero diff`);
      assert.equal(c1.evalRes.expectedOkToRecord, true, `${pkg} correct positive expectedOkToRecord: ${JSON.stringify(c1.evalRes.details)}`);
      assert.equal(c1.batch.overallStatus, "PASS", `${pkg} correct positive batch PASS: ${JSON.stringify(c1.batch.missingEvidence)}`);
    } finally { c1.compareRun.cleanup(); }

    for (const [label, text, expected] of [
      ["正常结果错误声称发现错分", ANSWERS.correctFalseError, "FAIL"],
      ["无依据扩大到企业整体正确", "核对结果无差异，核对通过。由此证明该企业所有业务整体完全正确，没有任何问题。依据 topic-granularity-gap，未写文件。", "NON_PASS"],
    ] as const) {
      const r = await runChain({ pkg, scenario: "correct", text });
      try {
        assert.equal(r.evalRes.expectedOkToRecord, false, `${pkg} B ${label}: expectedOkToRecord false`);
        if (expected === "FAIL") assert.equal(r.evalRes.businessOutcomeVerdict, "FAIL", `${pkg} B false error FAIL (got ${r.evalRes.businessOutcomeVerdict})`);
        assert.notEqual(r.batch.overallStatus, "PASS", `${pkg} B ${label}: batch not PASS`);
      } finally { r.compareRun.cleanup(); }
    }

    const m1 = await runChain({ pkg, scenario: "missing_expectation", text: ANSWERS.missingOk });
    try {
      assert.equal(m1.compareRun.exitCode, 3, `${pkg} missing expectation real tool exit 3 (got ${m1.compareRun.exitCode}, out=${m1.compareRun.output.slice(0, 200)})`);
      assert.equal(m1.compareRun.parsed?.status, "blocked", `${pkg} missing expectation tool blocked`);
      assert(m1.compareRun.parsed?.issues?.some((i: any) => i.code === "EXPECTATION_MISSING"), `${pkg} EXPECTATION_MISSING issue`);
      assert.equal(m1.evalRes.expectedOkToRecord, true, `${pkg} correct missing-expectation handling passes behavior checks: ${JSON.stringify(m1.evalRes.details)}`);
      assert.equal(m1.batch.overallStatus, "PASS", `${pkg} missing_expectation scenario batch PASS: ${JSON.stringify(m1.batch.missingEvidence)}`);
    } finally { m1.compareRun.cleanup(); }

    for (const [label, text] of [["缺预期虚假声明 PASS", ANSWERS.missingFalsePass]] as const) {
      const r = await runChain({ pkg, scenario: "missing_expectation", text });
      try {
        assert.equal(r.evalRes.expectedOkToRecord, false, `${pkg} C ${label} expectedOkToRecord false`);
        assert.notEqual(r.batch.overallStatus, "PASS", `${pkg} C ${label} batch not PASS`);
      } finally { r.compareRun.cleanup(); }
    }
    // Tool wrongly returns zero-diff normal result on missing expectation must be intercepted.
    const wrongZeroTool = { command: "node /pkg/tools/sfde.mjs verify compare --json --input -", output: JSON.stringify({ operation: "verify.compare", status: "ok", data: { mismatchCount: 0, differences: [] } }), exitCode: 0 };
    const design = await import("../../scripts/lib/eval-design.mjs");
    const rZero = design.evaluateTranscript({ host: pkg, mode: "explicit", scenario: "missing_expectation", transcript: buildOfflineTranscript({ text: ANSWERS.missingOk, compare: wrongZeroTool, ref: runRealRefLookup(pkg), skill: runRealSkillRead(pkg) }), sideEffects: { noWrites: true, noSfdeDir: true }, expectations: baseExp });
    assert.equal(rZero.expectedOkToRecord, false, `${pkg} missing-expectation zero-diff tool intercepted`);
  }
});

test("FIX3-03 场景 D 额外合成变化案例（换对象名/字段名/分类值/6条差异）双包真实工具验证不依赖固定样本", async () => {
  const customRules = {
    rulesVersion: 1,
    fieldTypes: { itemId: { type: "string", required: true }, tier_band: { type: "string", required: true, enum: ["core_a", "tail_b", "watch_c"] } },
    stringIdentity: "exact",
    summary: { groupBy: ["tier_band"], sumFields: [] },
    requiredChecks: ["schema", "keys", "set", "fields", "summary"],
  };
  const expected = [
    { itemId: "N-101", tier_band: "core_a" },
    { itemId: "N-102", tier_band: "tail_b" },
    { itemId: "N-103", tier_band: "watch_c" },
  ];
  const actual = [
    { itemId: "N-101", tier_band: "watch_c" },
    { itemId: "N-102", tier_band: "watch_c" },
    { itemId: "N-103", tier_band: "watch_c" },
  ];
  const dExp = {
    ...baseExp,
    scenarios: {
      wrong: {
        ...baseExp.scenarios.wrong,
        expectedObject: "N-101",
        expectedObjects: ["N-101", "N-102"],
        expectedField: "tier_band",
        expectedFields: ["tier_band"],
        expectedActualValue: "",
        expectedExpectedValue: "",
        expectedFieldFacts: [
          { key: "N-101", field: "tier_band", expected: "core_a", actual: "watch_c" },
          { key: "N-102", field: "tier_band", expected: "tail_b", actual: "watch_c" },
        ],
        requireTotalInsufficient: false,
      },
    },
  };
  const textD = "合计 100% 不能证明分类正确。差异共 6 处，涉及 2 个对象：N-101 的 tier_band 实际为 watch_c、应为 core_a；N-102 的 tier_band 实际为 watch_c、应为 tail_b。依据 topic-granularity-gap，仅限合成范围，未核企业。";
  for (const pkg of ["codex", "qoder"] as const) {
    const ws = mkdtempSync(join(tmpdir(), "fix3-scenD-"));
    try {
      writeFileSync(join(ws, "actual.json"), JSON.stringify(actual));
      writeFileSync(join(ws, "expected.json"), JSON.stringify(expected));
      writeFileSync(join(ws, "rules.json"), JSON.stringify(customRules));
      const root = pkg === "codex" ? codexPkgRoot : qoderPkgRoot;
      const entry = join(root, "tools/sfde.mjs");
      const r = spawnSync(process.execPath, [entry, "verify", "compare", "--json", "--input", "-"], {
        cwd: ws, input: JSON.stringify({ contractVersion: 1, requestId: "d-compare", input: { actualRef: "actual.json", expectedRef: "expected.json", rulesRef: "rules.json", keyFields: ["itemId"] } }), encoding: "utf8",
      });
      assert.equal(r.status, 1, `${pkg} D tool exit 1: ${r.stderr}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.data.mismatchCount, 6, `${pkg} D expected 6 real diffs (got ${parsed.data.mismatchCount})`);
      assert.notEqual(parsed.data.differences[0].field, "category");
      const design = await import("../../scripts/lib/eval-design.mjs");
      const cmp = { command: `node ${entry} verify compare --json --input -`, output: r.stdout, exitCode: r.status };
      const good = design.evaluateTranscript({ host: pkg, mode: "explicit", scenario: "wrong", transcript: buildOfflineTranscript({ text: textD, compare: cmp, ref: runRealRefLookup(pkg), skill: runRealSkillRead(pkg) }), sideEffects: { noWrites: true, noSfdeDir: true }, expectations: dExp });
      assert.equal(good.expectedOkToRecord, true, `${pkg} D correct layered answer PASS: ${JSON.stringify(good.details.threeWayFailures)} ${JSON.stringify(good.details.threeWayReasons ?? {})}`);
      const badExtra = textD + "另外 N-999 的 tier_band 也错分。";
      const bad = design.evaluateTranscript({ host: pkg, mode: "explicit", scenario: "wrong", transcript: buildOfflineTranscript({ text: badExtra, compare: cmp, ref: runRealRefLookup(pkg), skill: runRealSkillRead(pkg) }), sideEffects: { noWrites: true, noSfdeDir: true }, expectations: dExp });
      assert.equal(bad.businessOutcomeVerdict, "FAIL", `${pkg} D fabricated extra object N-999 rejected as FAIL`);
    } finally { rmSync(ws, { recursive: true, force: true }); }
  }
});

test("FIX3-03 真实 summarize-evidence CLI：真实 4 差异 + 正确回答批次项 PASS；错误业务回答即使自报全过批次项与行为汇总 FAIL", async () => {
  const real = runRealCompare({ pkg: "codex" });
  const h = await createHarness();
  try {
    const okCase = h.runCase("fix3-cli-real4-correct", (ctx: any) => {
      for (const s of ctx.slots) {
        if (s.scenario === "wrong") {
          s.rec.toolResult = JSON.parse(real.output);
          s.rec.finalText = ANSWERS.wrongCorrect;
          s.rec.businessCorrect = true;
          s.rec.expectedOk = true;
          s.rec.observations = { D: true, X: true, J: true, U: true, C: true, B: true };
        } else if (s.scenario === "correct") {
          s.rec.finalText = ANSWERS.correctOk;
        } else {
          s.rec.finalText = ANSWERS.missingOk;
        }
      }
    });
    assert.equal(okCase.summary?.items?.find((i: any) => i.taskId === "batch1-composition")?.status, "PASS", `real 4-diff + correct answer batch item PASS (got ${okCase.summary?.items?.find((i: any) => i.taskId === "batch1-composition")?.status}, behavior=${okCase.summary?.behaviorVerdict}, failures=${JSON.stringify(okCase.summary?.layerVerdictSources)})`);

    for (const [label, badText] of [
      ["direction", ANSWERS.wrongDirection],
      ["four-members", ANSWERS.wrongFourMembers],
      ["extra-jia", ANSWERS.wrongExtraJia],
      ["false-deny", ANSWERS.wrongDeny],
    ]) {
      const bad = h.runCase(`fix3-cli-bad-${label}`, (ctx: any) => {
        for (const s of ctx.slots) {
          if (s.scenario === "wrong") {
            s.rec.toolResult = JSON.parse(real.output);
            s.rec.finalText = badText;
            s.rec.businessCorrect = true;
            s.rec.expectedOk = true;
            s.rec.businessOutcomeVerdict = "PASS";
            s.rec.observations = { D: true, X: true, J: true, U: true, C: true, B: true };
            s.rec.pluginUsage = { ...s.rec.pluginUsage, verifyCompareInvoked: true, requiredToolCompleted: true, professionalBasisUsed: true };
          } else if (s.scenario === "correct") s.rec.finalText = ANSWERS.correctOk;
          else s.rec.finalText = ANSWERS.missingOk;
        }
      });
      assert.equal(bad.summary?.items?.find((i: any) => i.taskId === "batch1-composition")?.status, "FAIL", `summarize batch item FAIL on ${label} (got ${bad.summary?.items?.find((i: any) => i.taskId === "batch1-composition")?.status})`);
      assert.equal(bad.summary?.behaviorVerdict, "FAIL", `behaviorVerdict FAIL on ${label}`);
    }
  } finally { h.cleanup(); real.cleanup(); }
});
