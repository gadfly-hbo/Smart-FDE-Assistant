// B03-2G-1 (09B-1) · C1 形状独立隔离小样：一份精确计算、报告与查询两个入口消费同一返回。
// 覆盖：独立预期（包内 T05 verify compare）与手算一致、单位/版本、缺失/空/零区分、未决/范围不符/冲突/类型拒绝、
// 改规则只动相关展示、缺原单关联保留净额标限制、改输入两端同变与恢复、调用计数/初值同值旁路识别、
// 无权不消费、撤回与恢复、包外 CLI 可换输入与拒绝零副作用。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, readJson, repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "../b03-2f/ensure-package.ts";
import { computeDailyNet, ComputeError } from "./lab/compute.mjs";
import { createComputeSession } from "./lab/session.mjs";
import { runReport } from "./lab/report.mjs";
import { runAsk } from "./lab/ask.mjs";
import { verifySharedConsumption } from "./lab/verify-shared.mjs";
import { loadRenderer } from "./lab/cli.mjs";

const pkgRoot = ensureMinimalPackage();
const lab = join(repoRoot, "tests/b03-2g-1/lab");
const inp = (name: string) => readJson(join(lab, "input", `${name}.json`));
const exp = (name: string) => readJson(join(lab, "expected", `${name}.json`));
const RULES = readJson(join(lab, "expected/rules.json"));

