// B03-2G-2 返修专项（09B-2 单 R05～R07）：
// R05 按请求/目的/许可在完整链路限制访问与披露（外店、未知归属、跨范围、缩期恢复、合法跨日归因、r0/r2 受限、不污染已准结果）；
// R07 08C 行/列越窗限制进入报告 normalized 与可见 HTML、问答文本并核实际可见内容（拒绝误标、局部可用、恢复无残留，复用 10A）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "../b03-2f/ensure-package.ts";
import { loadRules } from "../b03-2c/c/local-rules.mjs";
import { createComputeSession, lookupConsumptionRecord } from "../b03-2g-1/lab/session.mjs";
import { loadRenderer } from "../b03-2g-1/lab/cli.mjs";
import { runC1Pipeline } from "./pipeline.mjs";

const pkgRoot = ensureMinimalPackage();
const cliPath = join(repoRoot, "tests/b03-2g-2/cli.mjs");
const rawC1 = () => JSON.parse(fs.readFileSync(join(repoRoot, "tests/b03-2b/fixtures/c1/raw-c1.json"), "utf8"));
const dates = ["2026-01-31", "2026-02-01"];
const fullRequest = { scope: "C", stores: ["甲", "乙"], dates };
const baseAuth = { scope: "C", status: "granted", purpose: "daily-net" };
const narrowRequest = { scope: "C", stores: ["甲"], dates: ["2026-01-31"] };
const narrowAuth = { ...baseAuth, stores: ["甲"], dates: ["2026-01-31"] };

const withoutSession = (res: any) => {
  const { session, ...rest } = res;
  return rest;
};
const visibleText = (html: string) => html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

function markedSyntheticRaw() {
  const raw = rawC1();
  raw.rows[5] = { ...raw.rows[5], id: "OUTSIDE_STORE_X", amountMinor: 9876541 };
  raw.rows[4] = { ...raw.rows[4], id: "OUTSIDE_DATE_Y", amountMinor: -931715 };
  return raw;
}

function assertNoLeak(value: unknown, markers = ["OUTSIDE_STORE_X", "9876541", "OUTSIDE_DATE_Y", "931715"]) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const marker of markers) assert.equal(text.includes(marker), false, `泄露未准明细标记 ${marker}`);
}

function writeJson(dir: string, name: string, value: unknown) {
  const p = join(dir, name);
  fs.writeFileSync(p, JSON.stringify(value), "utf8");
  return p;
}

function spawnCli(args: string[], cwd: string) {
  const res = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8", timeout: 30_000 });
  assert.equal(res.error, undefined);
  return { status: res.status, stdout: res.stdout, json: JSON.parse(res.stdout) };
}

test("R05 窄授权 API 全链路（facts/decision/computeFacts/provenance/两端）不泄露外店与未准期间 ID/金额，覆盖 all consumers 与 r0/r2 受限", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const raw = markedSyntheticRaw();

  const r2 = runC1Pipeline({ raw, rules, request: narrowRequest, authorization: narrowAuth, ruleVersion: "r2", render });
  assert.equal(r2.entries.report.status, "limited");
  assert.equal(r2.entries.ask.status, "limited");
  assert.equal(r2.verification.ok, true);
  assert.equal(r2.entries.report.rows.length, 1);
  assert.equal(r2.entries.report.rows[0].netMinor, 10000, "局部净额仍可用");
  assert.equal(r2.entries.report.rows[0].returnDisplayState, "incomplete", "缩期许可下展示留空不以局部冒充完整");
  assert.equal(r2.facts.events.every((e: any) => e.store === "甲" && e.date === "2026-01-31"), true, "facts 只含获准范围事件");
  assert.equal(JSON.stringify(r2.decision).includes("OUTSIDE"), false);
  assert.equal(JSON.stringify(r2.entries.report.provenance).includes("OUTSIDE"), false);
  assertNoLeak(withoutSession(r2));

  const r1 = runC1Pipeline({ raw, rules, request: narrowRequest, authorization: narrowAuth, ruleVersion: "r1", render });
  assert.equal(r1.entries.report.status, "ok");
  assert.equal(r1.entries.report.rows[0].returnDisplayMinor, 2000);
  assert.equal(r1.verification.ok, true);
  assertNoLeak(withoutSession(r1));

  for (const consumers of ["report", "ask"] as const) {
    for (const ver of ["r1", "r2", "r0"]) {
      const one = runC1Pipeline({ raw, rules, request: narrowRequest, authorization: narrowAuth, ruleVersion: ver, render, consumers });
      assertNoLeak(withoutSession(one), ["OUTSIDE_STORE_X", "9876541", "OUTSIDE_DATE_Y", "931715"]);
      assert.equal(Object.keys(one.entries).length, 1);
      assert.ok(one.entries[consumers], "单端输出按请求消费者给出");
    }
  }
});

