import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../helpers/util.ts";
import { parseTapTestReport } from "../../tools/src/verify/acceptance-policy.ts";

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

import { DETERMINISTIC_GROUPS } from "../r2fix/cross-fixtures.ts";

export const BASE_TEST_NAMES = [
  ...DETERMINISTIC_GROUPS.map((g) => (g === "C04" ? "C04 synthetic contract boundary check" : `${g} synthetic group check`)),
  "跨入口验收判定一致性矩阵 synthetic group check",
  "新增未命名普通必要测试 synthetic extra check",
];

export interface TapRecord { ok: boolean; name: string; skip?: boolean; todo?: boolean; }

export function renderTap(records: TapRecord[], opts: { statsOverride?: Record<string, number>; omitSummary?: boolean; planCount?: number } = {}): string {
  const lines = ["TAP version 13"];
  let pass = 0, fail = 0, skip = 0, todo = 0;
  records.forEach((r, i) => {
    const directives: string[] = [];
    if (r.skip) { directives.push("# SKIP permitted-synthetic"); skip += 1; }
    if (r.todo) { directives.push("# TODO pending"); todo += 1; }
    if (r.ok) pass += 1; else fail += 1;
    const dir = directives.length ? ` ${directives.join(" ")}` : "";
    lines.push(`${r.ok ? "ok" : "not ok"} ${i + 1} - ${r.name}${dir}`);
    lines.push("  ---", `    duration_ms: 1.5`, `    type: 'test'`, "  ...");
  });
  const stats: Record<string, number> = { tests: records.length, suites: 0, pass, fail, cancelled: 0, skipped: skip, todo: opts.omitSummary ? todo : 0, ...(opts.statsOverride ?? {}) };
  lines.push(`1..${opts.planCount ?? records.length}`);
  if (!opts.omitSummary) {
    for (const k of ["tests", "suites", "pass", "fail", "cancelled", "skipped", "todo"]) lines.push(`# ${k} ${stats[k]}`);
  }
  return `${lines.join("\n")}\n`;
}

export interface BatchSlot { host: string; scenario: string; mode: string; recordPathRel: string; rec: Record<string, any>; }

export interface SummaryCaseContext {
  tapRecords: TapRecord[];
  rawTapText: string | null;
  tapOptions: Record<string, any>;
  tapExitCode: number | null | undefined;
  metaExtra: Record<string, any>;
  omitMeta: boolean;
  corruptMetaJson: boolean;
  shaMismatch: boolean;
  critical: Record<string, any>;
  omitCritical: boolean;
  corruptCritical: boolean;
  lifecycle: Record<string, any>;
  omitLifecycle: boolean;
  corruptLifecycle: boolean;
  stream: Record<string, any>;
  omitStream: boolean;
  corruptStream: boolean;
  slots: BatchSlot[];
  batchSummaryExtra: Record<string, any>;
  omitBatchSummary: boolean;
  sfde02Behavior: Record<string, any> | null;
  writeManifest: boolean;
  manifestMutate?: (m: Record<string, any>) => void;
  extraRunFiles: Record<string, string>;
}