function runT05(actualRows: unknown, expectedRows: unknown, tag: string) {
  const dir = makeTempDir(`sfde-2g1-t05-${tag}-`);
  writeFileSync(join(dir, "actual.json"), `${JSON.stringify(actualRows, null, 2)}\n`);
  writeFileSync(join(dir, "expected.json"), `${JSON.stringify(expectedRows, null, 2)}\n`);
  writeFileSync(join(dir, "rules.json"), `${JSON.stringify(RULES, null, 2)}\n`);
  writeFileSync(
    join(dir, "request.json"),
    `${JSON.stringify(
      {
        contractVersion: 1,
        requestId: `b03-2g1-${tag}`,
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

function countCompute(inner = computeDailyNet) {
  const state = { calls: 0 };
  const fn = (args: any) => {
    state.calls += 1;
    return inner(args);
  };
  return { fn, state };
}

function pairOn(factsName: string, ruleName: string, requestName = "request", authName = "auth-granted") {
  return {
    facts: inp(factsName),
    rule: inp(ruleName),
    request: inp(requestName),
    authorization: inp(authName),
  };
}

function rowAt(rows: any[], store: string, date: string) {
  const row = rows.find((r) => r.store === store && r.date === date);
  assert.ok(row, `row ${store} ${date} present`);
  return row;
}

test("09B-1 T04 独立预期：r1、r2、加量、零退货、缺原单关联五套结果与手算预期逐行一致且通过包内 T05", () => {
  const cases = [
    ["facts-c1", "rule-r1", "expected-r1", "ok"],
    ["facts-c1", "rule-r2", "expected-r2", "ok"],
    ["facts-c1-change", "rule-r1", "expected-change-r1", "ok"],
    ["facts-c1-zero-return", "rule-r1", "expected-zero-return-r1", "ok"],
    ["facts-c1-missing-link", "rule-r2", "expected-missing-link-r2", "limited"],
  ] as const;
  for (const [factsName, ruleName, expectedName, expectedStatus] of cases) {
    const { facts, rule, request } = pairOn(factsName, ruleName);
    const result = computeDailyNet({ facts, rule, request });
    assert.equal(result.status, expectedStatus, `${expectedName} status`);
    assert.deepEqual(result.rows, exp(expectedName), `${expectedName} 逐行等于独立手算`);
    const t05 = runT05(result.rows, exp(expectedName), expectedName);
    assert.equal(t05.status, "ok", `${expectedName} T05 status: ${JSON.stringify(t05.issues)}`);
    assert.equal(t05.data.mismatchCount, 0);
  }
});

test("09B-1 单位与版本可核：分、币种与事实/规则版本独立；错单位与零当缺失均被 T05 判失败", () => {
  const r1 = computeDailyNet({ facts: inp("facts-c1"), rule: inp("rule-r1"), request: inp("request") });
  const r2 = computeDailyNet({ facts: inp("facts-c1"), rule: inp("rule-r2"), request: inp("request") });
  assert.equal(r1.unit, "minor");
  assert.equal(r1.currency, "CNY");
  assert.equal(r1.factVersion, "f1");
  assert.equal(r1.ruleVersion, "r1");
  assert.equal(r2.factVersion, "f1", "改规则不改变事实版本");
  assert.equal(r2.ruleVersion, "r2");
  assert.notEqual(r1.computeDigest, r2.computeDigest);

  const wrongUnit = runT05(r1.rows, exp("expected-r1-wrong-unit"), "wrong-unit");
  assert.equal(wrongUnit.status, "failed", "元/分混用不被静默换算");
  assert.ok(wrongUnit.data.mismatchCount >= 4);
  assert.ok(wrongUnit.data.differences.some((d: any) => d.field === "netMinor" && d.kind === "value_mismatch"));

  const zeroAsMissing = runT05(r1.rows, exp("expected-r1-zero-as-missing"), "zero-as-missing");
  assert.equal(zeroAsMissing.status, "failed", "已核零 0 与缺失 null 分开");
  assert.ok(zeroAsMissing.data.differences.some((d: any) => d.field === "netMinor"));
});

test("09B-1 区分缺失、留空、真实零、重发与覆盖受限；显式空请求与非数组输入拒绝", () => {
  const base = computeDailyNet({ facts: inp("facts-c1"), rule: inp("rule-r1"), request: inp("request") });
  const yi0131 = rowAt(base.rows, "乙", "2026-01-31");
  assert.equal(yi0131.netMinor, null, "无已核事件是缺失而非 0");
  assert.equal(yi0131.netState, "missing");
  const yi = rowAt(base.rows, "乙", "2026-02-01");
  assert.equal(yi.netMinor, 0);
  assert.equal(yi.netState, "observed");
  assert.equal(yi.returnDisplayMinor, null);
  assert.equal(yi.returnDisplayState, "empty");

  const zero = computeDailyNet({ facts: inp("facts-c1-zero-return"), rule: inp("rule-r1"), request: inp("request") });
  assert.equal(rowAt(zero.rows, "乙", "2026-02-01").returnDisplayMinor, 0);
  assert.equal(rowAt(zero.rows, "乙", "2026-02-01").returnDisplayState, "observed");

  const resend = computeDailyNet({ facts: inp("facts-c1-resend"), rule: inp("rule-r1"), request: inp("request") });
  assert.equal(resend.collapsedDuplicateEvents, 1);
  assert.equal(resend.eventsApplied, base.eventsApplied);
  assert.deepEqual(resend.rows, base.rows, "同 id 同修订同内容重发只计一次，结果与基线相同");

  const limited = computeDailyNet({ facts: inp("facts-c1-issues"), rule: inp("rule-r1"), request: inp("request") });
  assert.equal(limited.status, "limited", "issues 非空不可假装全量");
  assert.ok(limited.limitations.some((l: any) => l.code === "FACTS_ISSUES"));
  assert.deepEqual(limited.rows, base.rows);

  const badRequests: Array<[any, string]> = [
    [inp("request-empty-stores"), "REQUEST_EMPTY"],
    [{ scope: "C", stores: "甲", dates: ["2026-01-31"] }, "REQUEST_INVALID"],
    [{ scope: "C", dates: ["2026-01-31"] }, "REQUEST_INVALID"],
  ];
  for (const [request, code] of badRequests) {
    assert.throws(() => computeDailyNet({ facts: inp("facts-c1"), rule: inp("rule-r1"), request }), (e: any) => e instanceof ComputeError && e.code === code);
  }
  assert.throws(
    () => computeDailyNet({ facts: { ...inp("facts-c1"), events: undefined }, rule: inp("rule-r1"), request: inp("request") }),
    (e: any) => e.code === "FACTS_EVENTS_INVALID",
  );
  assert.throws(
    () => computeDailyNet({ facts: { ...inp("facts-c1"), currency: "cny" }, rule: inp("rule-r1"), request: inp("request") }),
    (e: any) => e.code === "FACTS_CURRENCY_INVALID",
  );
});

test("09B-1 反例先拒绝：未决 r0、范围不符、生效闭区间外、同 id 冲突、类型/符号错与未知基准不默认成功", () => {
  const baseFacts = inp("facts-c1");
  const req = inp("request");
  const badSign = structuredClone(baseFacts);
  badSign.events[2].amountMinor = 1500;
  const nonInt = structuredClone(baseFacts);
  nonInt.events[0].amountMinor = 1.5;
  const overflow = structuredClone(baseFacts);
  overflow.events[0].amountMinor = Number.MAX_SAFE_INTEGER + 1;
  const wrongType = { ...inp("rule-r1"), returnBasis: 123 };
  const cases: Array<[any, any, any, string]> = [
    [baseFacts, inp("rule-r0-pending"), req, "RULE_PENDING"],
    [baseFacts, inp("rule-scope-d"), req, "SCOPE_MISMATCH"],
    [baseFacts, inp("rule-r1"), inp("request-out-of-range"), "DATE_OUT_OF_RULE_RANGE"],
    [inp("facts-c1-conflict"), inp("rule-r1"), req, "EVENT_CONFLICT"],
    [inp("facts-c1-type-error"), inp("rule-r1"), req, "EVENT_AMOUNT_INVALID"],
    [badSign, inp("rule-r1"), req, "EVENT_SIGN_INVALID"],
    [nonInt, inp("rule-r1"), req, "EVENT_AMOUNT_INVALID"],
    [overflow, inp("rule-r1"), req, "EVENT_AMOUNT_INVALID"],
    [baseFacts, inp("rule-r1-unknown-basis"), req, "BASIS_UNSUPPORTED"],
    [baseFacts, wrongType, req, "BASIS_UNSUPPORTED"],
    [baseFacts, { ...inp("rule-r1"), status: "draft" }, req, "RULE_STATUS_INVALID"],
  ];
  for (const [facts, rule, request, code] of cases) {
    const session = createComputeSession();
    const report = runReport({ session, facts, rule, request, authorization: inp("auth-granted"), render: null });
    const ask = runAsk({ session, facts, rule, request, authorization: inp("auth-granted") });
    for (const out of [report, ask]) {
      assert.equal(out.status, "error", `${code} 状态为 error`);
      assert.equal(out.code, code, `${code} 错误码`);
      assert.equal(out.computeDigest, null, `${code} 不产生结果摘要`);
      assert.equal(out.rows, null, `${code} 不输出半套行`);
    }
    assert.equal(session.metrics().computeCalls, 0, `${code} 拒绝时不执行正式计算`);
  }
});

test("09B-1 两入口消费同一返回：只算一次，同一 callId/摘要，报告用包内 10A 渲染且不改写值，问答同源", async () => {
  const { render, from } = await loadRenderer(pkgRoot);
  assert.ok(from.endsWith("tools/lib/result/render.mjs"), `复用包内 10A 渲染器：${from}`);
  assert.ok(from.includes("build/packages/"), "渲染器来自实际构建包而非源码替代品");

  const counter = countCompute();
  const session = createComputeSession({ compute: counter.fn });
  const input = pairOn("facts-c1", "rule-r1");
  const report = runReport({ session, ...input, render });
  const ask = runAsk({ session, ...input, question: "甲、乙当日净额与退货展示是多少？" });
  const reportAgain = runReport({ session, ...input, render });

  assert.equal(report.status, "ok");
  assert.equal(ask.status, "ok");
  assert.equal(counter.state.calls, 1, "同批两入口（含再次调用）只执行一次精确计算");
  assert.equal(session.metrics().computeCalls, 1);
  assert.equal(report.callId, ask.callId);
  assert.equal(report.computeDigest, ask.computeDigest);
  assert.equal(reportAgain.computeDigest, report.computeDigest);
  const check = verifySharedConsumption({ session, expectedCalls: 1, outputs: [report, ask] });
  assert.equal(check.ok, true, JSON.stringify(check.issues));
  assert.deepEqual(report.rows, ask.rows, "两个入口的行完全一致");

  assert.ok(report.html.includes("18300") && report.html.includes("2500"), "10A HTML 含实际净额数值");
  assert.ok(report.html.includes("分"), "10A HTML 标出分的单位");
  assert.ok(report.html.includes("无已核事件") && report.html.includes("留空"), "10A HTML 区分缺失与留空");
  assert.ok(ask.answer.includes("净额 18300 分") && ask.answer.includes("退货展示 1500 分"), "问答值来自同一返回");
  assert.ok(ask.answer.includes("净额 0 分") && ask.answer.includes("无退货展示"));
  const embedded = report.html.split('<script type="application/json" id="sfde-result">')[1].split("</script>")[0];
  assert.equal(JSON.parse(embedded).rows[0].values.netMinor, 18300);
});

test("09B-1 改当地规则只动相关展示：r1→r2 净额不变、退货展示分布变；缺原单关联保留净额并标限制，恢复规则复原", () => {
  const facts = inp("facts-c1");
  const request = inp("request");
  const r1 = computeDailyNet({ facts, rule: inp("rule-r1"), request });
  const r2 = computeDailyNet({ facts, rule: inp("rule-r2"), request });

  assert.deepEqual(
    r1.rows.map((r: any) => [r.store, r.date, r.netMinor, r.netState]),
    r2.rows.map((r: any) => [r.store, r.date, r.netMinor, r.netState]),
    "净额及其状态完全不变",
  );
  assert.equal(rowAt(r2.rows, "甲", "2026-01-31").returnDisplayMinor, 4000);
  assert.equal(rowAt(r2.rows, "甲", "2026-02-01").returnDisplayMinor, null);
  assert.equal(rowAt(r2.rows, "甲", "2026-02-01").returnDisplayState, "empty");
  for (const row of r2.rows.filter((r: any) => r.store === "乙")) {
    assert.deepEqual(row, rowAt(r1.rows, row.store, row.date), "乙店不受本次规则改动影响");
  }

  const unlinkedFacts = inp("facts-c1-missing-link");
  const limited = computeDailyNet({ facts: unlinkedFacts, rule: inp("rule-r2"), request });
  assert.equal(limited.status, "limited");
  assert.deepEqual(limited.rows.map((r: any) => r.netMinor), r2.rows.map((r: any) => r.netMinor), "缺原单关联时净额全部保留");
  for (const row of limited.rows.filter((r: any) => r.store === "甲")) {
    assert.equal(row.returnDisplayState, "incomplete");
    assert.equal(row.returnDisplayMinor, null, "不完整展示不冒充完整数值");
  }
  const limitation = limited.limitations.find((l: any) => l.code === "RETURN_ORIGINAL_LINK_MISSING");
  assert.ok(limitation);
  assert.deepEqual(limitation.eventIds, ["jia-return-0201"]);
  assert.equal(limitation.pendingReturnMinor, 2500);
  assert.deepEqual(limitation.attributableReturnMinorByDate, { "2026-01-31": 1500 }, "保留可归集的局部信息");

  const r1Unlinked = computeDailyNet({ facts: unlinkedFacts, rule: inp("rule-r1"), request });
  assert.equal(r1Unlinked.computeDigest, r1.computeDigest, "r1 不依赖原销售日，缺关联不影响 r1");
  const restored = computeDailyNet({ facts, rule: inp("rule-r2"), request });
  assert.equal(restored.computeDigest, r2.computeDigest, "恢复规则输入后回到 r2 基线");
});

test("09B-1 改变返回两端同向更新并恢复原结果；初值同值的调用后弃用旁路被计数与值差识别", () => {
  const baseInput = pairOn("facts-c1", "rule-r1");
  const s0 = createComputeSession();
  const r0 = runReport({ session: s0, ...baseInput, render: null });
  const a0 = runAsk({ session: s0, ...baseInput });

  const s1 = createComputeSession();
  const changeInput = pairOn("facts-c1-change", "rule-r1");
  const r1 = runReport({ session: s1, ...changeInput, render: null });
  const a1 = runAsk({ session: s1, ...changeInput });
  assert.notEqual(r1.computeDigest, r0.computeDigest, "上游改变后返回摘要变化");
  assert.equal(r1.computeDigest, a1.computeDigest);
  assert.equal(rowAt(r1.rows, "甲", "2026-02-01").netMinor, -1000);
  assert.equal(rowAt(a1.rows, "甲", "2026-02-01").netMinor, -1000);
  assert.equal(rowAt(r1.rows, "甲", "2026-02-01").returnDisplayMinor, 2500, "只新增销售不改退货展示");
  assert.equal(verifySharedConsumption({ session: s1, expectedCalls: 1, outputs: [r1, a1] }).ok, true);

  const s2 = createComputeSession();
  const r2 = runReport({ session: s2, ...baseInput, render: null });
  const a2 = runAsk({ session: s2, ...baseInput });
  assert.equal(r2.computeDigest, r0.computeDigest, "恢复原输入后摘要与基线一致");
  assert.deepEqual(a2.rows, a0.rows);

  // 旁路反例：问答端调用了会话，但丢弃返回、用旧的本地事实重算；初值碰巧相同。
  const counter = countCompute();
  const s3 = createComputeSession({ compute: counter.fn });
  const sharedReport = runReport({ session: s3, ...baseInput, render: null });
  const staleFacts = structuredClone(baseInput.facts);
  const bypassRecompute = (stale: any, shared: any) => {
    const local = counter.fn({ facts: stale, rule: baseInput.rule, request: baseInput.request });
    return {
      kind: "ask",
      status: "ok",
      code: null,
      computeDigest: local.computeDigest,
      callId: shared.callId,
      rows: local.rows,
      sharedRows: shared.rows,
    };
  };
  const bypassInitial = bypassRecompute(staleFacts, sharedReport);
  assert.deepEqual(bypassInitial.rows, sharedReport.rows, "初值同值，单看数值无法发现旁路");
  assert.equal(counter.state.calls, 2, "旁路多算了一次（会话 1 次 + 旁路重算 1 次）");

  const s4 = createComputeSession({ compute: counter.fn });
  const changedReport = runReport({ session: s4, ...changeInput, render: null });
  const sharedAsk = runAsk({ session: s4, ...changeInput });
  const staleAsk = bypassRecompute(staleFacts, changedReport);
  assert.notDeepEqual(staleAsk.rows, changedReport.rows, "旁路未随上游变化");
  assert.deepEqual(sharedAsk.rows, changedReport.rows);
  assert.equal(verifySharedConsumption({ session: s4, expectedCalls: 1, outputs: [changedReport, sharedAsk] }).ok, true);
  const bypassCheck = verifySharedConsumption({ session: s4, expectedCalls: 1, outputs: [changedReport, staleAsk] });
  assert.equal(bypassCheck.ok, false);
  assert.ok(bypassCheck.issues.some((i: any) => i.code === "DISCARDED_RETURN" || i.code === "DIGEST_MISMATCH"));
  const sessionCalls = s3.metrics().computeCalls + s4.metrics().computeCalls;
  assert.equal(sessionCalls, 2, "两个正确会话各只算一次");
  assert.equal(counter.state.calls, 4, `正确会话 2 次之外，旁路额外重算了 2 次（总 ${counter.state.calls} 次）`);
  assert.ok(counter.state.calls > sessionCalls, "调用计数能识别旁路的额外计算");
});

test("09B-1 无权不消费、撤权不读旧返回、恢复后重算同基线", () => {
  const deniedCases: Array<[any, string]> = [
    [inp("auth-denied"), "SCOPE_DENIED"],
    [inp("auth-null"), "AUTHORIZATION_MISSING"],
    [inp("auth-empty-stores"), "OBJECT_NOT_COVERED"],
    [{ status: "granted", scope: "D", purpose: "daily-net" }, "SCOPE_DENIED"],
    [{ status: "granted", scope: "C", purpose: "outreach" }, "PURPOSE_NOT_ALLOWED"],
  ];
  for (const [authorization, code] of deniedCases) {
    const session = createComputeSession();
    const common = { ...pairOn("facts-c1", "rule-r1"), authorization };
    const report = runReport({ session, ...common, render: null });
    const ask = runAsk({ session, ...common });
    assert.equal(report.status, "denied");
    assert.equal(report.code, code);
    assert.equal(ask.status, "denied");
    assert.equal(report.rows, null);
    assert.equal(ask.answer, null);
    assert.equal(report.html, null);
    assert.equal(session.metrics().computeCalls, 0, "无权不触发计算");
    assert.equal(session.metrics().consumers.length, 0, "无权不登记消费");
  }

  const input = pairOn("facts-c1", "rule-r1");
  const session = createComputeSession();
  const firstReport = runReport({ session, ...input, render: null });
  assert.equal(session.metrics().computeCalls, 1);

  const revoked = runAsk({ session, ...input, authorization: inp("auth-revoked") });
  assert.equal(revoked.status, "denied");
  assert.equal(revoked.code, "SCOPE_REVOKED");
  assert.equal(revoked.rows, null);
  assert.equal(revoked.computeDigest, null);
  assert.equal(session.metrics().consumers.length, 1, "撤权后没有消费旧返回");

  const recoveredAsk = runAsk({ session, ...input, authorization: inp("auth-granted") });
  assert.equal(recoveredAsk.status, "ok");
  assert.equal(session.metrics().computeCalls, 2, "恢复许可后重算，不复用撤回前旧返回");
  assert.equal(recoveredAsk.computeDigest, firstReport.computeDigest, "重算结果与基线一致");
  const recoveredReport = runReport({ session, ...input, render: null });
  assert.equal(session.metrics().computeCalls, 2, "恢复后同批仍只算一次");
  assert.equal(verifySharedConsumption({ session, expectedCalls: 2, outputs: [recoveredReport, recoveredAsk] }).ok, true);
});

test("09B-1 CLI 在包外目录可换输入运行两入口：结果一致；拒绝/未决/无权退出非零且不改既有文件、不建新文件", () => {
  const cli = join(lab, "cli.mjs");
  const outRoot = makeTempDir("sfde-2g1-cli-outside-");
  const outDir = join(outRoot, "输出 目录");
  const mk = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: outRoot, encoding: "utf8", timeout: 30_000 });
  const baseArgs = (facts: string, rule: string) => [
    "--facts", join(lab, `input/${facts}.json`),
    "--rule", join(lab, `input/${rule}.json`),
    "--request", join(lab, "input/request.json"),
    "--package-root", pkgRoot,
  ];
  const auth = (name: string) => ["--authorization", join(lab, `input/${name}.json`)];

  const reportPath = join(outDir, "报告.json");
  const htmlPath = join(outDir, "报告.html");
  const askPath = join(outDir, "问答.json");
  const rep = mk([...baseArgs("facts-c1", "rule-r1"), ...auth("auth-granted"), "--consumer", "report", "--out", reportPath, "--render-out", htmlPath]);
  assert.equal(rep.status, 0, `report CLI exit 0: ${rep.stdout} ${rep.stderr}`);
  const ask = mk([...baseArgs("facts-c1", "rule-r1"), ...auth("auth-granted"), "--consumer", "ask", "--out", askPath]);
  assert.equal(ask.status, 0, `ask CLI exit 0: ${ask.stdout}`);
  const repJson = readJson(reportPath);
  const askJson = readJson(askPath);
  assert.equal(repJson.computeDigest, askJson.computeDigest);
  assert.equal(repJson.sessionMetrics.computeCalls, 1);
  assert.deepEqual(repJson.rows, askJson.rows);
  const htmlBefore = readFileSync(htmlPath, "utf8");
  const before = readFileSync(reportPath, "utf8");
  assert.ok(htmlBefore.includes("18300"));
  const unchangedTarget = join(outDir, "未生成.json");

  const explicitCases = [
    { label: "无权", facts: "facts-c1", rule: "rule-r1", auth: "auth-denied", code: "SCOPE_DENIED" },
    { label: "撤权", facts: "facts-c1", rule: "rule-r1", auth: "auth-revoked", code: "SCOPE_REVOKED" },
    { label: "未决规则", facts: "facts-c1", rule: "rule-r0-pending", auth: "auth-granted", code: "RULE_PENDING" },
    { label: "范围不符", facts: "facts-c1", rule: "rule-scope-d", auth: "auth-granted", code: "SCOPE_MISMATCH" },
    { label: "类型错", facts: "facts-c1-type-error", rule: "rule-r1", auth: "auth-granted", code: "EVENT_AMOUNT_INVALID" },
  ];
  for (const item of explicitCases) {
    const res = mk([
      ...baseArgs(item.facts, item.rule),
      ...auth(item.auth),
      "--consumer", "report",
      "--out", reportPath,
      "--render-out", htmlPath,
    ]);
    assert.equal(res.status, 2, `${item.label} 退出码 2`);
    const summary = JSON.parse(res.stdout);
    assert.equal(summary.ok, false);
    assert.equal(summary.code, item.code);
    assert.equal(summary.computeDigest, null);
    assert.equal(summary.computeCalls, 0);
    assert.equal(summary.written.length, 0);
    assert.equal(readFileSync(reportPath, "utf8"), before, `${item.label} 既有输出保持不变`);
    assert.equal(readFileSync(htmlPath, "utf8"), htmlBefore, `${item.label} 既有 HTML 未被覆盖`);
    assert.equal(existsSync(unchangedTarget), false);
  }
  const toNew = mk([
    ...baseArgs("facts-c1", "rule-r1"),
    ...auth("auth-denied"),
    "--consumer", "ask",
    "--out", unchangedTarget,
  ]);
  assert.equal(toNew.status, 2);
  assert.equal(existsSync(unchangedTarget), false, "拒绝时不新建输出文件");
  const neverDir = join(outRoot, "拒绝时不应创建的目录");
  const toNewDir = mk([
    ...baseArgs("facts-c1", "rule-r0-pending"),
    ...auth("auth-granted"),
    "--consumer", "report",
    "--out", join(neverDir, "out.json"),
  ]);
  assert.equal(toNewDir.status, 2);
  assert.equal(existsSync(neverDir), false, "拒绝时不创建输出目录，零业务写入");

  const r2Out = join(outDir, "规则r2.json");
  const r2Res = mk([
    ...baseArgs("facts-c1", "rule-r2"),
    ...auth("auth-granted"),
    "--consumer", "ask",
    "--out", r2Out,
  ]);
  assert.equal(r2Res.status, 0);
  const r2Direct = computeDailyNet({ facts: inp("facts-c1"), rule: inp("rule-r2"), request: inp("request") });
  assert.deepEqual(readJson(r2Out).rows, r2Direct.rows, "换规则输入后输出与直接计算一致");
});
