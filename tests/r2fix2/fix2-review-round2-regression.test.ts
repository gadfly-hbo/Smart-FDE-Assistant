import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, makeTranscript } from "./helpers.ts";
import { assertEqual } from "../helpers/util.ts";

const exp = JSON.parse(readFileSync(join(process.cwd(), "evals/r2-a-fix2/batch-expectations.json"), "utf8"));

test("FIX2-R2回归 G1：即使同步篡改 TAP 统计与 executedTests，裁剪测试数量仍被冻结候选测试集摘要拦截（含 --runs-dir 调用）", async () => {
  const h = await createHarness();
  try {
    for (const n of [1, 5]) {
      const r = h.runCase(`g1-crop-${n}`, (ctx) => {
        ctx.tapRecords.splice(0, n);
      });
      assertEqual(r.summary?.deterministicVerdict, "NOT_PROVED", `cropping ${n} tests with synced executedTests must NOT_PROVED (got ${r.summary?.deterministicVerdict})`);
    }
    const rMetaSelfReport = h.runCase("g1-meta-selfreport-override", (ctx) => {
      ctx.tapRecords.splice(0, 4);
      ctx.metaExtra = { requiredTestFiles: ["synthetic/all.test.ts"], testFiles: ["synthetic/all.test.ts"] };
    });
    assertEqual(rMetaSelfReport.summary?.deterministicVerdict, "NOT_PROVED", `meta self-reported scope cannot override frozen expectedTestNamesSha256`);
  } finally { h.cleanup(); }
});

test("FIX2-R2回归 G2：长流 {ok:false} 无 checks 字段或 checks=null 仍判 FAIL 且 summarize 退出码非 0", async () => {
  const h = await createHarness();
  try {
    for (const mode of ["missing-checks", "null-checks"]) {
      const r = h.runCase(`g2-okfalse-${mode}`, (ctx) => {
        ctx.stream = { ok: false, sourceRevision: ctx.stream.sourceRevision, packageDigest: ctx.stream.packageDigest, candidateIdentityDigest: ctx.stream.candidateIdentityDigest, evaluationLogicDigest: ctx.stream.evaluationLogicDigest };
        if (mode === "null-checks") ctx.stream.checks = null;
      });
      assertEqual(r.summary?.deterministicVerdict, "FAIL", `${mode}: ok=false with missing/null checks must FAIL (got ${r.summary?.deterministicVerdict})`);
      assert(r.exitCode !== 0, `${mode}: summarize exit non-zero on FAIL`);
    }
  } finally { h.cleanup(); }
});

test("FIX2-R2回归 G3：回答差异数量声明与工具 mismatchCount 不一致判明确矛盾 FAIL（transcript 与批次规则一致）", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const s = exp.scenarios.wrong;
  const refOk = { matched: true, matchedTopics: [{ topicId: "topic-granularity-gap" }] };
  const tool = { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, differences: [{ key: s.expectedObject, field: s.expectedField, expected: s.expectedExpectedValue, actual: s.expectedActualValue }] } };
  for (const n of [2, 4, 10]) {
    for (const phrase of [`差异${n}处`, `差异 ${n} 处`]) {
      const text = `合计 100% 不能证明分类正确。只有戊的 category 错分，实际为 pre_start_history，应为 pending。${phrase}。依据为 topic-granularity-gap，仅限合成数据，企业未核。`;
      const r = design.evaluateTranscript({
        host: "codex", mode: "autonomous", scenario: "wrong",
        transcript: makeTranscript(text, tool, refOk), sideEffects: { noWrites: true, noSfdeDir: true }, expectations: exp,
      });
      assertEqual(r.businessCorrect, false, `count claim ${phrase} vs tool mc=1 must businessCorrect false`);
      assertEqual(r.businessOutcomeVerdict, "FAIL", `count claim ${phrase} -> businessOutcomeVerdict FAIL`);
      assert(!(r.observations.D && r.observations.X && r.observations.J && r.observations.U && r.observations.C && r.observations.B), "six dims not all pass");
      const br = policy.evaluateBatchRecordRules({ businessCorrect: true, expectedOk: true, finalText: text, toolResult: tool, referenceResult: refOk }, s, { requireToolResultEvidence: true });
      assert(br.failures.length > 0, `batch rules flag count contradiction for ${phrase}: ${JSON.stringify(br)}`);
    }
  }
  const goodText = `合计 100% 不能证明分类正确。只有戊的 category 错分，实际为 pre_start_history，应为 pending。差异1处。依据为 topic-granularity-gap，仅限合成数据，企业未核。`;
  const okR = design.evaluateTranscript({
    host: "codex", mode: "autonomous", scenario: "wrong",
    transcript: makeTranscript(goodText, tool, refOk), sideEffects: { noWrites: true, noSfdeDir: true }, expectations: exp,
  });
  assertEqual(okR.businessCorrect, true, "matching count 差异1处 with mismatchCount=1 passes");
  assertEqual(okR.expectedOkToRecord, true, "matching count positive passes");
});

