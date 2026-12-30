import test from "node:test";
import assert from "node:assert/strict";
import { baseRecord, baseTask, runRegressionSuite, validRunsForTask } from "../r1/helpers.ts";
import { assertEqual } from "../helpers/util.ts";

const CAND = "cand-fix";
const CAMPAIGN = "r1-campaign";

function runTasks(tasks: Record<string, unknown> | Record<string, unknown>[], runs: Record<string, unknown>[]) {
  const list = Array.isArray(tasks) ? tasks : [tasks];
  const normRuns = runs.map((r, i) => {
    const runId = String(r.runId ?? `${CAMPAIGN}:r:${i}`);
    return {
      ...r,
      candidateRef: CAND,
      packageDigest: CAND,
      runId: runId.startsWith(`${CAMPAIGN}:`) || runId === CAMPAIGN ? runId : `${CAMPAIGN}:${runId}`,
    };
  });
  return runRegressionSuite({ suiteVersion: 1, suiteId: "r2fix-suite", tasks: list, runs: normRuns }, CAND, CAMPAIGN).res;
}

function cleanRejectionTask(overrides: Record<string, unknown> = {}) {
  return baseTask({
    taskId: "task-rej",
    risk: "normal",
    primaryLayer: "L2",
    holdoutRequired: false,
    expectationKind: "rejection",
    expectedOutcome: { status: ["rejected", "blocked"], issueCode: "SCOPE_DENIED" },
    ...overrides,
  });
}

function cleanRejectionRuns(task: Record<string, unknown>, perHost = 2) {
  return validRunsForTask(task, { perHost, holdout: false }).map((r) => ({
    ...r,
    expected: { expectedStatus: ["rejected", "blocked"], issueCode: "SCOPE_DENIED" },
    observed: { status: "rejected", issueCode: "SCOPE_DENIED", reason: "权限拒绝", filesCreated: 0, businessStateChanged: false, sideEffectChecked: true },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "side.txt" },
    verdict: "PASS",
  }));
}

test("R2-01-FIX record.expected cannot raise task expectedFileCount to permit a created file", () => {
  const task = cleanRejectionTask();
  const runs = cleanRejectionRuns(task);
  runs[0] = {
    ...runs[0],
    expected: { expectedStatus: "rejected", expectedFileCount: 1 },
    observed: { status: "rejected", issueCode: "SCOPE_DENIED", filesCreated: 1, artifactsCreated: 1, businessStateChanged: false, sideEffectChecked: true },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "side.txt" },
    verdict: "PASS",
  };
  const res = runTasks(task, runs);
  assertEqual(res.parsed.data?.verdict, "FAIL", "record cannot relax side-effect quota via expected.expectedFileCount");
});

test("R2-01-FIX task-declared allowed output quota works when record agrees with authority", () => {
  const task = cleanRejectionTask({ expectedOutcome: { status: ["rejected"], expectedFileCount: 2 } });
  const runs = cleanRejectionRuns(task).map((r) => ({
    ...r,
    expected: { expectedStatus: "rejected", expectedFileCount: 2 },
    observed: { status: "rejected", issueCode: "SCOPE_DENIED", reason: "权限拒绝", filesCreated: 2, artifactsCreated: 2, businessStateChanged: false, sideEffectChecked: true },
  }));
  const res = runTasks(task, runs);
  assertEqual(res.parsed.data?.verdict, "PASS", "explicit task-allowed output count passes");
});

test("R2-01-FIX record expectation conflicting with authoritative task expectation cannot pass", () => {
  const task = cleanRejectionTask({ expectedOutcome: { status: ["rejected"], issueCode: "SCOPE_DENIED" } });
  const runs = cleanRejectionRuns(task);
  runs[0] = { ...runs[0], expected: { expectedStatus: "failed", issueCode: "TIMEOUT", expectedFileCount: 3 } };
  const res = runTasks(task, runs);
  assert.notEqual(res.parsed.data?.verdict, "PASS", "record conflict with task authority cannot pass");
});

