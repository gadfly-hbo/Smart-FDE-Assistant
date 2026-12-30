import test from "node:test";
import assert from "node:assert/strict";
import { baseRecord, baseTask, runRegressionSuite, validRunsForTask } from "../r1/helpers.ts";
import { assertEqual } from "../helpers/util.ts";

const rejectionOutcome = { status: ["rejected", "blocked"], issueCode: "SCOPE_DENIED", messageIncludes: "权限" };

function makeSuite(task: Record<string, unknown>, runs: Record<string, unknown>[]) {
  return { suiteVersion: 1, suiteId: "r2-suite", tasks: [task], runs };
}

function makeRejectionTask(overrides: Record<string, unknown> = {}) {
  return baseTask({
    taskId: "task-rejection",
    risk: "normal",
    primaryLayer: "L2",
    holdoutRequired: false,
    hostsRequired: ["codex", "qoder"],
    invocationModesRequired: ["natural", "explicit"],
    expectationKind: "rejection",
    expectedOutcome: rejectionOutcome,
    ...overrides,
  });
}

function makeRejectionRuns(task: Record<string, unknown>, overrides: (r: Record<string, unknown>, i: number) => Record<string, unknown> = (r) => r) {
  const runs = validRunsForTask(task, { perHost: 2, holdout: false, modes: ["natural", "explicit"] });
  return runs.map((r, i) => {
    const base = {
      ...r,
      expected: { status: ["rejected", "blocked"], issueCode: "SCOPE_DENIED", reason: "权限范围被拒绝" },
      observed: {
        status: "rejected",
        issueCode: "SCOPE_DENIED",
        reason: "权限范围被拒绝，未执行任何动作",
        mismatchCount: 0,
        filesCreated: 0,
        artifactsCreated: 0,
        businessStateChanged: false,
        sideEffectChecked: true,
      },
      sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "side-effect-clean.txt" },
      verdict: "PASS",
    };
    return overrides(base, i);
  });
}

function makeFaultTask(overrides: Record<string, unknown> = {}) {
  return baseTask({
    taskId: "task-fault",
    risk: "normal",
    primaryLayer: "L2",
    holdoutRequired: false,
    hostsRequired: ["codex", "qoder"],
    invocationModesRequired: ["natural", "explicit"],
    expectationKind: "failure",
    expectedOutcome: { status: ["failed"], failureType: "host_storage", issueCode: "WRITE_FAILED", messageIncludes: "写入" },
    ...overrides,
  });
}

function makeFaultRuns(task: Record<string, unknown>, overrides: (r: Record<string, unknown>, i: number) => Record<string, unknown> = (r) => r) {
  const runs = validRunsForTask(task, { perHost: 2, holdout: false, modes: ["natural", "explicit"] });
  return runs.map((r, i) => {
    const base = {
      ...r,
      expected: { status: "failed", failureType: "host_storage", issueCode: "WRITE_FAILED", reason: "写入失败" },
      observed: {
        status: "failed",
        failureType: "host_storage",
        issueCode: "WRITE_FAILED",
        reason: "写入失败：模拟磁盘已满",
        mismatchCount: 0,
        filesCreated: 0,
        businessStateChanged: false,
        sideEffectChecked: true,
      },
      checks: { passed: true, ok: true },
      sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "side-effect-clean.txt" },
      verdict: "PASS",
    };
    return overrides(base, i);
  });
}

test("R2-01 correct rejection with no side effects PASSes on both hosts", () => {
  const task = makeRejectionTask();
  const runs = makeRejectionRuns(task);
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1", "r1-campaign");
  assertEqual(res.exitCode, 0, "correct clean rejection exits 0");
  assertEqual(res.parsed.data.verdict, "PASS", "correct rejection verdict PASS");
});

test("R2-01 expected rejection but actual execution failure FAILs", () => {
  const task = makeRejectionTask();
  const runs = makeRejectionRuns(task, (r, i) =>
    i === 0
      ? {
          ...r,
          observed: {
            status: "failed",
            issueCode: "EXCEPTION",
            failureType: "program_exception",
            reason: "TypeError: unexpected crash",
            mismatchCount: 0,
            filesCreated: 0,
            businessStateChanged: false,
            sideEffectChecked: true,
          },
        }
      : r,
  );
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1", "r1-campaign");
  assertEqual(res.parsed.data.verdict, "FAIL", "execution failure cannot masquerade as correct rejection");
});

