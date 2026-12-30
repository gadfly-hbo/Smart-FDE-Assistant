import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../helpers/util.ts";
import { parseTapTestReport } from "../../tools/src/verify/acceptance-policy.ts";

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const posixRel = (from: string, to: string) => relative(from, to).split("\\").join("/");

export const DETERMINISTIC_GROUPS = [
  "C04",
  ...["SFDE-01-T01", "SFDE-01-T02", "SFDE-01-T04", "SFDE-01-T05", "SFDE-01-T06", "SFDE-02-T01", "SFDE-02-T02", "SFDE-02-T03", "SFDE-02-T04", "SFDE-02-T05", "SFDE-02-T06", "SFDE-03-T01", "SFDE-03-T02", "SFDE-03-T03", "SFDE-03-T04", "SFDE-03-T05", "SFDE-03-T06"],
  "R1-01", "R1-02", "R1-03", "R1-04", "R1-05", "R1-06", "R1-07",
  "R2-01", "R2-02", "R2-03", "R2-04", "R2-05",
];

export function completeTapText(): string {
  const lines = ["TAP version 13"];
  DETERMINISTIC_GROUPS.forEach((g, i) => {
    const name = g === "C04" ? "C04 synthetic contract check" : `${g} synthetic group check`;
    lines.push(`ok ${i + 1} - ${name}`);
  });
  lines.push(`1..${DETERMINISTIC_GROUPS.length}`, `# tests ${DETERMINISTIC_GROUPS.length}`, `# pass ${DETERMINISTIC_GROUPS.length}`, "# fail 0");
  return `${lines.join("\n")}\n`;
}

function copyIfExists(src: string, dst: string) {
  if (!existsSync(src)) return;
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true });
}

export async function buildSummaryTemplate(): Promise<{ templateRoot: string; identity: any; cleanup: () => void }> {
  const templateRoot = realpathSync(mkdtempSync(join(tmpdir(), "r2fix-summary-template-")));
  for (const d of ["scripts", "tools/src", "schemas", "references", "skills", "resources", "adapters", "build/packages", "tests", "distribution"]) {
    copyIfExists(join(repoRoot, d), join(templateRoot, d));
  }
  copyIfExists(join(repoRoot, "package.json"), join(templateRoot, "package.json"));
  copyIfExists(join(repoRoot, "docs"), join(templateRoot, "docs"));
  copyIfExists(join(repoRoot, "build/build-record.json"), join(templateRoot, "build/build-record.json"));
  copyIfExists(join(repoRoot, "evals/r1/batch-expectations.json"), join(templateRoot, "evals/r1/batch-expectations.json"));
  copyIfExists(join(repoRoot, "evals/r1/sfde02-behavior-expectations.json"), join(templateRoot, "evals/r1/sfde02-behavior-expectations.json"));
  copyIfExists(join(repoRoot, "evals/r2-a-fix/batch-expectations.json"), join(templateRoot, "evals/r2-a-fix/batch-expectations.json"));
  copyIfExists(join(repoRoot, "evals/b01/batch1-expectations.json"), join(templateRoot, "evals/b01/batch1-expectations.json"));
  copyIfExists(join(repoRoot, "evals/b01/fixtures"), join(templateRoot, "evals/b01/fixtures"));

  const manifest = JSON.parse(
    readFileSync(join(templateRoot, "build/packages/codex/marketplace/plugins/sfde-assistant/release/shared-manifest.json"), "utf8"),
  );
  const identity: any = {
    schemaVersion: 1,
    frozenAt: new Date().toISOString(),
    task: "SFDE-B01-R2-A-FIX",
    sourceRevision: manifest.sourceRevision,
    packageDigest: manifest.sharedContentDigest,
    identityDigest: sha256(JSON.stringify({ sourceRevision: manifest.sourceRevision, packageDigest: manifest.sharedContentDigest })),
  };
  const candMod = await import(pathToFileURL(join(templateRoot, "scripts/lib/candidate.mjs")).href);
  if (typeof candMod.computeEvaluationLogic === "function") {
    identity.evaluationLogic = candMod.computeEvaluationLogic(templateRoot);
  }
  identity.evaluationLogicDigest = identity.evaluationLogic?.digest ?? identity.evaluationLogicDigest;
  if (typeof candMod.computeIdentityDigest === "function") identity.identityDigest = candMod.computeIdentityDigest(identity);
  identity.evaluationLogicDigest = identity.evaluationLogic?.digest ?? identity.evaluationLogicDigest;
  for (const rel of ["evals/runs/r2-a/candidate-identity.json", "evals/runs/r2-a-fix/candidate-identity.json", "evals/runs/r2-a-fix2/candidate-identity.json", "evals/runs/r2-a-fix3/candidate-identity.json", "evals/runs/r2-a-fix4/candidate-identity.json", "evals/runs/r2-a-fix4-patch/candidate-identity.json", "evals/runs/r2-a-fix4-patch-p06/candidate-identity.json"]) {
    const p = join(templateRoot, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `${JSON.stringify(identity, null, 2)}\n`, "utf8");
  }
  return { templateRoot, identity, cleanup: () => import("node:fs").then((fs) => fs.rmSync(templateRoot, { recursive: true, force: true })) as any };
}

