import test from "node:test";
import assert from "node:assert/strict";
import { baseRecord, baseTask, runRegressionSuite, validRunsForTask, writeJsonFile } from "./helpers.ts";
import { assertEqual, codexCliEntry, makeRequest, makeTempDir, runSfdeJson } from "../helpers/util.ts";

function makeSuite(taskOverrides: Record<string, unknown> = {}, runs: Record<string, unknown>[]) {
  const task = baseTask(taskOverrides);
  return { suiteVersion: 1, suiteId: "r1-suite", tasks: [task], runs };
}

test("R1-02 observed failure contradicts declared PASS -> reliable FAIL", () => {
  const task = baseTask();
  const runs = validRunsForTask(task);
  runs[0] = { ...runs[0], verdict: "PASS", observed: { status: "failed", mismatchCount: 7 }, checks: { ok: false } };
  const { res } = runRegressionSuite(makeSuite({}, runs), "cand-r1");
  assertEqual(res.exitCode, 1, "observed failed contradiction must FAIL");
  assertEqual(res.parsed.status, "failed", "status failed");
  assertEqual(res.parsed.data.verdict, "FAIL", "verdict FAIL");
});

test("R1-02 PASS record missing observed/observedRef/evidence refs cannot PASS", () => {
  const task = baseTask({ primaryLayer: "L1", risk: "important", hostsRequired: ["shared"], invocationModesRequired: ["direct"], minIndependentRunsPerHost: 1, holdoutRequired: false, independentReviewRequired: false, sideEffectCheckRequired: false });
  const rec = baseRecord({
    taskId: "task-main",
    host: "shared",
    invocationMode: "direct",
    primaryLayer: "L1",
    observed: undefined,
    observedRef: undefined,
    evidenceRefs: [],
    independentReview: undefined,
    sideEffectCheck: undefined,
  });
  const { res } = runRegressionSuite(makeSuite(task, [rec]), "cand-r1");
  assertEqual(res.exitCode, 3, "missing actual evidence remains NOT_PROVED");
  assertEqual(res.parsed.data.verdict, "NOT_PROVED", "verdict NOT_PROVED");
  assert(res.parsed.data.unchecked.some((u: any) => /observed|actual_evidence|evidence/i.test(u.code)), "missing evidence unchecked reported");
});

test("R1-02 observedRef only without actual observation/evidence cannot PASS", () => {
  const task = baseTask({ primaryLayer: "L1", risk: "normal", hostsRequired: ["shared"], invocationModesRequired: ["direct"], minIndependentRunsPerHost: 1, holdoutRequired: false, independentReviewRequired: false, sideEffectCheckRequired: false });
  const rec = baseRecord({
    taskId: "task-main",
    host: "shared",
    invocationMode: "direct",
    primaryLayer: "L1",
    observed: undefined,
    observedRef: "missing-observed.json",
    evidenceRefs: ["evidence.txt"],
    independentReview: undefined,
    sideEffectCheck: undefined,
  });
  const { res } = runRegressionSuite(makeSuite(task, [rec]), "cand-r1");
  assertEqual(res.parsed.data.verdict, "NOT_PROVED", "observedRef alone without observed details is insufficient");
});

test("R1-02 independent review verdict FAIL is reliable FAIL even if record verdict PASS", () => {
  const task = baseTask();
  const runs = validRunsForTask(task, { perHost: 3, holdout: true });
  runs[0] = {
    ...runs[0],
    independentReview: { required: true, present: true, reviewer: "独立复核者-合成", verdict: "FAIL", evidenceRef: "review.md" },
  };
  const { res } = runRegressionSuite(makeSuite({}, runs), "cand-r1");
  assertEqual(res.exitCode, 1, "independent review FAIL must yield FAIL");
  assertEqual(res.parsed.data.verdict, "FAIL", "verdict FAIL");
});

