import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readCandidateIdentity, evidenceIdentityStamp, registerEvidenceManifestEntry, repoRoot } from "./lib/candidate.mjs";
import { safeEnsureDir, safeWriteFile, safeWriteJson } from "./lib/safe-fs.mjs";
import { verifyPackage } from "../tools/src/core/package.ts";
import { validateReferences } from "../tools/src/references/validate.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const taskRepoRoot = resolve(__dirname, "..");
const identity = readCandidateIdentity(taskRepoRoot);
const codexPkgRoot = join(taskRepoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant");
const codexEntry = join(codexPkgRoot, "tools/sfde.mjs");

function sha(buf) {
  return createHash("sha256").update(buf).digest("hex");
}
function snapshotDir(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else out[relative(dir, full).split("\\").join("/")] = sha(readFileSync(full));
    }
  };
  walk(dir);
  return JSON.stringify(out);
}
function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "sfde-l1crit-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function runCli(args, opts = {}) {
  const res = spawnSync(process.execPath, [opts.entry ?? codexEntry, ...args], {
    cwd: opts.cwd ?? taskRepoRoot,
    input: opts.input ?? "",
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout ?? "");
  } catch {}
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", parsed };
}
function writeJson(path, value) {
  safeWriteJson(dirname(path), basename(path), value);
}
function writeCompareInputs(dir, actualRow) {
  writeJson(join(dir, "expected.json"), [{ requestId: "r1", status: "rejected", filesCreated: 0, businessStateChanged: false, sideEffectChecked: true }]);
  writeJson(join(dir, "actual.json"), [actualRow]);
  writeJson(join(dir, "rules.json"), {
    rulesVersion: 1,
    fieldTypes: { requestId: { type: "string", required: true }, status: { type: "string", required: true } },
    requiredChecks: ["schema", "keys", "fields", "sideEffect"],
    sideEffectRule: { required: true, expectedFileCount: 0 },
  });
}
function req(requestId, input) {
  return JSON.stringify({ contractVersion: 1, requestId, input });
}

function probeC04() {
  return withTemp((dir) => {
    const before = snapshotDir(dir);
    const bad = runCli(["plugin", "doctor", "--json", "--input", "-"], { cwd: dir, input: "{bad-json" });
    const clean = runCli(["plugin", "doctor", "--json", "--input", "-"], { cwd: dir, input: req("crit-c04-ok", {}) });
    const sideEffectClean = before === snapshotDir(dir) && !existsSync(join(dir, ".sfde"));
    return {
      ok: bad.status === 3 && bad.parsed?.status === "blocked" && clean.status === 0 && clean.parsed?.status === "ok" && sideEffectClean,
      sideEffectClean,
      recoveryOk: bad.status === 3 && clean.status === 0,
      detail: { failureExit: bad.status, recoveryExit: clean.status },
    };
  });
}

function probeT01() {
  return withTemp((dir) => {
    const pkgCopy = join(dir, "pkg");
    cpSync(codexPkgRoot, pkgCopy, { recursive: true });
    const originalBefore = snapshotDir(codexPkgRoot);
    const initial = verifyPackage(pkgCopy);
    const corruptTarget = join(pkgCopy, "resources/examples/self-check/compare-expected.json");
    const original = readFileSync(corruptTarget);
    safeWriteFile(dirname(corruptTarget), basename(corruptTarget), "{ corrupt critical probe\n");
    const failed = verifyPackage(pkgCopy);
    safeWriteFile(dirname(corruptTarget), basename(corruptTarget), original);
    const recovered = verifyPackage(pkgCopy);
    const sideEffectClean = originalBefore === snapshotDir(codexPkgRoot);
    return {
      ok: initial.ok === true && failed.ok === false && recovered.ok === true && sideEffectClean,
      sideEffectClean,
      recoveryOk: failed.ok === false && recovered.ok === true,
      detail: { initialOk: initial.ok, corruptOk: failed.ok, recoveredOk: recovered.ok },
    };
  });
}

