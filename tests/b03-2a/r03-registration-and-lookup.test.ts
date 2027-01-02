// B03-2A (08A) static and arithmetic checks: S04 skill, R03 practice/fragment/topic,
// package registration, old/new query routing, revision drift, broken link/anchor,
// pollution and recovery. These checks prove deterministic package facts only;
// they do not prove model behaviour. L2/L3 remain NOT_PROVED.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lookupReference } from "../../tools/src/references/lookup.ts";
import { validateReferences } from "../../tools/src/references/validate.ts";
import { parseFrontmatter, validateSkillsInPaths } from "../../tools/src/references/skills.ts";
import { DOCS, PRACTICE_SOURCES } from "../../scripts/lib/references-build.mjs";
import { checkPackage } from "../../scripts/check-package.mjs";
import { build } from "../../scripts/build.mjs";
import { createDefaultRegistry } from "../../tools/src/operations/c04-ops.ts";
import { makeTempDir, readJson, repoRoot, runSfdeRaw } from "../helpers/util.ts";
import { copyBuildInputs } from "../r1/helpers.ts";
import { ensureMinimalPackage } from "./ensure-package.ts";

const pkgRoot = ensureMinimalPackage();
const refsRoot = join(pkgRoot, "references");
const R03_SOURCE = "sfde-b03-r03-v1";
const R03_REVISION = "B03-R03-2027.01";
const R03_DRIFT_REVISION = "B03-R03-2099.99";
const R03_TOPIC = "topic-r03-scope-and-formalization";
const R03_FRAGMENT = "frag-r03-scope-and-regional-count";
const R04_SOURCE = "sfde-b03-practice-v1";
const R04_REVISION = "B03-R04-2027.02";

type Row = Record<string, any>;

// Independent repo-side declarations. The package must equal these declarations,
// so another task's legitimate additions (for example 09A's R07) remain compatible
// while missing, duplicated or extra entries still fail.
const DECLARED_SOURCES = [
  ...Object.values(DOCS).map((d) => ({ sourceId: d.sourceId, revision: d.revision, kind: d.kind, repoRel: d.repoRel, distName: d.distName })),
  ...PRACTICE_SOURCES.map((p) => ({ sourceId: p.sourceId, revision: p.revision, kind: p.kind, repoRel: p.repoRel, distName: p.distName })),
];
const repoTopics = readJson(join(repoRoot, "references/navigation/topics.json"));
const repoFrags = readJson(join(repoRoot, "references/fragments/manifest.json"));
const allow = readJson(join(repoRoot, "distribution/allowlist.json"));
const buildProfile = readJson(join(repoRoot, "build/build-record.json")).profile;
const authoritativeSources = [
  ...Object.values(DOCS).map((d) => ({ sourceId: d.sourceId, file: join(repoRoot, d.repoRel) })),
  ...PRACTICE_SOURCES.map((p) => ({ sourceId: p.sourceId, file: join(repoRoot, p.repoRel) })),
];

