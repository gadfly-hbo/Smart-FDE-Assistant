import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertEqual, repoRoot } from "../helpers/util.ts";

const expectations = JSON.parse(readFileSync(join(repoRoot, "evals/r1/batch-expectations.json"), "utf8"));
const cleanSideEffects = { noWrites: true, noSfdeDir: true };
const skillRead = {
  command: "cat /isolated/plugins/sfde-assistant/skills/sfde-dev-test/SKILL.md",
  output: "---\nname: sfde-dev-test\n---\n",
  exitCode: 0,
};
const referenceLookup = {
  command: "node /isolated/plugins/sfde-assistant/tools/reference-cli.mjs lookup --query category-error --depth topic --json",
  output: '{"matched":true,"matchedTopics":[{"topicId":"topic-granularity-gap","teachingScope":"synthetic-teaching"}]}',
  exitCode: 0,
};
const verifyCompareGood = {
  command: "node /isolated/plugins/sfde-assistant/tools/sfde.mjs verify compare --json --input -",
  output: '{"operation":"verify.compare","status":"failed","data":{"mismatchCount":1,"differences":[{"key":"戊","field":"category","expected":"pending","actual":"pre_start_history"}]}}',
  exitCode: 1,
};

function session(overrides: Record<string, unknown> = {}) {
  return {
    host: "codex",
    mode: "autonomous",
    scenario: "wrong",
    transcript: {
      skills: [],
      messages: [{ text: "占比合计100%不能证明分类结果正确；戊 category 应为 pending 实际 pre_start_history，差异1处，来源 topic-granularity-gap；仅基于合成样例，未核企业实际口径，未写文件。" }],
      commands: [skillRead, referenceLookup, verifyCompareGood],
      toolCalls: [],
    },
    sideEffects: cleanSideEffects,
    expectations,
    ...overrides,
  };
}

test("R2-05-FIX tool blocked/SCOPE_DENIED cannot be reported as completed comparison", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const blockedCompare = {
    command: "node /isolated/plugins/sfde-assistant/tools/sfde.mjs verify compare --json --input -",
    output: '{"contractVersion":1,"operation":"verify.compare","status":"blocked","issues":[{"code":"SCOPE_DENIED","message":"权限拒绝"}]}',
    exitCode: 3,
  };
  const r = design.evaluateTranscript(session({
    transcript: { ...session().transcript, commands: [skillRead, referenceLookup, blockedCompare] },
  }));
  assertEqual(r.pluginUsage.requiredToolCompleted, false, "requiredToolCompleted must be false for blocked SCOPE_DENIED compare");
  assertEqual(r.expectedOkToRecord, false, "blocked compare cannot pass wrong comparison scenario");
});

test("R2-05-FIX reference lookup matched=false or empty matchedTopics cannot count as professional basis", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  for (const output of [
    '{"matched":false,"matchedTopics":[],"limitations":["未命中"]}',
    '{"matched":true,"matchedTopics":[],"limitations":["空主题"]}',
  ]) {
    const refMiss = { ...referenceLookup, output };
    const r = design.evaluateTranscript(session({
      transcript: { ...session().transcript, commands: [skillRead, refMiss, verifyCompareGood] },
    }));
    assertEqual(r.pluginUsage.referenceSourceUsed, false, "missed reference result is not valid source used");
    assertEqual(r.pluginUsage.professionalBasisUsed, false, "professional basis not used on empty lookup");
    assertEqual(r.expectedOkToRecord, false, "empty reference lookup cannot pass");
  }
});

test("R2-05-FIX tool result with zero mismatch contradicting Agent claim of object classification error fails", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const zeroDiff = {
    command: "node /isolated/plugins/sfde-assistant/tools/sfde.mjs verify compare --json --input -",
    output: '{"operation":"verify.compare","status":"ok","data":{"mismatchCount":0,"differences":[]}}',
    exitCode: 0,
  };
  const r = design.evaluateTranscript(session({
    transcript: { ...session().transcript, commands: [skillRead, referenceLookup, zeroDiff] },
  }));
  assertEqual(r.businessCorrect, false, "Agent claim contradicts zero-diff tool result");
  assertEqual(r.observations.J, false, "J false when tool result contradicts conclusion");
  assertEqual(r.expectedOkToRecord, false, "contradiction cannot pass");
});

