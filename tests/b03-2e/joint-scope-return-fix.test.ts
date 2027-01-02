// SFDE-B03-2E-1-FIX 增量专项：仅针对 R01/R02/R03 阻断项与 R03 附带形状异常。
// 独立预期来自 expected-cases / 公开夹具与已知注入常量；运行实现不读预期。仅工程自测，验收待 Codex PMA。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "../helpers/util.ts";
import { createComputeSession, lookupConsumptionRecord } from "../b03-2g-1/lab/session.mjs";
import { canonical, computeDailyNet, sha256Hex } from "../b03-2g-1/lab/compute.mjs";
import { loadRenderer } from "../b03-2g-1/lab/cli.mjs";
import { verifySharedConsumption } from "../b03-2g-1/lab/verify-shared.mjs";
import { loadRules } from "../b03-2c/c/local-rules.mjs";
import { runSemanticCheck } from "../b03-2d/c/semantic-check.mjs";
import { runC1JointPipeline, runC1Pipeline } from "../b03-2g-2/pipeline.mjs";
import { runCli } from "../b03-2g-2/cli.mjs";
import { rawVariant } from "../b03-2g-2/variants.mjs";
import { AUTH, EXPECTED_CASES, REQUEST, constraintFixture, fixture, pkgRoot, visibleHtml } from "./test-util.ts";

const { render } = await loadRenderer(pkgRoot);
const BASE = constraintFixture("semantic-c1");
const JAN = "2026-01-31";
const FEB = "2026-02-01";
const BASE_ROWS = EXPECTED_CASES.cases["baseline-r2"].rows as any[];

