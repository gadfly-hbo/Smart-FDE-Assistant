// B03-2G-2（09B-2）· 08B、08C 实件接入唯一计算及报告问答（进程内）。
// 核对：独立预期逐日逐列（r1、r2、变更、零与无、+15、缺原单、同修订冲突局部继续、窗口外行级停止）；
// 规则未决/撤回/歧义/窗口外整批停止与恢复；事实 pending 门控与恢复；两可见端同一实际返回（10A 真渲染）；
// 旧缓存、无关部分变化、授权变化、弃用与重复扣减；许可先行不泄露不覆盖。
// 全部离线、合成材料；工程自测，真实行为与迁移 NOT_PROVED。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, readJson, repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "../b03-2f/ensure-package.ts";
import { loadRules, restoreRule, withdrawRule } from "../b03-2c/c/local-rules.mjs";
import { createComputeSession, lookupConsumptionRecord } from "../b03-2g-1/lab/session.mjs";
import { loadRenderer } from "../b03-2g-1/lab/cli.mjs";
import { runC1Pipeline } from "./pipeline.mjs";
import { rawVariant } from "./variants.mjs";

const pkgRoot = ensureMinimalPackage();
const EXPECTED = readJson(join(repoRoot, "tests/b03-2g-2/expected/expected-cases.json"));
const T05_RULES = readJson(join(repoRoot, "tests/b03-2g-2/expected/rules.json"));
const AUTH = Object.freeze({ status: "granted", scope: "C", purpose: "daily-net" });
const fixture = (name: string) => readJson(join(repoRoot, "tests/b03-2b/fixtures/c1", `${name}.json`));

function rawFor(ref: string) {
  return ref.startsWith("variant:") ? rawVariant(ref.slice("variant:".length)) : fixture(ref);
}

function requestFor(name: string) {
  return EXPECTED.cases[name].request ?? EXPECTED.request;
}

function authFor(name: string) {
  return EXPECTED.cases[name].authorization ?? AUTH;
}

function runCase(name: string, options: { render?: any; session?: any; rules?: any[]; expectedCalls?: number } = {}) {
  const spec = EXPECTED.cases[name];
  const res = runC1Pipeline({
    raw: rawFor(spec.raw),
    rules: options.rules ?? loadRules(),
    ruleVersion: spec.ruleVersion,
    request: requestFor(name),
    authorization: authFor(name),
    render: options.render ?? null,
    session: options.session,
    expectedCalls: options.expectedCalls ?? 1,
    question: "明天可复用的同一批数：各店当日净额与退货展示是多少？",
  });
  return { res, spec, report: res.entries.report, ask: res.entries.ask };
}

function rowAt(rows: any[], store: string, date: string) {
  const row = rows.find((r) => r.store === store && r.date === date);
  assert.ok(row, `row ${store} ${date} present`);
  return row;
}

function runT05(actualRows: unknown, expectedRows: unknown, tag: string) {
  const dir = makeTempDir(`sfde-2g2-t05-${tag}-`);
  writeFileSync(join(dir, "actual.json"), `${JSON.stringify(actualRows, null, 2)}\n`);
  writeFileSync(join(dir, "expected.json"), `${JSON.stringify(expectedRows, null, 2)}\n`);
  writeFileSync(join(dir, "rules.json"), `${JSON.stringify(T05_RULES, null, 2)}\n`);
  writeFileSync(
    join(dir, "request.json"),
    `${JSON.stringify(
      {
        contractVersion: 1,
        requestId: `b03-2g2-${tag}`,
        input: { expectedRef: "expected.json", actualRef: "actual.json", keyFields: ["store", "date"], rulesRef: "rules.json" },
      },
      null,
      2,
    )}\n`,
  );
  const res = spawnSync(process.execPath, [join(pkgRoot, "tools/sfde.mjs"), "verify", "compare", "--input", "request.json", "--json"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
  });
  const parsed = JSON.parse(res.stdout);
  return { status: parsed.status, data: parsed.data, issues: parsed.issues };
}

function visibleRows(html: string): string[][] {
  const withoutScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  const visible = withoutScripts.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  const start = visible.indexOf("<tbody>");
  const end = visible.indexOf("</tbody>");
  assert.ok(start >= 0 && end > start, "visible tbody present");
  const segments = visible.slice(start, end).match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  return segments.map((segment) => [...segment.matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].map((m) => m[1].trim()));
}

function expectedVisibleCells(row: any, ruleVersion: string): string[] {
  const net = row.netState === "missing" ? "缺失" : String(row.netMinor);
  const display =
    row.returnDisplayState === "observed" ? String(row.returnDisplayMinor) : row.returnDisplayState === "empty" ? "留空（无退货）" : "限制：展示留空（完整性待核）";
  return [row.store, row.date, net, display, ruleVersion];
}

function limitationOf(output: any, code: string) {
  const found = output.limitations.find((item: any) => item.code === code);
  assert.ok(found, `limitation ${code} present in ${JSON.stringify(output.limitations.map((l: any) => l.code))}`);
  return found;
}

const ALL_CASES = [
  "baseline-r1",
  "baseline-r2",
  "changed-r1",
  "changed-r2",
  "zero-return-r1",
  "zero-return-r2",
  "plus15-r1",
  "plus15-r2",
  "missing-link-r2",
  "conflict-r1",
  "out-of-window-r2",
  "narrow-store-r1",
  "narrow-date-r1",
  "auth-narrow-r2",
  "auth-wide-r2",
];

