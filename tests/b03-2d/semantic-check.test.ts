// B03-2D（08D）· 场景 C 最小语义检查：实际调用 08B 转换与 08C 裁决，核 C 身份与日期绑定、
// 多起点/角色合法并存、同一身份互斥、缺锚/未决/撤回、同名不兼容、r1 与 r2 只改退货展示依据、
// 原单缺失局部限用与修复恢复。独立预期手写在 expected/，检查器不读取。只证明确定性工程事实；
// 结构通过不替代计算与消费验收，真实行为与迁移 NOT_PROVED。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir, readJson, repoRoot } from "../helpers/util.ts";
import { confirmRule, loadRules, restoreRule, withdrawRule } from "../b03-2c/c/local-rules.mjs";
import { SemanticCheckError, runSemanticCheck, validateConstraintSet } from "./c/semantic-check.mjs";
import { ensureMinimalPackage } from "./ensure-package.ts";

// 并行测试文件共用 build/packages：任何文件读取包内文件前先等锁并确保包新鲜，避免与 r06 文件顶层重打包并发读到半包。
ensureMinimalPackage();

const c1Dir = join(repoRoot, "tests/b03-2b/fixtures/c1");
const d2Dir = join(repoRoot, "tests/b03-2d");
const cli = join(d2Dir, "c/semantic-check.mjs");
const input = (name: string) => readJson(join(c1Dir, name));
const constraints = (name: string) => readJson(join(d2Dir, `c/constraints/${name}.json`));
const candidates = (name: string) => readJson(join(d2Dir, `c/candidates/${name}.json`));
const expected = (name: string) => readJson(join(d2Dir, `expected/${name}.json`));
const BASE = constraints("semantic-c1");
const META = { by: "08D 验收侧合成角色", at: "2026-02-10", reason: "08D 离线验收" };

function run(opts: Record<string, any>) {
  return runSemanticCheck({ constraints: BASE, ...opts });
}

function checkById(report: any, id: string) {
  return report.checks.find((c: any) => c.id === id);
}

function nonPass(report: any) {
  return report.checks.filter((c: any) => c.verdict !== "pass").map((c: any) => ({ id: c.id, verdict: c.verdict }));
}

function assertAgainstExpected(report: any, exp: any, label: string) {
  assert.equal(report.status, exp.status, `${label}: status`);
  for (const k of ["scope", "batch", "factVersion", "currency", "status"]) assert.equal(report.loaded.facts[k], exp.facts[k], `${label}: facts.${k}`);
  assert.deepEqual(report.loaded.facts.eventKeys, exp.facts.eventKeys, `${label}: eventKeys`);
  const loaded: Record<string, string> = {};
  for (const r of report.loaded.rules.loaded) loaded[r.ruleVersion] = r.status;
  assert.deepEqual(loaded, exp.rulesLoaded, `${label}: rules actually loaded`);
  assert.equal(report.loaded.rules.selected.length, exp.selected.length, `${label}: one selection per requested version`);
  exp.selected.forEach((s: any, i: number) => {
    const a = report.loaded.rules.selected[i];
    for (const k of ["requested", "ruleVersion", "ruleStatus", "status", "batchStopped"]) assert.equal(a[k], s[k], `${label}: selected[${i}].${k}`);
    assert.equal(a.basis.net, s.net, `${label}: selected[${i}].net`);
    assert.equal(a.basis.returnDisplay, s.returnDisplay, `${label}: selected[${i}].returnDisplay`);
    assert.deepEqual(a.effective, s.effective, `${label}: selected[${i}].effective`);
    assert.deepEqual(a.stopped.map((x: any) => ({ scope: x.scope, code: x.code, eventIds: x.eventIds, column: x.column })), s.stopped, `${label}: selected[${i}].stopped`);
  });
  assert.deepEqual(report.objects.map((o: any) => o.key), exp.objectKeys, `${label}: object identities`);
  for (const [key, b] of Object.entries(exp.dateBindings ?? {})) {
    const o = report.objects.find((x: any) => x.key === key);
    assert.deepEqual(o.dateBinding, b, `${label}: date binding of ${key}`);
  }
  for (const [key, ka] of Object.entries(exp.knowledgeAnchors ?? {})) {
    const o = report.objects.find((x: any) => x.key === key);
    assert.deepEqual(o.knowledgeAnchor, ka, `${label}: knowledge anchor of ${key}`);
  }
  for (const key of exp.absentObjectKeys ?? []) assert.equal(report.objects.some((o: any) => o.key === key), false, `${label}: ${key} must not be materialised`);
  assert.deepEqual(nonPass(report), exp.nonPassChecks, `${label}: non-pass checks`);
  assert.deepEqual(report.limitedObjects.map((l: any) => ({ ruleVersion: l.ruleVersion, scope: l.scope, code: l.code, eventIds: l.eventIds, column: l.column })), exp.limitedObjects, `${label}: limited objects`);
  for (const u of exp.upstreamInterception ?? []) assert.ok(report.upstreamInterception.some((x: any) => x.code === u.code && x.id === u.id), `${label}: upstream interception ${u.code}:${u.id}`);
  assert.equal(report.computationVerified, false, `${label}: computation not verified here`);
  assert.equal(report.consumptionVerified, false, `${label}: consumption not verified here`);
  assert.ok(report.notProved.length >= 3, `${label}: notProved listed`);
}

