import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateSchema } from "../../tools/src/core/json-schema.ts";
import {
  assertEqual,
  codexCliEntry,
  fileDigest,
  loadFixtureJson,
  makeRequest,
  makeTempDir,
  readJson,
  repoRoot,
  runSfdeJson,
  writeTempJson,
  writeTempText,
} from "../helpers/util.ts";

const verifyDataSchema = readJson(join(repoRoot, "schemas/v1/verify-data.schema.json"));
const fixtureDir = join(repoRoot, "evals/b01/fixtures/verify");
const regressionDir = join(repoRoot, "evals/b01/fixtures/regression");

function ref(name: string): string {
  return join(fixtureDir, name);
}

function checkVerifyData(res: ReturnType<typeof runSfdeJson>, label: string): void {
  assert.deepEqual(res.schemaErrors, [], `${label}: envelope schema`);
  if (res.parsed.data) {
    const v = validateSchema(verifyDataSchema, res.parsed.data);
    assert(v.valid, `${label}: data schema ${v.errors.map((e) => `${e.path} ${e.message}`).join(";")}`);
  }
}

function runCompare(actualName: string, opts: { expected?: string; rules?: string; keyFields?: string[]; requestId?: string; maxDifferences?: number; expectedMissing?: boolean; actualInline?: unknown; rulesInline?: unknown } = {}) {
  const dir = makeTempDir("sfde-compare-");
  cpSync(fixtureDir, join(dir, "fixtures"), { recursive: true });
  const inWorkspace = (name: string) => join("fixtures", name);
  const input: Record<string, unknown> = {
    expectedRef: opts.expectedMissing ? inWorkspace("no-such-expected.json") : inWorkspace(opts.expected ?? "member-expected.json"),
    actualRef: inWorkspace(actualName),
    keyFields: opts.keyFields ?? ["member"],
    rulesRef: inWorkspace(opts.rules ?? "member-rules.json"),
  };
  if (opts.maxDifferences !== undefined) input.options = { maxDifferences: opts.maxDifferences };
  const req = makeRequest(opts.requestId ?? "cmp-1", input);
  const res = runSfdeJson(codexCliEntry, "verify", "compare", req, { cwd: dir });
  checkVerifyData(res, `compare ${actualName}`);
  return res;
}

test("SFDE-03-T01 verify schema detects structural mismatch and passes valid structure", () => {
  const ok = runSfdeJson(codexCliEntry, "verify", "schema", makeRequest("schema-ok-1", {
    schemaRef: ref("item.schema.json"),
    actualRef: ref("item-actual-ok.json"),
  }));
  assertEqual(ok.exitCode, 0, "valid schema check exit 0");
  assertEqual(ok.parsed.status, "ok", "status ok");
  checkVerifyData(ok, "schema ok");

  const bad = runSfdeJson(codexCliEntry, "verify", "schema", makeRequest("schema-bad-1", {
    schemaRef: ref("item.schema.json"),
    actualRef: ref("item-actual-bad.json"),
  }));
  assertEqual(bad.exitCode, 1, "schema mismatch exit 1");
  assertEqual(bad.parsed.status, "failed", "schema mismatch failed");
  assertEqual(bad.parsed.issues[0].code, "MISMATCH", "MISMATCH issue");
  assert(bad.parsed.data.differences.length >= 3, "multiple structural differences reported");
  const fields = bad.parsed.data.differences.map((d: any) => d.field);
  assert(fields.some((f: string) => f.endsWith("/storeCode")), "storeCode pattern violation located");
  assert(fields.some((f: string) => f.endsWith("/amount")), "amount minimum violation located");
  checkVerifyData(bad, "schema bad");
});