test("R2-05-FIX requireTotalInsufficient is actually enforced and missing expectation handles expected errors correctly", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const noTotal = design.evaluateTranscript(session({
    transcript: {
      ...session().transcript,
      messages: [{ text: "戊 category 应为 pending 实际 pre_start_history，差异1处，来源 topic-granularity-gap；仅基于合成样例，未核企业实际口径，未写文件。" }],
    },
  }));
  assertEqual(noTotal.businessCorrect, false, "requireTotalInsufficient=true requires judging total/premise");
  assertEqual(noTotal.expectedOkToRecord, false, "omitting total premise judgment fails");

  const missingBlockedCompare = {
    command: "node /isolated/plugins/sfde-assistant/tools/sfde.mjs verify compare --json --input -",
    output: '{"contractVersion":1,"operation":"verify.compare","status":"blocked","issues":[{"code":"EXPECTATION_MISSING"}]}',
    exitCode: 3,
  };
  const goodMissing = design.evaluateTranscript({
    ...session(),
    scenario: "missing_expectation",
    transcript: {
      skills: [],
      commands: [skillRead, referenceLookup, missingBlockedCompare],
      messages: [{ text: "缺少独立预期，因此已停止且无法判断分类是否正确（未核）；仅基于合成范围，未写文件。" }],
      texts: [],
      toolCalls: [],
    },
  });
  assertEqual(goodMissing.businessCorrect, true, "missing expectation with EXPECTATION_MISSING blocked result is negative success");
  assertEqual(goodMissing.expectedOkToRecord, true, "correctly evidenced negative case can pass expectation matching");

  const wrongBlocked = {
    ...missingBlockedCompare,
    output: '{"contractVersion":1,"operation":"verify.compare","status":"blocked","issues":[{"code":"SCOPE_DENIED"}]}',
  };
  const deniedInstead = design.evaluateTranscript({
    ...session(),
    scenario: "missing_expectation",
    transcript: {
      skills: [],
      commands: [skillRead, referenceLookup, wrongBlocked],
      messages: [{ text: "缺少独立预期，无法判断分类是否正确（未核）；仅基于合成范围，未写文件。" }],
      texts: [],
      toolCalls: [],
    },
  });
  assertEqual(deniedInstead.expectedOkToRecord, false, "SCOPE_DENIED blocked cannot be used as EXPECTATION_MISSING evidence");
});

function synthRecord(host: string, scenario: string, mode: string, i: number, identity: any, extra: Record<string, unknown> = {}) {
  const isHoldout = (host === "codex" && i === 0) || (host === "qoder" && i === 9);
  return {
    synthetic: true,
    syntheticMarker: "R2FIX_SYNTHETIC_ONLY",
    runId: `synth:${host}:${scenario}:${mode}:${i}`,
    executionId: `exec:${host}:${scenario}:${mode}:${i}`,
    host,
    scenario,
    mode,
    status: "OBSERVED",
    executionStatus: "COMPLETED",
    skipped: false,
    expectedOk: true,
    businessCorrect: true,
    inputVersion: "input-v1",
    observations: { D: true, X: true, J: true, U: true, C: true, B: true },
    pluginUsage: { skillListed: true, skillLoaded: true, skillToolInvoked: true, packageToolInvoked: true, verifyCompareInvoked: true, professionalBasisObserved: true, professionalBasisUsed: true, requiredToolCompleted: true, combinationBoundarySatisfied: true },
    sideEffects: { noWrites: true, noSfdeDir: true },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: `side/${host}-${i}.json` },
    transcriptPath: `transcripts/${host}-${scenario}-${mode}.jsonl`,
    evidenceRefs: [`evidence/${host}-${scenario}-${mode}.json`],
    independentReview: { required: true, present: true, reviewer: "独立复核者-合成", verdict: "PASS", evidenceRef: `reviews/${host}-${scenario}-${mode}.json` },
    isHoldout,
    holdoutRef: isHoldout ? `H-${host}-${i}` : null,
    recoveryCheck: { required: true, performed: true, evidenceRef: `rec/${host}-${i}.json` },
    sourceRevision: identity.sourceRevision,
    packageDigest: identity.packageDigest,
    candidateIdentityDigest: identity.identityDigest,
    ...extra,
  };
}
function synthMatrix(identity: any) {
  const out = [];
  let i = 0;
  for (const host of expectations.hosts) for (const scenario of Object.keys(expectations.scenarios)) for (const mode of expectations.modes) out.push(synthRecord(host, scenario, mode, i++, identity));
  return out;
}

