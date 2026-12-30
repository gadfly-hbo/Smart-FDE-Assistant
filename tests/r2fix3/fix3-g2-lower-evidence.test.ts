import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness } from "../r2fix2/helpers.ts";

test("FIX3-02 Critical L1 单元：恢复明细、预期拒绝与恢复退出码分别判定；缺恢复证据 NOT_PROVED", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const mk = (detail: any, extra: Record<string, any> = {}) => ({
    taskId: "C04-CONTRACT", ok: true,
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "ev.json" },
    recoveryCheck: { required: true, performed: true, evidenceRef: "ev.json" },
    detail,
    ...extra,
  });
  assert.equal(policy.evaluateCriticalTaskEvidence(mk({ failureExit: 3, recoveryExit: 0 })).verdict, "PASS", "expected non-zero failure probe exit + recovery 0 PASS");
  assert.equal(policy.evaluateCriticalTaskEvidence(mk({ violationExit: 1, cleanExit: 0, recoveredExit: 0 }, { taskId: "SFDE-03-T03" })).verdict, "PASS", "expected violation exit 1 + recoveredExit 0 PASS");

  assert.equal(policy.evaluateCriticalTaskEvidence(mk({ failureExit: 3, recoveryExit: 1 })).verdict, "FAIL", "recoveryExit=1 must FAIL");
  assert.equal(policy.evaluateCriticalTaskEvidence(mk({ recoveredExit: 1, violationExit: 1 }, { taskId: "SFDE-03-T03" })).verdict, "FAIL", "recoveredExit=1 must FAIL");
  assert.equal(policy.evaluateCriticalTaskEvidence(mk({ recoveredOk: false }, { taskId: "SFDE-01-T01" })).verdict, "FAIL", "recoveredOk=false must FAIL");
  assert.equal(policy.evaluateCriticalTaskEvidence(mk({ failureExit: 0, recoveryExit: 0 })).verdict, "FAIL", "negative probe failureExit=0 contradicts expected rejection");
  assert.equal(policy.evaluateCriticalTaskEvidence(mk({ corruptOk: true, recoveredOk: true }, { taskId: "SFDE-01-T01" })).verdict, "FAIL", "corruptOk=true contradicts corruption detection");

  const noRec = mk({ failureExit: 3, recoveryExit: 0 });
  delete (noRec as any).recoveryCheck;
  assert.equal(policy.evaluateCriticalTaskEvidence(noRec).verdict, "NOT_PROVED", "missing recoveryCheck must NOT_PROVED");
  const recNotPerformed = mk({ failureExit: 3, recoveryExit: 0 });
  recNotPerformed.recoveryCheck.performed = false;
  assert.notEqual(policy.evaluateCriticalTaskEvidence(recNotPerformed).verdict, "PASS", "recoveryCheck.performed=false cannot PASS");

  const recReqFlag = mk({ failureExit: 3, recoveryExit: 0 }, { recoveryCheckRequired: true });
  delete (recReqFlag as any).recoveryCheck;
  assert.equal(policy.evaluateCriticalTaskEvidence(recReqFlag).verdict, "NOT_PROVED", "explicit recoveryCheckRequired missing -> NOT_PROVED");
});

