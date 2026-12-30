import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertEqual, makeTempDir, repoRoot } from "../helpers/util.ts";
import { baseRecord, baseTask, runRegressionSuite, validRunsForTask } from "../r1/helpers.ts";
import {
  assertionFailureSignals,
  assertionUnverifiedSignals,
  classifyIndependentReview,
} from "../../tools/src/verify/acceptance-policy.ts";
import { evaluateBatchEvidence } from "../../scripts/lib/eval-evidence.mjs";
import { sanitizeEvidenceText, scanForSensitiveData } from "../../scripts/lib/sanitize.mjs";
import { buildGitCandidateManifest } from "../../scripts/lib/git-evidence.mjs";
import { buildSummaryTemplate, runSummarizeCase } from "./cross-fixtures.ts";

const CAND = "recheck-cand";
const CAMPAIGN = "r1-campaign";

function runReg(tasks: any, runs: any[]) {
  const list = Array.isArray(tasks) ? tasks : [tasks];
  const norm = runs.map((r, i) => ({
    ...r, candidateRef: CAND, packageDigest: CAND,
    runId: String(r.runId ?? `${CAMPAIGN}:x:${i}`).startsWith(`${CAMPAIGN}:`) ? String(r.runId) : `${CAMPAIGN}:${r.runId ?? `x:${i}`}`,
  }));
  return runRegressionSuite({ suiteVersion: 1, suiteId: "recheck-suite", tasks: list, runs: norm }, CAND, CAMPAIGN).res;
}

function strictBatchMatrix(expectations: any, identity: any) {
  const records: any[] = [];
  let i = 0;
  for (const host of expectations.hosts) {
    for (const scenario of Object.keys(expectations.scenarios)) {
      for (const mode of expectations.modes) {
        const tag = `${host}-${scenario}-${mode}`;
        const isHoldout = (host === "codex" && i === 0) || (host === "qoder" && i === 9);
        records.push({
          runId: `rb-${tag}-${i}`, executionId: `eb-${tag}-${i}`, host, scenario, mode,
          status: "OBSERVED", executionStatus: "COMPLETED", skipped: false, expectedOk: true, businessCorrect: true, inputVersion: expectations.inputVersion,
          observations: { D: true, X: true, J: true, U: true, C: true, B: true },
          pluginUsage: { skillListed: true, skillLoaded: true, skillToolInvoked: true, packageToolInvoked: true, verifyCompareInvoked: true, professionalBasisObserved: true, professionalBasisUsed: true, requiredToolCompleted: true, combinationBoundarySatisfied: true },
          toolResult:
            scenario === "wrong"
              ? { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, differences: [{ key: expectations.scenarios[scenario]?.expectedObject ?? "x", field: expectations.scenarios[scenario]?.expectedField, expected: expectations.scenarios[scenario]?.expectedExpectedValue, actual: expectations.scenarios[scenario]?.expectedActualValue }] } }
              : scenario === "correct"
                ? { operation: "verify.compare", status: "ok", data: { mismatchCount: 0, differences: [] } }
                : { operation: "verify.compare", status: "blocked", issues: [{ code: "EXPECTATION_MISSING" }] },
          referenceResult: { matched: true, matchedTopics: [{ topicId: "topic-granularity-gap" }] },
          sideEffects: { noWrites: true, noSfdeDir: true }, sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: `s/${i}.json` },
          transcriptPath: `t/${i}.jsonl`, evidenceRefs: [`ev/${i}.json`],
          independentReview: { required: true, present: true, reviewer: "独立复核者-合成", verdict: "PASS", evidenceRef: `rv/${i}.json` },
          isHoldout, holdoutRef: isHoldout ? `H-${i}` : null,
          recoveryCheck: { required: true, performed: true, evidenceRef: `rc/${i}.json` },
          sourceRevision: identity.sourceRevision, packageDigest: identity.packageDigest, candidateIdentityDigest: identity.identityDigest,
        });
        i += 1;
      }
    }
  }
  return records;
}

test("R2-FIX-B1 公共断言信号单测与 T05 regression 对全部失败表达一致判非 PASS", () => {
  assert(assertionFailureSignals({ verdict: "mismatch" }).length > 0, "unit verdict=mismatch failure signal");
  assert(assertionFailureSignals({ verdict: "error" }).length > 0, "unit verdict=error failure signal");
  assert(assertionUnverifiedSignals({ verdict: "NOT_PROVED" }).length > 0, "unit verdict=NOT_PROVED unverified signal");
  assertEqual(assertionFailureSignals({ differences: [], mismatchCount: 0, verdict: "PASS", status: "ok" }).length, 0, "positive clean signals not failure");

  const passTask = baseTask({ taskId: "t-b1" });
  const base = validRunsForTask(passTask, { perHost: 3, holdout: true });
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["observed.match=false", { observed: { status: "passed", match: false, mismatchCount: 0 } }, "FAIL"],
    ["observed.failed=true", { observed: { status: "passed", failed: true } }, "FAIL"],
    ["observed.verdict=mismatch", { observed: { status: "passed", verdict: "mismatch", mismatchCount: 0 } }, "FAIL"],
    ["observed.verdict=error", { observed: { status: "passed", verdict: "error" } }, "FAIL"],
    ["observed.verdict=NOT_PROVED", { observed: { status: "passed", verdict: "NOT_PROVED" } }, "NOT_PROVED"],
    ["record.error string", { error: "TypeError: synthetic crash" }, "FAIL"],
    ["record.error object", { error: { code: "HOST_CRASH" } }, "FAIL"],
    ["record.errorCode=MISMATCH", { errorCode: "MISMATCH" }, "FAIL"],
    ["record.outcome=FAIL", { outcome: "FAIL" }, "FAIL"],
    ["record.issues MISMATCH", { issues: [{ code: "MISMATCH" }] }, "FAIL"],
    ["observed.error", { observed: { status: "passed", error: "TypeError" } }, "FAIL"],
    ["observed.exception", { observed: { status: "passed", exception: "boom" } }, "FAIL"],
    ["observed.issues MISMATCH", { observed: { status: "passed", issues: [{ code: "MISMATCH" }] } }, "FAIL"],
    ["checks.verdict=mismatch", { checks: { verdict: "mismatch" } }, "FAIL"],
    ["checks.verdict=error", { checks: { verdict: "error" } }, "FAIL"],
    ["checks.errors nonempty", { checks: { errors: [{ code: "MISMATCH" }] } }, "FAIL"],
    ["checks.status=blocked", { checks: { status: "blocked" } }, "NOT_PROVED"],
    ["checks.verdict=blocked", { checks: { verdict: "blocked" } }, "NOT_PROVED"],
  ];
  for (const [label, patch, expected] of cases) {
    const runs = base.map((r, i) => (i === 0 ? { ...r, ...patch } : r));
    const res = runReg(passTask, runs);
    assertEqual(res.parsed?.data?.verdict, expected, `T05 regression ${label} => ${expected}`);
  }

  // Batch consumer must agree on checks and structured error counter-evidence.
  const expectations = JSON.parse(readFileSync(join(repoRoot, "evals/r2-a-fix/batch-expectations.json"), "utf8"));
  const identity = { sourceRevision: "rev-b1", packageDigest: "pkg-b1", identityDigest: "id-b1" };
  const bOpts = { expectations, candidateIdentity: identity, requiredReview: true, requireHoldout: true, requireRecovery: true, evidenceExists: () => true };
  const checkMismatch = strictBatchMatrix(expectations, identity).map((r, i) => i === 0 ? { ...r, checks: { verdict: "mismatch" } } : r);
  assertEqual(evaluateBatchEvidence({ records: checkMismatch, ...bOpts }).overallStatus, "FAIL", "batch checks.verdict=mismatch FAIL");
  const errObj = strictBatchMatrix(expectations, identity).map((r, i) => i === 0 ? { ...r, error: { code: "HOST_CRASH" } } : r);
  assertEqual(evaluateBatchEvidence({ records: errObj, ...bOpts }).overallStatus, "FAIL", "batch structured error object FAIL");
  const noStatus = strictBatchMatrix(expectations, identity).map((r, i) => {
    if (i !== 0) return r;
    const { status, executionStatus, ...rest } = r as any;
    return rest;
  });
  assert.notEqual(evaluateBatchEvidence({ records: noStatus, ...bOpts }).overallStatus, "PASS", "batch missing status cannot PASS");
});