test("R05 CLI 窄授权与异常路径：stdout 与成功文件均只含已准范围，r0 未决与跨范围零计算且不泄露", () => {
  const dir = makeTempDir("sfde-2g2-r05-cli-");
  const rawPath = writeJson(dir, "raw.json", markedSyntheticRaw());
  const reqPath = writeJson(dir, "req.json", narrowRequest);
  const authPath = writeJson(dir, "auth.json", narrowAuth);
  const base = [
    "--raw", rawPath, "--request", reqPath, "--authorization", authPath,
    "--package-root", pkgRoot,
  ];
  // r2 窄许可：limited 退出 2，不写出 --out，stdout 无越界明细
  const outR2 = join(dir, "r2.json");
  const r2 = spawnCli([...base, "--rule-version", "r2", "--consumer", "both", "--out", outR2], dir);
  assert.equal(r2.status, 2);
  assert.equal(fs.existsSync(outR2), false);
  assertNoLeak(r2.stdout);

  // r1 窄许可：ok 退出 0，--out 文件与 --render-out HTML 均无乙店/2 月 1 日事件 ID/金额
  const outR1 = join(dir, "r1.json");
  const htmlR1 = join(dir, "r1.html");
  const r1 = spawnCli([...base, "--rule-version", "r1", "--consumer", "both", "--out", outR1, "--render-out", htmlR1], dir);
  assert.equal(r1.status, 0, r1.stdout);
  const written = JSON.parse(fs.readFileSync(outR1, "utf8"));
  assert.equal(written.report.rows.length, 1);
  assert.equal(written.report.rows[0].store, "甲");
  assert.equal(written.report.rows[0].date, "2026-01-31");
  assert.equal(written.report.rows[0].netMinor, 10000);
  assertNoLeak(fs.readFileSync(outR1, "utf8"));
  assertNoLeak(fs.readFileSync(htmlR1, "utf8"));
  assert.equal(visibleText(fs.readFileSync(htmlR1, "utf8")).includes("乙店"), false);
  assertNoLeak(r1.stdout);

  // r0 未决：整批停止退出 2、computeCalls=0，stdout 不泄露未准 ID/金额
  const r0 = spawnCli([...base, "--rule-version", "r0", "--consumer", "both"], dir);
  assert.equal(r0.status, 2);
  assert.equal(r0.json.summary.computeCalls, 0);
  assert.equal(r0.json.summary.statuses[0].code, "RULE_PENDING");
  assertNoLeak(r0.stdout);

  // scope 不匹配（请求与许可同为 DUMMY）：零计算、无 facts/decision 暴露、无明细泄露
  const dummyReq = writeJson(dir, "dummy-req.json", { ...narrowRequest, scope: "DUMMY" });
  const dummyAuth = writeJson(dir, "dummy-auth.json", { ...baseAuth, scope: "DUMMY" });
  const cross = spawnCli([
    "--raw", rawPath, "--request", dummyReq, "--authorization", dummyAuth,
    "--rule-version", "r2", "--consumer", "both", "--package-root", pkgRoot, "--out", join(dir, "cross.json"),
  ], dir);
  assert.equal(cross.status, 2);
  assert.equal(cross.json.summary.computeCalls, 0);
  assertNoLeak(cross.stdout);
  assert.equal(fs.existsSync(join(dir, "cross.json")), false);
});

