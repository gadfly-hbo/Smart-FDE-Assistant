// SFDE-B03-08E-1-FINAL 增量专项：仅覆盖 R02（attributableReturnMinorByDate 归属日期键按当次真实限域退货事实核对）
// 与 R03（同缓存换约束下以会话当次实际签发记录核对本轮消费归属，拦截 B 回交 A、C 回交未交出的 B 等连续错位）。
// 独立预期只来自公开夹具、既有约束夹具与已知注入常量；仅工程自测，复核与验收待 Codex PMA。
import test from "node:test";
import assert from "node:assert/strict";
import { createComputeSession, lookupConsumptionRecord } from "../b03-2g-1/lab/session.mjs";
import { canonical, computeDailyNet, sha256Hex } from "../b03-2g-1/lab/compute.mjs";
import { loadRenderer } from "../b03-2g-1/lab/cli.mjs";
import { verifySharedConsumption } from "../b03-2g-1/lab/verify-shared.mjs";
import { loadRules } from "../b03-2c/c/local-rules.mjs";
import { runC1JointPipeline } from "../b03-2g-2/pipeline.mjs";
import { constraintFixture, fixture, pkgRoot } from "./test-util.ts";

const { render } = await loadRenderer(pkgRoot);
const BASE = constraintFixture("semantic-c1");
const JAN = "2026-01-31";
const FEB = "2026-02-01";
const MAR = "2026-03-09";
const ENDS = ["ask", "report"] as const;