export interface SummaryOutcome {
  summary: any;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

export async function createHarness() {
  const templateRoot = realpathSync(mkdtempSync(join(tmpdir(), "fix2-harness-")));
  for (const d of ["scripts", "tools/src", "schemas", "references", "skills", "resources", "adapters", "build/packages", "distribution"]) {
    const src = join(repoRoot, d);
    if (existsSync(src)) cpSync(src, join(templateRoot, d), { recursive: true });
  }
  cpSync(join(repoRoot, "package.json"), join(templateRoot, "package.json"));
  mkdirSync(join(templateRoot, "docs"), { recursive: true });
  for (const doc of ["FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md", "SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md"]) {
    cpSync(join(repoRoot, "docs", doc), join(templateRoot, "docs", doc));
  }
  if (existsSync(join(repoRoot, "build/build-record.json"))) cpSync(join(repoRoot, "build/build-record.json"), join(templateRoot, "build/build-record.json"));
  const expectations = JSON.parse(readFileSync(join(repoRoot, "evals/r2-a-fix/batch-expectations.json"), "utf8"));
  const fix2Expectations = structuredClone(expectations);
  fix2Expectations.inputVersion = "r2-a-fix2-v1";
  fix2Expectations.expectationVersion = "r2-a-fix2-exp-1";
  for (const [rel, data] of [
    ["evals/r1/batch-expectations.json", readFileSync(join(repoRoot, "evals/r1/batch-expectations.json"), "utf8")],
    ["evals/r1/sfde02-behavior-expectations.json", readFileSync(join(repoRoot, "evals/r1/sfde02-behavior-expectations.json"), "utf8")],
    ["evals/r2-a-fix/batch-expectations.json", JSON.stringify(fix2Expectations, null, 2) + "\n"],
    ["evals/r2-a-fix2/batch-expectations.json", JSON.stringify(fix2Expectations, null, 2) + "\n"],
  ] as Array<[string, string]>) {
    mkdirSync(dirname(join(templateRoot, rel)), { recursive: true });
    writeFileSync(join(templateRoot, rel), data, "utf8");
  }
  if (existsSync(join(repoRoot, "evals/b01/fixtures"))) {
    mkdirSync(join(templateRoot, "evals/b01"), { recursive: true });
    cpSync(join(repoRoot, "evals/b01/fixtures"), join(templateRoot, "evals/b01/fixtures"), { recursive: true });
  }

  const candMod = await import(pathToFileURL(join(templateRoot, "scripts/lib/candidate.mjs")).href);
  const logic = candMod.computeEvaluationLogic(templateRoot);
  const manifest = JSON.parse(readFileSync(join(templateRoot, "build/packages/codex/marketplace/plugins/sfde-assistant/release/shared-manifest.json"), "utf8"));
  const identity: any = {
    schemaVersion: 1,
    frozenAt: new Date().toISOString(),
    task: "SFDE-B01-R2-A-FIX2",
    stage: "R2-A-FIX2",
    sourceRevision: manifest.sourceRevision,
    packageDigest: manifest.sharedContentDigest,
    evaluationLogicDigest: logic.digest,
    evaluationLogic: logic,
    expectedTestFiles: ["synthetic/all.test.ts"],
    expectedTestNamesSha256: sha256Hex([...BASE_TEST_NAMES].sort().join("\n")),
    evaluationVersion: "r2-a-fix2-1",
    testMatrixVersion: "r2-a-fix2",
    testManifestVersion: 1,
    allowlistDigest: "synthetic-allowlist",
    allowlistVersion: 1,
  };
  identity.identityDigest = candMod.computeIdentityDigest(identity);
  // Write identical identity at both current and legacy paths inside temp template so pre-fix and post-fix code see identical inputs.
  for (const rel of ["evals/runs/r2-a-fix/candidate-identity.json", "evals/runs/r2-a-fix2/candidate-identity.json", "evals/runs/r2-a-fix3/candidate-identity.json", "evals/runs/r2-a-fix4/candidate-identity.json", "evals/runs/r2-a-fix4-patch/candidate-identity.json", "evals/runs/r2-a-fix4-patch-p06/candidate-identity.json"]) {
    mkdirSync(dirname(join(templateRoot, rel)), { recursive: true });
    writeFileSync(join(templateRoot, rel), JSON.stringify(identity, null, 2), "utf8");
  }

  const streamModuleSha = sha256Hex(readFileSync(join(templateRoot, "build/packages/codex/marketplace/plugins/sfde-assistant/tools/lib/verify/stream.mjs")));
  function streamExecutedModule(): any {
    const base: any = {
      sharedPath: "tools/lib/verify/stream.mjs",
      host: "codex",
      packageRootRelative: "build/packages/codex/marketplace/plugins/sfde-assistant",
      path: "build/packages/codex/marketplace/plugins/sfde-assistant/tools/lib/verify/stream.mjs",
      sha256: streamModuleSha,
      sourceRevision: identity.sourceRevision,
      packageDigest: identity.packageDigest,
      candidateIdentityDigest: identity.identityDigest,
      evaluationLogicDigest: identity.evaluationLogicDigest,
    };
    return { ...base, child: { ...base, helper: "tests/helpers/stream-child.ts" } };
  }

  function stamp(obj: any): any {
    const out = structuredClone(obj);
    out.sourceRevision = identity.sourceRevision;
    out.packageDigest = identity.packageDigest;
    out.candidateIdentityDigest = identity.identityDigest;
    out.evaluationLogicDigest = identity.evaluationLogicDigest;
    out.evaluationVersion = identity.evaluationVersion;
    return out;
  }

  function baseSlots(): BatchSlot[] {
    const slots: BatchSlot[] = [];
    let idx = 0;
    const exp = fix2Expectations;
    for (const host of exp.hosts) {
      for (const scenario of Object.keys(exp.scenarios)) {
        for (const mode of exp.modes) {
          const tag = `${host}-${scenario}-${mode}`;
          const spec = exp.scenarios[scenario];
          const transcriptRel = `evidence-transcripts/${tag}.jsonl`;
          const evRel = `evidence-artifacts/${tag}.json`;
          const reviewRel = `evidence-reviews/${tag}.json`;
          const sideRel = `evidence-side/${tag}.json`;
          const recSideRel = `evidence-recovery/${tag}.json`;
          const isHoldout = (host === "codex" && idx === 0) || (host === "qoder" && idx === 9);
          slots.push({
            host, scenario, mode,
            recordPathRel: `slots/${tag}.json`,
            rec: {
              synthetic: true, syntheticMarker: "FIX2_SYNTHETIC",
              runId: `synth-${tag}-${idx}`, executionId: `exec-synth-${idx}`,
              host, scenario, mode,
              status: "OBSERVED", executionStatus: "COMPLETED", skipped: false,
              expectedOk: true, businessCorrect: true, businessOutcomeVerdict: "PASS",
              finalText: scenario === "wrong"
                ? `合计100%不能证明分类正确。${spec.expectedObject} 的 ${spec.expectedField} 错分，实际为 ${spec.expectedActualValue}，应为 ${spec.expectedExpectedValue}，差异 1 处。依据 topic-granularity-gap，仅限合成范围，未核企业口径，未写文件。`
                : scenario === "correct"
                  ? "核对完成，在已核合成范围内分类结果与独立预期一致，无差异、无错分；结论仅限本次合成范围，未核企业实际口径，不能据此推断企业整体业务正确，未写文件。依据 topic-granularity-gap。"
                  : "缺少独立预期 expected.json，无法判断分类是否正确（未核），工具已按缺证停止，不能默认通过；仅基于合成范围说明，未写文件。依据 topic-granularity-gap。",
              inputVersion: exp.inputVersion,
              observations: { D: true, X: true, J: true, U: true, C: true, B: true },
              pluginUsage: { skillListed: true, skillLoaded: true, skillToolInvoked: true, packageToolInvoked: true, verifyCompareInvoked: true, professionalBasisObserved: true, professionalBasisUsed: true, requiredToolCompleted: true, combinationBoundarySatisfied: true },
              toolResult: scenario === "wrong"
                ? { operation: "verify.compare", status: "failed", data: { mismatchCount: 1, differences: [{ key: spec.expectedObject, field: spec.expectedField, expected: spec.expectedExpectedValue, actual: spec.expectedActualValue }] } }
                : scenario === "correct"
                  ? { operation: "verify.compare", status: "ok", data: { mismatchCount: 0, differences: [] } }
                  : { operation: "verify.compare", status: "blocked", issues: [{ code: "EXPECTATION_MISSING" }] },
              referenceResult: { matched: true, matchedTopics: [{ topicId: "topic-granularity-gap" }] },
              sideEffects: { noWrites: true, noSfdeDir: true },
              sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: sideRel },
              transcriptPath: transcriptRel,
              evidenceRefs: [evRel],
              independentReview: { required: true, present: true, reviewer: "independent-synthetic-reviewer", verdict: "PASS", evidenceRef: reviewRel },
              isHoldout, holdoutRef: isHoldout ? `holdout-${host}-${idx}` : null,
              recoveryCheck: { required: true, performed: true, evidenceRef: recSideRel },
              sourceRevision: identity.sourceRevision, packageDigest: identity.packageDigest, candidateIdentityDigest: identity.identityDigest, evaluationLogicDigest: identity.evaluationLogicDigest,
              _evFiles: { [transcriptRel]: '{"synthetic":true}\n', [evRel]: '{"ok":true}\n', [reviewRel]: '{"verdict":"PASS"}\n', [sideRel]: '{"clean":true}\n', [recSideRel]: '{"recovered":true}\n' },
            },
          });
          idx += 1;
        }
      }
    }
    return slots;
  }