function assertExactIds(actual: string[], expected: string[], label: string): void {
  const dupes = actual.filter((id, i) => actual.indexOf(id) !== i);
  assert.deepEqual(dupes, [], `${label}: no duplicate ids`);
  assert.deepEqual([...actual].sort(), [...expected].sort(), `${label}: exact id set`);
  assert.deepEqual(actual, expected, `${label}: same order`);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function lookup(query: string, depth: "meta" | "core" | "topic" | "full" = "topic") {
  return lookupReference({ refsRoot, query, depth });
}

test("08A 集合核对器自检：同集合同序通过，遗漏、重复、多余、乱序各被拦截", () => {
  assert.doesNotThrow(() => assertExactIds(["a", "b", "r07"], ["a", "b", "r07"], "same"));
  assert.throws(() => assertExactIds(["a"], ["a", "b"], "missing"), /exact id set/);
  assert.throws(() => assertExactIds(["a", "b", "c"], ["a", "b"], "extra"), /exact id set/);
  assert.throws(() => assertExactIds(["a", "b", "b"], ["a", "b"], "duplicate"), /duplicate/);
  assert.throws(() => assertExactIds(["b", "a"], ["a", "b"], "order"), /same order/);
});

test("08A S04 sfde-assets 通过 Skills 编写规范：名称唯一、十章齐全、四方向与交接边界诚实、引用在包内、工具相对定位", () => {
  const existing = new Set(["sfde", "sfde-requirements", "sfde-workspace", "sfde-discovery", "sfde-dev-test"]);
  const fromSource = validateSkillsInPaths([join(repoRoot, "skills/sfde-assets/SKILL.md")], { existingNames: existing, packageRoot: repoRoot });
  assert.equal(fromSource.ok, true, JSON.stringify(fromSource.errors));
  assert.equal(fromSource.results[0].name, "sfde-assets");
  assert.equal(fromSource.results[0].sectionsFound.length, 10);
  const fromPackage = validateSkillsInPaths([join(pkgRoot, "skills/sfde-assets/SKILL.md")], { existingNames: existing, packageRoot: pkgRoot });
  assert.equal(fromPackage.ok, true, JSON.stringify(fromPackage.errors));
  const s04 = readFileSync(join(pkgRoot, "skills/sfde-assets/SKILL.md"), "utf8");
  for (const required of [
    "A 规划与正式化",
    "B 数据工程",
    "C 知识工程",
    "D 本体工程",
    "知识工程缺口",
    "零建设",
    "删去后哪个结果会失败",
    "地区去重人数",
    "归店时点",
    "过滤顺序",
    "活动店口径",
    "责任店口径",
    "跨区域不能直接相加",
    "未匹配",
    "不规定使用次数门槛",
    "无人接手",
    "只缺计算",
    "S05（`sfde-reuse`）",
    "包内没有 S05 时保留该缺口",
    "当前包内有 S05 且委托覆盖时",
    "不要求先有 S05",
    "`matched` 与 `matchedTopics`",
    "才按 C04 信封读取 `status`、`issues[].code` 与 `data`",
    "08B",
    "08C",
    "08D",
    "S10",
    "不是资产库",
    "无权时停在该层",
    "不直接向三仓写入",
    "R04",
    "resources/examples/e01/",
    "PLUGIN_ROOT",
    "SKILL_DIR",
    "当前工作目录",
    "PATH",
  ]) {
    assert.ok(s04.includes(required), `S04 documents ${required}`);
  }
  for (const forbidden of [
    "/Users/",
    "S05 已交付",
    "S05 尚未交付",
    "先筛店再并人却声称",
    "08B 已交付",
    "08C 已交付",
    "08D 已交付",
    "skills/sfde-reuse",
    "references/practice/r05",
    "references/practice/r06",
    "E03",
    "模拟产品",
  ]) {
    assert.equal(s04.includes(forbidden), false, `S04 must not contain ${forbidden}`);
  }
  // B03-2D（08D）增量：D 方向改为按包内 topic-r06-ontology 条件引导（与 C 方向的 topic-r05-knowledge 同一写法），
  // 因此不再禁止 "topic-r06"；仍不写死交付状态、不引用实践页路径。
  assert.ok(s04.includes("topic-r06-ontology") && s04.includes("D 方向（08D）按本包是否存在"), "S04 guides D conditionally by topic-r06-ontology");
  assert.equal(/步骤\s*1[\s\S]*步骤\s*10/.test(s04), false, "no fixed ten-step workflow in S04");
  const fm = parseFrontmatter(s04);
  const whenToUse = Array.isArray(fm.data.when_to_use) ? fm.data.when_to_use : [];
  const exclude = Array.isArray(fm.data.exclude) ? fm.data.exclude : [];
  assert.ok(whenToUse.length >= 3, "S04 declares when_to_use");
  assert.ok(exclude.length >= 4, "S04 declares exclude");
  assert.ok(whenToUse.some((x) => x.includes("分店人数")), "S04 when_to_use covers regional count");
  assert.ok(whenToUse.some((x) => x.includes("一次试算")), "S04 when_to_use covers one-off vs long-term");
  assert.ok(exclude.some((x) => x.includes("计算复用")), "S04 excludes calculation reuse");
  assert.ok(exclude.some((x) => x.includes("工作空间")), "S04 excludes workspace registration");
  const counterexampleSection = s04.slice(s04.indexOf("## 反例"), s04.indexOf("## 完成证据"));
  for (const m of ["只拿到 3 人和 2 人", "用本月归店关系回填上月", "活动店口径", "责任店口径", "把未匹配门店当零", "以出现第二次", "交付后无人接手", "无权时从缓存", "没有留存需求却写入 S10"]) {
    assert.ok(counterexampleSection.includes(m), `S04 counterexample covers ${m}`);
  }
  // Filtering stores first is a legitimate activity-basis algorithm; the counterexample is adding across regions or mixing bases.
  assert.equal(counterexampleSection.includes("先筛店再并人却声称"), false, "S04 must not mechanically negate filter-stores-first");
  assert.ok(counterexampleSection.includes("把活动店口径的华东 3 加华南 1 报成全域去重 4"), "S04 names the real regional-count error");
  // Old skills remain valid alongside the new one.
  const all = validateSkillsInPaths(
    ["sfde/SKILL.md", "sfde-requirements/SKILL.md", "sfde-workspace/SKILL.md", "sfde-discovery/SKILL.md", "sfde-assets/SKILL.md"].map((f) => join(pkgRoot, "skills", f)),
    { existingNames: new Set(["sfde-dev-test"]), packageRoot: pkgRoot },
  );
  assert.equal(all.ok, true, JSON.stringify(all.errors));
  assert.equal(all.results.length, 5);
});

test("08A 实际打包结果：分发集合与独立源清单逐项一致，R03 修订/路径/片段在位，旧稳定 ID 保留，检包通过", () => {
  for (const rel of [
    "skills/sfde-assets/SKILL.md",
    "references/sources/sfde-b03-r03-v1.md",
    "references/fragments/r03-scope-and-regional-count.md",
    "references/navigation/topics.json",
    "references/fragments/manifest.json",
  ]) {
    assert.ok(join(pkgRoot, rel), `expected package path exists: ${rel}`);
  }
  const sources = readJson(join(refsRoot, "sources/manifest.json")).sources as Row[];
  assertExactIds(sources.map((s) => s.sourceId), DECLARED_SOURCES.map((s) => s.sourceId), "distributed source ids");
  const topics = readJson(join(refsRoot, "navigation/topics.json")).topics as Row[];
  assertExactIds(topics.map((t) => t.topicId), repoTopics.topics.map((t: Row) => t.topicId), "distributed topic ids");
  const fragments = readJson(join(refsRoot, "fragments/manifest.json")).fragments as Row[];
  assertExactIds(fragments.map((f) => f.fragmentId), repoFrags.fragments.map((f: Row) => f.fragmentId), "distributed fragment ids");

  const r03 = sources.find((s) => s.sourceId === R03_SOURCE);
  assert.ok(r03, "R03 source registered");
  assert.equal(r03.kind, "practice-synthesis");
  assert.equal(r03.revision, R03_REVISION);
  assert.equal(r03.distributedPath, "sources/sfde-b03-r03-v1.md");
  assert.equal(r03.originalPath, "references/practice/r03-scope-and-formalization.md");
  assert.equal(r03.distributedSha256, sha256File(join(refsRoot, r03.distributedPath)), "R03 distributed source digest matches");

  const topic = topics.find((t) => t.topicId === R03_TOPIC);
  assert.ok(topic, "R03 topic registered");
  assert.equal(topic.skillRef, "S04");
  assert.equal(topic.primarySource.sourceId, R03_SOURCE);
  assert.equal(topic.primarySource.revision, R03_REVISION);
  assert.equal(topic.primarySource.anchor, "r03-minimal-scope");
  assert.deepEqual(topic.fragmentIds, [R03_FRAGMENT]);
  assert.equal(topic.teachingScope, "mixed");
  assert.equal(topic.externalAuthorityRequired, false);
  assert.ok(topic.counterexamples.length >= 9, "R03 topic carries at least nine counterexamples");
  for (const m of ["未核互斥与覆盖", "本月归店关系", "活动店口径", "责任店未裁决", "未匹配门店当零", "第二次", "无人接手", "版本一致", "无权时", "资产库"]) {
    assert.ok(topic.counterexamples.some((c: string) => c.includes(m)), `R03 counterexample covers ${m}`);
  }
  assert.equal(topic.counterexamples.some((c: string) => c.includes("先筛店再并人却声称")), false, "topic must not mechanically negate filter-stores-first");
  for (const a of ["活动店口径", "责任店口径", "跨区域不能直接加", "责任店未裁决"]) {
    assert.ok(topic.aliases.includes(a), `R03 alias carries ${a}`);
  }
  assert.ok(topic.applicability.includes("跨区域不能直接相加") && topic.applicability.includes("只缺计算交 S05"), "R03 applicability states both bases and the conditional S05 handoff");
  for (const anchor of ["r03-remove-test", "r03-regional-count", "r03-supply-options", "r03-history-permission", "r03-stop-and-handoff", "s04", "granularity", "request", "gap", "handoff", "part-3"]) {
    assert.ok(topic.sections.some((s: Row) => s.anchor === anchor), `R03 topic carries section ${anchor}`);
  }

  const frag = fragments.find((f) => f.fragmentId === R03_FRAGMENT);
  assert.ok(frag, "R03 fragment registered");
  assert.equal(frag.sourceId, R03_SOURCE);
  assert.equal(frag.revision, R03_REVISION);
  assert.equal(frag.originalAnchor, "r03-minimal-scope");
  assert.equal(frag.teachingScope, "synthetic-teaching");
  assert.equal(frag.contentSha256, sha256File(join(refsRoot, "fragments", frag.file)), "R03 fragment content digest matches");
  assert.equal(frag.sourceSha256, r03.distributedSha256, "R03 fragment source digest matches");

  // Old stable IDs and revisions remain; R04 is read-only and not re-owned by R03.
  for (const [sourceId, revision] of [
    ["fde-methodology-v2", "V2.0定稿"],
    ["sfde-handbook-v2", "V2.0定稿"],
    ["sfde-b03-practice-v1", R04_REVISION],
    ["sfde-b03-r01-v1", "B03-R01-2027.01"],
    ["sfde-b03-r08-v1", "B03-R08-2027.01"],
    ["sfde-b03-r02-v1", "B03-R02-2027.03"],
  ] as const) {
    const src = sources.find((s) => s.sourceId === sourceId);
    assert.ok(src, `old source present: ${sourceId}`);
    assert.equal(src.revision, revision, `old source revision unchanged: ${sourceId}`);
  }
  for (const id of [
    "topic-requirements",
    "topic-asset-granularity",
    "topic-capability-reuse",
    "topic-app-build",
    "topic-delivery-acceptance",
    "topic-continuous-correction",
    "topic-handoff-experience",
    "topic-skills-nav",
    "topic-skill-s01",
    "topic-skill-s02",
    "topic-skill-s03",
    "topic-skill-s04",
    "topic-skill-s05",
    "topic-skill-s06",
    "topic-skill-s07",
    "topic-skill-s08",
    "topic-skill-s09",
    "topic-skill-s10",
    "topic-four-stores",
    "topic-net-individuals",
    "topic-granularity-gap",
    "topic-intersection",
    "topic-handoff",
    "topic-external-authority",
    "topic-t05-verification",
    "topic-public-self-check",
    "topic-r01-action-to-requirement",
    "topic-r08-delivery-handoff",
    "topic-r04-continuation",
    "topic-r02-discovery",
  ]) {
    assert.ok(topics.some((t) => t.topicId === id), `old stable topic id present: ${id}`);
  }

  // Allowlist: one static-copy entry per repo fragment, one generated entry per declared practice source.
  assertExactIds(
    allow.files.filter((f: Row) => f.kind === "static-copy" && /^references\/fragments\/.*\.md$/.test(f.source)).map((f: Row) => f.source).sort(),
    repoFrags.fragments.map((f: Row) => `references/fragments/${f.file}`).sort(),
    "allowlisted fragment files",
  );
  const generatedPractice = allow.generated.filter((g: Row) => g.kind === "generated-practice-source");
  assertExactIds(generatedPractice.map((g: Row) => g.target).sort(), PRACTICE_SOURCES.map((p) => `references/sources/${p.distName}`).sort(), "allowlisted generated practice sources");
  for (const g of generatedPractice) {
    assert.equal(g.source, PRACTICE_SOURCES.find((p) => `references/sources/${p.distName}` === g.target)!.repoRel, `${g.target} generated from its declared source`);
  }
  assert.ok(allow.files.some((f: Row) => f.source === "skills/sfde-assets/SKILL.md" && f.spec === "SFDE-08"), "S04 allowlisted");
  assert.ok(allow.files.some((f: Row) => f.source === "references/fragments/r03-scope-and-regional-count.md"), "R03 fragment allowlisted");
  assert.ok(allow.generated.some((g: Row) => g.target === "references/sources/sfde-b03-r03-v1.md" && g.source === "references/practice/r03-scope-and-formalization.md"), "R03 generated source allowlisted");
  assert.equal(JSON.stringify(allow).includes("tests/b03-2a"), false, "test stand-ins never ship");

  const report = checkPackage(pkgRoot, { repoRoot });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.references.stats.sources, DECLARED_SOURCES.length, "stats.sources equals the declared source list");
  assert.equal(report.references.stats.topics, repoTopics.topics.length, "stats.topics equals the repo navigation index");
  assert.equal(report.references.stats.fragments, repoFrags.fragments.length, "stats.fragments equals the repo fragment manifest");
  const expectedSkills = allow.files.filter((f: Row) => /^skills\/[^/]+\/SKILL\.md$/.test(f.source) && f.profiles.includes(buildProfile)).map((f: Row) => f.source);
  assert.ok(expectedSkills.includes("skills/sfde-assets/SKILL.md"), "S04 is allowlisted for the built profile");
  assert.equal(report.skills.count, expectedSkills.length, "skills.count equals the allowlisted skills for the built profile");
  assert.equal(report.capabilitiesCount, createDefaultRegistry(repoRoot).list().length, "capabilities equal the declared C04 operations");
  const rec = readJson(join(repoRoot, "build/build-record.json"));
  assert.equal(report.sourceRevision, rec.sourceRevision);
  assert.equal(report.packageDigest, rec.sharedContentDigest);
  assert.match(report.sourceRevision, /^[0-9a-f]{40}\+candidate\.[0-9a-f]{16}$/);
});

