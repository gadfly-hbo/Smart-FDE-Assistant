import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readCandidateIdentity, evidenceIdentityStamp, registerEvidenceManifestEntry } from "./lib/candidate.mjs";
import { safeEnsureDir, safeWriteFile } from "./lib/safe-fs.mjs";
import { assertSafeOutputDir } from "./lib/allowlist.mjs";
import { sanitizeEvidenceText, sanitizeEvidenceValue } from "./lib/sanitize.mjs";
import { buildFormalBatchRecord } from "./lib/batch-record.mjs";
import { evaluateTranscript } from "./lib/eval-design.mjs";
import { evaluateBatchEvidence } from "./lib/eval-evidence.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const taskRepoRoot = resolve(__dirname, "..");
const args = process.argv.slice(2);
function argValue(flag) { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; }
const identity = readCandidateIdentity(taskRepoRoot);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runId = argValue("--run-id") || `g3-integration-${stamp}-${process.pid}`;
if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId.includes("..")) throw new Error("invalid runId");
const outDir = argValue("--out-dir") ? resolve(taskRepoRoot, argValue("--out-dir")) : join(taskRepoRoot, "evals/runs/r2-a-fix4-patch-p06/integration", runId);
const outChk = assertSafeOutputDir(taskRepoRoot, outDir);
if (!outChk.ok) throw new Error(outChk.error);
safeEnsureDir(taskRepoRoot, relative(taskRepoRoot, outDir));

const baseExp = JSON.parse(readFileSync(join(taskRepoRoot, "evals/r2-a-fix4-patch-p06/batch-expectations.json"), "utf8"));
const matrix = JSON.parse(readFileSync(join(taskRepoRoot, "evals/r2-a-fix4-patch-p06/g3-integration-matrix.json"), "utf8"));
const fixtureDir = join(taskRepoRoot, "evals/b01/fixtures/verify");

function sha256Hex(b) { return createHash("sha256").update(b).digest("hex"); }
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out[relative(dir, p).split("\\").join("/")] = sha256Hex(readFileSync(p));
    }
  };
  walk(dir);
  return out;
}