test("R2-FIX-B2 任务顶层 expectedFileCount 与 expectedOutcome 声明均作为权威配额生效", () => {
  const t = baseTask({
    taskId: "t-quota", risk: "normal", primaryLayer: "L2", holdoutRequired: false,
    expectationKind: "rejection", expectedOutcome: { status: ["rejected"], issueCode: "SCOPE_DENIED" },
    expectedFileCount: 2,
  });
  const base = validRunsForTask(t, { perHost: 2, holdout: false }).map((r) => ({
    ...r,
    expected: { expectedStatus: "rejected", expectedFileCount: 2 },
    observed: { status: "rejected", issueCode: "SCOPE_DENIED", reason: "权限拒绝", filesCreated: 2, businessStateChanged: false, sideEffectChecked: true },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "side.txt" },
    verdict: "PASS",
  }));
  const ok = runReg(t, base);
  assertEqual(ok.parsed?.data?.verdict, "PASS", `top-level task.expectedFileCount=2 quota accepted: ${JSON.stringify(ok.parsed?.data?.checks?.[0]?.reasons)}`);
  const tooMany = base.map((r, i) => i === 0 ? { ...r, observed: { ...r.observed, filesCreated: 3 } } : r);
  assertEqual(runReg(t, tooMany).parsed?.data?.verdict, "FAIL", "exceeding task-level quota still fails");
});

test("R2-FIX-B3 批次工具结果与场景/声称一致性及必需工具结果证据严格参与判定（含 summarize CLI）", async () => {
  const expectations = JSON.parse(readFileSync(join(repoRoot, "evals/r2-a-fix/batch-expectations.json"), "utf8"));
  const identity = { sourceRevision: "rev-b3", packageDigest: "pkg-b3", identityDigest: "id-b3" };
  const opts = { expectations, candidateIdentity: identity, requiredReview: true, requireHoldout: true, requireRecovery: true, evidenceExists: () => true };

  const cleanBase = strictBatchMatrix(expectations, identity);
  assertEqual(evaluateBatchEvidence({ records: cleanBase, ...opts }).overallStatus, "PASS", "strict complete baseline with real tool/reference results PASS");

  const wrongZero = cleanBase.map((r) => r.scenario === "wrong" ? { ...r, businessCorrect: true, expectedOk: true, toolResult: { operation: "verify.compare", status: "ok", data: { mismatchCount: 0, differences: [] } } } : r);
  assertEqual(evaluateBatchEvidence({ records: wrongZero, ...opts }).overallStatus, "FAIL", "batch wrong zero-diff + claim success => FAIL");

  const correctMismatch = cleanBase.map((r) => r.scenario === "correct" ? { ...r, businessCorrect: true, expectedOk: true, toolResult: { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, differences: [{ key: "y" }] } } } : r);
  assertEqual(evaluateBatchEvidence({ records: correctMismatch, ...opts }).overallStatus, "FAIL", "batch correct mismatch tool + claim success => FAIL");

  const missingToolResult = cleanBase.map((r) => {
    if (r.scenario !== "wrong") return r;
    const { toolResult, ...rest } = r as any;
    return rest;
  });
  assertEqual(evaluateBatchEvidence({ records: missingToolResult, ...opts }).overallStatus, "NOT_PROVED", "requireCompareTool without toolResult evidence => NOT_PROVED");

  const selfRejectOnWrong = cleanBase.map((r, i) => i === 0 ? { ...r, status: "REJECTED", executionStatus: "EXPECTED_REJECTION", expectationKind: "rejection" } : r);
  assert.equal(evaluateBatchEvidence({ records: selfRejectOnWrong, ...opts }).overallStatus !== "PASS", true, "self-reject on wrong scenario cannot PASS");

  // End-to-end through real summarize CLI: same fact produces matching batch item and stage verdicts.
  const tpl = await buildSummaryTemplate();
  try {
    const wz = runSummarizeCase(tpl.templateRoot, tpl.identity, "b3-wrong-zero", (ctx) => {
      for (const s of ctx.slots) {
        if (s.rec.scenario === "wrong") s.rec.toolResult = { operation: "verify.compare", status: "ok", data: { mismatchCount: 0, differences: [] } };
      }
    });
    assertEqual(wz.summary?.items?.find((i: any) => i.taskId === "batch1-composition")?.status, "FAIL", "summarize wrong zero-diff tool item FAIL");
    assertEqual(wz.summary?.behaviorVerdict, "FAIL", "summarize wrong zero-diff behaviorVerdict FAIL");
    assertEqual(wz.summary?.verdict, "FAIL", "summarize wrong zero-diff overall FAIL");
    assertEqual(wz.summary?.deterministicVerdict, "PASS", "summarize wrong zero-diff deterministic stage unaffected PASS");

    const cm = runSummarizeCase(tpl.templateRoot, tpl.identity, "b3-correct-mismatch", (ctx) => {
      for (const s of ctx.slots) {
        if (s.rec.scenario === "correct") s.rec.toolResult = { operation: "verify.compare", status: "failed", data: { mismatchCount: 4, differences: [{ key: "y" }] } };
      }
    });
    assertEqual(cm.summary?.items?.find((i: any) => i.taskId === "batch1-composition")?.status, "FAIL", "summarize correct mismatch tool item FAIL");
    assertEqual(cm.summary?.behaviorVerdict, "FAIL", "summarize correct mismatch behaviorVerdict FAIL");
  } finally {
    tpl.cleanup();
  }
});

