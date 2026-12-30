import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { validateSchema } from "../../tools/src/core/json-schema.ts";
import { assertEqual, readJson, repoRoot, codexPkgRoot } from "../helpers/util.ts";
import { scanForSensitiveData } from "../../scripts/lib/sanitize.mjs";
import { readCandidateIdentity, CANDIDATE_IDENTITY_REL, checkCandidateBuildConsistency, computeIdentityDigest } from "../../scripts/lib/candidate.mjs";
import { buildSummaryTemplate, runSummarizeCase } from "../r2fix/cross-fixtures.ts";

const sharedManifest = readJson(join(codexPkgRoot, "release/shared-manifest.json"));
const evidenceSchema = readJson(join(repoRoot, "schemas/v1/evidence-record.schema.json"));
const summarySchema = readJson(join(repoRoot, "schemas/v1/evidence-summary.schema.json"));
const r1Dir = join(repoRoot, "evals/runs/r1");
const r2Dir = join(repoRoot, "evals/runs/r2-a");
const prevFixDir = join(repoRoot, "evals/runs/r2-a-fix");
const fixDir = join(repoRoot, "evals/runs/r2-a-fix4-patch-p06");
const r2Identity = readJson(join(r2Dir, "candidate-identity.json"));
const prevFixIdentity = readJson(join(prevFixDir, "candidate-identity.json"));
let identity: any = null;
try { identity = readJson(join(repoRoot, CANDIDATE_IDENTITY_REL)); } catch { identity = null; }

function latestBoundArtifact(baseDir: string, relDir: string, fileName: string) {
  const base = join(baseDir, relDir);
  if (!existsSync(base)) return null;
  const boundTo = (j: any) => j.sourceRevision === identity.sourceRevision && j.packageDigest === identity.packageDigest && j.candidateIdentityDigest === identity.identityDigest;
  const direct = join(base, fileName);
  if (existsSync(direct)) {
    const j = readJson(direct);
    if (boundTo(j)) return { json: j, path: `${relDir}/${fileName}` };
  }
  const dirs = readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();
  for (const d of dirs) {
    const p = join(base, d, fileName);
    if (!existsSync(p)) continue;
    const json = readJson(p);
    if (boundTo(json)) {
      return { json, path: `${relDir}/${d}/${fileName}` };
    }
  }
  return null;
}

