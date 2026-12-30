import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, renderTap } from "./helpers.ts";
import { assertEqual, repoRoot } from "../helpers/util.ts";

test("FIX2-G1 正对照：全部必要测试通过且统计完整时第一阶段确定性结论 PASS", async () => {
  const h = await createHarness();
  try {
    const r = h.runCase("g1-positive");
    assert(r.summary, `summary produced: ${r.stderr}`);
    assertEqual(r.summary.deterministicVerdict, "PASS", `deterministic PASS: ${JSON.stringify(r.summary.regressionChecks)}`);
    assertEqual(r.exitCode, 0, `summarize exit 0: ${r.stderr}`);
  } finally { h.cleanup(); }
});

test("FIX2-G1 矩阵：已分组必要测试失败与跨入口矩阵测试失败 -> FAIL", async () => {
  const h = await createHarness();
  try {
    for (const prefix of ["SFDE-03-T03", "跨入口验收判定一致性矩阵"]) {
      const r = h.runCase(`g1-fail-${prefix}`, (ctx) => {
        ctx.tapRecords.find((x) => x.name.startsWith(prefix))!.ok = false;
      });
      assertEqual(r.summary?.deterministicVerdict, "FAIL", `${prefix} failure must FAIL`);
      assertEqual(r.summary?.verdict, "FAIL", `${prefix} overall FAIL`);
      assert(r.exitCode !== 0, `exit non-zero on FAIL (got ${r.exitCode})`);
    }
  } finally { h.cleanup(); }
});

test("FIX2-G1 矩阵：未分组/新增未知名称必要测试失败 -> FAIL（分组只归类不忽略失败）", async () => {
  const h = await createHarness();
  try {
    for (const name of ["新增未命名普通必要测试 synthetic extra check", "完全未知的验收测试项 Zeta-Quantum-991"]) {
      const r = h.runCase("g1-ungrouped", (ctx) => {
        const idx = ctx.tapRecords.findIndex((x) => x.name === "新增未命名普通必要测试 synthetic extra check");
        ctx.tapRecords[idx].name = name;
        ctx.tapRecords[idx].ok = false;
      });
      assertEqual(r.summary?.deterministicVerdict, "FAIL", `ungrouped failure must FAIL: ${name}`);
      assert(r.exitCode !== 0, `ungrouped failure exit non-zero (got ${r.exitCode})`);
    }
  } finally { h.cleanup(); }
});

test("FIX2-G1 矩阵：测试进程退出码非 0 即使 TAP 统计声称全过 -> FAIL", async () => {
  const h = await createHarness();
  try {
    const r = h.runCase("g1-exit1-clean-tap", (ctx) => { ctx.tapExitCode = 1; });
    assertEqual(r.summary?.deterministicVerdict, "FAIL", `exitCode=1 must make deterministic FAIL (got ${r.summary?.deterministicVerdict})`);
    assert(r.exitCode !== 0, `summarize exit non-zero when exitCode=1`);
  } finally { h.cleanup(); }
});

test("FIX2-G1 矩阵：TAP 存在 not ok 但汇总统计声称全过且 exitCode=0 -> FAIL（明确失败优先）", async () => {
  const h = await createHarness();
  try {
    const r = h.runCase("g1-notok-stats-lie", (ctx) => {
      const idx = ctx.tapRecords.findIndex((x) => x.name.startsWith("新增未命名普通必要测试"));
      ctx.tapRecords[idx].ok = false;
      ctx.tapOptions = { statsOverride: { pass: ctx.tapRecords.length, fail: 0 } };
      ctx.tapExitCode = 0;
    });
    assertEqual(r.summary?.deterministicVerdict, "FAIL", `not ok raw record must override lying summary`);
    assert(r.exitCode !== 0, `summarize exit non-zero on explicit failure`);
  } finally { h.cleanup(); }
});