test("09B-2 T04 独立预期：原料→08B→08C→09B-1 两端逐日逐列等于手算预期，单位/版本/范围可核，10A 真渲染可见，T05 比对通过", async () => {
  const { render, from } = await loadRenderer(pkgRoot);
  assert.ok(from.includes("build/packages/") && from.endsWith("tools/lib/result/render.mjs"), `复用包内 10A 渲染器：${from}`);
  for (const name of ALL_CASES) {
    const { res, spec, report, ask } = runCase(name, { render });
    assert.equal(report.status, spec.status, `${name} report status`);
    assert.equal(ask.status, spec.status, `${name} ask status`);
    assert.deepEqual(report.rows, spec.rows, `${name} 报告逐行等于独立手算`);
    assert.deepEqual(ask.rows, spec.rows, `${name} 问答逐行等于独立手算`);
    assert.equal(report.unit, "minor", `${name} 单位为分`);
    assert.equal(report.currency, "CNY", `${name} 币种`);
    assert.equal(report.factVersion, spec.factVersion, `${name} 事实版本`);
    assert.equal(report.ruleVersion, spec.ruleVersion, `${name} 规则版本`);
    assert.equal(report.returnBasis, spec.basis.returnDisplay, `${name} 退货展示基准来自 08C 裁决`);
    assert.equal(res.decision.basis?.net, spec.basis.net, `${name} 净额基准来自 08C 裁决`);
    assert.equal(res.decision.basis?.returnDisplay, spec.basis.returnDisplay, `${name} 裁决 basis 与实际精算一致`);
    assert.equal(report.callId, ask.callId, `${name} 两端同 callId`);
    assert.equal(report.computeDigest, ask.computeDigest, `${name} 两端同摘要`);
    assert.equal(res.session.metrics().computeCalls, 1, `${name} 同会话只精算一次`);
    assert.equal(res.verification.ok, true, `${name} 同源核验：${JSON.stringify(res.verification.issues)}`);
    const frozen = lookupConsumptionRecord(report)?.result;
    assert.ok(frozen, `${name} 报告携带本会话消费凭据`);
    assert.equal(frozen.eventsApplied, spec.eventsApplied, `${name} 实际进入精算的事件数`);
    assert.equal(frozen.collapsedDuplicateEvents, spec.collapsedDuplicateEvents, `${name} 重发已由 08B 折叠，精算不再重复折叠`);
    assert.equal(frozen.ruleEffective.from, "2026-01-31", `${name} 规则生效起日`);
    assert.equal(frozen.ruleEffective.to, "2026-02-01", `${name} 规则生效止日`);
    assert.equal(report.provenance.entryPoints.facts, "tests/b03-2b/c1/transform-facts.mjs#transformC1Facts", `${name} 事实来自 08B 唯一入口`);
    assert.equal(report.provenance.entryPoints.rules, "tests/b03-2c/c/local-rules.mjs#resolveApplicableRule", `${name} 裁决来自 08C 唯一入口`);
    assert.equal(report.provenance.computeCalls, 1, `${name} 运行证据记录实际计算次数`);
    for (const row of spec.rows) {
      assert.ok(ask.answer.includes(`${row.store}店 ${row.date}：`), `${name} 问答可见行 ${row.store} ${row.date}`);
      const netText = row.netState === "missing" ? "净额缺失（无已核事件，不是已核零）" : `净额 ${row.netMinor} 分`;
      assert.ok(ask.answer.includes(netText), `${name} 问答可见净额 ${netText}`);
    }
    const cells = visibleRows(report.html);
    assert.equal(cells.length, spec.rows.length, `${name} 可见 HTML 行数`);
    spec.rows.forEach((row: any, index: number) => {
      const expected = expectedVisibleCells(row, spec.ruleVersion);
      assert.deepEqual(cells[index].slice(1, 6), expected, `${name} 可见列 ${row.store} ${row.date}`);
    });
    assert.ok(report.html.includes("规则版本"), `${name} 可见 HTML 显示规则版本`);
    const t05 = runT05(report.rows, spec.rows, name);
    assert.equal(t05.status, "ok", `${name} T05：${JSON.stringify(t05.issues)}`);
    assert.equal(t05.data.mismatchCount, 0, `${name} T05 无差异`);
    if (spec.decision) {
      assert.equal(res.decision.status, spec.decision.status, `${name} 裁决状态`);
      assert.equal(res.decision.displayComplete, spec.decision.displayComplete, `${name} 展示完整性`);
      assert.deepEqual(res.decision.stopped.map((s: any) => s.code), spec.decision.stoppedCodes, `${name} 裁决停止项`);
      if (spec.decision.computableNet) assert.deepEqual(res.decision.computable.net, spec.decision.computableNet, `${name} 可算净额事件`);
      if (spec.decision.computableReturnDisplay) {
        assert.deepEqual(res.decision.computable.returnDisplay, spec.decision.computableReturnDisplay, `${name} 可算展示事件`);
      }
      if (spec.decision.excludedByDecision) {
        assert.deepEqual(report.provenance.computeInput.excludedByDecision, spec.decision.excludedByDecision, `${name} 行级停止事件未进入精算`);
        for (const id of spec.decision.excludedByDecision) {
          assert.equal(report.provenance.computeInput.eventIds.includes(id), false, `${name} 精算输入不含 ${id}`);
        }
      }
    }
    if (spec.limitations) {
      for (const [code, fields] of Object.entries(spec.limitations)) {
        const found = limitationOf(report, code);
        for (const [key, value] of Object.entries(fields as Record<string, unknown>)) {
          assert.deepEqual(found[key], value, `${name} 限制 ${code}.${key}`);
        }
      }
      assert.ok(ask.answer.includes("限制"), `${name} 问答披露限制`);
      for (const code of Object.keys(spec.limitations)) assert.ok(ask.answer.includes(code), `${name} 问答披露限制码 ${code}`);
    }
    if (spec.reconciliation) {
      for (const [key, value] of Object.entries(spec.reconciliation)) {
        assert.equal(res.facts.reconciliation[key], value, `${name} 对账 ${key}`);
      }
    }
  }
});

