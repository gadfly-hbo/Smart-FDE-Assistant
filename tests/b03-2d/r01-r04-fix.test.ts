// B03-2D 集中返修专项（R01～R03、R04 本单、S01）：双锚点约束级与对象级核验、规范身份与候选校验、
// 演进内容/绑定/版本影响与恢复、CLI --out 原件与别名保护及失败清理、S04 第18/46/91行执行边界。
// 全部写入均在本树 build/ 下自建合成副本；旧断言未改，真实宿主行为与迁移保持 NOT_PROVED。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { readJson, repoRoot } from "../helpers/util.ts";
import { loadRules, restoreRule, withdrawRule } from "../b03-2c/c/local-rules.mjs";
import { validateSkillsInPaths } from "../../tools/src/references/skills.ts";
import { DEFAULT_CONSTRAINTS_PATH, runSemanticCheck } from "./c/semantic-check.mjs";

type Row = Record<string, any>;

const c1Dir = join(repoRoot, "tests/b03-2b/fixtures/c1");
const d2Dir = join(repoRoot, "tests/b03-2d");
const cli = join(d2Dir, "c/semantic-check.mjs");
const BASE = readJson(join(d2Dir, "c/constraints/semantic-c1.json"));
const META = { by: "08D 返修合成角色", at: "2026-02-12", reason: "集中返修自测" };

function scratch(prefix: string): string {
  const root = join(repoRoot, "build/b03-2d-fix-tests");
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, `${prefix}-`));
}

function run(opts: Row) {
  return runSemanticCheck({ constraints: structuredClone(BASE), ...opts });
}

function checkById(report: Row, id: string) {
  return report.checks.find((c: Row) => c.id === id);
}

function treeSnapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (cur: string) => {
    for (const name of readdirSync(cur).sort()) {
      const p = join(cur, name);
      const st = lstatSync(p);
      const rel = relative(dir, p);
      if (st.isDirectory()) walk(p);
      else if (st.isSymbolicLink()) out[rel] = `link:${readlinkSync(p)}`;
      else out[rel] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

test("R01 每条有效约束逐条核双锚点：删 factAnchor/不存在字段缺依据限制，侧面或固定版本矛盾拒绝，未知约束不凭声明通过", () => {
  const raw = readJson(join(c1Dir, "raw-c1.json"));
  const base = run({ factsInput: raw, ruleVersions: ["r2"] });
  assert.equal(base.status, "pass");
  for (const id of BASE.constraints.map((k: Row) => k.id)) {
    assert.equal(checkById(base, `S6-anchor:${id}`)?.verdict, "pass", `baseline ${id} anchor pass`);
  }
  for (const id of BASE.constraints.map((k: Row) => k.id)) {
    const c = structuredClone(BASE);
    delete c.constraints.find((k: Row) => k.id === id).factAnchor;
    const r = run({ factsInput: raw, ruleVersions: ["r2"], constraints: c });
    assert.equal(r.status, "limited", `删 ${id}.factAnchor 应 limited`);
    assert.equal(checkById(r, `S6-anchor:${id}`).verdict, "limited");
    assert.equal(r.objects.length, 7, "约束缺锚不抹掉对象实际推导，报告整体受限");
  }
  for (const id of BASE.constraints.map((k: Row) => k.id)) {
    const c = structuredClone(BASE);
    c.constraints.find((k: Row) => k.id === id).factAnchor.fields = ["fieldNeverLoaded"];
    const r = run({ factsInput: raw, ruleVersions: ["r2"], constraints: c });
    assert.notEqual(r.status, "pass", `${id} 指不存在字段不得 pass`);
    assert.notEqual(checkById(r, `S6-anchor:${id}`).verdict, "pass");
  }

  const onlyId = structuredClone(BASE);
  onlyId.objectTypes[1].factAnchor.fields = ["id"];
  const rOnlyId = run({ factsInput: raw, ruleVersions: ["r2"], constraints: onlyId });
  assert.equal(rOnlyId.status, "rejected");
  assert.equal(checkById(rOnlyId, "S7-fact-anchor-binding:returnDisplay@r2").verdict, "reject");
  assert.ok(rOnlyId.objects.every((o: Row) => o.objectType === "net"), "展示对象事实锚点不含绑定字段则不物化，净额不受影响");
  const netOnlyId = structuredClone(BASE);
  netOnlyId.objectTypes[0].factAnchor.fields = ["id"];
  const rNetOnlyId = run({ factsInput: raw, ruleVersions: ["r2"], constraints: netOnlyId });
  assert.equal(rNetOnlyId.status, "rejected");
  assert.equal(checkById(rNetOnlyId, "S7-fact-anchor-binding:net@r2").verdict, "reject");
  assert.ok(rNetOnlyId.objects.every((o: Row) => o.objectType === "returnDisplay"));

  const fixR1 = structuredClone(BASE);
  fixR1.constraints.find((k: Row) => k.id === "S5-date-binding").knowledgeAnchor = { aspect: "returnBasis", ruleVersion: "r1", expected: "eventDate" };
  const rFix = run({ factsInput: raw, ruleVersions: ["r2"], constraints: fixR1 });
  assert.equal(rFix.status, "rejected", "用 r1/eventDate 不能支撑实际 r2/originalSaleDate");
  assert.match(checkById(rFix, "S6-anchor:S5-date-binding").detail, /未在本次实际应用/);
  const dDisp = rFix.objects.find((o: Row) => o.key === "C|d|1|returnDisplay|r2|originalSaleDate");
  assert.deepEqual(dDisp.knowledgeAnchor, { ruleVersion: "r2", status: "confirmed", aspect: "returnBasis", value: "originalSaleDate" }, "对象知识锚点仍是实际加载 r2，不被声明覆盖");

  const wrongRole = structuredClone(BASE);
  wrongRole.constraints.find((k: Row) => k.id === "S5-date-binding").knowledgeAnchor.aspect = "netBasis";
  assert.equal(run({ factsInput: raw, ruleVersions: ["r2"], constraints: wrongRole }).status, "rejected");

  const unknown = structuredClone(BASE);
  unknown.constraints[4].id = "other-editor-unrecognized";
  const rUnknown = run({ factsInput: raw, ruleVersions: ["r2"], constraints: unknown });
  assert.equal(rUnknown.status, "limited");
  assert.equal(checkById(rUnknown, "S6-anchor:other-editor-unrecognized").verdict, "limited");

  const followFixedOk = structuredClone(BASE);
  followFixedOk.constraints[4].knowledgeAnchor = { aspect: "returnBasis", ruleVersion: "r2", expected: "originalSaleDate" };
  assert.equal(run({ factsInput: raw, ruleVersions: ["r2"], constraints: followFixedOk }).status, "pass");

  // followRule 显式 expected 与实际每个选版逐一核：固定与跟随同口径；无 expected 保持原行为。
  const followExpectOk = structuredClone(BASE);
  followExpectOk.constraints[4].knowledgeAnchor = { aspect: "returnBasis", ruleVersion: "followRule", expected: "originalSaleDate" };
  const rFollowOk = run({ factsInput: raw, ruleVersions: ["r2"], constraints: followExpectOk });
  assert.equal(rFollowOk.status, "pass", "followRule expected 与实际 r2 returnBasis 一致时通过");
  assert.equal(checkById(rFollowOk, "S6-anchor:S5-date-binding").verdict, "pass");

  const followExpectBad = structuredClone(BASE);
  followExpectBad.constraints[4].knowledgeAnchor = { aspect: "returnBasis", ruleVersion: "followRule", expected: "eventDate" };
  const rFollowBad = run({ factsInput: raw, ruleVersions: ["r2"], constraints: followExpectBad });
  assert.equal(rFollowBad.status, "rejected", "followRule expected=eventDate 与实际 r2 returnBasis=originalSaleDate 矛盾必须拒绝");
  assert.equal(checkById(rFollowBad, "S6-anchor:S5-date-binding").verdict, "reject");
  assert.ok(checkById(rFollowBad, "S6-anchor:S5-date-binding").detail.includes("r2") && checkById(rFollowBad, "S6-anchor:S5-date-binding").detail.includes("originalSaleDate"));

  const multiR1First = run({ factsInput: raw, ruleVersions: ["r1", "r2"], constraints: followExpectBad });
  assert.equal(multiR1First.status, "rejected", "r1,r2 下 expected=eventDate 被 r2 实际值推翻");
  assert.ok(checkById(multiR1First, "S6-anchor:S5-date-binding").detail.includes("r2"));
  const multiR2First = run({ factsInput: raw, ruleVersions: ["r2", "r1"], constraints: followExpectOk });
  assert.equal(multiR2First.status, "rejected", "r2,r1 下 expected=originalSaleDate 被 r1 实际值推翻");
  assert.ok(checkById(multiR2First, "S6-anchor:S5-date-binding").detail.includes("r1"));
  const multiNoExpected = run({ factsInput: raw, ruleVersions: ["r1", "r2"] });
  assert.equal(multiNoExpected.status, "pass", "无 expected 的 followRule 多选版保持通过");
  assert.equal(checkById(multiNoExpected, "S6-anchor:S5-date-binding").verdict, "pass");

  const otFollowBad = structuredClone(BASE);
  otFollowBad.objectTypes[1].knowledgeAnchor = { aspect: "returnBasis", binding: "followRule", expected: "eventDate" };
  const rOtFollowBad = run({ factsInput: raw, ruleVersions: ["r2"], constraints: otFollowBad });
  assert.equal(rOtFollowBad.status, "rejected");
  assert.ok(rOtFollowBad.objects.every((o: Row) => o.objectType === "net"), "跟随声明与规则不符时不物化该类型对象");
  const otFollowOk = structuredClone(BASE);
  otFollowOk.objectTypes[1].knowledgeAnchor = { aspect: "returnBasis", binding: "followRule", expected: "originalSaleDate" };
  assert.equal(run({ factsInput: raw, ruleVersions: ["r2"], constraints: otFollowOk }).status, "pass");

  const missingRaw = readJson(join(d2Dir, "fixtures/raw-c1-d-original-missing.json"));
  const localLimited = run({ factsInput: missingRaw, ruleVersions: ["r2"] });
  assert.equal(localLimited.status, "limited");
  assert.ok(localLimited.checks.filter((c: Row) => c.id.startsWith("S6-anchor:")).every((c: Row) => c.verdict === "pass"), "局部缺原单不冒充全量，但双锚点本身一致");

  const rules = loadRules();
  const w = run({ factsInput: raw, rules: withdrawRule(rules, "r2", META), ruleVersions: ["r2"] });
  assert.equal(w.status, "rejected");
  const restoredRules = restoreRule(withdrawRule(rules, "r2", META), "r2", META);
  const rec = run({ factsInput: raw, rules: restoredRules, ruleVersions: ["r2"], priorReport: w });
  assert.equal(rec.status, "pass");
  assert.equal(rec.evolution.requiresRevalidation, true);
  const recAgain = run({ factsInput: raw, rules: restoredRules, ruleVersions: ["r2"], priorReport: rec });
  assert.equal(recAgain.evolution.requiresRevalidation, false, "恢复后原样重放不误报重验");

  const fixed = run({ factsInput: raw, ruleVersions: ["r2"], priorReport: rFix });
  assert.equal(fixed.status, "pass");
  assert.equal(fixed.evolution.requiresRevalidation, true);
});

test("R02 有名有类型规范身份：候选类型/角色/版本/绑定/字段名/类型校验，键重排等价，null 与 malformed 拒绝", () => {
  const raw = readJson(join(c1Dir, "raw-c1.json"));
  const prior = run({ factsInput: raw, ruleVersions: ["r2"] });
  const orig = prior.objects.find((o: Row) => o.identity.eventId === "d" && o.identity.role === "returnDisplay");
  const cand = { objectType: orig.objectType, identity: orig.identity, factVersion: "f1", dateBinding: orig.dateBinding.value };
  const runCand = (candidates: unknown, extra: Row = {}) => run({ factsInput: raw, ruleVersions: ["r2"], candidates, ...extra });
  assert.equal(runCand([cand]).status, "pass");

  const reordered = { dateBinding: cand.dateBinding, factVersion: cand.factVersion, identity: Object.fromEntries(Object.entries(cand.identity).reverse()), objectType: cand.objectType };
  const rReorder = runCand([reordered]);
  assert.equal(rReorder.status, "pass");
  assert.equal(rReorder.candidates[0].verdict, "pass");
  assert.equal(rReorder.candidates[0].key, "C|d|1|returnDisplay|r2|originalSaleDate");

  const rejectedCases: Record<string, unknown[]> = {
    null: [null],
    array: [[]],
    emptyObj: [{}],
    noIdentity: [{ objectType: "net" }],
    nullIdentity: [{ ...cand, identity: null }],
    wrongObjectType: [{ ...cand, objectType: "net" }],
    unknownObjectType: [{ ...cand, objectType: "other" }],
    roleMismatch: [{ ...cand, objectType: "returnDisplay", identity: { ...cand.identity, role: "net" } }],
    swappedRoleObject: [{ objectType: "returnDisplay", identity: { scope: "C", eventId: "a", revision: "1", role: "net", ruleVersion: "r1" }, factVersion: "f1", dateBinding: "2026-01-31" }],
    renamedKeysKeepValues: [{ ...cand, identity: Object.fromEntries(Object.values(cand.identity).map((v, i) => [`wrong${i}`, v])) }],
    oneKeyRenamed: [{ ...cand, identity: { scope: "C", unrelated: "d", revision: "1", role: "returnDisplay", ruleVersion: "r2", basis: "originalSaleDate" } }],
    extraKey: [{ ...cand, identity: { ...cand.identity, extra: "x" } }],
    missingRoleKey: [{ ...cand, identity: Object.fromEntries(Object.entries(cand.identity).filter(([k]) => k !== "role")) }],
    nullValue: [{ ...cand, identity: { ...cand.identity, eventId: null } }],
    numberTypeValue: [{ ...cand, identity: { ...cand.identity, revision: 1 } }],
    missingDateBinding: [{ objectType: cand.objectType, identity: cand.identity, factVersion: "f1" }],
    nullDateBinding: [{ ...cand, dateBinding: null }],
    wrongDateBinding: [{ ...cand, dateBinding: "2026-02-01" }],
    missingFactVersion: [{ objectType: cand.objectType, identity: cand.identity, dateBinding: cand.dateBinding }],
    wrongFactVersion: [{ ...cand, factVersion: "f2" }],
    versionNotLoaded: [{ ...cand, identity: { ...cand.identity, ruleVersion: "r1" } }],
  };
  for (const [name, cands] of Object.entries(rejectedCases)) {
    const r = runCand(cands);
    assert.equal(r.status, "rejected", `${name} 整体应 rejected`);
    assert.equal(r.candidates[0].verdict, "reject", `${name} 候选自身不得 pass（含 problems 非空）`);
    assert.ok(r.candidates[0].problems.length > 0, `${name} 给出拒绝原因`);
  }
  const crossBorrow = run({ factsInput: raw, ruleVersions: ["r1", "r2"], candidates: [{ ...cand, identity: { ...cand.identity, ruleVersion: "r1", basis: "originalSaleDate" } }] });
  assert.equal(crossBorrow.status, "rejected");
  assert.ok(crossBorrow.candidates[0].problems.includes("CANDIDATE_UNMATCHED"));
});

test("R02 分隔符不碰撞、重复 r2 不重复计入；跨规则版本 r1/r2 合法并存与同版本互斥（换规则不是换统计起点）", () => {
  const raw = readJson(join(c1Dir, "raw-c1.json"));
  const tricky = structuredClone(raw);
  tricky.rows[0].id = "P|Q";
  for (const e of tricky.rows.filter((r: Row) => r.id === "b")) {
    e.id = "P";
    e.revision = "Q|1";
  }
  const rTricky = run({ factsInput: tricky, ruleVersions: ["r2"] });
  assert.equal(rTricky.status, "pass", JSON.stringify(rTricky.checks.filter((c: Row) => c.verdict !== "pass")));
  assert.equal(rTricky.objects.length, 7);
  assert.equal(new Set(rTricky.objects.map((o: Row) => o.key)).size, 7, "展示键互不碰撞");
  assert.ok(rTricky.objects.some((o: Row) => o.identity.eventId === "P|Q" && o.identity.revision === "1"));
  assert.ok(rTricky.objects.some((o: Row) => o.identity.eventId === "P" && o.identity.revision === "Q|1"));

  const dup = run({ factsInput: raw, ruleVersions: ["r2", "r2"] });
  assert.equal(dup.status, "pass");
  assert.equal(dup.objects.length, 7);
  assert.equal(new Set(dup.objects.map((o: Row) => o.key)).size, 7);
  assert.equal(dup.loaded.rules.selected.length, 1);
  assert.equal(dup.loaded.rules.repeatedRuleRequests, 1);

  const fixedRaw = structuredClone(raw);
  const fixedRules = loadRules();
  const rawShaBefore = createHash("sha256").update(JSON.stringify(raw)).digest("hex");
  const byVersion = (versions: string[], extra: Row = {}) => runSemanticCheck({ factsInput: fixedRaw, rules: fixedRules, ruleVersions: versions, constraints: BASE, ...extra });
  const s1 = byVersion(["r1"]);
  const s2 = byVersion(["r2"]);
  const dDisp1 = s1.objects.find((o: Row) => o.objectType === "returnDisplay" && o.identity.eventId === "d");
  const dDisp2 = s2.objects.find((o: Row) => o.objectType === "returnDisplay" && o.identity.eventId === "d");
  assert.deepEqual(dDisp1.dateBinding, { field: "date", value: "2026-02-01" });
  assert.deepEqual(dDisp2.dateBinding, { field: "originalSaleDate", value: "2026-01-31" });
  assert.notEqual(dDisp1.key, dDisp2.key);

  const both = byVersion(["r1", "r2"]);
  assert.equal(both.status, "pass");
  assert.ok(both.objects.some((o: Row) => o.key === dDisp1.key && o.dateBinding.value === "2026-02-01"));
  assert.ok(both.objects.some((o: Row) => o.key === dDisp2.key && o.dateBinding.value === "2026-01-31"));
  assert.equal(both.objects.length, 14);

  const idR1 = { ...dDisp1.identity };
  const sameStartConflict = byVersion(["r1"], {
    candidates: [
      { objectType: "returnDisplay", identity: idR1, factVersion: "f1", dateBinding: "2026-02-01" },
      { objectType: "returnDisplay", identity: { ...idR1, basis: "originalSaleDate" }, factVersion: "f1", dateBinding: "2026-01-31", verified: true },
    ],
  });
  assert.equal(sameStartConflict.status, "rejected");
  assert.equal(checkById(sameStartConflict, "S2-exclusive-binding").verdict, "reject");
  assert.equal(sameStartConflict.candidates[0].verdict, "pass", "第一个合法归属通过");
  assert.equal(sameStartConflict.candidates[1].verdict, "reject", "同一规则版本内第二个互斥归属拒绝");
  assert.ok(sameStartConflict.objects.some((o: Row) => o.key === dDisp1.key), "已验对象未被覆盖");

  const fakeAsR1 = byVersion(["r1"], { candidates: [{ objectType: "returnDisplay", identity: dDisp2.identity, factVersion: "f1", dateBinding: "2026-01-31" }] });
  assert.equal(fakeAsR1.status, "rejected");
  assert.ok(fakeAsR1.candidates[0].problems.some((p: string) => p.startsWith("CANDIDATE_VERSION_NOT_LOADED")));

  assert.equal(createHash("sha256").update(JSON.stringify(fixedRaw)).digest("hex"), rawShaBefore);
  assert.deepEqual(Object.keys(raw.rows[0]).sort(), ["amountMinor", "date", "id", "lineNo", "originalSaleDate", "package", "revision", "store", "type"].sort());
});

test("R03 演进：同修订原销售日/日期绑定变化、仅金额变、版本变均检出；影响与未变对象区分；原样重放不误报；冲突不沿用；缺证保守重验", () => {
  const raw = readJson(join(c1Dir, "raw-c1.json"));
  const prior = run({ factsInput: raw, ruleVersions: ["r2"] });

  const remap = structuredClone(raw);
  remap.factVersion = "f2";
  remap.rows.find((r: Row) => r.id === "d").originalSaleDate = "2026-02-01";
  const rRemap = run({ factsInput: remap, ruleVersions: ["r2"], priorReport: prior });
  assert.equal(rRemap.status, "pass", JSON.stringify(rRemap.checks.filter((c: Row) => c.verdict !== "pass")));
  assert.equal(rRemap.evolution.requiresRevalidation, true);
  assert.deepEqual(rRemap.evolution.changedEvents, ["d"]);
  assert.deepEqual(rRemap.evolution.changedObjects, ["C|d|1|returnDisplay|r2|originalSaleDate"]);
  assert.deepEqual(rRemap.evolution.newObjects, []);
  assert.deepEqual(rRemap.evolution.removedObjects, []);
  assert.ok(rRemap.evolution.unchangedObjectKeys.includes("C|d|1|net|r2"), "d 的净额对象绑定未变，列入未变对象");
  assert.equal(rRemap.evolution.unchangedObjectKeys.length, 6);
  assert.equal(rRemap.objects.find((o: Row) => o.key === "C|d|1|returnDisplay|r2|originalSaleDate").dateBinding.value, "2026-02-01");

  const amountOnly = structuredClone(raw);
  amountOnly.rows[0].amountMinor = 7301;
  const rAmt = run({ factsInput: amountOnly, ruleVersions: ["r2"], priorReport: prior });
  assert.equal(rAmt.evolution.requiresRevalidation, true);
  assert.deepEqual(rAmt.evolution.changedEvents, ["a"]);
  assert.deepEqual(rAmt.evolution.changedObjects, ["C|a|1|net|r2"]);
  assert.equal(rAmt.evolution.unchangedObjectKeys.length, 6);

  const cDate = structuredClone(raw);
  cDate.rows.find((r: Row) => r.id === "c").date = "2026-02-01";
  const priorR1 = run({ factsInput: raw, ruleVersions: ["r1"] });
  const rCDate = run({ factsInput: cDate, ruleVersions: ["r1"], priorReport: priorR1 });
  assert.equal(rCDate.evolution.requiresRevalidation, true);
  assert.deepEqual(rCDate.evolution.changedObjects, ["C|c|1|net|r1", "C|c|1|returnDisplay|r1|eventDate"], "c 的发生日同时是净额绑定字段且在两类事实锚点中，两个对象均受影响");

  const verOnly = structuredClone(raw);
  verOnly.factVersion = "f9";
  assert.equal(run({ factsInput: verOnly, ruleVersions: ["r2"], priorReport: prior }).evolution.requiresRevalidation, true);

  const same1 = run({ factsInput: structuredClone(raw), ruleVersions: ["r2"], priorReport: prior });
  assert.equal(same1.evolution.requiresRevalidation, false);
  assert.deepEqual(same1.evolution.changedObjects, []);
  assert.equal(same1.evolution.unchangedObjectKeys.length, 7);
  const shuffleKeys = (v: any): any => Array.isArray(v) ? v.map(shuffleKeys) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, val]) => [k, shuffleKeys(val)])) : v;
  const same2 = run({ factsInput: shuffleKeys(raw), ruleVersions: ["r2"], constraints: shuffleKeys(BASE), priorReport: prior });
  assert.equal(same2.evolution.requiresRevalidation, false, "JSON 键序重排的原样重放不误报");

  const conflictRaw = structuredClone(raw);
  conflictRaw.rows.push({ ...conflictRaw.rows[1], amountMinor: 99999, package: "冲突包" });
  const rConflict = run({ factsInput: conflictRaw, ruleVersions: ["r2"], priorReport: prior });
  assert.equal(rConflict.status, "limited");
  assert.notEqual(rConflict.status, prior.status);
  assert.equal(rConflict.evolution.requiresRevalidation, true);
  assert.equal(rConflict.evolution.issuesChanged, true);
  assert.ok(rConflict.objects.every((o: Row) => o.identity.eventId !== "b"), "同版冲突 b 被上游隔离不物化");
  const conflictAgain = run({ factsInput: conflictRaw, ruleVersions: ["r2"], priorReport: rConflict });
  assert.equal(conflictAgain.status, "limited");
  assert.equal(conflictAgain.evolution.requiresRevalidation, true, "受限/冲突结论不作为已验结论沿用");

  const missingDigests = structuredClone(prior);
  delete missingDigests.loaded.facts.eventDigests;
  const rMissing = run({ factsInput: raw, ruleVersions: ["r2"], priorReport: missingDigests });
  assert.equal(rMissing.evolution.requiresRevalidation, true);
  assert.equal(rMissing.evolution.evidenceIncomplete, true);
  assert.equal(rMissing.status, "pass", "当前输入本身正常，仅保守重验提示为真");

  assert.deepEqual(rMissing.evolution.missingPriorDigestEvents, ["a", "b", "c", "d", "e"]);
  assert.deepEqual(rMissing.evolution.unchangedObjectKeys, []);

  const oneMissing = structuredClone(prior);
  delete oneMissing.loaded.facts.eventDigests.e;
  const rOneMissing = run({ factsInput: raw, ruleVersions: ["r2"], priorReport: oneMissing });
  assert.equal(rOneMissing.evolution.requiresRevalidation, true, "e 单项摘要缺失即须重验");
  assert.equal(rOneMissing.evolution.evidenceIncomplete, true);
  assert.deepEqual(rOneMissing.evolution.missingPriorDigestEvents, ["e"]);
  assert.deepEqual(rOneMissing.evolution.changedEvents, [], "只有缺证、没有变化证据时不伪造 changedEvents");
  assert.ok(!rOneMissing.evolution.unchangedObjectKeys.includes("C|e|1|net|r2"), "缺 e 摘要时不得把 e 对象称未变化");
  assert.ok(rOneMissing.evolution.unchangedObjectKeys.includes("C|a|1|net|r2"), "a 摘要齐全且未变的局部对象证据仍如实列出");
  assert.equal(rOneMissing.status, "pass", "当前输入本身 pass，演进重验提示不冒充当前检查失败");

  const eMovedMissing = structuredClone(raw);
  eMovedMissing.rows.find((r: Row) => r.id === "e").store = "甲";
  const rMovedMissing = run({ factsInput: eMovedMissing, ruleVersions: ["r2"], priorReport: oneMissing });
  assert.equal(rMovedMissing.evolution.requiresRevalidation, true, "e 缺上版摘要且本版换店不能称未变化");
  assert.equal(rMovedMissing.evolution.evidenceIncomplete, true);
  assert.ok(!rMovedMissing.evolution.unchangedObjectKeys.includes("C|e|1|net|r2"));

  const emptyDigests = structuredClone(prior);
  emptyDigests.loaded.facts.eventDigests = {};
  const rEmptyDigests = run({ factsInput: eMovedMissing, ruleVersions: ["r2"], priorReport: emptyDigests });
  assert.equal(rEmptyDigests.evolution.requiresRevalidation, true, "摘要空表即使对象锚点字段未变也不能称未变化");
  assert.equal(rEmptyDigests.evolution.evidenceIncomplete, true);
  assert.deepEqual(rEmptyDigests.evolution.unchangedObjectKeys, []);
  assert.deepEqual(rEmptyDigests.evolution.missingPriorDigestEvents, ["a", "b", "c", "d", "e"]);

  const rStoreKnown = run({ factsInput: eMovedMissing, ruleVersions: ["r2"], priorReport: prior });
  assert.equal(rStoreKnown.evolution.evidenceIncomplete, false);
  assert.deepEqual(rStoreKnown.evolution.changedEvents, ["e"], "摘要齐全时 e 换店属真实事件内容变化");
  assert.equal(rStoreKnown.evolution.requiresRevalidation, true);
  assert.equal(run({ factsInput: raw, ruleVersions: ["r2"], priorReport: prior }).evolution.requiresRevalidation, false, "完整证据原样重放不重验");

  const statusMissing = structuredClone(prior);
  delete statusMissing.status;
  assert.equal(run({ factsInput: raw, ruleVersions: ["r2"], priorReport: statusMissing }).evolution.requiresRevalidation, true, "上版状态缺失不默认沿用");
});