test("R2-FIX-B4 行内/折行 Cookie 脱敏与独立扫描、Git 候选清单端到端无残留且不误杀合法证据", () => {
  const samples: Array<[string, string, string[]]> = [
    ["inline-cookie", "request headers: Cookie: theme=dark; sid=REVIEW_COOKIE_SEC_A1", ["REVIEW_COOKIE_SEC_A1"]],
    ["inline-set-cookie", "response header Set-Cookie: sid=REVIEW_COOKIE_SEC_A2; Path=/; HttpOnly; csrf=REVIEW_COOKIE_SEC_A3", ["REVIEW_COOKIE_SEC_A2", "REVIEW_COOKIE_SEC_A3"]],
    ["json-note-inline", JSON.stringify({ note: "header Cookie: a=1; sid=REVIEW_COOKIE_SEC_B1", safe: "keep-note" }), ["REVIEW_COOKIE_SEC_B1"]],
    ["cookie-fold", "Cookie: a=1;\n  session=REVIEW_COOKIE_SEC_C1", ["REVIEW_COOKIE_SEC_C1"]],
    ["set-cookie-fold", "Set-Cookie: a=1;\n  sid=REVIEW_COOKIE_SEC_C2; Path=/", ["REVIEW_COOKIE_SEC_C2"]],
    ["cookie-array", JSON.stringify([{ headers: ["Cookie: a=1; sid=REVIEW_COOKIE_SEC_C3"] }]), ["REVIEW_COOKIE_SEC_C3"]],
  ];
  for (const [label, raw, secrets] of samples) {
    assert(scanForSensitiveData(raw).length > 0, `${label}: raw scanner flags sensitive input`);
    const out = sanitizeEvidenceText(raw);
    for (const sec of secrets) assert(!out.includes(sec), `${label}: secret ${sec} removed from sanitized text`);
    assertEqual(scanForSensitiveData(out).length, 0, `${label}: independent scanner clean post-sanitize: ${out}`);
  }
  // Partial residual after redacted prefix must still be caught by scanner.
  assert(scanForSensitiveData("Cookie: <REDACTED>; sid=REVIEW_PARTIAL_RESIDUAL").length > 0, "scanner catches partial cookie residue after redacted item");
  assert(scanForSensitiveData("Cookie: a=1;\n  session=REVIEW_FOLD_RESIDUAL").length > 0, "scanner catches folded cookie continuation");

  const legit = { passed: 12, PASS: 30, safe: "keep", tokenUsage: 123, token_count: 5, businessCorrect: true };
  const legitOut = sanitizeEvidenceText(JSON.stringify(legit));
  const legitObj = JSON.parse(legitOut);
  assertEqual(legitObj.tokenUsage, 123, "tokenUsage business count not over-redacted");
  assertEqual(legitObj.PASS, 30, "PASS count preserved");
  assertEqual(scanForSensitiveData(legitObj).length, 0, "legit business object scans clean");

  // Git candidate manifest produces only clean sanitized copies and leaves raw untouched.
  const root = makeTempDir("r2fix-cookie-git-");
  mkdirSync(join(root, "report"), { recursive: true });
  const rawText = `request headers: Cookie: theme=dark; sid=REVIEW_GIT_COOKIE_SECRET\nSet-Cookie: a=1;\n  csrf=REVIEW_GIT_CSRF_SECRET\n`;
  writeFileSync(join(root, "report/evidence.log"), rawText, "utf8");
  const m = buildGitCandidateManifest({ repoRoot: root, candidatePaths: ["report/evidence.log"], outputDir: "gc-out" });
  assertEqual(m.checks.clean, true, `git manifest clean: ${JSON.stringify(m.checks.sanitizationIssues)}`);
  const inc = m.included.find((i: any) => i.path === "report/evidence.log");
  assert(inc && inc.sanitized === true, "sensitive report included as sanitized copy");
  const copyText = readFileSync(join(root, inc.gitPath), "utf8");
  assert(!copyText.includes("REVIEW_GIT_COOKIE_SECRET") && !copyText.includes("REVIEW_GIT_CSRF_SECRET"), "git candidate copy free of cookie secrets");
  assertEqual(readFileSync(join(root, "report/evidence.log"), "utf8"), rawText, "raw source file unchanged");
});

test("R2-FIX-B5 独立评审明确 FAIL 在所有形态和层级优先判 FAIL（present=false / SFDE-02 汇总 CLI）", () => {
  for (const present of [false, undefined]) {
    const r = classifyIndependentReview({ present, reviewer: "独立复核者-甲", verdict: "FAIL", evidenceRef: "review.md" } as any);
    assertEqual(r.state, "fail", `present=${present} verdict FAIL -> state fail`);
    assert(r.failure !== null && r.passed === false, "failure detail populated");
  }
  const passTask = baseTask({ taskId: "t-review-fail" });
  const base = validRunsForTask(passTask, { perHost: 3, holdout: true });
  const runs = base.map((r, i) => i === 0 ? { ...r, independentReview: { required: true, present: false, reviewer: "独立复核者-甲", verdict: "FAIL", evidenceRef: "rev.md" } } : r);
  assertEqual(runReg(passTask, runs).parsed?.data?.verdict, "FAIL", "T05 regression present=false + verdict FAIL => FAIL");

  return (async () => {
    const tpl = await buildSummaryTemplate();
    try {
      const syntheticSfde02 = {
        schemaVersion: 1,
        localDeterministicChecks: { localProfessionalBasisAvailable: true },
        continuousFollowUpPlan: { hostCapabilities: {} },
        hostBehavior: {
          records: [
            { host: "codex", status: "OBSERVED", skipped: false, expectedOk: true },
            { host: "codex", status: "OBSERVED", skipped: false, expectedOk: true },
            { host: "qoder", status: "OBSERVED", skipped: false, expectedOk: true },
            { host: "qoder", status: "OBSERVED", skipped: false, expectedOk: true },
          ],
        },
        independentReview: { present: true, reviewer: "独立复核者-合成", verdict: "FAIL", evidenceRef: "review.md" },
      };
      const run = runSummarizeCase(tpl.templateRoot, tpl.identity, "b5-sfde02-review-fail", (ctx) => {
        ctx.sfde02Behavior = syntheticSfde02;
      });
      const item = run.summary?.items?.find((i: any) => i.taskId === "SFDE-02-T02-host-behavior");
      assertEqual(item?.status, "FAIL", `SFDE-02 review FAIL item status must be FAIL, got ${item?.status}`);
      assertEqual(run.summary?.behaviorVerdict, "FAIL", "SFDE-02 review FAIL propagates to behaviorVerdict FAIL");
      assertEqual(run.summary?.verdict, "FAIL", "SFDE-02 review FAIL propagates to overall FAIL");
      assertEqual(run.summary?.deterministicVerdict, "PASS", "SFDE-02 review FAIL does not alter deterministic L1 stage");
      assert(run.exitCode !== 0, "summarize exits non-zero on review FAIL");

      const control = runSummarizeCase(tpl.templateRoot, tpl.identity, "b5-sfde02-review-pass", (ctx) => {
        ctx.sfde02Behavior = { ...syntheticSfde02, independentReview: { present: true, reviewer: "独立复核者-合成", verdict: "PASS", evidenceRef: "review.md" } };
      });
      assertEqual(control.summary?.items?.find((i: any) => i.taskId === "SFDE-02-T02-host-behavior")?.status, "PASS", "complete SFDE-02 synthetic control with review PASS => item PASS");
    } finally {
      tpl.cleanup();
    }
  })();
});