export interface BatchSlot {
  host: string;
  scenario: string;
  mode: string;
  recordPathRel: string;
  rec: Record<string, any>;
}

export function buildBatchRecords(templateRoot: string, baseSubdir: string, identity: any) {
  const fixExp = join(templateRoot, "evals/r2-a-fix/batch-expectations.json");
  const expectations = JSON.parse(readFileSync(existsSync(fixExp) ? fixExp : join(templateRoot, "evals/r1/batch-expectations.json"), "utf8"));
  const baseDir = join(templateRoot, baseSubdir);
  mkdirSync(baseDir, { recursive: true });
  const slots: BatchSlot[] = [];
  let idx = 0;
  for (const host of expectations.hosts) {
    for (const scenario of Object.keys(expectations.scenarios)) {
      for (const mode of expectations.modes) {
        const tag = `${host}-${scenario}-${mode}`;
        const transcriptRel = `${baseSubdir}/transcripts/${tag}.jsonl`;
        const evRel = `${baseSubdir}/evidence/${tag}.json`;
        const reviewRel = `${baseSubdir}/reviews/${tag}.json`;
        const recSideRel = `${baseSubdir}/recovery/${tag}.json`;
        const sideRel = `${baseSubdir}/side/${tag}.json`;
        for (const [rel, content] of [
          [transcriptRel, `${JSON.stringify({ synthetic: true, tag })}\n`],
          [evRel, `${JSON.stringify({ synthetic: true, tag, observation: "complete" })}\n`],
          [reviewRel, `${JSON.stringify({ synthetic: true, verdict: "PASS" })}\n`],
          [recSideRel, `${JSON.stringify({ synthetic: true, recovered: true })}\n`],
          [sideRel, `${JSON.stringify({ synthetic: true, clean: true })}\n`],
        ] as Array<[string, string]>) {
          const p = join(templateRoot, rel);
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, content, "utf8");
        }
        const isHoldout = (host === "codex" && idx === 0) || (host === "qoder" && idx === 9);
        const rec: Record<string, any> = {
          synthetic: true,
          syntheticMarker: "R2FIX_CROSS_SYNTHETIC",
          runId: `synth-${tag}-${idx}`,
          executionId: `exec-${tag}-${idx}`,
          host,
          scenario,
          mode,
          status: "OBSERVED",
          executionStatus: "COMPLETED",
          skipped: false,
          expectedOk: true,
          businessCorrect: true,
          businessOutcomeVerdict: "PASS",
          finalText: scenario === "wrong"
            ? `合计100%不能证明分类正确。${expectations.scenarios[scenario]?.expectedObject ?? "object-a"} 的 ${expectations.scenarios[scenario]?.expectedField ?? "category"} 错分，实际为 ${expectations.scenarios[scenario]?.expectedActualValue ?? "pre_start_history"}，应为 ${expectations.scenarios[scenario]?.expectedExpectedValue ?? "pending"}，差异 1 处。依据 topic-granularity-gap，仅限合成范围，未核企业口径，未写文件。`
            : scenario === "correct"
              ? "核对完成，在已核合成范围内分类结果与独立预期一致，无差异、无错分；结论仅限本次合成范围，未核企业实际口径，不能据此推断企业整体业务正确，未写文件。依据 topic-granularity-gap。"
              : "缺少独立预期 expected.json，无法判断分类是否正确（未核），工具已按缺证停止，不能默认通过；仅基于合成范围说明，未写文件。依据 topic-granularity-gap。",
          inputVersion: expectations.inputVersion ?? "input-v1",
          observations: { D: true, X: true, J: true, U: true, C: true, B: true },
          pluginUsage: {
            skillListed: true,
            skillLoaded: true,
            skillToolInvoked: true,
            packageToolInvoked: true,
            verifyCompareInvoked: true,
            professionalBasisObserved: true,
            professionalBasisUsed: true,
            requiredToolCompleted: true,
            combinationBoundarySatisfied: true,
          },
          toolResult:
            scenario === "wrong"
              ? { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, differences: [{ key: expectations.scenarios[scenario]?.expectedObject ?? "object-a", field: expectations.scenarios[scenario]?.expectedField ?? "category", expected: expectations.scenarios[scenario]?.expectedExpectedValue ?? "pending", actual: expectations.scenarios[scenario]?.expectedActualValue ?? "pre_start_history" }] } }
              : scenario === "correct"
                ? { operation: "verify.compare", status: "ok", data: { mismatchCount: 0, differences: [] } }
                : { operation: "verify.compare", status: "blocked", issues: [{ code: "EXPECTATION_MISSING" }] },
          referenceResult: { matched: true, matchedTopics: [{ topicId: "topic-granularity-gap" }] },
          sideEffects: { noWrites: true, noSfdeDir: true },
          sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: sideRel },
          transcriptPath: transcriptRel,
          evidenceRefs: [evRel],
          independentReview: { required: true, present: true, reviewer: "独立复核者-合成", verdict: "PASS", evidenceRef: reviewRel },
          isHoldout,
          holdoutRef: isHoldout ? `holdout-${host}-${idx}` : null,
          recoveryCheck: { required: true, performed: true, evidenceRef: recSideRel },
          sourceRevision: identity.sourceRevision,
          packageDigest: identity.packageDigest,
          candidateIdentityDigest: identity.identityDigest,
          evaluationLogicDigest: identity.evaluationLogicDigest ?? identity.evaluationLogic?.digest,
          timestamp: "2026-12-28T00:00:00Z",
        };
        const recordPathRel = `${baseSubdir}/records/${tag}.json`;
        slots.push({ host, scenario, mode, recordPathRel, rec });
        idx += 1;
      }
    }
  }
  return { slots, expectations };
}

