// SFDE-B03-08E-1-FIX-PATCH 增量专项：仅覆盖上轮剩余 R02（返回有效集合/规则生效窗/原生限用归属）
// 与 R03（同一缓存换约束下包装 consume 弃用新载荷、回交旧真实凭据）联合逻辑。
// 独立预期只来自公开夹具、既有约束夹具与已知注入常量；仅工程自测，验收待 Codex PMA。
import test from "node:test";
import assert from "node:assert/strict";
import { createComputeSession, lookupConsumptionRecord } from "../b03-2g-1/lab/session.mjs";
import { canonical, computeDailyNet, sha256Hex } from "../b03-2g-1/lab/compute.mjs";
import { loadRenderer } from "../b03-2g-1/lab/cli.mjs";
import { verifySharedConsumption } from "../b03-2g-1/lab/verify-shared.mjs";
import { loadRules } from "../b03-2c/c/local-rules.mjs";
import { runC1JointPipeline } from "../b03-2g-2/pipeline.mjs";
import { rawVariant } from "../b03-2g-2/variants.mjs";
import { constraintFixture, fixture, pkgRoot } from "./test-util.ts";

const { render } = await loadRenderer(pkgRoot);
const BASE = constraintFixture("semantic-c1");
const JAN = "2026-01-31";
const FEB = "2026-02-01";
const REQ_NARROW = { scope: "C", stores: ["甲"], dates: [JAN, FEB] };
const AUTH_NARROW = { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲"] };

function baseInput(overrides: Record<string, any> = {}) {
  return {
    raw: structuredClone(fixture("raw-c1")),
    rules: loadRules(),
    ruleVersion: "r2",
    request: structuredClone(REQ_NARROW),
    authorization: { ...AUTH_NARROW },
    constraints: structuredClone(BASE),
    render,
    ...overrides,
  };
}

function reseal(result: any) {
  delete result.computeDigest;
  result.computeDigest = sha256Hex(JSON.stringify(canonical(result)));
  return result;
}

function makeMutatingSession(mutate: (result: any) => void) {
  let bad = true;
  let computeInvocations = 0;
  const session = createComputeSession({
    compute: (args: any) => {
      computeInvocations += 1;
      const result = computeDailyNet(args);
      if (bad) mutate(result);
      return reseal(result);
    },
  });
  return {
    session,
    setBad: (value: boolean) => {
      bad = value;
    },
    invocations: () => computeInvocations,
  };
}

function assertRejectedBeforeConsume(res: any, kindLabel: string, forbids: string[] = []) {
  assert.equal(res.verification?.ok, false, `${kindLabel}: verification 不得通过`);
  assert.notEqual(res.joint.gate, "computed", `${kindLabel}: joint.gate 不得为 computed`);
  for (const entry of Object.values(res.entries) as any[]) {
    assert.equal(entry.status, "error", `${kindLabel}: ${entry.kind} 必须为受控 error`);
    assert.equal(entry.code, "JOINT_COMPUTE_RETURN_INVALID");
    assert.equal(entry.rows, null);
    assert.equal(entry.html ?? null, null);
    assert.equal(entry.answer ?? null, null);
    assert.equal(lookupConsumptionRecord(entry), null, `${kindLabel}: ${entry.kind} 不得带消费凭据`);
  }
  const text = JSON.stringify({ entries: res.entries, verification: res.verification, joint: res.joint });
  for (const needle of forbids) {
    assert.ok(!text.includes(needle), `${kindLabel}: 诊断/入口/联合记录不得泄露注入标识 ${needle}`);
  }
}

test("PATCH-R02a stores/dates 有效集合（缺失/重复/错集）与 ruleEffective 在冻结前拒绝、同会话恢复与合法重放", () => {
  const edits: Array<{ tag: string; fn: (r: any) => void; forbid: string[] }> = [
    { tag: "stores-missing", fn: (r) => delete r.stores, forbid: [] },
    { tag: "stores-non-array", fn: (r) => (r.stores = "甲"), forbid: [] },
    { tag: "stores-wrong-set-same-size", fn: (r) => (r.stores = ["乙"]), forbid: [] },
    { tag: "stores-duplicate", fn: (r) => (r.stores = ["甲", "甲"]), forbid: [] },
    { tag: "stores-extra", fn: (r) => (r.stores = ["甲", "乙"]), forbid: [] },
    { tag: "dates-missing", fn: (r) => delete r.dates, forbid: [] },
    { tag: "dates-extra-outside", fn: (r) => r.dates.push("2026-03-09"), forbid: ["2026-03-09"] },
    { tag: "dates-wrong-set", fn: (r) => (r.dates = ["2026-03-09", FEB]), forbid: ["2026-03-09"] },
    { tag: "dates-duplicate", fn: (r) => (r.dates = [JAN, JAN]), forbid: [] },
    { tag: "ruleEffective-from", fn: (r) => (r.ruleEffective = { from: "1998-02-01", to: r.ruleEffective.to }), forbid: ["1998-02-01"] },
    { tag: "ruleEffective-to", fn: (r) => (r.ruleEffective = { from: r.ruleEffective.from, to: "2026-03-09" }), forbid: ["2026-03-09"] },
    { tag: "ruleEffective-null", fn: (r) => (r.ruleEffective = null), forbid: [] },
  ];
  const orders: any[] = [["ask", "report"], ["report", "ask"], "ask", "report"];
  for (const edit of edits) {
    const mut = makeMutatingSession(edit.fn);
    let rendered = 0;
    const spyRender = (norm: any) => {
      rendered += 1;
      return render(norm);
    };
    for (const consumers of orders) {
      const before = mut.session.metrics();
      const res = runC1JointPipeline(baseInput({ session: mut.session, consumers, render: spyRender }));
      assertRejectedBeforeConsume(res, `${edit.tag}/${JSON.stringify(consumers)}`, edit.forbid);
      assert.equal(rendered, 0, `${edit.tag}: 拒绝前不得触发渲染`);
      assert.deepEqual(mut.session.metrics(), before, `${edit.tag}: 拒绝不得写有效缓存、精算计数或消费日志`);
    }
    mut.setBad(false);
    const callsBeforeRecovery = mut.session.metrics().computeCalls;
    const recovered = runC1JointPipeline(baseInput({ session: mut.session }));
    assert.equal(recovered.verification.ok, true, `${edit.tag}: 同会话恢复通过`);
    assert.equal(recovered.joint.gate, "computed");
    assert.equal(mut.session.metrics().computeCalls, callsBeforeRecovery + 1);
    const invocationsAfterRecovery = mut.invocations();
    const replay = runC1JointPipeline(baseInput({ session: mut.session, consumers: ["ask", "report"] }));
    assert.equal(replay.verification.ok, true, `${edit.tag}: 合法重放通过`);
    assert.equal(replay.joint.gate, "computed");
    assert.equal(mut.invocations(), invocationsAfterRecovery, `${edit.tag}: 重放命中合法缓存不重算`);
    assert.notEqual(lookupConsumptionRecord(replay.entries.ask), lookupConsumptionRecord(recovered.entries.ask));
    assert.equal(lookupConsumptionRecord(replay.entries.ask).result, lookupConsumptionRecord(recovered.entries.ask).result);
  }

  const reordered = makeMutatingSession((r) => {
    r.stores = [...r.stores].reverse();
    r.dates = [...r.dates].reverse();
  });
  reordered.setBad(true);
  const okReorder = runC1JointPipeline(baseInput({ session: reordered.session }));
  assert.equal(okReorder.verification.ok, true, "stores/dates 仅顺序不同而集合一致不应误杀");
  assert.equal(okReorder.joint.gate, "computed");
});

test("PATCH-R02b 原生三类 limitations 按既有形状与供给归属核验：越界/关联/映射键/额外字段/不可信说明全拦截", () => {
  const limitedRaw = (() => {
    const raw = fixture("raw-c1");
    const withYi = {
      ...raw,
      rows: [
        ...raw.rows,
        { id: "foreign-yi-743", package: "乙店包", lineNo: 91, store: "乙", type: "return", date: JAN, originalSaleDate: JAN, amountMinor: -880 },
      ],
    };
    withYi.rows.find((row: any) => row.id === "d").originalSaleDate = null;
    return withYi;
  })();
  const narrowFirst = { scope: "C", stores: ["甲"], dates: [JAN] };
  const narrowAuth = { ...AUTH_NARROW, dates: [JAN] };

  type LimCase = { tag: string; mode: "facts" | "scope" | "unlinked"; fn: (l: any) => void; forbids: string[] };
  const findNative = (r: any, code: string) => r.limitations.find((l: any) => l.code === code);
  const cases: LimCase[] = [
    { tag: "facts-store", mode: "facts", fn: (l) => (l.store = "乙"), forbids: [] },
    { tag: "facts-eventIds", mode: "facts", fn: (l) => (l.eventIds = ["foreign-yi-743"]), forbids: ["foreign-yi-743"] },
    { tag: "facts-date-map", mode: "facts", fn: (l) => (l.attributableReturnMinorByDate = { "2026-03-09": 9981 }), forbids: ["2026-03-09", "9981"] },
    { tag: "facts-dates", mode: "facts", fn: (l) => (l.dates = [JAN]), forbids: [] },
    { tag: "facts-related-store", mode: "facts", fn: (l) => (l.relatedStores = ["乙"]), forbids: [] },
    { tag: "facts-extra-scope", mode: "facts", fn: (l) => (l.scope = "OTHER-SCOPE"), forbids: ["OTHER-SCOPE"] },
    { tag: "facts-untrusted-msg", mode: "facts", fn: (l) => (l.message = "乙店 foreign-yi-743 在 2026-03-09 另有 9981 分"), forbids: ["foreign-yi-743", "2026-03-09"] },
    { tag: "facts-count-bad", mode: "facts", fn: (l) => (l.issueCount = 99), forbids: [] },
    { tag: "scope-store", mode: "scope", fn: (l) => (l.store = "乙"), forbids: [] },
    { tag: "scope-dates-outside", mode: "scope", fn: (l) => l.dates.push("2026-03-09"), forbids: ["2026-03-09"] },
    { tag: "scope-dates-dup", mode: "scope", fn: (l) => (l.dates = [JAN, JAN]), forbids: [] },
    { tag: "scope-eventIds-extra", mode: "scope", fn: (l) => (l.eventIds = ["foreign-yi-743"]), forbids: ["foreign-yi-743"] },
    { tag: "scope-related-store", mode: "scope", fn: (l) => (l.relatedStore = "乙"), forbids: [] },
    { tag: "unlinked-store-yi", mode: "unlinked", fn: (l) => (l.store = "乙"), forbids: [] },
    { tag: "unlinked-event-yi", mode: "unlinked", fn: (l) => (l.eventIds = ["foreign-yi-743"]), forbids: ["foreign-yi-743"] },
    { tag: "unlinked-event-other-type", mode: "unlinked", fn: (l) => (l.eventIds = ["a"]), forbids: [] },
    { tag: "unlinked-event-linked-return", mode: "unlinked", fn: (l) => (l.eventIds = ["c"]), forbids: [] },
    { tag: "unlinked-map-extra-date", mode: "unlinked", fn: (l) => (l.attributableReturnMinorByDate["2026-03-09"] = 9981), forbids: ["2026-03-09", "9981"] },
    { tag: "unlinked-extra-dates-field", mode: "unlinked", fn: (l) => (l.dates = ["2026-03-09"]), forbids: ["2026-03-09"] },
    { tag: "unlinked-original-store-field", mode: "unlinked", fn: (l) => (l.originalStore = "乙"), forbids: [] },
    { tag: "unlinked-msg-tamper", mode: "unlinked", fn: (l) => (l.message = "请同时核对乙店 s_743 2026-03-09"), forbids: ["2026-03-09"] },
  ];

  for (const c of cases) {
    const inputBase =
      c.mode === "scope"
        ? { raw: structuredClone(fixture("raw-c1")), request: narrowFirst, authorization: narrowAuth }
        : { raw: structuredClone(limitedRaw), request: REQ_NARROW, authorization: AUTH_NARROW };
    const mut = makeMutatingSession((r) => {
      const code = c.mode === "facts" ? "FACTS_ISSUES" : c.mode === "scope" ? "RETURN_ATTRIBUTION_SCOPE_LIMITED" : "RETURN_ORIGINAL_LINK_MISSING";
      const target = findNative(r, code);
      assert.ok(target, `${c.tag}: 前置夹具应原生产生目标 limitation`);
      c.fn(target);
    });
    mut.setBad(true);
    let rendered = 0;
    for (const consumers of [["ask", "report"], ["report", "ask"]]) {
      const res = runC1JointPipeline(
        baseInput({
          ...inputBase,
          session: mut.session,
          consumers,
          render: (norm: any) => {
            rendered += 1;
            return render(norm);
          },
        }),
      );
      assertRejectedBeforeConsume(res, c.tag, c.forbids);
      assert.deepEqual(mut.session.metrics(), { computeCalls: 0, revokedBatches: 0, consumers: [] }, `${c.tag}: 0 成功缓存/0 消费凭据`);
    }
    assert.equal(rendered, 0, `${c.tag}: 0 渲染`);
    mut.setBad(false);
    for (let i = 0; i < 2; i++) {
      const good = runC1JointPipeline(baseInput({ ...inputBase, session: mut.session }));
      assert.equal(good.verification.ok, true, `${c.tag}: 第 ${i + 1} 次恢复/重放通过`);
      assert.equal(good.joint.gate, "computed");
      assert.equal(mut.session.metrics().computeCalls, 1, `${c.tag}: 拒绝不写缓存，恢复后仅精算一次`);
    }
  }
});

test("PATCH-R02c 真实已授权跨日归因保留", () => {
  const cross = runC1JointPipeline(
    baseInput({
      request: { scope: "C", stores: ["甲"], dates: [JAN] },
      authorization: AUTH_NARROW,
    }),
  );
  assert.equal(cross.verification.ok, true);
  assert.equal(cross.joint.gate, "computed");
  assert.equal(cross.entries.ask.rows[0].returnDisplayMinor, 3000);
});

test("PATCH-R02c2 窄许可原生仅限用与裁决排除补充项保留", () => {
  const narrow = runC1JointPipeline(
    baseInput({
      request: { scope: "C", stores: ["甲"], dates: [JAN] },
      authorization: { ...AUTH_NARROW, dates: [JAN] },
    }),
  );
  assert.equal(narrow.verification.ok, true);
  assert.equal(narrow.joint.gate, "computed");
  assert.equal(narrow.entries.ask.status, "limited");
  const frozenNarrow = lookupConsumptionRecord(narrow.entries.ask).result;
  assert.ok(frozenNarrow.limitations.some((l: any) => l.code === "RETURN_ATTRIBUTION_SCOPE_LIMITED" && l.store === "甲"));

  const outWindowRaw = structuredClone(fixture("raw-c1"));
  outWindowRaw.rows.find((row: any) => row.id === "d").originalSaleDate = "2026-01-30";
  const overlayLimited = runC1JointPipeline(baseInput({ raw: outWindowRaw }));
  assert.equal(overlayLimited.verification.ok, true, "管线局部补充裁决限制应保留");
  assert.equal(overlayLimited.joint.gate, "computed");
  const frozenOverlay = lookupConsumptionRecord(overlayLimited.entries.report).result;
  assert.ok(frozenOverlay.limitations.some((l: any) => l.code === "ORIGINAL_SALE_DATE_OUT_OF_WINDOW" && l.affectedEventIds.includes("d")));
  assert.ok(overlayLimited.joint.excluded.stops.some((s: any) => s.code === "ORIGINAL_SALE_DATE_OUT_OF_WINDOW"));
});

test("PATCH-R02c3 合法金额与限值金额字段变化保留（不重算金额）", () => {
  const amountMut = makeMutatingSession((r) => {
    r.rows[0].netMinor = 27123;
    const l = r.limitations.find((item: any) => item.code === "RETURN_ORIGINAL_LINK_MISSING");
    l.pendingReturnMinor = 4321;
    l.attributableReturnMinorByDate[JAN] = 1777;
  });
  amountMut.setBad(true);
  const changed = runC1JointPipeline(baseInput({ raw: rawVariant("missing-link"), session: amountMut.session }));
  assert.equal(changed.verification.ok, true);
  assert.equal(changed.joint.gate, "computed");
  const frozenChanged = lookupConsumptionRecord(changed.entries.report).result;
  assert.equal(frozenChanged.rows[0].netMinor, 27123);
  const changedLim = frozenChanged.limitations.find((l: any) => l.code === "RETURN_ORIGINAL_LINK_MISSING");
  assert.equal(changedLim.pendingReturnMinor, 4321);
  assert.equal(changedLim.attributableReturnMinorByDate[JAN], 1777);
  assert.ok(changed.entries.report.html.includes("27123") && changed.entries.ask.answer.includes("27123"));
});

test("PATCH-R03a 换约束同缓存包装 consume：回交上次载荷（无日志或新日志弃用、正反序、单/双端前次）均不通过", () => {
  const combos = [
    { tag: "dual-ask-nolog", priorConsumers: ["report", "ask"], targets: ["ask"], currentOrder: ["report", "ask"], callOrig: false },
    { tag: "dual-report-discard-log", priorConsumers: ["report", "ask"], targets: ["report"], currentOrder: ["report", "ask"], callOrig: true },
    { tag: "dual-both-discard-log", priorConsumers: ["report", "ask"], targets: ["ask", "report"], currentOrder: ["report", "ask"], callOrig: true },
    { tag: "dual-both-rev-current-nolog", priorConsumers: ["report", "ask"], targets: ["ask", "report"], currentOrder: ["ask", "report"], callOrig: false },
    { tag: "dual-report-rev-current-discard", priorConsumers: ["report", "ask"], targets: ["report"], currentOrder: ["ask", "report"], callOrig: true },
    { tag: "single-prev-ask-discard-log", priorConsumers: "ask", targets: ["ask"], currentOrder: ["report", "ask"], callOrig: true },
    { tag: "single-prev-ask-nolog-rev", priorConsumers: "ask", targets: ["ask"], currentOrder: ["ask", "report"], callOrig: false },
    { tag: "single-prev-report-discard-log", priorConsumers: "report", targets: ["report"], currentOrder: ["report", "ask"], callOrig: true },
  ];
  for (const item of combos) {
    const s = createComputeSession();
    const orig = s.consume;
    const captured: Record<string, any> = {};
    s.consume = (args: any) => {
      const payload = orig(args);
      if (!captured[args.consumer]) captured[args.consumer] = payload;
      return payload;
    };
    const first = runC1JointPipeline(baseInput({ session: s, consumers: item.priorConsumers }));
    if (Array.isArray(item.priorConsumers)) assert.equal(first.joint.gate, "computed");
    const saved: Record<string, any> = {};
    for (const target of item.targets) {
      assert.ok(captured[target] && lookupConsumptionRecord(first.entries[target]), item.tag + " 前次有真实旧载荷与凭据");
      saved[target] = captured[target];
    }
    s.consume = (args: any) => {
      if (!item.targets.includes(args.consumer)) return orig(args);
      if (item.callOrig) orig(args);
      return saved[args.consumer];
    };
    const nextConstraints = { ...structuredClone(BASE), constraintSetId: "next-" + item.tag };
    const second = runC1JointPipeline(baseInput({ session: s, consumers: item.currentOrder, constraints: nextConstraints }));
    assert.notEqual(second.joint.constraints.sha256, first.joint.constraints.sha256, item.tag + " 约束摘要确已变化");
    assert.equal(second.verification.ok, false, item.tag + " verification 不得通过");
    assert.equal(second.joint.verificationOk, false);
    assert.notEqual(second.joint.gate, "computed");
    assert.equal(second.joint.bindingOk, false);
    assert.equal(second.joint.binding.ok, false);
    assert.equal(second.joint.binding.constraintsSha256, second.joint.constraints.sha256);
    for (const target of item.targets) {
      const oldRec = lookupConsumptionRecord(first.entries[target]);
      assert.equal(lookupConsumptionRecord(second.entries[target]), oldRec, item.tag + " 确认为旧 record 复用被识别");
    }
    const askReceiptSummary = second.joint.binding.askReceipt;
    if (askReceiptSummary) {
      assert.deepEqual(Object.keys(askReceiptSummary).sort(), ["callId", "computeDigest", "consumer", "frozen", "revoked", "scope"].sort());
    }
    assert.ok(!Object.prototype.hasOwnProperty.call(second.joint.binding, "token"));
  }
});

test("PATCH-R03b 合法同缓存换约束复用与每次新凭据、旧核验职责不变", () => {
  const s = createComputeSession();
  const orig = s.consume;
  let passthroughCalls = 0;
  s.consume = (args: any) => {
    passthroughCalls += 1;
    return orig(args);
  };
  const x = runC1JointPipeline(baseInput({ session: s }));
  const y = runC1JointPipeline(baseInput({ session: s, consumers: ["ask", "report"], constraints: { ...structuredClone(BASE), constraintSetId: "other-set-y" } }));
  assert.ok(passthroughCalls >= 4);
  assert.equal(x.joint.gate, "computed");
  assert.equal(y.joint.gate, "computed");
  assert.equal(x.verification.ok, true);
  assert.equal(y.verification.ok, true);
  assert.notEqual(x.joint.constraints.sha256, y.joint.constraints.sha256);
  const recX = lookupConsumptionRecord(x.entries.ask);
  const recY = lookupConsumptionRecord(y.entries.ask);
  assert.notEqual(recX, recY);
  assert.equal(recX.result, recY.result);
  assert.equal(Object.isFrozen(recY.result), true);
  assert.equal(verifySharedConsumption({ session: s, outputs: [x.entries.report, y.entries.ask] }).ok, true, "verifySharedConsumption 保持共享返回核验原职责");

  const noRender = runC1JointPipeline(baseInput({ render: null }));
  assert.equal(noRender.verification.ok, false);
  assert.notEqual(noRender.joint.gate, "computed");
  const failed = runC1JointPipeline(baseInput({ session: createComputeSession({ compute: () => { throw new Error("down"); } }) }));
  assert.equal(failed.verification.ok, false);
  assert.notEqual(failed.joint.gate, "computed");
  for (const single of ["ask", "report"]) {
    const one = runC1JointPipeline(baseInput({ consumers: single }));
    assert.equal(one.verification.ok, false);
    assert.notEqual(one.joint.gate, "computed");
  }
});

test("PATCH-R02d 首端返回被守卫拒绝后同批次另一端不再消费或渲染，修正后同会话恢复", () => {
  let computeCallsSeen = 0;
  const session = createComputeSession({
    compute: (args: any) => {
      computeCallsSeen += 1;
      const result = computeDailyNet(args);
      if (computeCallsSeen === 1) result.stores = ["乙"];
      return reseal(result);
    },
  });
  let rendered = 0;
  const before = session.metrics();
  const res = runC1JointPipeline(baseInput({
    session,
    consumers: ["report", "ask"],
    render: (norm: any) => {
      rendered += 1;
      return render(norm);
    },
  }));
  assertRejectedBeforeConsume(res, "first-call-poisoned", []);
  assert.equal(rendered, 0);
  assert.deepEqual(session.metrics(), before, "首端拒绝后第二端不再消费，无新消费日志/成功缓存计数");
  const recovered = runC1JointPipeline(baseInput({ session }));
  assert.equal(recovered.verification.ok, true);
  assert.equal(recovered.joint.gate, "computed");
  assert.equal(recovered.entries.report.status, "ok");
  assert.equal(recovered.entries.ask.status, "ok");
});