test("R05 外店改号/外店冲突/外店重号不污染已准门店：行值、摘要、对账与缓存命中均不变，明细不外泄", () => {
  const rules = loadRules();
  const reqStores = { scope: "C", stores: ["甲"], dates };
  const authStores = { ...baseAuth, stores: ["甲"] };
  for (const ver of ["r1", "r2"]) {
    const session = createComputeSession();
    const clean = runC1Pipeline({ raw: rawC1(), rules, request: reqStores, authorization: authStores, ruleVersion: ver, session });
    assert.equal(clean.entries.report.status, "ok");
    const callsAfterClean = session.metrics().computeCalls;

    // 1. 外店改金额并带标记 ID
    const v1 = rawC1();
    v1.rows.push({ id: "YI_MARK_AMOUNT", revision: "1", store: "乙", date: "2026-01-31", type: "sale", amountMinor: 7777771, originalSaleDate: null });
    const r1 = runC1Pipeline({ raw: v1, rules, request: reqStores, authorization: authStores, ruleVersion: ver, session });
    assert.equal(r1.entries.report.status, "ok");
    assert.deepEqual(r1.entries.report.rows, clean.entries.report.rows);
    assert.equal(r1.entries.report.computeDigest, clean.entries.report.computeDigest, "外店增量不改已准摘要");
    assert.equal(session.metrics().computeCalls, callsAfterClean, "外店增量不触发重算");

    // 2. 外店与甲同 id 重号异值（试图制造全局冲突），外店自身同修订冲突
    const v2 = rawC1();
    v2.rows.push(
      { id: "a", revision: "1", store: "乙", date: "2026-01-31", type: "sale", amountMinor: 6666661, originalSaleDate: null },
      { id: "a", revision: "1", store: "乙", date: "2026-01-31", type: "sale", amountMinor: 6666662, originalSaleDate: null },
      { id: "YI_CONFLICT", revision: "1", store: "乙", date: "2026-01-31", type: "sale", amountMinor: 888881, originalSaleDate: null },
      { id: "YI_CONFLICT", revision: "1", store: "乙", date: "2026-01-31", type: "sale", amountMinor: 888882, originalSaleDate: null },
    );
    const r2 = runC1Pipeline({ raw: v2, rules, request: reqStores, authorization: authStores, ruleVersion: ver, session });
    assert.equal(r2.entries.report.status, "ok", "外店冲突不得使已准门店结果变为 limited");
    assert.deepEqual(r2.entries.report.rows, clean.entries.report.rows, "外店同号冲突不得挤掉已准门店事件 a");
    assert.equal(r2.entries.report.computeDigest, clean.entries.report.computeDigest);
    assert.deepEqual(r2.facts.reconciliation, clean.facts.reconciliation, "对账只反映授权范围内原料");
    assert.deepEqual(r2.decision.stopped, clean.decision.stopped, "外店冲突/越窗不产生本范围裁决停止");
    assert.equal(session.metrics().computeCalls, callsAfterClean, "外店变化不进入批次缓存键");
    assertNoLeak(withoutSession(r2), ["6666661", "6666662", "888881", "888882", "YI_CONFLICT"]);
  }
});

