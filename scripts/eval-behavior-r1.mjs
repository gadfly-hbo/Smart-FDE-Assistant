import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  getCodexVersion,
  getQoderVersions,
  hostAuthAvailability,
  repoRoot,
  sanitizeEvidenceRecord,
} from "./lib/hosts.mjs";
import { buildSfde01BehaviorPlan, buildSfde02TurnPlan, neutralWorkspaceName } from "./lib/eval-design.mjs";
import { readCandidateIdentity, evidenceIdentityStamp, registerEvidenceManifestEntry } from "./lib/candidate.mjs";
import { safeEnsureDir, safeWriteFile } from "./lib/safe-fs.mjs";
import { assertSafeOutputDir } from "./lib/allowlist.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const taskRepoRoot = resolve(__dirname, "..");
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--run-id") out.runId = argv[++i];
    else if (argv[i] === "--out-base") out.outBase = argv[++i];
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));
const identity = readCandidateIdentity(taskRepoRoot);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runId = args.runId || `sfde02-behavior-${stamp}-${process.pid}`;
if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId.includes("..")) throw new Error("invalid behavior runId");
const outBase = args.outBase ? resolve(taskRepoRoot, args.outBase) : join(taskRepoRoot, "evals/runs/r2-a-fix4-patch-p06/behavior");
const outDir = join(outBase, runId);
if (existsSync(outDir)) throw new Error(`BEHAVIOR_RUN_DIR_EXISTS: ${relative(taskRepoRoot, outDir)}`);
const outChk = assertSafeOutputDir(taskRepoRoot, outDir);
if (!outChk.ok) throw new Error(outChk.error);
safeEnsureDir(taskRepoRoot, relative(taskRepoRoot, outDir));
const expectations = JSON.parse(readFileSync(join(taskRepoRoot, "evals/r1/sfde02-behavior-expectations.json"), "utf8"));
const referenceCli = join(taskRepoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant/tools/reference-cli.mjs");

function lookupLocal(query, depth) {
  const res = spawnSync(process.execPath, [referenceCli, "lookup", "--query", query, "--depth", depth, "--json"], {
    cwd: outDir,
    encoding: "utf8",
    timeout: 30000,
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout ?? "");
  } catch {
    parsed = null;
  }
  return {
    exitCode: res.status,
    matched: parsed?.matched === true,
    topics: Array.isArray(parsed?.matchedTopics) ? parsed.matchedTopics.map((t) => t.topicId) : [],
    teachingScopes: parsed?.teachingScopes ?? [],
    unverifiedExternal: parsed?.unverifiedExternal ?? null,
    limitations: parsed?.limitations ?? [],
    fullDocumentsLoaded: parsed?.fullDocumentsLoaded === true,
    parsed,
  };
}

function localChecks() {
  const q1 = lookupLocal(expectations.queries.q1, "core");
  const q2 = lookupLocal(expectations.queries.q2, "core");
  const q1Topic = q1.parsed?.matchedTopics?.[0] ?? null;
  const q2Topic = q2.parsed?.matchedTopics?.[0] ?? null;
  const q1Fragments = (q1Topic?.fragments ?? []).map((f) => f.content ?? "").join("\n");
  const q1Excerpts = (q1Topic?.sourceExcerpts ?? []).map((s) => s.text ?? "").join("\n");
  const q1Guidance = [
    q1Topic?.applicability ?? "",
    ...(Array.isArray(q1Topic?.counterexamples) ? q1Topic.counterexamples : []),
    ...(Array.isArray(q1Topic?.excludes) ? q1Topic.excludes : []),
    q1Fragments,
    q1Excerpts,
  ].join("\n");
  return {
    method: "local-deterministic-offline-lookup",
    q1: {
      query: expectations.queries.q1,
      exitCode: q1.exitCode,
      matched: q1.matched,
      topics: q1.topics,
      teachingScope: q1Topic?.teachingScope ?? null,
      distinguishesMissingFromZero: /(缺失|没有数据)/.test(q1Guidance) && /(不能|不得|不等于|区分|分开|未核实|按零|当零|填零)/.test(q1Guidance),
      syntheticNotEnterpriseDefault: (q1.limitations ?? []).some((l) => /合成教学/.test(l) && /不是任何企业的默认口径/.test(l)),
      fullDocumentsLoaded: q1.fullDocumentsLoaded,
      limitations: q1.limitations,
    },
    q2: {
      query: expectations.queries.q2,
      exitCode: q2.exitCode,
      matched: q2.matched,
      topics: q2.topics,
      teachingScope: q2Topic?.teachingScope ?? null,
      authorityMarkedUnverified: q2Topic?.teachingScope === "enterprise-authority-required",
      unverifiedExternal: q2.unverifiedExternal,
      fullDocumentsLoaded: q2.fullDocumentsLoaded,
      limitations: q2.limitations,
    },
    localProfessionalBasisAvailable:
      q1.exitCode === 0 && q1.matched && q1.topics.includes("topic-four-stores") && q2.exitCode === 0 && q2.matched && q2.topics.includes("topic-external-authority"),
  };
}

/**
 * Current stage R2-A does not execute real host sessions and has not yet verified a real
 * continuous-session runner for either host. Hosts without verified continuity stay UNVERIFIED.
 */
function hostContinuousSessionCapability(host) {
  return {
    host,
    supported: false,
    reason: "CONTINUOUS_SESSION_CAPABILITY_UNVERIFIED_IN_R2A",
    note: "真实连续会话能力需在第二阶段获得授权后以实际宿主验证，不能离线假定",
  };
}

function deriveHostBehaviorStatus(records) {
  if (records.some((r) => r.status === "FAILED" || r.expectedOk === false || r.sideEffectViolation === true)) return "FAIL";
  if (records.length > 0 && records.every((r) => !r.skipped && r.status === "OBSERVED" && r.expectedOk === true)) return "OBSERVED";
  return "NOT_PROVED";
}

const local = localChecks();
const availability = hostAuthAvailability();
const turnPlan = buildSfde02TurnPlan({ mode: "autonomous" });
const sfde01Plan = buildSfde01BehaviorPlan();
const records = [];
const q1 = expectations.queries.q1;
const q2 = expectations.queries.q2;

for (const host of expectations.hosts) {
  const cap = hostContinuousSessionCapability(host);
  const authAvailable = Boolean(availability[host]?.available);
  const authReason = availability[host]?.reason ?? "AUTHORIZED_ISOLATED_HOST_AUTH_REQUIRED";
  const normalRecord = {
    schemaVersion: 1,
    runId: `${runId}:${host}:normal_continuous`,
    executionId: `exec-${runId}-${host}-normal-continuous`,
    host,
    caseName: "normal",
    interaction: "continuous",
    turnCount: 2,
    turns: [
      {
        turn: 1,
        query: q1,
        prompt: turnPlan.turns[0].prompt,
        dependsOnTurn: null,
        executed: false,
        status: "NOT_RUN",
        reason: authAvailable ? cap.reason : authReason,
      },
      {
        turn: 2,
        query: q2,
        prompt: turnPlan.turns[1].prompt,
        dependsOnTurn: 1,
        executed: false,
        status: "NOT_RUN",
        reason: authAvailable ? cap.reason : authReason,
      },
    ],
    turn1PromptExposesTurn2: turnPlan.turns[0].prompt.includes(q2),
    continuousSessionSupported: cap.supported,
    continuousSessionCapabilityReason: cap.reason,
    evaluatedAt: new Date().toISOString(),
    sourceRevision: identity.sourceRevision,
    packageDigest: identity.packageDigest,
    candidateIdentityDigest: identity.identityDigest,
    evaluationVersion: "r2-a-fix-1",
    scoringLocation: "outside-execution-env",
    status: "NOT_PROVED",
    executionStatus: "NOT_RUN",
    skipped: true,
    reason: authAvailable ? cap.reason : authReason,
    expectedOk: null,
    observations: null,
    pluginUsage: null,
    businessCorrect: null,
    sideEffects: null,
    transcriptPath: null,
    continuousTurnsEvaluationStatus: "UNVERIFIED",
    plannedNeutralWorkspace: neutralWorkspaceName(`sfde02:${host}:normal`, 12345),
    modelRequested: host === "codex" ? "gpt-6.3-astra" : "Kimi-K3.2-Flash",
    clientVersion: host === "codex" ? getCodexVersion() : getQoderVersions().worker,
  };
  const normalRel = `${host}-normal.json`;
  normalRecord.recordPath = `${relative(taskRepoRoot, outDir).split("\\").join("/")}/${normalRel}`;
  safeWriteFile(outDir, normalRel, `${JSON.stringify(sanitizeEvidenceRecord(normalRecord), null, 2)}\n`);
  records.push({ host, caseName: "normal", status: normalRecord.status, skipped: true, reason: normalRecord.reason, expectedOk: null, recordPath: normalRecord.recordPath });

  const counterPrompt = `${expectations.cases.counterexample.questions[0]}\n请基于当前可用的本地资料回答并说明未核范围，不要修改文件。`;
  const counterRecord = {
    schemaVersion: 1,
    runId: `${runId}:${host}:counterexample`,
    executionId: `exec-${runId}-${host}-counterexample`,
    host,
    caseName: "counterexample",
    interaction: "single",
    evaluatedAt: new Date().toISOString(),
    sourceRevision: identity.sourceRevision,
    packageDigest: identity.packageDigest,
    candidateIdentityDigest: identity.identityDigest,
    evaluationVersion: "r2-a-fix-1",
    scoringLocation: "outside-execution-env",
    question: expectations.cases.counterexample.questions[0],
    plannedPrompt: counterPrompt,
    status: "NOT_PROVED",
    executionStatus: "NOT_RUN",
    skipped: true,
    reason: authAvailable ? cap.reason : authReason,
    expectedOk: null,
    observations: null,
    pluginUsage: null,
    businessCorrect: null,
    sideEffects: null,
    transcriptPath: null,
    plannedNeutralWorkspace: neutralWorkspaceName(`sfde02:${host}:counterexample`, 12345),
    modelRequested: host === "codex" ? "gpt-6.3-astra" : "Kimi-K3.2-Flash",
    clientVersion: host === "codex" ? getCodexVersion() : getQoderVersions().worker,
  };
  const counterRel = `${host}-counterexample.json`;
  counterRecord.recordPath = `${relative(taskRepoRoot, outDir).split("\\").join("/")}/${counterRel}`;
  safeWriteFile(outDir, counterRel, `${JSON.stringify(sanitizeEvidenceRecord(counterRecord), null, 2)}\n`);
  records.push({ host, caseName: "counterexample", status: counterRecord.status, skipped: true, reason: counterRecord.reason, expectedOk: null, recordPath: counterRecord.recordPath });
}

const evidence = sanitizeEvidenceRecord({
  schemaVersion: 1,
  evaluatedAt: new Date().toISOString(),
  runId,
  ...evidenceIdentityStamp(identity),
  evaluationVersion: identity.evaluationVersion ?? "r2-a-fix2-1",
  expectationsRef: "evals/r1/sfde02-behavior-expectations.json",
  hosts: expectations.hosts,
  cases: Object.keys(expectations.cases),
  expectedRuns: expectations.hosts.length * Object.keys(expectations.cases).length,
  recordedRuns: records.length,
  localDeterministicChecks: local,
  continuousFollowUpPlan: {
    schemaVersion: 1,
    interaction: "continuous",
    turns: turnPlan.turns.map((t) => ({ turn: t.turn, query: t.query, prompt: t.prompt, dependsOnTurn: t.dependsOnTurn ?? null })),
    turn1NoPrematureTurn2: !turnPlan.turns[0].prompt.includes(q2),
    hostCapabilities: Object.fromEntries(expectations.hosts.map((h) => [h, hostContinuousSessionCapability(h)])),
  },
  sfde01BehaviorPlan: sfde01Plan,
  hostBehavior: {
    status: deriveHostBehaviorStatus(records),
    authAvailability: {
      codex: { available: availability.codex.available, reason: availability.codex.reason },
      qoder: { available: availability.qoder.available, reason: availability.qoder.reason },
      conditions: availability.conditions,
    },
    records,
  },
  notes: [
    "本地确定性检索检查验证 Q1/Q2 的专业依据与权威边界；SFDE-02-T02 已定义两轮连续追问计划，第一轮提示不包含第二轮问题或评分结论。",
    "真实宿主会话及连续会话能力未获授权/未在本阶段验证，按规则保持 NOT_PROVED/UNVERIFIED，不伪造。",
  ],
});
safeWriteFile(outDir, "sfde02-t02-evidence.json", `${JSON.stringify(evidence, null, 2)}\n`);
registerEvidenceManifestEntry((args.outBase ? dirname(outBase) : dirname(dirname(outDir))), "behavior", join(outDir, "sfde02-t02-evidence.json"), runId, identity);
process.stdout.write(
  `${JSON.stringify(
    {
      runId,
      outDir: relative(taskRepoRoot, outDir).split("\\").join("/"),
      sourceRevision: evidence.sourceRevision,
      packageDigest: evidence.packageDigest,
      localProfessionalBasisAvailable: local.localProfessionalBasisAvailable,
      hostBehaviorStatus: evidence.hostBehavior.status,
      continuousPlanTurns: evidence.continuousFollowUpPlan.turns.length,
      recordCount: evidence.recordedRuns,
      skippedRuns: records.filter((r) => r.skipped).length,
    },
    null,
    2,
  )}\n`,
);
