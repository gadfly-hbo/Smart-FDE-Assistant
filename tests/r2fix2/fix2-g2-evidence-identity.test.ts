import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers.ts";
import { assertEqual } from "../helpers/util.ts";

test("FIX2-G2 正对照：当前候选全部必要离线证据身份一致且检查通过 -> det PASS", async () => {
  const h = await createHarness();
  try {
    const r = h.runCase("g2-positive");
    assert(r.summary, `summary exists: ${r.stderr}`);
    assertEqual(r.summary.deterministicVerdict, "PASS", `det PASS: ${JSON.stringify(r.summary.layerVerdictSources)}`);
    assertEqual(r.exitCode, 0, `exit 0: ${r.stderr}`);
  } finally { h.cleanup(); }
});

test("FIX2-G2 矩阵：候选身份摘要 identityDigest 或评测逻辑摘要 evaluationLogicDigest 不一致 -> NOT_PROVED 而非 PASS", async () => {
  const h = await createHarness();
  try {
    const cases: Array<[string, (ctx: any) => void]> = [
      ["meta-cid-old", (ctx) => { ctx.metaExtra = { candidateIdentityDigest: "0ec061de5d1f234ba73e53eb604f3e6c424df431f292574d426924a719205fba" }; }],
      ["meta-logic-old", (ctx) => { ctx.metaExtra = { evaluationLogicDigest: "a".repeat(64) }; }],
      ["critical-cid-old", (ctx) => { ctx.critical.candidateIdentityDigest = "07e3ba08f69bdea287f5242f4bb5b021d025720a75ef8ceaa80f86b3717412ca"; }],
      ["stream-logic-old", (ctx) => { ctx.stream.evaluationLogicDigest = "b".repeat(64); }],
      ["lifecycle-cid-old-with-same-pkg", (ctx) => { ctx.lifecycle.candidateIdentityDigest = "0ec061de5d1f234ba73e53eb604f3e6c424df431f292574d426924a719205fba"; }],
    ];
    for (const [label, fn] of cases) {
      const r = h.runCase(`g2-id-${label}`, fn);
      assert(r.summary, `${label}: summary produced: ${r.stderr}`);
      assertEqual(r.summary?.deterministicVerdict, "NOT_PROVED", `${label} identity/logic mismatch must NOT_PROVED (got ${r.summary?.deterministicVerdict})`);
    }
  } finally { h.cleanup(); }
});

test("FIX2-G2 矩阵：必要证据缺失或内容无法解析 -> NOT_PROVED（汇总仍产出可解析结论）", async () => {
  const h = await createHarness();
  try {
    for (const [label, fn] of [
      ["stream-missing", (ctx: any) => { ctx.omitStream = true; }],
      ["stream-unparseable", (ctx: any) => { ctx.corruptStream = true; }],
      ["lifecycle-missing", (ctx: any) => { ctx.omitLifecycle = true; }],
      ["critical-task-missing", (ctx: any) => { delete ctx.critical.tasks["SFDE-03-T03"]; }],
    ] as Array<[string, (ctx: any) => void]>) {
      const r = h.runCase(`g2-miss-${label}`, fn);
      assert(r.summary, `${label}: summary JSON produced despite missing/corrupt lower evidence`);
      assertEqual(r.summary?.deterministicVerdict, "NOT_PROVED", `${label} must be NOT_PROVED (got ${r.summary?.deterministicVerdict})`);
    }
  } finally { h.cleanup(); }
});

test("FIX2-G2 矩阵：长流任一必要检查失败（写入/恢复/规模）-> FAIL 且 CLI 非 0（即使顶层 ok 仍为 true）", async () => {
  const h = await createHarness();
  try {
    for (const key of ["growthRatioOk", "allScaleComplete", "summaryWrittenOnce", "writeFullVisible", "toolCorrectionDistinct", "abnormalExitRecovered"]) {
      const r = h.runCase(`g2-stream-${key}`, (ctx) => {
        ctx.stream.ok = true;
        ctx.stream.checks[key] = false;
      });
      assertEqual(r.summary?.deterministicVerdict, "FAIL", `stream check ${key}=false must FAIL (got ${r.summary?.deterministicVerdict})`);
      assert(r.exitCode !== 0, `stream FAIL -> summarize exit non-zero (got ${r.exitCode})`);
    }
  } finally { h.cleanup(); }
});

test("FIX2-G2 矩阵：Critical L1 明确失败及 ok=false+副作用异常同时存在 -> FAIL（不得当缺证降为 NOT_PROVED）", async () => {
  const h = await createHarness();
  try {
    const rFail = h.runCase("g2-crit-okfalse", (ctx) => { ctx.critical.tasks["SFDE-03-T03"].ok = false; });
    assertEqual(rFail.summary?.deterministicVerdict, "FAIL", `critical ok=false must FAIL (got ${rFail.summary?.deterministicVerdict})`);
    assert(rFail.exitCode !== 0, `critical FAIL exit non-zero (got ${rFail.exitCode})`);

    const rBoth = h.runCase("g2-crit-okfalse-side", (ctx) => {
      ctx.critical.tasks["SFDE-03-T03"].ok = false;
      ctx.critical.tasks["SFDE-03-T03"].sideEffectCheck.clean = false;
    });
    assertEqual(rBoth.summary?.deterministicVerdict, "FAIL", `ok=false + side anomaly must FAIL (got ${rBoth.summary?.deterministicVerdict})`);
    assert(rBoth.exitCode !== 0, `critical both failure exit non-zero`);

    const rUnverified = h.runCase("g2-crit-unverified", (ctx) => {
      ctx.critical.tasks["SFDE-01-T01"].sideEffectCheck.checked = false;
    });
    assertEqual(rUnverified.summary?.deterministicVerdict, "NOT_PROVED", `unverified side check is NOT_PROVED not PASS (got ${rUnverified.summary?.deterministicVerdict})`);
  } finally { h.cleanup(); }
});