test("09B-2 只比总量会漏掉错列：r1 与 r2 甲店两日合计相同但 1 月 31 日退货展示 2000→3000；T05 逐列比对判失败；旧表二次扣减值不出现", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const r1 = runCase("baseline-r1", { render });
  const r2 = runCase("baseline-r2", { render });
  const sum = (rows: any[], store: string, field: string) =>
    rows.filter((r) => r.store === store && r[field] !== null).reduce((acc, r) => acc + r[field], 0);
  for (const field of ["netMinor", "returnDisplayMinor"]) {
    assert.equal(sum(r1.report.rows, "甲", field), sum(r2.report.rows, "甲", field), `甲店两日合计 ${field} 在 r1/r2 下相同（只比总量的陷阱）`);
  }
  assert.equal(sum(r1.report.rows, "甲", "netMinor"), EXPECTED.totalsOnlyTrap["甲两日合计"].netMinor);
  assert.equal(sum(r1.report.rows, "甲", "returnDisplayMinor"), EXPECTED.totalsOnlyTrap["甲两日合计"].returnDisplayMinor);
  assert.notEqual(rowAt(r1.report.rows, "甲", "2026-01-31").returnDisplayMinor, rowAt(r2.report.rows, "甲", "2026-01-31").returnDisplayMinor, "日分布不同");
  assert.notEqual(r1.report.computeDigest, r2.report.computeDigest, "摘要随日分布变化");
  const cross = runT05(r2.report.rows, EXPECTED.cases["baseline-r1"].rows, "r2-actual-vs-r1-expected");
  assert.equal(cross.status, "failed", "总量相同但列分布不同必须判失败");
  assert.ok(
    cross.data.differences.some((d: any) => d.field === "returnDisplayMinor" && d.key?.store === "甲" && d.key?.date === "2026-01-31"),
    `指出甲 1 月 31 日退货展示差异：${JSON.stringify(cross.data.differences)}`,
  );
  const old = EXPECTED.oldTableDoubleDeduction;
  assert.equal(rowAt(r1.report.rows, "甲", "2026-01-31").netMinor, 10000);
  assert.notEqual(rowAt(r1.report.rows, "甲", "2026-01-31").netMinor, old["甲@2026-01-31"].r1, "r1 不出现旧表二次扣减 8000");
  assert.notEqual(rowAt(r2.report.rows, "甲", "2026-01-31").netMinor, old["甲@2026-01-31"].r2, "r2 不出现旧表二次扣减 7000");
  assert.notEqual(rowAt(r1.report.rows, "甲", "2026-02-01").netMinor, old["甲@2026-02-01"].r1, "2 月 1 日不出现二次扣减 -2000");
  assert.equal(rowAt(r1.report.rows, "乙", "2026-01-31").netMinor, null, "无事件是缺失不是零");
  assert.equal(rowAt(r1.report.rows, "乙", "2026-02-01").netMinor, 0, "已核零是 0");
});

