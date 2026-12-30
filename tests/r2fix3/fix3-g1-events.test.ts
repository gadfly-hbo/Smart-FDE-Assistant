import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { sha256Hex, makeTmp, makeTestRunnerProject, repoRoot } from "./helpers.ts";
import { renderTap, BASE_TEST_NAMES } from "../r2fix2/helpers.ts";
import { parseTapTestReport } from "../../tools/src/verify/acceptance-policy.ts";
import { createHarness } from "../r2fix2/helpers.ts";

function baseOpts() {
  const records = BASE_TEST_NAMES.map((name) => ({ ok: true, name }));
  const tapText = renderTap(records);
  const tapSha256 = sha256Hex(tapText);
  const executedTests = parseTapTestReport(tapText).records.map((r) => ({ file: "synthetic/all.test.ts", name: r.name, ok: r.ok, skip: r.skip, todo: r.todo }));
  return {
    tapText,
    tapSha256,
    testRunMeta: {
      sourceRevision: "s", packageDigest: "p", candidateIdentityDigest: "i", evaluationLogicDigest: "l",
      tapSha256, exitCode: 0, signal: null, testFiles: ["synthetic/all.test.ts"], requiredTestFiles: ["synthetic/all.test.ts"],
      executedTests, eventStreamComplete: true, excludedFilters: [],
    },
    candidateIdentity: {
      sourceRevision: "s", packageDigest: "p", identityDigest: "i", evaluationLogicDigest: "l",
      testManifestVersion: 1, expectedTestNamesSha256: sha256Hex(BASE_TEST_NAMES.slice().sort().join("\n")), expectedTestFiles: ["synthetic/all.test.ts"],
    },
    strictScope: true,
    diskTestFiles: ["synthetic/all.test.ts"],
  } as any;
}

test("FIX3-01 单元矩阵：evaluateTestRunEvidence 消费 executedTests 的 ok/skip/todo 并与 TAP 双向一致", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  const b = baseOpts();
  assert.equal(policy.evaluateTestRunEvidence(b).verdict, "PASS", "clean baseline PASS");

  const failEvent = structuredClone(b);
  failEvent.testRunMeta.executedTests[5].ok = false;
  assert.equal(policy.evaluateTestRunEvidence(failEvent).verdict, "FAIL", "executedTests ok=false while TAP ok must FAIL");

  const big = (() => {
    const names = Array.from({ length: 130 }, (_, i) => `test-${i + 1}`);
    const tap = renderTap(names.map((name) => ({ ok: true, name })));
    const o = structuredClone(b);
    o.tapText = tap;
    o.tapSha256 = sha256Hex(tap);
    o.testRunMeta.tapSha256 = o.tapSha256;
    o.testRunMeta.executedTests = parseTapTestReport(tap).records.map((r) => ({ file: "synthetic/all.test.ts", name: r.name, ok: r.ok, skip: r.skip, todo: r.todo }));
    o.candidateIdentity.expectedTestNamesSha256 = sha256Hex(names.slice().sort().join("\n"));
    return o;
  })();
  assert.equal(policy.evaluateTestRunEvidence(big).verdict, "PASS", "130-test clean baseline PASS");
  big.testRunMeta.executedTests[120].ok = false;
  assert.equal(policy.evaluateTestRunEvidence(big).verdict, "FAIL", "121st event ok=false must FAIL");

  const tapFailEventPass = structuredClone(b);
  const tapRecords = parseTapTestReport(tapTextFix()).records;
  tapRecords[5].ok = false;
  tapFailEventPass.tapText = renderTap(tapRecords);
  tapFailEventPass.tapSha256 = sha256Hex(tapFailEventPass.tapText);
  tapFailEventPass.testRunMeta.tapSha256 = tapFailEventPass.tapSha256;
  tapFailEventPass.testRunMeta.exitCode = 0;
  assert.equal(policy.evaluateTestRunEvidence(tapFailEventPass).verdict, "FAIL", "TAP not ok while event ok=true and exit 0 must FAIL");

  for (const field of ["skip", "todo"]) {
    const o = structuredClone(b);
    o.testRunMeta.executedTests[7][field] = true;
    const r = policy.evaluateTestRunEvidence(o);
    assert.notEqual(r.verdict, "PASS", `executedTests ${field}=true must not PASS`);
    assert.equal(r.verdict, "NOT_PROVED", `executedTests ${field}=true NOT_PROVED`);
  }
  for (const field of ["ok", "skip", "todo"]) {
    const o = structuredClone(b);
    delete o.testRunMeta.executedTests[8][field];
    assert.equal(policy.evaluateTestRunEvidence(o).verdict, "NOT_PROVED", `executedTests missing ${field} state must NOT_PROVED`);
  }
  const scopeMismatch = structuredClone(b);
  scopeMismatch.testRunMeta.executedTests = scopeMismatch.testRunMeta.executedTests.slice(0, 5);
  assert.notEqual(policy.evaluateTestRunEvidence(scopeMismatch).verdict, "PASS", "executedTests scope mismatch cannot PASS");
});

function tapTextFix() { return renderTap(BASE_TEST_NAMES.map((name) => ({ ok: true, name }))); }