test("historical B01, R1 and reviewed R2-A evidence stay preserved and version-bound to their own candidates", () => {
  const oldSummary = readJson(join(repoRoot, "evals/runs/b01/batch1/batch1-summary.json"));
  assertEqual(oldSummary.packageDigest, "2cc074e13999d520d7308c968f5897cd2d8c48a2d5aa31d0f97e96ba6045648f", "historical B01 packageDigest preserved");
  assert(oldSummary.packageDigest !== sharedManifest.sharedContentDigest, "B01 evidence not relabeled to current candidate");
  assert(oldSummary.sourceRevision.includes("candidate.9728c1207f418b62"), "historical B01 sourceRevision preserved");
  assert(existsSync(join(repoRoot, "evals/runs/b01/failures/failure-history.json")), "historical failure history preserved");
  assert(existsSync(join(repoRoot, "evals/runs/b01/review/sdd-tdd-review.md")), "historical B01 review preserved");

  const r1Identity = readJson(join(r1Dir, "candidate-identity.json"));
  const r1Summary = readJson(join(r1Dir, "evidence-summary.json"));
  assertEqual(r1Identity.sourceRevision, "53f7f1a4a4cb0b6dee0e4021e00c35f305c503af+candidate.2473bd57eb642a86", "R1 candidate identity preserved");
  assertEqual(r1Identity.packageDigest, "6fa1aa3937018c9d99789232499c547e623fb907075af6668fe461d9ee56bfe9", "R1 package digest preserved");
  assertEqual(r1Summary.candidateRef, r1Identity.packageDigest, "R1 summary bound to R1 candidate");
  assert(r1Summary.candidateRef !== sharedManifest.sharedContentDigest, "R1 historical evidence not relabeled as current candidate");
  assert(existsSync(join(r1Dir, "交付回执.md")), "R1 delivery receipt preserved");
  assert(existsSync(join(r1Dir, "review/sdd-tdd-recheck.md")), "R1 recheck PASS report preserved");
  assert(existsSync(join(r1Dir, "review/sdd-tdd-review-round1-fail.md")), "R1 round1 FAIL report preserved");
  assert(existsSync(join(r1Dir, "history/reviewed-candidate-ddffd5e1")), "first reviewed candidate history preserved");

  assertEqual(r2Identity.sourceRevision, "53f7f1a4a4cb0b6dee0e4021e00c35f305c503af+candidate.1e26e9b5b108e707", "R2-A reviewed candidate sourceRevision preserved verbatim");
  assertEqual(r2Identity.packageDigest, "59fa78ca313247bc27264469877add76d14145321b87a78816235e02de80268d", "R2-A reviewed packageDigest preserved verbatim");
  assertEqual(r2Identity.identityDigest, "45e7b7d8006a53abdf19edbc9d16320936c2bc61ea19472634d4c9c0e080edc2", "R2-A reviewed identityDigest preserved verbatim");
  const r2Summary = readJson(join(r2Dir, "evidence-summary.json"));
  assertEqual(r2Summary.candidateRef, r2Identity.packageDigest, "R2-A summary still bound to R2-A candidate, not relabeled");
  assert(r2Summary.candidateRef !== identity.packageDigest || r2Summary.sourceRevision !== identity.sourceRevision, "R2-A summary distinct from R2-A-FIX candidate");
  assert(existsSync(join(r2Dir, "交付回执.md")), "R2-A receipt preserved");
  assert(existsSync(join(r2Dir, "review/sdd-tdd-review-round1-fail.md")), "R2-A round1 FAIL review report preserved");
  assert(existsSync(join(r2Dir, "review/sdd-tdd-recheck2.md")), "R2-A recheck2 PASS report preserved");
  assert(existsSync(join(r2Dir, "red/red-before-fix.tap")), "R2 RED raw evidence preserved");
  assert(existsSync(join(r2Dir, "red/red-before-fix.sanitized.tap")), "R2 RED sanitized copy preserved");

  assertEqual(prevFixIdentity.sourceRevision, "53f7f1a4a4cb0b6dee0e4021e00c35f305c503af+candidate.5b61da57565e71c3", "previous R2-A-FIX sourceRevision preserved verbatim");
  assertEqual(prevFixIdentity.packageDigest, "0484cf27c33a1d3643d229b42853646a7707abe556fb44bb839cdb98c622a519", "previous R2-A-FIX packageDigest preserved verbatim");
  assertEqual(prevFixIdentity.identityDigest, "8cd6a126f439440bb6cab4bab7f2dea3fd397cbea24bfd0876330dfc3ea46c25", "previous R2-A-FIX identityDigest preserved verbatim");
  const prevFixSummary = readJson(join(prevFixDir, "evidence-summary.json"));
  assertEqual(prevFixSummary.candidateIdentityDigest, prevFixIdentity.identityDigest, "previous R2-A-FIX summary stays bound to previous R2-A-FIX candidate, not relabeled");
  assert(prevFixSummary.candidateIdentityDigest !== identity.identityDigest, "previous R2-A-FIX summary distinct from current FIX2 candidate");
  assert(existsSync(join(prevFixDir, "交付回执.md")), "previous R2-A-FIX receipt preserved");
  assert(existsSync(join(prevFixDir, "review/sdd-tdd-recheck15.md")), "previous R2-A-FIX recheck15 PASS report preserved");
  for (let i = 1; i <= 14; i++) assert(existsSync(join(prevFixDir, `review/sdd-tdd-recheck${i === 1 ? "" : i}.md`)), `previous R2-A-FIX review report ${i} preserved`);

  const fix2Dir = join(repoRoot, "evals/runs/r2-a-fix2");
  const fix2Identity = readJson(join(fix2Dir, "candidate-identity.json"));
  assertEqual(fix2Identity.task, "SFDE-B01-R2-A-FIX2", "R2-A-FIX2 identity task marker preserved");
  assert(typeof fix2Identity.sourceRevision === "string" && fix2Identity.sourceRevision.includes("+candidate."), "R2-A-FIX2 identity has frozen candidate sourceRevision");
  assert(typeof fix2Identity.identityDigest === "string" && fix2Identity.identityDigest.length === 64, "R2-A-FIX2 identityDigest present");
  const fix2Summary = readJson(join(fix2Dir, "evidence-summary.json"));
  assertEqual(fix2Summary.candidateIdentityDigest, fix2Identity.identityDigest, "R2-A-FIX2 summary stays bound to FIX2 candidate, not relabeled to current");
  assert(fix2Summary.candidateIdentityDigest !== identity.identityDigest, "FIX2 summary distinct from current candidate");
  assert(existsSync(join(fix2Dir, "交付回执.md")), "R2-A-FIX2 receipt preserved");
  assert(existsSync(join(fix2Dir, "review")), "R2-A-FIX2 review directory preserved");
  assert(existsSync(join(fix2Dir, "git-candidate/manifest.json")), "R2-A-FIX2 git candidate manifest preserved");

  const fix3Dir = join(repoRoot, "evals/runs/r2-a-fix3");
  const fix3Identity = readJson(join(fix3Dir, "candidate-identity.json"));
  assertEqual(fix3Identity.task, "SFDE-B01-R2-A-FIX3", "R2-A-FIX3 identity task marker preserved");
  assert(typeof fix3Identity.identityDigest === "string" && fix3Identity.identityDigest.length === 64, "R2-A-FIX3 identityDigest present");
  const fix3Summary = readJson(join(fix3Dir, "evidence-summary.json"));
  assertEqual(fix3Summary.candidateIdentityDigest, fix3Identity.identityDigest, "R2-A-FIX3 summary stays bound to FIX3 candidate, not relabeled to current");
  assert(fix3Summary.candidateIdentityDigest !== identity.identityDigest, "FIX3 summary distinct from current candidate");
  assert(existsSync(join(fix3Dir, "交付回执.md")), "R2-A-FIX3 receipt preserved");
  assert(existsSync(join(fix3Dir, "review")), "R2-A-FIX3 review directory preserved");
  assert(existsSync(join(fix3Dir, "git-candidate/manifest.json")), "R2-A-FIX3 git candidate manifest preserved");

  const fix4Dir = join(repoRoot, "evals/runs/r2-a-fix4");
  const fix4Identity = readJson(join(fix4Dir, "candidate-identity.json"));
  assertEqual(fix4Identity.task, "SFDE-B01-R2-A-FIX4", "R2-A-FIX4 identity task marker preserved");
  assert(typeof fix4Identity.identityDigest === "string" && fix4Identity.identityDigest.length === 64, "R2-A-FIX4 identityDigest present");
  const fix4Summary = readJson(join(fix4Dir, "evidence-summary.json"));
  assertEqual(fix4Summary.candidateIdentityDigest, fix4Identity.identityDigest, "R2-A-FIX4 summary stays bound to FIX4 candidate, not relabeled to current");
  assert(fix4Summary.candidateIdentityDigest !== identity.identityDigest, "FIX4 summary distinct from current candidate");
  assert(existsSync(join(fix4Dir, "交付回执.md")), "R2-A-FIX4 receipt preserved");
  assert(existsSync(join(fix4Dir, "review")), "R2-A-FIX4 review directory preserved");
  assert(existsSync(join(fix4Dir, "git-candidate/manifest.json")), "R2-A-FIX4 git candidate manifest preserved");

  const patchDir = join(repoRoot, "evals/runs/r2-a-fix4-patch");
  const patchIdentity = readJson(join(patchDir, "candidate-identity.json"));
  assertEqual(patchIdentity.task, "SFDE-B01-R2-A-FIX4-PATCH", "R2-A-FIX4-PATCH identity task marker preserved");
  assert(typeof patchIdentity.identityDigest === "string" && patchIdentity.identityDigest.length === 64, "R2-A-FIX4-PATCH identityDigest present");
  const patchSummary = readJson(join(patchDir, "evidence-summary.json"));
  assertEqual(patchSummary.candidateIdentityDigest, patchIdentity.identityDigest, "R2-A-FIX4-PATCH summary stays bound to PATCH candidate, not relabeled to current");
  assert(patchSummary.candidateIdentityDigest !== identity.identityDigest, "FIX4-PATCH summary distinct from current candidate");
  assert(existsSync(join(patchDir, "交付回执.md")), "R2-A-FIX4-PATCH receipt preserved");
  assert(existsSync(join(patchDir, "review")), "R2-A-FIX4-PATCH review directory preserved");
  assert(existsSync(join(patchDir, "git-candidate/manifest.json")), "R2-A-FIX4-PATCH git candidate manifest preserved");
});

