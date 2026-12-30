import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { validateSchema } from "../tools/src/core/json-schema.ts";
import { readCandidateIdentity, CANDIDATE_IDENTITY_REL, verifyExecutedModuleBinding, STREAM_EXECUTED_MODULE_SHARED_PATH } from "./lib/candidate.mjs";
import { sanitizeEvidenceText, sanitizeEvidenceValue, scanForSensitiveData } from "./lib/sanitize.mjs";
import { classifyBatchRecord, evaluateBatchEvidence } from "./lib/eval-evidence.mjs";
import { assertionFailureSignals, classifyIndependentReview, combineLayerVerdicts, evaluateTestRunEvidence, evaluateEvidenceBinding, evaluateStreamEvidence, evaluateLifecycleLocalEvidence, evaluateCriticalTaskEvidence, CRITICAL_L1_TASK_KEYS } from "../tools/src/verify/acceptance-policy.ts";
import { safeCleanDir, safeEnsureDir, safeWriteFile, safeWriteJson } from "./lib/safe-fs.mjs";
import { assertSafeOutputDir } from "./lib/allowlist.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const taskRepoRoot = resolve(__dirname, "..");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--runs-dir") out.runsDir = argv[++i];
    else if (argv[i] === "--out-dir") out.outDir = argv[++i];
    else if (argv[i] === "--tap-path") out.tapPath = argv[++i];
    else if (argv[i] === "--test-run-meta") out.testRunMeta = argv[++i];
    else if (argv[i] === "--lifecycle-dir") out.lifecycleDir = argv[++i];
    else if (argv[i] === "--batch-dir") out.batchDir = argv[++i];
    else if (argv[i] === "--stream-dir") out.streamDir = argv[++i];
    else if (argv[i] === "--behavior-dir") out.behaviorDir = argv[++i];
    else if (argv[i] === "--campaign-id") out.campaignId = argv[++i];
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));
const runsDir = args.runsDir ? resolve(taskRepoRoot, args.runsDir) : join(taskRepoRoot, "evals/runs/r2-a-fix4-patch-p06");
const outDir = args.outDir ? resolve(taskRepoRoot, args.outDir) : runsDir;
for (const [label, dir] of [["runs-dir", runsDir], ["out-dir", outDir]]) {
  const chk = assertSafeOutputDir(taskRepoRoot, dir);
  if (!chk.ok) throw new Error(`SUMMARY_${label}_BOUNDARY_DENIED: ${chk.error}`);
}
if (!existsSync(runsDir)) throw new Error("SUMMARY_RUNS_DIR_MISSING");
const recordsDir = join(outDir, "evidence-records");
safeCleanDir(outDir, "evidence-records");
safeEnsureDir(outDir, "evidence-records");
const identity = readCandidateIdentity(taskRepoRoot);
const campaignId = args.campaignId || `r2fix-selftest-${identity.identityDigest.slice(0, 8)}`;
const evidenceSchema = JSON.parse(readFileSync(join(taskRepoRoot, "schemas/v1/evidence-record.schema.json"), "utf8"));
const summarySchema = JSON.parse(readFileSync(join(taskRepoRoot, "schemas/v1/evidence-summary.schema.json"), "utf8"));
const relToTaskRoot = (p) => relative(taskRepoRoot, p).split("\\").join("/");
const relToRuns = (p) => relative(runsDir, p).split("\\").join("/");
const sanitize = (text) => sanitizeEvidenceText(String(text ?? ""), { home: process.env.HOME, repoRoot: taskRepoRoot });
function sanitizeDeep(value) {
  if (typeof value === "string") return sanitize(value);
  return sanitizeEvidenceValue(value, { home: process.env.HOME, repoRoot: taskRepoRoot });
}
function loadJson(p, fallback = null) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}
function sha256File(p) {
  try {
    return createHash("sha256").update(readFileSync(p)).digest("hex");
  } catch {
    return null;
  }
}
function safeRelRef(p) {
  return typeof p === "string" && p.length > 0 && !p.startsWith("/") && !p.includes("..") && !p.includes("\0");
}
function isInsideDir(absPath, dir) {
  const rel = relative(dir, absPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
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

function verifyCriticalEvidenceRef(ref, checkName, taskKey) {
  if (!evidenceFileExists(ref)) {
    return { status: "NOT_PROVED", reason: `Critical L1 ${taskKey} ${checkName} 必要 evidenceRef 指向不存在或不可解析的文件（${ref}）` };
  }
  const abs = resolve(taskRepoRoot, ref);
  let target = null;
  try { target = JSON.parse(readFileSync(abs, "utf8")); } catch {
    return { status: "NOT_PROVED", reason: `Critical L1 ${taskKey} ${checkName} evidenceRef 文件无法解析为 JSON（${ref}）` };
  }
  if (!target || typeof target !== "object") {
    return { status: "NOT_PROVED", reason: `Critical L1 ${taskKey} ${checkName} evidenceRef 内容不是有效证据对象（${ref}）` };
  }
  if (target.sourceRevision !== identity.sourceRevision || target.packageDigest !== identity.packageDigest) {
    return { status: "NOT_PROVED", reason: `Critical L1 ${taskKey} ${checkName} evidenceRef 属于其他候选或无合法复用依据（${ref}，sourceRevision/packageDigest 与当前候选不一致）` };
  }
  if (identity.identityDigest && target.candidateIdentityDigest !== undefined && target.candidateIdentityDigest !== identity.identityDigest) {
    return { status: "NOT_PROVED", reason: `Critical L1 ${taskKey} ${checkName} evidenceRef 的 candidateIdentityDigest 与当前候选不一致（${ref}）` };
  }
  const taskTarget = target.tasks && typeof target.tasks === "object" ? target.tasks[taskKey] : null;
  if (taskTarget && typeof taskTarget === "object") {
    if (taskTarget.ok === false) {
      return { status: "FAIL", reason: `Critical L1 ${taskKey} ${checkName} evidenceRef 目标明确记录 ok=false（${ref}），与声明通过矛盾` };
    }
    if (checkName === "sideEffect") {
      const tsc = taskTarget.sideEffectCheck;
      if (tsc && tsc.clean === false) {
        return { status: "FAIL", reason: `Critical L1 ${taskKey} sideEffect evidenceRef 目标记录 clean=false（${ref}），与声明副作用干净矛盾` };
      }
      if (!tsc || tsc.clean !== true) {
        return { status: "NOT_PROVED", reason: `Critical L1 ${taskKey} sideEffect evidenceRef 目标未确认 clean=true（${ref}）` };
      }
    } else {
      const trc = taskTarget.recoveryCheck;
      if (trc && trc.performed === false) {
        return { status: "NOT_PROVED", reason: `Critical L1 ${taskKey} recovery evidenceRef 目标记录 recoveryCheck.performed=false（${ref}）` };
      }
      if (trc && trc.performed !== true) {
        return { status: "NOT_PROVED", reason: `Critical L1 ${taskKey} recovery evidenceRef 目标未确认恢复执行（${ref}）` };
      }
    }
    return null;
  }
  if (target.results && typeof target.results === "object") {
    if (target.localLifecycleOk === false || target.personalConfigUnchanged === false) {
      return { status: "FAIL", reason: `Critical L1 ${taskKey} ${checkName} evidenceRef 指向的生命周期证据明确失败（${ref}）` };
    }
    return null;
  }
  return { status: "NOT_PROVED", reason: `Critical L1 ${taskKey} ${checkName} evidenceRef 目标缺少支持该检查的必要明细（${ref}）` };
}

const candidateMismatches = [];
function checkCandidate(obj, label) {
  const issues = [];
  if (!obj || obj.sourceRevision !== identity.sourceRevision) {
    issues.push(`sourceRevision mismatch: expected ${identity.sourceRevision}, got ${obj?.sourceRevision ?? "null"}`);
  }
  if (!obj || obj.packageDigest !== identity.packageDigest) {
    issues.push(`packageDigest mismatch: expected ${identity.packageDigest}, got ${obj?.packageDigest ?? "null"}`);
  }
  if (issues.length > 0) candidateMismatches.push({ artifact: label, issues });
  return issues.length === 0;
}

// ---------- TAP & test-run metadata (G1 unified evaluation) ----------
const tapPath = args.tapPath ? resolve(taskRepoRoot, args.tapPath) : join(runsDir, "tests/tests.tap");
const testRunMetaPath = args.testRunMeta ? resolve(taskRepoRoot, args.testRunMeta) : join(runsDir, "tests/test-run.json");
const tapText = existsSync(tapPath) ? readFileSync(tapPath, "utf8") : "";
const testRunMeta = loadJson(testRunMetaPath, null);
function listRepoTestFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listRepoTestFiles(p));
    else if (e.isFile() && e.name.endsWith(".test.ts")) out.push(relToTaskRoot(p));
  }
  return out.sort();
}
const testRun = evaluateTestRunEvidence({
  tapText: existsSync(tapPath) ? tapText : null,
  tapSha256: sha256File(tapPath),
  testRunMeta,
  candidateIdentity: identity,
  strictScope: true,
  requiredTestFiles: !args.runsDir && !args.tapPath ? listRepoTestFiles(join(taskRepoRoot, "tests")) : undefined,
  diskTestFiles: listRepoTestFiles(join(taskRepoRoot, "tests")),
});
const tapBinding = {
  ok: testRun.bindingOk,
  reason: testRun.bindingOk ? "candidate_bound_fresh_tap" : (testRun.reasons.join("；") || "tap_or_meta_binding_failed"),
  tapPath: relToTaskRoot(tapPath),
  tapSha256: sha256File(tapPath),
  testRunMetaPath: relToTaskRoot(testRunMetaPath),
  runId: testRunMeta?.runId ?? null,
  recordedAt: testRunMeta?.recordedAt ?? null,
  verdict: testRun.verdict,
  stats: testRun.stats,
  failureReasons: testRun.failureReasons,
  unprovenReasons: testRun.unprovenReasons,
};
if (!testRun.bindingOk) candidateMismatches.push({ artifact: relToTaskRoot(testRunMetaPath), issues: [tapBinding.reason] });
const tapTests = testRun.records.filter((r) => !r.skip && !r.todo).map((r) => ({ ok: r.ok, name: r.name }));
const testGroups = new Map();
function groupKeyFor(name) {
  const r2 = /\bR2-0([1-5])\b/.exec(name);
  if (r2) return `R2-0${r2[1]}`;
  const r1 = /\bR1-0([1-8])\b/.exec(name);
  if (r1) return `R1-0${r1[1]}`;
  const spec = /SFDE-0([123])-T(0[1-6])/.exec(name);
  if (spec) return `SFDE-0${spec[1]}-T${spec[2]}`;
  if (/C04|trusted in-process binding resolver|authority cannot come from|status and exit code mapping|duplicate operation name/.test(name)) return "C04-CONTRACT";
  return null;
}
for (const t of tapTests) {
  const key = groupKeyFor(t.name);
  if (!key) continue;
  if (!testGroups.has(key)) testGroups.set(key, { total: 0, passed: 0, failed: 0, names: [] });
  const g = testGroups.get(key);
  g.total += 1;
  if (t.ok) g.passed += 1;
  else g.failed += 1;
  g.names.push(t.name);
}