test("09B-2 规则未决/撤回/歧义/窗口外整批停止不算、不回退旧口径；恢复后重算且摘要等于基线，history 元数据不影响结果", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const baseline = runCase("baseline-r1", { render });
  const assertStopped = (res: any, code: string, label: string) => {
    for (const output of [res.entries.report, res.entries.ask]) {
      assert.equal(output.status, "stopped", `${label} status`);
      assert.equal(output.code, code, `${label} code`);
      assert.equal(output.rows, null, `${label} 不输出半套行`);
      assert.equal(output.computeDigest, null, `${label} 无摘要`);
      assert.equal(output.html ?? null, null, `${label} 无 HTML`);
      assert.equal(output.answer ?? null, null, `${label} 无问答文本`);
      assert.equal(output.provenance.ruleDecision.batchStopped, true, `${label} 记录整批停止`);
    }
    assert.equal(res.session.metrics().computeCalls, 0, `${label} 不触发精算`);
    assert.equal(res.session.metrics().consumers.length, 0, `${label} 不登记消费`);
    assert.equal(res.verification, null, `${label} 不做同源核验`);
  };

  const r0Real = runC1Pipeline({ raw: fixture("raw-c1"), rules, ruleVersion: "r0", request: EXPECTED.request, authorization: AUTH, render });
  assertStopped(r0Real, "RULE_PENDING", "r0 未决");
  assert.equal(r0Real.decision.ruleVersion, "r0");
  assert.equal(r0Real.entries.report.provenance.factTransform.status, "ok", "事实已核但规则未决仍不算");

  const ambiguous = runC1Pipeline({ raw: fixture("raw-c1"), rules, ruleVersion: null, request: EXPECTED.request, authorization: AUTH, render });
  assertStopped(ambiguous, "AMBIGUOUS_RULE", "未指定版本");
  assert.deepEqual(ambiguous.decision.stopped[0].candidates.sort(), ["r1", "r2"], "歧义时列出两个已确认版本，不默认选基线");

  const outOfWindow = runC1Pipeline({ raw: fixture("raw-c1"), rules, ruleVersion: "r1", asOf: "2026-02-02", request: EXPECTED.request, authorization: AUTH, render });
  assertStopped(outOfWindow, "OUT_OF_WINDOW", "asOf 超出窗口");
  const badAsOf = runC1Pipeline({ raw: fixture("raw-c1"), rules, ruleVersion: "r1", asOf: "2026-02-30", request: EXPECTED.request, authorization: AUTH, render });
  assertStopped(badAsOf, "AS_OF_INVALID", "asOf 伪日期");
  const asOfInWindow = runC1Pipeline({ raw: fixture("raw-c1"), rules, ruleVersion: "r1", asOf: "2026-01-31", request: EXPECTED.request, authorization: AUTH, render });
  assert.equal(asOfInWindow.entries.report.status, "ok");
  assert.equal(asOfInWindow.entries.report.computeDigest, baseline.report.computeDigest, "窗口内 asOf 不改变结果");
  const unknownRule = runC1Pipeline({ raw: fixture("raw-c1"), rules, ruleVersion: "r9", request: EXPECTED.request, authorization: AUTH, render });
  assertStopped(unknownRule, "RULE_UNKNOWN", "未知版本");

  const withdrawn = withdrawRule(rules, "r1", { by: "门店运营负责人", at: "2026-02-03", reason: "撤回基线口径核对" });
  const afterWithdraw = runC1Pipeline({ raw: fixture("raw-c1"), rules: withdrawn, ruleVersion: "r1", request: EXPECTED.request, authorization: AUTH, render });
  assertStopped(afterWithdraw, "RULE_WITHDRAWN", "r1 撤回");
  assert.equal(afterWithdraw.decision.ruleVersion, "r1", "撤回后仍指向被撤回的 r1");
  assert.equal(afterWithdraw.decision.basis, null, "撤回后不得沿用 basis");
  assert.ok(afterWithdraw.decision.stopped[0].candidates.includes("r2:confirmed"), "r2 仍已确认，但不得自动回落到 r2");
  assert.equal(afterWithdraw.entries.report.rows, null, "不输出 r2 结果冒充 r1");

  const restored = restoreRule(withdrawn, "r1", { by: "门店运营负责人", at: "2026-02-04", reason: "依据复核后恢复" });
  const session = createComputeSession();
  const afterRestore = runC1Pipeline({ raw: fixture("raw-c1"), rules: restored, ruleVersion: "r1", request: EXPECTED.request, authorization: AUTH, render, session, expectedCalls: 1 });
  assert.equal(afterRestore.entries.report.status, "ok", "恢复后可算");
  assert.equal(afterRestore.entries.report.computeDigest, baseline.report.computeDigest, "恢复后重算结果与基线一致；history 元数据变化不影响金额");
  assert.equal(afterRestore.decision.ruleStatus, "confirmed");
  assert.equal(afterRestore.rule.history.length, 2, "撤回与恢复两条记录均保留在 history");
  assert.deepEqual(
    afterRestore.rule.history.map((h: any) => `${h.from}>${h.to}`),
    ["confirmed>withdrawn", "withdrawn>confirmed"],
    "历史顺序与原因保留",
  );
  assert.equal(afterRestore.verification.ok, true);
  assert.equal(afterRestore.facts.status, "ok", "规则恢复不改事实");
});

test("09B-2 事实 pending 只供调查不正式计算；补齐后同会话恢复重算且摘要等于基线，不沿用受限旧结论", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const baseline = runCase("baseline-r1", { render });
  const session = createComputeSession();
  const pending = runC1Pipeline({ raw: fixture("pending-c1"), rules, ruleVersion: "r1", request: EXPECTED.request, authorization: AUTH, render, session });
  assert.equal(pending.entries.report.status, "stopped");
  assert.equal(pending.entries.report.code, "FACTS_PENDING");
  assert.equal(pending.entries.report.rows, null);
  assert.equal(pending.entries.ask.answer, null);
  assert.equal(session.metrics().computeCalls, 0, "pending 不触发精算");
  assert.equal(pending.facts.status, "pending");
  assert.ok(pending.facts.issues.some((i: any) => i.code === "SOURCE_NOT_CONFIRMED"));
  assert.equal(pending.entries.report.provenance.factTransform.issueCodes.includes("AMOUNT_INVALID"), true, "d 金额未核被 08B 隔离，不默认成功");
  const recovered = runC1Pipeline({ raw: fixture("recovery-c1"), rules, ruleVersion: "r1", request: EXPECTED.request, authorization: AUTH, render, session, expectedCalls: 1 });
  assert.equal(recovered.entries.report.status, "ok");
  assert.equal(session.metrics().computeCalls, 1, "恢复后首次精算");
  assert.equal(recovered.entries.report.computeDigest, baseline.report.computeDigest, "恢复后与基线一致");
  assert.equal(recovered.facts.status, "ok");
  assert.equal(recovered.verification.ok, true);
});