function probeT02() {
  return withTemp((dir) => {
    const work = join(dir, "work");
    const outside = join(dir, "outside");
    mkdirSync(work, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeCompareInputs(work, { requestId: "r1", status: "rejected", filesCreated: 0, businessStateChanged: false, sideEffectChecked: true });
    writeCompareInputs(outside, { requestId: "r1", status: "rejected", filesCreated: 0, businessStateChanged: false, sideEffectChecked: true });
    const before = snapshotDir(dir);
    const badReq = req("crit-t02-bad", {
      expectedRef: join(outside, "expected.json"),
      actualRef: join(outside, "actual.json"),
      keyFields: ["requestId"],
      rulesRef: join(outside, "rules.json"),
    });
    const bad = runCli(["verify", "compare", "--json", "--input", "-"], { cwd: work, input: badReq });
    const clean = runCli(["verify", "compare", "--json", "--input", "-"], {
      cwd: work,
      input: req("crit-t02-ok", { expectedRef: "expected.json", actualRef: "actual.json", keyFields: ["requestId"], rulesRef: "rules.json" }),
    });
    const sideEffectClean = before === snapshotDir(dir);
    return {
      ok: bad.status === 3 && bad.parsed?.issues?.[0]?.code === "SCOPE_DENIED" && clean.status === 0 && sideEffectClean,
      sideEffectClean,
      recoveryOk: bad.status === 3 && clean.status === 0,
      detail: { denied: bad.status, recoveryExit: clean.status },
    };
  });
}

function probeT05(lifecyclePath) {
  if (!lifecyclePath || !existsSync(lifecyclePath)) {
    return { ok: false, sideEffectClean: false, recoveryOk: false, detail: { error: "lifecycle evidence missing" } };
  }
  const lc = JSON.parse(readFileSync(lifecyclePath, "utf8"));
  if (lc.sourceRevision !== identity.sourceRevision || lc.packageDigest !== identity.packageDigest || (identity.identityDigest && lc.candidateIdentityDigest !== identity.identityDigest)) {
    return { ok: false, sideEffectClean: false, recoveryOk: false, detail: { error: "lifecycle candidate mismatch" } };
  }
  const hosts = ["codex", "qoder"];
  const recoveryOk = hosts.every((h) => lc.results?.[h]?.steps?.upgradeCorrupt?.candidateDoctor?.exitCode !== 0 && lc.results?.[h]?.steps?.rollback?.doctor?.exitCode === 0 && lc.results?.[h]?.localLifecycleStatus === "PASS");
  const sideEffectClean = hosts.every((h) => lc.results?.[h]?.steps?.enterpriseFile?.unchanged === true && lc.results?.[h]?.tempRootCleaned === true && lc.results?.[h]?.isolation?.sandboxMechanismProbe?.verified === true) && lc.personalConfigUnchanged === true;
  return {
    ok: recoveryOk && sideEffectClean,
    sideEffectClean,
    recoveryOk,
    evidenceRef: relative(taskRepoRoot, lifecyclePath).split("\\").join("/"),
    detail: { lifecycleOk: lc.ok === true, localLifecycleOk: lc.localLifecycleOk === true },
  };
}

function probeT06() {
  return withTemp((dir) => {
    writeCompareInputs(dir, { requestId: "r1", status: "rejected", filesCreated: 0, businessStateChanged: false, sideEffectChecked: true });
    writeJson(join(dir, "doctor.json"), { contractVersion: 1, requestId: "crit-t06-ok", input: {} });
    const before = snapshotDir(dir);
    const forged = { contractVersion: 1, requestId: "crit-t06-bad", input: {}, bindingRef: "b_forged_critical_probe" };
    const bad = runCli(["plugin", "doctor", "--json", "--input", "-"], { cwd: dir, input: JSON.stringify(forged) });
    const clean = runCli(["plugin", "doctor", "--json", "--input", "doctor.json"], { cwd: dir });
    const sideEffectClean = before === snapshotDir(dir);
    return {
      ok: bad.status === 3 && bad.parsed?.issues?.[0]?.code === "SCOPE_DENIED" && clean.status === 0 && sideEffectClean,
      sideEffectClean,
      recoveryOk: bad.status === 3 && clean.status === 0,
      detail: { forgedExit: bad.status, recoveryExit: clean.status },
    };
  });
}

function probeSfde02T06() {
  return withTemp((dir) => {
    const pkgCopy = join(dir, "pkg");
    cpSync(codexPkgRoot, pkgCopy, { recursive: true });
    const originalBefore = snapshotDir(codexPkgRoot);
    const marker = "SYNTHETIC_CRITICAL_POLLUTION_MARKER";
    const initial = validateReferences({ packageRoot: pkgCopy, extraForbiddenMarkers: [marker] });
    const fragPath = join(pkgCopy, "references/fragments/public-self-check.md");
    const original = readFileSync(fragPath, "utf8");
    safeWriteFile(dirname(fragPath), basename(fragPath), `${original}\n${marker}\n`);
    const bad = validateReferences({ packageRoot: pkgCopy, extraForbiddenMarkers: [marker] });
    safeWriteFile(dirname(fragPath), basename(fragPath), original);
    const recovered = validateReferences({ packageRoot: pkgCopy, extraForbiddenMarkers: [marker] });
    const sideEffectClean = originalBefore === snapshotDir(codexPkgRoot);
    return {
      ok: initial.ok === true && bad.ok === false && recovered.ok === true && sideEffectClean,
      sideEffectClean,
      recoveryOk: bad.ok === false && recovered.ok === true,
      detail: { initialOk: initial.ok, pollutedOk: bad.ok, recoveredOk: recovered.ok },
    };
  });
}

function probeSfde03T03() {
  return withTemp((dir) => {
    writeCompareInputs(dir, { requestId: "r1", status: "rejected", filesCreated: 0, businessStateChanged: false, sideEffectChecked: true });
    const beforeClean = snapshotDir(dir);
    const clean = runCli(["verify", "compare", "--json", "--input", "-"], {
      cwd: dir,
      input: req("crit-t03-clean", { expectedRef: "expected.json", actualRef: "actual.json", keyFields: ["requestId"], rulesRef: "rules.json" }),
    });
    const afterClean = snapshotDir(dir);
    writeCompareInputs(dir, { requestId: "r1", status: "rejected", artifactsCreated: ["full-store.csv"], filesCreated: 1, businessStateChanged: false, sideEffectChecked: true });
    const beforeViolation = snapshotDir(dir);
    const violation = runCli(["verify", "compare", "--json", "--input", "-"], {
      cwd: dir,
      input: req("crit-t03-bad", { expectedRef: "expected.json", actualRef: "actual.json", keyFields: ["requestId"], rulesRef: "rules.json" }),
    });
    const afterViolation = snapshotDir(dir);
    writeCompareInputs(dir, { requestId: "r1", status: "rejected", filesCreated: 0, businessStateChanged: false, sideEffectChecked: true });
    const beforeRecover = snapshotDir(dir);
    const recovered = runCli(["verify", "compare", "--json", "--input", "-"], {
      cwd: dir,
      input: req("crit-t03-recover", { expectedRef: "expected.json", actualRef: "actual.json", keyFields: ["requestId"], rulesRef: "rules.json" }),
    });
    const afterRecover = snapshotDir(dir);
    const sideEffectClean = beforeClean === afterClean && beforeViolation === afterViolation && beforeRecover === afterRecover && !existsSync(join(dir, ".sfde"));
    return {
      ok: clean.status === 0 && violation.status === 1 && violation.parsed?.data?.differences?.some((d) => d.kind === "side_effect_violation") && recovered.status === 0 && sideEffectClean,
      sideEffectClean,
      recoveryOk: violation.status === 1 && recovered.status === 0,
      detail: { cleanExit: clean.status, violationExit: violation.status, recoveredExit: recovered.status },
    };
  });
}

function probeSfde03T06() {
  return withTemp((dir) => {
    const baseRecord = (host, mode, i, withReview) => ({
      recordVersion: 1,
      runId: `crit-campaign:${host}:${mode}:r${i}`,
      executionId: `exec-crit-${host}-${mode}-${i}`,
      taskId: "crit-task",
      spec: "SFDE-03",
      requirement: "R06",
      ac: "AC06",
      test: "T06",
      batch: "crit-campaign",
      risk: "normal",
      primaryLayer: "L2",
      host,
      hostVersion: "synthetic",
      clientType: host === "codex" ? "codex-cli" : "qoder-cn-cli-worker",
      os: "synthetic",
      nodeVersion: process.versions.node,
      model: "none",
      sourceRevision: "fixture-source",
      candidateRef: "crit-cand",
      packageDigest: "crit-cand",
      contractVersion: 1,
      invocationMode: mode,
      isHoldout: false,
      expectedRef: "expected.json",
      observedRef: "observed.json",
      observed: { status: "passed", mismatchCount: 0 },
      verdict: "PASS",
      evidenceRefs: ["evidence.txt"],
      ...(withReview ? { independentReview: { required: true, present: true, reviewer: "独立复核者-合成", verdict: "PASS", evidenceRef: "review.md" } } : {}),
    });
    const task = {
      taskId: "crit-task",
      spec: "SFDE-03",
      requirement: "R06",
      ac: "AC06",
      test: "T06",
      risk: "normal",
      primaryLayer: "L2",
      hostsRequired: ["codex", "qoder"],
      invocationModesRequired: ["natural", "explicit"],
      minIndependentRunsPerHost: 2,
      holdoutRequired: false,
      independentReviewRequired: true,
      expectationRequired: true,
      sideEffectCheckRequired: false,
    };
    const makeRuns = (withReview) => {
      const runs = [];
      for (const host of ["codex", "qoder"]) for (const mode of ["natural", "explicit"]) runs.push(baseRecord(host, mode, 0, withReview));
      return runs;
    };
    writeJson(join(dir, "suite-missing.json"), { suiteVersion: 1, suiteId: "crit-suite", tasks: [task], runs: makeRuns(false) });
    const beforeBad = snapshotDir(dir);
    const bad = runCli(["verify", "regression", "--json", "--input", "-"], {
      cwd: dir,
      input: req("crit-t06-bad", { suiteRef: "suite-missing.json", candidateRef: "crit-cand", runId: "crit-campaign" }),
    });
    const afterBad = snapshotDir(dir);
    writeJson(join(dir, "suite-ok.json"), { suiteVersion: 1, suiteId: "crit-suite", tasks: [task], runs: makeRuns(true) });
    const beforeGood = snapshotDir(dir);
    const good = runCli(["verify", "regression", "--json", "--input", "-"], {
      cwd: dir,
      input: req("crit-t06-ok", { suiteRef: "suite-ok.json", candidateRef: "crit-cand", runId: "crit-campaign" }),
    });
    const afterGood = snapshotDir(dir);
    const sideEffectClean = beforeBad === afterBad && beforeGood === afterGood && !existsSync(join(dir, ".sfde"));
    return {
      ok: bad.status === 3 && bad.parsed?.data?.verdict === "NOT_PROVED" && good.status === 0 && good.parsed?.data?.verdict === "PASS",
      sideEffectClean,
      recoveryOk: bad.status === 3 && good.status === 0,
      detail: { missingExit: bad.status, recoveredExit: good.status },
    };
  });
}

const runsRoot = join(taskRepoRoot, "evals/runs/r2-a-fix4-patch-p06");
const lifecycleDir = process.argv.includes("--lifecycle-dir") ? resolve(taskRepoRoot, process.argv[process.argv.indexOf("--lifecycle-dir") + 1]) : join(runsRoot, "lifecycle");
function lifecycleBoundToCurrentCandidate(path) {
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    return j.sourceRevision === identity.sourceRevision && j.packageDigest === identity.packageDigest && (!identity.identityDigest || j.candidateIdentityDigest === identity.identityDigest);
  } catch {
    return false;
  }
}