test("R05 未知归属门店（null/空串/空白/非字符串）与跨范围：零明细泄露、受控受限或零计算拒绝，CLI 不写出", () => {
  const rules = loadRules();
  for (const storeVal of [null, "", "   ", 12345]) {
    const raw = rawC1();
    raw.rows.push({ id: "MYSTERY_STORE_ROW", revision: "1", store: storeVal, date: "2026-01-31", type: "sale", amountMinor: 555666777, originalSaleDate: null });
    const res = runC1Pipeline({ raw, rules, request: narrowRequest, authorization: narrowAuth, ruleVersion: "r1" });
    assert.equal(res.entries.report.status, "limited", `归属不明(${String(storeVal)}) 不能静默丢弃后报 ok`);
    assert.equal(res.entries.report.rows[0].netMinor, 10000, "异常行不计入已准净额");
    assertNoLeak(withoutSession(res), ["MYSTERY_STORE_ROW", "555666777"]);
    assert.ok(res.entries.ask.answer.includes("限制"), "问答披露受限");
  }

  const dir = makeTempDir("sfde-2g2-r05-mystery-");
  const rawM = rawC1();
  rawM.rows.push({ id: "MYSTERY_STORE_ROW", revision: "1", store: null, date: "2026-01-31", type: "sale", amountMinor: 555666777, originalSaleDate: null });
  const rawPath = writeJson(dir, "raw.json", rawM);
  const sentinel = join(dir, "keep.json");
  fs.writeFileSync(sentinel, "KEEP", "utf8");
  const cli = spawnCli([
    "--raw", rawPath, "--request", writeJson(dir, "req.json", narrowRequest), "--authorization", writeJson(dir, "auth.json", narrowAuth),
    "--rule-version", "r1", "--consumer", "both", "--package-root", pkgRoot, "--out", sentinel,
  ], dir);
  assert.equal(cli.status, 2);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "KEEP");
  assertNoLeak(cli.stdout, ["MYSTERY_STORE_ROW", "555666777"]);

  // 函数级跨范围与 CLI 跨范围一致：request.scope 与原料 scope 不符时不暴露 facts/decision
  const crossApi = runC1Pipeline({
    raw: markedSyntheticRaw(), rules, request: { ...narrowRequest, scope: "D" }, authorization: { ...narrowAuth, scope: "D" }, ruleVersion: "r1",
  });
  assert.equal(crossApi.session.metrics().computeCalls, 0);
  assert.equal(crossApi.facts, null);
  assert.equal(crossApi.decision, null);
  assert.equal(crossApi.computeFacts, null);
  assertNoLeak(withoutSession(crossApi));
});

test("R05 缩期限制与恢复 + 合法跨日归因：宽许可跨日 2/1 退货归集 1/31，缩期留空不泄露 2/1 明细，恢复摘要回基线", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const raw = rawC1();
  raw.rows[4] = { ...raw.rows[4], id: "CROSS_DAY_D" };
  const session = createComputeSession();
  const wideAuth = { ...baseAuth, stores: ["甲"], dates };
  const req = { scope: "C", stores: ["甲"], dates: ["2026-01-31"] };
  const run = (authorization: unknown, r: unknown = raw) =>
    runC1Pipeline({ raw: r, rules, request: req, authorization, ruleVersion: "r2", render, session });

  const wide1 = run(wideAuth);
  assert.equal(wide1.entries.report.status, "ok");
  assert.equal(wide1.entries.report.rows[0].returnDisplayMinor, 3000, "合法跨日归因：2/1 退货 1000 归集到原销售日 1/31");
  assert.equal(wide1.computeFacts.events.some((e: any) => e.id === "CROSS_DAY_D"), true, "跨日退货实际进入精算输入");

  const narrow = run(narrowAuth);
  assert.equal(narrow.entries.report.status, "limited");
  assert.equal(narrow.entries.report.rows[0].netMinor, 10000, "净额局部可用");
  assert.equal(narrow.entries.report.rows[0].returnDisplayState, "incomplete");
  assert.equal(narrow.entries.report.rows[0].returnDisplayMinor, null);
  assert.ok(narrow.entries.ask.answer.includes("RETURN_ATTRIBUTION_SCOPE_LIMITED"));
  assertNoLeak(withoutSession(narrow), ["CROSS_DAY_D"]);

  // 未准期间（2/1）的金额变化不得改变窄许可下的已准结果或触发重算
  const tamperedRaw = structuredClone(raw);
  tamperedRaw.rows[4].amountMinor = -123456789;
  const callsBeforeTamper = session.metrics().computeCalls;
  const narrowTamper = run(narrowAuth, tamperedRaw);
  assert.equal(narrowTamper.entries.report.computeDigest, narrow.entries.report.computeDigest, "未准期间金额变化不改窄许可摘要");
  assert.equal(session.metrics().computeCalls, callsBeforeTamper, "未准期间变化不触发重算（缓存命中同一获准投影）");

  const wide2 = run(wideAuth);
  assert.equal(wide2.entries.report.status, "ok");
  assert.equal(wide2.entries.report.computeDigest, wide1.entries.report.computeDigest, "恢复宽许可后摘要回到基线、无残留");
  assert.equal(visibleText(wide2.entries.report.html).includes("RETURN_ATTRIBUTION_SCOPE_LIMITED"), false, "可见 HTML 无缩期限制残留");
  assert.equal(wide2.entries.ask.answer.includes("RETURN_ATTRIBUTION_SCOPE_LIMITED"), false, "问答无缩期限制残留");
});