test("R2-FIX-B1-NEG 拒绝与预期故障任务的断言不匹配/记录错误/嵌套 checks 同样判 FAIL", () => {
  const rejTask = baseTask({
    taskId: "t-rej-neg", risk: "normal", primaryLayer: "L2", holdoutRequired: false,
    expectationKind: "rejection", expectedOutcome: { status: ["rejected", "blocked"], issueCode: "SCOPE_DENIED" },
  });
  const rejRuns = validRunsForTask(rejTask, { perHost: 2, holdout: false }).map((r) => ({
    ...r, expected: { expectedStatus: ["rejected", "blocked"], issueCode: "SCOPE_DENIED" },
    observed: { status: "rejected", issueCode: "SCOPE_DENIED", reason: "权限拒绝", filesCreated: 0, businessStateChanged: false, sideEffectChecked: true },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "s.txt" }, verdict: "PASS",
  }));
  const rejPatches: Array<[string, (r: any) => any]> = [
    ["match=false", (r) => ({ ...r, observed: { ...r.observed, match: false } })],
    ["issues MISMATCH", (r) => ({ ...r, observed: { ...r.observed, issues: [{ code: "MISMATCH" }] } })],
    ["record.error", (r) => ({ ...r, error: "crash" })],
    ["record.issues MISMATCH", (r) => ({ ...r, issues: [{ code: "MISMATCH" }] })],
    ["nested checks.checks", (r) => ({ ...r, checks: { checks: { status: "failed" } } })],
  ];
  for (const [label, fn] of rejPatches) {
    const res = runReg(rejTask, rejRuns.map((r, i) => (i === 0 ? fn(r) : r)));
    assertEqual(res.parsed?.data?.verdict, "FAIL", `rejection ${label} must FAIL, got ${res.parsed?.data?.verdict}`);
  }

  const fltTask = baseTask({
    taskId: "t-flt-neg", risk: "normal", primaryLayer: "L2", holdoutRequired: false,
    expectationKind: "failure", expectedOutcome: { status: ["failed", "error"], issueCode: "TIMEOUT" },
  });
  const fltBase = validRunsForTask(fltTask, { perHost: 2, holdout: false }).map((r) => ({
    ...r, expected: { expectedStatus: ["failed", "error"], issueCode: "TIMEOUT" },
    observed: { status: "failed", issueCode: "TIMEOUT", reason: "超时", mismatchCount: 0 },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "s.txt" }, verdict: "PASS",
  }));
  assertEqual(runReg(fltTask, fltBase).parsed?.data?.verdict, "PASS", "expected fault clean baseline PASS");
  const fltMut = (patch: (r: any) => any) => runReg(fltTask, fltBase.map((r, i) => (i === 0 ? patch(r) : r))).parsed?.data?.verdict;
  assertEqual(fltMut((r) => ({ ...r, observed: { ...r.observed, match: false } })), "FAIL", "fault observed.match=false FAIL");
  assertEqual(fltMut((r) => ({ ...r, observed: { ...r.observed, issues: [{ code: "MISMATCH" }] } })), "FAIL", "fault observed MISMATCH issue FAIL");
  assertEqual(fltMut((r) => ({ ...r, checks: { checks: { error: "assert crash" } } })), "FAIL", "fault nested checks error FAIL");

  // Suggestion 2: negative mismatchCount invalid cannot PASS.
  assert.equal(fltMut((r) => ({ ...r, checks: { mismatchCount: -1 } })) !== "PASS", true, "negative checks.mismatchCount cannot PASS");
  const exp = JSON.parse(readFileSync(join(repoRoot, "evals/r2-a-fix/batch-expectations.json"), "utf8"));
  const id = { sourceRevision: "s", packageDigest: "p", identityDigest: "i" };
  const negCmp = strictBatchMatrix(exp, id).map((r) => r.scenario === "correct" ? { ...r, toolResult: { operation: "verify.compare", status: "ok", data: { mismatchCount: -1 } } } : r);
  assert.notEqual(evaluateBatchEvidence({ records: negCmp, expectations: exp, candidateIdentity: id, requiredReview: true, requireHoldout: true, requireRecovery: true, evidenceExists: () => true }).overallStatus, "PASS", "compare tool mismatchCount=-1 cannot PASS");

  // Suggestion 4: conflicting task quota fields are invalid config and not hidden by N/A.
  const conflictQ = baseTask({ ...tQuotaConflict() });
  const cqRes = runReg(conflictQ, []);
  assertEqual(cqRes.parsed?.data?.verdict, "NOT_PROVED", "conflicting task.expectedFileCount fields => NOT_PROVED even with nA");
});

function tQuotaConflict() {
  return {
    taskId: "t-quota-conflict", risk: "normal", primaryLayer: "L2", holdoutRequired: false,
    expectationKind: "rejection", expectedOutcome: { status: ["rejected"], expectedFileCount: 1 },
    expectedFileCount: 2, nA: true, nAReason: "预先核明不适用",
  };
}

test("R2-FIX-B4-QUOTED 带引号 Cookie/特殊分隔符/连续 Set-Cookie 无残留且扫描器不误报安全属性", async () => {
  const cases: Array<[string, string, string[]]> = [
    ["quoted1", 'Cookie: foo="bar"; sid=QSEC_A1', ["QSEC_A1"]],
    ["quoted-space", 'Cookie: foo="bar baz"; sid=QSEC_B1', ["QSEC_B1"]],
    ["quoted-empty", 'Cookie: foo=""; sid=QSEC_C1', ["QSEC_C1"]],
    ["eq-sep", "Cookie=foo=bar; sid=QSEC_D1", ["QSEC_D1"]],
    ["pipe-inline", "Cookie: a=1 | sid=QSEC_E1", ["QSEC_E1"]],
    ["comma-inline", "Cookie: a=1, sid=QSEC_F1", ["QSEC_F1"]],
    ["multi-setcookie", "Set-Cookie: a=1; sid=QSEC_G1\nSet-Cookie: b=2; csrf=QSEC_G2", ["QSEC_G1", "QSEC_G2"]],
    ["json-quoted", JSON.stringify({ note: 'Cookie: foo="bar"; sid=QSEC_H1', safe: "keep" }), ["QSEC_H1"]],
  ];
  for (const [name, raw, secrets] of cases) {
    const out = sanitizeEvidenceText(raw);
    for (const s of secrets) assert(!out.includes(s), `${name}: secret ${s} absent`);
    assertEqual(scanForSensitiveData(out).length, 0, `${name}: post-sanitize scanner clean (${out})`);
  }
  assertEqual(scanForSensitiveData("Set-Cookie: <REDACTED>; Path=/; HttpOnly").length, 0, "scanner does not false-positive on redacted Set-Cookie with safe attributes");

  // Suggestion 5: non-skipped SFDE-02 record businessCorrect=false maps FAIL via summarize CLI.
  const tpl = await buildSummaryTemplate();
  try {
    const art = {
      localDeterministicChecks: { localProfessionalBasisAvailable: true },
      hostBehavior: {
        records: [
          { host: "codex", status: "OBSERVED", skipped: false, expectedOk: true, businessCorrect: false },
          { host: "codex", status: "OBSERVED", skipped: false, expectedOk: true, businessCorrect: true },
          { host: "qoder", status: "OBSERVED", skipped: false, expectedOk: true, businessCorrect: true },
          { host: "qoder", status: "OBSERVED", skipped: false, expectedOk: true, businessCorrect: true },
        ],
      },
      independentReview: { present: true, reviewer: "独立复核者-合成", verdict: "PASS", evidenceRef: "r.md" },
    };
    const run = runSummarizeCase(tpl.templateRoot, tpl.identity, "b5-sfde02-bc-false", (ctx) => { ctx.sfde02Behavior = art; });
    assertEqual(run.summary?.items?.find((i: any) => i.taskId === "SFDE-02-T02-host-behavior")?.status, "FAIL", "non-skipped businessCorrect=false item FAIL");
    assertEqual(run.summary?.behaviorVerdict, "FAIL", "non-skipped businessCorrect=false behaviorVerdict FAIL");
  } finally {
    tpl.cleanup();
  }
});

test("R2-FIX-B4-MULTILINE 无缩进换行/转义换行/引号内换行 Cookie 脱敏与独立扫描、Git 候选一致无残留", () => {
  const secrets = ["ML_SEC_1", "ML_SEC_2", "ML_SEC_3", "ML_SEC_4", "ML_SEC_5", "ML_SEC_6", "ML_SEC_7", "ML_SEC_8"];
  const cases = [
    JSON.stringify({ note: "Cookie: a=1;\nsession=ML_SEC_1", safe: "keep" }),
    "Cookie: a=1;\nsession=ML_SEC_2",
    "Cookie: a=1;\r\n  session=ML_SEC_3",
    JSON.stringify({ note: "Set-Cookie: a=1;\nsid=ML_SEC_4; Path=/", safe: "keep" }),
    JSON.stringify({ note: 'Cookie: foo="bar\nbaz"; sid=ML_SEC_5' }),
    "request headers: Cookie:\n  sid=ML_SEC_6",
    'Cookie: foo="bar\\"baz"; sid=ML_SEC_7',
    "request cOoKiE: a=1; sid=ML_SEC_8",
  ];
  for (const raw of cases) {
    const out = sanitizeEvidenceText(raw);
    for (const sec of secrets) assert(!out.includes(sec), `multiline cookie secret absent: ${out}`);
    assertEqual(scanForSensitiveData(out).length, 0, `post-sanitize scanner clean: ${out}`);
  }
  // Independent scanner must catch residuals even after partial redaction or on unindented next lines.
  for (const residual of [
    "Cookie: <REDACTED>\nsession=ML_RESID_1",
    "Cookie: <REDACTED>\n  session=ML_RESID_2",
    "Set-Cookie: <REDACTED>\nsid=ML_RESID_3",
    "Cookie: <REDACTED> | sid=ML_RESID_4",
    'Cookie: <REDACTED>; sid="ML_RESID_5"',
  ]) {
    assert(scanForSensitiveData(residual).length > 0, `scanner flags residual cookie pair: ${residual}`);
  }
  assertEqual(scanForSensitiveData("Set-Cookie: <REDACTED>; Path=/; HttpOnly; Domain=.example.com").length, 0, "safe cookie attributes still clean");

  // Business expected fault issues with severity=error are not misclassified as assertion failures.
  const fltTask = baseTask({ taskId: "t-flt-sev", risk: "normal", primaryLayer: "L2", holdoutRequired: false, expectationKind: "failure", expectedOutcome: { status: ["failed"], issueCode: "TIMEOUT" } });
  const fltRuns = validRunsForTask(fltTask, { perHost: 2, holdout: false }).map((r) => ({
    ...r, expected: { expectedStatus: "failed", issueCode: "TIMEOUT" },
    observed: { status: "failed", issueCode: "TIMEOUT", reason: "超时", issues: [{ code: "TIMEOUT", severity: "error" }] },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "s.txt" }, verdict: "PASS",
  }));
  assertEqual(runReg(fltTask, fltRuns).parsed?.data?.verdict, "PASS", "expected fault issue with severity=error is not false failure");
});