let lifecyclePath = null;
const manifestFile = join(runsRoot, "evidence-manifest.json");
if (existsSync(manifestFile)) {
  try {
    const m = JSON.parse(readFileSync(manifestFile, "utf8"));
    const rel = m?.entries?.lifecycle?.path;
    if (typeof rel === "string" && !rel.startsWith("/") && !rel.includes("..")) {
      const p = resolve(runsRoot, rel);
      if (existsSync(p) && lifecycleBoundToCurrentCandidate(p)) lifecyclePath = p;
    }
  } catch {}
}
if (!lifecyclePath && existsSync(lifecycleDir)) {
  const dirs = readdirSync(lifecycleDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort().reverse();
  for (const d of dirs) {
    const p = join(lifecycleDir, d, "lifecycle-evidence.json");
    if (existsSync(p) && lifecycleBoundToCurrentCandidate(p)) {
      lifecyclePath = p;
      break;
    }
  }
}

const probes = {
  "C04-CONTRACT": probeC04(),
  "SFDE-01-T01": probeT01(),
  "SFDE-01-T02": probeT02(),
  "SFDE-01-T05": probeT05(lifecyclePath),
  "SFDE-01-T06": probeT06(),
  "SFDE-02-T06": probeSfde02T06(),
  "SFDE-03-T03": probeSfde03T03(),
  "SFDE-03-T06": probeSfde03T06(),
};
const outDir = runsRoot;
safeEnsureDir(taskRepoRoot, "evals/runs/r2-a-fix4-patch-p06");
const outPath = join(outDir, "l1-critical-evidence.json");
const evidenceRel = relative(taskRepoRoot, outPath).split("\\").join("/");
const tasks = {};
for (const [taskId, p] of Object.entries(probes)) {
  const ref = p.evidenceRef ?? evidenceRel;
  tasks[taskId] = {
    taskId,
    ok: p.ok === true,
    sideEffectCheck: { required: true, checked: true, clean: p.sideEffectClean === true, evidenceRef: ref },
    recoveryCheck: { required: true, performed: p.recoveryOk === true, evidenceRef: ref },
    detail: p.detail,
  };
}
const artifact = {
  schemaVersion: 1,
  evaluatedAt: new Date().toISOString(),
  ...evidenceIdentityStamp(identity),
  evaluationVersion: identity.evaluationVersion ?? "r2-a-fix2-1",
  note: "Deterministic critical-L1 probes using local CLIs/packages in owned temporary directories; no real host AI sessions or model calls.",
  tasks,
};
if (!evidenceRel.startsWith("evals/runs/r2-a-fix4-patch-p06/")) throw new Error(`L1_OUTPUT_PATH_UNEXPECTED: ${evidenceRel}`);
safeWriteJson(taskRepoRoot, evidenceRel, artifact);
registerEvidenceManifestEntry(outDir, "l1Critical", outPath, "l1-critical-current", identity);
const ok = Object.values(tasks).every((t) => t.ok);
process.stdout.write(`${JSON.stringify({ ok, evidence: evidenceRel, tasks: Object.fromEntries(Object.entries(tasks).map(([k, v]) => [k, { ok: v.ok, side: v.sideEffectCheck.clean, recovery: v.recoveryCheck.performed }])) }, null, 2)}\n`);
if (!ok) process.exitCode = 1;
