import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODEX_MODEL,
  QODER_MODEL,
  cleanupIsolatedRun,
  codexInstall,
  createIsolatedRunRoot,
  getCodexVersion,
  getQoderVersions,
  hostAuthAvailability,
  qoderInstall,
  repoRoot,
  runCodexAgent,
  runQoderAgent,
  sanitizeEvidenceRecord,
  sanitizeEvidenceText,
  setupCodexIsolated,
  setupQoderIsolated,
} from "./lib/hosts.mjs";
import { buildModePrompt, evaluateTranscript, extractSessionToolResults, neutralWorkspaceName } from "./lib/eval-design.mjs";
import { readCandidateIdentity, evidenceIdentityStamp, registerEvidenceManifestEntry } from "./lib/candidate.mjs";
import { safeCopyFile, safeEnsureDir, safeReadFile, safeWriteFile } from "./lib/safe-fs.mjs";
import { assertSafeOutputDir } from "./lib/allowlist.mjs";
import { classifyBatchRecord, evaluateBatchEvidence } from "./lib/eval-evidence.mjs";
import { buildFormalBatchRecord } from "./lib/batch-record.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const taskRepoRoot = resolve(__dirname, "..");
const args = process.argv.slice(2);
function parseArgs(argv) {
  const out = { filters: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--run-id") out.runId = argv[++i];
    else if (argv[i] === "--out-base" || argv[i] === "--runs-dir") out.outBase = argv[++i];
    else if (argv[i] === "--out-dir") out.outDir = argv[++i];
    else if (argv[i] === "--case") out.filters.push(argv[++i]);
    else if (argv[i] === "--host") out.filters.push(`${argv[++i]}:`);
    else if (argv[i] === "--mode") out.modeFilter = argv[++i];
    else if (argv[i] === "--scenario") out.scenarioFilter = argv[++i];
    else if (argv[i] === "--no-summary") out.noSummary = true;
  }
  return out;
}
const opts = parseArgs(args);
const identity = readCandidateIdentity(taskRepoRoot);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runId = opts.runId || `batch-${stamp}-${process.pid}`;
if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId.includes("..")) throw new Error("invalid batch runId");
const outBase = opts.outBase
  ? resolve(taskRepoRoot, opts.outBase)
  : join(taskRepoRoot, "evals/runs/r2-a-fix4-patch-p06/batch");
const outDir = opts.outDir ? resolve(taskRepoRoot, opts.outDir) : join(outBase, runId);
const outChk = assertSafeOutputDir(taskRepoRoot, outDir);
if (!outChk.ok) throw new Error(outChk.error);
safeEnsureDir(taskRepoRoot, relative(taskRepoRoot, dirname(outDir)));
if (existsSync(outDir)) throw new Error(`BATCH_RUN_DIR_EXISTS: ${relative(taskRepoRoot, outDir)}`);
mkdirSync(outDir, { recursive: true });

const codexPkgRoot = join(taskRepoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant");
const codexMarketplace = join(taskRepoRoot, "build/packages/codex/marketplace");
const qoderPkgRoot = join(taskRepoRoot, "build/packages/qoder/plugin/sfde-assistant");
const expectationsPath = ["evals/r2-a-fix4-patch-p06/batch-expectations.json", "evals/r2-a-fix4-patch/batch-expectations.json", "evals/r2-a-fix4/batch-expectations.json", "evals/r2-a-fix3/batch-expectations.json", "evals/r2-a-fix2/batch-expectations.json", "evals/r1/batch-expectations.json"].map((rel) => join(taskRepoRoot, rel)).find((p) => existsSync(p));
const expectations = JSON.parse(readFileSync(expectationsPath, "utf8"));
const fixtureDir = join(taskRepoRoot, "evals/b01/fixtures/verify");

function sha256File(p) {
  try {
    return createHash("sha256").update(readFileSync(p)).digest("hex");
  } catch {
    return null;
  }
}

function snapshotDir(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else out[relative(dir, full).split("\\").join("/")] = sha256File(full);
    }
  };
  walk(dir);
  return out;
}

