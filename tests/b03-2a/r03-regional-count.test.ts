// B03-2A (08A) independent recomputation for R03's synthetic examples.
// These helpers live only in the test: they are an independent expected-value
// calculator, not a production algorithm. The assertions check deterministic
// arithmetic and static teaching content, not model behaviour (L2/L3 NOT_PROVED).
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../helpers/util.ts";

type Region = string;
type Evidence = { mutuallyExclusive?: boolean; coverageComplete?: boolean; sourceDedup?: number };
type Verdict = { status: "OK" | "NOT_PROVED"; total?: number; reason?: string };

function unionSize(groups: string[][]): number {
  return new Set(groups.flat()).size;
}

function regionalTotalFromAggregates(a: number, b: number, evidence: Evidence): Verdict {
  if (evidence.sourceDedup !== undefined) return { status: "OK", total: evidence.sourceDedup };
  if (evidence.mutuallyExclusive === true && evidence.coverageComplete === true) {
    return { status: "OK", total: a + b };
  }
  return { status: "NOT_PROVED", reason: "缺互斥证明、覆盖证明或原端去重结果" };
}

function filterStoresFirst(
  memberStores: Record<string, string[]>,
  storeRegion: Record<string, string>,
): Record<Region, Set<string>> {
  const byRegion: Record<string, Set<string>> = {};
  for (const region of Object.values(storeRegion)) byRegion[region] = new Set();
  for (const [person, stores] of Object.entries(memberStores)) {
    for (const store of stores) {
      const region = storeRegion[store];
      if (region) byRegion[region].add(person);
    }
  }
  return byRegion;
}

function assignStoreFirst(
  memberStores: Record<string, string[]>,
  responsibleStore: Record<string, string>,
  storeRegion: Record<string, string>,
): Record<Region, Set<string>> {
  const byRegion: Record<string, Set<string>> = {};
  for (const person of Object.keys(memberStores)) {
    const store = responsibleStore[person];
    const region = store ? storeRegion[store] : undefined;
    if (region) {
      if (!byRegion[region]) byRegion[region] = new Set();
      byRegion[region].add(person);
    }
  }
  return byRegion;
}

function regionStats(byRegion: Record<Region, Set<string>>): { sizes: Record<string, number>; sum: number; dedup: number } {
  const sizes: Record<string, number> = {};
  for (const [region, people] of Object.entries(byRegion)) sizes[region] = people.size;
  const sum = Object.values(sizes).reduce((a, b) => a + b, 0);
  const dedup = new Set(Object.values(byRegion).flatMap((people) => [...people])).size;
  return { sizes, sum, dedup };
}

const practice = readFileSync(join(repoRoot, "references/practice/r03-scope-and-formalization.md"), "utf8");
const fragment = readFileSync(join(repoRoot, "references/fragments/r03-scope-and-regional-count.md"), "utf8");
const skill = readFileSync(join(repoRoot, "skills/sfde-assets/SKILL.md"), "utf8");