function rowWindowRaw() {
  const raw = rawC1();
  raw.rows.find((r: any) => r.id === "c").date = "2026-01-30";
  return raw;
}

function columnWindowRaw() {
  const raw = rawC1();
  raw.rows.find((r: any) => r.id === "d").originalSaleDate = "2026-01-30";
  return raw;
}

function visibleTableRows(html: string): string[][] {
  const text = visibleText(html);
  const tbody = text.slice(text.indexOf("<tbody>"), text.indexOf("</tbody>"));
  const trs = tbody.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  return trs.map((tr) => [...tr.matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].map((m) => m[1].trim()));
}

test("R07 独立改事件日越窗：报告 normalized 与 10A 可见 HTML 均标 limited 与代码（非内嵌 JSON），局部可用、恢复无残留", async () => {
  const { render, from } = await loadRenderer(pkgRoot);
  assert.ok(from.includes("build/packages/") && from.endsWith("tools/lib/result/render.mjs"), "复用包内 10A 渲染器");
  const rules = loadRules();
  const baseline = runC1Pipeline({ raw: rawC1(), rules, request: fullRequest, authorization: baseAuth, ruleVersion: "r2", render });
  assert.equal(baseline.entries.report.status, "ok");

  for (const session of [undefined, createComputeSession()]) {
    const tag = session ? "外部会话" : "自建会话";
    const x = runC1Pipeline({ raw: rowWindowRaw(), rules, request: fullRequest, authorization: baseAuth, ruleVersion: "r2", render, session });
    assert.equal(x.decision.stopped[0].code, "OUT_OF_WINDOW");
    assert.equal(x.entries.report.status, "limited", `${tag} 外层 status`);
    assert.equal(x.entries.report.normalized.status, "limited", `${tag} normalized.status`);
    const vis = visibleText(x.entries.report.html);
    assert.ok(vis.includes("受限（limited）"), `${tag} 可见 HTML 显示受限状态：${vis.match(/状态：[^ ｜]+/)?.[0]}`);
    assert.equal(vis.includes("状态：ok"), false, `${tag} 可见 HTML 不得写 ok`);
    assert.ok(vis.includes("OUT_OF_WINDOW"), `${tag} 可见 HTML 显示裁决代码（非仅内嵌 JSON）`);
    assert.ok(x.entries.ask.answer.includes("OUT_OF_WINDOW") && x.entries.ask.answer.includes("适用裁决限制"));
    assert.equal(x.verification.ok, true, `${tag} 同源与可见核验通过：${JSON.stringify(x.verification.issues)}`);
    // 局部可用：窗口内事件行值按 08C 投影照常计算（c 被行级停算排除，其余行不受影响）
    assert.deepEqual(
      x.entries.report.rows.map((r: any) => [r.store, r.date, r.netMinor]),
      [["甲", "2026-01-31", 12000], ["甲", "2026-02-01", -1000], ["乙", "2026-01-31", null], ["乙", "2026-02-01", 0]],
    );
    if (!session) {
      const frozen = lookupConsumptionRecord(x.entries.report).result;
      assert.deepEqual(x.entries.report.rows, frozen.rows, "报告行就是会话冻结返回，非事后改外层");
    }

    // 同会话恢复：回到基线原料后两端与可见内容完全恢复、摘要等于基线
    const back = runC1Pipeline({ raw: rawC1(), rules, request: fullRequest, authorization: baseAuth, ruleVersion: "r2", render, session: x.session });
    assert.equal(back.entries.report.status, "ok");
    assert.equal(back.entries.report.normalized.status, "ok");
    assert.ok(visibleText(back.entries.report.html).includes("状态：ok"));
    assert.equal(visibleText(back.entries.report.html).includes("OUT_OF_WINDOW"), false, "恢复后可见 HTML 无越窗代码残留");
    assert.equal(back.entries.ask.answer.includes("OUT_OF_WINDOW"), false, "恢复后问答无越窗代码残留");
    assert.equal(back.entries.report.computeDigest, baseline.entries.report.computeDigest);
    assert.equal(back.verification.ok, true);
  }
});

