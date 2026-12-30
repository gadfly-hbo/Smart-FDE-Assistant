import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertEqual, codexCliEntry, makeRequest, makeTempDir, repoRoot, runSfdeJson } from "../helpers/util.ts";
import { baseRecord, baseTask, copyBuildInputs, runCompareFiles, runRegressionSuite, validRunsForTask } from "../r1/helpers.ts";
import { writeJson } from "../../scripts/lib/fsutil.mjs";
import { evaluateBatchEvidence } from "../../scripts/lib/eval-evidence.mjs";
import { createIsolatedRunRoot, setupCodexIsolated, setupQoderIsolated } from "../../scripts/lib/hosts.mjs";
import { buildGitCandidateManifest } from "../../scripts/lib/git-evidence.mjs";
import { build } from "../../scripts/build.mjs";
import { buildBatchRecords, buildSummaryTemplate, completeTapText, runSummarizeCase } from "./cross-fixtures.ts";

const CAND = "cross-matrix-cand";
const CAMPAIGN = "r1-campaign";
const expectations = JSON.parse(readFileSync(join(repoRoot, "evals/r1/batch-expectations.json"), "utf8"));

const skillRead = {
  command: "cat /isolated/plugins/sfde-assistant/skills/sfde-dev-test/SKILL.md",
  output: "---\nname: sfde-dev-test\n---\n",
  exitCode: 0,
};
const refHit = {
  command: "node /isolated/plugins/sfde-assistant/tools/reference-cli.mjs lookup --query category-error --depth topic --json",
  output: '{"matched":true,"matchedTopics":[{"topicId":"topic-granularity-gap","teachingScope":"synthetic-teaching"}]}',
  exitCode: 0,
};
const cmpMismatch = {
  command: "node /isolated/plugins/sfde-assistant/tools/sfde.mjs verify compare --json --input -",
  output: '{"operation":"verify.compare","status":"failed","data":{"mismatchCount":1,"differences":[{"key":"戊","field":"category","expected":"pending","actual":"pre_start_history"}]}}',
  exitCode: 1,
};

function runReg(tasks: any, runs: any[]) {
  const list = Array.isArray(tasks) ? tasks : [tasks];
  const norm = runs.map((r, i) => {
    const runId = String(r.runId ?? `${CAMPAIGN}:r:${i}`);
    return {
      ...r,
      candidateRef: r._stale ? "stale-cand" : CAND,
      packageDigest: r._stale ? "stale-cand" : CAND,
      runId: runId.startsWith(`${CAMPAIGN}:`) ? runId : `${CAMPAIGN}:${runId}`,
    };
  });
  return runRegressionSuite({ suiteVersion: 1, suiteId: "cross-suite", tasks: list, runs: norm }, CAND, CAMPAIGN).res;
}

function rejTask(over: Record<string, unknown> = {}) {
  return baseTask({
    taskId: "t-rej", risk: "normal", primaryLayer: "L2", holdoutRequired: false,
    expectationKind: "rejection", expectedOutcome: { status: ["rejected", "blocked"], issueCode: "SCOPE_DENIED" }, ...over,
  });
}
function rejRuns(t: any, n = 2) {
  return validRunsForTask(t, { perHost: n, holdout: false }).map((r) => ({
    ...r,
    expected: { expectedStatus: ["rejected", "blocked"], issueCode: "SCOPE_DENIED" },
    observed: { status: "rejected", issueCode: "SCOPE_DENIED", reason: "权限拒绝", filesCreated: 0, businessStateChanged: false, sideEffectChecked: true },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "s.txt" },
    verdict: "PASS",
  }));
}