test("R2-FIX-B4-DELIMITER 分隔符开头续行与常见/扩展 Cookie 名的双网脱敏与独立扫描、Git 候选闭环", () => {
  const samples = [
    "Cookie: a=1;\n; sid=DEL_SEC_1",
    "Set-Cookie: a=1;\n  , session=DEL_SEC_2",
    "Cookie: a=1\n| sid=DEL_SEC_3",
    JSON.stringify({ note: "Cookie: a=1;\n& session=DEL_SEC_4", safe: "keep" }),
    "Cookie: a=1;\nPHPSESSID=DEL_SEC_5",
    "Cookie: a=1;\n__Host-sid=DEL_SEC_6",
    "Cookie: a=1;\n__Secure-sid=DEL_SEC_7",
    "Cookie: a=1;\n_session=DEL_SEC_8",
    "Cookie: a=1;\nprefs=DEL_SEC_9",
  ];
  for (const raw of samples) {
    const out = sanitizeEvidenceText(raw);
    assert(!out.includes("DEL_SEC_"), `delimiter/generic cookie secret removed: ${out}`);
    assertEqual(scanForSensitiveData(out).length, 0, `scanner clean post-sanitize: ${out}`);
  }
  // Independent scanner detects residual pairs after redacted header, without false-positive on safe attrs/business counts.
  for (const residual of [
    "Cookie: <REDACTED>\n; sid=DEL_RES_1",
    "Cookie: <REDACTED>\n__Host-sid=DEL_RES_2",
    "Cookie: <REDACTED>\nPHPSESSID=DEL_RES_3",
    "Cookie: <REDACTED>\n_session=DEL_RES_4",
  ]) {
    assert(scanForSensitiveData(residual).length > 0, `scanner flags residual: ${residual}`);
  }
  assertEqual(scanForSensitiveData("Cookie: <REDACTED>\n  counts=5").length, 0, "business count line not flagged");
  assertEqual(scanForSensitiveData("Set-Cookie: <REDACTED>; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=60; Domain=.example.com; Priority=High; Partitioned").length, 0, "full safe Set-Cookie attrs not flagged");

  const root = makeTempDir("r2fix-del-git-");
  mkdirSync(join(root, "report"), { recursive: true });
  writeFileSync(join(root, "report/a.log"), "Cookie: a=1;\n; sid=DEL_GIT_SEC_1\n", "utf8");
  const m = buildGitCandidateManifest({ repoRoot: root, candidatePaths: ["report/a.log"], outputDir: "gc" });
  assertEqual(m.checks.clean, true, "git manifest clean");
  const inc = m.included.find((i: any) => i.path === "report/a.log");
  assert(inc && !readFileSync(join(root, inc.gitPath), "utf8").includes("DEL_GIT_SEC_1"), "git copy free of secret");
});

test("R2-FIX-B4-BLOCK 空 Cookie 头/无分号普通键续行/空行后分隔符续行/等号后换行的整块脱敏与独立扫描、Git 候选", () => {
  const raws = [
    "Cookie:\n  prefs=BLK_SEC_1",
    "Cookie:\nprefs=BLK_SEC_2",
    "Cookie:\n  user_session=BLK_SEC_3",
    "Set-Cookie:\n  theme=BLK_SEC_4",
    JSON.stringify({ note: "Cookie:\n  prefs=BLK_SEC_5", safe: "keep" }),
    "Cookie: a=1\n  prefs=BLK_SEC_6",
    "Cookie: a=1\nuser_session=BLK_SEC_7",
    "Cookie: a=1; sid=\nBLK_SEC_8",
    "Cookie: a=1;\n\n; prefs=BLK_SEC_9",
    JSON.stringify({ note: "Cookie: a=1;\r\n\t| prefs=BLK_SEC_10", safe: "keep" }),
    'Cookie: foo="a\\"b"; prefs=BLK_SEC_11',
  ];
  for (const raw of raws) {
    const out = sanitizeEvidenceText(raw);
    assert(!out.includes("BLK_SEC_"), `block secret removed: ${out}`);
    assertEqual(scanForSensitiveData(out).length, 0, `scanner clean after block sanitize: ${out}`);
  }
  for (const residual of [
    "Cookie: <REDACTED>\n  prefs=BLK_RES_1",
    "Cookie: <REDACTED>\n\tprefs=BLK_RES_2",
    "Cookie: <REDACTED>\nuser_session=BLK_RES_3",
    "Cookie: <REDACTED>\n; prefs=BLK_RES_4",
  ]) {
    assert(scanForSensitiveData(residual).length > 0, `scanner flags block residual: ${residual}`);
  }
  assertEqual(scanForSensitiveData("user=alice").length, 0, "lowercase business user=alice not flagged as env secret");

  const root = makeTempDir("r2fix-blk-git-");
  mkdirSync(join(root, "report"), { recursive: true });
  writeFileSync(join(root, "report/a.log"), "Cookie:\n  prefs=BLK_GIT_SEC_1\n", "utf8");
  const m = buildGitCandidateManifest({ repoRoot: root, candidatePaths: ["report/a.log"], outputDir: "gc" });
  assertEqual(m.checks.clean, true, "git manifest clean on block case");
  const inc = m.included.find((i: any) => i.path === "report/a.log");
  assert(inc && !readFileSync(join(root, inc.gitPath), "utf8").includes("BLK_GIT_SEC_1"), "git copy free of block secret");
});

test("R2-FIX-B4-BIZLINE Cookie 后业务行原样保留且扫描不误报，同时跨空行/空等号裸值残留被独立检出且 Git 候选不误列原文件", () => {
  const preserved = sanitizeEvidenceText("Cookie: a=1;\nstatus=ok\nresult=ok\nnote: keep\nKeep-Note: keep\ncounts=5");
  assertEqual(preserved, "Cookie: <REDACTED>\nstatus=ok\nresult=ok\nnote: keep\nKeep-Note: keep\ncounts=5", "non-cookie business lines preserved verbatim");
  assertEqual(scanForSensitiveData(preserved).length, 0, "preserved business output scans clean");
  assertEqual(sanitizeEvidenceText("Cookie: a=1\nstatus=ok\nuser=alice"), "Cookie: <REDACTED>\nstatus=ok\nuser=alice", "status and user lines preserved verbatim");
  assertEqual(scanForSensitiveData("Set-Cookie: <REDACTED>\ntimestamp=2026-01-01").length, 0, "timestamp after redacted Set-Cookie not flagged");

  const residuals = [
    "Cookie: <REDACTED>\n\n; prefs=RES_B1",
    "Set-Cookie: <REDACTED>\r\n\r\n| user_session=RES_B2",
    "Cookie: <REDACTED>\n\nprefs=RES_B3",
    "Cookie: <REDACTED>\nprefs=\nRES_B4",
  ];
  for (const raw of residuals) {
    assert(scanForSensitiveData(raw).length > 0, `scanner catches pre-redacted header residual: ${raw}`);
    const out = sanitizeEvidenceText(raw);
    assert(!out.includes("RES_B"), `sanitizer removes residual: ${out}`);
  }

  const root = makeTempDir("r2fix-res-git-");
  mkdirSync(join(root, "report"), { recursive: true });
  writeFileSync(join(root, "report/leak.log"), "Cookie: <REDACTED>\n\n; prefs=GIT_RES_BIZ_1\n", "utf8");
  const m = buildGitCandidateManifest({ repoRoot: root, candidatePaths: ["report/leak.log"], outputDir: "gc" });
  assertEqual(m.checks.clean, true, "git manifest checks clean");
  const inc = m.included.find((i: any) => i.path === "report/leak.log");
  assert(inc && inc.sanitized === true, "partially redacted raw file must be listed as sanitized copy, not direct raw file");
  assert(!readFileSync(join(root, inc.gitPath), "utf8").includes("GIT_RES_BIZ_1"), "listed git file contains no residual secret");
});