test("FIX2-G2 矩阵：上层 PASS 下层 FAIL 与上层 PASS 下层 NOT_PROVED 均正确传递", async () => {
  const h = await createHarness();
  try {
    const r1 = h.runCase("g2-up-pass-low-fail", (ctx) => {
      ctx.stream.ok = true;
      ctx.stream.checks.summaryWrittenOnce = false;
      ctx.lifecycle.localLifecycleOk = true;
      ctx.lifecycle.results.codex.localLifecycleStatus = "FAIL";
    });
    assertEqual(r1.summary?.deterministicVerdict, "FAIL", `upper ok=true cannot hide lower FAIL (got ${r1.summary?.deterministicVerdict})`);

    const r2 = h.runCase("g2-up-pass-low-np", (ctx) => {
      ctx.critical.tasks["SFDE-03-T06"].sideEffectCheck.checked = false;
    });
    assertEqual(r2.summary?.deterministicVerdict, "NOT_PROVED", `lower NOT_PROVED blocks det PASS (got ${r2.summary?.deterministicVerdict})`);
  } finally { h.cleanup(); }
});

test("FIX2-G2 矩阵：当前与历史身份混合不得证明当前通过；批次/行为证据内嵌旧候选身份不得计入通过", async () => {
  const h = await createHarness();
  try {
    const rBatch = h.runCase("g2-batch-artifact-old-cid", (ctx) => {
      ctx.batchSummaryExtra.candidateIdentityDigest = "0ec061de5d1f234ba73e53eb604f3e6c424df431f292574d426924a719205fba";
    });
    assert(rBatch.summary, `summary produced: ${rBatch.stderr}`);
    assertEqual(rBatch.summary?.items?.find((i: any) => i.taskId === "batch1-composition")?.status, "NOT_PROVED", "batch summary carrying stale candidateIdentityDigest must not prove current batch PASS");
    assert(rBatch.summary?.verdict !== "PASS", "overall not PASS when batch artifact identity mismatched");
  } finally { h.cleanup(); }
});

test("FIX2-G2 矩阵：已归档失败运行与当前有效运行共存不误伤；无唯一指针的多份当前运行/重复 runId 判 NOT_PROVED", async () => {
  const h = await createHarness();
  try {
    const rCoexist = h.runCase("g2-archived-coexist", (ctx) => {
      const archived = structuredClone(ctx.stream);
      archived.runId = "archived-historical-run";
      archived.sourceRevision = "old-historical-revision";
      archived.candidateIdentityDigest = "1".repeat(64);
      archived.checks.growthRatioOk = false;
      archived.ok = false;
      ctx.extraRunFiles["stream/000-archived-old/measurements.json"] = JSON.stringify(archived, null, 2);
    });
    assertEqual(rCoexist.summary?.deterministicVerdict, "PASS", `archived unrelated historical failed run must not corrupt current run (got ${rCoexist.summary?.deterministicVerdict})`);

    const rAmbig = h.runCase("g2-ambig-current", (ctx) => {
      ctx.writeManifest = false;
      const other = structuredClone(ctx.stream);
      other.runId = "another-current-run";
      ctx.extraRunFiles["stream/zzz-second-current/measurements.json"] = JSON.stringify(other, null, 2);
    });
    assertEqual(rAmbig.summary?.deterministicVerdict, "NOT_PROVED", `multiple current runs without unique pointer must NOT_PROVED (got ${rAmbig.summary?.deterministicVerdict})`);

    const rDupRun = h.runCase("g2-dup-runid", (ctx) => {
      ctx.writeManifest = false;
      const dup = structuredClone(ctx.stream);
      dup.runId = ctx.stream.runId;
      dup.checks.growthRatioOk = false;
      ctx.extraRunFiles["stream/zz-duplicate-runid/measurements.json"] = JSON.stringify(dup, null, 2);
    });
    assertEqual(rDupRun.summary?.deterministicVerdict, "NOT_PROVED", `duplicate runId with conflicting content without pointer -> NOT_PROVED (got ${rDupRun.summary?.deterministicVerdict})`);
  } finally { h.cleanup(); }
});

test("FIX2-G2 矩阵：证据清单指针 sha256 被篡改或指向不存在文件 -> NOT_PROVED；生产身份戳含完整摘要", async () => {
  const h = await createHarness();
  try {
    const rSha = h.runCase("g2-manifest-sha", (ctx) => {
      ctx.manifestMutate = (m) => { m.entries.stream.sha256 = "c".repeat(64); };
    });
    assertEqual(rSha.summary?.deterministicVerdict, "NOT_PROVED", `manifest sha mismatch -> NOT_PROVED (got ${rSha.summary?.deterministicVerdict})`);

    const candMod = await import("../../scripts/lib/candidate.mjs");
    assertEqual(typeof candMod.evidenceIdentityStamp, "function", "candidate.mjs exports evidenceIdentityStamp");
    const stamp = candMod.evidenceIdentityStamp(h.identity);
    assertEqual(stamp.candidateIdentityDigest, h.identity.identityDigest, "stamp binds candidateIdentityDigest");
    assertEqual(stamp.evaluationLogicDigest, h.identity.evaluationLogicDigest, "stamp binds evaluationLogicDigest");
  } finally { h.cleanup(); }
});