test("08D 基线：已核原料按 r1 检查通过，实际加载 r0/r1/r2 与对象身份、日期绑定、知识锚点与独立预期一致", () => {
  const raw = input("raw-c1.json");
  const snap = JSON.stringify(raw);
  const report = run({ factsInput: raw, ruleVersions: ["r1"] });
  assertAgainstExpected(report, expected("expected-r1-f1"), "r1/f1");
  assert.equal(JSON.stringify(raw), snap, "输入原料不被改动");
  const d = report.objects.find((o: any) => o.key === "C|d|1|returnDisplay|r1|eventDate");
  assert.deepEqual(d.factAnchor, { id: "d", revision: "1", date: "2026-02-01", type: "return", amountMinor: -1000, originalSaleDate: "2026-01-31" }, "事实锚点取自实际加载的 08B 事件字段");
  assert.deepEqual(d.identity, { scope: "C", eventId: "d", revision: "1", role: "returnDisplay", ruleVersion: "r1", basis: "eventDate" }, "身份带范围、事件、修订、角色、规则版本与依据");
  assert.ok(report.loaded.rules.fileDigests && Object.keys(report.loaded.rules.fileDigests).sort().join(",") === "r0-pending.json,r1-confirmed.json,r2-confirmed.json", "实际加载的规则文件摘要");
  assert.ok(/^[0-9a-f]{64}$/.test(report.loaded.rules.ruleDigests.r2), "规则版本摘要可核对");
  assert.match(report.loaded.facts.inputSha256, /^[0-9a-f]{64}$/);
});

test("08D r1 与 r2 只改退货展示依据：净额对象的事实锚点与日期绑定完全相同，退货展示对象只换依据与绑定字段", () => {
  const raw = input("raw-c1.json");
  const r1 = run({ factsInput: raw, ruleVersions: ["r1"] });
  const r2 = run({ factsInput: raw, ruleVersions: ["r2"] });
  assertAgainstExpected(r2, expected("expected-r2-f1"), "r2/f1");
  const strip = (o: any) => ({ ...o, key: o.key.replace(/\|r[12]$/, "|*"), identity: { ...o.identity, ruleVersion: "*" }, knowledgeAnchor: { ...o.knowledgeAnchor, ruleVersion: "*" } });
  const nets1 = r1.objects.filter((o: any) => o.objectType === "net").map(strip);
  const nets2 = r2.objects.filter((o: any) => o.objectType === "net").map(strip);
  assert.deepEqual(nets2, nets1, "净额对象在 r1 与 r2 下只有规则版本不同");
  const disp1 = r1.objects.filter((o: any) => o.objectType === "returnDisplay").map(strip);
  const disp2 = r2.objects.filter((o: any) => o.objectType === "returnDisplay").map(strip);
  assert.notDeepEqual(disp2, disp1, "退货展示对象随依据变化");
  assert.deepEqual(disp2.map((o: any) => o.dateBinding), [{ field: "originalSaleDate", value: "2026-01-31" }, { field: "originalSaleDate", value: "2026-01-31" }]);
  assert.deepEqual(disp2.map((o: any) => o.identity.basis), ["originalSaleDate", "originalSaleDate"]);
  assert.deepEqual(disp2.map((o: any) => o.factAnchor), disp1.map((o: any) => o.factAnchor), "事实锚点（同一事件字段）不变，只有绑定依据变");
});