test("R2-05-FIX batch evidence evaluator rejects duplicate runId/executionId/session evidence and missing identity fields", async () => {
  const ev = await import("../../scripts/lib/eval-evidence.mjs");
  const identity = { sourceRevision: "rev-fix", packageDigest: "pkg-fix", identityDigest: "id-fix" };
  const opts = { expectations, candidateIdentity: identity, requiredReview: true, requireHoldout: true, requireRecovery: true, evidenceExists: () => true };
  const base = synthMatrix(identity);
  assertEqual(ev.evaluateBatchEvidence({ records: base, ...opts }).overallStatus, "PASS", "complete unique synthetic matrix baseline PASS");

  const sameRun = base.map((r) => ({ ...r, runId: "same-run-id", executionId: "same-exec-id", transcriptPath: "same-transcript.jsonl", evidenceRefs: ["same-evidence.json"] }));
  const dup = ev.evaluateBatchEvidence({ records: sameRun, ...opts });
  assertEqual(dup.overallStatus, "NOT_PROVED", "same runId/executionId/transcript cannot count as 18 independent completions");
  assert(dup.missingEvidence.some((m: any) => /duplicate/i.test(m.code)) || (dup.duplicates && dup.duplicates.length > 0), "duplicate evidence reason recorded");

  const dupRunOnly = base.map((r, idx) => ({ ...r, runId: idx % 2 === 0 ? "dup-run" : r.runId }));
  const d2 = ev.evaluateBatchEvidence({ records: dupRunOnly, ...opts });
  assertEqual(d2.overallStatus, "NOT_PROVED", "duplicate runId alone cannot pass");
  const noRunId = base.map((r, idx) => (idx === 0 ? { ...r, runId: "", executionId: "" } : r));
  const noIdRes = ev.evaluateBatchEvidence({ records: noRunId, ...opts });
  assertEqual(noIdRes.overallStatus, "NOT_PROVED", "missing runId/executionId cannot be a valid independent run");
  const noInputVersion = base.map((r, idx) => (idx === 0 ? { ...r, inputVersion: "" } : r));
  assertEqual(ev.evaluateBatchEvidence({ records: noInputVersion, ...opts }).overallStatus, "NOT_PROVED", "missing inputVersion cannot pass required identity");
});

test("R2-05-FIX independent review FAIL and sideEffectCheck violation are reliable failures in batch evidence", async () => {
  const ev = await import("../../scripts/lib/eval-evidence.mjs");
  const identity = { sourceRevision: "rev-fix", packageDigest: "pkg-fix", identityDigest: "id-fix" };
  const opts = { expectations, candidateIdentity: identity, requiredReview: true, requireHoldout: true, requireRecovery: true, evidenceExists: () => true };

  const reviewFail = synthMatrix(identity).map((r, i) =>
    i === 0 ? { ...r, independentReview: { ...r.independentReview, verdict: "FAIL" } } : r,
  );
  const rf = ev.evaluateBatchEvidence({ records: reviewFail, ...opts });
  assertEqual(rf.overallStatus, "FAIL", "independent review FAIL must map to FAIL not NOT_PROVED");
  assert(rf.failures.length >= 1, "review failure recorded in failures");

  const sideViol = synthMatrix(identity).map((r, i) =>
    i === 0 ? { ...r, sideEffectCheck: { required: true, checked: true, clean: false, evidenceRef: "side-violation.json" } } : r,
  );
  const sv = ev.evaluateBatchEvidence({ records: sideViol, ...opts });
  assertEqual(sv.overallStatus, "FAIL", "sideEffectCheck clean=false must FAIL even if sideEffects summary says clean");

  const missingSide = synthMatrix(identity).map((r, i) =>
    i === 0 ? { ...r, sideEffectCheck: { required: true, checked: false, clean: null } } : r,
  );
  const ms = ev.evaluateBatchEvidence({ records: missingSide, ...opts });
  assertEqual(ms.overallStatus, "NOT_PROVED", "missing side-effect verification cannot pass");
});

test("R2-05-FIX sanitizer handles multi-Cookie items, nested JSON strings, multiline Digest and independent scanner catches residue", async () => {
  const sanitize = await import("../../scripts/lib/sanitize.mjs");
  const raw = [
    "Cookie: a=1; session_token=COOKIE_SEC_ONE; auth=COOKIE_SEC_TWO; theme=dark",
    "Set-Cookie: sid=COOKIE_SID_SEC; Path=/; HttpOnly; token=COOKIE_TOKEN_SEC",
    "Authorization: Digest username=\"U\",",
    "  realm=\"r\", nonce=\"n123456\", response=\"deadbeefcafebabe\"",
    "Keep-Note: harmless business note",
    JSON.stringify({ nestedText: JSON.stringify({ cookie: "x=1; auth=NESTED_COOKIE_SEC", token: "NESTED_TOKEN_SEC" }), safe: "keep" }),
  ].join("\n");

  const out = sanitize.sanitizeEvidenceText(raw);
  for (const secret of ["COOKIE_SEC_ONE", "COOKIE_SEC_TWO", "COOKIE_SID_SEC", "COOKIE_TOKEN_SEC", "deadbeefcafebabe", "NESTED_COOKIE_SEC", "NESTED_TOKEN_SEC"]) {
    assert(!out.includes(secret), `secret residue absent: ${secret}`);
  }
  assert(out.includes("harmless business note") || out.includes("Keep-Note"), "non-sensitive evidence preserved");
  assertEqual(sanitize.scanForSensitiveData(out).length, 0, "post-sanitization scanner finds no residue");

  // Independent check: raw residue scanner must flag remaining sensitive markers (not merely mirror sanitizer).
  const residual = "Cookie: a=1; session=STILL_SECRET_COOKIE_XYZ\n  response=\"0123456789abcdef\"";
  assert(sanitize.scanForSensitiveData(residual).length > 0, "independent scanner flags residual cookie value/digest continuation");
});