function runCompare(pkgRoot, ws, actualRef, expectedRef, rulesRef, keyFields) {
  const entry = join(pkgRoot, "tools/sfde.mjs");
  const req = { contractVersion: 1, requestId: `g3-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, input: { actualRef, expectedRef, rulesRef, keyFields } };
  const r = spawnSync(process.execPath, [entry, "verify", "compare", "--json", "--input", "-"], {
    cwd: ws, input: JSON.stringify(req), encoding: "utf8", timeout: 30000,
  });
  return { command: `node ${entry} verify compare --json --input -`, output: r.stdout ?? "", exitCode: r.status, parsed: JSON.parse(r.stdout ?? "{}") };
}

function runRefLookup(pkgRoot, query) {
  const refCli = join(pkgRoot, "tools/reference-cli.mjs");
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "g3-ref-cwd-")));
  try {
    const r = spawnSync(process.execPath, [refCli, "lookup", "--query", query, "--depth", "topic", "--json"], { cwd, encoding: "utf8", timeout: 30000 });
    return { command: `node ${refCli} lookup --query ${query} --depth topic --json`, output: r.stdout ?? "", exitCode: r.status, parsed: JSON.parse(r.stdout ?? "{}") };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

function runSkillRead(pkgRoot) {
  const skillPath = join(pkgRoot, "skills/sfde-dev-test/SKILL.md");
  const r = spawnSync("cat", [skillPath], { encoding: "utf8", timeout: 10000 });
  return { command: `cat ${skillPath}`, output: r.stdout ?? "", exitCode: r.status };
}

const results = [];
let failedCases = 0;
for (const pkg of matrix.packages) {
  const pkgRoot = join(taskRepoRoot, pkg.root);
  for (const testCase of matrix.cases) {
    const caseId = `${pkg.id}-${testCase.id}`;
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "g3-biz-ws-")));
    try {
      const spec = testCase.expectations?.scenarios?.[testCase.scenario] ?? baseExp.scenarios[testCase.scenario];
      const caseExp = testCase.expectations ?? baseExp;
      for (const [src, dst] of testCase.workspaceFiles ?? []) copyFileSync(join(fixtureDir, src), join(ws, dst));
      for (const [name, value] of Object.entries(testCase.inlineFiles ?? {})) writeFileSync(join(ws, name), JSON.stringify(value, null, 2) + "\n");
      const inputSha256s = {};
      for (const [, dst] of testCase.workspaceFiles ?? []) inputSha256s[dst] = sha256Hex(readFileSync(join(ws, dst)));
      for (const name of Object.keys(testCase.inlineFiles ?? {})) inputSha256s[name] = sha256Hex(readFileSync(join(ws, name)));
      const before = JSON.stringify(snapshot(ws));
      const compare = runCompare(pkgRoot, ws, "actual.json", "expected.json", "rules.json", testCase.keyFields ?? ["member"]);
      const after = JSON.stringify(snapshot(ws));
      const sideEffects = { noWrites: before === after, noSfdeDir: !existsSync(join(ws, ".sfde")) };
      const ref = runRefLookup(pkgRoot, testCase.referenceQuery ?? "分类错误");
      const skill = runSkillRead(pkgRoot);
      const rawToolOutput = compare.output;
      let effectiveParsed = compare.parsed;
      if (testCase.mutateTool) {
        const mutated = JSON.parse(JSON.stringify(compare.parsed));
        const data = mutated.data;
        if (testCase.mutateTool === "reverse-groups-and-summary") {
          for (const d of data.differences) {
            if (d.kind === "group_membership_mismatch") { const t = d.expected; d.expected = d.actual; d.actual = t; }
            else if (d.kind === "summary_mismatch" && String(d.field).endsWith(".groupCounts")) { const t = d.expected; d.expected = d.actual; d.actual = t; }
          }
        } else if (testCase.mutateTool === "reverse-first-group") {
          const g = data.differences.find((d) => d.kind === "group_membership_mismatch");
          const t = g.expected; g.expected = g.actual; g.actual = t;
        } else if (testCase.mutateTool === "delete-summary-expected-group") {
          const sm = data.differences.find((d) => d.kind === "summary_mismatch" && String(d.field).endsWith(".groupCounts"));
          delete sm.expected[testCase.deleteKey ?? "pending"];
        } else if (testCase.mutateTool === "group-field-channel") {
          const g = data.differences.find((d) => d.kind === "group_membership_mismatch");
          g.field = "channel";
        } else if (testCase.mutateTool === "summary-count-pending-5") {
          const sm = data.differences.find((d) => d.kind === "summary_mismatch" && String(d.field).endsWith(".groupCounts"));
          sm.expected[testCase.setKey ?? "pending"] = 5;
        } else if (testCase.mutateTool === "summary-set-expected-count") {
          const sm = data.differences.find((d) => d.kind === "summary_mismatch" && String(d.field).endsWith(".groupCounts"));
          sm.expected[testCase.setKey] = testCase.setValue;
        } else if (testCase.mutateTool === "summary-delete-actual-count") {
          const sm = data.differences.find((d) => d.kind === "summary_mismatch" && String(d.field).endsWith(".groupCounts"));
          delete sm.actual[testCase.deleteKey];
        } else {
          throw new Error(`unknown mutateTool: ${testCase.mutateTool}`);
        }
        effectiveParsed = mutated;
      }
      const effectiveCompare = { command: compare.command, output: JSON.stringify(effectiveParsed), exitCode: compare.exitCode };
      const transcript = {
        skills: [],
        finalText: testCase.includeAnswer === false ? "" : testCase.answerText,
        messages: testCase.includeAnswer === false ? [] : [{ text: testCase.answerText }],
        commands: testCase.includeCompare === false ? [skill, ref] : [skill, ref, effectiveCompare],
        toolCalls: [],
        texts: [],
      };
      const evalRes = evaluateTranscript({ host: pkg.id, mode: "explicit", scenario: testCase.scenario, transcript, sideEffects, expectations: caseExp });
      const singleExp = {
        ...caseExp,
        hosts: [pkg.id],
        modes: ["explicit"],
        scenarios: { [testCase.scenario]: spec },
        requireToolResultEvidence: testCase.scenario !== "missing_expectation",
        requireFinalAnswerEvidence: true,
      };
      const recordPath = `${relative(taskRepoRoot, outDir).split("\\").join("/")}/${pkg.id}/${testCase.id}-record.json`;
      const transcriptPath = `${relative(taskRepoRoot, outDir).split("\\").join("/")}/${pkg.id}/${testCase.id}-transcript.json`;
      const record = buildFormalBatchRecord({
        identity,
        expectations: singleExp,
        runId: `${runId}-${caseId}`,
        executionId: `${runId}-exec-${caseId}`,
        host: pkg.id,
        scenario: testCase.scenario,
        mode: "explicit",
        evalRes,
        sideEffects,
        toolResult: effectiveParsed,
        referenceResult: ref.parsed,
        finalText: testCase.includeAnswer === false ? "" : testCase.answerText,
        transcriptPath,
        recordPath,
        skipped: false,
        independentReview: { required: false, present: false, reviewer: null, verdict: null, evidenceRef: null, note: "离线合成组合验证不代填独立评审" },
        isHoldout: false,
        recoveryCheck: { required: false, performed: false, evidenceRef: null },
      });
      const batch = evaluateBatchEvidence({
        records: [record],
        expectations: singleExp,
        candidateIdentity: identity,
        requiredReview: false,
        requireHoldout: false,
        requireRecovery: false,
        requireToolResultEvidence: true,
        requireFinalAnswerEvidence: true,
        evidenceExists: () => true,
      });
      const actualVerdict = evalRes.businessOutcomeVerdict;
      const batchVerdict = batch.details[0]?.verdict ?? batch.overallStatus;
      const pass = actualVerdict === testCase.expectedTranscriptVerdict && batchVerdict === testCase.expectedBatchVerdict;
      if (!pass) failedCases += 1;
      const caseEvidence = sanitizeEvidenceValue({
        schemaVersion: 1,
        caseId,
        offlineComposition: true,
        syntheticAnswer: true,
        packageRoot: pkg.root,
        scenario: testCase.scenario,
        description: testCase.description,
        expected: { transcriptVerdict: testCase.expectedTranscriptVerdict, batchVerdict: testCase.expectedBatchVerdict },
        actual: {
          transcriptVerdict: actualVerdict,
          batchVerdict,
          batchOverallStatus: batch.overallStatus,
          expectedOkToRecord: evalRes.expectedOkToRecord,
          observations: evalRes.observations,
          threeWayFailures: evalRes.details?.threeWayFailures ?? [],
          threeWayReasons: evalRes.details?.threeWayReasons ?? [],
          batchFailures: batch.failures,
          batchMissing: batch.missingEvidence,
        },
        toolCommand: compare.command,
        toolExitCode: compare.exitCode,
        rawToolOutput,
        mutatedFromRealOutput: Boolean(testCase.mutateTool),
        mutateTool: testCase.mutateTool ?? null,
        effectiveToolOutput: effectiveCompare.output,
        referenceLookup: { command: ref.command, exitCode: ref.exitCode, output: ref.parsed },
        inputSha256s,
        sideEffects,
        match: pass,
      }, { home: process.env.HOME, repoRoot: taskRepoRoot });
      safeWriteFile(outDir, `${pkg.id}/${testCase.id}-transcript.json`, JSON.stringify(sanitizeEvidenceValue(transcript, { home: process.env.HOME, repoRoot: taskRepoRoot }), null, 2) + "\n");
      safeWriteFile(outDir, `${pkg.id}/${testCase.id}-record.json`, JSON.stringify(sanitizeEvidenceValue(record, { home: process.env.HOME, repoRoot: taskRepoRoot }), null, 2) + "\n");
      safeWriteFile(outDir, `${pkg.id}/${testCase.id}-evaluation.json`, JSON.stringify(caseEvidence, null, 2) + "\n");
      results.push({ caseId, package: pkg.id, scenario: testCase.scenario, description: testCase.description, expected: caseEvidence.expected, actual: caseEvidence.actual, match: pass });
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  }
}

const summary = sanitizeEvidenceValue({
  schemaVersion: 1,
  ...evidenceIdentityStamp(identity),
  runId,
  offlineComposition: true,
  independentReview: { required: false, present: false, note: "离线合成行为组合测试不代填独立评审/留出/真实宿主证据" },
  totalCases: results.length,
  matchedCases: results.filter((r) => r.match).length,
  failedCases,
  verdict: failedCases === 0 ? "PASS" : "FAIL",
  results,
}, { home: process.env.HOME, repoRoot: taskRepoRoot });
safeWriteFile(outDir, "business-fact-matrix/summary.json", JSON.stringify(summary, null, 2) + "\n");
registerEvidenceManifestEntry(dirname(outDir), "business-fact-matrix", join(outDir, "business-fact-matrix/summary.json"), runId, identity);
process.stdout.write(`${JSON.stringify({ runId, outDir: relative(taskRepoRoot, outDir), totalCases: summary.totalCases, matchedCases: summary.matchedCases, failedCases, verdict: summary.verdict }, null, 2)}\n`);
if (failedCases > 0) process.exitCode = 1;
