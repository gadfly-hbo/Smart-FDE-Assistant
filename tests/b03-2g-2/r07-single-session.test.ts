// B03-2G-2 R07 单点收尾专项：单会话承担全部计算、冻结消费、缓存、计数与撤权。
// 覆盖默认自建 / 调用方默认会话 / 调用方自定义 compute 会话，原句柄与沿 result.session 句柄两种方式，
// 正常→已知越窗→真缺失→同时存在→恢复→撤权→重授全序列及任一入口撤权、不当复用反例、其他会话隔离。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "../b03-2f/ensure-package.ts";
import { loadRules } from "../b03-2c/c/local-rules.mjs";
import { computeDailyNet } from "../b03-2g-1/lab/compute.mjs";
import { createComputeSession, lookupConsumptionRecord } from "../b03-2g-1/lab/session.mjs";
import { normalizeForRender } from "../b03-2g-1/lab/report.mjs";
import { verifySharedConsumption } from "../b03-2g-1/lab/verify-shared.mjs";
import { loadRenderer } from "../b03-2g-1/lab/cli.mjs";
import { runC1Pipeline } from "./pipeline.mjs";

const pkgRoot = ensureMinimalPackage();
const jan = "2026-01-31";
const feb = "2026-02-01";
const req = { scope: "C", stores: ["甲", "乙"], dates: [jan, feb] };
const auth = { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲", "乙"], dates: [jan, feb] };
const rules = loadRules();

const rawBase = () => {
  const raw = JSON.parse(fs.readFileSync(join(repoRoot, "tests/b03-2b/fixtures/c1/raw-c1.json"), "utf8"));
  raw.rows.push({ id: "bRet", revision: "1", store: "乙", date: feb, type: "return", amountMinor: -421, originalSaleDate: jan, package: "补包" });
  return raw;
};
const setOsd = (raw: any, id: string, osd: string | null) => {
  raw.rows.find((r: any) => r.id === id).originalSaleDate = osd;
  return raw;
};
const vNormal = () => rawBase();
const vKnown = () => setOsd(rawBase(), "c", "2026-01-29");
const vMissing = () => setOsd(rawBase(), "d", null);
const vMixed = () => setOsd(setOsd(rawBase(), "c", "2026-01-29"), "d", null);
const vCrossMixed = () => setOsd(setOsd(rawBase(), "c", "2026-01-29"), "bRet", null);

const visibleText = (html: string) => String(html).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
const visibleTableRows = (html: string): string[][] => {
  const text = visibleText(html);
  const tbody = text.slice(text.indexOf("<tbody>"), text.indexOf("</tbody>"));
  const trs = tbody.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  return trs.map((tr) => [...tr.matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].map((m) => m[1].trim()));
};

interface StepExpect {
  status: "ok" | "limited";
  outWin: boolean;
  linkMissing: boolean;
  linkIds: string[];
  incompleteStores: string[];
}

function assertSingleSessionStep(res: any, root: any, foreign: any, baselineRows: any[], exp: StepExpect) {
  const label = `${exp.outWin ? "越窗" : ""}${exp.linkMissing ? "缺失" : ""}${exp.status === "ok" ? "正常" : ""}`;
  const { report, ask } = res.entries;
  assert.equal(res.session, root, `${label}: result.session 必须等于唯一原会话`);
  assert.equal(report.status, exp.status, `${label}: report.status`);
  assert.equal(ask.status, exp.status, `${label}: ask.status`);
  assert.equal(report.normalized.status, exp.status, `${label}: normalized.status`);

  const recReport = lookupConsumptionRecord(report);
  const recAsk = lookupConsumptionRecord(ask);
  assert.ok(recReport && recAsk, `${label}: 两端均有真实消费凭据`);
  assert.equal(recReport.session, root, `${label}: 报告消费记录属于 root 会话`);
  assert.equal(recAsk.session, root, `${label}: 问答消费记录属于 root 会话`);
  assert.equal(recReport.revoked, false);
  assert.equal(recAsk.revoked, false);
  const fr = recReport.result;
  assert.ok(fr && Object.isFrozen(fr) && Object.isFrozen(fr.rows) && Object.isFrozen(fr.limitations), `${label}: 会话冻结返回深冻结`);
  assert.equal(recAsk.result, fr, `${label}: 两端消费同一冻结对象`);
  assert.equal(report.computeDigest, fr.computeDigest);
  assert.equal(ask.computeDigest, fr.computeDigest);
  assert.equal(report.callId, ask.callId, `${label}: 两端同一次计算 callId`);

  assert.equal(report.rows === fr.rows, false, `${label}: 返回行是隔离副本`);
  assert.deepEqual(report.rows, fr.rows, `${label}: report.rows 未事后改动冻结返回`);
  assert.deepEqual(report.sharedRows, fr.rows);
  assert.deepEqual(ask.rows, fr.rows);
  assert.deepEqual(report.normalized.rows, normalizeForRender(fr).rows, `${label}: normalized.rows 与冻结返回一致`);
  assert.deepEqual(report.normalized.computeBasis, normalizeForRender(fr).computeBasis);
  assert.deepEqual(report.normalized.excluded, normalizeForRender(fr).excluded);
  assert.deepEqual(ask.limitations, fr.limitations);
  for (const s of normalizeForRender(fr).limitations) {
    assert.ok(report.normalized.limitations.includes(s), `${label}: normalized.limitations 保留冻结限制说明`);
  }

  assert.equal(res.verification?.ok, true, `${label}: 管线同源核验通过 ${JSON.stringify(res.verification?.issues)}`);
  assert.equal(verifySharedConsumption({ session: root, outputs: [report, ask] }).ok, true, `${label}: 原句柄核验通过`);
  assert.equal(verifySharedConsumption({ session: res.session, outputs: [report, ask] }).ok, true, `${label}: 返回句柄核验通过`);
  assert.equal(verifySharedConsumption({ session: foreign, outputs: [report, ask] }).ok, false, `${label}: 跨会话句柄不得冒充同源`);

  const visHtml = visibleText(report.html);
  const visText = visHtml.replace(/<[^>]+>/g, " ");
  if (exp.status === "limited") {
    assert.ok(visHtml.includes("受限（limited）") && !visHtml.includes("状态：ok"), `${label}: 可见 HTML 显示受限而非 ok`);
  } else {
    assert.ok(visHtml.includes("状态：ok"), `${label}: 恢复后可见 HTML 显示 ok`);
  }
  for (const s of [visText, ask.answer]) {
    assert.equal(s.includes("ORIGINAL_SALE_DATE_OUT_OF_WINDOW"), exp.outWin, `${label}: 越窗原因披露准确性`);
    assert.equal(s.includes("RETURN_ORIGINAL_LINK_MISSING"), exp.linkMissing, `${label}: 缺原单关联码披露准确性`);
    assert.equal(s.includes("MISSING_ORIGINAL_SALE_DATE"), exp.linkMissing, `${label}: 裁决缺原销售日码披露准确性`);
    assert.equal(s.includes("退货缺原单关联"), exp.linkMissing, `${label}: 缺原单关联文案披露准确性`);
  }
  const frCodes = fr.limitations.map((l: any) => l.code);
  assert.equal(frCodes.includes("ORIGINAL_SALE_DATE_OUT_OF_WINDOW"), exp.outWin, `${label}: 冻结限制含越窗码当且仅当已知越窗`);
  assert.equal(frCodes.includes("MISSING_ORIGINAL_SALE_DATE"), exp.linkMissing, `${label}: 冻结限制含裁决缺失码当且仅当真缺失`);
  const linkLims = fr.limitations.filter((l: any) => l.code === "RETURN_ORIGINAL_LINK_MISSING");
  assert.deepEqual(
    linkLims.flatMap((l: any) => l.eventIds ?? []).sort(),
    [...exp.linkIds].sort(),
    `${label}: RETURN_ORIGINAL_LINK_MISSING 只归因真实缺失事件，不混入已知越窗事件`,
  );

  const cells = visibleTableRows(report.html);
  assert.equal(cells.length, report.rows.length);
  report.rows.forEach((row: any, i: number) => {
    const baseRow = baselineRows[i];
    assert.equal(row.netMinor, baseRow.netMinor, `${label}: 净额保留不被清空或伪造`);
    assert.equal(row.netState, baseRow.netState, `${label}: 净额状态与基线一致`);
    if (exp.incompleteStores.includes(row.store)) {
      assert.equal(row.returnDisplayState, "incomplete", `${label}: 受影响列 ${row.store} 标 incomplete`);
      assert.equal(row.returnDisplayMinor, null, `${label}: 受影响列展示留空不以局部值冒充完整`);
    } else {
      assert.equal(row.returnDisplayState, baseRow.returnDisplayState, `${label}: 无关门店展示状态不变`);
      assert.equal(row.returnDisplayMinor, baseRow.returnDisplayMinor, `${label}: 无关门店展示数值不变`);
    }
    const expectedNet = row.netMinor === null ? "缺失" : String(row.netMinor);
    const expectedDisp =
      row.returnDisplayState === "incomplete"
        ? "限制：展示留空（完整性待核）"
        : row.returnDisplayState === "empty"
          ? "留空（无退货）"
          : String(row.returnDisplayMinor);
    assert.equal(cells[i][3], expectedNet, `${label}: 可见表格净额单元格与冻结一致`);
    assert.equal(cells[i][4], expectedDisp, `${label}: 可见表格展示单元格与冻结一致`);
    if (row.returnDisplayState === "incomplete") {
      assert.ok(!cells[i][6].includes("退货展示已核"), `${label}: 受限行状态列不声称退货展示已核`);
    }
  });
  return fr;
}

test("R07 单会话七阶段序列：默认自建 / 外部默认 / 外部自定义 compute × 原句柄 / 返回句柄，逐步核验与缓存命中", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const foreign = createComputeSession();
  const warm = runC1Pipeline({ raw: vNormal(), rules, request: req, authorization: auth, ruleVersion: "r2", render, session: foreign });
  assert.equal(warm.verification.ok, true, "预热反例用其他会话，确保其 computeCalls > 0");

  for (const kind of ["self-built", "caller-default", "caller-custom"] as const) {
    for (const mode of ["pin", "chain"] as const) {
      let customCalls = 0;
      const computeInputs: any[] = [];
      function customCompute(args: any) {
        customCalls += 1;
        computeInputs.push(args.facts);
        return computeDailyNet(args);
      }
      let root: any = kind === "self-built" ? null : createComputeSession(kind === "caller-custom" ? { compute: customCompute } : undefined);
      let cursor: any = root;
      let expectedCalls = 0;
      const step = (raw: any) => {
        const passSession = kind === "self-built" && root === null ? undefined : mode === "pin" ? root : cursor;
        const res = runC1Pipeline({ raw, rules, request: req, authorization: auth, ruleVersion: "r2", render, session: passSession });
        if (root === null) root = res.session;
        cursor = res.session;
        return res;
      };

      // 1. 正常
      const normal = step(vNormal());
      expectedCalls = 1;
      assert.equal(root.metrics().computeCalls, expectedCalls);
      const baseRows = normal.entries.report.rows.map((r: any) => ({ ...r }));
      const baseFr = assertSingleSessionStep(normal, root, foreign, baseRows, {
        status: "ok", outWin: false, linkMissing: false, linkIds: [], incompleteStores: [],
      });
      assert.equal(baseRows[0].returnDisplayMinor, 3000, "甲 jan 基线展示 3000");
      assert.equal(baseRows[2].returnDisplayMinor, 421, "乙 jan 基线展示 421");
      const pureBase = computeDailyNet({ facts: normal.computeFacts, rule: normal.rule, request: req, authorization: auth });
      assert.equal(baseFr.computeDigest, pureBase.computeDigest, "干净基线冻结摘要与纯 computeDailyNet 完全一致");
      const baseCallId = normal.entries.report.callId;

      // 2. 已知越窗
      const known = step(vKnown());
      expectedCalls = 2;
      assert.equal(root.metrics().computeCalls, expectedCalls);
      assert.equal(root, known.session);
      const knownFr = assertSingleSessionStep(known, root, foreign, baseRows, {
        status: "limited", outWin: true, linkMissing: false, linkIds: [], incompleteStores: ["甲"],
      });
      const knownCallId = known.entries.report.callId;

      // 同输入重放命中（深拷贝同内容，非同一 raw 引用）：callId 与冻结对象均复用
      const knownReplay = step(vKnown());
      assert.equal(root.metrics().computeCalls, expectedCalls, "同输入重放命中原会话缓存");
      assert.equal(knownReplay.entries.report.callId, knownCallId);
      assertSingleSessionStep(knownReplay, root, foreign, baseRows, {
        status: "limited", outWin: true, linkMissing: false, linkIds: [], incompleteStores: ["甲"],
      });
      assert.equal(lookupConsumptionRecord(knownReplay.entries.report).result, knownFr, "同输入重放返回同一冻结对象");

      // 3. 真缺失（紧接已知越窗：越窗码必须消失，缺原单原因准确出现）
      const missing = step(vMissing());
      expectedCalls = 3;
      assert.equal(root.metrics().computeCalls, expectedCalls);
      assertSingleSessionStep(missing, root, foreign, baseRows, {
        status: "limited", outWin: false, linkMissing: true, linkIds: ["d"], incompleteStores: ["甲"],
      });

      // 4. 两者并存（同店越窗 c + 缺失 d，展示完整原因且缺失清单只含 d）
      const mixed = step(vMixed());
      expectedCalls = 4;
      assert.equal(root.metrics().computeCalls, expectedCalls);
      assertSingleSessionStep(mixed, root, foreign, baseRows, {
        status: "limited", outWin: true, linkMissing: true, linkIds: ["d"], incompleteStores: ["甲"],
      });
      // 不当拼装/混用旧入口拒绝：不同步骤 report/ask 拼接不被认可
      assert.equal(verifySharedConsumption({ session: root, outputs: [mixed.entries.report, known.entries.ask] }).ok, false, "新报告拼旧问答判失败");
      assert.equal(verifySharedConsumption({ session: root, outputs: [known.entries.report, mixed.entries.ask] }).ok, false, "旧报告拼新问答判失败");

      // 跨店并存（乙真缺失 bRet + 甲已知越窗 c，两侧归属互不串扰）
      const cross = step(vCrossMixed());
      expectedCalls = 5;
      assert.equal(root.metrics().computeCalls, expectedCalls);
      assertSingleSessionStep(cross, root, foreign, baseRows, {
        status: "limited", outWin: true, linkMissing: true, linkIds: ["bRet"], incompleteStores: ["甲", "乙"],
      });

      // 5. 恢复：命中原干净基线缓存（同一冻结对象与 callId），无残留原因
      const back = step(vNormal());
      assert.equal(root.metrics().computeCalls, expectedCalls, "恢复命中原基线缓存，不重复精算");
      assert.equal(back.entries.report.callId, baseCallId, "恢复命中原基线 callId");
      const backFr = assertSingleSessionStep(back, root, foreign, baseRows, {
        status: "ok", outWin: false, linkMissing: false, linkIds: [], incompleteStores: [],
      });
      assert.equal(backFr, baseFr, "恢复冻结对象与基线完全同一引用");

      // 恢复后再进已知越窗仍命中该计划原缓存，再恢复仍命中基线原缓存（沿结果句柄继续亦同）
      const knownBack = step(vKnown());
      assert.equal(root.metrics().computeCalls, expectedCalls);
      assert.equal(lookupConsumptionRecord(knownBack.entries.report).result, knownFr, "再次进入相同已知越窗命中原越窗缓存");
      assert.equal(knownBack.entries.report.callId, knownCallId);
      assertSingleSessionStep(knownBack, root, foreign, baseRows, {
        status: "limited", outWin: true, linkMissing: false, linkIds: [], incompleteStores: ["甲"],
      });
      const back2 = step(vNormal());
      assert.equal(root.metrics().computeCalls, expectedCalls);
      assertSingleSessionStep(back2, root, foreign, baseRows, {
        status: "ok", outWin: false, linkMissing: false, linkIds: [], incompleteStores: [],
      });
      assert.equal(lookupConsumptionRecord(back2.entries.report).result, baseFr);

      // 6 & 7. 撤权与重授在主序列中再走一遍（原句柄与返回句柄两种通道）
      const beforeRevokeCalls = root.metrics().computeCalls;
      const revoked = runC1Pipeline({
        raw: vNormal(), rules, request: req, authorization: { ...auth, status: "revoked" }, ruleVersion: "r2", render,
        session: mode === "pin" ? root : back2.session,
      });
      assert.equal(revoked.session, root);
      assert.equal(revoked.entries.report.status, "denied");
      assert.equal(revoked.entries.ask.status, "denied");
      assert.equal(lookupConsumptionRecord(normal.entries.report).revoked, true, "基线旧凭据已失效");
      assert.equal(lookupConsumptionRecord(known.entries.report).revoked, true, "越窗旧凭据已失效");
      assert.equal(verifySharedConsumption({ session: root, outputs: [normal.entries.report, normal.entries.ask] }).ok, false);
      assert.equal(verifySharedConsumption({ session: root, outputs: [back.entries.report, back.entries.ask] }).ok, false);
      assert.equal(root.metrics().computeCalls, beforeRevokeCalls, "撤权不精算");
      // 无关会话 foreign 仍不受撤权影响
      assert.equal(verifySharedConsumption({ session: foreign, outputs: [warm.entries.report, warm.entries.ask] }).ok, true);

      const regrant = runC1Pipeline({
        raw: vNormal(), rules, request: req, authorization: auth, ruleVersion: "r2", render,
        session: mode === "pin" ? root : revoked.session,
      });
      assert.equal(regrant.session, root);
      assert.equal(regrant.entries.report.status, "ok");
      assertSingleSessionStep(regrant, root, foreign, baseRows, {
        status: "ok", outWin: false, linkMissing: false, linkIds: [], incompleteStores: [],
      });
      assert.notEqual(lookupConsumptionRecord(regrant.entries.report).result, baseFr, "重授必须重算出新冻结对象");
      assert.notEqual(regrant.entries.report.callId, baseCallId);
      assert.equal(root.metrics().computeCalls, beforeRevokeCalls + 1, "重授只重算一次");
      assert.equal(lookupConsumptionRecord(normal.entries.report).revoked, true, "旧凭据不因重授复活");

      if (kind === "caller-custom") {
        assert.equal(customCalls, root.metrics().computeCalls, "调用方自定义 compute 与 session computeCalls 严格同步（未绕过、无重复精算）");
        for (const f of computeInputs) {
          assert.equal(Object.getOwnPropertySymbols(f).length, 0, "传给自定义 compute 的 facts 不含内部覆盖 Symbol");
          assert.ok(f.events.every((e: any) => typeof e.id === "string" && typeof e.revision === "string"), "传给自定义 compute 的事件全是真实业务事件，无伪事件标记");
        }
      }
    }
  }
});