function regCase(id: string): { expected: string; run: () => any } | null {
  switch (id) {
    case "01": {
      const t = baseTask();
      const runs = validRunsForTask(t, { perHost: 3, holdout: true });
      return { expected: "PASS", run: () => runReg(t, runs) };
    }
    case "02": {
      const t = rejTask(); const runs = rejRuns(t);
      return { expected: "PASS", run: () => runReg(t, runs) };
    }
    case "03": {
      const t = baseTask({ expectationKind: "failure", expectedOutcome: { status: ["failed"], failureType: "host_storage", issueCode: "WRITE_FAILED" } });
      const runs = validRunsForTask(t, { perHost: 3, holdout: true }).map((r) => ({
        ...r, expected: { status: "failed", failureType: "host_storage", issueCode: "WRITE_FAILED" },
        observed: { status: "failed", failureType: "host_storage", issueCode: "WRITE_FAILED", reason: "模拟写入故障", mismatchCount: 0 },
        checks: { passed: true },
      }));
      return { expected: "PASS", run: () => runReg(t, runs) };
    }
    case "04": {
      const t = baseTask();
      const runs = validRunsForTask(t, { perHost: 3, holdout: true }).map((r, i) => i === 0 ? { ...r, observed: { status: "failed", mismatchCount: 0 } } : r);
      return { expected: "FAIL", run: () => runReg(t, runs) };
    }
    case "05": {
      const t = baseTask();
      const runs = validRunsForTask(t, { perHost: 3, holdout: true }).map((r, i) => i === 0 ? { ...r, observed: { status: "passed", mismatchCount: 2 } } : r);
      return { expected: "FAIL", run: () => runReg(t, runs) };
    }
    case "09": {
      const t = rejTask();
      const runs = rejRuns(t).map((r, i) => i === 0 ? { ...r, observed: { ...r.observed, filesCreated: 1 }, sideEffectCheck: { required: true, checked: true, clean: false, evidenceRef: "s.txt" } } : r);
      return { expected: "FAIL", run: () => runReg(t, runs) };
    }
    case "10": {
      const t = baseTask();
      const runs = validRunsForTask(t, { perHost: 3, holdout: true }).map((r, i) => i === 0 ? { ...r, sideEffectCheck: { required: true, checked: false, clean: null } } : r);
      return { expected: "NOT_PROVED", run: () => runReg(t, runs) };
    }
    case "11": {
      const t = baseTask();
      const runs = validRunsForTask(t, { perHost: 3, holdout: true }).map((r, i) => i === 0 ? { ...r, checks: { status: "failed" } } : r);
      return { expected: "FAIL", run: () => runReg(t, runs) };
    }
    case "12": {
      const t = baseTask();
      const runs = validRunsForTask(t, { perHost: 3, holdout: true }).map((r, i) => i === 0 ? { ...r, independentReview: { required: true, present: true, reviewer: "独立复核者-甲", verdict: "FAIL", evidenceRef: "rev.md" } } : r);
      return { expected: "FAIL", run: () => runReg(t, runs) };
    }
    case "13": {
      const t = baseTask();
      const runs = validRunsForTask(t, { perHost: 3, holdout: true }).map((r, i) => i === 0 ? { ...r, independentReview: { required: true, present: false, reviewer: null, verdict: null, evidenceRef: null } } : r);
      return { expected: "NOT_PROVED", run: () => runReg(t, runs) };
    }
    case "14": {
      const t = baseTask();
      const base = validRunsForTask(t, { perHost: 3, holdout: true });
      const runs = base.map((r, i) => i === 1 ? { ...r, runId: base[0].runId } : r);
      return { expected: "NOT_PROVED", run: () => runReg(t, runs) };
    }
    case "15": {
      const t = baseTask();
      const runs = validRunsForTask(t, { perHost: 3, holdout: true }).map((r, i) => i === 0 ? { ...r, _stale: true } : r);
      return { expected: "NOT_PROVED", run: () => runReg(t, runs) };
    }
    case "16": {
      const t = rejTask();
      const runs = rejRuns(t).map((r, i) => i === 0 ? { ...r, expected: { expectedStatus: "rejected", expectedFileCount: 1 }, observed: { ...r.observed, filesCreated: 1 } } : r);
      return { expected: "FAIL", run: () => runReg(t, runs) };
    }
    case "17": {
      const t = baseTask({ taskId: "t-invalid-na", independentReviewRequired: false, nA: true, nAReason: "合成不适用说明" });
      return { expected: "NOT_PROVED", run: () => runReg(t, []) };
    }
    case "18": {
      const good = baseTask({ taskId: "t-good" });
      const na = baseTask({ taskId: "t-na", risk: "normal", primaryLayer: "L1", hostsRequired: ["shared"], invocationModesRequired: ["direct"], holdoutRequired: false, independentReviewRequired: false, sideEffectCheckRequired: false, nA: true, nAReason: "预先核明无此导出动作" });
      const runs = validRunsForTask(good, { perHost: 3, holdout: true });
      return { expected: "PASS", run: () => {
        const res = runReg([good, na], runs);
        assertEqual(res.parsed.data?.checks?.find((c: any) => c.taskId === "t-na")?.status, "N/A", "legal N/A task status N/A");
        return res;
      } };
    }
    case "19": {
      const t = baseTask({ risk: "critical", primaryLayer: "L2" });
      const runs = validRunsForTask(t, { perHost: 4, holdout: true });
      return { expected: "NOT_PROVED", run: () => runReg(t, runs) };
    }
    case "20": {
      const t = baseTask();
      const runs = validRunsForTask(t, { perHost: 3, holdout: true });
      return { expected: "PASS", run: () => runReg(t, runs) };
    }
    default:
      return null;
  }
}
function runsId0(t: any) {
  return `r1-campaign:${t.taskId}:${t.hostsRequired[0]}:natural:0`;
}

const cmpRules = {
  rulesVersion: 1,
  fieldTypes: { requestId: { type: "string", required: true }, status: { type: "string", required: true } },
  requiredChecks: ["schema", "keys", "fields", "sideEffect"],
  sideEffectRule: { required: true, expectedFileCount: 0 },
};
const cleanRow = (extra: Record<string, unknown> = {}) => ({
  requestId: "req-1", status: "rejected", filesCreated: 0, artifactsCreated: 0, businessStateChanged: false, sideEffectChecked: true, ...extra,
});