test("09B-2 缺原单：净额保留、展示完整性待核、只给有依据的局部金额；补齐后同会话恢复为 r2 基线", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const baselineR2 = runCase("baseline-r2", { render });
  const session = createComputeSession();
  const limited = runC1Pipeline({ raw: rawVariant("missing-link"), rules, ruleVersion: "r2", request: EXPECTED.request, authorization: AUTH, render, session, expectedCalls: 1 });
  assert.equal(limited.entries.report.status, "limited");
  assert.equal(limited.decision.displayComplete, false);
  assert.equal(limited.decision.computable.net.includes("d"), true, "缺原单的 d 仍进净额");
  assert.equal(limited.decision.computable.returnDisplay.includes("d"), false, "缺原单的 d 不进展示");
  const link = limitationOf(limited.entries.report, "RETURN_ORIGINAL_LINK_MISSING");
  assert.deepEqual(link.attributableReturnMinorByDate, { "2026-01-31": 2000 }, "只给有依据的局部金额：c 的 2000");
  assert.equal(link.pendingReturnMinor, 1000, "待核金额为 d 的 1000，不以 3000 冒充完整");
  assert.ok(limited.entries.ask.answer.includes("RETURN_ORIGINAL_LINK_MISSING"), "问答可见限制码");
  assert.ok(visibleRows(limited.entries.report.html).find((cells) => cells[1] === "甲" && cells[2] === "2026-01-31")?.[4].includes("限制"), "报告可见留空限制");
  const recovered = runC1Pipeline({ raw: fixture("raw-c1"), rules, ruleVersion: "r2", request: EXPECTED.request, authorization: AUTH, render, session, expectedCalls: 2 });
  assert.equal(recovered.entries.report.status, "ok");
  assert.equal(session.metrics().computeCalls, 2, "补齐后重算");
  assert.equal(recovered.entries.report.computeDigest, baselineR2.report.computeDigest, "恢复为 r2 基线");
  assert.equal(rowAt(recovered.entries.report.rows, "甲", "2026-01-31").returnDisplayMinor, 3000);
});

test("09B-2 同修订冲突：不取最后一行、不取第一行、不覆盖原件；冲突事件整体停、其余事件局部继续并披露受限", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const raw = fixture("conflict-c1");
  const frozenRaw = JSON.stringify(raw);
  const { res, report, ask } = runCase("conflict-r1", { render });
  assert.equal(JSON.stringify(raw), frozenRaw, "原料对象未被改写");
  const jia = rowAt(report.rows, "甲", "2026-01-31");
  assert.equal(jia.netMinor, 4000, "b 冲突整体不进当前视图：a(6000)+c(-2000)");
  for (const wrong of [12500, 10000, 4500, 10500]) {
    assert.notEqual(jia.netMinor, wrong, `不出现取最后一行/第一行/静默取值的 ${wrong}`);
  }
  assert.equal(res.facts.events.some((e: any) => e.id === "b"), false, "b 不进事实当前视图");
  assert.equal(res.facts.reconciliation.conflictEvents, 1);
  assert.equal(res.facts.reconciliation.quarantinedRows, 2, "两份冲突候选均隔离，对账闭合");
  assert.equal(report.status, "limited");
  assert.equal(limitationOf(report, "FACTS_ISSUES").issueCount, 1);
  assert.deepEqual(
    report.rows.filter((r: any) => !(r.store === "甲" && r.date === "2026-01-31")),
    EXPECTED.cases["conflict-r1"].rows.filter((r: any) => !(r.store === "甲" && r.date === "2026-01-31")),
    "冲突之外的行照常继续",
  );
  assert.ok(ask.answer.includes("限制"), "问答披露受限");
  assert.equal(res.verification.ok, true, "受限结果的两端仍同源");
  const recovered = runCase("baseline-r1", { render });
  const baselineAgain = runCase("baseline-r1", { render });
  assert.equal(recovered.report.computeDigest, baselineAgain.report.computeDigest, "换回干净原料后重算可恢复且可重放");
});

test("09B-2 零与无：无退货留空、真实零退货为 0；换当地 r2 后零退货归集到原销售日，净额列不受影响", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const base = runCase("baseline-r1", { render });
  const zeroR1 = runCase("zero-return-r1", { render });
  const zeroR2 = runCase("zero-return-r2", { render });
  assert.equal(rowAt(base.report.rows, "乙", "2026-02-01").returnDisplayMinor, null, "基线无退货留空");
  assert.equal(rowAt(base.report.rows, "乙", "2026-02-01").returnDisplayState, "empty");
  assert.equal(rowAt(zeroR1.report.rows, "乙", "2026-02-01").returnDisplayMinor, 0, "新增零退货后显示 0");
  assert.equal(rowAt(zeroR1.report.rows, "乙", "2026-02-01").returnDisplayState, "observed");
  assert.equal(rowAt(zeroR1.report.rows, "乙", "2026-02-01").netMinor, 0, "零退货不改变已核零净额");
  assert.equal(rowAt(zeroR2.report.rows, "乙", "2026-01-31").returnDisplayMinor, 0, "r2 下零退货按原销售日归集到 1 月 31 日");
  assert.equal(rowAt(zeroR2.report.rows, "乙", "2026-01-31").netMinor, null, "归集零退货不等于当天有已核事件：净额仍缺失，不是 0");
  assert.equal(rowAt(zeroR2.report.rows, "乙", "2026-02-01").returnDisplayState, "empty", "2 月 1 日展示回到留空");
  assert.deepEqual(
    zeroR2.report.rows.map((r: any) => r.netMinor),
    zeroR1.report.rows.map((r: any) => r.netMinor),
    "换规则只改展示，净额列不变",
  );
});

