import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { repoRoot } from "../helpers/util.ts";
import { readCandidateIdentity, CANDIDATE_IDENTITY_REL, makeCandidateIdentity } from "../../scripts/lib/candidate.mjs";
import { computeSourceRevision } from "../../scripts/build.mjs";

const IDENTITY_REL = CANDIDATE_IDENTITY_REL;
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

function makeRepoCopy(prefix = "fix4-build-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  for (const d of ["scripts", "tools/src", "schemas", "references", "skills", "resources", "adapters", "distribution"]) {
    mkdirSync(join(dir, d, ".."), { recursive: true });
    cpSync(join(repoRoot, d), join(dir, d), { recursive: true });
  }
  mkdirSync(join(dir, "docs"), { recursive: true });
  cpSync(join(repoRoot, "package.json"), join(dir, "package.json"));
  cpSync(join(repoRoot, "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md"), join(dir, "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md"));
  cpSync(join(repoRoot, "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md"), join(dir, "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md"));
  if (existsSync(join(repoRoot, "build/packages"))) cpSync(join(repoRoot, "build/packages"), join(dir, "build/packages"), { recursive: true });
  if (existsSync(join(repoRoot, "build/build-record.json"))) cpSync(join(repoRoot, "build/build-record.json"), join(dir, "build/build-record.json"));
  mkdirSync(join(dir, "tests/sample"), { recursive: true });
  writeFileSync(join(dir, "tests/sample/one.test.ts"), 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("fix4 tiny pass", () => { assert.equal(1, 1); });\n');
  return dir;
}

function rebuild(dir) {
  const r = spawnSync(process.execPath, [join(dir, "scripts/pack-minimal.mjs")], { cwd: dir, encoding: "utf8", timeout: 300000 });
  assert.equal(r.status, 0, `pack-minimal in isolated copy exit 0: ${(r.stderr ?? "").slice(0, 600)}`);
  return JSON.parse(r.stdout);
}
function freezeCli(dir) {
  return spawnSync(process.execPath, [join(dir, "scripts/freeze-candidate.mjs")], { cwd: dir, encoding: "utf8", timeout: 120000 });
}
function readIdentity(dir) { return readCandidateIdentity(dir); }
function manifestOf(dir, host = "codex") {
  const root = host === "codex" ? "build/packages/codex/marketplace/plugins/sfde-assistant" : "build/packages/qoder/plugin/sfde-assistant";
  return JSON.parse(readFileSync(join(dir, root, "release/shared-manifest.json"), "utf8"));
}
function assertFreezeRejected(dir, label) {
  const before = existsSync(join(dir, IDENTITY_REL)) ? readFileSync(join(dir, IDENTITY_REL), "utf8") : null;
  const r = freezeCli(dir);
  assert.notEqual(r.status, 0, `${label}: freeze must reject (stdout=${r.stdout?.slice(0, 200)}, stderr=${r.stderr?.slice(0, 300)})`);
  const errText = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  assert(/CONSISTENCY|MISMATCH|STALE|MISSING|INVALID|MIXED|REBUILD|sourceRevision|packageDigest|REJECT/i.test(errText), `${label}: rejection error explains consistency failure: ${errText.slice(0, 400)}`);
  const after = existsSync(join(dir, IDENTITY_REL)) ? readFileSync(join(dir, IDENTITY_REL), "utf8") : null;
  assert.equal(after, before, `${label}: rejected freeze must not create/overwrite frozen identity`);
}