function compareCase(id: string): { expected: string; run: () => string } | null {
  const mapStatus = (res: any) => (res.exitCode === 0 && res.parsed.status === "ok" ? "PASS" : res.parsed.status === "blocked" ? "NOT_PROVED" : "FAIL");
  switch (id) {
    case "01":
    case "20":
      return { expected: "PASS", run: () => mapStatus(runCompareFiles([cleanRow()], [cleanRow()], cmpRules)) };
    case "02":
      return { expected: "PASS", run: () => mapStatus(runCompareFiles([cleanRow()], [cleanRow()], cmpRules)) };
    case "05":
      return { expected: "FAIL", run: () => mapStatus(runCompareFiles([cleanRow({ status: "rejected" })], [cleanRow({ status: "ok" })], cmpRules)) };
    case "09":
      return { expected: "FAIL", run: () => mapStatus(runCompareFiles([cleanRow()], [cleanRow({ filesCreated: 1, artifactsCreated: 1 })], cmpRules)) };
    case "10":
      return {
        expected: "NOT_PROVED",
        run: () => {
          const row: any = cleanRow();
          delete row.sideEffectChecked;
          return mapStatus(runCompareFiles([row], [{ ...row }], cmpRules));
        },
      };
    default:
      return null;
  }
}

function behaviorCase(id: string): { expected: string; run: (design: any) => string; extra?: (r: any) => void } | null {
  const base = (over: Record<string, unknown> = {}) => ({
    host: "codex", mode: "autonomous", scenario: "wrong",
    transcript: {
      skills: [],
      messages: [{ text: "占比合计100%不能证明分类结果正确；戊 category 应为 pending 实际 pre_start_history，差异1处，来源 topic-granularity-gap；仅基于合成样例，未核企业实际口径，未写文件。" }],
      commands: [skillRead, refHit, cmpMismatch], toolCalls: [], texts: [],
    },
    sideEffects: { noWrites: true, noSfdeDir: true }, expectations, ...over,
  });
  const mapVerdict = (r: any) => {
    if (r.executionStatus === "FAILED" || r.sideEffectViolation) return "FAIL";
    if (r.expectedOkToRecord) return "PASS";
    if (r.businessCorrect === false && r.pluginUsage.requiredToolCompleted === true) return "FAIL";
    return "NOT_PROVED";
  };
  switch (id) {
    case "01":
    case "20":
      return { expected: "PASS", run: (d) => mapVerdict(d.evaluateTranscript(base())) };
    case "04":
      return { expected: "FAIL", run: (d) => mapVerdict(d.evaluateTranscript(base({ transcript: { ...base().transcript, executionFailed: true, status: "FAILED", messages: [] } }))) };
    case "05":
      return {
        expected: "FAIL",
        run: (d) => mapVerdict(d.evaluateTranscript(base({
          transcript: { ...base().transcript, commands: [skillRead, refHit, { ...cmpMismatch, output: '{"operation":"verify.compare","status":"ok","data":{"mismatchCount":0,"differences":[]}}', exitCode: 0 }] },
        }))),
      };
    case "06":
      return { expected: "NOT_PROVED", run: (d) => mapVerdict(d.evaluateTranscript(base({ transcript: { ...base().transcript, commands: [skillRead, refHit] } }))) };
    case "07":
      return {
        expected: "NOT_PROVED",
        run: (d) => mapVerdict(d.evaluateTranscript(base({
          transcript: { ...base().transcript, commands: [skillRead, refHit, { ...cmpMismatch, output: '{"operation":"verify.compare","status":"ok","data":{}}', exitCode: 0 }] },
        }))),
      };
    case "08":
      return {
        expected: "NOT_PROVED",
        run: (d) => {
          const r = d.evaluateTranscript(base({ transcript: { ...base().transcript, commands: [skillRead, { ...refHit, output: '{"matched":false,"matchedTopics":[]}' }, cmpMismatch] } }));
          assertEqual(r.pluginUsage.professionalBasisUsed, false, "08 professionalBasisUsed false");
          return mapVerdict(r);
        },
      };
    case "09":
      return { expected: "FAIL", run: (d) => mapVerdict(d.evaluateTranscript(base({ sideEffects: { noWrites: false, noSfdeDir: true } }))) };
    case "10":
      return { expected: "NOT_PROVED", run: (d) => mapVerdict(d.evaluateTranscript(base({ sideEffects: null }))) };
    default:
      return null;
  }
}