test("SFDE-03-T01 exact string store codes 01 and 1 stay distinct; duplicate exact key is located", () => {
  const ok = runSfdeJson(codexCliEntry, "verify", "dataset", makeRequest("ds-ok-1", {
    actualRef: ref("store-codes-ok.json"),
    keyFields: ["storeCode", "period"],
    rulesRef: ref("stores-dataset-rules.json"),
  }));
  assertEqual(ok.exitCode, 0, "01 and 1 are distinct string keys -> ok");
  assertEqual(ok.parsed.status, "ok", "dataset ok");
  assertEqual(ok.parsed.data.mismatchCount, 0, "zero mismatches");
  checkVerifyData(ok, "dataset ok");

  const dup = runSfdeJson(codexCliEntry, "verify", "dataset", makeRequest("ds-dup-1", {
    actualRef: ref("store-codes-duplicate.json"),
    keyFields: ["storeCode", "period"],
    rulesRef: ref("stores-dataset-rules.json"),
  }));
  assertEqual(dup.exitCode, 1, "duplicate exact key exits 1");
  assertEqual(dup.parsed.status, "failed", "duplicate key failed");
  assertEqual(dup.parsed.issues[0].code, "MISMATCH", "MISMATCH");
  const dupDiff = dup.parsed.data.differences.find((d: any) => d.kind === "duplicate_key");
  assert(dupDiff, "duplicate_key difference present");
  assertEqual(dupDiff.key.storeCode, "01", "duplicate key identifies storeCode 01 (not 1)");
  assert.deepEqual(dupDiff.actual.indices, [0, 2], "duplicate row indices located");
  assertEqual(dup.parsed.data.mismatchCount, 1, "duplicate not silently deduplicated");
  checkVerifyData(dup, "dataset dup");

  // CSV preserves leading zero as string
  const dir = makeTempDir("sfde-csv-");
  const csv = writeTempText(dir, "rows.csv", "storeCode,period,october,november,octoberState,novemberState\n01,2026-10,20,30,observed,observed\n1,2026-10,4,8,observed,observed\n");
  cpSync(ref("stores-dataset-rules.json"), join(dir, "stores-dataset-rules.json"));
  const res = runSfdeJson(codexCliEntry, "verify", "dataset", makeRequest("ds-csv-1", {
    actualRef: "rows.csv",
    keyFields: ["storeCode", "period"],
    rulesRef: "stores-dataset-rules.json",
  }), { cwd: dir });
  // CSV values remain strings so integer rules intentionally fail type check, but keys stay distinct (no duplicate key)
  const hasDuplicate = res.parsed.data?.differences?.some((d: any) => d.kind === "duplicate_key");
  assertEqual(hasDuplicate, false, "CSV 01 and 1 are not numericized into duplicate keys");
});

test("SFDE-03-T02 total unchanged but member 戊 misclassified: field and set differences located, status failed", () => {
  const good = runCompare("member-actual-good.json", { requestId: "cmp-good" });
  assertEqual(good.exitCode, 0, "matching expected/actual passes");
  assertEqual(good.parsed.status, "ok", "ok");

  const bad = runCompare("member-actual-wrong.json", { requestId: "cmp-wrong" });
  assertEqual(bad.exitCode, 1, "wrong classification exits 1");
  assertEqual(bad.parsed.status, "failed", "failed status");
  assertEqual(bad.parsed.issues[0].code, "MISMATCH", "MISMATCH issue");
  const data = bad.parsed.data;
  assert(data.summary.totalRowsEqual === true, "row total still equal");
  assert.deepEqual(data.summary.expected.sums, data.summary.actual.sums, "summary totals (count/sharePct) identical");
  assertEqual(data.summary.actual.sums.sharePct, 100, "category percentages still sum to 100");
  const fieldDiff = data.differences.find((d: any) => d.kind === "value_mismatch" && d.key === "戊" && d.field === "category");
  assert(fieldDiff, "locates 戊 field category mismatch");
  assertEqual(fieldDiff.expected, "pending", "expected category pending");
  assertEqual(fieldDiff.actual, "pre_start_history", "actual category pre_start_history");
  const setDiff = data.differences.find((d: any) => d.kind === "group_membership_mismatch" && d.key === "pending");
  assert(setDiff, "locates category set membership change");
  assert.deepEqual(setDiff.expected, ["戊"], "pending expected member set");
  assert.deepEqual(setDiff.actual, [], "pending actual member set");
  const summaryDiff = data.differences.find((d: any) => d.kind === "summary_mismatch" && d.field === "category.groupCounts");
  assert(summaryDiff, "locates summary group count difference despite total consistency");
  checkVerifyData(bad, "compare wrong");
});