function makeInput(overrides: Record<string, any> = {}) {
  return {
    raw: structuredClone(fixture("raw-c1")),
    rules: loadRules(),
    ruleVersion: "r2",
    request: { scope: "C", stores: ["甲"], dates: [JAN, FEB] },
    authorization: { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲"] },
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
  let invocations = 0;
  const session = createComputeSession({
    compute: (args: any) => {
      invocations += 1;
      const result = computeDailyNet(args);
      if (bad) mutate(result);
      return reseal(result);
    },
  });
  return { session, setBad: (v: boolean) => { bad = v; }, invocations: () => invocations };
}

function assertRejectedBeforeFreeze(res: any, label: string, forbids: string[] = []) {
  assert.equal(res.joint.gate, "error", `${label}: 冻结前拒绝 gate=error`);
  assert.equal(res.verification?.ok, false, `${label}: verification 不通过`);
  assert.equal(res.joint.verificationOk, false);
  assert.equal(res.joint.bindingOk, false);
  for (const entry of Object.values(res.entries) as any[]) {
    assert.equal(entry.status, "error", `${label}: ${entry.kind} error`);
    assert.equal(entry.code, "JOINT_COMPUTE_RETURN_INVALID", `${label}: ${entry.kind} 受控码`);
    assert.equal(entry.rows, null);
    assert.equal(entry.html ?? null, null);
    assert.equal(entry.answer ?? null, null);
    assert.equal(entry.callId, null);
    assert.equal(lookupConsumptionRecord(entry), null);
  }
  // cli.mjs 仅当所有入口 ok、verification.ok 且 joint.gate === "computed" 才写出；此处三重条件均不成立。
  assert.ok(!Object.values(res.entries).every((e: any) => e.status === "ok"));
  const text = JSON.stringify({ entries: res.entries, verification: res.verification });
  assert.ok(!text.includes("attributableReturnMinorByDate"), `${label}: 拒绝诊断不得回显归属映射内容`);
  for (const needle of forbids) {
    assert.ok(!text.includes(needle), `${label}: 诊断不得泄露 ${needle}`);
  }
}

const missingOf = (result: any, store = "甲") =>
  result.limitations.find((l: any) => l.code === "RETURN_ORIGINAL_LINK_MISSING" && l.store === store);

function rawWithUnlinkedD() {
  const raw = fixture("raw-c1");
  raw.rows.find((r: any) => r.id === "d").originalSaleDate = null;
  return raw;
}

test("FINAL-R02a 同域错挂/跨店借日期/缺失/多出归属键均在冻结前拒绝、零缓存零消费零渲染，恢复后一次精算可重放", () => {
  // 乙店同时有 FEB 已关联退货 y-linked 与缺原单退货 y-unlinked：FEB 在请求/许可内且有据于乙店，但对甲店无据；JAN 反之。
  const baseRaw = rawWithUnlinkedD();
  baseRaw.rows.push(
    { id: "y-linked", revision: "1", store: "乙", date: FEB, originalSaleDate: FEB, type: "return", amountMinor: -640, package: "补包", lineNo: 50 },
    { id: "y-unlinked", revision: "1", store: "乙", date: FEB, originalSaleDate: null, type: "return", amountMinor: -310, package: "补包", lineNo: 51 },
  );
  const request = { scope: "C", stores: ["甲", "乙"], dates: [JAN, FEB] };
  const authorization = { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲", "乙"] };

  const cases: Array<{ tag: string; fn: (r: any) => void; forbid: string[] }> = [
    { tag: "in-scope-wrong-date", fn: (r) => { missingOf(r, "甲").attributableReturnMinorByDate = { [FEB]: 2000 }; }, forbid: ["attributableReturnMinorByDate"] },
    { tag: "extra-in-scope-date", fn: (r) => { missingOf(r, "甲").attributableReturnMinorByDate[FEB] = 741852; }, forbid: ["741852"] },
    { tag: "missing-evidenced-date", fn: (r) => { missingOf(r, "甲").attributableReturnMinorByDate = {}; }, forbid: [] },
    { tag: "borrow-jan-from-other-store", fn: (r) => { missingOf(r, "乙").attributableReturnMinorByDate[JAN] = 963258; }, forbid: ["963258"] },
    { tag: "borrow-feb-from-other-store-only", fn: (r) => { missingOf(r, "乙").attributableReturnMinorByDate = { [JAN]: 640 }; }, forbid: ["attributableReturnMinorByDate"] },
    { tag: "outside-request-date", fn: (r) => { missingOf(r, "甲").attributableReturnMinorByDate[MAR] = 159357; }, forbid: [MAR, "159357"] },
  ];

  for (const c of cases) {
    const mut = makeMutatingSession((r) => {
      assert.deepEqual(missingOf(r, "甲").attributableReturnMinorByDate, { [JAN]: 2000 }, `${c.tag} 前置：甲仅有 JAN 有据`);
      assert.deepEqual(missingOf(r, "乙").attributableReturnMinorByDate, { [FEB]: 640 }, `${c.tag} 前置：乙仅有 FEB 有据`);
      c.fn(r);
    });
    let rendered = 0;
    const before = mut.session.metrics();
    for (const consumers of [["ask", "report"], ["report", "ask"]]) {
      const res = runC1JointPipeline(makeInput({
        raw: structuredClone(baseRaw),
        request: structuredClone(request),
        authorization: { ...authorization },
        session: mut.session,
        consumers,
        render: (norm: any) => { rendered += 1; return render(norm); },
      }));
      assertRejectedBeforeFreeze(res, c.tag, c.forbid);
      assert.deepEqual(mut.session.metrics(), before, `${c.tag}: 拒绝不写缓存、不增成功精算、无消费日志`);
    }
    assert.equal(rendered, 0, `${c.tag}: 拒绝零渲染`);

    mut.setBad(false);
    const recovered = runC1JointPipeline(makeInput({ raw: structuredClone(baseRaw), request: structuredClone(request), authorization: { ...authorization }, session: mut.session }));
    assert.equal(recovered.verification.ok, true, `${c.tag}: 同会话恢复通过`);
    assert.equal(recovered.joint.gate, "computed");
    assert.equal(mut.session.metrics().computeCalls, 1);
    const invocationsAfter = mut.invocations();
    const replay = runC1JointPipeline(makeInput({ raw: structuredClone(baseRaw), request: structuredClone(request), authorization: { ...authorization }, session: mut.session, consumers: ["report", "ask"] }));
    assert.equal(replay.verification.ok, true, `${c.tag}: 恢复后合法重放通过`);
    assert.equal(mut.invocations(), invocationsAfter, `${c.tag}: 合法重放命中缓存不重算`);
    assert.equal(lookupConsumptionRecord(replay.entries.ask).result, lookupConsumptionRecord(recovered.entries.report).result);
  }
});

test("FINAL-R02b 真实跨店各有据键不被误杀", () => {
  const raw = rawWithUnlinkedD();
  raw.rows.push(
    { id: "y-linked", revision: "1", store: "乙", date: FEB, originalSaleDate: FEB, type: "return", amountMinor: -640, package: "补包", lineNo: 50 },
    { id: "y-unlinked", revision: "1", store: "乙", date: FEB, originalSaleDate: null, type: "return", amountMinor: -310, package: "补包", lineNo: 51 },
  );
  const res = runC1JointPipeline(makeInput({
    raw,
    request: { scope: "C", stores: ["甲", "乙"], dates: [JAN, FEB] },
    authorization: { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲", "乙"] },
  }));
  assert.equal(res.verification.ok, true);
  assert.equal(res.joint.gate, "computed");
  const frozen = lookupConsumptionRecord(res.entries.ask).result;
  assert.deepEqual(missingOf(frozen, "甲").attributableReturnMinorByDate, { [JAN]: 2000 });
  assert.deepEqual(missingOf(frozen, "乙").attributableReturnMinorByDate, { [FEB]: 640 });
});

test("FINAL-R02c 确无归属空映射、同键合法金额变化与真实事实移动后的新日期保留", () => {
  // 1) 确无归属的空映射：乙店仅有缺原单退货、无任何可归因到请求日的本店已关联退货 -> 原生 {} 合法通过。
  const emptyRaw = fixture("raw-c1");
  emptyRaw.rows.push(
    { id: "y-only-unlinked", revision: "1", store: "乙", date: FEB, originalSaleDate: null, type: "return", amountMinor: -420, package: "补包", lineNo: 52 },
  );
  const emptyRes = runC1JointPipeline(makeInput({
    raw: emptyRaw,
    request: { scope: "C", stores: ["甲", "乙"], dates: [JAN, FEB] },
    authorization: { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲", "乙"] },
  }));
  assert.equal(emptyRes.joint.gate, "computed");
  assert.equal(emptyRes.verification.ok, true);
  assert.deepEqual(missingOf(lookupConsumptionRecord(emptyRes.entries.report).result, "乙").attributableReturnMinorByDate, {});

  // 2) 同键合法金额变化（含 0）保留，不改键。
  for (const amount of [1777, 0]) {
    const mut = makeMutatingSession((r) => { missingOf(r, "甲").attributableReturnMinorByDate[JAN] = amount; });
    const res = runC1JointPipeline(makeInput({ raw: rawWithUnlinkedD(), session: mut.session }));
    assert.equal(res.joint.gate, "computed");
    assert.equal(res.verification.ok, true);
    assert.deepEqual(missingOf(lookupConsumptionRecord(res.entries.ask).result, "甲").attributableReturnMinorByDate, { [JAN]: amount });
  }

  // 3) 真实事实移动（修改真实输入 c 的发生日与原销售日至 FEB）：新归属键 FEB 有事实支持，合法通过且两端可见。
  const movedRaw = rawWithUnlinkedD();
  const c = movedRaw.rows.find((r: any) => r.id === "c");
  c.date = FEB;
  c.originalSaleDate = FEB;
  const moved = runC1JointPipeline(makeInput({ raw: movedRaw }));
  assert.equal(moved.joint.gate, "computed");
  assert.equal(moved.verification.ok, true);
  assert.deepEqual(missingOf(lookupConsumptionRecord(moved.entries.ask).result, "甲").attributableReturnMinorByDate, { [FEB]: 2000 });
  assert.ok(moved.entries.ask.answer.includes("2000"));
});

test("FINAL-R02d 跨日归因兼顾许可窗口与限用：限用日不得作为归属键，跨日已核原日归因键保留", () => {
  // 1) 跨日退货发生日 FEB（请求仅 JAN，许可含 FEB），原销售日核实为 JAN -> 可归因到 JAN；d 缺原单挂在 FEB -> 不贡献 FEB 键。
  const crossRaw = rawWithUnlinkedD();
  crossRaw.rows.push(
    { id: "cross-linked", revision: "1", store: "甲", date: FEB, originalSaleDate: JAN, type: "return", amountMinor: -500, package: "补包", lineNo: 53 },
  );
  const cross = runC1JointPipeline(makeInput({
    raw: crossRaw,
    request: { scope: "C", stores: ["甲"], dates: [JAN] },
    authorization: { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲"], dates: [JAN, FEB] },
  }));
  assert.equal(cross.verification.ok, true);
  assert.equal(cross.joint.gate, "computed");
  assert.deepEqual(missingOf(lookupConsumptionRecord(cross.entries.ask).result, "甲").attributableReturnMinorByDate, { [JAN]: 2500 });

  // 2) 同一事实但许可 dates 仅 [JAN]（事件日覆盖不到 rule.effectiveTo）：JAN 进入跨日限用，
  //    原生 attributableReturnMinorByDate 为 {}（空映射保留），若注入 {[JAN]:2000} 则属把限用请求日当有据键，必须拒绝。
  const limRaw = rawWithUnlinkedD();
  limRaw.rows.find((r: any) => r.id === "d").date = JAN;
  const narrowReq = { scope: "C", stores: ["甲"], dates: [JAN] };
  const narrowAuth = { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲"], dates: [JAN] };
  const limGood = runC1JointPipeline(makeInput({ raw: limRaw, request: narrowReq, authorization: narrowAuth }));
  assert.equal(limGood.verification.ok, true);
  assert.deepEqual(missingOf(lookupConsumptionRecord(limGood.entries.ask).result, "甲").attributableReturnMinorByDate, {});

  const mut = makeMutatingSession((r) => { missingOf(r, "甲").attributableReturnMinorByDate = { [JAN]: 2000 }; });
  const limBad = runC1JointPipeline(makeInput({ raw: limRaw, request: narrowReq, authorization: narrowAuth, session: mut.session }));
  assertRejectedBeforeFreeze(limBad, "scope-limited-date-not-attributable");
  assert.deepEqual(mut.session.metrics(), { computeCalls: 0, revokedBatches: 0, consumers: [] });
});

test("FINAL-R03a 四轮 A正常/B回交A/C回交未交出的B/D恢复：仅换报告、仅换问答、两端同换、正反序均按预期联合成败且共一次精算", () => {
  const staleSets = [["report"], ["ask"], ["report", "ask"]];
  const orders = [
    [["ask", "report"], ["report", "ask"], ["ask", "report"], ["report", "ask"]],
    [["report", "ask"], ["ask", "report"], ["report", "ask"], ["ask", "report"]],
  ];
  for (const stale of staleSets) {
    for (const consumersByRound of orders) {
      const s = createComputeSession();
      const orig = s.consume;
      const issued: Array<Record<string, any>> = [{}, {}, {}, {}];
      let rev = 0;
      s.consume = (args: any) => {
        const k = args.consumer as string;
        const fresh = orig(args);
        issued[rev][k] = fresh;
        return rev > 0 && rev < 3 && stale.includes(k) ? issued[rev - 1][k] : fresh;
      };
      const runs: any[] = [];
      for (; rev < 4; rev++) {
        const r = runC1JointPipeline(makeInput({
          session: s,
          consumers: consumersByRound[rev],
          constraints: { ...structuredClone(BASE), constraintSetId: `c-${rev}` },
        }));
        runs.push(r);
        assert.equal(s.metrics().computeCalls, 1, `${stale}/${rev}: 四轮共享缓存共一次精算`);
        assert.equal(s.metrics().consumers.length, 2 * (rev + 1), `${stale}/${rev}: 两端均真实消费`);
        assert.equal(r.joint.sharedConsumptionOk, true, `${stale}/${rev}: 同源冻结返回共享职责不变`);
        for (const k of ENDS) {
          const expectedLast = rev > 0 && rev < 3 && stale.includes(k) ? rev - 1 : rev;
          assert.equal(lookupConsumptionRecord(r.entries[k]), lookupConsumptionRecord(issued[expectedLast][k]), `${stale}/${rev}/${k}: 回交凭据身份`);
          assert.equal(lookupConsumptionRecord(r.entries[k]).result, lookupConsumptionRecord(issued[0].ask).result);
          if (rev > 0) assert.notEqual(lookupConsumptionRecord(issued[rev][k]), lookupConsumptionRecord(issued[rev - 1][k]));
        }
        assert.equal(r.joint.constraints.sha256, r.semantic.loaded.constraints.sha256);
        if (rev === 0 || rev === 3) {
          assert.equal(r.verification.ok, true, `${stale}/${rev}: 正常轮联合通过`);
          assert.equal(r.joint.gate, "computed");
          assert.equal(r.joint.bindingOk, true);
        } else {
          assert.equal(r.verification.ok, false, `${stale}/${rev}: 旧凭据不得联合通过`);
          assert.equal(r.joint.verificationOk, false);
          assert.equal(r.joint.bindingOk, false);
          assert.equal(r.joint.binding.ok, false);
          assert.notEqual(r.joint.gate, "computed");
          assert.equal(r.joint.gate, "incomplete");
          assert.deepEqual(
            new Set(r.verification.issues.filter((x: any) => x.code === "JOINT_RECEIPT_NOT_CURRENT").map((x: any) => x.kind)),
            new Set(stale),
            `${stale}/${rev}: 仅实际回交旧凭据的端被标 NOT_CURRENT`,
          );
          // cli.mjs 成功写出条件不成立
          assert.ok(!(r.verification.ok && r.joint.gate === "computed"));
        }
        if (rev > 0) assert.notEqual(r.joint.constraints.sha256, runs[rev - 1].joint.constraints.sha256, "各轮约束确已更换");
      }
      assert.equal(verifySharedConsumption({ session: s, outputs: [runs[3].entries.report, runs[3].entries.ask] }).ok, true, "原 verifySharedConsumption 同源职责不变");
    }
  }
});

test("FINAL-R03b 有无新日志、两端同时/交叉错位、隔轮借据与连续错位矩阵均精确拦截对应端，正常轮与恢复通过", () => {
  // 每个矩阵元素：rounds[rev][k] = 回交来源轮次（k 的 orig 在 returnOrig[rev][k] 为 true 时真实调用产生新记录/日志）
  const scenarios: Array<{
    tag: string;
    returnFrom: Array<Record<string, number>>;
    callOrig: Array<Record<string, boolean>>;
  }> = [
    {
      tag: "no-new-log-only-ask",
      returnFrom: [{ ask: 0, report: 0 }, { ask: 0, report: 1 }, { ask: 0, report: 2 }, { ask: 3, report: 3 }],
      callOrig: [{ ask: true, report: true }, { ask: false, report: true }, { ask: false, report: true }, { ask: true, report: true }],
    },
    {
      tag: "mixed-skip-lag-and-cross",
      returnFrom: [{ ask: 0, report: 0 }, { ask: 0, report: 0 }, { ask: 1, report: 2 }, { ask: 3, report: 0 }, { ask: 4, report: 4 }],
      callOrig: [
        { ask: true, report: true },
        { ask: true, report: false },
        { ask: false, report: true },
        { ask: true, report: false },
        { ask: true, report: true },
      ],
    },
    {
      tag: "continuous-alternating",
      returnFrom: [
        { ask: 0, report: 0 },
        { ask: 0, report: 1 },
        { ask: 2, report: 0 },
        { ask: 1, report: 3 },
        { ask: 2, report: 2 },
        { ask: 5, report: 5 },
      ],
      callOrig: Array.from({ length: 6 }, () => ({ ask: true, report: true })),
    },
  ];

  for (const sc of scenarios) {
    for (let rev = 0; rev < sc.returnFrom.length; rev++) {
      for (const k of ENDS) {
        assert.equal(sc.callOrig[sc.returnFrom[rev][k]][k], true, `${sc.tag}: 回交来源轮次须为该端真实产生过载荷的轮次`);
      }
    }
    const s = createComputeSession();
    const orig = s.consume;
    const freshPayloads: Array<Record<string, any>> = sc.returnFrom.map(() => ({}));
    let activeRev = 0;
    s.consume = (args: any) => {
      const k = args.consumer as string;
      const rev = activeRev;
      const doOrig = sc.callOrig[rev][k];
      const fresh = doOrig ? orig(args) : null;
      if (doOrig) freshPayloads[rev][k] = fresh;
      // 未调用 orig 时，k 的历史 freshPayloads 均已保存在各轮中
      const src = sc.returnFrom[rev][k];
      if (src === rev) return fresh;
      return freshPayloads[src][k];
    };
    const runs: any[] = [];
    let expectedLogs = 0;
    for (; activeRev < sc.returnFrom.length; activeRev++) {
      const rev = activeRev;
      expectedLogs += ENDS.filter((k) => sc.callOrig[rev][k]).length;
      const r = runC1JointPipeline(makeInput({
        session: s,
        consumers: rev % 2 ? ["report", "ask"] : ["ask", "report"],
        constraints: { ...structuredClone(BASE), constraintSetId: `${sc.tag}-${rev}` },
      }));
      runs.push(r);
      assert.equal(s.metrics().computeCalls, 1, `${sc.tag}/${rev}: 共享缓存始终只精算一次`);
      assert.equal(s.metrics().consumers.length, expectedLogs, `${sc.tag}/${rev}: 消费日志数等于真实 orig 调用数`);
      assert.equal(r.joint.sharedConsumptionOk, true);
      const badKinds = ENDS.filter((k) => !sc.callOrig[rev][k] || sc.returnFrom[rev][k] !== rev);
      for (const k of ENDS) {
        const src = badKinds.includes(k) ? sc.returnFrom[rev][k] : rev;
        assert.equal(lookupConsumptionRecord(r.entries[k]), lookupConsumptionRecord(freshPayloads[src][k]), `${sc.tag}/${rev}/${k} 凭据来源`);
      }
      if (badKinds.length === 0) {
        assert.equal(r.verification.ok, true, `${sc.tag}/${rev}: 全部本端最新签发应通过`);
        assert.equal(r.joint.gate, "computed");
      } else {
        assert.equal(r.verification.ok, false, `${sc.tag}/${rev}: 非本端最新签发不得联合通过`);
        assert.equal(r.joint.bindingOk, false);
        assert.notEqual(r.joint.gate, "computed");
        assert.deepEqual(
          new Set(r.verification.issues.filter((x: any) => x.code === "JOINT_RECEIPT_NOT_CURRENT").map((x: any) => x.kind)),
          new Set(badKinds),
          `${sc.tag}/${rev}: NOT_CURRENT 端集合精确等于错配端`,
        );
      }
    }
  }
});

test("FINAL-R03c 单端前次凭据回交后续双端（正反序、有无新日志）均只拒绝对应端，随后正常恢复", () => {
  for (const priorEnd of ["ask", "report"]) {
    for (const callOrig of [true, false]) {
      for (const currentOrder of [["ask", "report"], ["report", "ask"]]) {
        const s = createComputeSession();
        const orig = s.consume;
        let priorPayload: any = null;
        s.consume = (args: any) => {
          const p = orig(args);
          if (args.consumer === priorEnd && !priorPayload) priorPayload = p;
          return p;
        };
        const first = runC1JointPipeline(makeInput({ session: s, consumers: priorEnd, constraints: { ...structuredClone(BASE), constraintSetId: "single-prior" } }));
        assert.ok(priorPayload && lookupConsumptionRecord(first.entries[priorEnd]));
        s.consume = (args: any) => {
          if (args.consumer !== priorEnd) return orig(args);
          if (callOrig) orig(args);
          return priorPayload;
        };
        const second = runC1JointPipeline(makeInput({
          session: s,
          consumers: currentOrder,
          constraints: { ...structuredClone(BASE), constraintSetId: `dual-after-${priorEnd}-${callOrig}` },
        }));
        assert.equal(second.verification.ok, false);
        assert.equal(second.joint.bindingOk, false);
        assert.notEqual(second.joint.gate, "computed");
        assert.equal(second.joint.sharedConsumptionOk, true);
        assert.deepEqual(
          second.verification.issues.filter((x: any) => x.code === "JOINT_RECEIPT_NOT_CURRENT").map((x: any) => x.kind),
          [priorEnd],
        );
        assert.equal(lookupConsumptionRecord(second.entries[priorEnd]), lookupConsumptionRecord(priorPayload));
        assert.equal(s.metrics().computeCalls, 1, "共享缓存只精算一次");

        // 恢复正常
        s.consume = orig;
        const back = runC1JointPipeline(makeInput({
          session: s,
          consumers: currentOrder,
          constraints: { ...structuredClone(BASE), constraintSetId: `recover-${priorEnd}-${callOrig}` },
        }));
        assert.equal(back.verification.ok, true);
        assert.equal(back.joint.gate, "computed");
        assert.equal(s.metrics().computeCalls, 1);
        assert.notEqual(lookupConsumptionRecord(back.entries[priorEnd]), lookupConsumptionRecord(priorPayload));
      }
    }
  }
});

test("FINAL-R03d 会话对外形状与 metrics 结构不变，只读核验不向外暴露内部可变记录或 token", () => {
  const s = createComputeSession();
  assert.deepEqual(Object.keys(s), ["consume", "metrics"]);
  const before = s.metrics();
  assert.deepEqual(Object.keys(before).sort(), ["computeCalls", "consumers", "revokedBatches"]);
  const res = runC1JointPipeline(makeInput({ session: s }));
  assert.equal(res.joint.gate, "computed");
  assert.deepEqual(Object.keys(s), ["consume", "metrics"]);
  assert.deepEqual(Object.keys(s.metrics()).sort(), ["computeCalls", "consumers", "revokedBatches"]);
  assert.equal(lookupConsumptionRecord(res.entries.ask)?.consumer, "ask");
});