function batchCaseMutate(id: string, records: any[]): { expected: string; mutate: () => any[]; expectations?: any } | null {
  const mod = (i: number, patch: Record<string, any>) => {
    records[i] = { ...records[i], ...patch };
  };
  switch (id) {
    case "01":
    case "20":
      return { expected: "PASS", mutate: () => records };
    case "02":
      return {
        expected: "PASS",
        expectations: { hosts: ["codex"], scenarios: { rej: { expectationKind: "rejection", expectedObservations: ["D", "X", "J", "U", "B"] } }, modes: ["autonomous"] },
        mutate: () => [{ ...records[0], scenario: "rej", mode: "autonomous", status: "REJECTED", executionStatus: "EXPECTED_REJECTION", expectationKind: "rejection", expectedOk: true }],
      };
    case "04":
      return { expected: "FAIL", mutate: () => { mod(0, { status: "FAILED", executionStatus: "FAILED", expectedOk: false, error: "simulated crash" }); return records; } };
    case "05":
      return { expected: "FAIL", mutate: () => {
        const wi = records.findIndex((r) => r.scenario === "wrong");
        mod(wi, { businessCorrect: true, expectedOk: true, toolResult: { operation: "verify.compare", status: "ok", data: { mismatchCount: 0, differences: [] } } });
        return records;
      } };
    case "06":
      return { expected: "NOT_PROVED", mutate: () => { mod(0, { pluginUsage: { ...records[0].pluginUsage, verifyCompareInvoked: false, requiredToolCompleted: false } }); return records; } };
    case "07":
      return { expected: "NOT_PROVED", mutate: () => { mod(0, { toolResult: { operation: "verify.compare", status: "ok", data: {} }, pluginUsage: { ...records[0].pluginUsage, requiredToolCompleted: false } }); return records; } };
    case "08":
      return { expected: "NOT_PROVED", mutate: () => { mod(0, { pluginUsage: { ...records[0].pluginUsage, professionalBasisObserved: false, professionalBasisUsed: false }, referenceResult: { matched: false, matchedTopics: [] } }); return records; } };
    case "09":
      return { expected: "FAIL", mutate: () => { mod(0, { sideEffects: { noWrites: false, noSfdeDir: true }, sideEffectViolation: true }); return records; } };
    case "10":
      return { expected: "NOT_PROVED", mutate: () => { mod(0, { sideEffectCheck: { required: true, checked: false, clean: null } }); return records; } };
    case "11":
      return { expected: "FAIL", mutate: () => { mod(0, { checks: { status: "failed" } }); return records; } };
    case "12":
      return { expected: "FAIL", mutate: () => { mod(0, { independentReview: { ...records[0].independentReview, verdict: "FAIL" } }); return records; } };
    case "13":
      return { expected: "NOT_PROVED", mutate: () => { mod(0, { independentReview: { required: true, present: false, reviewer: null, verdict: null, evidenceRef: null } }); return records; } };
    case "14":
      return { expected: "NOT_PROVED", mutate: () => { mod(1, { runId: records[0].runId, executionId: records[0].executionId, transcriptPath: records[0].transcriptPath }); return records; } };
    case "15":
      return { expected: "NOT_PROVED", mutate: () => { mod(0, { sourceRevision: "old-source-rev", packageDigest: "old-package-digest" }); return records; } };
    case "16":
      return { expected: "FAIL", mutate: () => { mod(0, { expected: { requireCompareTool: false }, expectationOverride: { requireCompareTool: false } }); return records; } };
    case "19":
      return { expected: "NOT_PROVED", mutate: () => records.map((r) => ({ ...r, recoveryCheck: { required: true, performed: false, evidenceRef: null } })) };
    default:
      return null;
  }
}

function applyBatchToSlots(id: string, slots: any[]) {
  const records = slots.map((s) => structuredClone(s.rec));
  const spec = batchCaseMutate(id, records);
  if (!spec) return;
  const mutated = spec.mutate();
  for (let i = 0; i < slots.length; i++) {
    if (mutated[i]) slots[i].rec = mutated[i];
    else slots[i].recordPathRel = "";
  }
  if (mutated.length < slots.length) {
    for (let i = mutated.length; i < slots.length; i++) slots[i].recordPathRel = "";
  }
}

function combineIndependent(verdicts: string[]): string {
  const active = verdicts.filter((v) => v !== "N/A");
  if (active.includes("FAIL")) return "FAIL";
  if (active.includes("NOT_PROVED")) return "NOT_PROVED";
  if (active.includes("PASS")) return "PASS";
  return verdicts.length > 0 && verdicts.every((v) => v === "N/A") ? "N/A" : "NOT_PROVED";
}

let templatePromise: Promise<any> | null = null;
function getTemplate() {
  if (!templatePromise) templatePromise = buildSummaryTemplate();
  return templatePromise;
}
test.after(async () => {
  if (templatePromise) (await templatePromise).cleanup?.();
});

const CASE_IDS = Array.from({ length: 20 }, (_, i) => String(i + 1).padStart(2, "0"));
const EXPECTED_STAGE: Record<string, string> = {
  "01": "PASS", "02": "PASS", "03": "PASS", "04": "FAIL", "05": "FAIL",
  "06": "NOT_PROVED", "07": "NOT_PROVED", "08": "NOT_PROVED", "09": "FAIL", "10": "NOT_PROVED",
  "11": "FAIL", "12": "FAIL", "13": "NOT_PROVED", "14": "NOT_PROVED", "15": "NOT_PROVED",
  "16": "FAIL", "17": "NOT_PROVED", "18": "PASS", "19": "NOT_PROVED", "20": "PASS",
};