test("08A 新问法落到 R03 并四层展开；旧问法仍回原专题；R04 只读不被 R03 接管", () => {
  const newQueries = [
    "最小建设范围",
    "零建设",
    "要不要建资产",
    "分店人数能加成地区人数吗",
    "同样门店汇总为什么地区人数不同",
    "归店时点",
    "过滤顺序",
    "覆盖不全",
    "临时试算",
    "候选保留",
    "无人接手怎么办",
    "只缺计算",
    "已有专业仓",
    "历史不证明当前",
    "版本一致不证明适用",
    "活动店口径",
    "责任店口径",
    "跨区域不能直接加",
    "责任店未裁决",
  ];
  for (const q of newQueries) {
    const r = lookup(q, "meta");
    assert.equal(r.matched, true, `${q} matched`);
    assert.equal(r.matchedTopics[0].topicId, R03_TOPIC, `${q} -> ${R03_TOPIC}`);
  }
  const markers = ["零建设", "删去后哪个结果失败", "地区去重人数", "归店时点", "过滤顺序", "活动店口径", "责任店口径", "跨区域不能直接相加", "无人接手", "只缺计算"];
  for (const depth of ["meta", "core", "topic", "full"] as const) {
    const r = lookup("最小建设范围 零建设", depth);
    assert.equal(r.matched, true, `${depth} matches`);
    const topic = r.matchedTopics[0];
    assert.equal(topic.topicId, R03_TOPIC, `${depth} hits R03 first`);
    const frag = topic.fragments.find((f) => f.fragmentId === R03_FRAGMENT);
    assert(frag, `${depth} attaches R03 fragment`);
    for (const m of markers) assert.ok(frag.summary.includes(m), `${depth} fragment summary carries ${m}`);
    if (depth === "meta" || depth === "core") {
      assert.equal(topic.fragments.every((f) => typeof f.content !== "string"), true, `${depth} carries no fragment body`);
      assert.equal(r.fullDocumentsLoaded, false, `${depth} does not load full documents`);
      continue;
    }
    for (const m of markers) assert.ok(frag.content!.includes(m), `${depth} fragment body carries ${m}`);
    if (depth === "full") {
      assert.equal(r.fullDocumentsLoaded, true, "full loads documents");
      const practice = r.fullText!.find((s) => s.sourceId === R03_SOURCE);
      assert(practice, "full loads the R03 practice page");
      for (const m of markers) assert.ok(practice.text.includes(m), `full practice text carries ${m}`);
    }
  }
  const oldCases: Array<[string, string]> = [
    ["缺月", "topic-four-stores"],
    ["净增是谁", "topic-net-individuals"],
    ["缺首单", "topic-granularity-gap"],
    ["订单两行看起来一样，要删掉吗", "topic-r04-continuation"],
    ["补包和月包重叠", "topic-r04-continuation"],
    ["用户需求与验收 口径 对象消歧", "topic-requirements"],
    ["交接脚本", "topic-handoff"],
    ["企业口径", "topic-external-authority"],
    ["权限撤回后恢复", "topic-r08-delivery-handoff"],
    ["工具改名了", "topic-r02-discovery"],
    ["只加载内置样例", "topic-r02-discovery"],
    ["长期供给", "topic-r08-delivery-handoff"],
    ["无人接管", "topic-r08-delivery-handoff"],
    ["领域资产", "topic-asset-granularity"],
    ["覆盖", "topic-asset-granularity"],
  ];
  for (const [q, expected] of oldCases) {
    const r = lookup(q, "topic");
    assert.equal(r.matched, true, `old query matched: ${q}`);
    assert.equal(r.matchedTopics[0].topicId, expected, `old query ${q} keeps first choice`);
  }
  const r04 = lookup("订单两行看起来一样，要删掉吗", "topic");
  const r04Topic = r04.matchedTopics[0];
  assert.equal(r04Topic.primarySource.sourceId, R04_SOURCE);
  assert.equal(r04Topic.primarySource.revision, R04_REVISION);
  assert.ok(r04Topic.fragments.some((f) => f.fragmentId === "frag-r04-resend-vs-independent"), "R04 fragment still attached to R04");
  const r03Topic = lookup("最小建设范围", "topic").matchedTopics[0];
  assert.equal(r03Topic.fragments.some((f) => f.fragmentId === "frag-r04-resend-vs-independent"), false, "R03 does not take over R04's fragment");
  const old = lookup("缺月", "topic");
  assert(old.sources.every((s) => s.revision === "V2.0定稿"), "old query keeps old source revisions");
});