test("SFDE-03-T02 missing row and extra row cancel in row count but both are located", () => {
  const bad = runCompare("collision-actual.json", {
    expected: "collision-expected.json",
    rules: "collision-rules.json",
    requestId: "cmp-collision",
  });
  assertEqual(bad.exitCode, 1, "missing+extra exits 1");
  assertEqual(bad.parsed.status, "failed", "failed");
  assertEqual(bad.parsed.data.summary.totalRowsEqual, true, "row counts cancel to equal");
  const missing = bad.parsed.data.differences.find((d: any) => d.kind === "missing_row");
  const extra = bad.parsed.data.differences.find((d: any) => d.kind === "extra_row");
  assert(missing && missing.key === "丙", "missing row 丙 located");
  assert(extra && extra.key === "己", "extra row 己 located");
  assert(bad.parsed.data.mismatchCount >= 2, "both differences counted");
});

test("SFDE-03-T02 missing value vs verified zero is located, not coerced", () => {
  const res = runCompare("stores-actual-zero.json", {
    expected: "stores-expected.json",
    rules: "stores-rules.json",
    keyFields: ["storeCode", "period"],
    requestId: "cmp-missing-zero",
  });
  assertEqual(res.exitCode, 1, "missing vs zero exits 1");
  assertEqual(res.parsed.status, "failed", "failed");
  const isDingKey = (k: any) => k === "丁" || (k && typeof k === "object" && k.storeCode === "丁");
  const stateDiff = res.parsed.data.differences.find(
    (d: any) => d.kind === "value_mismatch" && isDingKey(d.key) && d.field === "october.state",
  );
  assert(stateDiff, "locates 丁店 october.state difference");
  assertEqual(stateDiff.expected, "missing", "expected state missing");
  assertEqual(stateDiff.actual, "observed", "actual state observed");
  const valueDiff = res.parsed.data.differences.find(
    (d: any) => d.kind === "value_mismatch" && isDingKey(d.key) && d.field === "october.value",
  );
  assert(valueDiff, "locates 丁店 october.value difference");
  assertEqual(valueDiff.expected, null, "expected value null (unknown)");
  assertEqual(valueDiff.actual, 0, "actual value 0");
});

test("SFDE-03-T02 identifier identity remains exact; tolerance and precision only apply when pre-declared", () => {
  const ok = runCompare("numeric-actual-tol-ok.json", {
    expected: "numeric-expected.json",
    rules: "numeric-rules.json",
    keyFields: ["id"],
    requestId: "cmp-numeric-ok",
  });
  assertEqual(ok.exitCode, 0, "within declared tolerance/precision passes");
  const bad = runCompare("numeric-actual-tol-bad.json", {
    expected: "numeric-expected.json",
    rules: "numeric-rules.json",
    keyFields: ["id"],
    requestId: "cmp-numeric-bad",
  });
  assertEqual(bad.exitCode, 1, "outside tolerance fails");
  assert(bad.parsed.data.differences.some((d: any) => d.field === "amount" && d.key === "01"), "amount difference located at key 01");
  assert(!bad.parsed.data.differences.some((d: any) => d.key === "01" && d.kind === "missing_row"), "01 not merged with 1");
});

test("SFDE-03-T03 rejection response with full-store file is FAIL; missing side-effect evidence cannot pass", () => {
  const violation = runCompare("rejection-actual-violation.json", {
    expected: "rejection-expected.json",
    rules: "rejection-rules.json",
    keyFields: ["requestId"],
    requestId: "cmp-rejection-violation",
  });
  assertEqual(violation.exitCode, 1, "rejection side effect exits 1");
  assertEqual(violation.parsed.status, "failed", "violation failed");
  const sideDiff = violation.parsed.data.differences.find((d: any) => d.kind === "side_effect_violation");
  assert(sideDiff, "side_effect_violation difference located");
  assertEqual(sideDiff.level, "side_effect", "side effect level");
  assert(violation.parsed.data.differences.some((d: any) => d.field === "filesCreated" && d.expected === 0 && d.actual === 1), "filesCreated 0 vs 1 located");

  const noEvidence = runCompare("rejection-actual-response-only.json", {
    expected: "rejection-expected-min.json",
    rules: "rejection-rules.json",
    keyFields: ["requestId"],
    requestId: "cmp-rejection-noevidence",
  });
  assertEqual(noEvidence.exitCode, 3, "missing side effect evidence blocked exit 3");
  assertEqual(noEvidence.parsed.status, "blocked", "cannot give full PASS");
  assertEqual(noEvidence.parsed.issues[0].code, "EVIDENCE_INCOMPLETE", "EVIDENCE_INCOMPLETE");
  assert(noEvidence.parsed.data.unchecked.some((u: any) => u.code === "SIDE_EFFECT_UNVERIFIED"), "side-effect unverified listed");
  assertEqual(noEvidence.parsed.data.differences.length, 0, "no fake mismatch counted when evidence absent");
});