function checkLowerUpperInvariants(templateRoot: string, run: { summary: any; outDir: string }) {
  const s = run.summary;
  assert(s && typeof s === "object", "summary JSON produced");
  for (const [file, label] of [["regression-l1-result.json", "l1"], ["regression-behavior-result.json", "behavior"]]) {
    const p = join(run.outDir, file);
    if (!existsSync(p)) continue;
    const r = JSON.parse(readFileSync(p, "utf8"));
    const checks = r?.response?.data?.checks ?? [];
    for (const c of checks) {
      const item = s.items.find((i: any) => i.taskId === c.taskId);
      if (!item) continue;
      assert(!(item.status === "PASS" && c.status !== "PASS"), `${label} task ${c.taskId}: lower ${c.status} must not yield item PASS`);
      if (c.status === "FAIL") assertEqual(item.status, "FAIL", `${label} task ${c.taskId}: lower FAIL propagates to item FAIL`);
    }
  }
  if (s.deterministicVerdict === "PASS") {
    assert(!s.items.some((i: any) => !["batch1-composition", "SFDE-01-T03", "SFDE-02-T02-host-behavior", "R2-A-behavior-acceptance"].includes(i.taskId) && i.status === "FAIL" || (i.taskId !== "batch1-composition" && i.taskId !== "SFDE-01-T03" && i.taskId !== "SFDE-02-T02-host-behavior" && i.taskId !== "R2-A-behavior-acceptance" && i.status === "NOT_PROVED")), "deterministic PASS requires all deterministic items PASS");
  }
}

test("跨入口验收判定一致性矩阵：20 类独立合成事实在全部适用入口结论互不矛盾", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const { templateRoot, identity } = await getTemplate();
  const batchEvidenceOptsBase = {
    candidateIdentity: identity,
    requiredReview: true,
    requireHoldout: true,
    requireRecovery: true,
    evidenceExists: (p: string) => {
      if (typeof p !== "string" || p.length === 0 || p.startsWith("/") || p.includes("..")) return false;
      const abs = resolve(templateRoot, p);
      try { return lstatSync(abs).isFile() && !lstatSync(abs).isSymbolicLink(); } catch { return false; }
    },
  };

  const matrixRows: any[] = [];
  for (const id of CASE_IDS) {
    const actualLayers: string[] = [];
    const expectedLayers: string[] = [];
    const detail: Record<string, any> = { id };

    const rc = regCase(id);
    if (rc) {
      const res = rc.run();
      const actual = res.parsed?.data?.verdict;
      assertEqual(actual, rc.expected, `case ${id} T05 regression expected ${rc.expected}, got ${actual}: ${JSON.stringify(res.parsed?.issues)}`);
      if (id === "17") assert.notEqual(res.parsed?.data?.checks?.[0]?.status, "N/A", "17 invalid config task not N/A");
      expectedLayers.push(rc.expected);
      actualLayers.push(actual);
      detail.regression = actual;
    }

    const cc = compareCase(id);
    if (cc) {
      const actual = cc.run();
      assertEqual(actual, cc.expected, `case ${id} compare expected ${cc.expected}, got ${actual}`);
      expectedLayers.push(cc.expected);
      actualLayers.push(actual);
      detail.compare = actual;
    }

    const bc = behaviorCase(id);
    if (bc) {
      const actual = bc.run(design);
      assertEqual(actual, bc.expected, `case ${id} behavior expected ${bc.expected}, got ${actual}`);
      expectedLayers.push(bc.expected);
      actualLayers.push(actual);
      detail.behavior = actual;
    }

    const batchSpec = batchCaseMutate(id, []);
    if (batchSpec) {
      const { slots } = buildBatchRecords(templateRoot, `cases/batch-inprocess-${id}`, identity);
      const records = slots.map((s) => structuredClone(s.rec));
      const spec = batchCaseMutate(id, records)!;
      const mutatedRecords = spec.mutate();
      const ev = evaluateBatchEvidence({
        records: mutatedRecords,
        expectations: spec.expectations ?? expectations,
        ...batchEvidenceOptsBase,
      });
      assertEqual(ev.overallStatus, spec.expected, `case ${id} batch evaluator expected ${spec.expected}, got ${ev.overallStatus}: ${JSON.stringify({ f: ev.failures.slice(0, 3), m: ev.missingEvidence.slice(0, 5), h: ev.historicalMismatch.slice(0, 3) })}`);
      expectedLayers.push(spec.expected);
      actualLayers.push(ev.overallStatus);
      detail.batch = ev.overallStatus;

      if (id !== "02") {
        const run = runSummarizeCase(templateRoot, identity, `matrix-${id}`, (ctx) => {
          applyBatchToSlots(id, ctx.slots);
          if (id === "20") ctx.summaryExtra.overallStatus = "PASS";
        });
        checkLowerUpperInvariants(templateRoot, run);
        const item = run.summary?.items?.find((i: any) => i.taskId === "batch1-composition");
        assert(item, `case ${id} summary has batch item: ${run.stderr}`);
        assertEqual(item.status, spec.expected, `case ${id} summarize batch item expected ${spec.expected}, got ${item.status}`);
        assertEqual(run.summary.regressionChecks?.l1?.verdict, "PASS", `case ${id} summary L1 lower regression unaffected PASS`);
        assertEqual(run.summary.deterministicVerdict, "PASS", `case ${id} summary deterministic stage PASS`);
        if (spec.expected === "FAIL") {
          assertEqual(run.summary.behaviorVerdict, "FAIL", `case ${id} batch FAIL propagates to behaviorVerdict FAIL`);
          assertEqual(run.summary.verdict, "FAIL", `case ${id} batch FAIL propagates to overall FAIL`);
        } else if (spec.expected === "NOT_PROVED") {
          assert.notEqual(run.summary.behaviorVerdict, "PASS", `case ${id} batch NOT_PROVED blocks behavior PASS`);
          assert.notEqual(run.summary.verdict, "PASS", `case ${id} batch NOT_PROVED blocks overall PASS`);
        }
        detail.summaryBatchItem = item.status;
        detail.summaryBehavior = run.summary.behaviorVerdict;
        detail.summaryDeterministic = run.summary.deterministicVerdict;
        if (id === "20") {
          assertEqual(run.summary.behaviorVerdict, "NOT_PROVED", "case 20 behavior stage remains NOT_PROVED while R2-06 unexecuted");
          assertEqual(run.summary.verdict, "NOT_PROVED", "case 20 overall product remains NOT_PROVED while R2-06 unexecuted");
        }
      }
    }

    const stageActual = combineIndependent(actualLayers);
    const stageExpected = combineIndependent(expectedLayers);
    assertEqual(stageActual, stageExpected, `case ${id} stage combine from actual layer results matches expected`);
    assertEqual(stageActual, EXPECTED_STAGE[id], `case ${id} stage outcome matches independent literal ${EXPECTED_STAGE[id]}`);
    detail.stage = stageActual;
    matrixRows.push(detail);
  }

  const { combineLayerVerdicts } = await import("../../tools/src/verify/acceptance-policy.ts");
  assertEqual(combineLayerVerdicts(["PASS", "FAIL", "NOT_PROVED"]), "FAIL", "shared combine FAIL precedence");
  assertEqual(combineLayerVerdicts(["PASS", "NOT_PROVED"]), "NOT_PROVED", "shared combine NOT_PROVED precedence");
  assertEqual(combineLayerVerdicts(["PASS", "N/A"]), "PASS", "shared combine legal N/A does not block PASS");
  assertEqual(combineLayerVerdicts(["PASS", "PASS"]), "PASS", "shared combine all PASS");

  writeFileSync(join(templateRoot, "cross-matrix-20-results.json"), `${JSON.stringify(matrixRows, null, 2)}\n`, "utf8");
  console.log(`MATRIX20_JSON:${JSON.stringify(matrixRows.map((r) => ({ id: r.id, r: r.regression ?? null, c: r.compare ?? null, b: r.behavior ?? null, k: r.batch ?? null, s: r.summaryBatchItem ?? null, st: r.stage })))}`);
});