test("08D 多起点合法并存：两个系统分别按 r1、r2 辨认同一批事实，14 个对象互不碰撞；自报 verified 标记只记录不采信", () => {
  const raw = input("raw-c1.json");
  const report = run({ factsInput: raw, ruleVersions: ["r1", "r2"], candidates: candidates("two-systems-r1-r2") });
  assert.equal(report.status, "pass", JSON.stringify(nonPass(report)));
  assert.equal(report.objects.length, 14);
  assert.equal(new Set(report.objects.map((o: any) => o.key)).size, 14, "身份键唯一");
  assert.equal(checkById(report, "S4-version-distinct").verdict, "pass");
  assert.equal(checkById(report, "S3-role-distinct").verdict, "pass");
  assert.equal(report.candidates.length, 6);
  assert.ok(report.candidates.every((c: any) => c.verdict === "pass"), JSON.stringify(report.candidates));
  assert.deepEqual(report.selfReportedClaimsNotTrusted.candidates.map((c: any) => c.key), ["C|a|1|net|r2", "C|d|1|returnDisplay|r2|originalSaleDate"], "verified 标记被记录但不作为依据");
  // 同一事件 c 的退货展示在 r1 与 r2 下是两个合法对象，不是后者覆盖前者
  assert.ok(report.objects.some((o: any) => o.key === "C|c|1|returnDisplay|r1|eventDate") && report.objects.some((o: any) => o.key === "C|c|1|returnDisplay|r2|originalSaleDate"));
});

test("08D 身份漏掉规则版本：单一版本看不出问题，两个系统同时辨认即碰撞拒绝；身份漏掉角色：净额与退货展示碰撞拒绝", () => {
  const raw = input("raw-c1.json");
  const single = run({ factsInput: raw, ruleVersions: ["r1"], constraints: constraints("semantic-c1-coarse-version") });
  assert.equal(single.status, "pass", "单一起点下粗粒度身份不暴露碰撞");
  const both = run({ factsInput: raw, ruleVersions: ["r1", "r2"], constraints: constraints("semantic-c1-coarse-version") });
  assert.equal(both.status, "rejected");
  const s4 = checkById(both, "S4-version-distinct");
  assert.equal(s4.verdict, "reject");
  assert.deepEqual(s4.evidence.map((e: any) => e.key), ["C|a|1|net", "C|b|1|net", "C|c|1|net", "C|d|1|net", "C|e|1|net"]);
  const coarseRole = run({ factsInput: raw, ruleVersions: ["r1"], constraints: constraints("semantic-c1-coarse-role") });
  assert.equal(coarseRole.status, "rejected");
  const s3 = checkById(coarseRole, "S3-role-distinct");
  assert.equal(s3.verdict, "reject");
  assert.deepEqual(s3.evidence, [{ key: "C|c|1|r1", objects: ["net", "returnDisplay"] }, { key: "C|d|1|r1", objects: ["net", "returnDisplay"] }]);
  assert.equal(checkById(coarseRole, "S1-unique-contribution").verdict, "reject", "同键异内容不覆盖");
});