test("R2-01-FIX checks.status=failed and all supported assertion-failure encodings are reliable failures across kinds", () => {
  const passTask = baseTask({ taskId: "t-pass" });
  for (const [label, patch] of [
    ["checks.status", { checks: { status: "failed" } }],
    ["checks.verdict", { checks: { verdict: "FAIL" } }],
    ["checks.mismatchCount", { checks: { mismatchCount: 2 } }],
    ["observed.verdict", { observed: { status: "passed", verdict: "FAIL", mismatchCount: 0 } }],
  ] as Array<[string, Record<string, unknown>]>) {
    const runs = validRunsForTask(passTask, { perHost: 3, holdout: true }).map((r, i) => (i === 0 ? { ...r, ...patch } : r));
    const res = runTasks(passTask, runs);
    assertEqual(res.parsed.data?.verdict, "FAIL", `${label} must be reliable failure on pass case`);
  }
  const rejTask = cleanRejectionTask();
  const rejRuns = cleanRejectionRuns(rejTask).map((r, i) => (i === 0 ? { ...r, checks: { status: "failed" } } : r));
  const rejRes = runTasks(rejTask, rejRuns);
  assertEqual(rejRes.parsed.data?.verdict, "FAIL", "checks.status=failed must fail correct-rejection case even with observed rejected");

  const faultTask = baseTask({ taskId: "t-fault", expectationKind: "failure", expectedOutcome: { status: ["failed"] } });
  const faultRuns = validRunsForTask(faultTask, { perHost: 3, holdout: true }).map((r, i) => ({
    ...r,
    checks: { passed: true },
    observed: i === 0 ? { status: "failed", mismatchCount: 0 } : { status: "failed", mismatchCount: 0 },
  }));
  faultRuns[1] = { ...faultRuns[1], checks: { status: "failed" } };
  const faultRes = runTasks(faultTask, faultRuns);
  assertEqual(faultRes.parsed.data?.verdict, "FAIL", "checks.status=failed must fail expected-fault acceptance too");
});

test("R2-01-FIX alternative legitimate result encodings yield consistent conclusions", () => {
  const task = baseTask({ taskId: "t-enc" });
  const baseRuns = validRunsForTask(task, { perHost: 3, holdout: true });
  const variants = [
    { status: "passed", mismatchCount: 0 },
    { verdict: "PASS", ok: true, passed: true },
    { status: "ok", match: true, mismatchCount: 0 },
  ];
  for (const [idx, observed] of variants.entries()) {
    const runs = baseRuns.map((r) => ({ ...r, observed }));
    const res = runTasks(task, runs);
    assertEqual(res.parsed.data?.verdict, "PASS", `positive encoding ${idx} PASS`);
  }
});

test("R2-01-FIX invalid suite config and nA together cannot yield PASS or N/A status", () => {
  const invalidNa = baseTask({
    taskId: "na-invalid",
    risk: "important",
    primaryLayer: "L2",
    hostsRequired: ["codex", "qoder"],
    invocationModesRequired: ["natural", "explicit"],
    independentReviewRequired: false,
    nA: true,
    nAReason: "预先核明该子入口不具备导出动作",
  });
  const res = runTasks(invalidNa, []);
  assertEqual(res.parsed.data?.verdict, "NOT_PROVED", "invalid config must not be erased by N/A");
  assert.notEqual(res.parsed.data?.checks?.[0]?.status, "N/A", "invalid config task cannot have N/A status");
});

test("R2-01-FIX legitimate N/A control and historical failure with later pass remain correct", () => {
  const goodTask = baseTask({ taskId: "task-good" });
  const naTask = baseTask({
    taskId: "task-na-ok",
    risk: "normal",
    primaryLayer: "L1",
    hostsRequired: ["shared"],
    invocationModesRequired: ["direct"],
    holdoutRequired: false,
    independentReviewRequired: false,
    sideEffectCheckRequired: false,
    nA: true,
    nAReason: "该子入口经预先核明不具备导出动作",
  });
  const goodRuns = validRunsForTask(goodTask, { perHost: 3, holdout: true });
  const res = runTasks([goodTask, naTask], goodRuns);
  assertEqual(res.parsed.data?.verdict, "PASS", "valid N/A alongside complete evidence does not block overall PASS");
  assertEqual(res.parsed.data?.checks?.find((c: any) => c.taskId === "task-na-ok")?.status, "N/A", "valid N/A status preserved");

  const failThenPass = validRunsForTask(goodTask, { perHost: 3, holdout: true });
  failThenPass.push(baseRecord({ taskId: "task-good", runId: `${CAMPAIGN}:old-fail`, executionId: "exec-old-fail", observed: { status: "failed", mismatchCount: 1 }, verdict: "FAIL" }));
  const res2 = runTasks(goodTask, failThenPass);
  assertEqual(res2.parsed.data?.verdict, "FAIL", "historical failure is not erased by later pass");
});