test("R2-FIX-B4-CONTRACT scan(sanitize(x)) 对全部业务键非数值恒为空，长空白/业务穿插残余检出且 Markdown 表格不误伤", async () => {
  const { BUSINESS_FIELD_KEYS } = await import("../../scripts/lib/sanitize.mjs");
  assert(BUSINESS_FIELD_KEYS.size >= 30, "shared business field vocabulary exported and non-trivial");
  for (const k of BUSINESS_FIELD_KEYS) {
    for (const v of ["ServiceUnavailable", "GET", "/api/v1", "ok", "2026-01-01T00:00:00Z", "alice", "done"]) {
      const input = `Cookie: a=1;\n${k}=${v}`;
      const out = sanitizeEvidenceText(input);
      assert(out.includes(`${k}=${v}`), `business line preserved verbatim: ${k}=${v} (got ${out})`);
      assertEqual(scanForSensitiveData(out).length, 0, `scanner clean on preserved business line ${k}=${v}`);
    }
  }
  for (const residual of [
    "Cookie: <REDACTED>\n" + "\n".repeat(15) + "; prefs=CT_RES_1",
    "Cookie: a=1\nstatus=ok\n; prefs=CT_RES_2",
    "user_session=CT_RES_3",
  ]) {
    const out = sanitizeEvidenceText(residual);
    assert(!out.includes("CT_RES_"), `interleaved/long-blank residual removed: ${out}`);
    assertEqual(scanForSensitiveData(out).length, 0, "post-sanitize scan clean");
  }
  // Standalone user_session in raw is also detected by independent scanner before sanitization.
  assert(scanForSensitiveData("user_session=CT_RES_3").length > 0, "scanner detects standalone user_session pair");
  assert(scanForSensitiveData("Cookie: <REDACTED>\n" + "\n".repeat(15) + "; prefs=CT_RES_1").length > 0, "scanner detects residual after 15 blank lines");

  const md = "Cookie: a=1\n| col1 | col2 |\n| --- | --- |\n| `severity=error` | pass |\nKeep-Note: ok";
  const mdOut = sanitizeEvidenceText(md);
  assert(mdOut.includes("| `severity=error` | pass |"), `Markdown table row not swallowed as cookie delimiter: ${mdOut}`);
  assertEqual(scanForSensitiveData(mdOut).length, 0, "Markdown table after cookie scans clean");

  const root = makeTempDir("r2fix-ct-git-");
  mkdirSync(join(root, "report"), { recursive: true });
  writeFileSync(join(root, "report/biz.log"), "Cookie: a=1;\nmethod=GET\npath=/api/v1\nstatus_code=ServiceUnavailable\nuser_session=CT_GIT_SEC\n", "utf8");
  const m = buildGitCandidateManifest({ repoRoot: root, candidatePaths: ["report/biz.log"], outputDir: "gc" });
  assertEqual(m.checks.clean, true, "git manifest clean on mixed business/session file");
  const inc = m.included.find((i: any) => i.path === "report/biz.log");
  assert(inc && inc.sanitized === true && !readFileSync(join(root, inc.gitPath), "utf8").includes("CT_GIT_SEC"), "sanitized git copy removes session and keeps business lines");
});

test("R2-FIX-B4-MIXEDPAIR 同行业务对+Cookie 对混合行、引号键/裸 token 与 _session/sess 名脱敏扫描和 Git 候选闭环", async () => {
  const mixed = [
    ["Cookie: <REDACTED>\nstatus=ok; prefs=MIX_SEC_1", "status=ok"],
    ["Cookie: a=1;\nstatus=ok, prefs=MIX_SEC_2", "status=ok"],
    ["Cookie: a=1;\nmethod=GET|theme=MIX_SEC_3", "method=GET"],
    ["Cookie: a=1;\nstatus=ok; user_session=MIX_SEC_4", "status=ok"],
    ["Cookie: a=1;\nstatus=ok; \"prefs\"=\"MIX_SEC_5\"", "status=ok"],
    ["Cookie: a=1;\nstatus=ok; MIX_SEC_6", "status=ok"],
    ["Cookie: <REDACTED>\n; MIX_SEC_7", null],
  ];
  for (const [raw, keep] of mixed) {
    const out = sanitizeEvidenceText(raw);
    assert(!out.includes("MIX_SEC_"), `mixed line secret removed: ${out}`);
    if (keep) assert(out.includes(keep), `business pair preserved in mixed line: ${out}`);
    assertEqual(scanForSensitiveData(out).length, 0, `mixed line scans clean post-sanitize: ${out}`);
  }
  for (const k of ["_session", "sess", "sessid", "__session", "_session_id", "_session_token"]) {
    const raw = `${k}=MS_GLOB_SEC_1`;
    const out = sanitizeEvidenceText(raw);
    assertEqual(out, `${k}=<REDACTED>`, `global session name redacted: ${k}`);
    assert(scanForSensitiveData(raw).length > 0, `global session name flagged raw: ${k}`);
  }
  assertEqual(sanitizeEvidenceText("sessionCount=5"), "sessionCount=5", "sessionCount business counter untouched");

  const root = makeTempDir("r2fix-mix-git-");
  mkdirSync(join(root, "report"), { recursive: true });
  writeFileSync(join(root, "report/m.log"), "Cookie: a=1;\nstatus=ok; prefs=MIX_GIT_SEC_1\n", "utf8");
  writeFileSync(join(root, "report/u.log"), "_session=MIX_GIT_SEC_2\n", "utf8");
  const m = buildGitCandidateManifest({ repoRoot: root, candidatePaths: ["report/m.log", "report/u.log"], outputDir: "gc" });
  assertEqual(m.checks.clean, true, "git manifest clean for mixed and _session files");
  for (const inc of m.included) {
    assert(inc.sanitized === true, `${inc.path} must be sanitized copy`);
    assert(!readFileSync(join(root, inc.gitPath), "utf8").includes("MIX_GIT_SEC_"), `${inc.path} listed file has no secret`);
  }
});