test("08A 离开源码目录：复制后的包仍能从新旧问法查到 R03 与 R04", () => {
  const copiedRoot = makeTempDir("b03-2a-outside-");
  const pkgCopy = join(copiedRoot, "plugin", "sfde-assistant");
  cpSync(pkgRoot, pkgCopy, { recursive: true });
  const outsideCwd = makeTempDir("b03-2a-cwd-");
  const entry = join(pkgCopy, "tools/reference-cli.mjs");
  const r03 = runSfdeRaw(entry, ["lookup", "--query", "最小建设范围 零建设", "--depth", "topic", "--json"], { cwd: outsideCwd });
  assert.equal(r03.exitCode, 0, "package-outside R03 lookup exits 0");
  assert.equal(r03.parsed.matchedTopics[0].topicId, R03_TOPIC);
  assert.ok(r03.parsed.matchedTopics[0].fragments.some((f: Row) => f.fragmentId === R03_FRAGMENT));
  const r04 = runSfdeRaw(entry, ["lookup", "--query", "补包和月包重叠", "--depth", "topic", "--json"], { cwd: outsideCwd });
  assert.equal(r04.exitCode, 0, "package-outside R04 lookup exits 0");
  assert.equal(r04.parsed.matchedTopics[0].topicId, "topic-r04-continuation");
});