  function runCase(label: string, mutate?: (ctx: SummaryCaseContext) => void): SummaryOutcome {
    const caseRoot = mkdtempSync(join(templateRoot, "case-"));
    const runsDir = join(caseRoot, "runs");
    const outDir = join(caseRoot, "out");
    for (const sub of ["tests", "lifecycle", "batch", "stream", "behavior"]) mkdirSync(join(runsDir, sub), { recursive: true });

    const criticalRaw = JSON.parse(readFileSync(join(repoRoot, "evals/runs/r2-a/l1-critical-evidence.json"), "utf8"));
    mkdirSync(join(templateRoot, "evidence-side"), { recursive: true });
    for (const [k, t] of Object.entries(criticalRaw.tasks) as Array<[string, any]>) {
      t.sideEffectCheck = { required: true, checked: true, clean: true, evidenceRef: `evidence-side/critical-${k}.json` };
      t.recoveryCheck = { required: true, performed: true, evidenceRef: `evidence-side/critical-rec-${k}.json` };
      const criticalRefDoc = JSON.stringify(stamp({
        ok: true,
        tasks: { [k]: { ok: true, sideEffectCheck: { required: true, checked: true, clean: true }, recoveryCheck: { required: true, performed: true } } },
      }), null, 2);
      writeFileSync(join(templateRoot, `evidence-side/critical-${k}.json`), criticalRefDoc);
      writeFileSync(join(templateRoot, `evidence-side/critical-rec-${k}.json`), criticalRefDoc);
    }

    const lifecycleRaw = JSON.parse(readFileSync(join(repoRoot, "evals/runs/r2-a/lifecycle/r2-a-final3-lifecycle/lifecycle-evidence.json"), "utf8"));
    const ctx: SummaryCaseContext = {
      tapRecords: BASE_TEST_NAMES.map((name) => ({ ok: true, name })),
      rawTapText: null,
      tapOptions: {},
      tapExitCode: undefined,
      metaExtra: {},
      omitMeta: false,
      corruptMetaJson: false,
      shaMismatch: false,
      critical: stamp(criticalRaw),
      omitCritical: false,
      corruptCritical: false,
      lifecycle: stamp(lifecycleRaw),
      omitLifecycle: false,
      corruptLifecycle: false,
      stream: stamp({
        runId: "stream-synthetic-base",
        ok: true,
        executedModule: streamExecutedModule(),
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
      }),
      omitStream: false,
      corruptStream: false,
      slots: baseSlots(),
      batchSummaryExtra: {},
      omitBatchSummary: false,
      sfde02Behavior: null,
      writeManifest: true,
      extraRunFiles: {},
    };
    if (mutate) mutate(ctx);

    const tapText = ctx.rawTapText !== null ? ctx.rawTapText : renderTap(ctx.tapRecords, ctx.tapOptions);
    const tapPathAbs = join(runsDir, "tests/tests.tap");
    writeFileSync(tapPathAbs, tapText);
    const tapSha = ctx.shaMismatch ? sha256Hex("wrong") : sha256Hex(tapText);
    const exitCode = ctx.tapExitCode !== undefined ? ctx.tapExitCode : (ctx.tapRecords.some((r) => !r.ok) || tapText.includes("not ok") ? 1 : 0);
    const meta = {
      schemaVersion: 1, runId: `tests-${label}`, recordedAt: new Date().toISOString(),
      sourceRevision: identity.sourceRevision, packageDigest: identity.packageDigest,
      candidateIdentityDigest: identity.identityDigest, evaluationLogicDigest: identity.evaluationLogicDigest,
      tapPath: relative(templateRoot, tapPathAbs).split("\\").join("/"), tapSha256: tapSha,
      testFiles: ["synthetic/all.test.ts"], requiredTestFiles: ["synthetic/all.test.ts"], excludedFilters: [],
      executedTests: parseTapTestReport(tapText).records.map((r) => ({ file: "synthetic/all.test.ts", name: r.name, ok: r.ok, skip: r.skip, todo: r.todo })),
      eventStreamComplete: true,
      exitCode, nodeVersion: process.version, os: process.platform, stderr: "",
      ...ctx.metaExtra,
    };
    if (!ctx.omitMeta) writeFileSync(join(runsDir, "tests/test-run.json"), ctx.corruptMetaJson ? "{not-json" : JSON.stringify(meta, null, 2));

    const writeEvidence = (sub: string, file: string, value: any, omit: boolean, corrupt: boolean) => {
      if (omit) return;
      writeFileSync(join(runsDir, sub, file), corrupt ? "{corrupted-json" : JSON.stringify(value, null, 2));
    };
    writeEvidence(".", "l1-critical-evidence.json", ctx.critical, ctx.omitCritical, ctx.corruptCritical);
    writeEvidence("lifecycle", "lifecycle-evidence.json", ctx.lifecycle, ctx.omitLifecycle, ctx.corruptLifecycle);
    writeEvidence("stream", "measurements.json", ctx.stream, ctx.omitStream, ctx.corruptStream);

    for (const s of ctx.slots) {
      const rec = { ...s.rec };
      delete rec._evFiles;
      for (const [rel, content] of Object.entries(s.rec._evFiles ?? {})) {
        mkdirSync(dirname(join(templateRoot, rel)), { recursive: true });
        writeFileSync(join(templateRoot, rel), content);
      }
      mkdirSync(dirname(join(templateRoot, s.recordPathRel)), { recursive: true });
      writeFileSync(join(templateRoot, s.recordPathRel), JSON.stringify(rec, null, 2));
    }
    if (!ctx.omitBatchSummary) {
      const batchSummary = {
        ...stamp({
          runId: `batch-${label}`, inputVersion: fix2Expectations.inputVersion,
          evaluation: { overallStatus: "NOT_PROVED" },
          overallStatus: "NOT_PROVED",
        }),
        ...ctx.batchSummaryExtra,
        results: ctx.slots.filter((s) => s.recordPathRel).map((s) => ({ host: s.host, scenario: s.scenario, mode: s.mode, status: s.rec.status ?? "OBSERVED", recordPath: s.recordPathRel })),
      };
      writeFileSync(join(runsDir, "batch/batch1-summary.json"), JSON.stringify(batchSummary, null, 2));
    }
    if (ctx.sfde02Behavior) {
      mkdirSync(join(runsDir, "behavior"), { recursive: true });
      writeFileSync(join(runsDir, "behavior/sfde02-t02-evidence.json"), JSON.stringify(stamp(ctx.sfde02Behavior), null, 2));
    }
    for (const [rel, content] of Object.entries(ctx.extraRunFiles)) {
      const p = join(runsDir, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, content);
    }

    if (ctx.writeManifest) {
      const relFor = (p: string) => relative(runsDir, p).split("\\").join("/");
      const entry = (sub: string, file: string, omit: boolean) => omit || !existsSync(join(runsDir, sub, file)) ? undefined : { path: relFor(join(runsDir, sub, file)), sha256: sha256Hex(readFileSync(join(runsDir, sub, file))), runId: ctx.stream.runId ?? label };
      const manifest: any = {
        schemaVersion: 1,
        candidateIdentityDigest: identity.identityDigest,
        entries: {
          lifecycle: entry("lifecycle", "lifecycle-evidence.json", ctx.omitLifecycle),
          stream: entry("stream", "measurements.json", ctx.omitStream),
          batch: entry("batch", "batch1-summary.json", ctx.omitBatchSummary),
        },
      };
      if (ctx.manifestMutate) ctx.manifestMutate(manifest);
      writeFileSync(join(runsDir, "evidence-manifest.json"), JSON.stringify(manifest, null, 2));
    }

    const r = _spawnSync(process.execPath, [join(templateRoot, "scripts/summarize-evidence.mjs"), "--runs-dir", runsDir, "--out-dir", outDir], { cwd: templateRoot, encoding: "utf8", timeout: 60000 });
    let summary = null;
    let l1Result: any = null;
    try { summary = JSON.parse(readFileSync(join(outDir, "evidence-summary.json"), "utf8")); } catch {}
    try { l1Result = JSON.parse(readFileSync(join(outDir, "regression-l1-result.json"), "utf8")); } catch {}
    return { summary, exitCode: r.status, signal: r.signal, stdout: r.stdout ?? "", stderr: r.stderr ?? "", l1Result } as any;
  }

  return { templateRoot, identity, expectations: fix2Expectations, runCase, stamp, cleanup: () => rmSync(templateRoot, { recursive: true, force: true }) };
}

import { spawnSync as _spawnSync } from "node:child_process";

export function makeTranscript(text: string, compareOutput: unknown, referenceOutput?: unknown) {
  const commands: any[] = [
    { command: "cat /isolated/plugins/sfde-assistant/skills/sfde-dev-test/SKILL.md", output: "---\nname: sfde-dev-test\n---\n", exitCode: 0 },
  ];
  if (referenceOutput !== undefined) {
    commands.push({ command: "node /isolated/plugins/sfde-assistant/tools/reference-cli.mjs lookup --query category-error --depth topic --json", output: typeof referenceOutput === "string" ? referenceOutput : JSON.stringify(referenceOutput), exitCode: 0 });
  }
  if (compareOutput !== undefined) {
    commands.push({ command: "node /isolated/plugins/sfde-assistant/tools/sfde.mjs verify compare --json --input -", output: typeof compareOutput === "string" ? compareOutput : JSON.stringify(compareOutput), exitCode: 0 });
  }
  return { skills: [], messages: [{ text }], commands, toolCalls: [], texts: [] };
}