test("R04 08D CLI：--out 保护全部实际读取原件与别名（input/默认与显式约束/规则逐件/candidates/prior），失败清理归属明确且可安全再跑", () => {
  const root = scratch("r04-cli");
  const inputDir = join(root, "in");
  mkdirSync(inputDir);
  cpSync(join(repoRoot, "tests/b03-2c/c/rules"), join(root, "rules"), { recursive: true });
  const inputPath = join(inputDir, "raw.json");
  const constraintPath = join(root, "constraint.json");
  const candidatesPath = join(root, "candidates.json");
  const priorPath = join(root, "prior.json");
  writeFileSync(inputPath, readFileSync(join(c1Dir, "raw-c1.json")));
  writeFileSync(constraintPath, readFileSync(DEFAULT_CONSTRAINTS_PATH));
  const priorObj = run({ factsInput: readJson(join(c1Dir, "raw-c1.json")), ruleVersions: ["r2"] });
  const origObj = priorObj.objects.find((o: Row) => o.objectType === "returnDisplay");
  writeFileSync(candidatesPath, JSON.stringify([{ objectType: origObj.objectType, identity: origObj.identity, factVersion: "f1", dateBinding: origObj.dateBinding.value }]));
  writeFileSync(priorPath, JSON.stringify(priorObj));

  const baseArgs = ["--input", inputPath, "--constraints", constraintPath, "--rules", join(root, "rules"), "--rule-version", "r2", "--candidates", candidatesPath, "--prior", priorPath];
  const exec = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: root, timeout: 30_000 });
  const shaOf = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

  // 默认约束与默认 08C 规则写出反例全部在临时 CLI 沙盒副本上执行：不传 --constraints/--rules，触发副本自身默认路径。
  const box = scratch("r04-default-box");
  for (const rel of ["tests/b03-2b/c1/transform-facts.mjs", "tests/b03-2c/c/local-rules.mjs", "tests/b03-2d/c/semantic-check.mjs", "tests/b03-2c/c/rules", "tests/b03-2d/c/constraints/semantic-c1.json"]) {
    cpSync(join(repoRoot, rel), join(box, rel), { recursive: true });
  }
  const boxCli = join(box, "tests/b03-2d/c/semantic-check.mjs");
  const boxCons = join(box, "tests/b03-2d/c/constraints/semantic-c1.json");
  const boxRulesDir = join(box, "tests/b03-2c/c/rules");
  const defaultRule = join(boxRulesDir, "r1-confirmed.json");
  mkdirSync(join(box, "data/child"), { recursive: true });
  cpSync(join(c1Dir, "raw-c1.json"), join(box, "data/input"));
  cpSync(DEFAULT_CONSTRAINTS_PATH, join(box, "data/cons.json"));
  symlinkSync("data/child", join(box, "nested"), "dir");
  symlinkSync("data", join(box, "alias"), "dir");
  symlinkSync("data/input", join(box, "link-input.json"));
  linkSync(join(box, "data/input"), join(box, "hard-input.json"));
  symlinkSync(boxCons, join(box, "lcons"));
  linkSync(boxCons, join(box, "hcons"));
  symlinkSync(boxRulesDir, join(box, "via-box-rules"), "dir");
  linkSync(defaultRule, join(box, "hard-rule1.json"));
  symlinkSync(join(box, "nonexistent-out-target.json"), join(box, "dangling-out.json"));
  const boxExec = (args: string[]) => spawnSync(process.execPath, [boxCli, ...args], { encoding: "utf8", cwd: box, timeout: 30_000 });

  const defShaBefore = shaOf(boxCons);
  const defOut = boxExec(["--input", "data/input", "--rule-version", "r2", "--out", boxCons]);
  assert.equal(defOut.status, 2);
  assert.equal(JSON.parse(defOut.stdout).code, "OUTPUT_ALIAS_INPUT");
  assert.equal(shaOf(boxCons), defShaBefore);

  const defRuleSha = shaOf(defaultRule);
  const defRuleOut = boxExec(["--input", "data/input", "--rule-version", "r2", "--out", defaultRule]);
  assert.equal(defRuleOut.status, 2);
  assert.equal(JSON.parse(defRuleOut.stdout).code, "OUTPUT_ALIAS_INPUT");
  assert.equal(shaOf(defaultRule), defRuleSha, "默认规则目录原件不被覆盖");

  const boxSnap = treeSnapshot(box);
  const boxTargets: Record<string, string> = {
    defaultConstraint: boxCons,
    defaultConstraintSymlink: join(box, "lcons"),
    defaultConstraintHardlink: join(box, "hcons"),
    rule0: join(boxRulesDir, "r0-pending.json"),
    rule1: defaultRule,
    rule2: join(boxRulesDir, "r2-confirmed.json"),
    ruleViaSymlinkDir: join(box, "via-box-rules", "r1-confirmed.json"),
    ruleHardlink: join(box, "hard-rule1.json"),
    input: join(box, "data/input"),
    inputViaParentAlias: "alias/input",
    inputViaFileSymlink: join(box, "link-input.json"),
    inputViaHardlink: join(box, "hard-input.json"),
  };
  for (const [name, target] of Object.entries(boxTargets)) {
    const res = boxExec(["--input", "data/input", "--rule-version", "r2", "--out", target]);
    assert.equal(res.status, 2, `沙盒默认保护 ${name} 退出 2`);
    assert.equal(JSON.parse(res.stdout).code, "OUTPUT_ALIAS_INPUT", `${name} OUTPUT_ALIAS_INPUT`);
  }
  for (const args of [
    ["--input", "nested/../input", "--rule-version", "r2", "--out", "data/input"],
    ["--input", "data/input", "--rule-version", "r2", "--out", "nested/../input"],
    ["--input", "nested/../input", "--rule-version", "r2", "--out", "nested/../input"],
    ["--input", "link-input.json", "--rule-version", "r2", "--out", "data/input"],
    ["--input", "data/input", "--rule-version", "r2", "--out", "link-input.json"],
    ["--input", "nested/../input", "--rule-version", "r2", "--out", boxCons],
    ["--input", "data/input", "--rule-version", "r2", "--constraints", "data/cons.json", "--out", "lcons"],
    ["--input", "data/input", "--rule-version", "r2", "--rules", "via-box-rules", "--out", "via-box-rules/r2-confirmed.json"],
  ]) {
    const res = boxExec(args);
    assert.equal(res.status, 2, `别名/组合路径 ${args.join(" ")} 退出 2: ${res.stdout}`);
    assert.equal(JSON.parse(res.stdout).code, "OUTPUT_ALIAS_INPUT", `${args.join(" ")} 错误码`);
  }
  const boxNewRule = boxExec(["--input", "data/input", "--rule-version", "r2", "--out", join(boxRulesDir, "r9-new.json")]);
  assert.equal(boxNewRule.status, 2);
  assert.equal(existsSync(join(boxRulesDir, "r9-new.json")), false, "默认规则目录内新文件也不写入");
  const boxDangling = boxExec(["--input", "data/input", "--rule-version", "r2", "--out", "dangling-out.json"]);
  assert.equal(boxDangling.status, 2, "悬空符号链接输出拒绝");
  assert.equal(existsSync(join(box, "nonexistent-out-target.json")), false, "悬空链接目标不被创建");
  assert.deepEqual(treeSnapshot(box), boxSnap, "沙盒内全部默认/显式保护反例后目录树逐字节不变");

  symlinkSync(inputDir, join(root, "via-in"), "dir");
  symlinkSync(join(root, "rules"), join(root, "via-rules"), "dir");
  symlinkSync(inputPath, join(root, "link-raw.json"));
  linkSync(inputPath, join(root, "hard-raw.json"));
  linkSync(constraintPath, join(root, "hard-c.json"));
  const ruleFiles = readdirSync(join(root, "rules")).sort().map((n) => join(root, "rules", n));
  const targets: Record<string, string> = {
    input: inputPath,
    inputParentSymlink: join(root, "via-in", "raw.json"),
    inputFileSymlink: join(root, "link-raw.json"),
    inputHardlink: join(root, "hard-raw.json"),
    constraint: constraintPath,
    constraintHardlink: join(root, "hard-c.json"),
    rule0: ruleFiles.find((f) => f.includes("r0")) as string,
    rule1: ruleFiles.find((f) => f.includes("r1")) as string,
    rule2: ruleFiles.find((f) => f.includes("r2")) as string,
    ruleParentSymlink: join(root, "via-rules", "r2-confirmed.json"),
    candidates: candidatesPath,
    prior: priorPath,
  };
  const protectedSnap = treeSnapshot(root);
  for (const [name, target] of Object.entries(targets)) {
    const res = exec([...baseArgs, "--out", target]);
    assert.equal(res.status, 2, `${name} 应拒绝退出 2`);
    assert.equal(JSON.parse(res.stdout).code, "OUTPUT_ALIAS_INPUT", `${name} 错误码`);
  }
  const newRuleTarget = join(root, "rules", "r9-new-rule.json");
  const resNewRule = exec([...baseArgs, "--out", newRuleTarget]);
  assert.equal(resNewRule.status, 2);
  assert.equal(existsSync(newRuleTarget), false);
  assert.deepEqual(treeSnapshot(root), protectedSnap, "所有原件、硬链接、软链接与旁件字节和集合完全不变");

  const outDir = join(root, "out");
  const goodOut = join(outDir, "report.json");
  for (let i = 0; i < 2; i += 1) {
    const ok = exec(["--input", inputPath, "--rule-version", "r2", "--out", goodOut]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(JSON.parse(readFileSync(goodOut, "utf8")).status, "pass");
  }
  assert.deepEqual(readdirSync(outDir), ["report.json"], "无暂存残留");
  const goodSha = shaOf(goodOut);
  const replay = exec(["--input", inputPath, "--rule-version", "r2", "--prior", goodOut, "--out", join(outDir, "report-again.json")]);
  assert.equal(replay.status, 0);
  assert.equal(JSON.parse(readFileSync(join(outDir, "report-again.json"), "utf8")).evolution.requiresRevalidation, false);
  assert.equal(shaOf(goodOut), goodSha, "prior 原件未改动");

  const selfPrior = exec(["--input", inputPath, "--rule-version", "r2", "--prior", goodOut, "--out", goodOut]);
  assert.equal(selfPrior.status, 2);
  assert.equal(shaOf(goodOut), goodSha);

  const lim = exec(["--input", join(d2Dir, "fixtures/raw-c1-d-original-missing.json"), "--rule-version", "r2", "--out", goodOut]);
  assert.equal(lim.status, 3);
  assert.equal(shaOf(goodOut), goodSha);
  const blocker = join(root, "blocker-file");
  writeFileSync(blocker, "KEEP\n");
  const badParent = exec(["--input", inputPath, "--rule-version", "r2", "--out", join(blocker, "sub", "r.json")]);
  assert.equal(badParent.status, 2);
  assert.equal(readFileSync(blocker, "utf8"), "KEEP\n");
  assert.equal(existsSync(join(blocker, "sub")), false);
  assert.ok(!readdirSync(root).some((n) => n.includes(".tmp-")), "失败后无暂存文件残留");
  assert.deepEqual(Object.keys(treeSnapshot(outDir)).sort(), ["report-again.json", "report.json"]);
});