test("08A 修订漂移、断链、污染分别被拦截，恢复后同包复验通过", () => {
  const tmp = makeTempDir("b03-2a-recovery-");
  cpSync(pkgRoot, tmp, { recursive: true });
  const srcPath = join(tmp, "references/sources/sfde-b03-r03-v1.md");
  const fragPath = join(tmp, "references/fragments/r03-scope-and-regional-count.md");
  const topicsPath = join(tmp, "references/navigation/topics.json");
  const srcOriginal = readFileSync(srcPath, "utf8");
  const fragOriginal = readFileSync(fragPath);
  const topicsOriginal = readFileSync(topicsPath, "utf8");
  assert.ok(srcOriginal.includes(`修订 \`${R03_REVISION}\``), "R03 header declares the current revision");

  // 1. Revision drift in the distributed practice page: header revision and digest both fail.
  writeFileSync(srcPath, srcOriginal.replace(`修订 \`${R03_REVISION}\``, `修订 \`${R03_DRIFT_REVISION}\``));
  let res = validateReferences({ packageRoot: tmp, authoritativeSources });
  assert.ok(res.errors.some((e) => e.code === "PRACTICE_REVISION_MISMATCH" && e.scope === R03_SOURCE), "revision drift reported");
  assert.ok(res.errors.some((e) => e.code === "STALE_SOURCE_DIGEST" && e.scope === R03_SOURCE), "stale source digest reported");
  writeFileSync(srcPath, srcOriginal);
  res = validateReferences({ packageRoot: tmp, authoritativeSources });
  assert.equal(res.ok, true, `revision drift recovery: ${JSON.stringify(res.errors)}`);

  // 2. Broken fragment file.
  rmSync(fragPath);
  res = validateReferences({ packageRoot: tmp, authoritativeSources });
  assert.ok(res.errors.some((e) => e.code === "FRAGMENT_MISSING" && e.scope === R03_FRAGMENT), "missing fragment reported");
  writeFileSync(fragPath, fragOriginal);
  res = validateReferences({ packageRoot: tmp, authoritativeSources });
  assert.equal(res.ok, true, `fragment recovery: ${JSON.stringify(res.errors)}`);

  // 3. Broken topic anchor.
  const parsed = JSON.parse(topicsOriginal);
  const topic = parsed.topics.find((t: Row) => t.topicId === R03_TOPIC);
  topic.primarySource.anchor = "r03-does-not-exist";
  writeFileSync(topicsPath, JSON.stringify(parsed, null, 2));
  res = validateReferences({ packageRoot: tmp, authoritativeSources });
  assert.ok(res.errors.some((e) => e.code === "BROKEN_ANCHOR" && String(e.scope).includes(R03_TOPIC)), "broken topic anchor reported");
  writeFileSync(topicsPath, topicsOriginal);
  res = validateReferences({ packageRoot: tmp, authoritativeSources });
  assert.equal(res.ok, true, `anchor recovery: ${JSON.stringify(res.errors)}`);

  // 4. Pollution marker in the distributed fragment.
  writeFileSync(fragPath, Buffer.concat([fragOriginal, Buffer.from("\nPRIVATE_REVIEW_ANSWER\n")]));
  res = validateReferences({ packageRoot: tmp, authoritativeSources });
  assert.ok(res.errors.some((e) => e.code === "POLLUTION_PRIVATE_MARKER" && String(e.scope).includes("r03-scope-and-regional-count")), "pollution marker reported");
  writeFileSync(fragPath, fragOriginal);
  res = validateReferences({ packageRoot: tmp, authoritativeSources });
  assert.equal(res.ok, true, `pollution recovery: ${JSON.stringify(res.errors)}`);
});

