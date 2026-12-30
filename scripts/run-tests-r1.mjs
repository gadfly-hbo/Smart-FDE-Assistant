import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readCandidateIdentity, evidenceIdentityStamp } from "./lib/candidate.mjs";
import { sanitizeEvidenceText } from "./lib/sanitize.mjs";
import { safeEnsureDir, safeWriteFile, safeReadFile, safeRemoveFile } from "./lib/safe-fs.mjs";
import { assertSafeOutputDir } from "./lib/allowlist.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

function parseArgs(argv) {
  const out = { exclude: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--run-id") out.runId = argv[++i];
    else if (argv[i] === "--out-dir") out.outDir = argv[++i];
    else if (argv[i] === "--exclude") out.exclude.push(argv[++i]);
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));
const identity = readCandidateIdentity(repoRoot);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runId = args.runId || `tests-${stamp}-${process.pid}`;
if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId.includes("..")) throw new Error("invalid tests runId");
const outDir = args.outDir ? resolve(repoRoot, args.outDir) : join(repoRoot, "evals/runs/r2-a-fix4-patch-p06/tests");
const outChk = assertSafeOutputDir(repoRoot, outDir);
if (!outChk.ok) throw new Error(outChk.error);
safeEnsureDir(outDir, "history");

function listTestFiles(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listTestFiles(full, acc);
    else if (entry.isFile() && entry.name.endsWith(".test.ts")) acc.push(relative(repoRoot, full).split("\\").join("/"));
  }
  return acc;
}
const allTestFiles = listTestFiles(join(repoRoot, "tests")).sort();
let testFiles = allTestFiles.slice();
for (const ex of args.exclude) {
  if (ex) testFiles = testFiles.filter((f) => !f.includes(ex));
}
const collectorAbs = join(repoRoot, "scripts/lib/test-event-collector.mjs");
// FIX3-04：子进程的两个 --test-reporter-destination 只允许写入本轮新建的私有临时目录，
// 绝不直接写入最终证据路径。最终 TAP/事件清单由本进程经 safeWriteFile 原子落盘，
// 防止 history 下预置硬链接/符号链接被子进程 O_TRUNC 跟随而越界改写外部文件。
const reporterTmp = realpathSync(mkdtempSync(join(tmpdir(), "sfde-r1-reporters-")));
const tapDestAbs = join(reporterTmp, "reporter-output.tap");
const eventsDestAbs = join(reporterTmp, "reporter-events.ndjson");
const repoReal = realpathSync(repoRoot);
let res;
let rawTap = "";
let executedTests = [];
let eventStreamComplete = false;
try {
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  res = spawnSync(process.execPath, [
    "--test",
    "--test-reporter=tap",
    `--test-reporter=${collectorAbs}`,
    `--test-reporter-destination=${tapDestAbs}`,
    `--test-reporter-destination=${eventsDestAbs}`,
    ...testFiles,
  ], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 600000,
    maxBuffer: 64 * 1024 * 1024,
    env: childEnv,
  });
  try { rawTap = readFileSync(tapDestAbs, "utf8"); } catch { rawTap = res.stdout ?? ""; }
  try {
    const lines = readFileSync(eventsDestAbs, "utf8").split(/\r?\n/).filter((l) => l.trim());
    const list = [];
    let rawCount = 0, endSeen = null, lastKey = null;
    for (const l of lines) {
      const e = JSON.parse(l);
      if (e && e.end === true) { endSeen = e; continue; }
      rawCount += 1;
      const relFile = relative(repoReal, e.file).split("\\").join("/");
      const key = `${relFile}::${e.name}`;
      if (key === lastKey) continue;
      lastKey = key;
      list.push({
        file: relFile,
        name: e.name,
        ok: e.ok !== undefined ? e.ok === true : e.t !== "test:fail",
        skip: e.skip !== undefined ? e.skip === true : e.t === "test:skip",
        todo: e.todo !== undefined ? e.todo === true : e.t === "test:todo",
      });
    }
    executedTests = list;
    eventStreamComplete = Boolean(endSeen && endSeen.count === rawCount);
  } catch {}
} finally {
  try { rmSync(reporterTmp, { recursive: true, force: true }); } catch {}
}
const actualTestFiles = [...new Set(executedTests.map((t) => t.file))].sort();
const sanitizedTap = sanitizeEvidenceText(rawTap, { home: process.env.HOME, repoRoot });
const tapSha256 = createHash("sha256").update(sanitizedTap).digest("hex");
const meta = {
  schemaVersion: 1,
  runId,
  recordedAt: new Date().toISOString(),
  ...evidenceIdentityStamp(identity),
  tapPath: relative(repoRoot, join(outDir, "tests.tap")).split("\\").join("/"),
  tapSha256,
  testFiles: executedTests.length > 0 ? actualTestFiles : testFiles,
  requiredTestFiles: allTestFiles,
  executedTests,
  eventStreamComplete,
  excludedFilters: args.exclude,
  exitCode: res.status,
  signal: res.signal ?? null,
  nodeVersion: process.versions.node,
  os: process.platform,
  stderr: sanitizeEvidenceText((res.stderr ?? "").slice(0, 2000), { home: process.env.HOME, repoRoot }),
};
safeWriteFile(outDir, `history/${runId}.tap`, sanitizedTap);
safeWriteFile(outDir, `history/${runId}.json`, `${JSON.stringify(meta, null, 2)}\n`);
safeWriteFile(outDir, "tests.tap", sanitizedTap);
safeWriteFile(outDir, "test-run.json", `${JSON.stringify(meta, null, 2)}\n`);
const passMatch = /^# pass (\d+)$/m.exec(sanitizedTap);
const failMatch = /^# fail (\d+)$/m.exec(sanitizedTap);
const testsMatch = /^# tests (\d+)$/m.exec(sanitizedTap);
process.stdout.write(
  `${JSON.stringify(
    {
      runId,
      exitCode: res.status,
      tests: testsMatch ? Number(testsMatch[1]) : null,
      pass: passMatch ? Number(passMatch[1]) : null,
      fail: failMatch ? Number(failMatch[1]) : null,
      tapPath: meta.tapPath,
      tapSha256,
      sourceRevision: meta.sourceRevision,
      packageDigest: meta.packageDigest,
      stderr: meta.stderr.slice(0, 500),
    },
    null,
    2,
  )}\n`,
);
if (res.status !== 0) process.exitCode = 1;