test("FIX3-02 生命周期单元：明确错误记录、企业文件改动、隔离清理失败均判 FAIL/NOT_PROVED", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const base = () => ({
    localLifecycleOk: true, personalConfigUnchanged: true, ok: true,
    results: {
      codex: { localLifecycleStatus: "PASS", tempRootCleaned: true, errors: [], steps: { enterpriseFile: { unchanged: true, noSfdeWorkspaceInWorkspace: true } } },
      qoder: { localLifecycleStatus: "PASS", tempRootCleaned: true, errors: [], steps: { enterpriseFile: { unchanged: true, noSfdeWorkspaceInWorkspace: true } } },
    },
  });
  assert.equal(policy.evaluateLifecycleLocalEvidence(base()).verdict, "PASS", "clean lifecycle PASS");
  const e1 = base(); (e1.results.codex as any).errors.push("host load failed explicitly");
  assert.equal(policy.evaluateLifecycleLocalEvidence(e1).verdict, "FAIL", "non-empty errors with claimed PASS -> FAIL");
  const e2 = base(); e2.results.qoder.steps.enterpriseFile.unchanged = false;
  assert.equal(policy.evaluateLifecycleLocalEvidence(e2).verdict, "FAIL", "enterpriseFile.unchanged=false -> FAIL");
  const e3 = base(); e3.results.codex.steps.enterpriseFile.noSfdeWorkspaceInWorkspace = false;
  assert.equal(policy.evaluateLifecycleLocalEvidence(e3).verdict, "FAIL", "unexpected .sfde workspace -> FAIL");
  const e4 = base(); e4.results.codex.tempRootCleaned = false;
  assert.notEqual(policy.evaluateLifecycleLocalEvidence(e4).verdict, "PASS", "tempRootCleaned=false cannot PASS");
});

test("FIX3-02 真实 summarize CLI：长流缺 scenarios/summaryComplete=false/恢复 0 事件、L1 恢复失败与失效/历史引用全部不能 PASS", async () => {
  const h = await createHarness();
  try {
    const baseOk = h.runCase("fix3-g2-base-ok");
    assert.equal(baseOk.summary?.deterministicVerdict, "PASS", `baseline det PASS: ${JSON.stringify(baseOk.summary?.lowerEvidenceChecks)}`);

    const streamCases: Array<[string, (ctx: any) => void]> = [
      ["pop-scenarios", (ctx) => { delete ctx.stream.scenarios; }],
      ["empty-scenarios", (ctx) => { ctx.stream.scenarios = []; }],
      ["long-summary-incomplete", (ctx) => {
        const sc = ctx.stream.scenarios.find((s: any) => s.n === 20000 || s.label === "long20000");
        Object.assign(sc, { readbackCount: 0, summaryComplete: false, writeFailures: 2 });
      }],
      ["crash-zero-recovered", (ctx) => {
        const sc = ctx.stream.scenarios.find((s: any) => s.kind === "abnormal_exit");
        Object.assign(sc, { completedEventsRecovered: 0, tornTailDetected: false });
      }],
      ["no-checks-with-fact-fail", (ctx) => { delete ctx.stream.checks; ctx.stream.scenarios.find((s: any) => s.kind === "scale").eventsFullyMatched = false; }],
      ["scale-readback-mismatch", (ctx) => { ctx.stream.scenarios.find((s: any) => s.kind === "scale").readbackCount = 5; }],
    ];
    for (const [label, fn] of streamCases) {
      const r = h.runCase(`fix3-g2-stream-${label}`, fn);
      assert.notEqual(r.summary?.deterministicVerdict, "PASS", `stream ${label} must not PASS (got ${r.summary?.deterministicVerdict})`);
    }

    const l1Cases: Array<[string, (ctx: any) => void, string?]> = [
      ["missing-recovery-check", (ctx) => { delete ctx.critical.tasks["SFDE-01-T01"].recoveryCheck; }, "NOT_PROVED"],
      ["recoveredOk-false", (ctx) => { ctx.critical.tasks["SFDE-01-T01"].detail.recoveredOk = false; }, "FAIL"],
      ["recoveryExit-1", (ctx) => { ctx.critical.tasks["C04-CONTRACT"].detail.recoveryExit = 1; }, "FAIL"],
      ["l1-ref-missing-file", (ctx) => {
        for (const k of ["sideEffectCheck", "recoveryCheck"]) ctx.critical.tasks["SFDE-01-T01"][k].evidenceRef = "nothing/nonexistent-evidence-xyz.json";
      }, "NOT_PROVED"],
      ["l1-ref-historical-candidate", (ctx) => {
        for (const k of ["sideEffectCheck", "recoveryCheck"]) ctx.critical.tasks["SFDE-01-T01"][k].evidenceRef = "evals/runs/r2-a/l1-critical-evidence.json";
      }, "NOT_PROVED"],
    ];
    for (const [label, fn, expected] of l1Cases) {
      const r = h.runCase(`fix3-g2-l1-${label}`, fn);
      assert.equal(r.summary?.deterministicVerdict, expected, `L1 ${label} det expected ${expected} (got ${r.summary?.deterministicVerdict}, checks=${JSON.stringify(r.summary?.lowerEvidenceChecks?.criticalL1)})`);
      if (expected === "FAIL") assert.notEqual(r.exitCode, 0, `${label} FAIL exit non-zero`);
    }

    const lcCases: Array<[string, (ctx: any) => void]> = [
      ["lc-errors-nonempty", (ctx) => { ctx.lifecycle.results.codex.errors = ["offline step explicitly failed"]; }],
      ["lc-enterprise-file-changed", (ctx) => { ctx.lifecycle.results.codex.steps.enterpriseFile.unchanged = false; }],
    ];
    for (const [label, fn] of lcCases) {
      const r = h.runCase(`fix3-g2-lc-${label}`, fn);
      assert.notEqual(r.summary?.deterministicVerdict, "PASS", `${label} must not PASS`);
    }
  } finally { h.cleanup(); }
});