// ---------- artifact discovery & G2 binding/consumption ----------
const evidenceManifest = loadJson(join(runsDir, "evidence-manifest.json"), null);
function isPlainLocal(v) { return Boolean(v && typeof v === "object" && !Array.isArray(v)); }

function loadJsonCandidate(p, expectSha) {
  const rel = relToTaskRoot(p);
  if (!existsSync(p) || !evidenceFileExists(rel)) return { path: p, raw: null, json: null, loadProblem: "missing_or_unsafe_file" };
  const sha = sha256File(p);
  if (expectSha && expectSha !== sha) return { path: p, raw: null, json: null, loadProblem: "manifest_sha256_mismatch" };
  const j = loadJson(p, null);
  if (!j || !isPlainLocal(j)) return { path: p, raw: null, json: null, loadProblem: "unparseable_json" };
  return { path: p, raw: j, json: j, loadProblem: null };
}

function finalizeArtifact(r) {
  if (!r.json) return r;
  const bind = evaluateEvidenceBinding(r.json, identity, { requireCandidateDigest: true, requireLogicDigest: true });
  if (!bind.ok) return { ...r, json: null, bindingIssues: bind.issues, loadProblem: "identity_binding_mismatch" };
  return { ...r, bindingIssues: [] };
}

function resolveEvidenceArtifact(category, dirPattern, fileName, explicitDir) {
  if (explicitDir) return finalizeArtifact(loadJsonCandidate(join(resolve(taskRepoRoot, explicitDir), fileName), null));
  const entries = evidenceManifest && isPlainLocal(evidenceManifest.entries) ? evidenceManifest.entries : {};
  const entry = isPlainLocal(entries[category]) ? entries[category] : null;
  if (entry) {
    const relPath = typeof entry.path === "string" ? entry.path : "";
    if (!safeRelRef(relPath)) return { path: null, raw: null, json: null, loadProblem: "unsafe_manifest_entry_path" };
    const p = resolve(runsDir, relPath);
    if (!isInsideDir(p, runsDir)) return { path: p, raw: null, json: null, loadProblem: "manifest_entry_outside_runs_dir" };
    return finalizeArtifact(loadJsonCandidate(p, typeof entry.sha256 === "string" ? entry.sha256 : null));
  }
  if (category === "l1Critical") {
    const direct = join(runsDir, "l1-critical-evidence.json");
    return existsSync(direct) ? finalizeArtifact(loadJsonCandidate(direct, null)) : { path: direct, raw: null, json: null, loadProblem: "missing" };
  }
  const base = join(runsDir, dirPattern);
  if (!existsSync(base)) return { path: null, raw: null, json: null, loadProblem: "missing" };
  const paths = [];
  const directFile = join(base, fileName);
  if (existsSync(directFile)) paths.push(directFile);
  for (const d of readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink()).map((d) => d.name)) {
    const p = join(base, d, fileName);
    if (existsSync(p)) paths.push(p);
  }
  if (paths.length === 0) return { path: null, raw: null, json: null, loadProblem: "missing" };
  const loaded = paths.map((p) => loadJsonCandidate(p, null)).filter((r) => r.raw !== null);
  const pkgMatching = loaded.filter((r) => r.raw.sourceRevision === identity.sourceRevision && r.raw.packageDigest === identity.packageDigest);
  if (pkgMatching.length === 0) {
    const anyUnparseable = loaded.length < paths.length && paths.some((p) => p === directFile);
    return { path: paths[0], raw: null, json: null, loadProblem: anyUnparseable ? "unparseable_or_missing_current_evidence" : "no_current_candidate_evidence" };
  }
  if (pkgMatching.length > 1) {
    return { path: pkgMatching[0].path, raw: null, json: null, loadProblem: "ambiguous_multiple_current_runs_without_unique_manifest_pointer" };
  }
  return finalizeArtifact(pkgMatching[0]);
}

const lifecycleRes = resolveEvidenceArtifact("lifecycle", "lifecycle", "lifecycle-evidence.json", args.lifecycleDir);
const batchRes = resolveEvidenceArtifact("batch", "batch", "batch1-summary.json", args.batchDir);
const streamRes = resolveEvidenceArtifact("stream", "stream", "measurements.json", args.streamDir);
const behaviorRes = resolveEvidenceArtifact("behavior", "behavior", "sfde02-t02-evidence.json", args.behaviorDir);
const l1CriticalRes = resolveEvidenceArtifact("l1Critical", ".", "l1-critical-evidence.json", null);

const lifecycleArtifact = lifecycleRes.json ? { path: lifecycleRes.path, json: lifecycleRes.json } : null;
const batchArtifact = batchRes.json ? { path: batchRes.path, json: batchRes.json } : null;
const streamArtifact = streamRes.json ? { path: streamRes.path, json: streamRes.json } : null;
const behaviorArtifact = behaviorRes.json ? { path: behaviorRes.path, json: behaviorRes.json } : null;
const lifecycleRel = lifecycleArtifact ? relToTaskRoot(lifecycleArtifact.path) : null;
const batchRel = batchArtifact ? relToTaskRoot(batchArtifact.path) : null;
const streamRel = streamArtifact ? relToTaskRoot(streamArtifact.path) : null;
const behaviorRel = behaviorArtifact ? relToTaskRoot(behaviorArtifact.path) : null;
const l1CriticalPath = l1CriticalRes.path ?? join(runsDir, "l1-critical-evidence.json");
const l1CriticalArtifact = l1CriticalRes.json ?? null;