test("R2-A-FIX4-PATCH-P06 candidate and host artifacts are bound to the current candidate and remain honest while prior FIX stays historical", () => {
  // SFDE-B02-0: P06 candidate was frozen before B01 commit 98b9448 (see docs/engineering/b01/SFDE-B01-验收归档.md);
  // preserve historical P06 identity instead of rebinding it to later builds.
  assertEqual(identity.sourceRevision, "53f7f1a4a4cb0b6dee0e4021e00c35f305c503af+candidate.6a1bb3d36b5784c3", "R2-A-FIX historical sourceRevision preserved");
  assertEqual(identity.packageDigest, "a1967bcfbf0fb182e8b2e3801f57eeeae1761c595a08be0bb691aaf4af8a6ffd", "R2-A-FIX historical packageDigest preserved");
  assertEqual(computeIdentityDigest(identity), identity.identityDigest, "R2-A-FIX frozen identity digest self-consistent");
  assertEqual(checkCandidateBuildConsistency(repoRoot).ok, true, "current repository build artifacts remain self-consistent");
  void sharedManifest;
  assertEqual(identity.task, "SFDE-B01-R2-A-FIX4-PATCH-P06", "identity records R2-A-FIX4-PATCH-P06 task");
  assert(identity.evaluationLogicDigest && identity.evaluationLogic?.digest === identity.evaluationLogicDigest, "identity binds evaluation logic digest");
  assert(identity.evaluationLogic?.files?.["scripts/summarize-evidence.mjs"], "evaluation logic records summarizer content digest");
  assert(identity.evaluationLogic?.files?.["evals/r2-a-fix4-patch-p06/batch-expectations.json"], "evaluation logic records new FIX4-PATCH-P06 expectation content digest");
  assertEqual(typeof identity.evaluationLogicDigest === "string" && identity.evaluationLogicDigest.length === 64, true, "historical evaluationLogicDigest preserved");
  void readCandidateIdentity;

  const batch = latestBoundArtifact(fixDir, "batch", "batch1-summary.json");
  assert(batch, "candidate-bound R2-A-FIX batch summary exists");
  assertEqual(batch.json.sourceRevision, identity.sourceRevision, "batch bound sourceRevision");
  assertEqual(batch.json.packageDigest, identity.packageDigest, "batch bound packageDigest");
  assert(batch.json.evaluation && typeof batch.json.evaluation.overallStatus === "string", "batch summary includes dynamic evaluation");
  assertEqual(batch.json.totalExpected, 18, "18-session matrix expected");
  assertEqual(batch.json.totalRecorded, 18, "18-session records present");
  if (batch.json.completedRuns === 0) {
    assertEqual(batch.json.skippedRuns, 18, "all 18 sessions honestly skipped without auth");
    assertEqual(batch.json.overallStatus, "NOT_PROVED", "unexecuted matrix stays NOT_PROVED");
    const one = readJson(join(repoRoot, batch.json.results[0].recordPath));
    assertEqual(one.skipped, true, "session marked skipped");
    assertEqual(one.observations, null, "no fabricated observations");
    assertEqual(one.pluginUsage, null, "no fabricated plugin usage");
  }

  const lifecycle = latestBoundArtifact(fixDir, "lifecycle", "lifecycle-evidence.json");
  assert(lifecycle, "candidate-bound R2-A-FIX lifecycle evidence exists");
  assertEqual(lifecycle.json.ok, true, "local lifecycle checks pass");
  assertEqual(lifecycle.json.personalConfigUnchanged, true, "personal config metadata unchanged");
  assertEqual(lifecycle.json.sourceHiddenVerification.agentRunsHiddenVerified, false, "agent source hidden not claimed without auth");
  const lcStr = JSON.stringify(lifecycle.json);
  assert(!/\/Users\//.test(lcStr), "lifecycle evidence has no personal absolute paths");
  for (const host of ["codex", "qoder"]) {
    const h = lifecycle.json.results[host];
    assertEqual(h.localLifecycleStatus, "PASS", `${host} local lifecycle pass`);
    assertEqual(h.tempRootCleaned, true, `${host} temp root cleaned`);
    assertEqual(h.isolation.sandboxMechanismProbe.verified, true, `${host} strict sandbox probe verified`);
    assertEqual(h.isolation.personalAuthReused, false, `${host} personal auth not reused`);
    assertEqual(h.steps.upgradeCorrupt.candidateDoctor.exitCode !== 0, true, `${host} corrupt upgrade rejected`);
    assertEqual(h.steps.rollback.doctor.exitCode, 0, `${host} rollback restored`);
    assertEqual(h.steps.disable.enabledState, false, `${host} disabled state observed`);
    assertEqual(h.steps.enterpriseFile.unchanged, true, `${host} enterprise fixture unchanged`);
  }

  const behavior = latestBoundArtifact(fixDir, "behavior", "sfde02-t02-evidence.json");
  assert(behavior, "candidate-bound SFDE-02-T02 behavior evidence exists");
  assertEqual(behavior.json.localDeterministicChecks.localProfessionalBasisAvailable, true, "local Q1/Q2 basis available");
  assertEqual(behavior.json.localDeterministicChecks.q1.distinguishesMissingFromZero, true, "Q1 distinguishes missing vs zero");
  assertEqual(behavior.json.localDeterministicChecks.q2.authorityMarkedUnverified, true, "Q2 authority unverified");
  assertEqual(behavior.json.continuousFollowUpPlan.turns.length, 2, "two-turn continuous plan defined");
  assertEqual(behavior.json.continuousFollowUpPlan.turn1NoPrematureTurn2, true, "turn 1 prompt does not expose turn 2");
  assertEqual(behavior.json.continuousFollowUpPlan.hostCapabilities.codex.supported, false, "codex continuous capability unverified");
  assertEqual(behavior.json.hostBehavior.status, "NOT_PROVED", "host behavior NOT_PROVED without real authorized session");
  assertEqual(behavior.json.hostBehavior.records.every((r: any) => r.skipped === true), true, "all host behavior runs skipped");
  assert(Array.isArray(behavior.json.sfde01BehaviorPlan?.phases) && behavior.json.sfde01BehaviorPlan.phases.length >= 4, "SFDE-01 behavior phase plan included");
});

test("R2-A-FIX4-PATCH-P06 stream measurements bind the new candidate and preserve earlier stream baselines", () => {
  const oldStream = readJson(join(repoRoot, "evals/runs/b01/stream/measurements.json"));
  assertEqual(oldStream.ok, true, "historical b01 stream baseline preserved");
  const r2StreamDirs = existsSync(join(r2Dir, "stream")) ? readdirSync(join(r2Dir, "stream")) : [];
  for (const d of r2StreamDirs) {
    const p = join(r2Dir, "stream", d, "measurements.json");
    if (existsSync(p)) assertEqual(readJson(p).packageDigest, r2Identity.packageDigest, "R2-A historical stream bound to R2-A packageDigest preserved");
  }
  const bound = latestBoundArtifact(fixDir, "stream", "measurements.json");
  assert(bound, "candidate-bound R2-A-FIX stream measurements exist");
  assertEqual(bound.json.ok, true, "R2-A-FIX stream checks pass");
  assert(bound.json.runDirRelative.startsWith("evals/runs/r2-a-fix4-patch-p06/stream/"), "stream stored in independent r2-a-fix4-patch-p06 directory");
  assertEqual(bound.json.candidateIdentityDigest, identity.identityDigest, "stream candidateIdentityDigest matches current candidate");
  assertEqual(bound.json.evaluationLogicDigest, identity.evaluationLogicDigest, "stream evaluationLogicDigest matches current candidate");
  const scale = bound.json.scenarios.filter((s: any) => s.kind === "scale");
  assertEqual(scale.length, 4, "N/2N/4N/long measured");
  assertEqual(scale[3].n, 20000, "long session 20000 events");
  for (const s of scale) {
    assertEqual(s.eventsFullyMatched, true, `${s.label} events read back`);
    assertEqual(s.summaryWriteCalls, 1, `${s.label} one summary write`);
  }
  const writeFull = bound.json.scenarios.find((s: any) => s.kind === "write_full");
  assertEqual(writeFull.complete, false, "write-full incomplete");
  assertEqual(writeFull.failureClass, "host_storage", "host storage failure classified");
  const corr = bound.json.scenarios.find((s: any) => s.kind === "agent_tool_correction");
  assertEqual(corr.complete, true, "agent tool correction distinct and complete");
  const crash = bound.json.scenarios.find((s: any) => s.kind === "abnormal_exit");
  assertEqual(crash.signal, "SIGKILL", "abnormal exit observed");
});

test("R2-A-FIX4-PATCH-P06 C10 summary separates deterministic pass from overall behavior NOT_PROVED and validates all records", async () => {
  const tpl = await buildSummaryTemplate();
  try {
  const run = runSummarizeCase(tpl.templateRoot, tpl.identity, "batch1-c10-selftest");
  const tmpOut = run.outDir;
  assertEqual(run.exitCode, 0, `fresh summarize CLI exit 0: ${run.stderr}`);
  const summary = run.summary;
  const sCheck = validateSchema(summarySchema, summary);
  assert(sCheck.valid, `summary schema valid: ${sCheck.errors.map((e) => e.message).join("; ")}`);
  assertEqual(summary.candidateRef, tpl.identity.packageDigest, "summary bound to candidate");
  assertEqual(summary.sourceRevision, tpl.identity.sourceRevision, "summary sourceRevision bound");
  assertEqual(summary.candidateIdentityDigest, tpl.identity.identityDigest, "summary binds candidateIdentityDigest");
  assertEqual(summary.deterministicVerdict, "PASS", "deterministic engineering verdict PASS");
  assertEqual(summary.behaviorVerdict, "NOT_PROVED", "overall behavior verdict NOT_PROVED");
  assertEqual(summary.verdict, "NOT_PROVED", "overall summary verdict NOT_PROVED (not mixed as PASS)");
  assertEqual(summary.candidateMismatches.length, 0, "no candidate-mismatched artifacts counted");
  assertEqual(summary.tapBinding.ok, true, "TAP bound to candidate");
  assertEqual(summary.testRun.verdict, "PASS", "full test run evaluation PASS");
  assertEqual(summary.regressionChecks.l1.verdict, "PASS", "L1 regression PASS");
  assertEqual(summary.regressionChecks.behavior.verdict, "NOT_PROVED", "behavior regression NOT_PROVED");
  const cleanScan = scanForSensitiveData(JSON.stringify(summary), { home: process.env.HOME, repoRoot });
  assertEqual(cleanScan.length, 0, "summary passes sensitive data scan");

  const recDir = join(tmpOut, "evidence-records");
  const files = readdirSync(recDir).filter((f) => f.endsWith(".json"));
  assert(files.length >= 35, `enough evidence records (${files.length})`);
  for (const f of files) {
    const rec = readJson(join(recDir, f));
    const check = validateSchema(evidenceSchema, rec);
    assert(check.valid, `${f} matches evidence-record schema: ${check.errors.map((e) => e.message).join("; ")}`);
    assertEqual(rec.sourceRevision, tpl.identity.sourceRevision, `${f} bound to run sourceRevision`);
    assertEqual(rec.packageDigest, tpl.identity.packageDigest, `${f} bound to run packageDigest`);
    if (rec.independentReview && rec.independentReview.required === true) {
      assertEqual(typeof rec.independentReview.present, "boolean", `${f} review presence boolean`);
      if (rec.taskId === "batch1-composition" && rec.independentReview.present === true) {
        assert(rec.independentReview.reviewer && !["sfde", "self", "auto"].includes(String(rec.independentReview.reviewer)), `${f} fixture review is not self-review`);
        assert(rec.independentReview.evidenceRef, `${f} review evidenceRef present`);
      } else {
        assertEqual(rec.independentReview.present, false, `${f} engineering does not fabricate independent review`);
      }
    }
    if (rec.verdict === "PASS") {
      assert(rec.observed && rec.observed.status === "passed", `${f} PASS has actual observed passed`);
      assert(Array.isArray(rec.evidenceRefs) && rec.evidenceRefs.length > 0, `${f} PASS has evidenceRefs`);
    }
  }
  assertEqual(summary.items.find((i: any) => i.taskId === "batch1-composition")?.status, "PASS", "complete synthetic batch item PASS in isolated real summarize");
  assert(summary.items.some((i: any) => i.spec === "C04" && i.status === "PASS"), "C04 deterministic coverage PASS");
  for (const spec of ["SFDE-01", "SFDE-02", "SFDE-03"]) {
    for (let i = 1; i <= 6; i++) {
      const t = `T0${i}`;
      assert(summary.items.some((x: any) => x.spec === spec && x.test === t), `coverage includes ${spec} ${t}`);
    }
  }
  for (let n = 1; n <= 7; n++) {
    assert(summary.items.some((i: any) => i.taskId === `R1-0${n}` && i.status === "PASS"), `R1-0${n} deterministic PASS`);
  }
  for (let n = 1; n <= 5; n++) {
    assert(summary.items.some((i: any) => i.taskId === `R2-0${n}` && i.status === "PASS"), `R2-0${n} deterministic PASS`);
  }
  const l1 = readJson(join(tmpOut, "regression-l1-result.json"));
  assertEqual(l1.exitCode, 0, "L1 regression CLI exit 0");
  assertEqual(l1.response.data.verdict, "PASS", "L1 regression verdict PASS");
  const beh = readJson(join(tmpOut, "regression-behavior-result.json"));
  assertEqual(beh.exitCode, 3, "behavior regression blocked exit 3");
  assertEqual(beh.response.data.verdict, "NOT_PROVED", "behavior regression NOT_PROVED on unexecuted host behavior tasks");
  const codes = new Set((beh.response.data.unchecked || []).map((u: any) => u.code));
  assert(codes.has("independent_review_missing"), "independent review missing recorded");
  } finally {
    tpl.cleanup();
  }
});