test("08D 同一身份互斥归属与日期字段接反：第二个归属拒绝不覆盖，候选绑错日期字段被拒", () => {
  const raw = input("raw-c1.json");
  const collision = run({ factsInput: raw, ruleVersions: ["r1", "r2"], candidates: candidates("collision-same-identity") });
  assert.equal(collision.status, "rejected");
  const s2 = checkById(collision, "S2-exclusive-binding");
  assert.equal(s2.verdict, "reject");
  assert.deepEqual(s2.evidence, [{ key: "C|c|1|returnDisplay|r1|", bases: ["eventDate", "originalSaleDate"] }]);
  const second = collision.candidates.find((c: any) => c.key === "C|c|1|returnDisplay|r1|originalSaleDate");
  assert.equal(second.verdict, "reject");
  assert.deepEqual(second.problems, ["CANDIDATE_UNMATCHED"]);
  assert.ok(collision.objects.some((o: any) => o.key === "C|c|1|returnDisplay|r1|eventDate"), "已验对象未被覆盖");
  const wrong = run({ factsInput: raw, ruleVersions: ["r2"], candidates: candidates("wrong-binding-d") });
  assert.equal(wrong.status, "rejected");
  assert.deepEqual(wrong.candidates[0].problems, ["BINDING_MISMATCH:2026-02-01!=2026-01-31"]);
});

test("08D 声明不替代实际加载：退货展示写死发生日在 r1 下通过、在 r2 下拒绝且不物化该类对象", () => {
  const raw = input("raw-c1.json");
  const okR1 = run({ factsInput: raw, ruleVersions: ["r1"], constraints: constraints("semantic-c1-wrong-binding") });
  assert.equal(okR1.status, "pass");
  assert.equal(okR1.objects.length, 7);
  const badR2 = run({ factsInput: raw, ruleVersions: ["r2"], constraints: constraints("semantic-c1-wrong-binding") });
  assert.equal(badR2.status, "rejected");
  const s5 = checkById(badR2, "S5-binding:returnDisplay@r2");
  assert.equal(s5.verdict, "reject");
  assert.match(s5.detail, /声明固定绑定 eventDate.*实际加载规则 r2 的依据为 originalSaleDate/);
  assert.equal(badR2.objects.length, 5);
  assert.ok(badR2.objects.every((o: any) => o.objectType === "net"), "净额对象不受退货展示错误声明影响");
});

test("08D 缺锚不默认通过：约束指向未决 r0 或不存在的 r9 时拒绝，对象虽可推导也不得视为通过", () => {
  const raw = input("raw-c1.json");
  const pending = run({ factsInput: raw, ruleVersions: ["r1"], constraints: constraints("semantic-c1-pending-anchor") });
  assert.equal(pending.status, "rejected");
  assert.equal(checkById(pending, "S6-anchor:S5-date-binding").verdict, "reject");
  assert.match(checkById(pending, "S6-anchor:S5-date-binding").detail, /RULE_PENDING/);
  assert.equal(pending.objects.length, 7, "对象按 r1 推导，但报告整体不通过");
  const unknown = run({ factsInput: raw, ruleVersions: ["r1"], constraints: constraints("semantic-c1-unknown-anchor") });
  assert.equal(unknown.status, "rejected");
  assert.match(checkById(unknown, "S6-anchor:S5-date-binding").detail, /RULE_UNKNOWN/);
  const r0 = run({ factsInput: raw, ruleVersions: ["r0"] });
  assert.equal(r0.status, "rejected");
  assert.equal(r0.loaded.rules.selected[0].stopped[0].code, "RULE_PENDING");
  assert.equal(r0.objects.length, 0);
});