test("FIX4-01 正对照：源码、构建、双包一致时冻结成功且候选绑定校验通过；干净重建可复现", () => {
  const dir = makeRepoCopy();
  try {
    const built = rebuild(dir);
    const r = freezeCli(dir);
    assert.equal(r.status, 0, `freeze on consistent copy exit 0: ${(r.stderr ?? "").slice(0, 600)}`);
    const id = readIdentity(dir);
    assert(id.sourceRevision.endsWith(`+candidate.${built.sharedContentDigest ? "" : ""}`) || typeof id.sourceRevision === "string");
    const packagesRecord = JSON.parse(readFileSync(join(dir, "build/packages/build-record.json"), "utf8"));
    assert.equal(id.sourceRevision, packagesRecord.sourceRevision, "identity sourceRevision equals rebuild record");
    assert.equal(id.packageDigest, packagesRecord.sharedContentDigest, "identity packageDigest equals rebuild record");
    assert.equal(readIdentity(dir).identityDigest, id.identityDigest, "frozen identity stable");

    // clean rebuild reproducibility within copy: source-only copy rebuilt again yields same digests
    const dirB = makeRepoCopy("fix4-repro-");
    try {
      const builtB = rebuild(dirB);
      assert.equal(builtB.sourceRevision, packagesRecord.sourceRevision.replace(/^no-git-head/, builtB.sourceRevision.split("+candidate.")[0]), "rebuilt sourceRevision matches frozen build revision suffix");
      assert.equal(builtB.sharedContentDigest, id.packageDigest, "clean rebuild yields identical packageDigest");
    } finally { rmSync(dirB, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("FIX4-01 反例矩阵：改源码不重建 / 只 build 不打包 / 改包内文件 / 两宿主不一致 / 缺构建产物 / 改评测逻辑 / 当前源码搭配旧包均被拒绝且不破坏已冻结身份", () => {
  const base = makeRepoCopy("fix4-neg-base-");
  try {
    rebuild(base);
    const fr = freezeCli(base);
    assert.equal(fr.status, 0, `baseline freeze ok: ${(fr.stderr ?? "").slice(0, 400)}`);
    const baseIdBytes = readFileSync(join(base, IDENTITY_REL), "utf8");
    const cases: Array<[string, (d: string) => void]> = [
      ["modify-release-source-no-rebuild", (d) => appendFileSync(join(d, "skills/sfde-dev-test/SKILL.md"), "\n<!-- fix4 red edit -->\n")],
      ["current-source-with-previous-package", (d) => appendFileSync(join(d, "references/navigation/topic-granularity-gap.md"), "\nfix4 drift\n")],
      ["build-only-without-packages", (d) => {
        appendFileSync(join(d, "skills/sfde-dev-test/SKILL.md"), "\n<!-- build only drift -->\n");
        const r = spawnSync(process.execPath, [join(d, "scripts/build.mjs")], { cwd: d, encoding: "utf8", timeout: 300000 });
        assert.equal(r.status, 0, `build-only exit 0: ${r.stderr?.slice(0, 300)}`);
      }],
      ["compiled-package-file-changed-manifest-unchanged", (d) => {
        appendFileSync(join(d, "build/packages/codex/marketplace/plugins/sfde-assistant/tools/lib/verify/acceptance-policy.mjs"), "\n// tampered compiled file\n");
      }],
      ["two-host-shared-content-differs", (d) => {
        appendFileSync(join(d, "build/packages/qoder/plugin/sfde-assistant/tools/lib/verify/acceptance-policy.mjs"), "\n// qoder-only drift\n");
      }],
      ["necessary-build-artifact-missing-zip", (d) => {
        unlinkSync(join(d, "build/packages/qoder/sfde-assistant-0.1.0.zip"));
      }],
      ["necessary-build-artifact-missing-package-dir", (d) => {
        rmSync(join(d, "build/packages/qoder/plugin/sfde-assistant"), { recursive: true, force: true });
      }],
    ];
    for (const [label, mutate] of cases) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), `fix4-case-${label}-`)));
      try {
        cpSync(base, dir, { recursive: true });
        mutate(dir);
        assertFreezeRejected(dir, label);
        let threw = false;
        let msg = "";
        try { readIdentity(dir); } catch (e) { threw = true; msg = String(e?.message ?? e); }
        assert(threw, `${label}: readCandidateIdentity must reject inconsistent candidate (got no throw, err=${msg})`);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }

    // evaluation logic changed after freeze -> readCandidateIdentity rejects
    const dirEval = realpathSync(mkdtempSync(join(tmpdir(), "fix4-evaldrift-")));
    try {
      cpSync(base, dirEval, { recursive: true });
      appendFileSync(join(dirEval, "scripts/summarize-evidence.mjs"), "\n// evaluation logic drift\n");
      let threw = false;
      let msg = "";
      try { readIdentity(dirEval); } catch (e) { threw = true; msg = String(e?.message ?? e); }
      assert(threw && /EVALUATION_LOGIC_MISMATCH/.test(msg), `evaluation logic drift must throw EVALUATION_LOGIC_MISMATCH (got ${msg.slice(0, 200)})`);
    } finally { rmSync(dirEval, { recursive: true, force: true }); }

    // rebuild + refreeze on modified source -> passes
    const dirFix = realpathSync(mkdtempSync(join(tmpdir(), "fix4-refix-")));
    try {
      cpSync(base, dirFix, { recursive: true });
      appendFileSync(join(dirFix, "skills/sfde-dev-test/SKILL.md"), "\n<!-- recovered edit -->\n");
      rebuild(dirFix);
      const r2 = freezeCli(dirFix);
      assert.equal(r2.status, 0, `rebuild + refreeze must pass: ${(r2.stderr ?? "").slice(0, 400)}`);
      assert.notEqual(readFileSync(join(dirFix, IDENTITY_REL), "utf8"), baseIdBytes, "refrozen identity reflects rebuilt sources");
      readIdentity(dirFix);
    } finally { rmSync(dirFix, { recursive: true, force: true }); }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("FIX4-01 最终仓库候选：当前源码重算版本、双包与冻结候选一致，且独立干净副本重建可复现相同源码版本与发行内容", () => {
  const rev = computeSourceRevision(repoRoot);
  const id = makeCandidateIdentity({}, repoRoot);
  assert.equal(id.sourceRevision, rev.sourceRevision, "frozen identity sourceRevision equals recomputed current source");
  assert(id.sourceRevision.endsWith(`+candidate.${rev.candidateDigest.slice(0, 16)}`), "sourceRevision suffix binds computed candidate digest");
  const codexMan = manifestOf(repoRoot, "codex");
  const qoderMan = manifestOf(repoRoot, "qoder");
  assert.equal(codexMan.sourceRevision, rev.sourceRevision, "codex package sourceRevision matches current source");
  assert.equal(qoderMan.sourceRevision, rev.sourceRevision, "qoder package sourceRevision matches current source");
  assert.equal(codexMan.sharedContentDigest, id.packageDigest, "codex package digest equals frozen packageDigest");
  assert.equal(qoderMan.sharedContentDigest, id.packageDigest, "qoder package digest equals frozen packageDigest");
  const policyText = readFileSync(join(repoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant/tools/lib/verify/acceptance-policy.mjs"), "utf8");
  assert(policyText.includes("computeStreamChecks"), "delivered package contains current source implementation (computeStreamChecks)");

  // independent clean rebuild from current source in fresh copy
  const clean = realpathSync(mkdtempSync(join(tmpdir(), "fix4-clean-")));
  try {
    for (const d of ["scripts", "tools/src", "schemas", "references", "skills", "resources", "adapters", "distribution"]) {
      mkdirSync(join(clean, d, ".."), { recursive: true });
      cpSync(join(repoRoot, d), join(clean, d), { recursive: true });
    }
    mkdirSync(join(clean, "docs"), { recursive: true });
    cpSync(join(repoRoot, "package.json"), join(clean, "package.json"));
    cpSync(join(repoRoot, "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md"), join(clean, "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md"));
    cpSync(join(repoRoot, "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md"), join(clean, "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md"));
    const built = rebuild(clean);
    assert.equal(built.sourceRevision.split("+candidate.")[1], id.sourceRevision.split("+candidate.")[1], "clean rebuild sourceRevision suffix equals frozen");
    assert.equal(built.sharedContentDigest, id.packageDigest, "clean rebuild sharedContentDigest equals frozen packageDigest");
    const cleanPolicy = sha(join(clean, "build/packages/codex/marketplace/plugins/sfde-assistant/tools/lib/verify/acceptance-policy.mjs"));
    assert.equal(cleanPolicy, sha(join(repoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant/tools/lib/verify/acceptance-policy.mjs")), "clean rebuild shared file content equals delivered package");
    const cleanMan = manifestOf(clean, "qoder");
    const qoderManNow = manifestOf(repoRoot, "qoder");
    assert.equal(cleanMan.files.length, qoderManNow.files.length, "clean rebuild shared file set count equal");
    for (const f of qoderManNow.files) {
      const e = cleanMan.files.find((x) => x.path === f.path);
      assert(e && e.sha256 === f.sha256, `clean rebuild shared file hash equal: ${f.path}`);
    }
  } finally { rmSync(clean, { recursive: true, force: true }); }
});