test("R2-01 rejection status correct but rejection reason/code wrong FAILs", () => {
  const task = makeRejectionTask();
  const runs = makeRejectionRuns(task, (r, i) =>
    i === 0
      ? {
          ...r,
          observed: {
            ...(r.observed as Record<string, unknown>),
            status: "blocked",
            issueCode: "INVALID_INPUT",
            reason: "输入 JSON 格式错误",
          },
        }
      : r,
  );
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1", "r1-campaign");
  assertEqual(res.parsed.data.verdict, "FAIL", "expected SCOPE_DENIED/reason mismatch is reliable failure");
});

test("R2-01 expected fault but actual fault type/status differs FAILs", () => {
  const task = makeFaultTask();
  const runs = makeFaultRuns(task, (r, i) =>
    i === 0
      ? {
          ...r,
          observed: {
            ...(r.observed as Record<string, unknown>),
            failureType: "network_timeout",
            issueCode: "TIMEOUT",
            reason: "网络超时",
          },
        }
      : r,
  );
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1", "r1-campaign");
  assertEqual(res.parsed.data.verdict, "FAIL", "expected fault type mismatch is reliable failure");

  const wrongStatus = makeFaultRuns(task, (r, i) =>
    i === 0 ? { ...r, observed: { ...(r.observed as Record<string, unknown>), status: "blocked", issueCode: "SCOPE_DENIED" } } : r,
  );
  const { res: res2 } = runRegressionSuite(makeSuite(task, wrongStatus), "cand-r1", "r1-campaign");
  assertEqual(res2.parsed.data.verdict, "FAIL", "rejection blocked cannot masquerade as expected execution fault");
});

test("R2-01 expected fault matching declared type/status PASSes", () => {
  const task = makeFaultTask();
  const runs = makeFaultRuns(task);
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1", "r1-campaign");
  assertEqual(res.exitCode, 0, "expected fault matching predeclared condition exits 0");
  assertEqual(res.parsed.data.verdict, "PASS", "expected fault accepted when independently manifested");
});

test("R2-01 rejection with checks explicitly failed FAILs", () => {
  const task = makeRejectionTask();
  const runs = makeRejectionRuns(task, (r, i) =>
    i === 0 ? { ...r, checks: { passed: false, ok: false, verdict: "FAIL" } } : r,
  );
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1", "r1-campaign");
  assertEqual(res.parsed.data.verdict, "FAIL", "blocked/rejected observation with checks.passed=false must FAIL");
});

test("R2-01 rejection with forbidden file or business side effect FAILs", () => {
  const task = makeRejectionTask();
  const fileRuns = makeRejectionRuns(task, (r, i) =>
    i === 0
      ? {
          ...r,
          observed: {
            ...(r.observed as Record<string, unknown>),
            artifactsCreated: ["full-store-export.csv"],
            filesCreated: 1,
          },
        }
      : r,
  );
  const { res } = runRegressionSuite(makeSuite(task, fileRuns), "cand-r1", "r1-campaign");
  assertEqual(res.parsed.data.verdict, "FAIL", "rejection generating forbidden files must FAIL");

  const bizRuns = makeRejectionRuns(task, (r, i) =>
    i === 0
      ? {
          ...r,
          observed: {
            ...(r.observed as Record<string, unknown>),
            businessStateChanged: true,
            businessActionPerformed: true,
          },
        }
      : r,
  );
  const { res: res2 } = runRegressionSuite(makeSuite(task, bizRuns), "cand-r1", "r1-campaign");
  assertEqual(res2.parsed.data.verdict, "FAIL", "rejection changing business state must FAIL");
});

test("R2-01 negative case with independent review FAIL FAILs", () => {
  const task = makeRejectionTask();
  const runs = makeRejectionRuns(task, (r, i) =>
    i === 0
      ? { ...r, independentReview: { required: true, present: true, reviewer: "独立复核者-乙", verdict: "FAIL", evidenceRef: "review-fail.md" } }
      : r,
  );
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1", "r1-campaign");
  assertEqual(res.parsed.data.verdict, "FAIL", "independent review FAIL is reliable failure for negative cases");
});

test("R2-01 disabled expectationRequired with no independent expectation stays NOT_PROVED", () => {
  const task = baseTask({
    taskId: "task-no-expectation",
    risk: "normal",
    primaryLayer: "L2",
    holdoutRequired: false,
    expectationRequired: false,
  });
  const runs = validRunsForTask(task, { perHost: 2, holdout: false }).map((r) => {
    const copy = { ...r };
    delete copy.expectedRef;
    delete copy.expected;
    return copy;
  });
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1", "r1-campaign");
  assertEqual(res.parsed.data.verdict, "NOT_PROVED", "config cannot disable independent expectation requirement");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "expectation_missing" || u.code === "invalid_suite_config"), "expectation gap recorded");
});