test("08D 撤回后停止、恢复后重验；未决规则经 08C 确认后通过；规则数组与磁盘实件不变", () => {
  const raw = input("raw-c1.json");
  const rules = loadRules();
  const snap = JSON.stringify(rules);
  const before = run({ factsInput: raw, rules, ruleVersions: ["r2"] });
  assert.equal(before.status, "pass");
  const withdrawn = withdrawRule(rules, "r2", META);
  const w = run({ factsInput: raw, rules: withdrawn, ruleVersions: ["r2"] });
  assert.equal(w.status, "rejected");
  assert.equal(w.loaded.rules.selected[0].stopped[0].code, "RULE_WITHDRAWN");
  assert.equal(w.loaded.rules.loaded.find((r: any) => r.ruleVersion === "r2").status, "withdrawn", "实际加载的是撤回后的状态");
  assert.notEqual(w.loaded.rules.ruleDigests.r2, before.loaded.rules.ruleDigests.r2, "规则摘要随撤回变化");
  assert.equal(JSON.stringify(rules), snap, "原规则数组未被改动");
  const restored = restoreRule(withdrawn, "r2", { ...META, at: "2026-02-11" });
  const r = run({ factsInput: raw, rules: restored, ruleVersions: ["r2"], priorReport: w });
  assert.equal(r.status, "pass", "恢复后按当前实际规则重跑通过");
  assert.equal(r.evolution.rulesChanged, true);
  assert.equal(r.evolution.requiresRevalidation, true, "恢复后需重验依赖，不自动沿用旧结论");
  assert.notEqual(r.loaded.rules.ruleDigests.r2, before.loaded.rules.ruleDigests.r2, "恢复后摘要与撤回前不同（历史已追加）");

  const def = {
    effectiveFrom: "2026-01-31", effectiveTo: "2026-02-01", netBasis: "eventDate", returnBasis: "eventDate", currency: "CNY",
    adjudicator: "门店运营负责人（合成角色）", decidedOn: "2026-02-03",
    evidence: ["rounds/round-1-unadjudicated.md", "rounds/round-2-confirmed-r1.md"],
    display: { returnAbsolute: true, noReturn: "blank", zeroReturn: 0 },
  };
  const confirmed = confirmRule(rules, "r0", def, META);
  const c0 = run({ factsInput: raw, rules: confirmed, ruleVersions: ["r0"] });
  assert.equal(c0.status, "pass", JSON.stringify(nonPass(c0)));
  assert.equal(c0.loaded.rules.selected[0].ruleVersion, "r0");
  assert.ok(c0.objects.every((o: any) => o.identity.ruleVersion === "r0" && o.knowledgeAnchor.ruleVersion === "r0"), "对象与知识锚点都指向实际加载的 r0");
});

test("08D 不指定版本时两个已确认版本并存即歧义拒绝，不按默认成功；事件出窗口只停该行", () => {
  const raw = input("raw-c1.json");
  const auto = run({ factsInput: raw, ruleVersions: [null] });
  assert.equal(auto.status, "rejected");
  assert.equal(auto.loaded.rules.selected[0].stopped[0].code, "AMBIGUOUS_RULE");
  assert.equal(auto.objects.length, 0);

  const out = structuredClone(raw);
  out.rows.push({ id: "x-out", revision: "1", store: "乙", date: "2026-02-02", type: "sale", amountMinor: 300, originalSaleDate: null, package: "补包", lineNo: 9 });
  const rep = run({ factsInput: out, ruleVersions: ["r1"] });
  assert.equal(rep.status, "limited");
  assert.equal(rep.objects.some((o: any) => o.identity.eventId === "x-out"), false, "出窗口事件不物化");
  assert.deepEqual(rep.limitedObjects.map((l: any) => [l.scope, l.code, l.eventIds]), [["row", "OUT_OF_WINDOW", ["x-out"]]]);
  assert.equal(rep.objects.length, 7, "其余对象照常推导");
});

