import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeTmp, makeTestRunnerProject, repoRoot } from "./helpers.ts";

const SUITE_FILES = {
  "tests/sample/basic.test.ts": [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'test("fix3 reporter alpha", () => { assert.equal(2 + 2, 4); });',
    'test("fix3 reporter beta", () => { assert.equal("ab".length, 2); });',
  ].join("\n"),
};

function makeVictim(dir: string, name: string, content: string, mode = 0o640) {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, content);
  chmodSync(p, mode);
  return { path: p, content, mode };
}

function assertVictimUnchanged(v: { path: string; content: string; mode: number }, label: string) {
  assert.equal(readFileSync(v.path, "utf8"), v.content, `${label}: external victim content unchanged`);
  assert.equal(statSync(v.path).mode & 0o777, v.mode, `${label}: external victim mode unchanged`);
}

test("FIX3-04 正常双 Reporter：生成完整 TAP 与逐项事件且通过安全边界评估", async () => {
  const p = await makeTestRunnerProject(SUITE_FILES);
  try {
    const r = p.run("evals/runs/fix3-t/tests", "normal-run");
    assert.equal(r.status, 0, `run-tests-r1 normal exit 0: ${r.stderr}`);
    assert(r.tap && (r.tap.match(/^ok \d+ - /gm) ?? []).length === 2, "TAP has 2 ok records");
    assert.equal(r.meta.executedTests.length, 2, "executedTests has 2 entries");
    assert(r.meta.executedTests.every((t: any) => t.ok === true && t.skip === false && t.todo === false), "all executedTests pass states");
    assert.equal(r.meta.eventStreamComplete, true);
    assert.equal(r.meta.tapSha256.length, 64);
  } finally { p.cleanup(); }
});

test("FIX3-04 验收矩阵：TAP/事件目标硬链接、双硬链接、符号链接与悬空链接均不越界改写外部对照文件", async () => {
  for (const kind of ["tap-hardlink", "events-hardlink", "both-hardlink", "tap-symlink", "events-symlink", "dangling-both"]) {
    const p = await makeTestRunnerProject(SUITE_FILES);
    const outside = makeTmp("fix3-g4-outside-");
    try {
      const outDir = join(p.proj, "evals/runs/fix3-t/tests");
      const histDir = join(outDir, "history");
      mkdirSync(histDir, { recursive: true });
      const runId = `run-${kind}`;
      const vTap = makeVictim(outside, `${kind}-victim-tap.txt`, `OUTSIDE_TAP_ORIGINAL_${kind}\n`);
      const vEv = makeVictim(outside, `${kind}-victim-events.txt`, `OUTSIDE_EVENTS_ORIGINAL_${kind}\n`, 0o600);
      const tapDest = join(histDir, `.tap-${runId}.tap`);
      const evDest = join(histDir, `.events-${runId}.ndjson`);
      if (kind === "tap-hardlink" || kind === "both-hardlink") linkSync(vTap.path, tapDest);
      if (kind === "events-hardlink" || kind === "both-hardlink") linkSync(vEv.path, evDest);
      if (kind === "tap-symlink") symlinkSync(vTap.path, tapDest);
      if (kind === "events-symlink") symlinkSync(vEv.path, evDest);
      if (kind === "dangling-both") {
        symlinkSync(join(outside, "dangling-tap-never-create"), tapDest);
        symlinkSync(join(outside, "dangling-events-never-create"), evDest);
      }
      const r = p.run("evals/runs/fix3-t/tests", runId);
      assertVictimUnchanged(vTap, `${kind} victimTap`);
      assertVictimUnchanged(vEv, `${kind} victimEv`);
      assert.equal(existsSync(join(outside, "dangling-tap-never-create")), false, `${kind} dangling tap outside target not created`);
      assert.equal(existsSync(join(outside, "dangling-events-never-create")), false, `${kind} dangling events outside target not created`);
      if (r.status === 0) {
        assert.equal(r.meta.executedTests.length, 2, `${kind}: when run completes, both reporters still produce full events`);
        assert(r.tap && r.tap.includes("fix3 reporter alpha"), `${kind}: TAP written intact`);
      }
    } finally { p.cleanup(); rmSync(outside, { recursive: true, force: true }); }
  }
});