test("R1-02 independent review without verdict or verifiable evidence stays NOT_PROVED", () => {
  const task = baseTask();
  const runs = validRunsForTask(task, { perHost: 3, holdout: true });
  runs[0] = {
    ...runs[0],
    independentReview: { required: true, present: true, reviewer: "独立复核者-合成", verdict: null, evidenceRef: null },
  };
  const { res } = runRegressionSuite(makeSuite({}, runs), "cand-r1");
  assert.notEqual(res.parsed.data.verdict, "PASS", "review without verdict/evidence cannot PASS");
  assertEqual(res.parsed.data.verdict, "NOT_PROVED", "NOT_PROVED");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "independent_review_missing" || u.code === "independent_review_unverifiable"), "review unchecked reported");
});

test("R1-02 invocation modes are checked per host", () => {
  const task = baseTask({ invocationModesRequired: ["natural", "explicit"] });
  const runs = [
    ...validRunsForTask(task, { hosts: ["codex"], perHost: 3, modes: ["natural"], holdout: true }),
    ...validRunsForTask(task, { hosts: ["qoder"], perHost: 3, modes: ["explicit"], holdout: true }),
  ];
  const { res } = runRegressionSuite(makeSuite({}, runs), "cand-r1");
  assert.notEqual(res.parsed.data.verdict, "PASS", "cross-host split modes must not count as complete");
  assertEqual(res.parsed.data.verdict, "NOT_PROVED", "NOT_PROVED");
  const modeErrors = res.parsed.data.unchecked.filter((u: any) => u.code === "missing_invocation_mode");
  assert(modeErrors.some((u: any) => String(u.scope).includes("codex") && String(u.reason).includes("explicit")), "codex missing explicit");
  assert(modeErrors.some((u: any) => String(u.scope).includes("qoder") && String(u.reason).includes("natural")), "qoder missing natural");
});

test("R1-02 suite cannot lower matrix min runs below risk floor", () => {
  const task = baseTask({ risk: "critical", primaryLayer: "L3", minIndependentRunsPerHost: 1, holdoutRequired: true });
  const runs = validRunsForTask(task, { perHost: 1, holdout: false });
  const { res } = runRegressionSuite(makeSuite(task, runs), "cand-r1");
  assertEqual(res.parsed.data.verdict, "NOT_PROVED", "floor 4 per host must be enforced");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "insufficient_runs"), "insufficient runs");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "invalid_suite_config"), "lowered config flagged");

  const task2 = baseTask({ risk: "important", primaryLayer: "L2", minIndependentRunsPerHost: 2 });
  const runs2 = validRunsForTask(task2, { perHost: 3, holdout: true });
  const { res: res2 } = runRegressionSuite(makeSuite(task2, runs2), "cand-r1");
  assertEqual(res2.parsed.data.verdict, "NOT_PROVED", "even with enough runs, lowered config cannot be accepted");
  assert(res2.parsed.data.unchecked.some((u: any) => u.code === "invalid_suite_config"), "invalid suite config flagged");
});

test("R1-02 holdout required by risk matrix; critical requires recovery per host", () => {
  const task = baseTask({ risk: "important", primaryLayer: "L2", holdoutRequired: false });
  const runsNoHoldout = validRunsForTask(task, { perHost: 3, holdout: false });
  const { res } = runRegressionSuite(makeSuite(task, runsNoHoldout), "cand-r1");
  assertEqual(res.parsed.data.verdict, "NOT_PROVED", "important risk requires holdout");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "holdout_missing"), "holdout missing");

  const crit = baseTask({ risk: "critical", primaryLayer: "L3" });
  const runsNoRecovery = validRunsForTask(crit, { perHost: 4, holdout: true, recovery: false });
  const { res: res2 } = runRegressionSuite(makeSuite(crit, runsNoRecovery), "cand-r1");
  assertEqual(res2.parsed.data.verdict, "NOT_PROVED", "critical risk requires recovery evidence");
  assert(res2.parsed.data.unchecked.some((u: any) => u.code === "recovery_missing"), "recovery missing");

  const runsComplete = validRunsForTask(crit, { perHost: 4, holdout: true, recovery: true });
  const { res: res3 } = runRegressionSuite(makeSuite(crit, runsComplete), "cand-r1");
  assertEqual(res3.parsed.data.verdict, "PASS", "complete critical evidence passes under matrix");
});