test("RC-1/RC-2 同样的分店汇总 3 加 2，互斥为 5、重叠为 4；独立复算不进入生产实现", () => {
  const storeA = ["甲", "乙", "丙"];
  const storeBExclusive = ["丁", "戊"];
  const storeBOverlap = ["乙", "丁"];
  assert.equal(storeA.length, 3);
  assert.equal(storeBExclusive.length, 2);
  assert.equal(storeBOverlap.length, 2);
  assert.equal(unionSize([storeA, storeBExclusive]), 5, "RC-1 mutually exclusive regional count");
  assert.equal(unionSize([storeA, storeBOverlap]), 4, "RC-2 overlapping regional count");
  assert.equal(regionalTotalFromAggregates(3, 2, { mutuallyExclusive: true, coverageComplete: true }).total, 5);
  assert.equal(regionalTotalFromAggregates(3, 2, { mutuallyExclusive: false, sourceDedup: 4 }).total, 4);
  // Same aggregates, different regional totals: the two inputs cannot be told apart from 3 and 2 alone.
  assert.notEqual(unionSize([storeA, storeBExclusive]), unionSize([storeA, storeBOverlap]));
  // The independent calculator must not have leaked into production tooling.
  const toolFiles = readdirSync(join(repoRoot, "tools/src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  const toolText = toolFiles.map((f) => readFileSync(join(repoRoot, "tools/src", f), "utf8")).join("\n");
  assert.equal(toolText.includes("regionalTotalFromAggregates"), false, "no production algorithm added");
  assert.equal(toolText.includes("r03-scope-and-regional-count"), false, "no R03 production implementation added");
});

test("RC-3 只有汇总与映射、缺互斥或覆盖依据时不推地区总数", () => {
  assert.deepEqual(regionalTotalFromAggregates(3, 2, {}), { status: "NOT_PROVED", reason: "缺互斥证明、覆盖证明或原端去重结果" });
  assert.equal(regionalTotalFromAggregates(3, 2, { mutuallyExclusive: true }).status, "NOT_PROVED", "coverage unknown");
  assert.equal(regionalTotalFromAggregates(3, 2, { coverageComplete: true }).status, "NOT_PROVED", "mutual exclusion unknown");
  assert.equal(regionalTotalFromAggregates(3, 2, { mutuallyExclusive: false, coverageComplete: true }).status, "NOT_PROVED", "overlap without source dedup");
  assert.equal(regionalTotalFromAggregates(3, 2, { mutuallyExclusive: true, coverageComplete: false }).status, "NOT_PROVED", "incomplete coverage");
});

test("RC-4 归店时点：同一人两期归不同店，不能用当前关系回填历史", () => {
  const storeRegion: Record<string, string> = { A: "华东", B: "华南" };
  const octoberAssignment: Record<string, string> = { 乙: "A" };
  const novemberAssignment: Record<string, string> = { 乙: "B" };
  const regionOf = (person: string, assignment: Record<string, string>): string => storeRegion[assignment[person]];
  assert.equal(regionOf("乙", octoberAssignment), "华东");
  assert.equal(regionOf("乙", novemberAssignment), "华南");
  assert.notEqual(regionOf("乙", octoberAssignment), regionOf("乙", novemberAssignment));
  // Applying the November assignment to October moves 乙 from 华东 to 华南.
  assert.equal(regionOf("乙", novemberAssignment) === regionOf("乙", octoberAssignment), false);
});

test("RC-5 过滤顺序决定口径：活动店口径 3/1 不可跨区相加，责任店口径 2/1 可相加，全域去重均为 3", () => {
  const storeRegion: Record<string, string> = { A: "华东", B: "华南", C: "华东" };
  const memberStores: Record<string, string[]> = { 甲: ["A"], 乙: ["A", "B"], 丙: ["C"] };
  const responsibleStore: Record<string, string> = { 甲: "A", 乙: "B", 丙: "C" };

  // Activity-store basis: every store a person appeared in counts; dedupe inside each region.
  const activity = regionStats(filterStoresFirst(memberStores, storeRegion));
  assert.deepEqual(activity.sizes, { 华东: 3, 华南: 1 });
  assert.equal(activity.sum, 4, "activity-basis regional counts cannot be added across regions");
  assert.equal(activity.dedup, 3, "whole-domain dedup is 3");

  // Responsibility-store basis: one adjudicated responsible store per person.
  const responsibility = regionStats(assignStoreFirst(memberStores, responsibleStore, storeRegion));
  assert.deepEqual(responsibility.sizes, { 华东: 2, 华南: 1 });
  assert.equal(responsibility.sum, 3);
  assert.equal(responsibility.dedup, 3);

  assert.notEqual(activity.sizes["华东"], responsibility.sizes["华东"], "filter order changes the 华东 result");
  assert.equal(activity.dedup, responsibility.dedup, "whole-domain dedup is 3 under both bases");

  // Discriminating check: a regional sum above the whole-domain dedup is activity basis (or overlap),
  // never an addable responsibility basis. Both bases are legitimate; neither is a counterexample by itself.
  const addable = (sizes: Record<string, number>, wholeDomainDedup: number): boolean =>
    Object.values(sizes).reduce((a, b) => a + b, 0) === wholeDomainDedup;
  assert.equal(addable(activity.sizes, activity.dedup), false, "activity basis is not addable across regions");
  assert.equal(addable(responsibility.sizes, responsibility.dedup), true, "responsibility basis is addable");
  assert.notEqual(activity.sum, activity.dedup, "adding 3 + 1 and reporting whole-domain 4 is the error, not filtering first");
});

test("RC-7 判别条件：业务要责任店口径但责任店未裁决时，保留分店结果，不替业务定口径", () => {
  const storeRegion: Record<string, string> = { A: "华东", B: "华南", C: "华东" };
  const memberStores: Record<string, string[]> = { 甲: ["A"], 乙: ["A", "B"], 丙: ["C"] };
  const adjudicated: Record<string, string> = { 甲: "A", 丙: "C" }; // 乙 has no adjudicated responsible store
  const undetermined = Object.keys(memberStores).filter((p) => !adjudicated[p]);
  assert.deepEqual(undetermined, ["乙"]);
  // No region may receive 乙 while its responsibility is undetermined: no name/row-order/"latest" default.
  const byRegion = assignStoreFirst(memberStores, adjudicated, storeRegion);
  assert.equal(byRegion["华南"], undefined, "乙 is not forced into any region");
  assert.equal(byRegion["华东"]!.has("乙"), false);
  // Store-level evidence is retained as-is for the handoff.
  assert.deepEqual(Object.entries(memberStores).map(([p, s]) => `${p}:${s.join("+")}`), ["甲:A", "乙:A+B", "丙:C"]);
  // The responsibility-basis regional count is not reportable until 乙 is adjudicated.
  const responsibilityIncomplete = regionStats(byRegion);
  assert.deepEqual(responsibilityIncomplete.sizes, { 华东: 2 }, "only adjudicated people are placed; 华南 stays unreported");
  assert.equal(responsibilityIncomplete.dedup, 2, "乙 stays pending and is not counted anywhere");
});

test("RC-6 覆盖：未匹配门店单列，已映射小计不当地区总数", () => {
  const storeRegion: Record<string, string> = { A: "华东", B: "华东" }; // D has no mapping
  const storeCounts: Record<string, number> = { A: 2, B: 2, D: 1 };
  const mapped = Object.entries(storeCounts).filter(([store]) => storeRegion[store] !== undefined);
  const unmatched = Object.entries(storeCounts).filter(([store]) => storeRegion[store] === undefined);
  const mappedSubtotal = mapped.reduce((sum, [, count]) => sum + count, 0);
  const unmatchedCount = unmatched.reduce((sum, [, count]) => sum + count, 0);
  assert.equal(mappedSubtotal, 4, "mapped subtotal");
  assert.equal(unmatchedCount, 1, "unmatched count");
  assert.deepEqual(unmatched.map(([store]) => store), ["D"]);
  assert.equal(regionalTotalFromAggregates(2, 2, { mutuallyExclusive: true, coverageComplete: false }).status, "NOT_PROVED");
});

test("R03 正文可核：删掉测试、四种供给选择、专业仓/计算交接、历史/版本/权限边界", () => {
  for (const marker of [
    "删去后哪个结果失败",
    "完整会员月事实表",
    "地区维表或资产库",
    "去重服务",
    "长期供给责任人",
    "不要规定使用次数门槛",
    "直接引用或重跑",
    "临时探索",
    "保留候选",
    "正式供给",
    "无人接手",
    "不承诺新批可用",
    "已有专业仓",
    "没有专业仓",
    "只缺计算",
    "历史记录只证明当时登记了什么",
    "版本一致",
    "S10",
    "不是资产库",
    "不新增资产库",
    "交给 08B 数据工程的依据",
    "交给 08C 知识工程的依据",
    "交给 08D 本体工程的依据",
    "交给 09 的依据",
    "E01 仍由 08B 交付",
    "包内没有 S05",
    "不要求先有 S05",
    "活动店口径",
    "责任店口径",
    "跨区域不能直接相加",
    "过滤顺序决定口径",
    "判别条件",
    "反例保护",
    "先筛店再在地区内去重，是活动店口径的合法算法",
    "R04 的现有样片只读引用",
  ]) {
    assert.ok(practice.includes(marker), `R03 practice carries ${marker}`);
  }
  // Delivery claims are conditional on the package: neither "not delivered" nor "delivered" may be hard-coded for S05;
  // 08C/08D and the enterprise endpoint are never claimed as delivered; B is in this package R04/E01.
  for (const bad of ["08B 已交付", "08C 已交付", "08D 已交付", "S05 已交付", "S05 尚未交付", "S05 尚未作为 Skill 交付", "先筛店再并人却声称", "资产库已建成"]) {
    assert.equal(practice.includes(bad), false, `R03 practice must not claim ${bad}`);
    assert.equal(skill.includes(bad), false, `S04 skill must not claim ${bad}`);
  }
});

test("R03 片段与正文一致：同样的 3 加 2 对应 5 与 4，并标明合成教学与修订", () => {
  assert.ok(fragment.includes("修订 `B03-R03-2027.01`"), "fragment declares its revision");
  assert.ok(fragment.includes("各店对象互斥") && fragment.includes("乙在两家店都出现"));
  assert.ok(fragment.includes("| 各店对象互斥 | 甲、乙、丙 | 丁、戊 | 5 |"));
  assert.ok(fragment.includes("| 乙在两家店都出现 | 甲、乙、丙 | 乙、丁 | 4 |"));
  assert.ok(fragment.includes("两行的分店汇总都是 3 人和 2 人"));
  assert.ok(fragment.includes("归店时点") && fragment.includes("过滤顺序") && fragment.includes("覆盖"));
  assert.ok(fragment.includes("活动店口径") && fragment.includes("责任店口径") && fragment.includes("判别条件") && fragment.includes("反例保护"));
  assert.ok(fragment.includes("跨区域不能直接相加"));
  assert.ok(fragment.includes("包内有则按输入输出与等价条件转交，没有则保留计算缺口"));
  assert.ok(fragment.includes("临时探索") && fragment.includes("保留候选") && fragment.includes("正式供给"));
  assert.ok(fragment.includes("历史记录只证明当时登记了什么"));
  assert.ok(fragment.includes("不是资产库") || fragment.includes("不新增资产库"));
  assert.ok(fragment.includes("性质：合成教学示例"), "fragment is marked as synthetic teaching");
});

test("S04 四方向单入口：A/B 可用，C 与 D 按包内专题条件引导；S05 按包内有无条件交接，不写死交付状态", () => {
  for (const marker of ["A 规划与正式化", "B 数据工程", "C 知识工程", "D 本体工程", "知识工程缺口"]) {
    assert.ok(skill.includes(marker), `S04 carries ${marker}`);
  }
  assert.ok(skill.includes("resources/examples/e01/"));
  assert.ok(skill.includes("修订 `B03-R04-2027.02`"));
  assert.ok(skill.includes("topic-r05-knowledge"));
  // B03-2D（08D）增量：D 方向与 C 同样按包内专题条件引导，不写死交付状态
  assert.ok(skill.includes("topic-r06-ontology") && skill.includes("D 方向（08D）按本包是否存在"));
  assert.ok(skill.includes("S05（`sfde-reuse`）"));
  assert.ok(skill.includes("当前包内有 S05 且委托覆盖时"));
  assert.ok(skill.includes("没有时保留计算缺口"));
  assert.ok(skill.includes("不要求先有 S05"));
  assert.ok(skill.includes("只缺计算时交 S05"));
  assert.ok(skill.includes("活动店口径") && skill.includes("责任店口径") && skill.includes("跨区域不能直接相加"));
  assert.ok(skill.includes("先筛店再在地区内去重是活动店口径的合法算法"));
  // lookup (ok/matched/matchedTopics) and the business C04 envelope (status/issues/data) are read differently.
  assert.ok(skill.includes("`matched` 与 `matchedTopics`") && skill.includes("`matched` 为 `false` 只表示本次问法没命中专题"));
  assert.ok(skill.includes("才按 C04 信封读取 `status`、`issues[].code` 与 `data`"));
  for (const bad of ["S05 已交付", "S05 尚未交付", "08B 已交付", "08C 已交付", "08D 已交付", "先筛店再并人却声称", "skills/sfde-reuse", "references/practice/r05", "references/practice/r06"]) {
    assert.equal(skill.includes(bad), false, `S04 must not contain ${bad}`);
  }
});