test("08D 同名不兼容：同名规则定义不同加载即拒绝；f1 候选拿到 f2 上用被拒；演进只重验 c，自报兼容声明不作为依据", () => {
  const raw = input("raw-c1.json");
  const changed = input("changed-c1.json");
  // 同名规则文件定义不同 → 08C loadRules 拒绝 → S0-rules-load 拒绝，不取后者
  const tmp = makeTempDir("b03-2d-dup-rules-");
  cpSync(join(repoRoot, "tests/b03-2c/c/rules"), tmp, { recursive: true });
  // 同名 r1 却是另一套已核定义（取 r2 的定义改名），单个文件形状合法，只有版本名碰撞
  const r2 = readJson(join(tmp, "r2-confirmed.json"));
  writeFileSync(join(tmp, "r1-variant.json"), JSON.stringify({ ...r2, ruleVersion: "r1" }, null, 2));
  const dup = run({ factsInput: raw, rulesDir: tmp, ruleVersions: ["r1"] });
  assert.equal(dup.status, "rejected");
  assert.equal(checkById(dup, "S0-rules-load").verdict, "reject");
  assert.match(checkById(dup, "S0-rules-load").detail, /RULE_VERSION_DUPLICATE/);
  assert.equal(dup.objects.length, 0, "规则未加载不得推导对象");

  // 演进：f1 → f2，范围与批次名不变
  const prior = run({ factsInput: raw, ruleVersions: ["r2"] });
  const stale = run({ factsInput: changed, ruleVersions: ["r2"], candidates: candidates("stale-f1-against-f2") });
  assert.equal(stale.status, "rejected");
  assert.ok(stale.candidates.every((c: any) => c.problems.some((p: string) => p.startsWith("CANDIDATE_FACT_VERSION_MISMATCH:f1!=f2"))));
  assert.ok(stale.candidates.find((c: any) => c.key === "C|c|1|net|r2").problems.includes("CANDIDATE_UNMATCHED"), "c 修订 1 的旧对象在 f2 下不存在");

  const claims = constraints("semantic-c1-claims-f2");
  const evo = run({ factsInput: changed, ruleVersions: ["r2"], constraints: claims, priorReport: prior });
  const exp = expected("expected-evolution-f1-to-f2");
  assert.equal(evo.status, "pass", JSON.stringify(nonPass(evo)));
  for (const k of ["currentFactVersion", "priorFactVersion", "changedEvents", "newEvents", "removedEvents", "rulesChanged", "requiresRevalidation", "compatibilityBasis", "newObjects", "removedObjects", "sameNames"]) {
    assert.deepEqual((evo.evolution as any)[k], (exp as any)[k], `evolution.${k}`);
  }
  assert.equal(evo.evolution.constraintsChanged, true, "换了约束集文件也视为变化");
  const cur = new Set(evo.objects.map((o: any) => o.key));
  for (const k of exp.unchangedObjectKeys) assert.ok(cur.has(k), `未变对象沿用: ${k}`);
  assert.deepEqual(evo.selfReportedClaimsNotTrusted.constraints, exp.selfReportedClaimsNotTrusted, "自报兼容声明只记录");
  assert.ok(!JSON.stringify(evo.checks).includes("compatibleWith"), "自报声明未进入任何判定");
  // 同一约束集、同一事实再跑一次：无变化，不要求重验
  const again = run({ factsInput: changed, ruleVersions: ["r2"], constraints: claims, priorReport: evo });
  assert.equal(again.evolution.requiresRevalidation, false);
});

test("08D 原单缺失只限局部：r2 下 d 的展示列受限、净额与其余对象不受影响；r1 下不缺依据但仍带入上游 limited；修复后恢复", () => {
  const missing = readJson(join(d2Dir, "fixtures/raw-c1-d-original-missing.json"));
  const r2 = run({ factsInput: missing, ruleVersions: ["r2"] });
  assertAgainstExpected(r2, expected("expected-r2-f1-d-original-missing"), "r2/d-missing");
  assert.ok(r2.objects.some((o: any) => o.key === "C|d|1|net|r2"), "d 的净额对象仍在");
  const r1 = run({ factsInput: missing, ruleVersions: ["r1"] });
  assert.equal(r1.status, "limited", "08B 已标 limited，语义检查不冒充全量");
  assert.ok(r1.objects.some((o: any) => o.key === "C|d|1|returnDisplay|r1|eventDate"), "r1 按发生日不缺依据，d 的展示对象可推导");
  assert.equal(r1.limitedObjects.length, 0, "r1 下没有列级停止");
  const fixed = run({ factsInput: input("raw-c1.json"), ruleVersions: ["r2"], priorReport: r2 });
  assert.equal(fixed.status, "pass", "补齐原单后恢复");
  assert.equal(fixed.evolution.removedEvents.length, 0);
  assert.equal(fixed.evolution.requiresRevalidation, true, "修复后按当前输入重验");
  assert.equal(fixed.evolution.priorStatus, "limited", "之前的受限记录保留");
});