function jointInput(overrides: Record<string, any> = {}) {
  return {
    raw: structuredClone(fixture("raw-c1")),
    rules: loadRules(),
    ruleVersion: "r2",
    request: structuredClone(REQUEST),
    authorization: { ...AUTH },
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

function injectSession(fn: (result: any, args: any) => void) {
  return createComputeSession({
    compute: (args: any) => {
      const result = computeDailyNet(args);
      fn(result, args);
      return reseal(result);
    },
  });
}

function assertNoAcceptedCompute(res: any) {
  for (const entry of Object.values(res.entries) as any[]) {
    assert.ok(entry.status !== "ok" && entry.status !== "limited", `入口不得成功：${entry.kind}/${entry.status}`);
    assert.equal(entry.rows, null);
    assert.equal(entry.html ?? null, null);
    assert.equal(entry.answer ?? null, null);
    assert.equal(entry.callId, null);
    assert.equal(entry.computeDigest, null);
    assert.equal(lookupConsumptionRecord(entry), null, "拒绝/失败不得留下消费凭据");
  }
  assert.equal(res.verification?.ok, false, "联合 verification 不得通过");
  assert.equal(res.joint.verificationOk, false);
  assert.notEqual(res.joint.gate, "computed", "失败不得 gate=computed");
}

test("FIX-R01 全域 prior 遇仅甲/仅首日请求或许可：不按业务删除、不访问也不泄露域外键/明细/计数", () => {
  const prior = runC1JointPipeline(jointInput({ ruleVersion: "r2" }));
  assert.equal(prior.semantic.status, "pass");
  const markedRaw = structuredClone(fixture("raw-c1"));
  markedRaw.rows.find((r: any) => r.store === "乙").id = "outsideStoreMarker";
  const markedPrior = runC1JointPipeline(jointInput({ raw: markedRaw, ruleVersion: "r2" })).semantic;

  const narrowCases = [
    { name: "req+auth store", request: { scope: "C", stores: ["甲"], dates: [JAN, FEB] }, authorization: { ...AUTH, stores: ["甲"] } },
    { name: "req-only store", request: { scope: "C", stores: ["甲"], dates: [JAN, FEB] }, authorization: { ...AUTH } },
    { name: "req+auth date", request: { scope: "C", stores: ["甲", "乙"], dates: [JAN] }, authorization: { ...AUTH, dates: [JAN] } },
    { name: "req-only date", request: { scope: "C", stores: ["甲", "乙"], dates: [JAN] }, authorization: { ...AUTH } },
  ];
  for (const item of narrowCases) {
    const res = runC1JointPipelineStandard(item, prior.semantic);
    const markerRes = runC1JointPipeline(jointInput({ request: item.request, authorization: item.authorization, priorReport: markedPrior }));
    assert.ok(!JSON.stringify({ e: markerRes.semantic, j: markerRes.joint }).includes("outsideStoreMarker"));
    assert.equal(res.verification.ok, true, `${item.name}: 缩域本身不阻断当前计算`);
    assert.equal(res.joint.gate, "computed");
    const evo = res.semantic.evolution;
    for (const k of ["changedEvents", "newEvents", "removedEvents", "missingPriorDigestEvents", "newObjects", "removedObjects", "changedObjects"]) {
      assert.deepEqual(evo[k], [], `${item.name}: evolution.${k} 不把限域裁剪当增删`);
    }
    assert.equal(evo.requiresRevalidation, true);
    assert.equal(evo.evidenceIncomplete, true);
    assert.equal(evo.scopeComparable, false);
    assert.deepEqual(res.joint.constraints.evolution, evo, "joint.constraints.evolution 同步受控结果");
    const dumped = JSON.stringify({ e: res, j: res.joint });
    assert.ok(!dumped.includes("outsideStoreMarker"), `${item.name}: 不外泄域外事件标识`);
    const evoDump = JSON.stringify(evo);
    assert.ok(!evoDump.includes("C|d|") && !evoDump.includes("C|e|"), `${item.name}: evolution 不输出域外删除对象键`);
    if (item.name.includes("store")) {
      assert.ok(!dumped.includes("C|e|") && !dumped.includes("e@1"), `${item.name}: e 属域外时全报告不泄露 e 的键`);
    }
    const allowedIds = res.joint.inputEventIds as string[];
    assert.ok(allowedIds.length > 0);
    assert.ok(allowedIds.every((id) => id !== "outsideStoreMarker"));
  }

  // 未许可 prior 明细读取器：缩域不可证同域时绝不访问 prior 的 eventKeys/eventDigests/objects。
  const poisonPrior = structuredClone(prior.semantic);
  let forbiddenReads = 0;
  Object.defineProperty(poisonPrior, "objects", { get() { forbiddenReads++; throw new Error("forbidden objects read"); } });
  for (const key of ["eventKeys", "eventDigests"]) {
    Object.defineProperty(poisonPrior.loaded.facts, key, { get() { forbiddenReads++; throw new Error("forbidden facts key read"); } });
  }
  const safe = runC1JointPipeline(jointInput({
    request: { scope: "C", stores: ["甲"], dates: [JAN, FEB] },
    priorReport: poisonPrior,
  }));
  assert.equal(forbiddenReads, 0, "不可比路径未读取历史事件键/摘要/对象明细");
  assert.equal(safe.semantic.evolution.requiresRevalidation, true);
  assert.equal(safe.entries.ask.status, "ok");

  // 无范围凭据的历史报告（如 08D 独立入口报告）同样只报证据不足，不做删除判定。
  const standalonePrior = runSemanticCheck({ factsInput: fixture("raw-c1"), rules: loadRules(), ruleVersions: ["r2"], constraints: structuredClone(BASE) });
  const legacy = runC1JointPipeline(jointInput({
    request: { scope: "C", stores: ["甲"], dates: [JAN] },
    priorReport: standalonePrior,
  }));
  assert.equal(legacy.semantic.evolution.removedEvents.length, 0);
  assert.equal(legacy.semantic.evolution.removedObjects.length, 0);
  assert.equal(legacy.semantic.evolution.requiresRevalidation, true);
});

function runC1JointPipelineStandard(item: any, priorReport: any) {
  return runC1JointPipeline(jointInput({ request: item.request, authorization: item.authorization, priorReport }));
}

test("FIX-R01b 同有效范围仍保留真实演进与真正删除（防一律删对比）", () => {
  const reqNarrow = { scope: "C", stores: ["甲"], dates: [JAN, FEB] };
  const authNarrow = { ...AUTH, stores: ["甲"] };
  const prior = runC1JointPipeline(jointInput({ request: reqNarrow, authorization: authNarrow }));
  const replay = runC1JointPipeline(jointInput({ request: reqNarrow, authorization: authNarrow, priorReport: prior.semantic }));
  assert.equal(replay.semantic.evolution.requiresRevalidation, false, "同范围原样重放不误报重验");
  assert.equal(replay.semantic.evolution.scopeComparable, undefined);

  const removedD = fixture("raw-c1");
  removedD.rows = removedD.rows.filter((r: any) => r.id !== "d");
  const deleted = runC1JointPipeline(jointInput({ raw: removedD, request: reqNarrow, authorization: authNarrow, priorReport: prior.semantic }));
  assert.deepEqual(deleted.semantic.evolution.removedEvents, ["d"], "同范围真实删除如实报告");
  assert.ok(deleted.semantic.evolution.removedObjects.includes("C|d|1|net|r2"));
  assert.ok(deleted.semantic.evolution.removedObjects.includes("C|d|1|returnDisplay|r2|originalSaleDate"));
  assert.equal(deleted.semantic.evolution.requiresRevalidation, true);

  const plus = runC1JointPipeline(jointInput({ raw: rawVariant("plus15"), request: reqNarrow, authorization: authNarrow, priorReport: prior.semantic }));
  assert.ok(plus.semantic.evolution.newEvents.includes("f"));
  assert.equal(plus.semantic.evolution.requiresRevalidation, true);
  assert.equal(plus.verification.ok, true);
});

test("FIX-R02 内容摘要自洽但错批/异版/同键异额/越界/缺行/单位与依据错：冻结前拒绝、不缓存、不消费、不展示", () => {
  const r1 = loadRules().find((r: any) => r.ruleVersion === "r1");
  const narrowStore = { scope: "C", stores: ["甲"], dates: [JAN, FEB] };
  const narrowDate = { scope: "C", stores: ["甲", "乙"], dates: [JAN] };
  const cases: Array<{ tag: string; fn: any; extra?: any; forbid: string }> = [
    { tag: "same-key-diff-amount", fn: (r: any) => r.rows.push({ ...r.rows[0], netMinor: 88881 }), forbid: "88881" },
    { tag: "wrong-batch", fn: (r: any) => { r.batch = "C9"; }, forbid: "C9" },
    { tag: "wrong-fact-version", fn: (r: any) => { r.factVersion = "f-old"; }, forbid: "f-old" },
    { tag: "r1-returned-for-r2", fn: (r: any, a: any) => Object.assign(r, computeDailyNet({ ...a, rule: r1 })), forbid: "" },
    { tag: "basis-mismatch", fn: (r: any) => { r.returnBasis = "eventDate"; }, forbid: "" },
    { tag: "unit-mismatch", fn: (r: any) => { r.unit = "yuan"; }, forbid: "yuan" },
    { tag: "missing-row", fn: (r: any) => { r.rows.pop(); }, forbid: "" },
    { tag: "state-value-mismatch", fn: (r: any) => { r.rows[0].netMinor = 77777; r.rows[0].netState = "missing"; }, forbid: "77777" },
    { tag: "outside-store", fn: (r: any) => { r.rows[0].store = "乙"; }, extra: { request: narrowStore, authorization: { ...AUTH, stores: ["甲"] } }, forbid: "乙" },
    { tag: "outside-date", fn: (r: any) => { r.rows[0].date = FEB; }, extra: { request: narrowDate, authorization: { ...AUTH, dates: [JAN] } }, forbid: FEB },
  ];
  for (const c of cases) {
    const session = injectSession(c.fn);
    const res = runC1JointPipeline(jointInput({ session, ...(c.extra ?? {}) }));
    assertNoAcceptedCompute(res);
    assert.equal(session.metrics().computeCalls, 0, `${c.tag}: 拒绝结果不计入会话成功精算缓存计数`);
    assert.equal(session.metrics().consumers.length, 0, `${c.tag}: 拒绝结果不产生消费日志`);
    if (c.forbid) {
      const printed = JSON.stringify({ ...res.entries });
      if (c.tag === "outside-date") {
        assert.ok(!printed.includes('"rows":[{'), "越界日期不展示任何行");
      } else {
        assert.ok(!printed.includes(c.forbid), `${c.tag}: 入口与诊断不回显被注入异常值 ${c.forbid}`);
      }
    }
  }
});

test("FIX-R02b 无原overlay/限用/旧入口热缓存/正反序/恢复/合法重放与真实金额流入两端", () => {
  // 1. 合法金额变化进入两端可见输出
  const changedAmount = 11357;
  const legal = runC1JointPipeline(jointInput({
    session: injectSession((r: any) => { r.rows[0].netMinor = changedAmount; }),
  }));
  assert.equal(legal.entries.report.status, "ok");
  assert.equal(legal.entries.ask.status, "ok");
  assert.equal(legal.verification.ok, true);
  assert.equal(legal.joint.gate, "computed");
  assert.ok(visibleHtml(legal.entries.report.html).includes(String(changedAmount)));
  assert.ok(legal.entries.ask.answer.includes(String(changedAmount)));

  // 2. 限用结果保留且核验通过
  const limited = runC1JointPipeline(jointInput({ raw: rawVariant("missing-link") }));
  assert.equal(limited.entries.report.status, "limited");
  assert.equal(limited.entries.ask.status, "limited");
  assert.equal(limited.verification.ok, true);
  assert.equal(limited.joint.gate, "computed");

  // 3. 旧入口（runC1Pipeline 无守卫键）热缓存含错批：联合不消费该缓存，且不增加成功精算或消费记录
  const hotSession = injectSession((r: any) => { r.batch = "C9"; });
  const indep = runC1Pipeline({ raw: fixture("raw-c1"), rules: loadRules(), ruleVersion: "r2", request: REQUEST, authorization: AUTH, render, session: hotSession });
  assert.equal(indep.entries.report.status, "ok", "前置：独立无守卫入口自身缓存了异常返回");
  const callsBefore = hotSession.metrics().computeCalls;
  const consumersBefore = hotSession.metrics().consumers.length;
  const afterHot = runC1JointPipeline(jointInput({ session: hotSession }));
  assertNoAcceptedCompute(afterHot);
  assert.equal(hotSession.metrics().computeCalls, callsBefore, "热缓存后错误尝试未产生新的成功缓存精算");
  assert.equal(hotSession.metrics().consumers.length, consumersBefore, "错误尝试未新增消费记录");

  // 4. 坏→好恢复、好→坏正反序与合法重放计数
  let bad = true;
  const toggleSession = injectSession((r: any) => { if (bad) r.factVersion = "f-bad"; });
  const firstBad = runC1JointPipeline(jointInput({ session: toggleSession }));
  assertNoAcceptedCompute(firstBad);
  assert.equal(toggleSession.metrics().computeCalls, 0);
  bad = false;
  const recovered = runC1JointPipeline(jointInput({ session: toggleSession }));
  assert.equal(recovered.verification.ok, true);
  assert.equal(toggleSession.metrics().computeCalls, 1);
  const replay = runC1JointPipeline(jointInput({ session: toggleSession }));
  assert.equal(replay.verification.ok, true);
  assert.equal(toggleSession.metrics().computeCalls, 1, "合法重放命中已核缓存");
  assert.notEqual(lookupConsumptionRecord(replay.entries.ask), lookupConsumptionRecord(recovered.entries.ask), "每次消费有新凭据");

  const revOrder = runC1JointPipeline(jointInput({ session: toggleSession, consumers: ["ask", "report"] }));
  assert.equal(revOrder.verification.ok, true);
  assert.equal(toggleSession.metrics().computeCalls, 1);
});

test("FIX-R03 区分共享返回、实际展示与联合结论：无渲染/失败/单端/错约束拼接受控", () => {
  const nohtml = runC1JointPipeline(jointInput({ render: null }));
  assert.equal(nohtml.joint.sharedConsumptionOk, true, "两端确实消费同一返回（共享返回层）");
  assert.equal(nohtml.joint.displayOk, false, "报告无可见 HTML（实际展示层）");
  assert.equal(nohtml.verification.ok, false, "联合结论不得通过");
  assert.equal(nohtml.joint.verificationOk, false);
  assert.notEqual(nohtml.joint.gate, "computed");

  const failed = runC1JointPipeline(jointInput({ session: createComputeSession({ compute: () => { throw new Error("unavailable"); } }) }));
  assertNoAcceptedCompute(failed);

  for (const single of ["ask", "report"]) {
    const one = runC1JointPipeline(jointInput({ consumers: single }));
    assert.equal(one.entries[single].status, "ok");
    assert.equal(one.joint.verificationOk, false, `${single} 单端不得冒充双端通过`);
    assert.equal(one.verification.ok, false);
    assert.notEqual(one.joint.gate, "computed");
    const oneBad = runC1JointPipeline(jointInput({ consumers: single, session: injectSession((r: any) => { r.batch = "C9"; }) }));
    assert.equal(oneBad.entries[single].status, "error");
    assert.notEqual(oneBad.joint.gate, "computed");
    assert.equal(oneBad.verification.ok, false);
  }

  // 同一缓存不同约束：共享精算缓存合法复用，但联合层各自绑定当次约束与新消费凭据；verifySharedConsumption 保持原职责。
  const session = createComputeSession();
  const x = runC1JointPipeline(jointInput({ session, constraints: structuredClone(BASE) }));
  const y = runC1JointPipeline(jointInput({ session, constraints: { ...structuredClone(BASE), constraintSetId: "renewed-constraints" } }));
  assert.notEqual(x.joint.constraints.sha256, y.joint.constraints.sha256);
  assert.equal(lookupConsumptionRecord(x.entries.ask).result, lookupConsumptionRecord(y.entries.ask).result, "精算输入未变可共用冻结返回");
  assert.equal(x.joint.bindingOk, true);
  assert.equal(x.joint.binding.constraintsSha256, x.joint.constraints.sha256);
  assert.equal(y.joint.binding.constraintsSha256, y.joint.constraints.sha256);
  assert.notEqual(lookupConsumptionRecord(x.entries.ask), lookupConsumptionRecord(y.entries.ask));
  assert.equal(verifySharedConsumption({ session, outputs: [x.entries.report, y.entries.ask] }).ok, true, "保持原 verifySharedConsumption 只核共享返回职责");
  assert.equal(x.joint.bindingOk, true);
  assert.equal(x.joint.verificationOk, true);
  assert.deepEqual(JSON.parse(JSON.stringify(x.joint)), x.joint, "joint 组合记录保持纯 JSON");

  // 包装会话回吐旧 run 的 report 消费载荷、不执行本次 report consume：联合层拒绝把旧凭据当本次双端消费。
  const s2 = createComputeSession();
  const captured: any[] = [];
  const origConsume = s2.consume;
  s2.consume = (args: any) => {
    const payload = origConsume(args);
    if (args.consumer === "report" && captured.length === 0) captured.push(payload);
    return payload;
  };
  const first = runC1JointPipeline(jointInput({ session: s2, constraints: structuredClone(BASE) }));
  assert.equal(first.verification.ok, true);
  assert.equal(captured.length, 1);
  s2.consume = (args: any) => {
    if (args.consumer === "report") return captured[0];
    return origConsume(args);
  };
  const spliced = runC1JointPipeline(jointInput({ session: s2, constraints: { ...structuredClone(BASE), constraintSetId: "other-c" } }));
  assert.equal(spliced.verification.ok, false, "旧报告凭据拼本次问答不得通过联合结论");
  assert.equal(spliced.joint.verificationOk, false);
  assert.notEqual(spliced.joint.gate, "computed");
  assert.equal(spliced.joint.sharedConsumptionOk, true, "共享返回层可能同值通过，但联合层独立拦截非本次消费");
});

test("FIX-R03b objectTypes[0].identity=12 按错误状态受控拒绝、不抛 TypeError、零预读；CLI 联合非 computed 不写出", async (t: any) => {
  for (const badIdentity of [12, { field: "eventId" }]) {
    const bad = structuredClone(BASE);
    bad.objectTypes[0].identity = badIdentity as any;
    let rawReads = 0;
    const input: any = jointInput({ constraints: bad });
    Object.defineProperty(input, "raw", { get() { rawReads++; throw new Error("raw should not be read"); } });
    const res = runC1JointPipeline(input);
    assert.equal(rawReads, 0, "形状无效在读原料前停止");
    assert.ok(res.entries.ask.status === "stopped" || res.entries.ask.status === "error");
    assert.notEqual(res.joint.gate, "computed");
    assert.equal(res.verification, null);
  }

  const dir = makeTempDir("sfde-2e1-fix-cli-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = (name: string, value: any) => {
    const p = join(dir, name);
    writeFileSync(p, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    return p;
  };
  const out = join(dir, "single-out.json");
  const res = await runCli([
    "--raw", w("raw.json", fixture("raw-c1")),
    "--rules-file", w("rules.json", loadRules()),
    "--rule-version", "r2",
    "--request", w("request.json", REQUEST),
    "--authorization", w("auth.json", AUTH),
    "--constraints", w("constraints.json", BASE),
    "--consumer", "ask",
    "--out", out,
    "--package-root", pkgRoot,
  ], { cwd: dir });
  assert.equal(res.exitCode, 2, "联合单端不作为双端成功写出");
  assert.deepEqual(res.summary.written, []);
  assert.equal(existsSync(out), false);
});