// R2-A 语义收紧：正确拒绝与预期故障分开声明；原混合 rejected/failed 用例改为 verified rejection 状态，
// 预期故障由 R2-01 expected fault 专用用例覆盖（测试预期修正依据见 R2-A 交付回执）。
test("R1-02 negative expected outcomes (expected rejection) are recognized as successful PASS", () => {
  const task = baseTask({ risk: "normal", primaryLayer: "L2", holdoutRequired: false, expectationKind: "rejection" });
  const baseRuns = validRunsForTask(task, { perHost: 2, holdout: false });
  const negativeRuns = baseRuns.map((r, i) => ({
    ...r,
    expected: { expectedStatus: ["rejected", "blocked"] },
    checks: { expectedRejection: true },
    observed: { status: i % 2 === 0 ? "rejected" : "blocked", mismatchCount: 0, rejected: true },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "side-effect.txt" },
    verdict: "PASS",
  }));
  const { res } = runRegressionSuite(makeSuite(task, negativeRuns), "cand-r1");
  assertEqual(res.exitCode, 0, "expected rejection/failure runs should PASS");
  assertEqual(res.parsed.data.verdict, "PASS", "negative expected semantics recognized");

  const unexpectedSuccess = negativeRuns.map((r, i) => (i === 0 ? { ...r, observed: { status: "ok", mismatchCount: 0 } } : r));
  const { res: res2 } = runRegressionSuite(makeSuite(task, unexpectedSuccess), "cand-r1");
  assertEqual(res2.parsed.data.verdict, "FAIL", "negative case that unexpectedly succeeded must FAIL");
});

test("R1-02 checks flags contradicting PASS are reliable failure; duplicate executionId not double counted", () => {
  const task = baseTask();
  const runs = validRunsForTask(task, { perHost: 3, holdout: true });
  const tampered = runs.map((r, i) => (i === 0 ? { ...r, checks: { ok: false } } : r));
  const { res } = runRegressionSuite(makeSuite({}, tampered), "cand-r1");
  assertEqual(res.parsed.data.verdict, "FAIL", "checks.ok=false with PASS is failure evidence");

  const dupExec = validRunsForTask(task, { perHost: 3, holdout: true });
  dupExec[2] = { ...dupExec[2], executionId: dupExec[0].executionId };
  const { res: res2 } = runRegressionSuite(makeSuite({}, dupExec), "cand-r1");
  assert.notEqual(res2.parsed.data.verdict, "PASS", "duplicate executionId must not count twice");
  assertEqual(res2.parsed.data.verdict, "NOT_PROVED", "NOT_PROVED due duplicate execution");
  assert(res2.parsed.data.unchecked.some((u: any) => u.code === "duplicate_execution_id"), "duplicate execution unchecked");
});

test("R1-02 L1 public branches must all be covered", () => {
  const task = baseTask({
    primaryLayer: "L1",
    risk: "important",
    hostsRequired: ["shared"],
    invocationModesRequired: ["direct"],
    minIndependentRunsPerHost: 1,
    holdoutRequired: false,
    independentReviewRequired: false,
    sideEffectCheckRequired: false,
    publicBranches: ["branch-a", "branch-b"],
  });
  const rec = baseRecord({
    taskId: "task-main",
    host: "shared",
    invocationMode: "direct",
    primaryLayer: "L1",
    branchId: "branch-a",
    runId: "r1-campaign:task-main:shared:direct:r0",
    independentReview: undefined,
    sideEffectCheck: undefined,
  });
  const { res } = runRegressionSuite(makeSuite(task, [rec]), "cand-r1");
  assertEqual(res.parsed.data.verdict, "NOT_PROVED", "missing public branch must be NOT_PROVED");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "public_branch_missing"), "public branch missing unchecked");
});

test("R1-02 complete matrix-conformant evidence still PASSes with independent review and holdout", () => {
  const task = baseTask({ risk: "important", primaryLayer: "L2" });
  const runs = validRunsForTask(task, { perHost: 3, holdout: true });
  const { res } = runRegressionSuite(makeSuite({}, runs), "cand-r1");
  assertEqual(res.exitCode, 0, "complete evidence exits 0");
  assertEqual(res.parsed.data.verdict, "PASS", "PASS");
});