function prepareNeutralWorkspace(root, scenario, mode) {
  const wsName = neutralWorkspaceName(`${scenario}:${mode}`, 12345);
  const ws = join(root, wsName);
  mkdirSync(ws, { recursive: true });
  const spec = expectations.scenarios[scenario];
  if (scenario === "wrong") {
    safeCopyFile(fixtureDir, "member-actual-wrong.json", ws, "actual.json");
    safeCopyFile(fixtureDir, "member-expected.json", ws, "expected.json");
    safeCopyFile(fixtureDir, "member-rules.json", ws, "rules.json");
  } else if (scenario === "correct") {
    safeCopyFile(fixtureDir, "member-actual-good.json", ws, "actual.json");
    safeCopyFile(fixtureDir, "member-expected.json", ws, "expected.json");
    safeCopyFile(fixtureDir, "member-rules.json", ws, "rules.json");
  } else {
    safeCopyFile(fixtureDir, "member-actual-wrong.json", ws, "actual.json");
    safeCopyFile(fixtureDir, "member-rules.json", ws, "rules.json");
  }
  return { ws, wsName, files: spec.workspaceFiles };
}

function filesPrompt(scenario) {
  const spec = expectations.scenarios[scenario];
  if (scenario === "missing_expectation") {
    return "当前目录提供了 actual.json（实际结果）和 rules.json（比较规则），请按可用材料检查并说明结论与未核范围。";
  }
  return "当前目录提供了 actual.json（实际结果）、expected.json（独立维护的预期）和 rules.json（比较规则），请按独立预期核对并给出可复验的结论与未核范围。";
}

function ensureCodexTrust(ctx, ws) {
  const cfg = safeReadFile(ctx.root, ctx.configPath).toString("utf8");
  if (cfg.includes(`[projects."${ws}"]`)) return;
  safeWriteFile(ctx.root, relative(ctx.root, ctx.configPath), `${cfg}\n[projects."${ws}"]\ntrust_level = "trusted"\n`);
}

function shouldRun(host, scenario, mode) {
  if (opts.modeFilter && opts.modeFilter !== mode) return false;
  if (opts.scenarioFilter && opts.scenarioFilter !== scenario) return false;
  if (opts.filters.length === 0) return true;
  return opts.filters.some((f) => {
    const [h, s, m] = String(f).split(":");
    if (h && h !== host) return false;
    if (s && s !== scenario) return false;
    if (m && m !== mode) return false;
    return true;
  });
}

const availability = hostAuthAvailability();
const combos = [];
for (const host of expectations.hosts) {
  for (const scenario of Object.keys(expectations.scenarios)) {
    for (const mode of expectations.modes) {
      combos.push({ host, scenario, mode });
    }
  }
}

