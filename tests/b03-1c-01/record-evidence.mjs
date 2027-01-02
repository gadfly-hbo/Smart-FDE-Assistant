// B03-1C-01 self-test recorder. Writes only into the git-ignored build/b03-1c-01/ directory:
//   self-test.json / self-test.md  — own tests, package check, candidate identity, failure + recovery.
// Usage: node tests/b03-1c-01/record-evidence.mjs   (after `node scripts/pack-minimal.mjs`)
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkAllPackages, checkPackage } from "../../scripts/check-package.mjs";
import { ensureMinimalPackage } from "./ensure-package.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const outDir = join(repoRoot, "build/b03-1c-01");
const testDir = join(repoRoot, "tests/b03-1c-01");
const pkg = ensureMinimalPackage();
mkdirSync(outDir, { recursive: true });

const build = JSON.parse(readFileSync(join(repoRoot, "build/build-record.json"), "utf8"));
const gitHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).stdout.trim();

// 1) Own tests (same command as documented in the receipt).
const testFiles = readdirSync(testDir).filter((f) => f.endsWith(".test.ts")).sort().map((f) => join(testDir, f));
const t = spawnSync(process.execPath, ["--test", ...testFiles], { encoding: "utf8", cwd: repoRoot });
const tLines = t.stdout.split("\n");
const num = (label) => Number((tLines.find((l) => l.startsWith(`ℹ ${label} `)) ?? "").replace(/[^0-9]/g, "") || 0);
const ownTests = {
  command: "node --test tests/b03-1c-01/*.test.ts",
  exitCode: t.status,
  tests: num("tests"),
  pass: num("pass"),
  fail: num("fail"),
  cases: tLines.filter((l) => /^[✔✖]/.test(l)).map((l) => l.replace(/\s*\([\d.]+ms\)\s*$/, "")),
};

// 2) Package check on the real build (both hosts + ZIP).
const all = checkAllPackages({ repoRoot });

// 3) Failure + recovery on a deliberately damaged copy (kept in build/ for inspection).
const damaged = join(outDir, "damaged-package");
cpSync(pkg, damaged, { recursive: true });
const manifestPath = join(damaged, "references/sources/manifest.json");
const cleanManifest = readFileSync(manifestPath, "utf8");
const mutated = JSON.parse(cleanManifest);
// B2-FIX: the declared R02 revision is B03-R02-2027.03; drift to a revision that never exists.
const R02_DECLARED = "B03-R02-2027.03";
const R02_DRIFT = "B03-R02-2099.99";
if (mutated.sources.find((s) => s.sourceId === "sfde-b03-r02-v1").revision !== R02_DECLARED) throw new Error("R02 declared revision changed; update the drift value");
mutated.sources.find((s) => s.sourceId === "sfde-b03-r02-v1").revision = R02_DRIFT;
writeFileSync(manifestPath, JSON.stringify(mutated, null, 2));
const failed = checkPackage(damaged, { repoRoot });
writeFileSync(manifestPath, cleanManifest);
const recovered = checkPackage(damaged, { repoRoot });
const failureRecovery = {
  damage: `copied package: sources/manifest.json R02 revision ${R02_DECLARED} -> ${R02_DRIFT} (index not rebuilt)`,
  failedCheck: { ok: failed.ok, errors: failed.errors.map((e) => `${e.code}:${e.scope}`) },
  recovery: "restored manifest.json from the clean build",
  recoveredCheck: { ok: recovered.ok, errorCount: recovered.errors.length },
  keptAt: "build/b03-1c-01/damaged-package (git-ignored)",
};