test("R07 不当复用拒绝：同精算投影不同停算 ID 不串缓存，A/B/A 正反顺序取当次裁决且保留原键重放命中", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const dd = "2026-01-30";
  const authWide = { ...auth, dates: [dd, jan, feb] };
  const withStop = (id: string) => {
    const raw = rawBase();
    raw.rows.push({ ...raw.rows[4], id, date: dd, package: "批次Z", amountMinor: -777, originalSaleDate: jan });
    return raw;
  };
  for (const external of [false, true]) {
    for (const mode of ["pin", "chain"] as const) {
      const runIn = (raw: any, sessionArg?: any) =>
        runC1Pipeline({ raw, rules, request: req, authorization: authWide, ruleVersion: "r2", render, ...(sessionArg ? { session: sessionArg } : {}) });
      const c0 = external ? runIn(rawBase(), createComputeSession()) : runIn(rawBase());
      const realRoot = c0.session;
      let cursor = realRoot;
      const runSeq = (raw: any) => {
        const res = runIn(raw, mode === "pin" ? realRoot : cursor);
        cursor = res.session;
        return res;
      };
      const a1 = runSeq(withStop("STOP-A"));
      const cleanMid = runSeq(rawBase());
      const a2 = runSeq(withStop("STOP-A"));
      assert.equal(a1.session, realRoot);
      assert.equal(cleanMid.entries.report.callId, c0.entries.report.callId, "中间恢复干净命中原干净缓存");
      assert.equal(lookupConsumptionRecord(cleanMid.entries.report).result, lookupConsumptionRecord(c0.entries.report).result);
      assert.equal(a2.entries.report.callId, a1.entries.report.callId, "再次进入 A 命中 A 原缓存");
      assert.equal(lookupConsumptionRecord(a2.entries.report).result, lookupConsumptionRecord(a1.entries.report).result);
      assert.equal(realRoot.metrics().computeCalls, 2, "干净与 STOP-A 两种键各算一次，重放均命中原会话缓存");
      for (const r of [c0, a1, cleanMid, a2]) {
        assert.equal(r.session, realRoot);
        assert.equal(r.verification.ok, true);
        assert.equal(verifySharedConsumption({ session: realRoot, outputs: [r.entries.report, r.entries.ask] }).ok, true);
      }

      const sA = runSeq(withStop("STOP-A"));
      const sB = runSeq(withStop("STOP-B"));
      const sA2 = runSeq(withStop("STOP-A"));
      assert.deepEqual(sA.computeFacts.events, sB.computeFacts.events, "前提：A/B 精算事件投影相同");
      assert.equal(realRoot.metrics().computeCalls, 3, "STOP-B 为新裁决计划，重算一次");
      for (const [res, want, notWant] of [[sA, "STOP-A", "STOP-B"], [sB, "STOP-B", "STOP-A"], [sA2, "STOP-A", "STOP-B"]] as const) {
        assert.ok(JSON.stringify(res.entries.report.limitations).includes(want));
        assert.equal(JSON.stringify(res.entries.report.limitations).includes(notWant), false);
        assert.equal(visibleText(res.entries.report.html).includes(notWant), false);
        assert.equal(res.entries.ask.answer.includes(notWant), false);
        assert.equal(res.entries.report.status, "limited");
        assert.equal(res.verification.ok, true);
        assert.equal(res.session, realRoot);
      }
      assert.equal(sA2.entries.report.callId, sA.entries.report.callId);
      assert.equal(realRoot.metrics().computeCalls, 3, "A 重放命中 A 缓存而非 B 返回");
    }
  }
});