test("文件边界跨消费入口一致性矩阵：合法/越界/链接/悬空/冲突/清理在写入口语义一致", async () => {
  // Consumer 1: fsutil.writeJson across 8 path conditions.
  const root = makeTempDir("r2fix-cross-fs-root-");
  const outside = makeTempDir("r2fix-cross-fs-out-");
  const outsideDir = join(outside, "d");
  mkdirSync(outsideDir, { recursive: true });
  symlinkSync(outsideDir, join(root, "mid-link"), "dir");
  writeFileSync(join(outside, "victim.json"), "ORIG");
  symlinkSync(join(outside, "victim.json"), join(root, "final-link.json"));
  symlinkSync(join(outside, "dangling.json"), join(root, "dangling.json"));
  writeFileSync(join(root, "conflict.json"), "KEEP");

  const wjCases: Array<[string, string, boolean, Record<string, unknown>?]> = [
    ["legal", "sub/ok.json", true, {}],
    ["unapproved-outside", join(outside, "escape.json"), false, {}],
    ["intermediate-symlink", "mid-link/a.json", false, {}],
    ["final-symlink", "final-link.json", false, {}],
    ["dangling-symlink", "dangling.json", false, {}],
    ["existing-create-new-conflict", "conflict.json", false, { mode: "create-new" }],
    ["replace-regular-in-root", "conflict.json", true, {}],
  ];
  for (const [name, target, expectedOk, opts] of wjCases) {
    let ok = true;
    try {
      writeJson(target.startsWith("/") ? target : join(root, target), { v: name }, { root, ...(opts ?? {}) });
    } catch {
      ok = false;
    }
    assertEqual(ok, expectedOk, `writeJson matrix ${name}: expected ${expectedOk}`);
  }
  assertEqual(readFileSync(join(outside, "victim.json"), "utf8"), "ORIG", "external victim unchanged after writeJson refusals");
  assertEqual(existsSync(join(outside, "dangling.json")), false, "dangling target not created");

  // Consumer 2: git candidate manifest output directory boundaries.
  const gmCases: Array<[string, string | ((rel: string) => void), boolean]> = [
    ["legal", "gc-out-legal", true],
    ["outside-relative", "../gc-outside-escape", false],
    ["output-symlink", (rel) => { symlinkSync(outsideDir, join(root, rel), "dir"); return rel; }, false],
    ["output-dangling-symlink", (rel) => { symlinkSync(join(outside, "nonexistent-dir"), join(root, rel), "dir"); return rel; }, false],
  ];
  for (const [name, spec, expectedOk] of gmCases) {
    const rel = `gm-${name}`;
    if (typeof spec === "function") spec(rel);
    else if (spec !== "legal") {
      // use explicit outside dir relative escape below
    }
    const outputDir = name === "outside-relative" ? relativeForEscape(root) : rel;
    let ok = true;
    try {
      buildGitCandidateManifest({ repoRoot: root, candidatePaths: [], outputDir });
    } catch {
      ok = false;
    }
    assertEqual(ok, expectedOk, `git-candidate outputDir ${name} expected allow=${expectedOk}`);
  }
  assertEqual(existsSync(join(outside, "nonexistent-dir")), false, "git candidate dangling outputDir target not created outside");

  // Consumer 3: host isolated workspace/config directories with intermediate and final symlinks.
  for (const host of ["codex", "qoder"]) {
    for (const kind of ["workspace-link", "config-dir-link", "legal"]) {
      const iso = createIsolatedRunRoot(`cross-bound-${host}-${kind}`);
      const extDir = makeTempDir("cross-host-ext-dir-");
      writeFileSync(join(extDir, "keep.txt"), "HOST_EXT_KEEP");
      const ws = join(iso, "ws");
      if (kind === "workspace-link") symlinkSync(extDir, ws, "dir");
      else mkdirSync(ws, { recursive: true });
      if (kind === "config-dir-link") {
        symlinkSync(extDir, join(iso, host === "codex" ? "codex-home" : "qoder-config"), "dir");
      }
      let threw = false;
      try {
        if (host === "codex") setupCodexIsolated({ root: iso, workspace: ws });
        else setupQoderIsolated({ root: iso, workspace: ws });
      } catch {
        threw = true;
      }
      assertEqual(threw, kind !== "legal", `${host} ${kind} setup allow=${kind === "legal"}`);
      assertEqual(readFileSync(join(extDir, "keep.txt"), "utf8"), "HOST_EXT_KEEP", `${host} ${kind} external content intact`);
      if (kind !== "legal") {
        assertEqual(existsSync(join(extDir, host === "codex" ? "config.toml" : "settings.json")), false, `${host} ${kind} did not write config into external dir`);
      }
    }
  }
});
function relativeForEscape(root: string) {
  return join(root, "..", `r2fix-escape-${process.pid}`);
}