test("09B-2 +15 接续：甲 2 月 1 日净额两端同为 500，退货展示仍 1000（r1）/留空（r2）；原基线重放不变", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const plusR1 = runCase("plus15-r1", { render });
  const plusR2 = runCase("plus15-r2", { render });
  for (const { report, ask } of [plusR1, plusR2]) {
    const row = rowAt(report.rows, "甲", "2026-02-01");
    assert.equal(row.netMinor, 500, "同一计算返回 500");
    assert.ok(ask.answer.includes("甲店 2026-02-01：净额 500 分"), "问答可见 500");
    assert.ok(visibleRows(report.html).find((cells) => cells[1] === "甲" && cells[2] === "2026-02-01")?.[3] === "500", "报告可见 500");
  }
  assert.equal(rowAt(plusR1.report.rows, "甲", "2026-02-01").returnDisplayMinor, 1000);
  assert.equal(rowAt(plusR2.report.rows, "甲", "2026-02-01").returnDisplayMinor, null);
  assert.equal(plusR1.report.factVersion, "f3", "接续后事实版本独立于规则版本");
  assert.equal(plusR1.report.ruleVersion, "r1");
  const replay = runCase("baseline-r1", { render });
  assert.equal(replay.report.computeDigest, runCase("baseline-r1", { render }).report.computeDigest, "原 f1 原料重放不变，不被 f2/f3 变体污染");
});

test("09B-2 同会话换事实/换规则：受影响列变、无关列不变；许可或事实变化不复用旧缓存，无关门店/日期增量不进摘要；同键重放命中缓存", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const session = createComputeSession();
  const step = (label: string, raw: any, ruleVersion: string, request: any, authorization: any = AUTH) => {
    const res = runC1Pipeline({ raw, rules, ruleVersion, request, authorization, render, session });
    assert.equal(res.entries.report.status, "ok", `${label}: ${JSON.stringify(res.entries.report)}`);
    assert.equal(res.verification.ok, true, `${label} 同源`);
    return res;
  };
  const r1a = step("基线 r1", fixture("raw-c1"), "r1", EXPECTED.request);
  assert.equal(session.metrics().computeCalls, 1);
  const changed = step("换事实 f2", fixture("changed-c1"), "r1", EXPECTED.request);
  assert.equal(session.metrics().computeCalls, 2, "事实版本变化触发重算");
  assert.notEqual(changed.entries.report.computeDigest, r1a.entries.report.computeDigest);
  assert.equal(rowAt(changed.entries.report.rows, "甲", "2026-01-31").netMinor, 9500, "受影响行变化");
  assert.deepEqual(
    changed.entries.report.rows.filter((r: any) => !(r.store === "甲" && r.date === "2026-01-31")),
    r1a.entries.report.rows.filter((r: any) => !(r.store === "甲" && r.date === "2026-01-31")),
    "无关行不变",
  );
  const r1again = step("回到基线 r1", fixture("raw-c1"), "r1", EXPECTED.request);
  assert.equal(session.metrics().computeCalls, 2, "同键重放命中缓存，不重复精算");
  assert.equal(r1again.entries.report.computeDigest, r1a.entries.report.computeDigest);
  const r2 = step("换规则 r2", fixture("raw-c1"), "r2", EXPECTED.request);
  assert.equal(session.metrics().computeCalls, 3, "规则变化触发重算");
  assert.deepEqual(
    r2.entries.report.rows.map((r: any) => r.netMinor),
    r1a.entries.report.rows.map((r: any) => r.netMinor),
    "换规则净额列不变",
  );
  assert.notEqual(r2.entries.report.computeDigest, r1a.entries.report.computeDigest, "退货展示列变化");

  const narrowStore = { scope: "C", stores: ["甲"], dates: ["2026-01-31", "2026-02-01"] };
  const narrowDate = { scope: "C", stores: ["甲", "乙"], dates: ["2026-01-31"] };
  const ns = step("窄门店", fixture("raw-c1"), "r1", narrowStore);
  assert.equal(session.metrics().computeCalls, 4);
  const nsExtra = step("窄门店+无关乙增量", rawVariant("extra-yi"), "r1", narrowStore);
  assert.equal(session.metrics().computeCalls, 4, "无关门店增量在投影前排除，不改变获准投影，故不触发重算");
  assert.equal(nsExtra.entries.report.computeDigest, ns.entries.report.computeDigest, "无关门店增量不进摘要");
  assert.deepEqual(nsExtra.entries.report.rows, EXPECTED.cases["narrow-store-r1"].rows);
  assert.equal(JSON.stringify(nsExtra.entries.report).includes("999"), false, "无关增量金额不泄露");
  const nd = step("窄日期", fixture("raw-c1"), "r1", narrowDate);
  assert.equal(session.metrics().computeCalls, 5);
  const ndExtra = step("窄日期+无关 2 月 1 日增量", rawVariant("extra-0201"), "r1", narrowDate);
  assert.equal(session.metrics().computeCalls, 5, "请求日期外的销售在投影前排除，不触发重算");
  assert.equal(ndExtra.entries.report.computeDigest, nd.entries.report.computeDigest, "无关日期增量不进摘要");
  assert.equal(JSON.stringify(ndExtra.entries.report).includes("777"), false);

  const single = { scope: "C", stores: ["甲"], dates: ["2026-01-31"] };
  const wideAuth = { ...AUTH, dates: ["2026-01-31", "2026-02-01"] };
  const narrowAuth = { ...AUTH, dates: ["2026-01-31"] };
  const wide = step("r2 宽许可", fixture("raw-c1"), "r2", single, wideAuth);
  assert.equal(session.metrics().computeCalls, 6);
  assert.equal(rowAt(wide.entries.report.rows, "甲", "2026-01-31").returnDisplayMinor, 3000);
  const narrowed = runC1Pipeline({ raw: fixture("raw-c1"), rules, ruleVersion: "r2", request: single, authorization: narrowAuth, render, session, expectedCalls: 7 });
  assert.equal(session.metrics().computeCalls, 7, "许可范围变化即使投影相近也重算，不以旧缓存掩盖授权变化");
  assert.equal(narrowed.entries.report.status, "limited");
  assert.equal(rowAt(narrowed.entries.report.rows, "甲", "2026-01-31").returnDisplayState, "incomplete", "窄许可下不以局部值冒充完整");
  assert.deepEqual(limitationOf(narrowed.entries.report, "RETURN_ATTRIBUTION_SCOPE_LIMITED").dates, ["2026-01-31"]);
  const wideAgain = step("r2 宽许可恢复", fixture("raw-c1"), "r2", single, wideAuth);
  assert.equal(session.metrics().computeCalls, 7, "恢复同键许可命中缓存");
  assert.equal(wideAgain.entries.report.computeDigest, wide.entries.report.computeDigest);
});