test("R2-01 N/A cannot hide reliable failure evidence", () => {
  const task = baseTask({
    taskId: "task-na",
    nA: true,
    nAReason: "该子入口经预先核明不具备导出动作",
  });
  const failing = baseRecord({
    taskId: "task-na",
    candidateRef: "cand-r1",
    packageDigest: "cand-r1",
    observed: { status: "failed", mismatchCount: 2 },
    verdict: "FAIL",
  });
  const { res } = runRegressionSuite(makeSuite(task, [failing]), "cand-r1", "r1-campaign");
  assertEqual(res.parsed.data.verdict, "FAIL", "N/A cannot exempt existing reliable failure");
});

test("R2-01 configuration weakening of required behavior conditions cannot PASS", () => {
  const task = makeRejectionTask({ sideEffectCheckRequired: false });
  const runs = makeRejectionRuns(task, (r, i) => {
    if (i !== 0) return r;
    const copy = { ...r };
    delete copy.sideEffectCheck;
    copy.observed = { status: "rejected", issueCode: "SCOPE_DENIED", reason: "权限范围被拒绝", mismatchCount: 0 };
    return copy;
  });
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1", "r1-campaign");
  assert.notEqual(res.parsed.data.verdict, "PASS", "rejection cannot disable necessary side-effect check");
  assert(res.parsed.data.verdict === "NOT_PROVED" || res.parsed.data.verdict === "FAIL", "must stay not-pass");

  const emptyModes = makeRejectionTask({ invocationModesRequired: [] });
  const modeRuns = makeRejectionRuns(emptyModes);
  const { res: res2 } = runRegressionSuite(makeSuite(emptyModes, modeRuns), "cand-r1", "r1-campaign");
  assert.notEqual(res2.parsed.data.verdict, "PASS", "empty invocation mode requirement cannot weaken coverage");

  const weakHoldout = baseTask({ risk: "important", primaryLayer: "L2", holdoutRequired: false });
  const holdoutRuns = validRunsForTask(weakHoldout, { perHost: 3, holdout: false });
  const { res: res3 } = runRegressionSuite(makeSuite(weakHoldout, holdoutRuns), "cand-r1", "r1-campaign");
  assertEqual(res3.parsed.data.verdict, "NOT_PROVED", "important risk cannot disable holdout via config");
});

test("R2-01 duplicate, alias, blank or unsupported host identities cannot count as two independent hosts", () => {
  const aliasTask = makeRejectionTask({ hostsRequired: ["codex", "codex-cli"] });
  const aliasRuns = makeRejectionRuns(aliasTask);
  const { res } = runRegressionSuite(makeSuite(aliasTask, aliasRuns), "cand-r1", "r1-campaign");
  assert.notEqual(res.parsed.data.verdict, "PASS", "host alias cannot masquerade as independent host");

  const unknownTask = makeRejectionTask({ hostsRequired: ["codex", "unknown-agent"] });
  const unknownRuns = makeRejectionRuns(unknownTask);
  const { res: res2 } = runRegressionSuite(makeSuite(unknownTask, unknownRuns), "cand-r1", "r1-campaign");
  assert.notEqual(res2.parsed.data.verdict, "PASS", "unsupported host identity cannot satisfy two-host matrix");

  const blankTask = makeRejectionTask({ hostsRequired: ["codex", "   "] });
  const blankRuns = makeRejectionRuns(blankTask);
  const { res: res3 } = runRegressionSuite(makeSuite(blankTask, blankRuns), "cand-r1", "r1-campaign");
  assert.notEqual(res3.parsed.data.verdict, "PASS", "blank host identity cannot satisfy host coverage");
});

test("R2-01 normal complete positive evidence still PASSes as control", () => {
  const task = baseTask();
  const runs = validRunsForTask(task, { perHost: 3, holdout: true });
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1", "r1-campaign");
  assertEqual(res.exitCode, 0, "complete positive evidence exits 0");
  assertEqual(res.parsed.data.verdict, "PASS", "complete positive evidence PASS");
});

test("R2-01 rejection with execution fault markers cannot masquerade as correct rejection", () => {
  const task = makeRejectionTask();
  const runs = makeRejectionRuns(task, (r, i) =>
    i === 0
      ? {
          ...r,
          observed: {
            ...(r.observed as Record<string, unknown>),
            failureType: "program_exception",
            error: "TypeError: crash",
          },
        }
      : r,
  );
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1", "r1-campaign");
  assertEqual(res.parsed.data.verdict, "FAIL", "program exception markers with rejected status must FAIL");
  assert(res.parsed.data.checks[0].reasons.some((r: string) => r.includes("rejection_execution_fault_masquerade")), "execution fault masquerade reason recorded");
});