test("08A 构建期断链：实践归纳指向不存在的定稿锚点时构建拒绝，恢复后构建通过", async () => {
  const root = makeTempDir("b03-2a-build-");
  copyBuildInputs(root);
  const practicePath = join(root, "references/practice/r03-scope-and-formalization.md");
  const original = readFileSync(practicePath, "utf8");
  assert.ok(original.includes("#part-3"), "R03 links to the methodology part-3 anchor");
  writeFileSync(practicePath, original.replace("../../docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md#part-3", "../../docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md#does-not-exist"));
  await assert.rejects(
    () => build({ repoRoot: root, distDir: join(root, "dist") }),
    /PRACTICE_LINK_ANCHOR_MISSING/,
    "build must reject a broken authoritative anchor in a practice page",
  );
  writeFileSync(practicePath, original);
  const built = await build({ repoRoot: root, distDir: join(root, "dist-ok") });
  assert.ok(built, "build succeeds after the anchor is restored");
});

test("08A 包内 CLI 返回形状：lookup 成功读 ok/matched/matchedTopics，无命中不是失败，出错读 ok/status/issues，均不是业务 C04 信封", () => {
  const entry = join(pkgRoot, "tools/reference-cli.mjs");
  const outsideCwd = makeTempDir("b03-2a-cli-shape-");
  // Success: exit 0, ok=true, matched=true, matchedTopics[] — no business status/issues/data.
  const hit = runSfdeRaw(entry, ["lookup", "--query", "分店人数能加成地区人数吗", "--depth", "meta", "--json"], { cwd: outsideCwd });
  assert.equal(hit.exitCode, 0);
  assert.equal(hit.parsed.ok, true);
  assert.equal(hit.parsed.matched, true);
  assert.equal(hit.parsed.matchedTopics[0].topicId, R03_TOPIC);
  for (const k of ["status", "issues", "data"]) assert.equal(k in hit.parsed, false, `lookup success has no C04 field ${k}`);
  // No match is still a successful lookup: exit 0, ok=true, matched=false, matchedTopics=[].
  const miss = runSfdeRaw(entry, ["lookup", "--query", "zzqqxxjjkkvv", "--depth", "meta", "--json"], { cwd: outsideCwd });
  assert.equal(miss.exitCode, 0);
  assert.equal(miss.parsed.ok, true);
  assert.equal(miss.parsed.matched, false);
  assert.deepEqual(miss.parsed.matchedTopics, []);
  for (const k of ["status", "issues", "data"]) assert.equal(k in miss.parsed, false, `no-match lookup has no C04 field ${k}`);
  // Error: ok=false, status + issues[].code, exit 1/3 — still no business data field.
  const unknownTopic = runSfdeRaw(entry, ["lookup", "--topic", "topic-does-not-exist", "--depth", "meta", "--json"], { cwd: outsideCwd });
  assert.equal(unknownTopic.exitCode, 3);
  assert.equal(unknownTopic.parsed.ok, false);
  assert.equal(unknownTopic.parsed.status, "blocked");
  assert.equal(unknownTopic.parsed.issues[0].code, "TOPIC_NOT_FOUND");
  assert.equal("data" in unknownTopic.parsed, false);
  const missingValue = runSfdeRaw(entry, ["lookup", "--query", "--depth", "meta", "--json"], { cwd: outsideCwd });
  assert.equal(missingValue.exitCode, 3);
  assert.equal(missingValue.parsed.ok, false);
  assert.equal(missingValue.parsed.issues[0].code, "INVALID_INPUT");
  // The S04 text documents exactly this split and never tells the reader to read lookup through the C04 envelope.
  const s04 = readFileSync(join(pkgRoot, "skills/sfde-assets/SKILL.md"), "utf8");
  assert.ok(s04.includes("`matched` 为 `false` 只表示本次问法没命中专题，不是失败"));
  assert.ok(s04.includes("不把 lookup 的 `ok` 当业务 `status`，也不把 `matchedTopics` 当业务 `data`"));
});

