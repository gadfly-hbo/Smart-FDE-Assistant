import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readCandidateIdentity, evidenceIdentityStamp, registerEvidenceManifestEntry, resolveVerifiedExecutedModule } from "./lib/candidate.mjs";
import { safeEnsureDir, safeWriteFile } from "./lib/safe-fs.mjs";
import { assertSafeOutputDir } from "./lib/allowlist.mjs";
import { computeStreamChecks, computeStreamGrowthRatios } from "../tools/src/verify/acceptance-policy.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--run-id") out.runId = argv[++i];
    else if (argv[i] === "--out-base") out.outBase = argv[++i];
    else if (argv[i] === "--out-dir") out.outDir = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const identity = readCandidateIdentity(repoRoot);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runId = args.runId || `stream-${stamp}-${process.pid}`;
if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId.includes("..")) {
  throw new Error("invalid stream runId");
}
const outBase = args.outBase ? resolve(repoRoot, args.outBase) : join(repoRoot, "evals/runs/r2-a-fix4-patch-p06/stream");
const outDir = args.outDir ? resolve(repoRoot, args.outDir) : join(outBase, runId);
if (existsSync(outDir)) {
  throw new Error(`STREAM_RUN_DIR_EXISTS: ${relative(repoRoot, outDir)}`);
}
const outChk = assertSafeOutputDir(repoRoot, outDir);
if (!outChk.ok) throw new Error(outChk.error);
safeEnsureDir(repoRoot, relative(repoRoot, outDir));

// PATCH-01：正式长流验收不再加载未纳入候选校验的 dist 编译模块；主进程与异常恢复子进程统一使用
// 已通过候选一致性校验（源码/构建记录/双包实际内容/清单/ZIP）的发行包共享模块，并将实际执行模块摘要与路径写入证据。
const { binding: executedModuleMain, modulePathAbs: streamModuleAbs } = resolveVerifiedExecutedModule(repoRoot, identity, "tools/lib/verify/stream.mjs", "codex");
const streamMod = await import(pathToFileURL(streamModuleAbs).href);
const { runStreamScenario, StreamEventWriter, readStreamLog, readStreamSummary, writeScenarioEvents } = streamMod;

const raw = [];
const scenarios = [
  { n: 1000, label: "N1000" },
  { n: 2000, label: "N2000" },
  { n: 4000, label: "N4000" },
  { n: 20000, label: "long20000", toolCorrections: 25 },
];
for (const s of scenarios) {
  const r = runStreamScenario({ dir: outDir, ...s });
  raw.push({
    kind: "scale",
    label: s.label,
    n: r.n,
    eventCount: r.measurement.eventCount,
    inputBytes: r.measurement.inputBytes,
    streamBytesWritten: r.measurement.streamBytesWritten,
    summaryBytesWritten: r.measurement.summaryBytesWritten,
    totalBytesWritten: r.measurement.totalBytesWritten,
    summaryWriteCalls: r.measurement.summaryWriteCalls,
    eventWriteCalls: r.measurement.eventWriteCalls,
    writeFailures: r.measurement.writeFailures,
    toolCorrections: r.measurement.toolCorrections,
    readbackCount: r.readback.eventCount,
    lastCompleteSeq: r.readback.lastCompleteSeq,
    tailCorrupt: r.readback.tailCorrupt,
    summaryComplete: r.summaryFromDisk?.complete ?? null,
    eventsFullyMatched: r.eventsFullyMatched,
  });
}

const fullPath = join(outDir, "write-full.jsonl");
const fullSummary = `${fullPath}.summary.json`;
const fullWriter = new StreamEventWriter({ filePath: fullPath, summaryPath: fullSummary, failAfterStreamBytes: 2000 });
const fullWrites = writeScenarioEvents(fullWriter, 200, { toolCorrections: 2 });
const fullMeasure = fullWriter.finalize();
const fullReadback = readStreamLog(fullPath);
raw.push({
  kind: "write_full",
  n: 200,
  eventCount: fullMeasure.eventCount,
  inputBytes: fullMeasure.inputBytes,
  streamBytesWritten: fullMeasure.streamBytesWritten,
  totalBytesWritten: fullMeasure.totalBytesWritten,
  writeFailures: fullMeasure.writeFailures,
  failureClass: fullMeasure.failureClass,
  complete: fullMeasure.complete,
  failedWriteResults: fullWrites.writeResults.filter((r) => !r.ok).length,
  readbackCount: fullReadback.eventCount,
  summaryComplete: readStreamSummary(fullSummary)?.complete ?? null,
});