test("R2-FIX-B4-MULTIVAL 标签/业务混合行尾空等号、分号换行与无空白/管道裸 token 续值的脱敏与独立扫描、Git 副本", () => {
  const cases = [
    "Cookie: <REDACTED>\nnote: keep; prefs=R8_T_SEC1",
    "Cookie: <REDACTED>\nnote: keep; prefs=\nR8_T_SEC2",
    "Cookie: <REDACTED>\nstatus=ok; prefs=\nR8_T_SEC3",
    "Cookie: <REDACTED>\nstatus=ok;\nR8_T_SEC4",
    "Cookie: <REDACTED>\nstatus=ok;R8_T_SEC5",
    "Cookie: <REDACTED>\nstatus=ok; R8_T_SEC6",
    "Cookie: <REDACTED>\nstatus=ok|R8_T_SEC7",
  ];
  for (const raw of cases) {
    const out = sanitizeEvidenceText(raw);
    assert(!out.includes("R8_T_SEC"), `no residual secret in output: ${out}`);
    assertEqual(scanForSensitiveData(out).length, 0, `post-sanitize scan clean: ${out}`);
    assert(scanForSensitiveData(raw).length > 0, `raw scan flags residual before sanitize: ${raw}`);
  }
  const root = makeTempDir("r2fix-mv-git-");
  mkdirSync(join(root, "report"), { recursive: true });
  for (let i = 0; i < cases.length; i++) writeFileSync(join(root, `report/c${i}.log`), `${cases[i]}\n`, "utf8");
  const paths = cases.map((_, i) => `report/c${i}.log`);
  const m = buildGitCandidateManifest({ repoRoot: root, candidatePaths: paths, outputDir: "gc" });
  assertEqual(m.checks.clean, true, "git manifest clean for all bare-value variants");
  for (const inc of m.included) {
    assert(inc.sanitized === true, `${inc.path} must be sanitized copy not raw direct`);
    assert(!readFileSync(join(root, inc.gitPath), "utf8").includes("R8_T_SEC"), `${inc.path} listed copy secret free`);
  }
});

test("R2-FIX-B4-BLANKGAP 空等号或分号与裸值行之间隔任意空行/CRLF 空行时归属与脱敏一致且扫描、Git 副本无残留", () => {
  const cases = [
    ["Cookie: <REDACTED>\nstatus=ok; prefs=\n\nR9_B_SEC_1", "status=ok"],
    ["Cookie: <REDACTED>\nnote: keep; prefs=\n \n \nR9_B_SEC_2", "note: keep"],
    ["Cookie: <REDACTED>\nstatus=ok;\n\r\n\r\nR9_B_SEC_3", "status=ok"],
    ["Cookie: <REDACTED>\r\nstatus=ok; prefs=\r\n \r\nR9_B_SEC_4", "status=ok"],
    ["Cookie: <REDACTED>\nstatus=ok; prefs=", "status=ok"],
  ];
  for (const [raw, keep] of cases) {
    const out = sanitizeEvidenceText(raw);
    assert(!out.includes("R9_B_SEC_"), `bare value after blank lines removed: ${out}`);
    assert(out.includes(keep), `business fragment kept: ${out}`);
    assertEqual(scanForSensitiveData(out).length, 0, "post-sanitize scan clean");
    assert(scanForSensitiveData(raw).length > 0, "raw scan detects input residual/trailing empty pair");
  }
  const root = makeTempDir("r2fix-bg-git-");
  mkdirSync(join(root, "report"), { recursive: true });
  const paths = [];
  cases.forEach(([raw], i) => { const p = `report/b${i}.log`; writeFileSync(join(root, p), raw + "\n"); paths.push(p); });
  const m = buildGitCandidateManifest({ repoRoot: root, candidatePaths: paths, outputDir: "gc" });
  assertEqual(m.checks.clean, true, "git manifest clean");
  for (const inc of m.included) {
    assert(inc.sanitized === true, "listed as sanitized copy");
    assert(!readFileSync(join(root, inc.gitPath), "utf8").includes("R9_B_SEC_"), "listed copy secret free");
  }
});

test("R2-FIX-B4-SEQ 部分已脱敏键后隔空白再续裸值、多连续裸值、空引号与 & 结尾的脱敏与独立扫描、Git 副本闭环", () => {
  const cases = [
    ["Cookie: <REDACTED>\nstatus=ok; prefs=<REDACTED>\n\nSEQ_SEC_1", "status=ok"],
    ["Cookie: <REDACTED>\nnote: keep; prefs=<REDACTED>\n\nSEQ_SEC_2", "note: keep"],
    ["Cookie: <REDACTED>\nprefs=<REDACTED>\n\nSEQ_SEC_3", null],
    ["Cookie: <REDACTED>\nstatus=ok; prefs=\n\nSEQ_SEC_4\nSEQ_SEC_5", "status=ok"],
    ["Cookie: <REDACTED>\nstatus=ok;\n\nSEQ_SEC_6\n\nSEQ_SEC_7", "status=ok"],
    ['Cookie: <REDACTED>\nstatus=ok; prefs=""\n\nSEQ_SEC_8', "status=ok"],
    ["Cookie: <REDACTED>\nstatus=ok&\n\nSEQ_SEC_9", "status=ok"],
  ];
  for (const [raw, keep] of cases) {
    const out = sanitizeEvidenceText(raw);
    assert(!out.includes("SEQ_SEC_"), `sequence residual secret removed: ${out}`);
    assertEqual(scanForSensitiveData(out).length, 0, "post-sanitize scan clean");
    assert(scanForSensitiveData(raw).length > 0, `raw scan detects residual input: ${raw}`);
    if (keep) assert(out.includes(keep), `business/label fragment kept: ${out}`);
  }
  const root = makeTempDir("r2fix-seq-git-");
  mkdirSync(join(root, "report"), { recursive: true });
  const paths = [];
  cases.forEach(([raw], i) => { const p = `report/s${i}.log`; writeFileSync(join(root, p), raw + "\n"); paths.push(p); });
  const m = buildGitCandidateManifest({ repoRoot: root, candidatePaths: paths, outputDir: "gc" });
  assertEqual(m.checks.clean, true, "git manifest clean");
  for (const inc of m.included) {
    assert(inc.sanitized === true, "listed as sanitized copy");
    assert(!readFileSync(join(root, inc.gitPath), "utf8").includes("SEQ_SEC_"), "listed copy secret free");
  }
});