test("08A 行为观察记录：B03-08-T01→B03-08-R01→B03-08-AC01 为合成场景且 L2/L3 NOT_PROVED，不以静态检查代替行为证明", () => {
  const record = readJson(join(repoRoot, "tests/b03-2a/fixtures/b03-2a-behavior-observations.json"));
  assert.equal(record.task, "SFDE-B03-2A");
  assert.equal(record.status, "NOT_PROVED");
  assert.deepEqual(record.hostScope, ["qoder"]);
  assert.equal(record.synthetic, true);
  assert.equal(record.cases.length, 1);
  const c = record.cases[0];
  assert.equal(c.id, "B03-08-T01");
  assert.equal(c.requirement, "B03-08-R01");
  assert.equal(c.ac, "B03-08-AC01");
  assert.equal(c.status, "NOT_PROVED");
  assert.equal(c.synthetic, true);
  assert.ok(Array.isArray(c.observationPoints) && c.observationPoints.length >= 11);
  assert.ok(c.observationPoints.some((p: string) => p.includes("活动店口径") && p.includes("责任店口径")), "observes both bases");
  assert.ok(c.observationPoints.some((p: string) => p.includes("先筛店再在地区内去重")), "observes that filter-first is not mechanically negated");
  assert.ok(c.observationPoints.some((p: string) => p.includes("S05") && p.includes("不要求先有 S05")), "observes the conditional S05 handoff");
  assert.ok(c.observationPoints.some((p: string) => p.includes("ok/matched/matchedTopics")), "observes the lookup/C04 split");
  assert.ok(Array.isArray(c.expectedEvidence) && c.expectedEvidence.length >= 2);
  assert.equal(typeof c.note === "string" && c.note.includes("不构成 L2/L3 行为证明"), true);
});