const corrPath = join(outDir, "tool-correction.jsonl");
const corrSummary = `${corrPath}.summary.json`;
const corrWriter = new StreamEventWriter({ filePath: corrPath, summaryPath: corrSummary });
writeScenarioEvents(corrWriter, 200, { toolCorrections: 10 });
const corrMeasure = corrWriter.finalize();
const corrReadback = readStreamLog(corrPath);
raw.push({
  kind: "agent_tool_correction",
  n: 200,
  eventCount: corrMeasure.eventCount,
  totalBytesWritten: corrMeasure.totalBytesWritten,
  writeFailures: corrMeasure.writeFailures,
  toolCorrections: corrMeasure.toolCorrections,
  failureClass: corrMeasure.failureClass,
  complete: corrMeasure.complete,
  readbackCount: corrReadback.eventCount,
  summaryComplete: readStreamSummary(corrSummary)?.complete ?? null,
});

const crashPath = join(outDir, "abnormal-exit.jsonl");
const crashSummary = `${crashPath}.summary.json`;
const child = join(repoRoot, "tests/helpers/stream-child.ts");
const crash = spawnSync(process.execPath, [child, crashPath, crashSummary, "killAfter", "100", "30"], {
  encoding: "utf8",
  timeout: 15000,
  env: {
    ...process.env,
    SFDE_STREAM_MODULE_PATH: streamModuleAbs,
    SFDE_STREAM_MODULE_SHA256: executedModuleMain.sha256,
  },
});
const crashRead = readStreamLog(crashPath);
appendFileSync(crashPath, '{"seq":31,"type":"agent.tool_call","ts":"2026-12-28T00:00:00Z","payload":{');
const crashTorn = readStreamLog(crashPath);
raw.push({
  kind: "abnormal_exit",
  signal: crash.signal,
  summaryPresentAfterCrash: existsSync(crashSummary),
  completedEventsRecovered: crashRead.eventCount,
  lastCompleteSeq: crashRead.lastCompleteSeq,
  tornTailDetected: crashTorn.tailCorrupt,
  tornTailBytes: crashTorn.partialTailBytes,
  tornTailLastCompleteSeq: crashTorn.lastCompleteSeq,
  summaryAfterCrash: readStreamSummary(crashSummary),
});

// FIX4-03：生产者与消费者共用同一原始累计写入字节增长比例重算函数（不得各自实现两套算法）。
const growth = computeStreamGrowthRatios(raw);
const ratios = growth.ratios;
const checks = computeStreamChecks(raw, ratios);
const output = {
  measuredAt: new Date().toISOString(),
  runId,
  ...evidenceIdentityStamp(identity),
  evaluationVersion: identity.evaluationVersion ?? "r2-a-fix2-1",
  executedModule: {
    ...executedModuleMain,
    child: {
      ...executedModuleMain,
      helper: "tests/helpers/stream-child.ts",
    },
  },
  runDirRelative: relative(repoRoot, outDir).split("\\").join("/"),
  os: process.platform,
  node: process.versions.node,
  scenarios: raw,
  ratios,
  checks,
  ok: Object.values(checks).every(Boolean),
};
safeWriteFile(outDir, "measurements.json", `${JSON.stringify(output, null, 2)}\n`);
registerEvidenceManifestEntry((args.outDir ? dirname(dirname(outDir)) : outBase.endsWith("stream") ? dirname(outBase) : dirname(outDir)), "stream", join(outDir, "measurements.json"), runId, identity);
process.stdout.write(
  `${JSON.stringify(
    {
      runId,
      ok: output.ok,
      checks: output.checks,
      sourceRevision: output.sourceRevision,
      packageDigest: output.packageDigest,
      evidence: `${output.runDirRelative}/measurements.json`,
    },
    null,
    2,
  )}\n`,
);
if (!output.ok) process.exitCode = 1;