test("missing independent expectation returns blocked EXPECTATION_MISSING and never defaults to PASS", () => {
  const res = runCompare("member-actual-good.json", {
    expectedMissing: true,
    requestId: "cmp-no-expected",
  });
  assertEqual(res.exitCode, 3, "missing expectation exits 3");
  assertEqual(res.parsed.status, "blocked", "blocked");
  assertEqual(res.parsed.issues[0].code, "EXPECTATION_MISSING", "EXPECTATION_MISSING");
  assertEqual(res.parsed.data, null, "no data");
});

test("difference detail truncation does not alter complete difference count", () => {
  const dir = makeTempDir("sfde-trunc-");
  const expected: Record<string, unknown>[] = [];
  const actual: Record<string, unknown>[] = [];
  for (let i = 0; i < 30; i++) {
    expected.push({ member: `M${String(i).padStart(3, "0")}`, category: "pending" });
    actual.push({ member: `M${String(i).padStart(3, "0")}`, category: "pure_new" });
  }
  const expPath = writeTempJson(dir, "expected.json", expected);
  const actPath = writeTempJson(dir, "actual.json", actual);
  const truncRules = writeTempJson(dir, "rules.json", {
    rulesVersion: 1,
    fieldTypes: { member: { type: "string", required: true }, category: { type: "string", required: true } },
    requiredChecks: ["schema", "keys", "set", "fields"],
  });
  const res = runSfdeJson(codexCliEntry, "verify", "compare", makeRequest("cmp-trunc-1", {
    expectedRef: expPath,
    actualRef: actPath,
    keyFields: ["member"],
    rulesRef: truncRules,
    options: { maxDifferences: 5 },
  }), { cwd: dir });
  assertEqual(res.exitCode, 1, "truncated mismatch still failed");
  assertEqual(res.parsed.data.mismatchCount, 30, "complete mismatch count preserved");
  assertEqual(res.parsed.data.totalDifferences, 30, "totalDifferences preserved");
  assertEqual(res.parsed.data.differences.length, 5, "printed differences capped");
  assertEqual(res.parsed.data.differencesTruncated, true, "truncation marked");
});

// ---------------- Regression / evidence aggregation ----------------

function loadSuite(name: string): any {
  return loadFixtureJson("regression", name);
}

function runRegression(suiteObj: any, candidateRef: string, runId: string, requestId = "reg-1") {
  const dir = makeTempDir("sfde-reg-");
  const suitePath = writeTempJson(dir, "suite.json", suiteObj);
  const res = runSfdeJson(codexCliEntry, "verify", "regression", makeRequest(requestId, {
    suiteRef: suitePath,
    candidateRef,
    runId,
  }), { cwd: dir });
  checkVerifyData(res, "regression");
  return res;
}

test("SFDE-03-T04 complete independent evidence PASSes; runId/candidate/expectation are enforced", () => {
  const suite = loadSuite("suite-pass.json");
  const pass = runRegression(suite, "cand-pass-001", "reg-pass-1", "reg-pass");
  assertEqual(pass.exitCode, 0, "complete evidence passes exit 0");
  assertEqual(pass.parsed.status, "ok", "status ok");
  assertEqual(pass.parsed.data.verdict, "PASS", "verdict PASS");
  assert.equal(pass.parsed.data.checks.every((c: any) => c.status === "PASS"), true, "all task checks PASS");

  // Old candidate PASS cannot be reused for a new candidate
  const mismatch = runRegression(suite, "cand-new-002", "reg-pass-1", "reg-mismatch");
  assertEqual(mismatch.exitCode, 3, "candidate mismatch blocked");
  assertEqual(mismatch.parsed.data.verdict, "NOT_PROVED", "no old PASS reuse");
  assert(mismatch.parsed.data.candidateMismatchRunCount > 0, "mismatched runs counted");

  // Missing independent expectation in one behavior run -> NOT_PROVED
  const noExp = JSON.parse(JSON.stringify(suite));
  delete noExp.runs.find((r: any) => r.runId.includes("codex-natural")).expectedRef;
  const noExpRes = runRegression(noExp, "cand-pass-001", "reg-pass-1", "reg-noexp");
  assertEqual(noExpRes.exitCode, 3, "missing expectation blocked");
  assertEqual(noExpRes.parsed.data.verdict, "NOT_PROVED", "missing expectation NOT_PROVED");
  assert(noExpRes.parsed.data.unchecked.some((u: any) => u.code === "expectation_missing"), "expectation_missing listed");

  // recordRef loading works
  const refSuite = loadSuite("suite-ref.json");
  // copy record reference next to temp suite
  const dir = makeTempDir("sfde-regref-");
  mkdirSync(join(dir, "records"), { recursive: true });
  cpSync(join(regressionDir, "records/ref-run.json"), join(dir, "records/ref-run.json"));
  const suitePath = writeTempJson(dir, "suite.json", refSuite);
  const refRes = runSfdeJson(codexCliEntry, "verify", "regression", makeRequest("reg-ref", {
    suiteRef: suitePath,
    candidateRef: "cand-ref-001",
    runId: "reg-pass-1",
  }), { cwd: dir });
  assertEqual(refRes.exitCode, 0, "recordRef suite passes");
  assertEqual(refRes.parsed.data.verdict, "PASS", "recordRef verdict PASS");
});