test("08D 复用上游拦截：同版冲突与未决原料由 08B 拦截并带入，b 不产生对象；恢复原料后通过", () => {
  const conflict = run({ factsInput: input("conflict-c1.json"), ruleVersions: ["r1"] });
  assert.equal(conflict.status, "limited");
  assert.deepEqual(conflict.upstreamInterception, [{ code: "SAME_REVISION_CONFLICT", id: "b", reason: null }]);
  assert.equal(conflict.objects.some((o: any) => o.identity.eventId === "b"), false);
  assert.equal(conflict.loaded.facts.eventKeys.includes("b@1"), false);
  const pending = run({ factsInput: input("pending-c1.json"), ruleVersions: ["r2"] });
  assert.equal(pending.status, "limited");
  assert.equal(pending.loaded.facts.status, "pending");
  assert.deepEqual(pending.upstreamInterception.map((u: any) => u.code).sort(), ["AMOUNT_INVALID", "ORIGINAL_SALE_DATE_UNVERIFIED", "SOURCE_NOT_CONFIRMED", "SUPPLEMENT_NATURE_UNVERIFIED"]);
  assert.equal(pending.objects.some((o: any) => o.identity.eventId === "d"), false, "金额未核的 d 被 08B 隔离");
  const recovered = run({ factsInput: input("recovery-c1.json"), ruleVersions: ["r2"], priorReport: pending });
  assert.equal(recovered.status, "pass");
  assert.equal(recovered.evolution.requiresRevalidation, true);
  assert.equal(recovered.evolution.priorStatus, "limited");
});

test("08D 约束集形状错误即拒绝，不默认成功；检查器源码不读取独立预期", () => {
  assert.deepEqual(validateConstraintSet({}), ["CONSTRAINT_SET_ID_INVALID", "CONSTRAINT_SCOPE_INVALID", "OBJECT_TYPES_MISSING", "CONSTRAINTS_MISSING"]);
  const bad = structuredClone(BASE);
  bad.objectTypes[0].identity = ["scope", "eventId"];
  assert.ok(validateConstraintSet(bad).includes("IDENTITY_INCOMPLETE:net"));
  const netWithBasis = structuredClone(BASE);
  netWithBasis.objectTypes[0].identity.push("basis");
  assert.ok(validateConstraintSet(netWithBasis).includes("IDENTITY_BASIS_ON_NET:net"));
  const aspectMismatch = structuredClone(BASE);
  aspectMismatch.objectTypes[0].knowledgeAnchor.aspect = "returnBasis";
  assert.ok(validateConstraintSet(aspectMismatch).includes("KNOWLEDGE_ANCHOR_ASPECT_ROLE_MISMATCH:net"));
  assert.throws(() => run({ factsInput: input("raw-c1.json"), ruleVersions: ["r1"], constraints: bad }), (e: Error) => e instanceof SemanticCheckError && e.code === "CONSTRAINT_SET_INVALID");
  assert.throws(() => run({ factsInput: input("raw-c1.json"), ruleVersions: [], constraints: BASE }), (e: Error) => e.code === "RULE_VERSIONS_REQUIRED");
  const src = readFileSync(cli, "utf8");
  assert.equal(/expected[/-]/.test(src), false, "检查器不引用 expected 目录或文件");
  assert.equal(src.includes("amountMinor) *") || src.includes("reduce("), false, "检查器不做金额累计");
});