test("09B-2 许可先行：拒绝时不读原料与规则、不算、不泄露、不覆盖；撤权使旧返回失效，恢复后重算同基线", async () => {
  const { render } = await loadRenderer(pkgRoot);
  let touched = 0;
  const guardedRaw = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "rows") {
          touched += 1;
          throw new Error("RAW_READ_BEFORE_AUTH");
        }
        return undefined;
      },
    },
  );
  const guardedRules = new Proxy([], {
    get(target, prop) {
      if (typeof prop === "string" && /^(map|filter|forEach|find|some|length)$/.test(prop)) {
        touched += 1;
        throw new Error("RULES_READ_BEFORE_AUTH");
      }
      return Reflect.get(target, prop);
    },
  });
  const deniedCases: Array<[any, string]> = [
    [{ status: "denied", scope: "C", purpose: "daily-net" }, "SCOPE_DENIED"],
    [null, "AUTHORIZATION_MISSING"],
    [{ status: "granted", scope: "D", purpose: "daily-net" }, "SCOPE_DENIED"],
    [{ status: "granted", scope: "C", purpose: "outreach" }, "PURPOSE_NOT_ALLOWED"],
    [{ ...AUTH, stores: ["乙"] }, "OBJECT_NOT_COVERED"],
    [{ ...AUTH, dates: ["2026-02-01"] }, "PERIOD_NOT_COVERED"],
    [{ ...AUTH, stores: [] }, "OBJECT_NOT_COVERED"],
  ];
  for (const [authorization, code] of deniedCases) {
    const session = createComputeSession();
    const res = runC1Pipeline({ raw: guardedRaw, rules: guardedRules, ruleVersion: "r1", request: EXPECTED.request, authorization, render, session });
    for (const output of [res.entries.report, res.entries.ask]) {
      assert.equal(output.status, "denied", `${code} status`);
      assert.equal(output.code, code, `${code} code`);
      assert.equal(output.rows, null, `${code} 不输出行`);
      assert.equal(output.html ?? null, null, `${code} 不渲染`);
      assert.equal(output.answer ?? null, null, `${code} 不生成问答`);
      assert.equal(output.provenance.rawTouched, false, `${code} 声明未读原料`);
      assert.equal(output.provenance.rulesTouched, false, `${code} 声明未读规则`);
    }
    assert.equal(session.metrics().computeCalls, 0, `${code} 不精算`);
    assert.equal(session.metrics().consumers.length, 0, `${code} 不登记消费`);
    assert.equal(touched, 0, `${code} 拒绝路径未触碰原料或规则`);
  }

  const session = createComputeSession();
  const first = runC1Pipeline({ raw: fixture("raw-c1"), rules: loadRules(), ruleVersion: "r1", request: EXPECTED.request, authorization: AUTH, render, session, expectedCalls: 1 });
  assert.equal(first.entries.report.status, "ok");
  assert.equal(session.metrics().consumers.length, 2, "both 模式一次登记报告与问答两端消费");
  const revoked = runC1Pipeline({ raw: fixture("raw-c1"), rules: loadRules(), ruleVersion: "r1", request: EXPECTED.request, authorization: { ...AUTH, status: "revoked" }, render, session });
  assert.equal(revoked.entries.ask.status, "denied");
  assert.equal(revoked.entries.ask.code, "SCOPE_REVOKED");
  assert.equal(session.metrics().consumers.length, 2, "撤权后没有新增消费，也未复用旧返回");
  const stale = runC1Pipeline({ raw: fixture("raw-c1"), rules: loadRules(), ruleVersion: "r1", request: EXPECTED.request, authorization: AUTH, render, session, expectedCalls: 2 });
  assert.equal(stale.entries.report.status, "ok");
  assert.equal(session.metrics().computeCalls, 2, "恢复许可后重算，不复用撤权前旧返回");
  assert.equal(stale.entries.report.computeDigest, first.entries.report.computeDigest, "重算结果与基线一致");
  assert.equal(stale.verification.ok, true);
  assert.equal(session.metrics().consumers.length, 4, "恢复后两端各自重新消费新返回");
  const oldRecord = lookupConsumptionRecord(first.entries.report);
  assert.equal(oldRecord.revoked, true, "撤权前的消费凭据已失效");
});