test("R1-02 recordRef escaping approved location is blocked before access", () => {
  const root = makeTempDir("r1-reg-ref-");
  const dir = writeJsonFile(root, "allowed/suite.json", {
    suiteVersion: 1,
    suiteId: "r1-escape",
    tasks: [baseTask({ primaryLayer: "L1", hostsRequired: ["shared"], invocationModesRequired: ["direct"], minIndependentRunsPerHost: 1, holdoutRequired: false, independentReviewRequired: false, sideEffectCheckRequired: false })],
    runs: [{ recordRef: "../outside-record.json" }],
  });
  writeJsonFile(root, "outside-record.json", baseRecord({
    taskId: "task-main",
    host: "shared",
    invocationMode: "direct",
    primaryLayer: "L1",
    runId: "r1-campaign:task-main:shared:direct:r0",
    independentReview: undefined,
    sideEffectCheck: undefined,
  }));
  const res = runSfdeJson(
    codexCliEntry,
    "verify",
    "regression",
    makeRequest("r1-escape", { suiteRef: "suite.json", candidateRef: "cand-r1", runId: "r1-campaign" }),
    { cwd: dir.substring(0, dir.lastIndexOf("/")) },
  );
  assertEqual(res.exitCode, 3, "recordRef escaping approved location blocked exit 3");
  assertEqual(res.parsed.status, "blocked", "blocked status");
  assert(!res.stdout.includes(root), "outside path not disclosed");
});


test("R1-02 duplicate hostsRequired cannot bypass two-host matrix floor", () => {
  const task = baseTask({ hostsRequired: ["codex", "codex"] });
  const runs = validRunsForTask({ ...task, hostsRequired: ["codex", "qoder"] }, { perHost: 3, hosts: ["codex"], holdout: true });
  const padded = [...runs, { ...runs[0], runId: "r1-campaign:dup-host-pad", executionId: "exec-dup-host-pad" }];
  for (const r of padded) r.host = "codex";
  const { res } = runRegressionSuite(makeSuite(task, padded), "cand-r1");
  assert.notEqual(res.parsed.data.verdict, "PASS", "duplicate hosts cannot yield PASS");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "invalid_suite_config"), "duplicate hosts flagged invalid_suite_config");
});

test("R1-02 observed contradictory fields and record self-declared negative expectations cannot PASS", () => {
  const task = baseTask();
  const runs = validRunsForTask(task, { perHost: 3, holdout: true });
  const withNotOk = runs.map((r, i) => (i === 0 ? { ...r, observed: { status: "passed", ok: false, mismatchCount: 0 } } : r));
  const { res } = runRegressionSuite(makeSuite({}, withNotOk), "cand-r1");
  assert.notEqual(res.parsed.data.verdict, "PASS", "status passed + ok=false cannot PASS");
  assert(res.parsed.data.checks[0].status === "FAIL" || res.parsed.data.verdict === "FAIL" || res.parsed.data.verdict === "NOT_PROVED", "contradiction recorded as failure/not proved");

  const withRejected = runs.map((r, i) => (i === 0 ? { ...r, observed: { status: "passed", rejected: true, mismatchCount: 0 } } : r));
  const { res: res2 } = runRegressionSuite(makeSuite({}, withRejected), "cand-r1");
  assert.notEqual(res2.parsed.data.verdict, "PASS", "status passed + rejected=true cannot PASS");

  const selfNegative = runs.map((r) => ({
    ...r,
    checks: { expectedRejection: true },
    expected: { expectedStatus: ["rejected", "blocked"] },
    observed: { status: "failed", mismatchCount: 3, rejected: true },
    verdict: "PASS",
  }));
  const { res: res3 } = runRegressionSuite(makeSuite({}, selfNegative), "cand-r1");
  assertEqual(res3.parsed.data.verdict, "FAIL", "record self-declared negative with observed failed is failure counter-evidence");
});
