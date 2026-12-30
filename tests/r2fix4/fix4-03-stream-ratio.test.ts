import test from "node:test";
import assert from "node:assert/strict";
import { evaluateStreamEvidence } from "../../tools/src/verify/acceptance-policy.ts";
import { createHarness } from "../r2fix2/helpers.ts";

function mkStream(over: Record<string, any> = {}) {
  const emBase: any = {
    sharedPath: "tools/lib/verify/stream.mjs", host: "codex",
    packageRootRelative: "build/packages/codex/marketplace/plugins/sfde-assistant",
    path: "build/packages/codex/marketplace/plugins/sfde-assistant/tools/lib/verify/stream.mjs",
    sha256: "a".repeat(64), sourceRevision: "src", packageDigest: "pkg", candidateIdentityDigest: "cid", evaluationLogicDigest: "logic",
  };
  const s: any = {
    ok: true,
    executedModule: { ...emBase, child: { ...emBase, helper: "tests/helpers/stream-child.ts" } },
    checks: { growthRatioOk: true, allScaleComplete: true, summaryWrittenOnce: true, writeFullVisible: true, toolCorrectionDistinct: true, abnormalExitRecovered: true },
    ratios: { "N2000/N1000": 2.0, "N4000/N2000": 2.0 },
    scenarios: [
      { kind: "scale", label: "N1000", n: 1000, readbackCount: 1000, totalBytesWritten: 12000, eventsFullyMatched: true, summaryWriteCalls: 1, summaryComplete: true, writeFailures: 0 },
      { kind: "scale", label: "N2000", n: 2000, readbackCount: 2000, totalBytesWritten: 24000, eventsFullyMatched: true, summaryWriteCalls: 1, summaryComplete: true, writeFailures: 0 },
      { kind: "scale", label: "N4000", n: 4000, readbackCount: 4000, totalBytesWritten: 48000, eventsFullyMatched: true, summaryWriteCalls: 1, summaryComplete: true, writeFailures: 0 },
      { kind: "scale", label: "long20000", n: 20000, readbackCount: 20000, totalBytesWritten: 240000, eventsFullyMatched: true, summaryWriteCalls: 1, summaryComplete: true, writeFailures: 0 },
      { kind: "write_full", complete: false, writeFailures: 2, failureClass: "host_storage" },
      { kind: "agent_tool_correction", complete: true, writeFailures: 0, toolCorrections: 10, summaryComplete: true },
      { kind: "abnormal_exit", signal: "SIGKILL", summaryPresentAfterCrash: false, completedEventsRecovered: 30, lastCompleteSeq: 30, tornTailDetected: true },
    ],
  };
  for (const [k, v] of Object.entries(over)) {
    if (k === "ratios") s.ratios = { ...s.ratios, ...v };
    else if (k === "checks") s.checks = { ...s.checks, ...v };
    else s[k] = v;
  }
  return s;
}
const scale = (s: any, n: number) => s.scenarios.find((x: any) => x.kind === "scale" && x.n === n);