test("FIX3-04 验收矩阵：父目录越界符号链接拒绝且无越界文件生成；目标冲突与重复运行安全", async () => {
  const outside = makeTmp("fix3-g4-parent-out-");
  try {
    // 1. outDir/history is symlink to outside dir -> must refuse without writing into outside.
    const p1 = await makeTestRunnerProject(SUITE_FILES);
    try {
      const outDir = join(p1.proj, "evals/runs/fix3-t/tests");
      mkdirSync(outDir, { recursive: true });
      symlinkSync(outside, join(outDir, "history"), "dir");
      const victimOutsideFile = makeVictim(outside, "sentinel.txt", "SENTINEL_UNTOUCHED\n");
      const r1 = p1.run("evals/runs/fix3-t/tests", "parent-link-run");
      assertVictimUnchanged(victimOutsideFile, "parent symlink sentinel");
      assert.deepEqual(readdirSync(outside).sort(), ["sentinel.txt"], "no files written through parent symlink into outside dir");
      assert.notEqual(r1.status, 0, "parent directory symlink rejected (non-zero exit)");
    } finally { p1.cleanup(); }

    // 2. outDir itself is a symlink to outside -> assertSafeOutputDir rejects, no outside writes.
    const p2 = await makeTestRunnerProject(SUITE_FILES);
    try {
      const parent = join(p2.proj, "evals/runs/fix3-t");
      mkdirSync(parent, { recursive: true });
      symlinkSync(outside, join(parent, "tests"), "dir");
      const r2 = p2.run("evals/runs/fix3-t/tests", "outdir-link-run");
      assert.notEqual(r2.status, 0, "outDir symlink rejected");
      assert.deepEqual(readdirSync(outside).sort(), ["sentinel.txt"], "no files created in outside via outDir symlink");
    } finally { p2.cleanup(); }

    // 3. Pre-existing regular destination conflict + repeated run with same runId in different outDir (or same outDir safe behavior).
    const p3 = await makeTestRunnerProject(SUITE_FILES);
    try {
      const rA = p3.run("evals/runs/fix3-t/tests", "repeat-run");
      assert.equal(rA.status, 0, `first run exit 0: ${rA.stderr}`);
      const rB = p3.run("evals/runs/fix3-t/tests", "repeat-run");
      if (rB.status === 0) {
        assert.equal(rB.meta.executedTests.length, 2, "repeated run produces complete test events");
      }
      const rC = p3.run("evals/runs/fix3-t/tests", "third-run");
      assert.equal(rC.status, 0, "subsequent run in same outDir succeeds safely");
      assert.equal(rC.meta.executedTests.length, 2);
    } finally { p3.cleanup(); }
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

test("FIX3-04 上一轮 build/build-record.json 硬链接回归：真实 build.mjs 不改写外部文件", () => {
  const proj = makeTmp("fix3-g4-build-proj-");
  const outside = makeTmp("fix3-g4-build-out-");
  try {
    for (const d of ["tools/src", "schemas", "references", "skills", "resources", "adapters", "distribution", "scripts"]) {
      cpSync(join(repoRoot, d), join(proj, d), { recursive: true });
    }
    for (const f of ["package.json", "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md", "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md"]) {
      mkdirSync(join(proj, f, ".."), { recursive: true });
      cpSync(join(repoRoot, f), join(proj, f));
    }
    const victim = makeVictim(outside, "external-build-record.json", '{"EXTERNAL_BUILD_CONTROL":true}\n', 0o644);
    mkdirSync(join(proj, "build"), { recursive: true });
    linkSync(victim.path, join(proj, "build/build-record.json"));
    const r = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: proj, encoding: "utf8", timeout: 120000 });
    assertVictimUnchanged(victim, "build-record hardlink");
    assert.equal(r.status, 0, `build.mjs exits 0: ${r.stderr?.slice(0, 300)}`);
    assert.equal(statSync(join(proj, "build/build-record.json")).nlink, 1, "build-record destination is fresh inode");
  } finally { rmSync(proj, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});