test("FIX2-G1 矩阵：TAP 缺失、截断或统计与实际条数不一致且无明确失败 -> NOT_PROVED", async () => {
  const h = await createHarness();
  try {
    const cases: Array<[string, (ctx: any) => void]> = [
      ["empty-tap", (ctx) => { ctx.rawTapText = ""; ctx.tapExitCode = null; }],
      ["truncated-no-plan", (ctx) => { ctx.rawTapText = "TAP version 13\nok 1 - a\nok 2 - b\n"; ctx.tapExitCode = null; }],
      ["count-mismatch", (ctx) => { ctx.tapOptions = { planCount: 99, statsOverride: { tests: 99 } }; ctx.tapExitCode = 0; }],
      ["meta-missing", (ctx) => { ctx.omitMeta = true; ctx.tapExitCode = 0; }],
    ];
    for (const [label, fn] of cases) {
      const r = h.runCase(`g1-np-${label}`, (ctx) => { ctx.tapExitCode = 0; fn(ctx); });
      assert(r.summary, `${label}: summary JSON still produced: ${r.stderr}`);
      assertEqual(r.summary?.deterministicVerdict, "NOT_PROVED", `${label} must be NOT_PROVED (got ${r.summary?.deterministicVerdict})`);
    }
  } finally { h.cleanup(); }
});

test("FIX2-G1 矩阵：必要测试未经允许被跳过 / 被取消 -> 不得 PASS", async () => {
  const h = await createHarness();
  try {
    const rSkip = h.runCase("g1-skip", (ctx) => { ctx.tapRecords[3].skip = true; });
    assertEqual(rSkip.summary?.deterministicVerdict, "NOT_PROVED", `unauthorized skip blocks PASS (got ${rSkip.summary?.deterministicVerdict})`);
    const rCancel = h.runCase("g1-cancel", (ctx) => { ctx.rawTapText = renderTap(ctx.tapRecords) + "# cancelled 1\n"; ctx.tapExitCode = 1; });
    assertEqual(rCancel.summary?.deterministicVerdict, "FAIL", `cancelled with process failure exit=1 is FAIL (got ${rCancel.summary?.deterministicVerdict})`);
  } finally { h.cleanup(); }
});

test("FIX2-G1 矩阵：测试基础设施异常（signal 中断/异常退出无测试失败）-> NOT_PROVED 并明确归因", async () => {
  const h = await createHarness();
  try {
    const r = h.runCase("g1-infra-signal", (ctx) => {
      ctx.tapExitCode = null;
      ctx.metaExtra = { signal: "SIGKILL" };
      ctx.rawTapText = "TAP version 13\nok 1 - partial check\n";
    });
    assertEqual(r.summary?.deterministicVerdict, "NOT_PROVED", `infra signal must be NOT_PROVED (got ${r.summary?.deterministicVerdict})`);
    const blob = JSON.stringify(r.summary);
    assert(/SIGKILL|signal|信号|基础设施|异常中断|中断/.test(blob), `summary records infra attribution: ${blob.slice(0, 500)}`);
  } finally { h.cleanup(); }
});

test("FIX2-G1 矩阵：同时存在明确失败与证据不足时 FAIL 不被缺证掩盖，必要测试范围不被排除", async () => {
  const h = await createHarness();
  try {
    const rFailFirst = h.runCase("g1-fail-plus-incomplete", (ctx) => {
      ctx.rawTapText = "TAP version 13\nnot ok 1 - 未分组新增测试 explicit failure\n";
      ctx.tapExitCode = 1;
      ctx.metaExtra = { signal: "SIGABRT" };
    });
    assertEqual(rFailFirst.summary?.deterministicVerdict, "FAIL", `explicit failure wins over missing summary (got ${rFailFirst.summary?.deterministicVerdict})`);
    const rExcluded = h.runCase("g1-excluded-required", (ctx) => {
      ctx.metaExtra = { excludedFilters: ["sfde03"], requiredTestFiles: ["a.test.ts", "b.test.ts"], testFiles: ["a.test.ts"] };
    });
    assert(rExcluded.summary?.deterministicVerdict !== "PASS", `excluded required tests cannot PASS (got ${rExcluded.summary?.deterministicVerdict})`);
  } finally { h.cleanup(); }
});

test("FIX2-G1 公共规则唯一权威与正式全量入口纳入 tests/r2fix2", async () => {
  const policy = await import("../../tools/src/verify/acceptance-policy.ts");
  assertEqual(typeof policy.evaluateTestRunEvidence, "function", "policy exports evaluateTestRunEvidence");
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  assert(pkg.scripts.test.includes("tests/r2fix2/"), `npm test script includes tests/r2fix2: ${pkg.scripts.test}`);
});