test("09B-2 弃用与拼装识别：跨会话同值、拼装同值对象均不认可；两端可见结果逐列对应同一冻结返回", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const s1 = createComputeSession();
  const s2 = createComputeSession();
  const first = runC1Pipeline({ raw: fixture("raw-c1"), rules: loadRules(), ruleVersion: "r1", request: EXPECTED.request, authorization: AUTH, render, session: s1, expectedCalls: 1 });
  const second = runC1Pipeline({ raw: fixture("changed-c1"), rules: loadRules(), ruleVersion: "r1", request: EXPECTED.request, authorization: AUTH, render, session: s2, expectedCalls: 1 });
  assert.equal(first.verification.ok, true);
  assert.equal(second.verification.ok, true);
  assert.notEqual(first.entries.report.computeDigest, second.entries.report.computeDigest, "换事实后摘要变化");
  const { verifySharedConsumption } = await import("../b03-2g-1/lab/verify-shared.mjs");
  const cross = verifySharedConsumption({ session: s2, expectedCalls: 1, outputs: [second.entries.report, first.entries.ask] });
  assert.equal(cross.ok, false, "跨会话旧问答不得与新报告拼成同源");
  assert.ok(cross.issues.some((i: any) => i.code === "DISCARDED_RETURN"));
  const fabricated = {
    kind: "ask",
    status: "ok",
    code: null,
    callId: second.entries.report.callId,
    computeDigest: second.entries.report.computeDigest,
    rows: structuredClone(second.entries.report.rows),
    sharedRows: structuredClone(second.entries.report.rows),
    limitations: structuredClone(second.entries.report.limitations),
    answer: second.entries.ask.answer,
  };
  const forged = verifySharedConsumption({ session: s2, expectedCalls: 1, outputs: [second.entries.report, fabricated] });
  assert.equal(forged.ok, false, "拼装同值对象无消费凭据，不认可");
  assert.ok(forged.issues.some((i: any) => i.code === "DISCARDED_RETURN"));
  const originalHtml = second.entries.report.html;
  // 原地改动报告 HTML（保留不可枚举的本会话消费凭据），核逐列核对能识别同行交换。
  const swapped = second.entries.report;
  const row = rowAt(swapped.rows, "甲", "2026-01-31");
  swapped.html = originalHtml.replace(`>${row.netMinor}</td><td>${row.returnDisplayMinor}<`, `>${row.returnDisplayMinor}</td><td>${row.netMinor}<`);
  assert.notEqual(swapped.html, originalHtml, "交换替换确实发生");
  const columnSwap = verifySharedConsumption({ session: s2, expectedCalls: 1, outputs: [swapped, second.entries.ask] });
  assert.equal(columnSwap.ok, false, "同一行交换净额与退货展示判失败");
  assert.ok(columnSwap.issues.some((i: any) => i.message.includes("可见列 netMinor")));
  swapped.html = originalHtml;
  assert.equal(verifySharedConsumption({ session: s2, expectedCalls: 1, outputs: [second.entries.report, second.entries.ask] }).ok, true, "恢复真实 HTML 后重新通过");
  const cells = visibleRows(second.entries.report.html);
  const expectedCells = expectedVisibleCells(EXPECTED.cases["changed-r1"].rows[0], "r1");
  assert.deepEqual(cells[0].slice(1, 6), expectedCells, "报告可见首行逐列等于独立预期");
  assert.ok(second.entries.ask.answer.includes("净额 9500 分") && second.entries.ask.answer.includes("退货展示 2500 分"), "问答可见变更后值");
  assert.equal(second.entries.report.html.includes("10000"), false, "旧值不残留在可见 HTML");
});

test("09B-2 分发隔离：本单目录与场景 C 参考件不进入最小包，08B/08C 实件路径保持只读引用", () => {
  const allowlist = readFileSync(join(repoRoot, "distribution/allowlist.json"), "utf8");
  for (const needle of ["tests/b03-2g-2", "tests/b03-2b", "tests/b03-2c", "tests/b03-2g-1"]) {
    assert.equal(allowlist.includes(needle), false, `${needle} 不在分发清单`);
  }
  assert.equal(existsSync(join(pkgRoot, "tests")), false, "包内无 tests 目录");
  const shipped = spawnSync("find", [pkgRoot, "-type", "f", "-name", "*.mjs"], { encoding: "utf8" }).stdout;
  assert.equal(shipped.includes("b03-2g-2"), false, "包内无本单运行模块");
  assert.equal(shipped.includes("transform-facts"), false, "包内无场景 C 参考转换");
});
