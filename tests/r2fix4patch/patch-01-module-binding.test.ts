import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../helpers/util.ts";
import { createHarness } from "../r2fix2/helpers.ts";
import { resolveVerifiedExecutedModule, verifyExecutedModuleBinding, readCandidateIdentity, makeCandidateIdentity, CANDIDATE_IDENTITY_REL } from "../../scripts/lib/candidate.mjs";

const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const STREAM_REL = "tools/lib/verify/stream.mjs";
const CODEX_PKG = "build/packages/codex/marketplace/plugins/sfde-assistant";
const QODER_PKG = "build/packages/qoder/plugin/sfde-assistant";

function copyIfExists(src: string, dst: string) {
  if (!existsSync(src)) return;
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true });
}

async function makePatchCopy(prefix = "patch-copy-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  for (const d of ["scripts", "tools/src", "schemas", "references", "skills", "resources", "adapters", "distribution", "docs", "tests", "build/packages", "dist"]) {
    const dst = join(dir, d);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(join(repoRoot, d), dst, { recursive: true });
  }
  cpSync(join(repoRoot, "package.json"), join(dir, "package.json"));
  if (existsSync(join(repoRoot, "build/build-record.json"))) {
    mkdirSync(join(dir, "build"), { recursive: true });
    cpSync(join(repoRoot, "build/build-record.json"), join(dir, "build/build-record.json"));
  }
  if (existsSync(join(repoRoot, ".git"))) cpSync(join(repoRoot, ".git"), join(dir, ".git"), { recursive: true });
  for (const rel of ["evals/r1/batch-expectations.json", "evals/r1/sfde02-behavior-expectations.json", "evals/b01/batch1-expectations.json"]) {
    copyIfExists(join(repoRoot, rel), join(dir, rel));
  }
  if (existsSync(join(repoRoot, "evals/b01/fixtures"))) cpSync(join(repoRoot, "evals/b01/fixtures"), join(dir, "evals/b01/fixtures"), { recursive: true });
  for (const r of ["r2-a-fix", "r2-a-fix2", "r2-a-fix3", "r2-a-fix4", "r2-a-fix4-patch", "r2-a-fix4-patch-p06"]) {
    const src = join(repoRoot, "evals", r);
    if (!existsSync(src)) continue;
    mkdirSync(join(dir, "evals", r), { recursive: true });
    for (const f of readdirSync(src)) if (f.endsWith(".json")) cpSync(join(src, f), join(dir, "evals", r, f));
  }
  const candMod = await import(pathToFileURL(join(dir, "scripts/lib/candidate.mjs")).href);
  const id = candMod.makeCandidateIdentity({ task: "PATCH-TEST", stage: "PATCH-TEST", evaluationVersion: "patch-test", testMatrixVersion: "patch-test" }, dir);
  mkdirSync(dirname(join(dir, candMod.CANDIDATE_IDENTITY_REL)), { recursive: true });
  writeFileSync(join(dir, candMod.CANDIDATE_IDENTITY_REL), JSON.stringify(id, null, 2) + "\n");
  return { dir, identity: id, idRel: candMod.CANDIDATE_IDENTITY_REL as string, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function runEvalStream(dir: string, outRel: string) {
  const r = spawnSync(process.execPath, [join(dir, "scripts/eval-stream.mjs"), "--out-dir", outRel], { cwd: dir, encoding: "utf8", timeout: 180000 });
  let measurements: any = null;
  try { measurements = JSON.parse(readFileSync(join(dir, outRel, "measurements.json"), "utf8")); } catch {}
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", measurements };
}

test("PATCH-01 P01/P02/P03/P09：正式长流主进程与异常子进程使用已验证发行包模块；dist 被修改或删除不影响测量且证据绑定正确模块", async () => {
  const copy = await makePatchCopy("patch-p01-");
  try {
    const pkgStreamAbs = join(copy.dir, CODEX_PKG, STREAM_REL);
    const pkgStreamSha = sha(pkgStreamAbs);
    const base = runEvalStream(copy.dir, "evals/patch-test/stream-base");
    assert.equal(base.status, 0, `P01 baseline eval-stream exit 0: ${base.stderr.slice(0, 400)}`);
    assert(base.measurements, "P01 measurements.json written");
    const em = base.measurements.executedModule;
    assert(em && typeof em === "object", "P01 executedModule recorded");
    assert.equal(em.sharedPath, STREAM_REL, "P01 executedModule.sharedPath");
    assert.equal(em.path, `${CODEX_PKG}/${STREAM_REL}`, "P01 executedModule.path is verified package module, not dist/tools/src");
    assert.equal(em.sha256, pkgStreamSha, "P01 executedModule.sha256 equals package module content sha");
    assert.equal(em.child.sharedPath, em.sharedPath, "P09 child sharedPath equals main");
    assert.equal(em.child.sha256, em.sha256, "P09 child sha equals main");
    assert.equal(em.child.path, em.path, "P09 child path equals main");
    assert.equal(em.child.helper, "tests/helpers/stream-child.ts", "P09 child helper recorded");
    assert.equal(em.sourceRevision, base.measurements.sourceRevision, "P01 binding sourceRevision matches evidence stamp");
    assert.equal(em.packageDigest, base.measurements.packageDigest, "P01 binding packageDigest matches evidence stamp");
    assert.equal(em.candidateIdentityDigest, base.measurements.candidateIdentityDigest, "P01 binding candidateIdentityDigest matches evidence stamp");
    const baseN1000 = base.measurements.scenarios.find((s: any) => s.kind === "scale" && s.n === 1000).totalBytesWritten;

    // P02: modify dist/tools/lib/verify/stream.mjs (inject sentinel import + event field). Formal entry must NOT load it.
    const distStreamAbs = join(copy.dir, "dist/tools/lib/verify/stream.mjs");
    const originalDist = readFileSync(distStreamAbs, "utf8");
    const sentinelPath = join(copy.dir, "dist-loaded.sentinel");
    const needle = "JSON.stringify({ seq: nextSeq, type, ts: this.now(), payload })";
    assert(originalDist.includes(needle), "dist stream.mjs contains event serialization needle");
    const mutatedDist =
      `import { writeFileSync as __patchSentinelWrite } from "node:fs";\n__patchSentinelWrite(${JSON.stringify(sentinelPath)}, "1");\n` +
      originalDist.replace(needle, "JSON.stringify({ seq: nextSeq, type, ts: this.now(), payload, patchSynthetic: 1 })");
    writeFileSync(distStreamAbs, mutatedDist, "utf8");
    const mutatedDistSha = sha(distStreamAbs);
    assert.notEqual(mutatedDistSha, pkgStreamSha, "dist mutated sha differs from package module sha");
    const mut = runEvalStream(copy.dir, "evals/patch-test/stream-dist-mut");
    assert.equal(mut.status, 0, `P02 eval-stream with mutated dist exit 0 (uses verified package module): ${mut.stderr.slice(0, 400)}`);
    assert.equal(existsSync(sentinelPath), false, "P02 mutated dist module was never imported (no sentinel)");
    const mutN1000 = mut.measurements.scenarios.find((s: any) => s.kind === "scale" && s.n === 1000).totalBytesWritten;
    assert.equal(mutN1000, baseN1000, "P02 measurement bytes identical to baseline; mutated dist did not affect execution");
    assert.equal(mut.measurements.executedModule.sha256, pkgStreamSha, "P02 executedModule binds verified package module sha");
    assert.notEqual(mut.measurements.executedModule.sha256, mutatedDistSha, "P02 executedModule does not bind mutated dist sha");
    const mutCrash = mut.measurements.scenarios.find((s: any) => s.kind === "abnormal_exit");
    assert.equal(mutCrash.completedEventsRecovered, 30, "P09 crash child recovered complete events using verified module");
    assert.equal(mutCrash.tornTailDetected, true, "P09 crash child torn tail detected");

    // P03: delete dist stream.mjs entirely -> formal entry still works via verified package module (no false binding)
    unlinkSync(distStreamAbs);
    const del = runEvalStream(copy.dir, "evals/patch-test/stream-dist-del");
    assert.equal(del.status, 0, `P03 eval-stream with deleted dist module exit 0: ${del.stderr.slice(0, 400)}`);
    assert(del.measurements, "P03 measurements written");
    assert.equal(del.measurements.executedModule.path, `${CODEX_PKG}/${STREAM_REL}`, "P03 binding still verified package module");
    assert.equal(del.measurements.executedModule.sha256, pkgStreamSha, "P03 binding sha correct");
    const delN1000 = del.measurements.scenarios.find((s: any) => s.kind === "scale" && s.n === 1000).totalBytesWritten;
    assert.equal(delN1000, baseN1000, "P03 measurement identical to baseline");
  } finally { copy.cleanup(); }
});

test("PATCH-01 P04/P05：修改正式发行包模块、发行源码或参与测量的子进程辅助模块均被拒绝，不产生错误绑定证据", async () => {
  // P04 modify package stream module (formal execution source)
  {
    const copy = await makePatchCopy("patch-p04-");
    try {
      appendFileSync(join(copy.dir, CODEX_PKG, STREAM_REL), "\n// tampered package stream module\n");
      const r = runEvalStream(copy.dir, "evals/patch-test/stream-p04");
      assert.notEqual(r.status, 0, "P04 eval-stream must reject modified package module");
      assert(/PACKAGE_FILE_MODIFIED|BUILD_CONSISTENCY_FAILED/.test(r.stderr + r.stdout), `P04 rejection reason exposed: ${(r.stderr + r.stdout).slice(0, 400)}`);
      assert.equal(r.measurements, null, "P04 no measurements produced from inconsistent package module");
      let threw = "";
      try { readCandidateIdentity(copy.dir); } catch (e) { threw = String((e as Error).message); }
      assert(/BUILD_CONSISTENCY_FAILED/.test(threw), `P04 readCandidateIdentity rejects: ${threw.slice(0, 200)}`);
    } finally { copy.cleanup(); }
  }
  // P05a modify stream source TS
  {
    const copy = await makePatchCopy("patch-p05a-");
    try {
      appendFileSync(join(copy.dir, "tools/src/verify/stream.ts"), "\n// tampered source stream\n");
      const r = runEvalStream(copy.dir, "evals/patch-test/stream-p05a");
      assert.notEqual(r.status, 0, "P05a eval-stream rejects modified source");
      assert(/BUILD_CONSISTENCY_FAILED|EVALUATION_LOGIC_MISMATCH|PACKAGE_SOURCE|BUILD_SOURCE_MISMATCH/.test(r.stderr + r.stdout), `P05a rejection reason: ${(r.stderr + r.stdout).slice(0, 300)}`);
      assert.equal(r.measurements, null, "P05a no measurements");
    } finally { copy.cleanup(); }
  }
  // P05b modify child helper module participating in measurement
  {
    const copy = await makePatchCopy("patch-p05b-");
    try {
      appendFileSync(join(copy.dir, "tests/helpers/stream-child.ts"), "\n// tampered child helper\n");
      const r = runEvalStream(copy.dir, "evals/patch-test/stream-p05b");
      assert.notEqual(r.status, 0, "P05b eval-stream rejects modified child helper");
      assert(/EVALUATION_LOGIC_MISMATCH/.test(r.stderr + r.stdout), `P05b rejection reason: ${(r.stderr + r.stdout).slice(0, 300)}`);
      assert.equal(r.measurements, null, "P05b no measurements");
    } finally { copy.cleanup(); }
  }
  // child itself refuses mismatched module sha
  {
    const copy = await makePatchCopy("patch-child-");
    try {
      const outPath = join(copy.dir, "child-events.jsonl");
      const summaryPath = join(copy.dir, "child-events.summary.json");
      const bad = spawnSync(process.execPath, [join(copy.dir, "tests/helpers/stream-child.ts"), outPath, summaryPath, "killAfter", "10", "5"], {
        cwd: copy.dir, encoding: "utf8", timeout: 15000,
        env: { ...process.env, SFDE_STREAM_MODULE_PATH: join(copy.dir, CODEX_PKG, STREAM_REL), SFDE_STREAM_MODULE_SHA256: "0".repeat(64) },
      });
      assert.notEqual(bad.status, 0, "child helper rejects wrong module sha");
      assert(/STREAM_CHILD_MODULE_SHA_MISMATCH/.test(bad.stderr + bad.stdout), "child sha mismatch reason exposed");
    } finally { copy.cleanup(); }
  }
});

test("PATCH-01 P06/P07/P08：证据携带错误模块摘要/来源或缺少绑定均不得 PASS；正确文件恢复后旧错误来源证据仍 FAIL；正常构建重测 PASS", async () => {
  const h = await createHarness();
  try {
    const base = h.runCase("patch-binding-baseline");
    assert.equal(base.summary?.deterministicVerdict, "PASS", `baseline det PASS: ${JSON.stringify(base.summary?.lowerEvidenceChecks?.stream)}`);

    const wrongSha = "f".repeat(64);
    const failCases: Array<[string, (ctx: any) => void]> = [
      ["main-sha-mismatch", (ctx) => { ctx.stream.executedModule.sha256 = wrongSha; }],
      ["main-and-child-sha-wrong-simulated-wrong-module-evidence", (ctx) => { ctx.stream.executedModule.sha256 = wrongSha; ctx.stream.executedModule.child.sha256 = wrongSha; }],
      ["child-sha-mismatch", (ctx) => { ctx.stream.executedModule.child.sha256 = "e".repeat(64); }],
      ["packageDigest-mismatch", (ctx) => { ctx.stream.executedModule.packageDigest = "0".repeat(64); }],
      ["sourceRevision-mismatch", (ctx) => { ctx.stream.executedModule.sourceRevision = "53f7f1a4a4cb0b6dee0e4021e00c35f305c503af+candidate.0000000000000000"; }],
      ["path-points-to-dist", (ctx) => { ctx.stream.executedModule.path = "dist/tools/lib/verify/stream.mjs"; ctx.stream.executedModule.child.path = "dist/tools/lib/verify/stream.mjs"; }],
    ];
    for (const [label, mutate] of failCases) {
      const r = h.runCase(`patch-binding-${label}`, mutate);
      assert.equal(r.summary?.deterministicVerdict, "FAIL", `${label}: det FAIL (got ${r.summary?.deterministicVerdict}, stream=${JSON.stringify(r.summary?.lowerEvidenceChecks?.stream?.verdict)})`);
      assert.equal(r.summary?.lowerEvidenceChecks?.stream?.executedModuleBinding?.status, "FAIL", `${label}: executedModuleBinding status FAIL`);
      assert.notEqual(r.exitCode, 0, `${label}: summarize CLI exit non-zero`);
    }

    const missing = h.runCase("patch-binding-missing", (ctx) => { delete ctx.stream.executedModule; });
    assert.notEqual(missing.summary?.deterministicVerdict, "PASS", "missing executedModule binding must not PASS");
    assert.equal(missing.summary?.deterministicVerdict, "NOT_PROVED", "missing binding NOT_PROVED");

    const childMissing = h.runCase("patch-binding-child-missing", (ctx) => { delete ctx.stream.executedModule.child; });
    assert.notEqual(childMissing.summary?.deterministicVerdict, "PASS", "missing child binding must not PASS");

    // P08: normal fresh measurement after clean template still PASS (covered by baseline); also verify direct verifier on repo-style binding object
    const r2 = h.runCase("patch-binding-recheck-pass", () => {});
    assert.equal(r2.summary?.deterministicVerdict, "PASS", "fresh normal run PASS");
  } finally { h.cleanup(); }
});

test("PATCH-01 模块解析与绑定校验单元：按当前候选解析验证发行模块并拒绝错误摘要/缺失绑定", () => {
  const repoIdentity = makeCandidateIdentity({}, repoRoot);
  const resolved = resolveVerifiedExecutedModule(repoRoot, repoIdentity, STREAM_REL, "codex");
  const expectedSha = sha(join(repoRoot, CODEX_PKG, STREAM_REL));
  assert.equal(resolved.binding.sha256, expectedSha, "resolved binding sha equals package module actual sha");
  assert.equal(resolved.binding.path, `${CODEX_PKG}/${STREAM_REL}`, "resolved binding path");
  const childBinding = { ...resolved.binding, helper: "tests/helpers/stream-child.ts" };
  const okBinding = { ...resolved.binding, child: childBinding };
  assert.equal(verifyExecutedModuleBinding(repoRoot, repoIdentity, okBinding).status, "PASS", "valid binding PASS");
  assert.equal(verifyExecutedModuleBinding(repoRoot, repoIdentity, { ...okBinding, sha256: "b".repeat(64), child: { ...childBinding, sha256: "b".repeat(64) } }).status, "FAIL", "wrong sha FAIL");
  assert.equal(verifyExecutedModuleBinding(repoRoot, repoIdentity, undefined).status, "NOT_PROVED", "missing binding NOT_PROVED");
  assert.equal(verifyExecutedModuleBinding(repoRoot, repoIdentity, { ...okBinding, child: { ...childBinding, sha256: "c".repeat(64) } }).status, "FAIL", "child sha mismatch FAIL");
});

function realModuleFields(sharedPath: string, host: "codex" | "qoder" = "codex") {
  const pkgRel = host === "qoder" ? QODER_PKG : CODEX_PKG;
  return {
    sharedPath,
    host,
    packageRootRelative: pkgRel,
    path: `${pkgRel}/${sharedPath}`,
    sha256: sha(join(repoRoot, pkgRel, sharedPath)),
  };
}

test("PATCH-01 P06-A~I：长流权威期望模块独立确定，同包其他合法模块/主子单侧错误/摘要错误/来源宿主错误均 FAIL，缺绑定 NOT_PROVED，正常重复通过", async () => {
  const compareMod = realModuleFields("tools/lib/verify/compare.mjs");
  const otherMod = realModuleFields("tools/lib/verify/regression.mjs");
  assert.notEqual(compareMod.sha256, otherMod.sha256, "compare/regression are distinct real modules");
  const streamMod = realModuleFields("tools/lib/verify/stream.mjs");
  const qoderStreamMod = realModuleFields("tools/lib/verify/stream.mjs", "qoder");
  const h = await createHarness();
  try {
    // P06-A: correct stream.mjs binding -> PASS
    const a = h.runCase("p06-a-correct-stream");
    assert.equal(a.summary?.deterministicVerdict, "PASS", `P06-A det PASS: ${JSON.stringify(a.summary?.lowerEvidenceChecks?.stream)}`);
    assert.equal(a.summary?.lowerEvidenceChecks?.stream?.executedModuleBinding?.status, "PASS", "P06-A binding PASS");
    assert.equal(a.exitCode, 0, "P06-A exit 0");

    const failCases: Array<[string, (ctx: any) => void]> = [
      ["P06-B both main+child replaced by real compare.mjs", (ctx) => {
        Object.assign(ctx.stream.executedModule, compareMod);
        Object.assign(ctx.stream.executedModule.child, compareMod);
      }],
      ["P06-C both replaced by another valid non-stream shared module", (ctx) => {
        Object.assign(ctx.stream.executedModule, otherMod);
        Object.assign(ctx.stream.executedModule.child, otherMod);
      }],
      ["P06-D only main process module source wrong", (ctx) => {
        Object.assign(ctx.stream.executedModule, compareMod);
      }],
      ["P06-E only child process module source wrong", (ctx) => {
        Object.assign(ctx.stream.executedModule.child, compareMod);
      }],
      ["P06-F correct stream path but wrong file sha256", (ctx) => {
        ctx.stream.executedModule.sha256 = "1".repeat(64);
        ctx.stream.executedModule.child.sha256 = "1".repeat(64);
      }],
      ["P06-source-rule qoder host/package root contrary to formal entry rule", (ctx) => {
        Object.assign(ctx.stream.executedModule, qoderStreamMod);
        Object.assign(ctx.stream.executedModule.child, qoderStreamMod);
      }],
      ["P06-H files correct but old wrong-source evidence still rejected", (ctx) => {
        Object.assign(ctx.stream.executedModule, compareMod);
        Object.assign(ctx.stream.executedModule.child, compareMod);
      }],
    ];
    for (const [label, mutate] of failCases) {
      const r = h.runCase(`p06-fail-${label.replace(/[^a-zA-Z0-9]+/g, "-").slice(0, 48)}`, mutate);
      assert.equal(r.summary?.deterministicVerdict, "FAIL", `${label}: det FAIL (got ${r.summary?.deterministicVerdict})`);
      assert.equal(r.summary?.lowerEvidenceChecks?.stream?.verdict, "FAIL", `${label}: stream verdict FAIL (got ${r.summary?.lowerEvidenceChecks?.stream?.verdict})`);
      assert.equal(r.summary?.lowerEvidenceChecks?.stream?.executedModuleBinding?.status, "FAIL", `${label}: binding status FAIL`);
      assert.notEqual(r.exitCode, 0, `${label}: CLI exit non-zero`);
    }

    // P06-G: missing binding -> NOT_PROVED
    const g = h.runCase("p06-g-missing-binding", (ctx) => { delete ctx.stream.executedModule; });
    assert.equal(g.summary?.deterministicVerdict, "NOT_PROVED", "P06-G det NOT_PROVED");
    assert.equal(g.summary?.lowerEvidenceChecks?.stream?.executedModuleBinding?.status, "NOT_PROVED", "P06-G binding NOT_PROVED");
    assert.notEqual(g.summary?.verdict, "PASS", "P06-G overall not PASS");

    // P06-I: normal fresh measurement evidence -> PASS again
    const i = h.runCase("p06-i-fresh-normal");
    assert.equal(i.summary?.deterministicVerdict, "PASS", "P06-I det PASS");
    assert.equal(i.exitCode, 0, "P06-I exit 0");
  } finally { h.cleanup(); }

  // unit: authoritative expected module & source rule
  const repoIdentity = makeCandidateIdentity({}, repoRoot);
  const baseBinding = { ...streamMod, ...{ sourceRevision: repoIdentity.sourceRevision, packageDigest: repoIdentity.packageDigest, candidateIdentityDigest: repoIdentity.identityDigest, evaluationLogicDigest: repoIdentity.evaluationLogicDigest } };
  const withChild = (b: any) => ({ ...b, child: { ...b, helper: "tests/helpers/stream-child.ts" } });
  assert.equal(verifyExecutedModuleBinding(repoRoot, repoIdentity, withChild(baseBinding)).status, "PASS", "unit: correct stream binding PASS");
  const cmp = verifyExecutedModuleBinding(repoRoot, repoIdentity, withChild({ ...baseBinding, ...compareMod }));
  assert.equal(cmp.status, "FAIL", "unit: compare.mjs binding FAIL");
  assert(cmp.issues.some((i: any) => i.code === "STREAM_EXECUTED_MODULE_UNEXPECTED_SHARED_PATH"), `unit: unexpected sharedPath code present: ${JSON.stringify(cmp.issues)}`);
  const qd = verifyExecutedModuleBinding(repoRoot, repoIdentity, withChild({ ...baseBinding, ...qoderStreamMod }));
  assert.equal(qd.status, "FAIL", "unit: qoder host binding contradicts formal codex source rule -> FAIL");
  const wrongCid = verifyExecutedModuleBinding(repoRoot, repoIdentity, withChild({ ...baseBinding, candidateIdentityDigest: "9".repeat(64) }));
  assert.equal(wrongCid.status, "FAIL", "unit: wrong candidateIdentityDigest -> FAIL");
});