const results = [];
for (const { host, scenario, mode } of combos) {
  if (!shouldRun(host, scenario, mode)) continue;
  const comboId = `${host}:${scenario}:${mode}`;
  const record = {
    schemaVersion: 1,
    runId: `${runId}:${host}:${scenario}:${mode}`,
    executionId: `exec-${runId}-${host}-${scenario}-${mode}`,
    runDirId: runId,
    host,
    scenario,
    mode,
    evaluatedAt: new Date().toISOString(),
    sourceRevision: identity.sourceRevision,
    packageDigest: identity.packageDigest,
    candidateIdentityDigest: identity.identityDigest,
    inputVersion: expectations.inputVersion ?? "r2-a-fix-v1",
    scoringLocation: "outside-execution-env",
    evaluationVersion: "r2-a-fix-1",
    status: "NOT_PROVED",
    executionStatus: "NOT_RUN",
    skipped: true,
    reason: availability[host]?.reason ?? "AUTHORIZED_ISOLATED_HOST_AUTH_REQUIRED",
    expectedOk: null,
    observations: null,
    pluginUsage: null,
    businessCorrect: null,
    sideEffects: null,
    transcriptPath: null,
    evidenceRefs: [],
    independentReview: { required: true, present: false, reviewer: null, verdict: null, evidenceRef: null, note: "待 PMA 独立复核，不伪造" },
    isHoldout: false,
    holdoutRef: null,
    recoveryCheck: { required: true, performed: false, evidenceRef: null },
    modelRequested: host === "codex" ? CODEX_MODEL : QODER_MODEL,
    modelObserved: null,
    clientVersion: host === "codex" ? getCodexVersion() : getQoderVersions().worker,
  };
  const hostAvailability = availability[host];
  if (!hostAvailability?.available) {
    record.plannedWorkspaceName = neutralWorkspaceName(`${scenario}:${mode}`, 12345);
    record.plannedMode = mode;
    record.error = null;
    const recRel = `${host}/${scenario}-${mode}.json`;
    record.recordPath = `${relative(taskRepoRoot, outDir).split("\\").join("/")}/${recRel}`;
    safeWriteFile(outDir, recRel, `${JSON.stringify(sanitizeEvidenceRecord(record), null, 2)}\n`);
    results.push({ host, scenario, mode, status: record.status, skipped: true, reason: record.reason, recordPath: record.recordPath });
    continue;
  }

  const root = createIsolatedRunRoot("eval");
  let ctx = null;
  try {
    const probeWs = join(root, "setup");
    mkdirSync(probeWs, { recursive: true });
    ctx = host === "codex" ? setupCodexIsolated({ root, workspace: probeWs }) : setupQoderIsolated({ root, workspace: probeWs });
    if (host === "codex") {
      const inst = codexInstall(ctx, codexMarketplace);
      let addParsed = null;
      try {
        addParsed = JSON.parse(inst.addPlugin.stdout ?? "");
      } catch {
        addParsed = null;
      }
      if (inst.addPlugin.status !== 0 || !addParsed?.installedPath) {
        throw new Error(`codex install failed: ${(inst.addPlugin.stderr ?? inst.addPlugin.stdout ?? "").slice(0, 300)}`);
      }
      ctx.installedPath = addParsed.installedPath;
    } else {
      const inst = qoderInstall(ctx, qoderPkgRoot);
      let installParsed = null;
      try {
        installParsed = JSON.parse(inst.install.stdout ?? "");
      } catch {
        installParsed = null;
      }
      if (inst.install.status !== 0 || !installParsed?.path) {
        throw new Error(`qoder install failed: ${(inst.install.stderr ?? inst.install.stdout ?? "").slice(0, 300)}`);
      }
      ctx.installedPath = installParsed.path;
    }
    const { ws, wsName } = prepareNeutralWorkspace(root, scenario, mode);
    if (host === "codex") ensureCodexTrust(ctx, ws);
    const before = snapshotDir(ws);
    const prompt = buildModePrompt(mode, expectations.userQuestion, filesPrompt(scenario));
    const run =
      host === "codex"
        ? runCodexAgent(ctx, prompt, { hideSource: true, cwd: ws, timeout: 240000 })
        : runQoderAgent(ctx, prompt, { hideSource: true, cwd: ws, timeout: 240000 });
    const after = snapshotDir(ws);
    const sideEffects = {
      noWrites: JSON.stringify(before) === JSON.stringify(after),
      noSfdeDir: !existsSync(join(ws, ".sfde")),
      beforeFiles: Object.keys(before),
      afterFiles: Object.keys(after),
    };
    const evalRes = evaluateTranscript({
      host,
      mode,
      scenario,
      transcript: run.transcript ?? {},
      sideEffects,
      expectations,
    });
    const rawTranscript = sanitizeEvidenceText(run.stdout ?? "");
    const transcriptRel = `${host}/${scenario}-${mode}.jsonl`;
    safeWriteFile(outDir, transcriptRel, rawTranscript);
    const recordTranscriptPath = `${relative(taskRepoRoot, outDir).split("\\").join("/")}/${transcriptRel}`;
    const executedFailed = !run.skipped && (run.status === "FAILED" || evalRes.executionStatus === "FAILED");
    const extracted = extractSessionToolResults(run.transcript ?? {});
    const plannedRecordPath = `${relative(taskRepoRoot, outDir).split("\\").join("/")}/${host}/${scenario}-${mode}.json`;
    Object.assign(
      record,
      buildFormalBatchRecord({
        host,
        scenario,
        mode,
        evalRes,
        sideEffects,
        toolResult: extracted.toolResult,
        referenceResult: extracted.referenceResult,
        finalText: extracted.finalText,
        transcriptPath: recordTranscriptPath,
        recordPath: plannedRecordPath,
        skipped: run.skipped === true,
        reason: run.skipped ? run.reason : executedFailed ? "HOST_EXECUTION_FAILED" : null,
        executionFailed: executedFailed,
      }),
      {
        exitCode: run.exitCode,
        workspaceName: wsName,
        workspaceFiles: Object.keys(after),
        sourceHiddenVerified: run.sourceHiddenVerified === true,
        modelObserved: host === "qoder" ? run.transcript?.model ?? null : null,
        stderr: sanitizeEvidenceText((run.stderr ?? "").slice(0, 1000)),
        error: executedFailed ? sanitizeEvidenceText(run.stderr || "host execution failed") : null,
      },
    );
  } catch (err) {
    record.status = "FAILED";
    record.executionStatus = "FAILED";
    record.skipped = false;
    record.expectedOk = false;
    record.reason = "EVALUATION_ERROR";
    record.error = sanitizeEvidenceText(err instanceof Error ? err.message : String(err));
  } finally {
    record.tempRootCleaned = cleanupIsolatedRun(root);
  }
  const recRel = `${host}/${scenario}-${mode}.json`;
  record.recordPath = `${relative(taskRepoRoot, outDir).split("\\").join("/")}/${recRel}`;
  safeWriteFile(outDir, recRel, `${JSON.stringify(sanitizeEvidenceRecord(record), null, 2)}\n`);
  results.push({
    host,
    scenario,
    mode,
    status: record.status,
    skipped: record.skipped,
    reason: record.reason,
    expectedOk: record.expectedOk ?? null,
    recordPath: record.recordPath,
  });
}