test("FIX3-02 真实 summarize CLI：evidenceRef 指向存在的历史候选文件/不可解析文件/矛盾内容均不能 PASS", async () => {
  const h = await createHarness();
  try {
    const histPath = join(h.templateRoot, "historical-other-candidate-l1.json");
    const histObj = {
      sourceRevision: "old-candidate-source-rev", packageDigest: "old-package-digest", candidateIdentityDigest: "a".repeat(64),
      tasks: { "SFDE-01-T01": { ok: true, sideEffectCheck: { checked: true, clean: true }, recoveryCheck: { performed: true } } },
    };
    writeFileSync(histPath, JSON.stringify(histObj));
    writeFileSync(join(h.templateRoot, "broken-json-ref.json"), "{not valid json");
    const contradictPath = join(h.templateRoot, "contradicting-side-effect.json");
    writeFileSync(contradictPath, JSON.stringify({
      ...h.identity,
      sourceRevision: h.identity.sourceRevision, packageDigest: h.identity.packageDigest, candidateIdentityDigest: h.identity.identityDigest,
      tasks: { "SFDE-01-T01": { ok: false, sideEffectCheck: { checked: true, clean: false }, recoveryCheck: { performed: false } } },
    }));

    const rHist = h.runCase("fix3-g2-ref-existing-historical", (ctx) => {
      for (const k of ["sideEffectCheck", "recoveryCheck"]) ctx.critical.tasks["SFDE-01-T01"][k].evidenceRef = "historical-other-candidate-l1.json";
    });
    assert.equal(rHist.summary?.deterministicVerdict, "NOT_PROVED", `existing historical-candidate ref must NOT_PROVED (got ${rHist.summary?.deterministicVerdict})`);

    const rBroken = h.runCase("fix3-g2-ref-unparseable", (ctx) => {
      ctx.critical.tasks["SFDE-01-T01"].sideEffectCheck.evidenceRef = "broken-json-ref.json";
    });
    assert.notEqual(rBroken.summary?.deterministicVerdict, "PASS", "unparseable evidenceRef must not PASS");

    const rContra = h.runCase("fix3-g2-ref-contradicting", (ctx) => {
      ctx.critical.tasks["SFDE-01-T01"].sideEffectCheck.evidenceRef = "contradicting-side-effect.json";
    });
    assert.notEqual(rContra.summary?.deterministicVerdict, "PASS", "contradicting evidenceRef content must not PASS");
  } finally { h.cleanup(); }
});