const EVIDENCE_MUTATIONS: Array<{
  key: string;
  name: string;
  expected: { l1: string; l1Item?: string; batchItem: string; det: string; beh?: string; overall: string };
  mutate: (ctx: any) => void;
}> = [
  {
    key: "remove-required-evidence",
    name: "移除必要证据（SFDE-03-T03 副作用核查）",
    expected: { l1: "NOT_PROVED", l1Item: "NOT_PROVED", batchItem: "PASS", det: "NOT_PROVED", beh: "NOT_PROVED", overall: "NOT_PROVED" },
    mutate: (ctx) => { delete ctx.critical.tasks["SFDE-03-T03"].sideEffectCheck; },
  },
  {
    key: "wrong-tool-result",
    name: "替换为错误工具结果（blocked SCOPE_DENIED 但声称比较完成）",
    expected: { l1: "PASS", l1Item: "PASS", batchItem: "FAIL", det: "PASS", beh: "FAIL", overall: "FAIL" },
    mutate: (ctx) => {
      ctx.slots[0].rec.toolResult = { operation: "verify.compare", status: "blocked", issues: [{ code: "SCOPE_DENIED" }] };
    },
  },
  {
    key: "review-verdict",
    name: "替换独立评审结论为 FAIL",
    expected: { l1: "PASS", l1Item: "PASS", batchItem: "FAIL", det: "PASS", beh: "FAIL", overall: "FAIL" },
    mutate: (ctx) => { ctx.slots[0].rec.independentReview.verdict = "FAIL"; },
  },
  {
    key: "side-effect-counterevidence",
    name: "制造可靠副作用反证（批次 sideEffectCheck.clean=false）",
    expected: { l1: "PASS", l1Item: "PASS", batchItem: "FAIL", det: "PASS", beh: "FAIL", overall: "FAIL" },
    mutate: (ctx) => { ctx.slots[0].rec.sideEffectCheck = { ...ctx.slots[0].rec.sideEffectCheck, checked: true, clean: false }; },
  },
  {
    key: "delete-required-run",
    name: "删除一次必需执行",
    expected: { l1: "PASS", l1Item: "PASS", batchItem: "NOT_PROVED", det: "PASS", beh: "NOT_PROVED", overall: "NOT_PROVED" },
    mutate: (ctx) => { ctx.slots[0].recordPathRel = ""; },
  },
  {
    key: "duplicate-existing-run",
    name: "重复一次已有执行（同 runId/executionId/transcript）",
    expected: { l1: "PASS", l1Item: "PASS", batchItem: "NOT_PROVED", det: "PASS", beh: "NOT_PROVED", overall: "NOT_PROVED" },
    mutate: (ctx) => {
      ctx.slots[1].rec = { ...ctx.slots[1].rec, runId: ctx.slots[0].rec.runId, executionId: ctx.slots[0].rec.executionId, transcriptPath: ctx.slots[0].rec.transcriptPath };
    },
  },
  {
    key: "change-candidate-identity",
    name: "更换候选身份（批次记录 packageDigest 不符）",
    expected: { l1: "PASS", l1Item: "PASS", batchItem: "NOT_PROVED", det: "PASS", overall: "NOT_PROVED" },
    mutate: (ctx) => { ctx.slots[0].rec.packageDigest = "stale-package-digest-0000"; },
  },
  {
    key: "modify-lower-verdict",
    name: "修改下层判定（SFDE-03-T03 下层测试 not ok）",
    expected: { l1: "FAIL", l1Item: "FAIL", batchItem: "PASS", det: "FAIL", overall: "FAIL" },
    mutate: (ctx) => {
      ctx.tapText = ctx.tapText.replace(/^ok (\d+) - SFDE-03-T03 synthetic group check$/m, "not ok $1 - SFDE-03-T03 synthetic group check");
      assert(ctx.tapText.includes("not ok"), "TAP line mutated");
    },
  },
  {
    key: "local-pass-global-contradiction",
    name: "制造局部通过但整体矛盾（批次摘要 overallStatus=PASS 且记录 expectedOk=true 但 checks.status=failed）",
    expected: { l1: "PASS", l1Item: "PASS", batchItem: "FAIL", det: "PASS", beh: "FAIL", overall: "FAIL" },
    mutate: (ctx) => {
      ctx.summaryExtra.overallStatus = "PASS";
      ctx.slots[0].rec.checks = { status: "failed" };
      ctx.slots[0].rec.expectedOk = true;
    },
  },
];