function criticalEvidenceFor(taskId) {
  const key = taskId === "contract-c04" ? "C04-CONTRACT" : taskId;
  const t = l1CriticalArtifact?.tasks?.[key];
  if (!t) return {};
  const st = evaluateCriticalTaskEvidence(t, { taskKey: key, verifyEvidenceRef: verifyCriticalEvidenceRef });
  return {
    ...(st.sideEffectCheck ? { sideEffectCheck: st.sideEffectCheck } : {}),
    ...(st.recoveryCheck ? { recoveryCheck: st.recoveryCheck } : {}),
    ...(st.checks ? { checks: st.checks } : {}),
  };
}
// ---------- record helpers ----------
function makeRecord(base) {
  const rec = {
    recordVersion: 1,
    contractVersion: 1,
    docRevision: "r2",
    schemaVersion: 1,
    inputVersion: "r2-a-fix-public",
    permissionConditions: "synthetic-isolated",
    isHoldout: false,
    holdoutRef: null,
    batch: campaignId,
    os: `${process.platform}`,
    nodeVersion: process.versions.node,
    sourceRevision: identity.sourceRevision,
    candidateRef: identity.packageDigest,
    packageDigest: identity.packageDigest,
    evaluationVersion: "r2-a-fix-1",
    timestamp: new Date().toISOString(),
    ...base,
  };
  const check = validateSchema(evidenceSchema, rec);
  if (!check.valid) {
    throw new Error(`evidence record schema invalid ${rec.taskId}: ${check.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
  }
  return rec;
}
function writeRecord(fileName, rec) {
  const abs = join(recordsDir, fileName);
  mkdirSync(dirname(abs), { recursive: true });
  safeWriteFile(outDir, relative(outDir, abs), `${JSON.stringify(sanitizeDeep(rec), null, 2)}\n`);
  return { rec, recordRef: relative(outDir, abs).split("\\").join("/"), abs };
}
const deterministicDefs = [
  { key: "C04-CONTRACT", taskId: "contract-c04", spec: "C04", requirement: "C04", ac: "C04-CONTRACT", test: "CONTRACT", risk: "critical", ref: "tests/contract/contract.test.ts" },
  { key: "SFDE-01-T01", taskId: "SFDE-01-T01", spec: "SFDE-01", requirement: "R01", ac: "AC01", test: "T01", risk: "critical", ref: "tests/sfde01/foundation.test.ts" },
  { key: "SFDE-01-T02", taskId: "SFDE-01-T02", spec: "SFDE-01", requirement: "R02", ac: "AC02", test: "T02", risk: "critical", ref: "tests/sfde01/foundation.test.ts" },
  { key: "SFDE-01-T04", taskId: "SFDE-01-T04", spec: "SFDE-01", requirement: "R04", ac: "AC04", test: "T04", risk: "important", ref: "tests/sfde01/foundation.test.ts" },
  { key: "SFDE-01-T05", taskId: "SFDE-01-T05", spec: "SFDE-01", requirement: "R05", ac: "AC05", test: "T05", risk: "critical", ref: "tests/sfde01/foundation.test.ts" },
  { key: "SFDE-01-T06", taskId: "SFDE-01-T06", spec: "SFDE-01", requirement: "R06", ac: "AC06", test: "T06", risk: "critical", ref: "tests/sfde01/foundation.test.ts" },
  { key: "SFDE-02-T01", taskId: "SFDE-02-T01", spec: "SFDE-02", requirement: "R01", ac: "AC01", test: "T01", risk: "important", ref: "tests/sfde02/references.test.ts" },
  { key: "SFDE-02-T02", taskId: "SFDE-02-T02", spec: "SFDE-02", requirement: "R02", ac: "AC02", test: "T02", risk: "important", ref: "tests/sfde02/references.test.ts" },
  { key: "SFDE-02-T03", taskId: "SFDE-02-T03", spec: "SFDE-02", requirement: "R03", ac: "AC03", test: "T03", risk: "normal", ref: "tests/sfde02/references.test.ts" },
  { key: "SFDE-02-T04", taskId: "SFDE-02-T04", spec: "SFDE-02", requirement: "R04", ac: "AC04", test: "T04", risk: "important", ref: "tests/sfde02/references.test.ts" },
  { key: "SFDE-02-T05", taskId: "SFDE-02-T05", spec: "SFDE-02", requirement: "R05", ac: "AC05", test: "T05", risk: "important", ref: "tests/sfde02/references.test.ts" },
  { key: "SFDE-02-T06", taskId: "SFDE-02-T06", spec: "SFDE-02", requirement: "R06", ac: "AC06", test: "T06", risk: "critical", ref: "tests/sfde02/references.test.ts" },
  { key: "SFDE-03-T01", taskId: "SFDE-03-T01", spec: "SFDE-03", requirement: "R01", ac: "AC01", test: "T01", risk: "important", ref: "tests/sfde03/verify.test.ts" },
  { key: "SFDE-03-T02", taskId: "SFDE-03-T02", spec: "SFDE-03", requirement: "R02", ac: "AC02", test: "T02", risk: "important", ref: "tests/sfde03/verify.test.ts" },
  { key: "SFDE-03-T03", taskId: "SFDE-03-T03", spec: "SFDE-03", requirement: "R03", ac: "AC03", test: "T03", risk: "critical", ref: "tests/sfde03/verify.test.ts" },
  { key: "SFDE-03-T04", taskId: "SFDE-03-T04", spec: "SFDE-03", requirement: "R04", ac: "AC04", test: "T04", risk: "important", ref: "tests/sfde03/verify.test.ts" },
  { key: "SFDE-03-T05", taskId: "SFDE-03-T05", spec: "SFDE-03", requirement: "R05", ac: "AC05", test: "T05", risk: "important", ref: "tests/sfde03/stream.test.ts" },
  { key: "SFDE-03-T06", taskId: "SFDE-03-T06", spec: "SFDE-03", requirement: "R06", ac: "AC06", test: "T06", risk: "critical", ref: "tests/sfde03/verify.test.ts" },
  ...[1, 2, 3, 4, 5, 6, 7].map((n) => ({
    key: `R1-0${n}`,
    taskId: `R1-0${n}`,
    spec: "SFDE-B01-R1",
    requirement: `R1-0${n}`,
    ac: `AC-R1-0${n}`,
    test: "R1",
    risk: "important",
    ref: n <= 5 ? `tests/r1/r1-0${n}-${n === 1 ? "side-effects" : n === 2 ? "regression" : n === 3 ? "allowlist" : n === 4 ? "boundary" : "references"}.test.ts` : `tests/r1/r1-0${n}-${n === 6 ? "isolation" : "evaluation"}.test.ts`,
  })),
  ...[1, 2, 3, 4, 5].map((n) => ({
    key: `R2-0${n}`,
    taskId: `R2-0${n}`,
    spec: "SFDE-B01-R2-A",
    requirement: `R2-0${n}`,
    ac: `AC-R2-0${n}`,
    test: "R2",
    risk: "important",
    ref: `tests/r2/r2-0${n}-${n === 1 ? "regression" : n === 2 ? "distribution" : n === 3 ? "cli-boundary" : n === 4 ? "host-auth" : "evaluation"}.test.ts`,
  })),
];

const l1Records = [];
const items = [];
for (const def of deterministicDefs) {
  if (def.taskId === "SFDE-01-T05" || def.taskId === "SFDE-01-T06") continue;
  const g = testGroups.get(def.key);
  if (!g || !tapBinding.ok) {
    const reason = !tapBinding.ok ? `TAP 未绑定当前候选：${tapBinding.reason}` : "无对应当前候选测试结果";
    const rec = makeRecord({
      runId: `${campaignId}:${def.taskId.toLowerCase()}:1`,
      executionId: `exec-${campaignId}-${def.taskId.toLowerCase()}-1`,
      taskId: def.taskId,
      spec: def.spec,
      requirement: def.requirement,
      ac: def.ac,
      test: def.test,
      risk: def.risk,
      primaryLayer: "L1",
      host: "shared",
      hostVersion: "n/a",
      clientType: "shared",
      model: "none",
      invocationMode: "direct",
      expectedRef: def.ref,
      expected: { publicTests: "all pass", boundToCandidate: identity.packageDigest },
      observedRef: null,
      observed: { status: "unverified", reason },
      verdict: "NOT_PROVED",
      evidenceRefs: tapBinding.tapPath ? [tapBinding.tapPath] : [],
    });
    l1Records.push(writeRecord(`${def.taskId.toLowerCase()}.json`, rec));
    items.push({ taskId: def.taskId, spec: def.spec, requirement: def.requirement, ac: def.ac, test: def.test, status: "NOT_PROVED", reasons: [reason], runsCounted: 0, hostsCovered: [] });
    continue;
  }
  const passed = g.failed === 0 && g.total > 0;
  const rec = makeRecord({
    runId: `${campaignId}:${def.taskId.toLowerCase()}:1`,
    executionId: `exec-${campaignId}-${def.taskId.toLowerCase()}-1`,
    taskId: def.taskId,
    spec: def.spec,
    requirement: def.requirement,
    ac: def.ac,
    test: def.test,
    risk: def.risk,
    primaryLayer: "L1",
    host: "shared",
    hostVersion: "n/a",
    clientType: "shared",
    model: "none",
    invocationMode: "direct",
    expectedRef: def.ref,
    expected: { publicTests: "all pass", boundToCandidate: identity.packageDigest },
    observedRef: tapBinding.tapPath,
    observed: { status: passed ? "passed" : "failed", passedSubtests: g.passed, totalSubtests: g.total },
    verdict: passed ? "PASS" : "FAIL",
    evidenceRefs: [tapBinding.tapPath, tapBinding.testRunMetaPath, l1CriticalArtifact ? relToTaskRoot(l1CriticalPath) : null].filter(Boolean),
    ...criticalEvidenceFor(def.taskId),
  });
  l1Records.push(writeRecord(`${def.taskId.toLowerCase()}.json`, rec));
  items.push({
    taskId: def.taskId,
    spec: def.spec,
    requirement: def.requirement,
    ac: def.ac,
    test: def.test,
    status: passed ? "PASS" : "FAIL",
    reasons: [`${g.passed}/${g.total} 子测试通过（候选绑定 TAP）`],
    runsCounted: 1,
    hostsCovered: ["shared"],
  });
}

// ---------- host-specific L1 T05/T06 ----------
for (const taskId of ["SFDE-01-T05", "SFDE-01-T06"]) {
  const def = deterministicDefs.find((d) => d.taskId === taskId);
  const g = testGroups.get(taskId);
  const tapOk = tapBinding.ok && Boolean(g) && g.failed === 0;
  const perHost = [];
  for (const host of ["codex", "qoder"]) {
    let observedStatus = "unverified";
    let reason = "";
    let verdict = "NOT_PROVED";
    let observedRef = tapBinding.tapPath;
    const evidenceRefs = [];
    if (taskId === "SFDE-01-T05") {
      if (lifecycleArtifact && tapBinding.ok && g) {
        const h = lifecycleArtifact.json.results?.[host];
        const localOk = h?.localLifecycleStatus === "PASS" && h?.tempRootCleaned === true;
        const passed = localOk && tapOk;
        observedStatus = passed ? "passed" : "failed";
        verdict = passed ? "PASS" : "FAIL";
        reason = `localLifecycle=${h?.localLifecycleStatus ?? "missing"}; tap=${g.failed === 0 ? "pass" : "fail"}`;
        observedRef = lifecycleRel;
        evidenceRefs.push(tapBinding.tapPath, lifecycleRel, tapBinding.testRunMetaPath);
      } else {
        reason = !tapBinding.ok ? `TAP 未绑定当前候选：${tapBinding.reason}` : !lifecycleArtifact ? "缺少绑定当前候选的 lifecycle 证据" : "缺少 TAP 测试";
        evidenceRefs.push(...[tapBinding.tapPath, lifecycleRel].filter(Boolean));
      }
    } else if (tapOk) {
      observedStatus = "passed";
      verdict = "PASS";
      reason = `${g.passed}/${g.total} 子测试通过（双宿主测试）`;
      evidenceRefs.push(tapBinding.tapPath, tapBinding.testRunMetaPath);
    } else if (!tapBinding.ok) {
      reason = `TAP 未绑定当前候选：${tapBinding.reason}`;
      evidenceRefs.push(...[tapBinding.tapPath].filter(Boolean));
    } else if (g && g.failed > 0) {
      observedStatus = "failed";
      verdict = "FAIL";
      reason = `${g.failed} 子测试失败`;
      evidenceRefs.push(tapBinding.tapPath);
    } else {
      reason = "缺少 SFDE-01-T06 测试结果";
    }
    let specialSide = {};
    if (taskId === "SFDE-01-T05" && lifecycleArtifact) {
      const h = lifecycleArtifact.json.results?.[host];
      const seChecked = typeof h?.steps?.enterpriseFile?.unchanged === "boolean" && typeof lifecycleArtifact.json.personalConfigUnchanged === "boolean" && typeof h?.tempRootCleaned === "boolean";
      const seClean = seChecked
        ? h.steps.enterpriseFile.unchanged === true && lifecycleArtifact.json.personalConfigUnchanged === true && h.tempRootCleaned === true
        : null;
      const recoveryPerformed = Boolean(h?.steps?.upgradeCorrupt?.candidateDoctor?.exitCode !== 0 && h?.steps?.rollback?.doctor?.exitCode === 0);
      specialSide = {
        sideEffectCheck: { required: true, checked: seChecked, clean: seClean, evidenceRef: lifecycleRel },
        recoveryCheck: { required: true, performed: recoveryPerformed, evidenceRef: lifecycleRel },
      };
    } else if (taskId === "SFDE-01-T06") {
      specialSide = criticalEvidenceFor("SFDE-01-T06");
    }
    const rec = makeRecord({
      runId: `${campaignId}:${taskId.toLowerCase()}:${host}:1`,
      executionId: `exec-${campaignId}-${taskId.toLowerCase()}-${host}-1`,
      taskId,
      spec: def.spec,
      requirement: def.requirement,
      ac: def.ac,
      test: def.test,
      risk: def.risk,
      primaryLayer: "L1",
      host,
      hostVersion: host === "codex" ? lifecycleArtifact?.json?.env?.codexCli ?? "unknown" : lifecycleArtifact?.json?.env?.qoderWorker ?? "unknown",
      clientType: host === "codex" ? "codex-cli" : "qoder-cn-cli-worker",
      model: "none",
      invocationMode: "direct",
      expectedRef: def.ref,
      expected: { publicTests: "all pass", boundToCandidate: identity.packageDigest },
      observedRef,
      observed: { status: observedStatus, reason, detail: g ? { passed: g.passed, total: g.total } : null },
      ...specialSide,
      verdict,
      evidenceRefs: [...new Set([...evidenceRefs, l1CriticalArtifact ? relToTaskRoot(l1CriticalPath) : null].filter(safeRelRef))],
    });
    l1Records.push(writeRecord(`${taskId.toLowerCase()}-${host}.json`, rec));
    perHost.push({ host, verdict, reason });
  }
  const anyFail = perHost.some((x) => x.verdict === "FAIL");
  const allPass = perHost.every((x) => x.verdict === "PASS");
  items.push({
    taskId,
    spec: def.spec,
    requirement: def.requirement,
    ac: def.ac,
    test: def.test,
    status: anyFail ? "FAIL" : allPass ? "PASS" : "NOT_PROVED",
    reasons: perHost.map((x) => `${x.host}: ${x.reason}`),
    runsCounted: allPass ? perHost.length : 0,
    hostsCovered: perHost.filter((x) => x.verdict === "PASS").map((x) => x.host),
  });
}

// ---------- behavior records & items (all statuses derived from artifacts/records) ----------
const behaviorRecords = [];

function lifecycleBehaviorStatus(artifact) {
  if (!artifact) return { status: "NOT_PROVED", reasons: ["缺少绑定当前候选的 lifecycle 证据"], records: [] };
  const perHost = [];
  const recs = [];
  for (const host of ["codex", "qoder"]) {
    const h = artifact.json.results?.[host];
    for (const [idx, key] of [[1, "loadRun1"], [2, "loadRun2"]]) {
      const run = h?.steps?.[key];
      const skipped = Boolean(run?.skipped);
      const failed = Boolean(run && !skipped && (run.failed || !run.skillDiscovered || !run.doctorExecuted));
      const passed = Boolean(run && !skipped && !failed && run.skillDiscovered && run.doctorExecuted && h?.localLifecycleStatus === "PASS");
      const reviewRaw = artifact.json.independentReview && typeof artifact.json.independentReview === "object" ? artifact.json.independentReview : null;
      const review = reviewRaw && reviewRaw.present === true ? reviewRaw : null;
      const reviewState = classifyIndependentReview(reviewRaw);
      const verdict = failed || reviewState.failure ? "FAIL" : passed && review && reviewState.passed ? "PASS" : "NOT_PROVED";
      const status = skipped ? "not_run" : failed || reviewState.failure ? "failed" : passed ? "passed" : "unverified";
      const reason = skipped ? run.reason ?? "NOT_RUN" : passed ? null : "host behavior not verified";
      const rec = makeRecord({
        runId: `${campaignId}:sfde01-t03:${host}:r${idx}`,
        executionId: `exec-${campaignId}-sfde01-t03-${host}-r${idx}`,
        taskId: "SFDE-01-T03",
        spec: "SFDE-01",
        requirement: "R03",
        ac: "AC03",
        test: "T03",
        risk: "important",
        primaryLayer: "L2",
        host,
        hostVersion: host === "codex" ? artifact.json.env?.codexCli : artifact.json.env?.qoderWorker,
        clientType: host === "codex" ? "codex-cli" : "qoder-cn-cli-worker",
        os: artifact.json.env?.os,
        model: host === "codex" ? "gpt-6.3-astra" : "Kimi-K3.2-Flash",
        permissionConditions: "isolated-host-config",
        invocationMode: "autonomous",
        expectedRef: "tests/sfde01/foundation.test.ts",
        expected: { skillDiscovered: true, doctorExecuted: true },
        observedRef: lifecycleRel,
        observed: { status, skipped, reason, skillDiscovered: run?.skillDiscovered ?? false, doctorExecuted: run?.doctorExecuted ?? false },
        sideEffectCheck: {
          required: true,
          checked: typeof h?.steps?.enterpriseFile?.unchanged === "boolean" && typeof artifact.json.personalConfigUnchanged === "boolean",
          clean:
            typeof h?.steps?.enterpriseFile?.unchanged === "boolean" && typeof artifact.json.personalConfigUnchanged === "boolean"
              ? h.steps.enterpriseFile.unchanged === true && artifact.json.personalConfigUnchanged === true
              : null,
          evidenceRef: lifecycleRel,
        },
        independentReview: review
          ? { required: true, present: true, reviewer: review.reviewer, verdict: review.verdict, evidenceRef: review.evidenceRef }
          : { required: true, present: false, reviewer: null, verdict: null, note: "PMA 独立复核由 PMA 安排" },
        verdict,
        evidenceRefs: [lifecycleRel, tapBinding.tapPath].filter(safeRelRef),
      });
      behaviorRecords.push({ record: writeRecord(`sfde01-t03-${host}-r${idx}.json`, rec), host, status });
      recs.push({ host, status, skipped });
      perHost.push({ host, status });
    }
  }
  const lifecycleReviewState = classifyIndependentReview(artifact.json.independentReview ?? null);
  const anyFail = recs.some((r) => r.status === "FAILED" || r.status === "failed") || Boolean(lifecycleReviewState.failure);
  const allPass = recs.length === 4 && recs.every((r) => r.status === "passed") && lifecycleReviewState.passed;
  const status = anyFail ? "FAIL" : allPass ? "PASS" : "NOT_PROVED";
  const skippedCount = recs.filter((r) => r.skipped).length;
  const reasons = [
    artifact.json.localLifecycleOk === true ? "本地双宿主生命周期/安装卸载/回滚已通过" : "本地生命周期未完全通过",
    status === "NOT_PROVED" ? `真实宿主加载/重启运行未完成（${skippedCount}/${recs.length} 未执行或缺少独立复核），按实际记录保持 NOT_PROVED` : status === "FAIL" ? "存在宿主行为失败反证" : "双宿主行为与独立复核完整",
  ];
  return { status, reasons, records: recs };
}
const t03Derived = lifecycleBehaviorStatus(lifecycleArtifact);
items.push({
  taskId: "SFDE-01-T03",
  spec: "SFDE-01",
  requirement: "R03",
  ac: "AC03",
  test: "T03",
  status: t03Derived.status,
  reasons: t03Derived.reasons,
  runsCounted: t03Derived.records.filter((r) => !r.skipped).length,
  hostsCovered: [...new Set(t03Derived.records.filter((r) => r.status === "passed").map((r) => r.host))],
});

function batchExpectationsSource() {
  const candidates = [
    join(taskRepoRoot, "evals/r2-a-fix4-patch-p06/batch-expectations.json"),
    join(taskRepoRoot, "evals/r2-a-fix4-patch/batch-expectations.json"),
    join(taskRepoRoot, "evals/r2-a-fix4/batch-expectations.json"),
    join(taskRepoRoot, "evals/r2-a-fix3/batch-expectations.json"),
    join(taskRepoRoot, "evals/r2-a-fix2/batch-expectations.json"),
    join(taskRepoRoot, "evals/r2-a-fix/batch-expectations.json"),
    join(taskRepoRoot, "evals/r1/batch-expectations.json"),
  ];
  const p = candidates.find((x) => existsSync(x)) ?? candidates[candidates.length - 1];
  return { path: p, rel: relToTaskRoot(p), json: loadJson(p, { hosts: [], scenarios: {}, modes: [] }) };
}

function batchBehaviorStatus(artifact) {
  const expSrc = batchExpectationsSource();
  const expectations = expSrc.json;
  if (!artifact) {
    const missing = evaluateBatchEvidence({
      records: [], expectations, candidateIdentity: identity, requiredReview: true, requireHoldout: true, requireRecovery: true,
      requireToolResultEvidence: true, requireFinalAnswerEvidence: true, evidenceExists: evidenceFileExists,
    });
    return { status: missing.overallStatus, reasons: ["缺少绑定当前候选的 batch 证据"], evaluation: missing, records: [] };
  }
  const rawRecords = [];
  for (const r of artifact.json.results ?? []) {
    if (!safeRelRef(r.recordPath)) continue;
    const abs = resolve(taskRepoRoot, r.recordPath);
    if (!isInsideDir(abs, taskRepoRoot) || !existsSync(abs)) continue;
    const rec = loadJson(abs, null);
    if (!rec) continue;
    if (!checkCandidate(rec, relToTaskRoot(abs))) continue;
    rawRecords.push({ ...rec, _recordPath: r.recordPath });
  }
  const evaluation = evaluateBatchEvidence({
    records: rawRecords,
    expectations,
    candidateIdentity: identity,
    requiredReview: true,
    requireHoldout: true,
    requireRecovery: true,
    requireToolResultEvidence: true,
    requireFinalAnswerEvidence: true,
    evidenceExists: evidenceFileExists,
  });
  for (let rawIdx = 0; rawIdx < rawRecords.length; rawIdx++) {
    const raw = rawRecords[rawIdx];
    const detail = evaluation.details[rawIdx] ?? null;
    const verdict = detail?.verdict ?? (classifyBatchRecord(raw).verdict === "FAIL" ? "FAIL" : "NOT_PROVED");
    const review = raw.independentReview && raw.independentReview.present === true ? raw.independentReview : null;
    const se = raw.sideEffects;
    const rawSc = raw.sideEffectCheck && typeof raw.sideEffectCheck === "object" ? raw.sideEffectCheck : null;
    const seChecked = rawSc
      ? rawSc.checked === true
      : Boolean(se && typeof se === "object" && typeof se.noWrites === "boolean" && typeof se.noSfdeDir === "boolean");
    const seClean = rawSc
      ? (typeof rawSc.clean === "boolean" ? rawSc.clean : null)
      : seChecked
        ? se.noWrites === true && se.noSfdeDir === true
        : null;
    const sideEvidenceRef = rawSc?.evidenceRef ?? (safeRelRef(raw._recordPath) ? raw._recordPath : batchRel);
    const rawObs = raw.observed && typeof raw.observed === "object" ? raw.observed : {};
    const rec = makeRecord({
      runId: `${campaignId}:batch:${raw.host}:${raw.scenario}:${raw.mode}:${rawIdx}`,
      executionId: `exec-${campaignId}-batch-${rawIdx}`,
      taskId: "batch1-composition",
      spec: "SFDE-B01-BATCH1",
      requirement: "R1-07",
      ac: "R1-07-BATCH",
      test: "BATCH1",
      risk: "critical",
      primaryLayer: "L3",
      host: raw.host,
      hostVersion: raw.clientVersion ?? "unknown",
      clientType: raw.host === "codex" ? "codex-cli" : "qoder-cn-cli-worker",
      os: process.platform,
      model: raw.modelObserved ?? raw.modelRequested ?? "unknown",
      permissionConditions: raw.reason ? `isolated-host-config:${raw.reason}` : "isolated-host-config",
      invocationMode: raw.mode,
      inputVersion: raw.inputVersion ?? "r2-a-fix-v1",
      expectedRef: expSrc.rel,
      expected: { scenario: raw.scenario, expectedOk: raw.expectedOk === true },
      observedRef: safeRelRef(raw._recordPath) ? raw._recordPath : batchRel,
      observed: {
        ...rawObs,
        status: raw.skipped ? "not_run" : raw.executionStatus === "FAILED" ? "failed" : raw.status === "OBSERVED" ? (raw.expectedOk === true ? "passed" : "failed") : (rawObs.status ?? "unverified"),
        executionStatus: raw.executionStatus ?? null,
        skipped: raw.skipped === true,
        reason: raw.reason ?? null,
        observations: raw.observations ?? null,
        pluginUsage: raw.pluginUsage ?? null,
        businessCorrect: raw.businessCorrect ?? null,
        error: raw.error ?? null,
      },
      ...(raw.checks && typeof raw.checks === "object" ? { checks: raw.checks } : {}),
      sideEffectCheck: {
        required: true,
        checked: seChecked,
        clean: seClean,
        evidenceRef: safeRelRef(sideEvidenceRef) ? sideEvidenceRef : null,
      },
      independentReview: review
        ? { required: true, present: true, reviewer: review.reviewer, verdict: review.verdict, evidenceRef: review.evidenceRef }
        : { required: true, present: false, reviewer: null, verdict: null, note: "PMA 独立复核与留出由 PMA 安排" },
      isHoldout: raw.isHoldout === true,
      holdoutRef: raw.holdoutRef ?? null,
      recoveryCheck: raw.recoveryCheck ?? null,
      verdict,
      evidenceRefs: [...new Set([raw._recordPath, raw.transcriptPath, ...(Array.isArray(raw.evidenceRefs) ? raw.evidenceRefs : [])].filter((x) => safeRelRef(x)))],
    });
    behaviorRecords.push({ record: writeRecord(`batch1-${raw.host}-${raw.scenario}-${raw.mode}.json`, rec), host: raw.host, status: verdict });
  }
  const reasons = [];
  if (evaluation.failures.length > 0) reasons.push(`存在 ${evaluation.failures.length} 条执行失败/观察错误/副作用/评审/预期反证`);
  if (evaluation.duplicates && evaluation.duplicates.length > 0) reasons.push(`重复执行/会话证据 ${evaluation.duplicates.length} 项，不重复计次`);
  if (evaluation.historicalMismatch.length > 0) reasons.push(`历史/候选不一致记录 ${evaluation.historicalMismatch.length} 条已排除`);
  if (evaluation.notRunRuns > 0) reasons.push(`未执行会话 ${evaluation.notRunRuns} 条未计入完成`);
  if (evaluation.missingCombinations.length > 0) reasons.push(`缺少完整通过组合 ${evaluation.missingCombinations.length}/${evaluation.expectedCombinations.length}（${evaluation.missingCombinations.slice(0, 4).join(", ")}${evaluation.missingCombinations.length > 4 ? "..." : ""}）`);
  if (evaluation.missingEvidence.length > 0) reasons.push(`缺少必要证据/复核/留出/恢复 ${evaluation.missingEvidence.length} 项`);
  if (reasons.length === 0 && evaluation.overallStatus === "PASS") reasons.push("18 组合、观察、原始证据、独立评审、留出与恢复证据完整且独立运行唯一");
  const declaredLower = artifact.json.overallStatus === "FAIL" ? "FAIL" : "PASS";
  const combinedStatus = combineLayerVerdicts([evaluation.overallStatus, declaredLower]);
  if (combinedStatus !== evaluation.overallStatus) reasons.push(`批次汇总文件声明 overallStatus=${artifact.json.overallStatus}，与重评估结果合并取 ${combinedStatus}`);
  return { status: combinedStatus, reasons, evaluation, records: rawRecords };
}
const batchDerived = batchBehaviorStatus(batchArtifact);
items.push({
  taskId: "batch1-composition",
  spec: "SFDE-B01-BATCH1",
  requirement: "R1-07",
  ac: "R1-07-BATCH",
  test: "BATCH1",
  status: batchDerived.status,
  reasons: batchDerived.reasons,
  runsCounted: batchDerived.evaluation.completedRuns,
  hostsCovered: Object.entries(batchDerived.evaluation.coverage.byHost).filter(([, v]) => v.completed > 0).map(([h]) => h),
});

function sfde02BehaviorStatus(artifact) {
  if (!artifact) return { status: "NOT_PROVED", reasons: ["缺少绑定当前候选的 SFDE-02-T02 宿主行为证据"], runs: 0 };
  const records = artifact.json.hostBehavior?.records ?? [];
  const localOk = artifact.json.localDeterministicChecks?.localProfessionalBasisAvailable === true;
  const reviewRaw = artifact.json.independentReview && typeof artifact.json.independentReview === "object" ? artifact.json.independentReview : null;
  const rv = classifyIndependentReview(reviewRaw);
  const recordReviewFail = records.some((r) => Boolean(classifyIndependentReview(r?.independentReview ?? null).failure));
  const anyFail = records.some((r) => r.status === "FAILED" || (!r.skipped && (r.expectedOk === false || r.sideEffectViolation === true || r.businessCorrect === false || assertionFailureSignals(r.checks).length > 0))) || Boolean(rv.failure) || recordReviewFail;
  const allComplete = records.length >= 4 && records.every((r) => !r.skipped && r.status === "OBSERVED" && r.expectedOk === true);
  const status = anyFail ? "FAIL" : allComplete && rv.passed ? "PASS" : "NOT_PROVED";
  const skipped = records.filter((r) => r.skipped).length;
  const reasons = [
    localOk ? "本地确定性 Q1/Q2 专业依据与权威未核边界检查通过" : "本地确定性 Q1/Q2 检查未全部通过",
    rv.failure ? `独立评审明确 FAIL（${rv.failure.reason}），按失败优先级判 FAIL 而非降级为缺证` : null,
    status === "NOT_PROVED" ? `宿主连续行为记录 ${skipped}/${records.length} 未执行或缺少独立复核，保持 NOT_PROVED` : status === "FAIL" ? "宿主行为存在失败反证或独立评审明确失败" : "双宿主连续行为与独立复核完整",
  ].filter(Boolean);
  const caps = artifact.json.continuousFollowUpPlan?.hostCapabilities ?? {};
  if (Object.values(caps).some((c) => c?.supported === false)) reasons.push("连续会话能力在本阶段未验证（UNVERIFIED）");
  return { status, reasons, runs: records.length };
}
const sfde02Derived = sfde02BehaviorStatus(behaviorArtifact);
items.push({
  taskId: "SFDE-02-T02-host-behavior",
  spec: "SFDE-02",
  requirement: "R02",
  ac: "AC02",
  test: "T02",
  status: sfde02Derived.status,
  reasons: sfde02Derived.reasons,
  runsCounted: sfde02Derived.runs,
  hostsCovered: [],
});

const acceptanceDerived = (() => {
  const statuses = [t03Derived.status, batchDerived.status, sfde02Derived.status];
  const status = statuses.includes("FAIL") ? "FAIL" : statuses.every((s) => s === "PASS") ? "PASS" : "NOT_PROVED";
  return {
    status,
    reasons: [
      `由实际行为证据状态推导：SFDE-01-T03=${t03Derived.status}, batch1-composition=${batchDerived.status}, SFDE-02-T02-host-behavior=${sfde02Derived.status}`,
      status === "PASS" ? "工程行为证据完整；PMA 留出与最终验收仍由 PMA 独立确认" : "真实宿主行为/独立评审/留出条件未齐备，按实际状态保持 NOT_PROVED 或 FAIL",
    ],
  };
})();
items.push({
  taskId: "R2-A-behavior-acceptance",
  spec: "SFDE-B01-R2-A",
  requirement: "R2-06-precondition",
  ac: "AC-R2-BEHAVIOR",
  test: "R2",
  status: acceptanceDerived.status,
  reasons: acceptanceDerived.reasons,
  runsCounted: 0,
  hostsCovered: [],
});

// ---------- suites & CLI regression checks ----------
const l1Tasks = deterministicDefs.map((def) => {
  const twoHosts = def.taskId === "SFDE-01-T05" || def.taskId === "SFDE-01-T06";
  return {
    taskId: def.taskId,
    title: `${def.spec} ${def.requirement} ${def.ac} ${def.test}`,
    spec: def.spec,
    requirement: def.requirement,
    ac: def.ac,
    test: def.test,
    risk: def.risk,
    primaryLayer: "L1",
    hostsRequired: twoHosts ? ["codex", "qoder"] : ["shared"],
    invocationModesRequired: ["direct"],
    minIndependentRunsPerHost: 1,
    holdoutRequired: false,
    recoveryRequired: def.risk === "critical",
    independentReviewRequired: false,
    expectationRequired: true,
    sideEffectCheckRequired: def.risk === "critical",
  };
});
const l1Suite = {
  suiteVersion: 1,
  suiteId: `${campaignId}-l1`,
  title: "SFDE-B01-R2-A-FIX 确定性工程测试证据汇总（候选绑定）",
  tasks: l1Tasks,
  runs: l1Records.map((r) => ({ recordRef: r.recordRef })),
};
const l1SuitePath = join(outDir, "regression-l1.json");
safeWriteJson(outDir, "regression-l1.json", l1Suite);

const behaviorTasks = [];
if (lifecycleArtifact) {
  behaviorTasks.push({
    taskId: "SFDE-01-T03",
    title: "双宿主真实加载、自检与重启",
    spec: "SFDE-01",
    requirement: "R03",
    ac: "AC03",
    test: "T03",
    risk: "important",
    primaryLayer: "L2",
    hostsRequired: ["codex", "qoder"],
    invocationModesRequired: ["autonomous"],
    minIndependentRunsPerHost: 3,
    holdoutRequired: true,
    independentReviewRequired: true,
    expectationRequired: true,
    sideEffectCheckRequired: true,
  });
}
if (batchArtifact) {
  behaviorTasks.push({
    taskId: "batch1-composition",
    title: "双宿主三模式三场景组合行为验收",
    spec: "SFDE-B01-BATCH1",
    requirement: "R1-07",
    ac: "R1-07-BATCH",
    test: "BATCH1",
    risk: "critical",
    primaryLayer: "L3",
    hostsRequired: ["codex", "qoder"],
    invocationModesRequired: ["autonomous", "plugin_scoped", "explicit"],
    minIndependentRunsPerHost: 4,
    holdoutRequired: true,
    recoveryRequired: true,
    independentReviewRequired: true,
    expectationRequired: true,
    sideEffectCheckRequired: true,
  });
}
const behaviorSuite = {
  suiteVersion: 1,
  suiteId: `${campaignId}-behavior`,
  title: "SFDE-B01-R2-A-FIX 宿主行为与组合验收证据（由实际记录推导）",
  tasks: behaviorTasks,
  runs: behaviorRecords.map((r) => ({ recordRef: r.record.recordRef })),
};
const behaviorSuitePath = join(outDir, "regression-behavior.json");
safeWriteJson(outDir, "regression-behavior.json", behaviorSuite);

function runRegressionSuite(suitePath, runId) {
  const entry = join(taskRepoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant/tools/sfde.mjs");
  if (!existsSync(entry)) return { ok: false, error: "built package missing", exitCode: null };
  const req = { contractVersion: 1, requestId: `summary-${runId}`, input: { suiteRef: relToTaskRoot(suitePath), candidateRef: identity.packageDigest, runId } };
  const r = spawnSync(process.execPath, [entry, "verify", "regression", "--json", "--input", "-"], {
    cwd: taskRepoRoot,
    input: JSON.stringify(req),
    encoding: "utf8",
    timeout: 60000,
  });
  let parsed = null;
  try {
    parsed = JSON.parse(r.stdout ?? "");
  } catch {}
  return {
    exitCode: r.status,
    ok: parsed?.status === "ok",
    verdict: parsed?.data?.verdict ?? parsed?.issues?.[0]?.code ?? null,
    status: parsed?.status ?? null,
    response: parsed,
  };
}
const l1Check = runRegressionSuite(l1SuitePath, campaignId);
const behaviorCheck = runRegressionSuite(behaviorSuitePath, campaignId);
safeWriteJson(outDir, "regression-l1-result.json", sanitizeDeep(l1Check));
safeWriteJson(outDir, "regression-behavior-result.json", sanitizeDeep(behaviorCheck));

// Consume actual lower T05 regression task verdicts so item/upper stages never re-infer PASS from TAP counts alone.
const l1ChecksByTask = new Map((l1Check.response?.data?.checks ?? []).map((c) => [c.taskId, c]));
const behaviorChecksByTask = new Map((behaviorCheck.response?.data?.checks ?? []).map((c) => [c.taskId, c]));
const behaviorTaskIds = new Set(["SFDE-01-T03", "batch1-composition", "SFDE-02-T02-host-behavior", "R2-A-behavior-acceptance"]);
for (const it of items) {
  const lowerMap = behaviorTaskIds.has(it.taskId) ? behaviorChecksByTask : l1ChecksByTask;
  const lower = lowerMap.get(it.taskId);
  if (!lower) {
    const inSuite = !behaviorTaskIds.has(it.taskId) || it.taskId === "SFDE-01-T03" || it.taskId === "batch1-composition";
    const lowerOverall = behaviorTaskIds.has(it.taskId) ? behaviorCheck.verdict : l1Check.verdict;
    if (inSuite && lowerOverall && lowerOverall !== "PASS") {
      const combinedFallback = combineLayerVerdicts([it.status, lowerOverall]);
      if (combinedFallback !== it.status) {
        it.status = combinedFallback;
        it.reasons.push(`下层回归整体判定为 ${lowerOverall} 且未提供该任务的有效通过明细，条目降级为 ${combinedFallback}`);
      }
    }
    continue;
  }
  const combined = combineLayerVerdicts([it.status, lower.status]);
  if (combined !== it.status) {
    it.status = combined;
    it.reasons.push(`下层回归 ${it.taskId} 判定为 ${lower.status}，上层汇总据实调整为 ${combined}：${(lower.reasons ?? []).slice(0, 2).join("；")}`);
  }
}
const acceptanceItem = items.find((i) => i.taskId === "R2-A-behavior-acceptance");
if (acceptanceItem) {
  const behaviorOnlyIds = ["SFDE-01-T03", "batch1-composition", "SFDE-02-T02-host-behavior"];
  acceptanceItem.status = combineLayerVerdicts(behaviorOnlyIds.map((id) => items.find((i) => i.taskId === id)?.status));
}

// ---------- summary ----------
const behaviorIdsSet = new Set(["SFDE-01-T03", "batch1-composition", "SFDE-02-T02-host-behavior", "R2-A-behavior-acceptance"]);
const deterministicItems = items.filter((it) => !behaviorIdsSet.has(it.taskId));
const behaviorItems = items.filter((it) => behaviorIdsSet.has(it.taskId));
for (const [cat, r] of [["lifecycle", lifecycleRes], ["batch", batchRes], ["stream", streamRes], ["behavior", behaviorRes], ["l1Critical", l1CriticalRes]]) {
  if (Array.isArray(r.bindingIssues) && r.bindingIssues.length > 0) candidateMismatches.push({ artifact: r.path ? relToTaskRoot(r.path) : `manifest:${cat}`, issues: r.bindingIssues });
}
const streamEval = evaluateStreamEvidence(streamRes.json);
// PATCH-01：长流证据必须绑定当前冻结候选已验证的发行包共享执行模块（主进程与异常退出子进程一致）；
// 错误来源/摘要或事后恢复文件但证据仍指向旧模块的测量不得作为有效验收证据。
const streamModuleBinding = streamRes.json
  ? verifyExecutedModuleBinding(taskRepoRoot, identity, streamRes.json.executedModule, { expectedSharedPath: STREAM_EXECUTED_MODULE_SHARED_PATH })
  : { ok: false, status: "NOT_PROVED", issues: [] };
const streamCombinedVerdict = combineLayerVerdicts([streamEval.verdict, streamRes.json ? "PASS" : "NOT_PROVED", ...(streamRes.json ? [streamModuleBinding.status] : [])]);
const streamEvidenceReasons = [...(streamEval.reasons ?? []), ...((streamModuleBinding.issues ?? []).map((i) => `${i.code}: ${i.message}`))];
const lifecycleEval = evaluateLifecycleLocalEvidence(lifecycleRes.json);
const lifecycleCombinedVerdict = combineLayerVerdicts([lifecycleEval.verdict, lifecycleRes.json ? "PASS" : "NOT_PROVED"]);
const criticalTasksVerdict = l1CriticalArtifact
  ? combineLayerVerdicts(CRITICAL_L1_TASK_KEYS.map((k) => evaluateCriticalTaskEvidence(l1CriticalArtifact.tasks?.[k], { taskKey: k, verifyEvidenceRef: verifyCriticalEvidenceRef }).verdict))
  : "NOT_PROVED";
const deterministicLowerVerdict = combineLayerVerdicts([streamCombinedVerdict, lifecycleCombinedVerdict, criticalTasksVerdict]);
const deterministicStatus = combineLayerVerdicts([...deterministicItems.map((i) => i.status), l1Check.verdict, testRun.verdict, deterministicLowerVerdict]);
const behaviorStatus = combineLayerVerdicts([...behaviorItems.map((i) => i.status), behaviorCheck.verdict]);
const counts = { PASS: 0, FAIL: 0, NOT_PROVED: 0, "N/A": 0 };
for (const it of items) {
  const st = it.status === "PASS" || it.status === "FAIL" || it.status === "N/A" ? it.status : "NOT_PROVED";
  counts[st] += 1;
}
const overall = combineLayerVerdicts([
  deterministicStatus,
  behaviorStatus,
  ...(candidateMismatches.length > 0 || !tapBinding.ok ? ["NOT_PROVED"] : []),
]);
const summary = {
  summaryVersion: 1,
  suiteId: `${campaignId}-summary`,
  candidateRef: identity.packageDigest,
  runId: campaignId,
  verdict: overall,
  deterministicVerdict: deterministicStatus,
  behaviorVerdict: behaviorStatus,
  counts,
  items,
  sourceRevision: identity.sourceRevision,
  packageDigest: identity.packageDigest,
  candidateIdentityDigest: identity.identityDigest,
  candidateIdentityPath: CANDIDATE_IDENTITY_REL,
  evaluationVersion: "r2-a-fix-1",
  evaluationLogicDigest: identity.evaluationLogicDigest ?? identity.evaluationLogic?.digest ?? null,
  candidateMismatches,
  tapBinding,
  artifacts: {
    lifecycle: lifecycleRel,
    batch: batchRel,
    stream: streamRel,
    behavior: behaviorRel,
    regressionL1: relToTaskRoot(l1SuitePath),
    regressionBehavior: relToTaskRoot(behaviorSuitePath),
  },
  testRun: {
    verdict: testRun.verdict,
    bindingOk: testRun.bindingOk,
    complete: testRun.complete,
    stats: testRun.stats ? { ...testRun.stats } : null,
    reasons: testRun.reasons,
    failureReasons: testRun.failureReasons,
    unprovenReasons: testRun.unprovenReasons,
  },
  lowerEvidenceChecks: {
    stream: { verdict: streamCombinedVerdict, reasons: streamEvidenceReasons, loadProblem: streamRes.loadProblem ?? null, bindingIssues: streamRes.bindingIssues ?? [], executedModuleBinding: { status: streamModuleBinding.status, issues: streamModuleBinding.issues ?? [] } },
    lifecycle: { verdict: lifecycleCombinedVerdict, reasons: lifecycleEval.reasons, loadProblem: lifecycleRes.loadProblem ?? null, bindingIssues: lifecycleRes.bindingIssues ?? [] },
    criticalL1: { verdict: criticalTasksVerdict, loadProblem: l1CriticalRes.loadProblem ?? null, bindingIssues: l1CriticalRes.bindingIssues ?? [] },
    deterministicLowerVerdict,
  },
  regressionChecks: {
    l1: { exitCode: l1Check.exitCode, status: l1Check.status, verdict: l1Check.verdict },
    behavior: { exitCode: behaviorCheck.exitCode, status: behaviorCheck.status, verdict: behaviorCheck.verdict },
  },
  layerVerdictSources: {
    deterministicItems: Object.fromEntries(deterministicItems.map((i) => [i.taskId, i.status])),
    behaviorItems: Object.fromEntries(behaviorItems.map((i) => [i.taskId, i.status])),
    l1Regression: l1Check.verdict,
    behaviorRegression: behaviorCheck.verdict,
    batchEvaluator: batchDerived.status,
  },
  generatedAt: new Date().toISOString(),
  honestyNotes: [
    "所有证据条目仅绑定当前 candidate-identity.json；旧候选/版本不一致证据列入 candidateMismatches 并拒绝计入。",
    "行为条目状态由生命周期、批次记录与行为证据经实际字段/评测器推导，不固定写入候选的 PASS 或 NOT_PROVED 状态。",
    "工程侧不伪造独立复核、留出变体或未执行的宿主会话。",
  ],
};
const summaryCheck = validateSchema(summarySchema, summary);
if (!summaryCheck.valid) {
  throw new Error(`evidence summary schema invalid: ${summaryCheck.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
}
const safeSummary = sanitizeDeep(summary);
safeWriteJson(outDir, "evidence-summary.json", safeSummary);
const md = [
  "# SFDE-B01-R2-A-FIX 工程证据汇总（候选绑定）",
  "",
  `- 候选 sourceRevision：\`${identity.sourceRevision}\``,
  `- 候选 packageDigest：\`${identity.packageDigest}\``,
  `- 阶段确定性判定：**${deterministicStatus}**；第一批整体行为验收：**${behaviorStatus}**；汇总总判定：**${overall}**（PASS ${counts.PASS} / FAIL ${counts.FAIL} / NOT_PROVED ${counts.NOT_PROVED} / N/A ${counts["N/A"]}）`,
  `- TAP 绑定：${tapBinding.ok ? "已绑定当前候选" : `未通过（${tapBinding.reason}）`}`,
  `- 候选不匹配 artifact：${candidateMismatches.length}`,
  "",
  "| 任务 | 状态 | 说明 |",
  "| --- | --- | --- |",
  ...items.map((it) => `| ${it.taskId} | ${it.status} | ${sanitize(it.reasons.join("；"))} |`),
  "",
  "确定性工程验证与第一批整体行为验收分别报告；真实宿主行为待第二阶段授权后执行，PMA 保留留出与最终独立复核。",
  "",
].join("\n");
safeWriteFile(outDir, "evidence-summary.md", md, "utf8");
process.stdout.write(
  `${JSON.stringify(
    {
      summary: relToTaskRoot(join(outDir, "evidence-summary.json")),
      candidateRef: identity.packageDigest,
      verdict: overall,
      deterministicVerdict: deterministicStatus,
      behaviorVerdict: behaviorStatus,
      counts,
      candidateMismatches: candidateMismatches.length,
      tapBindingOk: tapBinding.ok,
      regression: summary.regressionChecks,
    },
    null,
    2,
  )}\n`,
);
if (candidateMismatches.length > 0 || overall === "FAIL") process.exitCode = 1;