test("R07 仅 d 原销售日改为 1/30（列越窗）：两端可见披露限制与原因，拒绝把局部展示冒充完整，净额可用、恢复无残留", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const baseline = runC1Pipeline({ raw: rawC1(), rules, request: fullRequest, authorization: baseAuth, ruleVersion: "r2", render });

  for (const session of [undefined, createComputeSession()]) {
    const tag = session ? "外部会话" : "自建会话";
    const x = runC1Pipeline({ raw: columnWindowRaw(), rules, request: fullRequest, authorization: baseAuth, ruleVersion: "r2", render, session });
    assert.equal(x.decision.stopped[0].code, "ORIGINAL_SALE_DATE_OUT_OF_WINDOW");
    assert.equal(x.decision.displayComplete, false);
    assert.equal(x.entries.report.status, "limited");
    assert.equal(x.entries.report.normalized.status, "limited");
    const vis = visibleText(x.entries.report.html);
    assert.ok(vis.includes("受限（limited）") && vis.includes("ORIGINAL_SALE_DATE_OUT_OF_WINDOW"), `${tag} 可见 HTML 披露限制码与受限状态`);
    assert.equal(vis.includes("状态：ok"), false);
    assert.ok(x.entries.ask.answer.includes("ORIGINAL_SALE_DATE_OUT_OF_WINDOW"));
    assert.equal(x.verification.ok, true, `${tag} 同源核验通过：${JSON.stringify(x.verification.issues)}`);

    // 局部可用：净额列保留（d 的净额仍可算）
    assert.deepEqual(x.entries.report.rows.map((r: any) => r.netMinor), [10000, -1000, null, 0]);
    if (!session) {
      // 自建会话中 compute 覆盖层同步了展示限制：展示留空而非把局部 2000 当完整展示
      for (const row of x.entries.report.rows.filter((r: any) => r.store === "甲")) {
        assert.equal(row.returnDisplayState, "incomplete");
        assert.equal(row.returnDisplayMinor, null);
      }
      const cells = visibleTableRows(x.entries.report.html);
      assert.equal(cells[0][3], "10000");
      assert.equal(cells[0][4], "限制：展示留空（完整性待核）", "可见表格展示列显示限制留空");
      assert.ok(cells[0][6].includes("ORIGINAL_SALE_DATE_OUT_OF_WINDOW"), "可见状态列标注裁决限制码");
    }

    // 同会话恢复干净原料：展示与基线一致、可见内容无限制残留
    const back = runC1Pipeline({ raw: rawC1(), rules, request: fullRequest, authorization: baseAuth, ruleVersion: "r2", render, session: x.session });
    assert.equal(back.entries.report.status, "ok");
    assert.equal(back.entries.report.rows[0].returnDisplayMinor, 3000);
    assert.equal(back.entries.report.computeDigest, baseline.entries.report.computeDigest);
    assert.equal(visibleText(back.entries.report.html).includes("ORIGINAL_SALE_DATE_OUT_OF_WINDOW"), false);
    assert.equal(back.entries.ask.answer.includes("ORIGINAL_SALE_DATE_OUT_OF_WINDOW"), false);
    assert.equal(back.verification.ok, true);
  }
});