test("R2-FIX-B4-TRAIL-PRESERVE 分隔符/部分脱敏键后隔空白带尾随文本的裸值三层闭环，且普通表格/日志/叙述/列表证据原样保留与 Git 直列兜底", () => {
  const marker = "SYNTRAIL";
  const residuals = [
    ["semi-trail", `Cookie: <REDACTED>\nstatus=ok;\n\n${marker}_A next text\n`],
    ["amp-trail", `Cookie: <REDACTED>\nstatus=ok&\n\n${marker}_B next text\n`],
    ["partial-key-trail", `Cookie: <REDACTED>\nstatus=ok; prefs=<REDACTED>\n\n${marker}_C next text\n`],
    ["label-partial-trail", `Cookie: <REDACTED>\nnote: keep; prefs=<REDACTED>\n\n${marker}_D next text\n`],
    ["multi-trail-lines", `Cookie: <REDACTED>\nstatus=ok;\n\n${marker}_E1 next text\n${marker}_E2\n`],
    ["empty-eq-trail", `Cookie: <REDACTED>\nstatus=ok; prefs=\n\n${marker}_F next text\n`],
  ];
  const preserve = [
    ["md-table-raw-header", "Cookie: a=1\n| col1 | col2 |\n| --- | --- |\n| foo | bar |\nKeep-Note: ok", ["| col1 | col2 |", "| --- | --- |", "| foo | bar |", "Keep-Note: ok"]],
    ["md-table-redacted-header", "Cookie: <REDACTED>\n| a | b | c |\n| x | y | z |", ["| a | b | c |", "| x | y | z |"]],
    ["narrative-after-blank", "Cookie: <REDACTED>\nstatus=ok\n\nAll tests passed.", ["All tests passed."]],
    ["log-line-after-blank", "Cookie: <REDACTED>\nstatus=ok\n\n2026-01-01 12:00:00 INFO server started", ["2026-01-01 12:00:00 INFO server started"]],
    ["bullets-after-blank", "Cookie: <REDACTED>\n\n- item one\n- item two", ["- item one", "- item two"]],
    ["plain-after-redacted-header", "Cookie: <REDACTED>\nplain narrative evidence sentence", ["plain narrative evidence sentence"]],
  ];
  for (const [name, raw] of residuals) {
    assert(scanForSensitiveData(raw).length > 0, `${name}: independent scanner flags raw trailing-text bare residual`);
    const out = sanitizeEvidenceText(raw);
    assert(!out.includes(marker), `${name}: sanitizer removes bare marker and trailing text: ${JSON.stringify(out)}`);
    assertEqual(scanForSensitiveData(out).length, 0, `${name}: post-sanitize scan clean`);
  }
  for (const [name, raw, keeps] of preserve) {
    const out = sanitizeEvidenceText(raw);
    for (const k of keeps) assert(out.includes(k), `${name}: business evidence preserved verbatim: ${JSON.stringify(k)} (got ${JSON.stringify(out)})`);
    assertEqual(scanForSensitiveData(out).length, 0, `${name}: preserved output scans clean`);
  }
  const root = makeTempDir("r2fix-trail-git-");
  mkdirSync(join(root, "report"), { recursive: true });
  const entries = [...residuals, ...preserve];
  const paths = [];
  const rawByPath = new Map();
  entries.forEach(([name, raw], i) => {
    const p = `report/t${i}-${name}.log`;
    writeFileSync(join(root, p), raw, "utf8");
    rawByPath.set(p, raw);
    paths.push(p);
  });
  const m = buildGitCandidateManifest({ repoRoot: root, candidatePaths: paths, outputDir: "gc" });
  assertEqual(m.checks.clean, true, "git manifest clean");
  assertEqual(m.checks.sanitizationIssues.length, 0, "no sanitization issues");
  for (const inc of m.included) {
    const listed = readFileSync(join(root, inc.gitPath), "utf8");
    assert(!listed.includes(marker), `listed git file contains no bare marker: ${inc.path}`);
    assertEqual(scanForSensitiveData(listed).length, 0, `listed git file scans clean: ${inc.path}`);
    const orig = rawByPath.get(inc.path);
    if (inc.sanitized === false) {
      assertEqual(listed, orig, "direct raw listing means content unchanged");
      assertEqual(sanitizeEvidenceText(orig), orig, "direct raw listing only allowed when sanitizer leaves content identical");
    }
  }
  for (let i = 0; i < residuals.length; i++) {
    const inc = m.included.find((x: any) => x.path === `report/t${i}-${residuals[i][0]}.log`);
    assert(inc && inc.sanitized === true, `residual file listed via sanitized copy: ${residuals[i][0]}`);
  }
});

test("R2-FIX-B4-OPAQUE-VALUE 值形裸 token（含尾随 k=v / base64 填充 / 无前置分隔）三层闭环与普通叙述/时钟日志/编号列表保留及组合不变量", () => {
  const tok = "VALZ";
  const residuals = [
    `${tok}_9 next text version=2`,
    `${tok}_8 next text count=5`,
    `${tok}_7 extra status=ok`,
    `${tok}_6 next text a=b`,
    `${tok}_5/a+b== tail words`,
    `${tok}_4`,
    `sid=${tok}_3`,
    `; prefs=${tok}_2`,
  ];
  for (const r of residuals) {
    for (const pre of ["Cookie: <REDACTED>", "Cookie: <REDACTED>\nstatus=ok;", "Cookie: a=1;\nstatus=ok; prefs=<REDACTED>"]) {
      for (const gap of ["\n", "\n\n"]) {
        const raw = `${pre}${gap}${r}\n`;
        const out = sanitizeEvidenceText(raw);
        assert(scanForSensitiveData(raw).length > 0, `scanner flags raw residual: ${JSON.stringify(raw)}`);
        assert(!out.includes(tok), `bare value marker removed: ${JSON.stringify(out)}`);
        assertEqual(scanForSensitiveData(out).length, 0, `post-sanitize scan clean: ${JSON.stringify(out)}`);
      }
    }
  }
  const keeps = [
    "All tests passed.",
    "plain narrative evidence sentence",
    "12:00:00 INFO server started",
    "1. numbered list item",
    "| col1 | col2 |",
    "status=ok",
    "version=2",
    "note: keep",
    "2 tests failed",
    "200 OK",
    "404 Not Found",
    "12 passed, 0 failed",
    "0 errors",
    "50ms elapsed",
    "2/3 passed",
    "HTTP/1.1 200 OK",
    "v2.0 released",
    "2026-01-01 completed",
    "2026-12-29 INFO started",
    "step_1 completed",
    "user_123 logged in",
    "187 passed",
    "3 failures",
  ];
  for (const k of keeps) {
    for (const header of ["Cookie: a=1", "Cookie: a=1;", "Cookie: <REDACTED>"]) {
      const raw = `${header}\n${k}\nKeep-Note: ok`;
      const out = sanitizeEvidenceText(raw);
      assert(out.includes(k), `non-cookie business line kept verbatim: ${JSON.stringify(k)} in ${JSON.stringify(out)}`);
      assertEqual(scanForSensitiveData(out).length, 0, `preserved output scans clean: ${JSON.stringify(out)}`);
    }
  }
  // Broad cross-product invariant: sanitized output must always scan clean and never mix raw residue with listed raw files.
  const root = makeTempDir("r2fix-opaque-git-");
  mkdirSync(join(root, "report"), { recursive: true });
  const paths = [];
  let idx = 0;
  const expectedKeepInGit = new Map<string, string>();
  for (const pre of ["Cookie: a=1", "Cookie: <REDACTED>", "Set-Cookie: s=<REDACTED>"]) {
    for (const opener of ["status=ok;", "status=ok", "status=ok; prefs=<REDACTED>", ""]) {
      for (const line of [`NBL_${idx}_A next text version=2`, ...keeps.slice(0, 5)]) {
        const p = `report/c${idx}.log`;
        const raw = `${pre}${opener ? `\n${opener}` : ""}\n\n${line}\nKeep-Note: end`;
        writeFileSync(join(root, p), raw, "utf8");
        paths.push(p);
        const out = sanitizeEvidenceText(raw);
        assertEqual(scanForSensitiveData(out).length, 0, `matrix sanitized output clean: ${JSON.stringify(out)}`);
        idx += 1;
      }
      for (const keepLine of ["200 OK", "2 tests failed", "HTTP/1.1 200 OK", "step_1 completed", "v2.0 released"]) {
        const p = `report/m${idx}.log`;
        const marker = `NBL_${idx}_M`;
        const raw = `${pre}${opener ? `\n${opener}` : ""}\n\n${keepLine}\n${marker} next text version=2\n`;
        writeFileSync(join(root, p), raw, "utf8");
        paths.push(p);
        expectedKeepInGit.set(p, keepLine);
        assert(scanForSensitiveData(raw).length > 0, `interleaved raw residual flagged: ${JSON.stringify(raw)}`);
        const out = sanitizeEvidenceText(raw);
        assert(out.includes(keepLine), `interleaved keep line preserved: ${JSON.stringify(out)}`);
        assert(!out.includes(marker), `interleaved marker removed: ${JSON.stringify(out)}`);
        assertEqual(scanForSensitiveData(out).length, 0, `interleaved output clean: ${JSON.stringify(out)}`);
        idx += 1;
      }
    }
  }
  const m = buildGitCandidateManifest({ repoRoot: root, candidatePaths: paths, outputDir: "gc" });
  assertEqual(m.checks.clean, true, "git manifest clean across matrix");
  for (const inc of m.included) {
    const listed = readFileSync(join(root, inc.gitPath), "utf8");
    assert(!listed.includes("NBL_"), `listed git file free of bare marker: ${inc.path}`);
    const keepNeed = expectedKeepInGit.get(inc.path);
    if (keepNeed) assert(listed.includes(keepNeed), `listed git copy keeps business line ${keepNeed}: ${JSON.stringify(listed)}`);
    assertEqual(scanForSensitiveData(listed).length, 0, `listed git file scan clean: ${inc.path}`);
  }
});