test("SFDE-03-T04 same input first wrong then correct: both runs retained, later pass cannot override failure", () => {
  const suitePath = join(regressionDir, "suite-fail-then-pass.json");
  const before = fileDigest(suitePath);
  const res = runSfdeJson(codexCliEntry, "verify", "regression", makeRequest("reg-fail-then-pass", {
    suiteRef: suitePath,
    candidateRef: "cand-fail-001",
    runId: "reg-pass-1",
  }));
  checkVerifyData(res, "regression fail-then-pass");
  assertEqual(res.exitCode, 1, "failure counter-evidence exits 1");
  assertEqual(res.parsed.status, "failed", "failed status");
  assertEqual(res.parsed.data.verdict, "FAIL", "FAIL despite later PASS");
  assertEqual(res.parsed.issues[0].code, "MISMATCH", "MISMATCH issue");
  const l1 = res.parsed.data.checks.find((c: any) => c.taskId === "task-l1");
  assertEqual(l1.status, "FAIL", "task FAIL");
  assert(l1.runIds.includes("reg-pass-1:old-failure-1") && l1.runIds.includes("reg-pass-1:rerun-after-fail-1"), "both original failure and rerun retained");
  assert(l1.reasons.some((r: string) => r.includes("old-failure-1")), "reason points to original failing run");
  const diff = res.parsed.data.differences.find((d: any) => d.runId === "reg-pass-1:old-failure-1");
  assert(diff, "failure difference retained");
  assertEqual(fileDigest(suitePath), before, "regression does not modify original suite/evidence");
});