test("FIX4-03 单元：从原始 totalBytesWritten 重新计算增长比例，声明比例与 checks.growthRatioOk 必须与重算一致", () => {
  assert.equal(evaluateStreamEvidence(mkStream()).verdict, "PASS", "baseline real-shaped measurement PASS");

  const f01 = mkStream({ ratios: { "N4000/N2000": 4.5 } });
  assert.equal(evaluateStreamEvidence(f01).verdict, "FAIL", "declared ratio 4.5 vs recomputed 2.0 -> FAIL");

  const f02 = mkStream(); scale(f02, 4000).totalBytesWritten = 99999999;
  assert.equal(evaluateStreamEvidence(f02).verdict, "FAIL", "superlinear raw N4000 total -> FAIL");

  const f03 = mkStream(); for (const sc of f03.scenarios) if (sc.kind === "scale") delete sc.totalBytesWritten;
  assert.equal(evaluateStreamEvidence(f03).verdict, "NOT_PROVED", "all raw totals missing -> NOT_PROVED");

  const oneMissing = mkStream(); delete scale(oneMissing, 2000).totalBytesWritten;
  assert.equal(evaluateStreamEvidence(oneMissing).verdict, "NOT_PROVED", "one raw total missing -> NOT_PROVED");

  for (const bad of [0, -5, NaN, "12000", null]) {
    const s = mkStream(); scale(s, 1000).totalBytesWritten = bad;
    const v = evaluateStreamEvidence(s).verdict;
    assert.notEqual(v, "PASS", `invalid raw total ${String(bad)} must not PASS (got ${v})`);
    assert.equal(v, "FAIL", `invalid raw total ${String(bad)} explicit invalid -> FAIL`);
  }

  const claimTrueButFalse = mkStream(); scale(claimTrueButFalse, 4000).totalBytesWritten = 99999999; claimTrueButFalse.ratios = { "N2000/N1000": 2.0, "N4000/N2000": 99999999 / 24000 };
  assert.equal(evaluateStreamEvidence(claimTrueButFalse).verdict, "FAIL", "checks.growthRatioOk=true but recomputed out of range -> FAIL");

  const claimFalseButTrue = mkStream({ checks: { growthRatioOk: false } });
  assert.equal(evaluateStreamEvidence(claimFalseButTrue).verdict, "FAIL", "checks.growthRatioOk=false but recomputed OK -> FAIL");

  const declaredMissing = mkStream(); delete declaredMissing.ratios;
  assert.notEqual(evaluateStreamEvidence(declaredMissing).verdict, "PASS", "declared ratios missing must not PASS");

  const wf = mkStream(); wf.scenarios.find((x: any) => x.kind === "write_full").complete = true;
  assert.equal(evaluateStreamEvidence(wf).verdict, "FAIL", "write_full regression: unexpectedly complete still FAIL");

  const crash = mkStream(); crash.scenarios.find((x: any) => x.kind === "abnormal_exit").tornTailDetected = false;
  assert.equal(evaluateStreamEvidence(crash).verdict, "FAIL", "abnormal_exit regression: no torn tail still FAIL");
});

test("FIX4-03 真实 summarize CLI：G2-F01 声明比例 4.5 / G2-F02 原始写入量异常 / G2-F03 删除原始写入量均不得 PASS；基线 PASS", async () => {
  const h = await createHarness();
  try {
    const base = h.runCase("fix4-g2-baseline");
    assert.equal(base.summary?.deterministicVerdict, "PASS", `baseline det PASS: ${JSON.stringify(base.summary?.lowerEvidenceChecks?.stream)}`);

    const f01 = h.runCase("fix4-g2-f01-declared-4.5", (ctx: any) => {
      ctx.stream.ratios["N4000/N2000"] = 4.5;
      ctx.stream.checks.growthRatioOk = true;
    });
    assert.equal(f01.summary?.deterministicVerdict, "FAIL", `F01 declared 4.5 -> FAIL (got ${f01.summary?.deterministicVerdict})`);

    const f02 = h.runCase("fix4-g2-f02-raw-superlinear", (ctx: any) => {
      ctx.stream.scenarios.find((x: any) => x.kind === "scale" && x.n === 4000).totalBytesWritten = 99999999;
      ctx.stream.checks.growthRatioOk = true;
    });
    assert.equal(f02.summary?.deterministicVerdict, "FAIL", `F02 superlinear raw -> FAIL (got ${f02.summary?.deterministicVerdict})`);

    const f03 = h.runCase("fix4-g2-f03-newline", (ctx: any) => {
      for (const sc of ctx.stream.scenarios) if (sc.kind === "scale") delete sc.totalBytesWritten;
      ctx.stream.checks.growthRatioOk = true;
    });
    assert.equal(f03.summary?.deterministicVerdict, "NOT_PROVED", `F03 missing raw totals -> NOT_PROVED (got ${f03.summary?.deterministicVerdict})`);
  } finally { h.cleanup(); }
});