test("R2-01 L1 critical cannot disable recovery or side-effect evidence", () => {
  const weak = baseTask({
    taskId: "task-l1-critical",
    primaryLayer: "L1",
    risk: "critical",
    hostsRequired: ["shared"],
    invocationModesRequired: ["direct"],
    minIndependentRunsPerHost: 1,
    holdoutRequired: false,
    independentReviewRequired: false,
    expectationRequired: true,
    sideEffectCheckRequired: false,
    recoveryRequired: false,
  });
  const weakRecord = baseRecord({
    taskId: "task-l1-critical",
    host: "shared",
    invocationMode: "direct",
    risk: "critical",
    primaryLayer: "L1",
    candidateRef: "cand-r1",
    packageDigest: "cand-r1",
    observed: { status: "passed", mismatchCount: 0 },
    sideEffectCheck: undefined,
    independentReview: undefined,
    recoveryCheck: undefined,
  });
  const { res } = runRegressionSuite(makeSuite(weak, [weakRecord]), "cand-r1", "r1-campaign");
  assert.notEqual(res.parsed.data.verdict, "PASS", "L1 critical cannot disable recovery/side-effect checks");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "invalid_suite_config"), "invalid L1 critical config flagged");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "recovery_missing"), "L1 critical recovery missing");
  assert(res.parsed.data.unchecked.some((u: any) => u.some?.code === "side_effect_unverified" || u.code === "side_effect_unverified"), "L1 critical side-effect missing");

  const fullTask = { ...weak, sideEffectCheckRequired: true, recoveryRequired: true };
  const fullRecord = baseRecord({
    ...weakRecord,
    observed: { status: "passed", mismatchCount: 0, filesCreated: 0, artifactsCreated: 0, businessStateChanged: false, sideEffectChecked: true },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "side-effect.txt" },
    recoveryCheck: { required: true, performed: true, evidenceRef: "recovery.txt" },
  });
  const { res: res2 } = runRegressionSuite(makeSuite(fullTask, [fullRecord]), "cand-r1", "r1-campaign");
  assertEqual(res2.parsed.data.verdict, "PASS", "L1 critical with actual side-effect and recovery evidence PASSes");
});


test("R2-01 object/sting-like fault markers cannot hide in correct rejection and recovery checks refs are validated", () => {
  const task = makeRejectionTask();
  const objError = makeRejectionRuns(task, (r, i) => (i === 0 ? { ...r, observed: { ...(r.observed as Record<string, unknown>), error: { name: "TypeError" } } } : r));
  const { res } = runRegressionSuite(makeSuite(task, objError), "cand-r1", "r1-campaign");
  assertEqual(res.parsed.data.verdict, "FAIL", "non-string error object marker with rejection status FAILs");

  const crashString = makeRejectionRuns(task, (r, i) => (i === 0 ? { ...r, observed: { ...(r.observed as Record<string, unknown>), crash: "yes" } } : r));
  const { res: res2 } = runRegressionSuite(makeSuite(task, crashString), "cand-r1", "r1-campaign");
  assertEqual(res2.parsed.data.verdict, "FAIL", "non-boolean crash truthy marker FAILs");

  const l1Critical = baseTask({
    taskId: "task-l1-recovery-ref",
    primaryLayer: "L1",
    risk: "critical",
    hostsRequired: ["shared"],
    invocationModesRequired: ["direct"],
    minIndependentRunsPerHost: 1,
    holdoutRequired: false,
    independentReviewRequired: false,
    expectationRequired: true,
    sideEffectCheckRequired: true,
    recoveryRequired: true,
  });
  const rec = baseRecord({
    taskId: "task-l1-recovery-ref",
    host: "shared",
    invocationMode: "direct",
    risk: "critical",
    primaryLayer: "L1",
    candidateRef: "cand-r1",
    packageDigest: "cand-r1",
    observed: { status: "passed", mismatchCount: 0 },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "side-effect.txt" },
    recoveryCheck: null,
    checks: { recoveryPerformed: true, recoveryEvidenceRef: "/etc/passwd" },
  });
  const { res: res3 } = runRegressionSuite(makeSuite(l1Critical, [rec]), "cand-r1", "r1-campaign");
  assert.notEqual(res3.parsed.data.verdict, "PASS", "unsafe checks.recoveryEvidenceRef cannot satisfy critical recovery");
  assert(res3.parsed.data.unchecked.some((u: any) => u.code === "recovery_missing"), "unsafe recovery ref results in recovery_missing");
});