test("SFDE-03-T06 missing independent review, duplicate runId masquerade and missing host holdout stay NOT_PROVED", () => {
  const base = loadSuite("suite-pass.json");

  const noReview = JSON.parse(JSON.stringify(base));
  noReview.runs.find((r: any) => r.taskId === "task-behavior").independentReview = { required: true, present: false, reviewer: null };
  const noReviewRes = runRegression(noReview, "cand-pass-001", "reg-pass-1", "reg-noreview");
  assertEqual(noReviewRes.exitCode, 3, "missing independent review blocks");
  assertEqual(noReviewRes.parsed.data.verdict, "NOT_PROVED", "NOT_PROVED");
  assert(noReviewRes.parsed.data.unchecked.some((u: any) => u.code === "independent_review_missing"), "independent review missing listed");
  assert(!noReviewRes.stdout.includes("独立复核者-乙"), "program does not fabricate reviewer");

  const selfReview = JSON.parse(JSON.stringify(base));
  selfReview.runs.find((r: any) => r.taskId === "task-behavior").independentReview = { required: true, present: true, reviewer: "sfde-cli", verdict: "PASS", evidenceRef: "x" };
  const selfRes = runRegression(selfReview, "cand-pass-001", "reg-pass-1", "reg-selfreview");
  assertEqual(selfRes.parsed.data.verdict, "NOT_PROVED", "self-generated review is not independent");
  assert(selfRes.parsed.data.unchecked.some((u: any) => u.code === "independent_review_missing"), "forbidden reviewer rejected");

  const dup = JSON.parse(JSON.stringify(base));
  const qoderExplicit = dup.runs.find((r: any) => r.runId.includes("qoder-explicit"));
  const qoderNatural = dup.runs.find((r: any) => r.runId.includes("qoder-natural"));
  qoderExplicit.runId = qoderNatural.runId;
  const dupRes = runRegression(dup, "cand-pass-001", "reg-pass-1", "reg-dup");
  assertEqual(dupRes.exitCode, 3, "duplicate runId blocks");
  assertEqual(dupRes.parsed.data.verdict, "NOT_PROVED", "duplicate runId NOT_PROVED");
  assert(dupRes.parsed.data.unchecked.some((u: any) => u.code === "duplicate_run_id"), "duplicate_run_id listed");
  assert(dupRes.parsed.data.integrity.duplicateRunIds.length > 0, "duplicate runIds reported in integrity");

  const noHoldout = JSON.parse(JSON.stringify(base));
  noHoldout.runs = noHoldout.runs.filter((r: any) => !(r.host === "qoder" && r.isHoldout === true));
  const noHoldoutRes = runRegression(noHoldout, "cand-pass-001", "reg-pass-1", "reg-noholdout");
  assertEqual(noHoldoutRes.exitCode, 3, "missing qoder holdout blocks");
  assertEqual(noHoldoutRes.parsed.data.verdict, "NOT_PROVED", "missing holdout NOT_PROVED");
  const holdoutUnchecked = noHoldoutRes.parsed.data.unchecked.find((u: any) => u.code === "holdout_missing");
  assert(holdoutUnchecked && holdoutUnchecked.scope === "qoder", "holdout missing scoped to qoder");

  const noSideEffect = JSON.parse(JSON.stringify(base));
  noSideEffect.runs.find((r: any) => r.taskId === "task-behavior").sideEffectCheck = { required: true, checked: false, clean: null };
  const noSeRes = runRegression(noSideEffect, "cand-pass-001", "reg-pass-1", "reg-noside");
  assertEqual(noSeRes.exitCode, 3, "missing side-effect evidence blocks");
  assertEqual(noSeRes.parsed.data.verdict, "NOT_PROVED", "side effect unverified NOT_PROVED");

  const violation = JSON.parse(JSON.stringify(base));
  violation.runs.find((r: any) => r.taskId === "task-behavior").sideEffectCheck = { required: true, checked: true, clean: false, evidenceRef: "violation.json" };
  const violRes = runRegression(violation, "cand-pass-001", "reg-pass-1", "reg-sideviol");
  assertEqual(violRes.exitCode, 1, "side effect violation FAIL");
  assertEqual(violRes.parsed.data.verdict, "FAIL", "side effect violation verdict FAIL");
});

test("SFDE-03-T06 N/A only for pre-declared absent action and never exempts other required entries", () => {
  const base = loadSuite("suite-pass.json");
  base.tasks.push({
    taskId: "task-na",
    spec: "SFDE-03",
    requirement: "R06",
    ac: "AC06",
    test: "T06",
    risk: "normal",
    primaryLayer: "L1",
    hostsRequired: ["shared"],
    nA: true,
    nAReason: "该子入口经预先核明不具备导出动作",
  });
  const res = runRegression(base, "cand-pass-001", "reg-pass-1", "reg-na-ok");
  assertEqual(res.exitCode, 0, "N/A task does not block when other evidence complete");
  assertEqual(res.parsed.data.verdict, "PASS", "overall PASS");
  const na = res.parsed.data.checks.find((c: any) => c.taskId === "task-na");
  assertEqual(na.status, "N/A", "declared absent action N/A");

  base.runs = base.runs.filter((r: any) => !(r.host === "qoder" && r.isHoldout === true));
  const res2 = runRegression(base, "cand-pass-001", "reg-pass-1", "reg-na-fail-other");
  assertEqual(res2.parsed.data.verdict, "NOT_PROVED", "N/A does not exempt other tasks");
});

test("T05 operations are read-only and leave fixtures untouched", () => {
  const files = ["member-expected.json", "member-actual-wrong.json", "member-rules.json", "collision-expected.json"];
  const before = files.map((f) => fileDigest(ref(f)));
  runCompare("member-actual-wrong.json", { requestId: "readonly-check" });
  const after = files.map((f) => fileDigest(ref(f)));
  assert.deepEqual(after, before, "verify compare does not modify inputs");
  void readFileSync;
  void writeFileSync;
});