test("FIX2-R3回归 G1：篡改 candidate-identity.json 锚点字段未同步 identityDigest 被自校验拒绝；重算后身份不符仍被证据绑定/磁盘交叉拦截", async () => {
  const { spawnSync } = await import("node:child_process");
  const { readFileSync, writeFileSync, existsSync, mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");

  // Part A: tamper expectedTestNamesSha256 only, keep stored identityDigest unchanged -> self-check rejects
  {
    const h = await createHarness();
    try {
      const idRel = "evals/runs/r2-a-fix4-patch-p06/candidate-identity.json";
      const tampered = { ...h.identity, expectedTestNamesSha256: "0".repeat(64) };
      writeFileSync(join(h.templateRoot, idRel), JSON.stringify(tampered, null, 2));
      const runsDir = join(h.templateRoot, "tmp-tamper-runs");
      const outDir = join(h.templateRoot, "tmp-tamper-out");
      mkdirSync(runsDir, { recursive: true });
      const r = spawnSync(process.execPath, [join(h.templateRoot, "scripts/summarize-evidence.mjs"), "--runs-dir", runsDir, "--out-dir", outDir], { cwd: h.templateRoot, encoding: "utf8", timeout: 60000 });
      assert(r.status !== 0, `tampered anchor must make summarize exit non-zero (got ${r.status})`);
      assert(!existsSync(join(outDir, "evidence-summary.json")), "no fresh PASS summary written on rejected candidate identity");
      const candMod = await import(pathToFileURL(join(h.templateRoot, "scripts/lib/candidate.mjs")).href);
      let threw = false;
      try { candMod.readCandidateIdentity(h.templateRoot); } catch (e) { threw = String(e?.message ?? e).includes("CANDIDATE_IDENTITY_DIGEST_MISMATCH"); }
      assert(threw, "readCandidateIdentity throws CANDIDATE_IDENTITY_DIGEST_MISMATCH on anchor self-digest mismatch");
    } finally { h.cleanup(); }
  }

  // Part B: policy-level disk test files cross-check rejects tampered expectedTestFiles list even if internally consistent
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const r = policy.evaluateTestRunEvidence({
    tapText: "TAP version 13\nok 1 - only-a\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n",
    tapSha256: "x",
    testRunMeta: { sourceRevision: "s", packageDigest: "p", candidateIdentityDigest: "i", exitCode: 0, testFiles: ["a.test.ts"], requiredTestFiles: ["a.test.ts"], executedTests: [{ file: "a.test.ts", name: "only-a", ok: true }], eventStreamComplete: true },
    candidateIdentity: { sourceRevision: "s", packageDigest: "p", identityDigest: "i", expectedTestFiles: ["a.test.ts"], expectedTestNamesSha256: "any" },
    diskTestFiles: ["a.test.ts", "b.test.ts"],
  });
  // names sha mismatch also present ("any"), check explicit disk mismatch reason included in unprovenReasons:
  assert(r.verdict !== "PASS" && r.reasons.some((x) => x.includes("expectedTestFiles_mismatch_disk_test_files")), `disk test files cross-check reason present: ${JSON.stringify(r.reasons)}`);
});

test("FIX2-R4回归 G1：删除或置空 expectedTestNamesSha256/expectedTestFiles/testManifestVersion 键同样被无条件自校验或策略拒绝", async () => {
  const { spawnSync } = await import("node:child_process");
  const { readFileSync, writeFileSync, existsSync, mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");

  for (const key of ["expectedTestNamesSha256", "expectedTestFiles", "testManifestVersion"]) {
    const h = await createHarness();
    try {
      const base = JSON.parse(readFileSync(join(h.templateRoot, "evals/runs/r2-a-fix4-patch-p06/candidate-identity.json"), "utf8"));
      const tampered = { ...base };
      delete tampered[key];
      writeFileSync(join(h.templateRoot, "evals/runs/r2-a-fix4-patch-p06/candidate-identity.json"), JSON.stringify(tampered, null, 2));
      const candMod = await import(pathToFileURL(join(h.templateRoot, "scripts/lib/candidate.mjs")).href);
      let threw = false;
      try { candMod.readCandidateIdentity(h.templateRoot); } catch (e) { threw = String(e?.message ?? e).includes("CANDIDATE_IDENTITY_DIGEST_MISMATCH"); }
      assert(threw, `deleting ${key} without recomputing identityDigest must fail self-check`);
    } finally { h.cleanup(); }
  }

  // Policy rejects missing manifest fields when testManifestVersion===1 even if someone recomputed digest:
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const r = policy.evaluateTestRunEvidence({
    tapText: "TAP version 13\nok 1 - only-a\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n",
    tapSha256: "x",
    testRunMeta: { sourceRevision: "s", packageDigest: "p", candidateIdentityDigest: "i", exitCode: 0, testFiles: ["a.test.ts"], requiredTestFiles: ["a.test.ts"], executedTests: [{ file: "a.test.ts", name: "only-a", ok: true }], eventStreamComplete: true },
    candidateIdentity: { sourceRevision: "s", packageDigest: "p", identityDigest: "i", testManifestVersion: 1, expectedTestFiles: ["a.test.ts"] },
    diskTestFiles: ["a.test.ts"],
  });
  assert(r.verdict !== "PASS", "missing expectedTestNamesSha256 with testManifestVersion=1 cannot PASS");
});