test("R07 任一入口/句柄撤权均使同范围历史凭据失效，重授必须重算，其他会话不受影响", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const revokeAuth = { ...auth, status: "revoked" };
  for (const kind of ["self-built", "caller-default"] as const) {
    for (const handle of ["original", "returned"] as const) {
      for (const channel of ["both", "report-only", "ask-only", "revoked-with-bad-request", "direct-consume"] as const) {
        const tag = `${kind}/${handle}/${channel}`;
        const other = createComputeSession();
        const otherRes = runC1Pipeline({ raw: vNormal(), rules, request: req, authorization: auth, ruleVersion: "r2", render, session: other });
        const otherRec = lookupConsumptionRecord(otherRes.entries.report);

        let root: any = kind === "self-built" ? null : createComputeSession();
        const runGranted = (raw: any, sessionArg: any) =>
          runC1Pipeline({ raw, rules, request: req, authorization: auth, ruleVersion: "r2", render, ...(sessionArg ? { session: sessionArg } : {}) });

        const rNormal = runGranted(vNormal(), kind === "self-built" ? undefined : root);
        if (root === null) root = rNormal.session;
        const rKnown = runGranted(vKnown(), handle === "returned" ? rNormal.session : root);
        assert.equal(rNormal.session, root, tag);
        assert.equal(rKnown.session, root, tag);
        assert.equal(root.metrics().computeCalls, 2, `${tag}: 撤权前原会话已精算 2 次`);
        assert.equal(verifySharedConsumption({ session: root, outputs: [rNormal.entries.report, rNormal.entries.ask] }).ok, true);
        assert.equal(verifySharedConsumption({ session: root, outputs: [rKnown.entries.report, rKnown.entries.ask] }).ok, true);

        const recN = lookupConsumptionRecord(rNormal.entries.report);
        const recNAsk = lookupConsumptionRecord(rNormal.entries.ask);
        const recK = lookupConsumptionRecord(rKnown.entries.report);
        const recKAsk = lookupConsumptionRecord(rKnown.entries.ask);
        const frozenN = recN.result;

        const revokeHandle = handle === "returned" ? rKnown.session : root;
        let revokeRes: any = null;
        if (channel === "direct-consume") {
          const payload = root.consume({ facts: undefined, rule: undefined, request: req, authorization: revokeAuth, consumer: "report" });
          assert.equal(payload.status, "denied");
          assert.equal(payload.code, "SCOPE_REVOKED");
        } else {
          const badReq = channel === "revoked-with-bad-request" ? { ...req, dates: [] } : req;
          const consumers = channel === "report-only" ? "report" : channel === "ask-only" ? "ask" : undefined;
          revokeRes = runC1Pipeline({
            raw: vNormal(), rules, request: badReq, authorization: revokeAuth, ruleVersion: "r2", render,
            session: revokeHandle, ...(consumers ? { consumers } : {}),
          });
          assert.equal(revokeRes.session, root, `${tag}: 撤权路径 result.session 不变`);
          if (consumers !== "ask") {
            assert.equal(revokeRes.entries.report.status, "denied", `${tag}: report denied`);
            assert.equal(revokeRes.entries.report.code, "SCOPE_REVOKED");
            assert.equal(revokeRes.entries.report.rows, null);
          }
          if (consumers !== "report") {
            assert.equal(revokeRes.entries.ask.status, "denied", `${tag}: ask denied`);
            assert.equal(revokeRes.entries.ask.code, "SCOPE_REVOKED");
          }
        }

        // 同 scope 历史凭据全部失效（不论从 report、ask、单端、非法请求还是直接 consume 观察到撤权）
        assert.equal(recN.revoked, true, `${tag}: 基线报告旧凭据失效`);
        assert.equal(recNAsk.revoked, true, `${tag}: 基线问答旧凭据失效`);
        assert.equal(recK.revoked, true, `${tag}: 越窗报告旧凭据失效`);
        assert.equal(recKAsk.revoked, true, `${tag}: 越窗问答旧凭据失效`);
        assert.equal(verifySharedConsumption({ session: root, outputs: [rNormal.entries.report, rNormal.entries.ask] }).ok, false, `${tag}: 撤权后基线同源核验失败`);
        assert.equal(verifySharedConsumption({ session: root, outputs: [rKnown.entries.report, rKnown.entries.ask] }).ok, false, `${tag}: 撤权后越窗同源核验失败`);
        assert.equal(root.metrics().computeCalls, 2, `${tag}: 撤权过程不触发精算`);

        // 其他会话完全不受影响且缓存仍命中
        assert.equal(otherRec.revoked, false, `${tag}: 其他会话凭据保持有效`);
        assert.equal(verifySharedConsumption({ session: other, outputs: [otherRes.entries.report, otherRes.entries.ask] }).ok, true);
        const otherReplay = runC1Pipeline({ raw: vNormal(), rules, request: req, authorization: auth, ruleVersion: "r2", render, session: other });
        assert.equal(otherReplay.entries.report.callId, otherRes.entries.report.callId);
        assert.equal(other.metrics().computeCalls, 1, `${tag}: 其他会话缓存未受波及`);

        // 重授：沿指定句柄恢复授权，必须重算新冻结对象、新 callId，数值摘要与基线一致
        const regrantHandle = revokeRes ? revokeRes.session : root;
        const regrant = runGranted(vNormal(), handle === "returned" ? regrantHandle : root);
        assert.equal(regrant.session, root, `${tag}: 重授仍用同一会话`);
        assert.equal(regrant.verification.ok, true, `${tag}: 重授后管线核验通过`);
        assert.equal(verifySharedConsumption({ session: root, outputs: [regrant.entries.report, regrant.entries.ask] }).ok, true);
        const newRec = lookupConsumptionRecord(regrant.entries.report);
        assert.notEqual(newRec.result, frozenN, `${tag}: 重授重算新冻结对象，未复用旧冻结返回`);
        assert.notEqual(regrant.entries.report.callId, rNormal.entries.report.callId, `${tag}: 重授新 callId`);
        assert.equal(regrant.entries.report.computeDigest, frozenN.computeDigest, `${tag}: 重算结果数值与基线摘要一致`);
        assert.equal(root.metrics().computeCalls, 3, `${tag}: 重授恰重算一次`);
        assert.equal(recN.revoked, true, `${tag}: 重授后历史旧凭据仍保持失效`);
      }
    }
  }
});