test("08D CLI：pass 写 --out；limited/rejected 不写且不覆盖已有文件；--out 与 --input 同文件拒绝；错误入参退出码 2", () => {
  const tmp = makeTempDir("b03-2d-cli-");
  const rawPath = join(tmp, "raw-c1.json");
  cpSync(join(c1Dir, "raw-c1.json"), rawPath);
  const out = join(tmp, "report.json");
  const exec = (args: string[]) => {
    const res = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 30_000, cwd: tmp });
    let parsed: any = null;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      parsed = null;
    }
    return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr, parsed };
  };
  const ok = exec(["--input", rawPath, "--rule-version", "r2", "--out", out]);
  assert.equal(ok.exitCode, 0, ok.stderr);
  assert.equal(ok.parsed.status, "pass");
  assert.equal(existsSync(out), true, "pass 写出报告");
  assert.equal(readJson(out).status, "pass");
  assert.equal(readdirSync(tmp).some((f) => f.startsWith(".tmp-")), false, "无残留临时文件");
  const beforeOut = readFileSync(out, "utf8");
  const limited = exec(["--input", join(d2Dir, "fixtures/raw-c1-d-original-missing.json"), "--rule-version", "r2", "--out", out]);
  assert.equal(limited.exitCode, 3);
  assert.equal(limited.parsed.status, "limited");
  assert.equal(readFileSync(out, "utf8"), beforeOut, "受限不覆盖已有报告");
  const rejected = exec(["--input", rawPath, "--rule-version", "auto", "--out", out]);
  assert.equal(rejected.exitCode, 2);
  assert.equal(rejected.parsed.status, "rejected");
  assert.equal(readFileSync(out, "utf8"), beforeOut, "拒绝不覆盖已有报告");
  const alias = exec(["--input", rawPath, "--rule-version", "r1", "--out", rawPath]);
  assert.equal(alias.exitCode, 2);
  assert.equal(alias.parsed.code, "OUTPUT_ALIAS_INPUT");
  assert.equal(readFileSync(rawPath, "utf8"), readFileSync(join(c1Dir, "raw-c1.json"), "utf8"), "输入未被改动");
  const noVersion = exec(["--input", rawPath]);
  assert.equal(noVersion.exitCode, 2);
  assert.equal(noVersion.parsed.code, "ARGS_INVALID");
  const badConstraints = exec(["--input", rawPath, "--rule-version", "r1", "--constraints", join(tmp, "nope.json")]);
  assert.equal(badConstraints.exitCode, 2);
  assert.equal(badConstraints.parsed.code, "ENOENT");
  // 候选与演进参数在 CLI 上同样生效
  const withCands = exec(["--input", rawPath, "--rule-version", "r1,r2", "--candidates", join(d2Dir, "c/candidates/collision-same-identity.json")]);
  assert.equal(withCands.exitCode, 2);
  assert.equal(withCands.parsed.status, "rejected");
  const evo = exec(["--input", join(c1Dir, "changed-c1.json"), "--rule-version", "r2", "--prior", out]);
  assert.equal(evo.exitCode, 0);
  assert.deepEqual(evo.parsed.evolution.changedEvents, ["c"]);
});

test("08D 随包 R06 资料与 S04 不含场景 C 专用字段、日期、代号与验收材料（只用通用合成例）", () => {
  const refsRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant/references");
  const pkgSkill = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant/skills/sfde-assets/SKILL.md");
  const files = [
    join(refsRoot, "sources/sfde-b03-r06-v1.md"),
    join(refsRoot, "fragments/r06-ontology-identity.md"),
    join(refsRoot, "navigation/topics.json"),
    join(refsRoot, "fragments/manifest.json"),
    pkgSkill,
  ];
  // 甲店/周起日/收件/验收是 03 定稿 #semantic-lab 的通用合成例，与场景 C 的甲/乙、销售/退货不同，不属于禁用项。
  const forbidden = ["amountMinor", "returnBasis", "netBasis", "originalSaleDate", "ruleVersion", "factVersion", "2026-01-31", "2026-02-01", "tests/b03-2", "semantic-c1", "r1-confirmed", "changed-c1", "expected-", "C1 事实", "场景 C 原料"];
  for (const f of files) {
    assert.ok(existsSync(f), `${f} 在已构建包内`);
    const content = readFileSync(f, "utf8");
    for (const token of forbidden) assert.equal(content.includes(token), false, `${f} must not contain C-specific token ${token}`);
  }
});