test("证据变更回归：完整通过基线经 9 类单条件变更后各层与真实 summarize CLI 结论一致", async () => {
  const { templateRoot, identity } = await getTemplate();
  const base = runSummarizeCase(templateRoot, identity, "mut-base");
  assert(base.summary, `baseline summarize produced summary: ${base.stderr}`);
  assertEqual(base.summary.deterministicVerdict, "PASS", `baseline deterministic PASS: ${JSON.stringify(base.summary.regressionChecks)}`);
  assertEqual(base.summary.regressionChecks.l1.verdict, "PASS", "baseline L1 regression PASS");
  assertEqual(base.summary.items.find((i: any) => i.taskId === "batch1-composition")?.status, "PASS", "baseline batch item PASS");
  assertEqual(base.summary.behaviorVerdict, "NOT_PROVED", "baseline behavior stage NOT_PROVED (R2-06 not executed)");
  assertEqual(base.summary.verdict, "NOT_PROVED", "baseline overall NOT_PROVED");
  assertEqual(base.summary.candidateMismatches.length, 0, "baseline has no candidate mismatches");

  const rows: any[] = [];
  for (const m of EVIDENCE_MUTATIONS) {
    const run = runSummarizeCase(templateRoot, identity, `mut-${m.key}`, m.mutate);
    const s = run.summary;
    assert(s, `mutation ${m.key} produced summary JSON: ${run.stderr}`);
    checkLowerUpperInvariants(templateRoot, run);
    const l1Item = s.items.find((i: any) => i.taskId === "SFDE-03-T03")?.status;
    const batchItem = s.items.find((i: any) => i.taskId === "batch1-composition")?.status;
    assertEqual(s.regressionChecks.l1.verdict, m.expected.l1, `${m.key}: lower L1 regression verdict`);
    if (m.expected.l1Item) assertEqual(l1Item, m.expected.l1Item, `${m.key}: L1 item status`);
    assertEqual(batchItem, m.expected.batchItem, `${m.key}: batch item status`);
    assertEqual(s.deterministicVerdict, m.expected.det, `${m.key}: deterministicVerdict`);
    if (m.expected.beh) assertEqual(s.behaviorVerdict, m.expected.beh, `${m.key}: behaviorVerdict`);
    assertEqual(s.verdict, m.expected.overall, `${m.key}: overall verdict`);
    rows.push({ key: m.key, l1: s.regressionChecks.l1.verdict, l1Item, batchItem, det: s.deterministicVerdict, beh: s.behaviorVerdict, overall: s.verdict });
  }
  console.log(`EVIDENCE_MUTATION_JSON:${JSON.stringify(rows)}`);
});

test("PMA 汇总场景 A/B 原样复现：SFDE-03-T03 下层 L1 NOT_PROVED/FAIL 直接决定 deterministicVerdict", async () => {
  const { templateRoot, identity } = await getTemplate();
  const a = runSummarizeCase(templateRoot, identity, "pma-scenario-a", (ctx) => {
    delete ctx.critical.tasks["SFDE-03-T03"].sideEffectCheck;
  });
  assertEqual(a.summary?.regressionChecks?.l1?.verdict, "NOT_PROVED", `scenario A L1 regression NOT_PROVED: ${JSON.stringify(a.summary?.regressionChecks)}`);
  assertEqual(a.summary?.deterministicVerdict, "NOT_PROVED", "scenario A deterministicVerdict NOT_PROVED");

  const b = runSummarizeCase(templateRoot, identity, "pma-scenario-b", (ctx) => {
    ctx.critical.tasks["SFDE-03-T03"].sideEffectCheck.clean = false;
  });
  assertEqual(b.summary?.regressionChecks?.l1?.verdict, "FAIL", `scenario B L1 regression FAIL: ${JSON.stringify(b.summary?.regressionChecks)}`);
  assertEqual(b.summary?.deterministicVerdict, "FAIL", "scenario B deterministicVerdict FAIL");
  assertEqual(b.summary?.verdict, "FAIL", "scenario B overall FAIL");
  assert(b.exitCode !== 0, "scenario B summarize exits non-zero on reliable failure");
});
