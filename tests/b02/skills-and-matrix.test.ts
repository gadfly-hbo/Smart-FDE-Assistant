import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { validateSkillsInPaths } from "../../tools/src/references/skills.ts";
import { createDefaultRegistry } from "../../tools/src/operations/c04-ops.ts";
import { computeIdentityDigest } from "../../scripts/lib/candidate.mjs";
import { repoRoot } from "../helpers/b02-harness.ts";

test("SFDE-06/SFDE-12A Skills: S01/S02/S10 pass skill authoring spec and do not hardcode public case answers", () => {
  const files = ["skills/sfde-workspace/SKILL.md", "skills/sfde-requirements/SKILL.md", "skills/sfde/SKILL.md"].map((f) => resolve(repoRoot, f));
  const res = validateSkillsInPaths(files, { existingNames: new Set(["sfde-dev-test"]), packageRoot: repoRoot });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.results.length, 3);
  for (const r of res.results) {
    assert.equal(r.valid, true, `${r.name}: ${JSON.stringify(r.errors)}`);
    assert.equal(r.sectionsFound.length >= 10, true);
  }
  const s02 = readFileSync(join(repoRoot, "skills/sfde-requirements/SKILL.md"), "utf8");
  for (const forbidden of ["戊", "1100%", "甲、乙", "四月来过", "十一月未回"]) {
    assert.equal(s02.includes(forbidden), false, `S02 must not hardcode public case answer/person marker: ${forbidden}`);
  }
  const s01 = readFileSync(join(repoRoot, "skills/sfde/SKILL.md"), "utf8");
  assert.equal(/步骤\s*1[\s\S]*步骤\s*10/.test(s01), false, "no fixed ten-step workflow in S01");
  assert.equal(s01.includes("关键词"), true, "S01 explicitly states no keyword routing boundary");
  const s10 = readFileSync(join(repoRoot, "skills/sfde-workspace/SKILL.md"), "utf8");
  assert.equal(s10.includes("SCOPE_DENIED"), true, "S10 documents binding fail-closed boundary");
  assert.equal(s10.includes("handoff prepare"), true);
});

test("B02 public Qoder acceptance matrix prepared with >=4 independent public sessions per Skill and honest NOT_PROVED plan", () => {
  const matrix = JSON.parse(readFileSync(join(repoRoot, "evals/b02/public/acceptance-matrix.json"), "utf8"));
  assert.equal(matrix.status, "PREPARED_NOT_EXECUTED");
  assert.deepEqual(matrix.hostScope, ["qoder"]);
  assert.equal(matrix.codex.status, "OUT_OF_SCOPE");
  assert.equal(matrix.skills.length, 3);
  for (const s of matrix.skills) {
    assert.equal(s.publicSessions.length >= 4, true, `${s.skill} needs >=4 public sessions`);
    const natural = s.publicSessions.filter((x: any) => x.entryMode === "natural").map((x: any) => x.kind);
    const explicit = s.publicSessions.filter((x: any) => x.entryMode === "explicit").map((x: any) => x.kind);
    assert.ok(natural.includes("normal") && natural.includes("counterexample"), `${s.skill} natural normal+counterexample`);
    assert.ok(explicit.includes("normal") && explicit.includes("counterexample"), `${s.skill} explicit normal+counterexample`);
    assert.ok(s.publicSessions.some((x: any) => x.kind === "recovery"), `${s.skill} recovery path`);
    for (const sess of s.publicSessions) {
      assert.equal(sess.executionStatus, "PLANNED");
      assert.equal(sess.status, "NOT_PROVED");
      for (const ref of sess.inputRefs) {
        const file = ref.split("#")[0];
        assert.equal(existsSync(join(repoRoot, file)), true, `input ref exists ${file}`);
      }
    }
  }
  const s02cases = JSON.parse(readFileSync(join(repoRoot, "evals/b02/public/s02-cases.json"), "utf8"));
  assert.equal(s02cases.cases.length, 6);
  for (const id of ["case-1", "case-2", "case-3", "case-4", "case-5", "case-6"]) assert.ok(s02cases.cases.some((c: any) => c.id === id));
  const routing = JSON.parse(readFileSync(join(repoRoot, "evals/b02/public/s12a-routing-cases.json"), "utf8"));
  assert.equal(routing.cases.length, 4);
  const allowlist = JSON.parse(readFileSync(join(repoRoot, "distribution/allowlist.json"), "utf8"));
  assert.equal(JSON.stringify(allowlist).includes("b02-stubs"), false, "test substitutes must never be in distribution allowlist");
  assert.equal(JSON.stringify(allowlist).includes("evals/b02"), false, "public expectations not shipped in plugin package");
});

test("SFDE-B02 registry declarations and frozen B02 candidate identity remain self-consistent", () => {
  const reg = createDefaultRegistry(repoRoot);
  const ops = reg.list();
  assert.equal(ops.length, 32, "32 declared C04 operations");
  const implemented = ops.filter((o) => o.status === "implemented");
  const unimplemented = ops.filter((o) => o.status !== "implemented");
  // B03-1C-02-A: reference.inspect implemented behind a dedicated trusted approval.
  // B03-1C-02-B1: reference.check / reference.verify join it (same approval model, own exact actions); nothing remains declared-only.
  assert.equal(implemented.length, 32, "32 implemented operations after B03-1C-02-B1");
  assert.deepEqual(unimplemented.map((o) => o.name).sort(), [], "no C04 operation remains unimplemented after B1");
  for (const name of ["reference.inspect", "reference.check", "reference.verify"]) {
    const op = reg.getByName(name)!;
    assert.equal(op.status, "implemented", `${name} implemented`);
    assert.equal(op.requiresBinding, true, `${name} requiresBinding`);
  }
  const noBinding = new Set(["plugin.doctor", "verify.schema", "verify.dataset", "verify.compare", "verify.regression", "build.list", "build.inspect"]);
  for (const op of implemented) {
    assert.equal(op.requiresBinding, !noBinding.has(op.name), `${op.name} requiresBinding declaration matches C04 binding boundary`);
  }
  const identity = JSON.parse(readFileSync(join(repoRoot, "evals/b02/candidate-identity.json"), "utf8"));
  assert.equal(identity.task, "SFDE-B02");
  assert.equal(identity.schemaVersion, 1);
  assert.equal(identity.identityDigest, computeIdentityDigest(identity), "frozen identityDigest matches content");
  assert.equal(identity.sourceRevision.startsWith("98b9448ef13bd32f836a84d126b6a5223c693ff8+candidate."), true, "B02 baseline is B01 P06 commit");
  assert.equal(identity.evaluationLogicDigest, identity.evaluationLogic.digest);
  assert.equal(identity.evaluationLogic.fileCount, Object.keys(identity.evaluationLogic.files).length);
  for (const f of ["tests/b02/workspace-core.test.ts", "tests/b02/workspace-backup.test.ts", "tests/b02/relations.test.ts", "tests/b02/handoff.test.ts", "tests/b02/build-10a.test.ts", "tests/b02/skills-and-matrix.test.ts", "tests/b02/cross-spec.test.ts"]) {
    assert.equal(identity.expectedTestFiles.includes(f), true, `frozen manifest includes ${f}`);
  }
  assert.match(identity.qoderZipSha256, /^[0-9a-f]{64}$/);
  assert.equal(identity.sharedFileCount > 0, true);
});