const evidence = {
  task: "SFDE-B03-1C-01 · 07A",
  recordedAt: new Date().toISOString(),
  node: process.version,
  gitHead,
  candidate: {
    sourceRevision: build.sourceRevision,
    candidateDigest: build.candidateDigest,
    sharedContentDigest: build.sharedContentDigest,
    sharedFileCount: build.sharedFileCount,
    topics: build.references.topicsCount,
    fragments: build.references.fragmentsCount,
    sources: build.references.sources.map((s) => `${s.sourceId}@${s.revision}`),
  },
  packageCheck: {
    ok: all.ok,
    qoder: {
      ok: all.qoder.ok,
      sourceRevision: all.qoder.sourceRevision,
      packageDigest: all.qoder.packageDigest,
      filesChecked: all.qoder.filesChecked,
      references: all.qoder.references?.stats,
      skills: all.qoder.skills,
      capabilitiesCount: all.qoder.capabilitiesCount,
      allowlist: all.qoder.allowlist,
    },
    crossPackage: { ok: all.crossPackage.ok, zipEntries: all.crossPackage.zip?.entryCount, errors: all.crossPackage.errors },
  },
  ownTests,
  failureRecovery,
  otherFailureRecords: [
    "authoring: topic initially lacked section r02-partial-and-stop -> 'topic depth carries 部分完成' failed; fixed by adding the section to the R02 topic",
    "authoring: package-outside assertion expected all four sources; lookup returns only the matched topic's sources (R02 + two documents); assertion corrected",
    "mutation check: removing the subject check in synthetic-reference-endpoint.ts made 'subject mismatch denied' fail; restored, 3/3 pass again",
    "FIX R02/R03/R04: cold start ran both test files in parallel, each calling pack-minimal.mjs; one failed with OUTPUT_WRITE_FAILED / ENOENT (ensureCleanDir race). Reproduced from an empty build/, fixed with tests/b03-1c-01/ensure-package.ts (lock under build/b03-1c-01/); cold start now packs once",
    "FIX R02/R03: first run of the rewritten prior expected broker audit reasons 'binding_missing/expired/revoked'; the broker records status 'missing/expired/revoked' (resolution reason is binding_*). Expectations corrected, no production change",
    "FIX R02/R03: 'expired-approval' case initially expired the binding too (approve() used one expiry for both); broker denied before the handler. Case now keeps the binding active and expires only the approval record",
    "mutation check (FIX R02/R03): removing the target check, treating the binding alone as approval, or looking up missing before the purpose check each made the minimal prior test fail; restored",
  ],
  notProved: [
    // S02 (B2-FIX): "not implemented" was true only for the historical 07A batch. Since B1 the three
    // reference.* operations are implemented (registry 32/32) and B2 adds the handoff integration in
    // tests/b03-1c-02; what stays unverified is the real host behaviour, dialog and endpoint.
    "Qoder host behaviour for S03 (natural/explicit, normal/counter-example) and reference.*: at 07A the three operations were not implemented in that batch; since B1 they are implemented (32/32, B2 adds the candidate handoff integration), but real host behaviour, real dialog and real endpoint stay unverified",
    "real endpoint state, real MCP approval for reference.*, business applicability and computation equivalence",
  ],
};
writeFileSync(join(outDir, "self-test.json"), `${JSON.stringify(evidence, null, 2)}\n`);
writeFileSync(
  join(outDir, "self-test.md"),
  [
    "# B03-1C-01 · 07A 自测记录（build/ 已忽略）",
    "",
    `- Git HEAD：${gitHead}`,
    `- 候选：${build.sourceRevision}`,
    `- 包摘要（sharedContentDigest）：${build.sharedContentDigest}，共享文件 ${build.sharedFileCount}`,
    `- 来源：${build.references.sources.map((s) => `${s.sourceId}@${s.revision}`).join("，")}`,
    `- 检包：ok=${all.ok}，qoder ok=${all.qoder.ok}，filesChecked=${all.qoder.filesChecked}，links=${all.qoder.references?.stats.linksChecked}，ZIP entries=${all.crossPackage.zip?.entryCount}`,
    `- 本单测试：${ownTests.pass}/${ownTests.tests} 通过，exit ${ownTests.exitCode}`,
    ...ownTests.cases.map((c) => `  - ${c}`),
    "",
    "## 失败与恢复",
    "",
    `- 损坏副本（R02 修订漂移）：check:package ok=${failureRecovery.failedCheck.ok}，错误 ${failureRecovery.failedCheck.errors.join("; ") || "无"}`,
    `- 恢复后：ok=${failureRecovery.recoveredCheck.ok}（${failureRecovery.recovery}）`,
    ...failureRecovery.recoveredCheck.ok ? [] : ["- 恢复未通过，需人工复核"],
    ...evidence.otherFailureRecords.map((r) => `- ${r}`),
    "",
    "## 未验（NOT_PROVED）",
    "",
    ...evidence.notProved.map((n) => `- ${n}`),
    "",
  ].join("\n"),
);
console.log(JSON.stringify({ ok: all.ok && ownTests.fail === 0 && recovered.ok, sourceRevision: build.sourceRevision, sharedContentDigest: build.sharedContentDigest, ownTests: `${ownTests.pass}/${ownTests.tests}`, damagedCheck: failureRecovery.failedCheck, recoveredCheck: failureRecovery.recoveredCheck }, null, 1));
