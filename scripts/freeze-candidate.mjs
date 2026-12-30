import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { CANDIDATE_IDENTITY_REL, assertCandidateBuildConsistency, makeCandidateIdentity, readBuildManifest, writeCandidateIdentity, repoRoot } from "./lib/candidate.mjs";
import { loadAllowlist, allowlistDigest } from "./lib/allowlist.mjs";
import { spawnSync } from "node:child_process";

const codexRoot = join(repoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant");
const qoderRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
const zipPath = join(repoRoot, "build/packages/qoder/sfde-assistant-0.1.0.zip");
for (const p of [codexRoot, qoderRoot]) {
  if (!existsSync(join(p, "release/shared-manifest.json"))) {
    throw new Error(`built package missing: ${relative(repoRoot, p)}`);
  }
}
// FIX4-01：冻结前强制核对当前源码重算版本、构建记录、双宿主发行包实际文件内容及 Qoder ZIP 一致性；
// 任一不一致立即拒绝冻结，且不写出/不覆盖冻结身份文件，已有历史证据不受影响。
assertCandidateBuildConsistency(repoRoot);
const build = readBuildManifest(repoRoot);
const codexManifest = JSON.parse(readFileSync(join(codexRoot, "release/shared-manifest.json"), "utf8"));
const qoderManifest = JSON.parse(readFileSync(join(qoderRoot, "release/shared-manifest.json"), "utf8"));
if (codexManifest.sharedContentDigest !== qoderManifest.sharedContentDigest) {
  throw new Error("package digest mismatch between hosts");
}
if (codexManifest.sourceRevision !== build.sourceRevision || codexManifest.sharedContentDigest !== build.packageDigest) {
  throw new Error("build manifest mismatch");
}
const allowlist = loadAllowlist(repoRoot);
const zipSha = existsSync(zipPath) ? createHash("sha256").update(readFileSync(zipPath)).digest("hex") : null;
function discoverExpectedTests() {
  const testsDir = join(repoRoot, "tests");
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".test.ts")) files.push(p);
    }
  };
  walk(testsDir);
  files.sort();
  const collector = join(repoRoot, "scripts/lib/test-event-collector.mjs");
  const res = spawnSync(process.execPath, ["--test", `--test-reporter=${collector}`, ...files], { cwd: repoRoot, encoding: "utf8", timeout: 600000, maxBuffer: 64 * 1024 * 1024 });
  const names = [];
  const fileSet = new Set();
  for (const line of (res.stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && !e.end && typeof e.name === "string") {
        names.push(e.name);
        fileSet.add(relative(repoRoot, e.file).split("\\").join("/"));
      }
    } catch {}
  }
  names.sort();
  const expectedTestNamesSha256 = createHash("sha256").update(names.join("\n")).digest("hex");
  return { expectedTestFiles: [...fileSet].sort(), expectedTestNamesSha256 };
}
const expectedTests = discoverExpectedTests();
const identity = makeCandidateIdentity({
  expectedTestFiles: expectedTests.expectedTestFiles,
  expectedTestNamesSha256: expectedTests.expectedTestNamesSha256,
  productVersion: build.productVersion,
  packageDigest: build.packageDigest,
  sourceRevision: build.sourceRevision,
  sharedFileCount: build.sharedFileCount,
  allowlistDigest: allowlistDigest(allowlist),
  allowlistVersion: allowlist.schemaVersion ?? 1,
  task: "SFDE-B01-R2-A-FIX4-PATCH-P06",
  stage: "R2-A-FIX4-PATCH-P06",
  evaluationVersion: "r2-a-fix4-patch-p06-1",
  testMatrixVersion: "r2-a-fix4-patch-p06",
  qoderZipSha256: zipSha,
  packages: {
    codex: relative(repoRoot, codexRoot).split("\\").join("/"),
    qoder: relative(repoRoot, qoderRoot).split("\\").join("/"),
    qoderZip: relative(repoRoot, zipPath).split("\\").join("/"),
  },
});
assertCandidateBuildConsistency(repoRoot);
const written = writeCandidateIdentity(identity);
process.stdout.write(
  `${JSON.stringify(
    {
      identityPath: CANDIDATE_IDENTITY_REL,
      sourceRevision: written.sourceRevision,
      packageDigest: written.packageDigest,
      identityDigest: written.identityDigest,
      frozenAt: written.frozenAt,
      allowlistDigest: written.allowlistDigest,
      qoderZipSha256: written.qoderZipSha256,
    },
    null,
    2,
  )}\n`,
);