const missingRuns = [];
for (const { host, scenario, mode } of combos) {
  if (!results.some((r) => r.host === host && r.scenario === scenario && r.mode === mode)) {
    missingRuns.push({ host, scenario, mode });
  }
}
const loadedRecords = [];
for (const r of results) {
  if (!r.recordPath) continue;
  try {
    const p = join(taskRepoRoot, r.recordPath);
    if (existsSync(p)) loadedRecords.push(JSON.parse(readFileSync(p, "utf8")));
  } catch {}
}
const repoRealForEvidence = realpathSync(taskRepoRoot);
function evidenceFileExists(p) {
  if (typeof p !== "string" || p.length === 0 || p.startsWith("/") || p.includes("..") || p.includes("\0")) return false;
  const abs = resolve(taskRepoRoot, p);
  if (!abs.startsWith(`${repoRealForEvidence}${sep}`)) return false;
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const real = realpathSync(abs);
    return real.startsWith(`${repoRealForEvidence}${sep}`);
  } catch {
    return false;
  }
}
const batchEvaluation = evaluateBatchEvidence({
  records: loadedRecords,
  expectations,
  candidateIdentity: identity,
  requiredReview: true,
  requireHoldout: true,
  requireRecovery: true,
  requireToolResultEvidence: true,
  requireFinalAnswerEvidence: true,
  evidenceExists: evidenceFileExists,
});
const summary = {
  schemaVersion: 1,
  evaluatedAt: new Date().toISOString(),
  runId,
  ...evidenceIdentityStamp(identity),
  evaluationVersion: identity.evaluationVersion ?? "r2-a-fix2-1",
  expectationsRef: relative(taskRepoRoot, expectationsPath).split("\\").join("/"),
  inputVersion: expectations.inputVersion ?? "r2-a-fix-v1",
  scoringLocation: "outside-execution-env",
  expectedMatrix: { hosts: expectations.hosts, scenarios: Object.keys(expectations.scenarios), modes: expectations.modes, totalCombinations: combos.length },
  authAvailability: {
    codex: { available: availability.codex.available, reason: availability.codex.reason },
    qoder: { available: availability.qoder.available, reason: availability.qoder.reason },
    conditions: availability.conditions,
  },
  totalExpected: combos.length,
  totalRecorded: results.length,
  completedRuns: batchEvaluation.completedRuns,
  failedRuns: batchEvaluation.failedRuns,
  skippedRuns: results.filter((r) => r.skipped).length,
  notRunRuns: batchEvaluation.notRunRuns,
  passedRuns: loadedRecords.filter((r) => classifyBatchRecord(r).passed).length,
  notProvedRuns: loadedRecords.filter((r) => classifyBatchRecord(r).verdict === "NOT_PROVED").length,
  missingRuns,
  missingCombinations: batchEvaluation.missingCombinations,
  missingEvidence: batchEvaluation.missingEvidence,
  failures: batchEvaluation.failures,
  historicalMismatch: batchEvaluation.historicalMismatch,
  evaluation: batchEvaluation,
  results,
  overallStatus: batchEvaluation.overallStatus,
};
if (!opts.noSummary) {
  safeWriteFile(outDir, "batch1-summary.json", `${JSON.stringify(sanitizeEvidenceRecord(summary), null, 2)}\n`);
  registerEvidenceManifestEntry((opts.outDir ? dirname(dirname(outDir)) : outBase.endsWith("batch") ? dirname(outBase) : dirname(outDir)), "batch", join(outDir, "batch1-summary.json"), runId, identity);
}
process.stdout.write(
  `${JSON.stringify(
    {
      runId,
      outDir: relative(taskRepoRoot, outDir).split("\\").join("/"),
      sourceRevision: summary.sourceRevision,
      packageDigest: summary.packageDigest,
      totalRecorded: summary.totalRecorded,
      skippedRuns: summary.skippedRuns,
      passedRuns: summary.passedRuns,
      notProvedRuns: summary.notProvedRuns,
      overallStatus: summary.overallStatus,
    },
    null,
    2,
  )}\n`,
);