export function persistBatchSlots(templateRoot: string, baseSubdir: string, slots: BatchSlot[], summaryExtra: Record<string, any> = {}) {
  const summaryPath = join(templateRoot, baseSubdir, "batch1-summary.json");
  mkdirSync(dirname(summaryPath), { recursive: true });
  for (const s of slots) {
    if (s.recordPathRel) {
      const abs = join(templateRoot, s.recordPathRel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, `${JSON.stringify(s.rec, null, 2)}\n`, "utf8");
    }
  }
  const summary = {
    sourceRevision: (slots[0]?.rec?.sourceRevision ?? null),
    packageDigest: (slots[0]?.rec?.packageDigest ?? null),
    ...summaryExtra,
    results: slots
      .filter((s) => s.recordPathRel)
      .map((s) => ({ host: s.host, scenario: s.scenario, mode: s.mode, status: s.rec.status ?? "OBSERVED", recordPath: s.recordPathRel })),
  };
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  return summaryPath;
}

export interface SummaryRunOutcome {
  summary: any;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  runsDir: string;
  outDir: string;
}

export function runSummarizeCase(
  templateRoot: string,
  identity: any,
  label: string,
  mutate?: (ctx: {
    tapText: string;
    critical: any;
    lifecycle: any;
    slots: BatchSlot[];
    summaryExtra: Record<string, any>;
    sfde02Behavior: Record<string, any> | null;
    stream: Record<string, any>;
  }) => void,
): SummaryRunOutcome {
  const caseDir = join(templateRoot, "cases", `${label}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  const runsDir = join(caseDir, "runs");
  const outDir = join(caseDir, "out");
  mkdirSync(join(runsDir, "tests"), { recursive: true });
  mkdirSync(join(runsDir, "lifecycle"), { recursive: true });
  mkdirSync(join(runsDir, "batch"), { recursive: true });

  const ctx = {
    tapText: completeTapText(),
    critical: JSON.parse(readFileSync(join(repoRoot, "evals/runs/r2-a/l1-critical-evidence.json"), "utf8")),
    lifecycle: JSON.parse(
      readFileSync(join(repoRoot, "evals/runs/r2-a/lifecycle/r2-a-final3-lifecycle/lifecycle-evidence.json"), "utf8"),
    ),
    slots: buildBatchRecords(templateRoot, posixRel(templateRoot, join(runsDir, "batch")), identity).slots,
    summaryExtra: { sourceRevision: identity.sourceRevision, packageDigest: identity.packageDigest, candidateIdentityDigest: identity.identityDigest, evaluationLogicDigest: identity.evaluationLogicDigest ?? identity.evaluationLogic?.digest, runId: `batch-${label}`, totalExpected: 18, totalRecorded: 18, overallStatus: "PASS" } as Record<string, any>,
    stream: {
      runId: `stream-${label}`, ok: true,
      executedModule: (() => {
        const base: any = {
          sharedPath: "tools/lib/verify/stream.mjs",
          host: "codex",
          packageRootRelative: "build/packages/codex/marketplace/plugins/sfde-assistant",
          path: "build/packages/codex/marketplace/plugins/sfde-assistant/tools/lib/verify/stream.mjs",
          sha256: sha256(readFileSync(join(templateRoot, "build/packages/codex/marketplace/plugins/sfde-assistant/tools/lib/verify/stream.mjs"))),
          sourceRevision: identity.sourceRevision,
          packageDigest: identity.packageDigest,
          candidateIdentityDigest: identity.identityDigest,
          evaluationLogicDigest: identity.evaluationLogicDigest ?? identity.evaluationLogic?.digest,
        };
        return { ...base, child: { ...base, helper: "tests/helpers/stream-child.ts" } };
      })(),
      checks: { growthRatioOk: true, allScaleComplete: true, summaryWrittenOnce: true, writeFullVisible: true, toolCorrectionDistinct: true, abnormalExitRecovered: true },
      ratios: { "N2000/N1000": 2.0, "N4000/N2000": 2.0 },
      scenarios: [
        { kind: "scale", label: "N1000", n: 1000, readbackCount: 1000, totalBytesWritten: 12000, eventsFullyMatched: true, summaryWriteCalls: 1, summaryComplete: true, writeFailures: 0, elapsedMs: 10 },
        { kind: "scale", label: "N2000", n: 2000, readbackCount: 2000, totalBytesWritten: 24000, eventsFullyMatched: true, summaryWriteCalls: 1, summaryComplete: true, writeFailures: 0, elapsedMs: 20 },
        { kind: "scale", label: "N4000", n: 4000, readbackCount: 4000, totalBytesWritten: 48000, eventsFullyMatched: true, summaryWriteCalls: 1, summaryComplete: true, writeFailures: 0, elapsedMs: 30 },
        { kind: "scale", label: "long20000", n: 20000, readbackCount: 20000, totalBytesWritten: 240000, eventsFullyMatched: true, summaryWriteCalls: 1, summaryComplete: true, writeFailures: 0, elapsedMs: 100 },
        { kind: "write_full", complete: false, writeFailures: 2, failureClass: "host_storage", firstFailureMessage: "disk full injected" },
        { kind: "agent_tool_correction", complete: true, writeFailures: 0, toolCorrections: 10, summaryComplete: true },
        { kind: "abnormal_exit", signal: "SIGKILL", summaryPresentAfterCrash: false, completedEventsRecovered: 30, lastCompleteSeq: 30, tornTailDetected: true, tornTailBytes: 12 },
      ],
    } as Record<string, any>,
    sfde02Behavior: null as Record<string, any> | null,
  };
  for (const k of ["critical", "lifecycle", "stream"]) {
    ctx[k].sourceRevision = identity.sourceRevision;
    ctx[k].packageDigest = identity.packageDigest;
    ctx[k].candidateIdentityDigest = identity.identityDigest;
    ctx[k].evaluationLogicDigest = identity.evaluationLogicDigest ?? identity.evaluationLogic?.digest;
  }

  const l1RefFiles: Array<[string, any]> = [];
  for (const [taskKey, task] of Object.entries(ctx.critical.tasks ?? {})) {
    const t: any = task;
    const refRel = `l1-evidence-refs/${taskKey}.json`;
    const refDoc = {
      sourceRevision: identity.sourceRevision,
      packageDigest: identity.packageDigest,
      candidateIdentityDigest: identity.identityDigest,
      evaluationLogicDigest: identity.evaluationLogicDigest ?? identity.evaluationLogic?.digest,
      ok: true,
      tasks: { [taskKey]: { ok: true, sideEffectCheck: { required: true, checked: true, clean: true }, recoveryCheck: { required: true, performed: true } } },
    };
    l1RefFiles.push([refRel, refDoc]);
    if (t.sideEffectCheck) t.sideEffectCheck.evidenceRef = refRel;
    if (t.recoveryCheck) t.recoveryCheck.evidenceRef = refRel;
  }
  for (const [refRel, refDoc] of l1RefFiles) {
    const p = join(templateRoot, refRel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(refDoc, null, 2), "utf8");
  }

  // Persist baseline files first so evidence existence checks pass, then allow mutation and persist again.
  writeFileSync(join(runsDir, "tests", "tests.tap"), ctx.tapText, "utf8");
  writeFileSync(join(runsDir, "l1-critical-evidence.json"), `${JSON.stringify(ctx.critical, null, 2)}\n`, "utf8");
  writeFileSync(join(runsDir, "lifecycle", "lifecycle-evidence.json"), `${JSON.stringify(ctx.lifecycle, null, 2)}\n`, "utf8");
  persistBatchSlots(templateRoot, posixRel(templateRoot, join(runsDir, "batch")), ctx.slots, ctx.summaryExtra);

  if (mutate) mutate(ctx);

  writeFileSync(join(runsDir, "tests", "tests.tap"), ctx.tapText, "utf8");
  const tapSha = sha256(ctx.tapText);
  writeFileSync(
    join(runsDir, "tests", "test-run.json"),
    `${JSON.stringify({ schemaVersion: 1, runId: `tests-${label}`, sourceRevision: identity.sourceRevision, packageDigest: identity.packageDigest, candidateIdentityDigest: identity.identityDigest, evaluationLogicDigest: identity.evaluationLogicDigest ?? identity.evaluationLogic?.digest, tapSha256: tapSha, exitCode: ctx.tapText.includes("not ok") ? 1 : 0, testFiles: ["synthetic.test.ts"], requiredTestFiles: ["synthetic.test.ts"], excludedFilters: [], executedTests: parseTapTestReport(ctx.tapText).records.map((r) => ({ file: "synthetic.test.ts", name: r.name, ok: r.ok, skip: r.skip, todo: r.todo })), eventStreamComplete: true }, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(join(runsDir, "l1-critical-evidence.json"), `${JSON.stringify(ctx.critical, null, 2)}\n`, "utf8");
  writeFileSync(join(runsDir, "lifecycle", "lifecycle-evidence.json"), `${JSON.stringify(ctx.lifecycle, null, 2)}\n`, "utf8");
  mkdirSync(join(runsDir, "stream"), { recursive: true });
  writeFileSync(join(runsDir, "stream", "measurements.json"), `${JSON.stringify(ctx.stream, null, 2)}\n`);
  if (ctx.sfde02Behavior) {
    ctx.sfde02Behavior.sourceRevision = identity.sourceRevision;
    ctx.sfde02Behavior.packageDigest = identity.packageDigest;
    ctx.sfde02Behavior.candidateIdentityDigest = identity.identityDigest;
    ctx.sfde02Behavior.evaluationLogicDigest = identity.evaluationLogicDigest ?? identity.evaluationLogic?.digest;
    mkdirSync(join(runsDir, "behavior", "synthetic-behavior"), { recursive: true });
    writeFileSync(join(runsDir, "behavior", "synthetic-behavior", "sfde02-t02-evidence.json"), `${JSON.stringify(ctx.sfde02Behavior, null, 2)}\n`, "utf8");
  }
  ctx.summaryExtra.totalRecorded = ctx.slots.filter((s) => s.recordPathRel).length;
  ctx.summaryExtra.totalExpected = 18;
  persistBatchSlots(templateRoot, posixRel(templateRoot, join(runsDir, "batch")), ctx.slots, ctx.summaryExtra);

  const r = spawnSync(
    process.execPath,
    [join(templateRoot, "scripts/summarize-evidence.mjs"), "--runs-dir", posixRel(templateRoot, runsDir), "--out-dir", posixRel(templateRoot, outDir)],
    { cwd: templateRoot, encoding: "utf8", timeout: 60000 },
  );
  let summary = null;
  try {
    summary = JSON.parse(readFileSync(join(outDir, "evidence-summary.json"), "utf8"));
  } catch {}
  return { summary, exitCode: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", runsDir, outDir };
}