test("R07 单端与 CLI：行/列越窗受限在 report/ask 单端与 CLI stdout 可见且不写出，恢复后写出正常", async () => {
  const rules = loadRules();
  const { render } = await loadRenderer(pkgRoot);
  for (const consumers of ["report", "ask"] as const) {
    for (const [kind, raw] of [["row", rowWindowRaw()], ["col", columnWindowRaw()]] as const) {
      const res = runC1Pipeline({ raw, rules, request: fullRequest, authorization: baseAuth, ruleVersion: "r2", render, consumers });
      const code = kind === "row" ? "OUT_OF_WINDOW" : "ORIGINAL_SALE_DATE_OUT_OF_WINDOW";
      const entry = res.entries[consumers];
      assert.equal(entry.status, "limited");
      assert.equal(entry.normalized ? entry.normalized.status : "limited", "limited");
      const visiblePart = consumers === "report" ? visibleText(entry.html) : entry.answer;
      assert.ok(visiblePart.includes(code), `${consumers} 单端可见内容含 ${code}`);
      if (consumers === "report") assert.ok(visiblePart.includes("受限（limited）"));
    }
  }

  const dir = makeTempDir("sfde-2g2-r07-cli-");
  const reqPath = writeJson(dir, "req.json", fullRequest);
  const authPath = writeJson(dir, "auth.json", baseAuth);
  const outPath = join(dir, "out.json");
  const htmlPath = join(dir, "out.html");
  fs.writeFileSync(outPath, "OLD-JSON", "utf8");
  fs.writeFileSync(htmlPath, "OLD-HTML", "utf8");

  for (const [name, raw] of [["row", rowWindowRaw()], ["col", columnWindowRaw()]] as const) {
    const rawPath = writeJson(dir, `raw-${name}.json`, raw);
    const res = spawnCli([
      "--raw", rawPath, "--request", reqPath, "--authorization", authPath, "--rules-dir", join(repoRoot, "tests/b03-2c/c/rules"),
      "--rule-version", "r2", "--consumer", "both", "--package-root", pkgRoot, "--out", outPath, "--render-out", htmlPath,
    ], dir);
    assert.equal(res.status, 2, "受限结果不写出");
    assert.equal(fs.readFileSync(outPath, "utf8"), "OLD-JSON");
    assert.equal(fs.readFileSync(htmlPath, "utf8"), "OLD-HTML");
    assert.equal(res.json.summary.ok, false);
    assert.equal(fs.readdirSync(dir).some((n) => n.startsWith(".sfde-")), false, "无暂存文件残留");
  }

  const cleanRawPath = writeJson(dir, "raw-clean.json", rawC1());
  const ok = spawnCli([
    "--raw", cleanRawPath, "--request", reqPath, "--authorization", authPath, "--rules-dir", join(repoRoot, "tests/b03-2c/c/rules"),
    "--rule-version", "r2", "--consumer", "both", "--package-root", pkgRoot, "--out", outPath, "--render-out", htmlPath,
  ], dir);
  assert.equal(ok.status, 0, "恢复后写出正常");
  const written = JSON.parse(fs.readFileSync(outPath, "utf8"));
  assert.equal(written.report.status, "ok");
  assert.equal(written.report.rows[0].returnDisplayMinor, 3000);
  assert.equal(visibleText(fs.readFileSync(htmlPath, "utf8")).includes("OUT_OF_WINDOW"), false);
});