test("FIX3-01 真实 summarize CLI：事件失败/TAP 失败/事件跳过/事件 TODO/第121项状态全部按矩阵判定且退出码匹配", async () => {
  const h = await createHarness();
  try {
    const baseEvents = renderTap(BASE_TEST_NAMES.map((name) => ({ ok: true, name })));
    void baseEvents;
    const cleanExec = parseTapTestReport(renderTap(BASE_TEST_NAMES.map((name) => ({ ok: true, name })))).records.map((r) => ({ file: "synthetic/all.test.ts", name: r.name, ok: true, skip: false, todo: false }));

    const eFail = h.runCase("fix3-g1-cli-event-fail", (ctx) => {
      const list = structuredClone(cleanExec);
      list[3].ok = false;
      ctx.metaExtra = { executedTests: list, exitCode: 0 };
      ctx.tapExitCode = 0;
    });
    assert.equal(eFail.summary?.deterministicVerdict, "FAIL", `event fail + TAP pass must FAIL (got ${eFail.summary?.deterministicVerdict})`);
    assert.notEqual(eFail.exitCode, 0, "event fail CLI exit non-zero");

    const e121 = h.runCase("fix3-g1-cli-event-late", (ctx) => {
      const list = structuredClone(cleanExec);
      list[list.length - 1].ok = false;
      ctx.metaExtra = { executedTests: list, exitCode: 0 };
      ctx.tapExitCode = 0;
    });
    assert.equal(e121.summary?.deterministicVerdict, "FAIL", "late event failure in executedTests must FAIL");
    assert.notEqual(e121.exitCode, 0);

    const tapFail = h.runCase("fix3-g1-cli-tap-fail-event-pass", (ctx) => {
      ctx.tapRecords[4].ok = false;
      ctx.metaExtra = { executedTests: structuredClone(cleanExec), exitCode: 0 };
      ctx.tapExitCode = 0;
    });
    assert.equal(tapFail.summary?.deterministicVerdict, "FAIL", "TAP fail + event pass + exit 0 must FAIL");

    for (const field of ["skip", "todo"]) {
      const r = h.runCase(`fix3-g1-cli-event-${field}`, (ctx) => {
        const list = structuredClone(cleanExec);
        list[9][field] = true;
        ctx.metaExtra = { executedTests: list };
      });
      assert.equal(r.summary?.deterministicVerdict, "NOT_PROVED", `CLI event ${field}=true must be NOT_PROVED (got ${r.summary?.deterministicVerdict})`);
      assert.notEqual(r.summary?.verdict, "PASS", `CLI event ${field}=true overall verdict must not PASS`);
    }

    const evMissingOk = h.runCase("fix3-g1-cli-event-missing-ok", (ctx) => {
      const list = structuredClone(cleanExec).map((x: any) => { const y = { ...x }; delete y.ok; return y; });
      ctx.metaExtra = { executedTests: list };
    });
    assert.equal(evMissingOk.summary?.deterministicVerdict, "NOT_PROVED", "missing event ok field -> NOT_PROVED");
  } finally { h.cleanup(); }
});

test("FIX3-01 采集器实证：Node test:pass 事件的 data.skip/data.todo（含字符串原因）被正确采集；run-tests-r1 executedTests 与 TAP 一致", async () => {
  const collector = join(repoRoot, "scripts/lib/test-event-collector.mjs");
  const d = makeTmp("fix3-collector-probe-");
  try {
    const testFile = join(d, "probe.test.mjs");
    writeFileSync(testFile, [
      'import test from "node:test";',
      'test("p1", () => {});',
      'test("s1", { skip: true }, () => {});',
      'test("s2", { skip: "defer reason" }, () => {});',
      'test("t1", { todo: true }, () => {});',
      'test("t2", { todo: "todo reason" }, () => {});',
    ].join("\n"));
    const probeEnv: Record<string, any> = { ...process.env };
    delete probeEnv.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ["--test", `--test-reporter=${collector}`, testFile], { encoding: "utf8", timeout: 30000, env: probeEnv });
    const events = (r.stdout ?? "").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((e) => !e.end);
    const byName = new Map(events.map((e: any) => [e.name, e]));
    assert.equal(byName.size, 5, `collector emits 5 test events (got ${events.length}: ${JSON.stringify(events)})`);
    for (const n of ["s1", "s2"]) assert.equal(byName.get(n)?.skip, true, `collector reports skip=true for ${n}: ${JSON.stringify(byName.get(n))}`);
    for (const n of ["t1", "t2"]) assert.equal(byName.get(n)?.todo, true, `collector reports todo=true for ${n}: ${JSON.stringify(byName.get(n))}`);
    assert.equal(byName.get("p1")?.skip, false);
    assert.equal(byName.get("p1")?.todo, false);
    assert.equal(byName.get("p1")?.ok, true);

    const proj = await makeTestRunnerProject({
      "tests/unit/sample.test.ts": [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("alpha pass", () => { assert.equal(1, 1); });',
        'test("beta skipped", { skip: "not now" }, () => {});',
        'test("gamma todo", { todo: true }, () => {});',
      ].join("\n"),
    });
    try {
      const rr = proj.run();
      assert(rr.meta, `run-tests-r1 produced test-run.json: ${rr.stderr}`);
      const evSkip = rr.meta.executedTests.find((t: any) => t.name === "beta skipped");
      const evTodo = rr.meta.executedTests.find((t: any) => t.name === "gamma todo");
      assert(evSkip && evSkip.skip === true, `run-tests-r1 executedTests marks beta skip=true: ${JSON.stringify(rr.meta.executedTests)}`);
      assert(evTodo && evTodo.todo === true, `run-tests-r1 executedTests marks gamma todo=true`);
      const p = await import("../../tools/src/verify/acceptance-policy.ts");
      const ev = p.evaluateTestRunEvidence({ tapText: rr.tap, tapSha256: rr.meta.tapSha256, testRunMeta: rr.meta, candidateIdentity: null, strictScope: false, diskTestFiles: [] });
      assert.notEqual(ev.verdict, "PASS", "suite with skipped/todo tests must not PASS");
    } finally { proj.cleanup(); }
  } finally { rmSync(d, { recursive: true, force: true }); }
});
