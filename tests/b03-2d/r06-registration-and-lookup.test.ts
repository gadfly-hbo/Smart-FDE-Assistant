// B03-2D（08D）· R06 实践来源、片段、专题与包内加载/故障恢复验证，以及 S04 单一入口 D 方向的条件引导。
// 集合与修订期望均来自独立仓库声明（DOCS、PRACTICE_SOURCES、repo 索引），不写开放总数，
// 因此与 08B 的 R04、08C 的 R05、09B-1 的 R07 组合时保持兼容；旧别名匹配序列零扰动。
// 仅证明确定性工程事实；L2/L3 行为保留 NOT_PROVED。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { lookupReference } from "../../tools/src/references/lookup.ts";
import { validateReferences } from "../../tools/src/references/validate.ts";
import { buildReferences, DOCS, PRACTICE_SOURCES } from "../../scripts/lib/references-build.mjs";
import { checkPackage } from "../../scripts/check-package.mjs";
import { validateSkillsInPaths } from "../../tools/src/references/skills.ts";
import { makeTempDir, readJson, repoRoot, runSfdeRaw } from "../helpers/util.ts";
import { ensureMinimalPackage } from "./ensure-package.ts";

const pkgRoot = ensureMinimalPackage();
const refsRoot = join(pkgRoot, "references");
const R06_SOURCE = "sfde-b03-r06-v1";
const R06_REVISION = "B03-R06-2027.01";
const R06_TOPIC = "topic-r06-ontology";
const R06_FRAGMENT = "frag-r06-ontology-identity";

type Row = Record<string, any>;

const DECLARED_SOURCES = [
  ...Object.values(DOCS).map((d: any) => ({ sourceId: d.sourceId, revision: d.revision, kind: d.kind, repoRel: d.repoRel, distName: d.distName })),
  ...PRACTICE_SOURCES.map((p: any) => ({ sourceId: p.sourceId, revision: p.revision, kind: p.kind, repoRel: p.repoRel, distName: p.distName })),
];
const repoTopics = readJson(join(repoRoot, "references/navigation/topics.json"));
const repoFrags = readJson(join(repoRoot, "references/fragments/manifest.json"));
const allow = readJson(join(repoRoot, "distribution/allowlist.json"));
const buildProfile = readJson(join(repoRoot, "build/build-record.json")).profile;
const authoritativeSources = [
  ...Object.values(DOCS).map((d: any) => ({ sourceId: d.sourceId, file: join(repoRoot, d.repoRel) })),
  ...PRACTICE_SOURCES.map((p: any) => ({ sourceId: p.sourceId, file: join(repoRoot, p.repoRel) })),
];

function assertExactIds(actual: string[], expected: string[], label: string): void {
  const dupes = actual.filter((id, i) => actual.indexOf(id) !== i);
  assert.deepEqual(dupes, [], `${label}: no duplicate ids`);
  assert.deepEqual([...actual].sort(), [...expected].sort(), `${label}: exact id set`);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function lookup(query: string, depth: "meta" | "core" | "topic" | "full" = "topic", topicId?: string) {
  return lookupReference({ refsRoot, query, depth, topicId });
}

function copyPackage(prefix: string): string {
  const dir = makeTempDir(prefix);
  cpSync(pkgRoot, dir, { recursive: true });
  return dir;
}

test("2D 集合断言自检：遗漏、多余、重复、大小写差异均被拦截", () => {
  assert.doesNotThrow(() => assertExactIds(["a", "b"], ["b", "a"], "same set"));
  assert.throws(() => assertExactIds(["a"], ["a", "b"], "missing"));
  assert.throws(() => assertExactIds(["a", "b"], ["a"], "extra"));
  assert.throws(() => assertExactIds(["a", "a"], ["a", "b"], "duplicate"));
  assert.throws(() => assertExactIds(["A"], ["a"], "case"));
});

test("2D R06 注册、锚点、链接、片段与专题一致，追加在 R05 之后，旧稳定条目保留，检包通过（期望由声明推导）", () => {
  assert.equal(PRACTICE_SOURCES.filter((s: any) => s.sourceId === R06_SOURCE).length, 1, "R06 declared once in PRACTICE_SOURCES");
  assert.equal(repoTopics.topics.filter((t: Row) => t.topicId === R06_TOPIC).length, 1, "R06 topic unique");
  assert.equal(repoFrags.fragments.filter((f: Row) => f.fragmentId === R06_FRAGMENT).length, 1, "R06 fragment unique");

  const sources = readJson(join(refsRoot, "sources/manifest.json")).sources as Row[];
  assertExactIds(sources.map((s) => s.sourceId), DECLARED_SOURCES.map((s) => s.sourceId), "distributed source ids");
  const topics = readJson(join(refsRoot, "navigation/topics.json")).topics as Row[];
  assertExactIds(topics.map((t) => t.topicId), repoTopics.topics.map((t: Row) => t.topicId), "distributed topic ids");
  const fragments = readJson(join(refsRoot, "fragments/manifest.json")).fragments as Row[];
  assertExactIds(fragments.map((f) => f.fragmentId), repoFrags.fragments.map((f: Row) => f.fragmentId), "distributed fragment ids");

  // Append-only policy: R06 entries sit after R05 (later legal increments may follow).
  const tIdx = repoTopics.topics.findIndex((t: Row) => t.topicId === R06_TOPIC);
  assert.ok(tIdx > repoTopics.topics.findIndex((t: Row) => t.topicId === "topic-r05-knowledge"), "R06 topic appended after R05 topic");
  const fIdx = repoFrags.fragments.findIndex((f: Row) => f.fragmentId === R06_FRAGMENT);
  assert.ok(fIdx > repoFrags.fragments.findIndex((f: Row) => f.fragmentId === "frag-r05-knowledge-units"), "R06 fragment appended after R05 fragment");
  const sIdx = PRACTICE_SOURCES.findIndex((s: any) => s.sourceId === R06_SOURCE);
  assert.ok(sIdx > PRACTICE_SOURCES.findIndex((s: any) => s.sourceId === "sfde-b03-r05-v1"), "R06 source appended after R05 practice source");

  const r06 = sources.find((s) => s.sourceId === R06_SOURCE);
  assert.ok(r06, "R06 source registered in distributed manifest");
  assert.equal(r06.kind, "practice-synthesis");
  assert.equal(r06.revision, R06_REVISION);
  assert.equal(r06.originalPath, "references/practice/r06-ontology-identity.md");
  assert.equal(r06.distributedPath, "sources/sfde-b03-r06-v1.md");
  assert.equal(r06.originalSha256, sha256File(join(repoRoot, r06.originalPath)), "R06 original digest matches repo page");
  assert.equal(r06.distributedSha256, sha256File(join(refsRoot, r06.distributedPath)), "R06 distributed digest matches");
  for (const a of ["r06-overview", "r06-necessity", "r06-identity", "r06-relations", "r06-dual-anchor", "r06-executable-check", "r06-evolution", "r06-handoff", "r06-stop", "r06-enterprise-boundary", "r06-revisions", "r06-sources"]) {
    assert.ok(r06.anchorIds.includes(a), `R06 has anchor ${a}`);
  }
  const page = readFileSync(join(refsRoot, r06.distributedPath), "utf8");
  assert.ok(page.includes(`修订 \`${R06_REVISION}\``) && page.includes("实践归纳") && page.includes("合成教学示例"), "R06 header declares revision and practice-synthesis nature");
  for (const link of ["](sfde-handbook-v2.md#s04)", "](sfde-handbook-v2.md#granularity)", "](fde-methodology-v2.md#part-3)"]) {
    assert.ok(page.includes(link), `R06 links authoritative ${link}`);
  }
  assert.equal(r06.linkTransform.rewrittenInternalLinks >= 3, true, "R06 internal links rewritten to packaged docs");
  assert.equal(/\/Users\//.test(page), false, "no author machine path in distributed page");

  const frag = fragments.find((f) => f.fragmentId === R06_FRAGMENT);
  assert.ok(frag, "R06 fragment registered");
  assert.equal(frag.sourceId, R06_SOURCE);
  assert.equal(frag.revision, R06_REVISION);
  assert.equal(frag.originalAnchor, "r06-identity");
  assert.equal(frag.anchor, "r06-ontology-identity");
  assert.equal(frag.teachingScope, "synthetic-teaching");
  assert.equal(frag.contentSha256, sha256File(join(refsRoot, "fragments", frag.file)), "R06 fragment content digest matches");
  assert.equal(frag.sourceSha256, r06.distributedSha256, "R06 fragment pins source digest");
  const fragText = readFileSync(join(refsRoot, "fragments", frag.file), "utf8");
  assert.ok(fragText.includes(`修订 \`${R06_REVISION}\``) && fragText.includes("合成教学示例"), "fragment declares revision and teaching scope");
  assert.ok(fragText.split("\n").length <= 40, "fragment stays a short on-demand excerpt");

  const topic = topics.find((t) => t.topicId === R06_TOPIC);
  assert.ok(topic, "R06 topic registered");
  assert.equal(topic.skillRef, "S04", "R06 is associated with S04");
  assert.equal(topic.primarySource.sourceId, R06_SOURCE);
  assert.equal(topic.primarySource.revision, R06_REVISION);
  assert.equal(topic.primarySource.file, "sources/sfde-b03-r06-v1.md");
  assert.ok(topic.sections.some((s: Row) => s.sourceId === "sfde-handbook-v2" && s.anchor === "s04" && s.revision === "V2.0定稿"));
  assert.ok(topic.sections.some((s: Row) => s.sourceId === "sfde-handbook-v2" && s.anchor === "granularity"));
  assert.ok(topic.sections.some((s: Row) => s.sourceId === "fde-methodology-v2" && s.anchor === "part-3"));
  assert.deepEqual(topic.fragmentIds, [R06_FRAGMENT]);
  assert.equal(topic.teachingScope, "mixed");
  assert.equal(topic.externalAuthorityRequired, false);
  for (const key of ["建不建", "身份", "角色", "事实字段", "实际加载", "同名", "结构通过", "重验"]) assert.ok(topic.applicability.includes(key), `applicability covers ${key}`);
  assert.ok(Array.isArray(topic.excludes) && topic.excludes.some((e: string) => e.includes("原端核实")), "excludes point enterprise values back to origin");
  assert.equal(topic.aliases.includes("统计起点"), false, "统计起点 stays an R04 alias; R06 only cites it in the page");
  assert.equal(lookup("统计起点", "meta").matchedTopics[0].topicId, "topic-r04-continuation", "R04 keeps 统计起点");

  for (const [sourceId, revision] of [
    ["fde-methodology-v2", "V2.0定稿"],
    ["sfde-handbook-v2", "V2.0定稿"],
    ["sfde-b03-r05-v1", "B03-R05-2027.01"],
    ["sfde-b03-r07-v1", "B03-R07-2027.02"],
  ] as const) {
    const s = sources.find((x) => x.sourceId === sourceId);
    assert.ok(s && s.revision === revision, `${sourceId} keeps ${revision}`);
  }

  assert.ok(allow.files.some((f: Row) => f.source === "references/fragments/r06-ontology-identity.md" && f.kind === "static-copy"), "R06 fragment allowlisted");
  assert.ok(
    allow.generated.some((g: Row) => g.target === "references/sources/sfde-b03-r06-v1.md" && g.source === "references/practice/r06-ontology-identity.md" && g.kind === "generated-practice-source"),
    "R06 source allowlisted as generated practice source",
  );
  assert.equal(JSON.stringify(allow).includes("tests/b03-2d"), false, "test materials never in allowlist");
  const report = checkPackage(pkgRoot, { repoRoot });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.references.stats.sources, DECLARED_SOURCES.length, "stats.sources equals declared source list");
  assert.equal(report.references.stats.topics, repoTopics.topics.length, "stats.topics equals repo topic list");
  assert.equal(report.references.stats.fragments, repoFrags.fragments.length, "stats.fragments equals repo fragment list");
  const expectedSkills = allow.files.filter((f: Row) => /^skills\/[^/]+\/SKILL\.md$/.test(f.source) && f.profiles.includes(buildProfile)).map((f: Row) => f.source);
  assert.equal(report.skills.count, expectedSkills.length, "skills.count equals allowlisted skills for profile");
});

test("2D R06 正文覆盖 M17～M20：必要性、多起点身份、角色互斥、双锚点、实际加载、同名不兼容、演进恢复", () => {
  const page = readFileSync(join(refsRoot, "sources/sfde-b03-r06-v1.md"), "utf8");
  for (const required of [
    "必须由机器发现", "原系统已有唯一键", "只有一次说明", "需求改变后再建", "交回原入口",
    "收件 8 件和验收 2 件就会互相覆盖", "店、周起日、用途、事实批次、规则修订", "分析月份、统计起点、会员标识", "起点前历史", "不照搬会员键", "跨版本比较时不在身份里抹平版本",
    "不同角色混同", "活动店", "责任店", "合法并存", "同一身份互斥归属", "第二个归属拒绝", "同键同内容视为重发只计一次",
    "事实锚点", "知识锚点", "k收件 v1", "缺事实字段", "知识未裁决", "知识已撤回", "用 r1 材料不能支持 r2 结论",
    "先定义错误输入及预期拒绝原因", "日期字段接反", "同事件重复累计", "混用历史规则", "实际使用的标识", "每次只改变一处做反例", "语义检查不得把 8 和 2 写死",
    "实际加载而非自报", "同名不等于兼容", "结构有效不替代计算与消费验收", "检查器可运行、产品已调用、用户已采用分别说明",
    "未变对象沿用", "不自动退回上一版", "原件缺失", "修复后", "成功不自动消除之前的失败记录", "失效的一例",
  ]) {
    assert.ok(page.includes(required), `R06 page covers: ${required}`);
  }
  // 多起点例：起点改变后同一人从具体月份变为起点前历史，两个结果都合法，不能互相覆盖
  assert.ok(page.includes("2024 年 1 月改为 2025 年 1 月") && page.includes("事实未变而结果变了"));
});

test("2D 新问法落到 topic-r06-ontology 并四层展开，旧问法（含 R05）不被挤掉，旧别名匹配序列零扰动", () => {
  const newQueries = [
    "本体工程", "要不要建本体", "建不建本体", "本体必要性", "机器要抓什么错误", "复用已有约束", "对象身份", "身份怎么定", "身份碰撞",
    "两个合法结果互相覆盖", "结果互相覆盖", "多起点", "起点变化", "起点前历史", "不同角色混同", "角色混同", "合法并存",
    "互斥归属", "同一对象不能互斥", "双锚点", "事实锚点", "知识锚点", "缺锚点", "实际加载的规则版本", "只声明未执行", "最小可执行检查",
    "可执行检查", "机器检查", "正反载荷", "日期字段接反", "同名不兼容", "新包名不等于兼容", "换包号", "重验依赖", "修复后重验", "失败记录",
    "系统要能检查这条规则", "两个系统辨认同一结果",
    "两个合法结果为什么互相覆盖", "要不要给这个对象建本体", "机器能不能检查这条规则", "身份怎么定才不碰撞", "只声明未执行算不算检查",
  ];
  for (const q of newQueries) {
    const r = lookup(q, "meta");
    assert.equal(r.matched, true, `${q} matched`);
    assert.equal(r.matchedTopics[0].topicId, R06_TOPIC, `${q} -> ${R06_TOPIC}`);
  }
  for (const depth of ["meta", "core", "topic", "full"] as const) {
    const r = lookup("两个合法结果为什么互相覆盖", depth);
    assert.equal(r.matchedTopics[0].topicId, R06_TOPIC, `${depth} first hit R06`);
    const t = r.matchedTopics[0];
    assert.equal(t.fragments.some((f) => f.fragmentId === R06_FRAGMENT), true, `${depth} attaches R06 fragment`);
    if (depth === "meta" || depth === "core") {
      assert.equal(t.fragments.every((f) => typeof f.content !== "string"), true, `${depth} carries no fragment body`);
      assert.equal(r.fullDocumentsLoaded, false, `${depth} does not load full docs`);
    } else {
      const frag = t.fragments.find((f) => f.fragmentId === R06_FRAGMENT);
      assert.ok(frag?.content?.includes("收件 8 件") && frag.content.includes("起点前历史"), `${depth} fragment body loaded`);
      assert.ok((t.sourceExcerpts ?? []).some((s) => s.sourceId === R06_SOURCE && s.text.includes("互相覆盖")), `${depth} includes R06 practice excerpt`);
    }
    if (depth === "full") {
      assert.equal(r.fullDocumentsLoaded, true, "full depth loads documents");
      assert.ok(r.fullText?.some((s) => s.sourceId === R06_SOURCE && s.revision === R06_REVISION), "full depth loads R06 source");
      assert.ok(r.sources.some((s) => s.sourceId === "sfde-handbook-v2" && s.revision === "V2.0定稿"), "full depth links handbook");
    }
  }
  const byTopicId = lookup("", "topic", R06_TOPIC);
  assert.equal(byTopicId.matchedTopics[0].topicId, R06_TOPIC, "lookup by topicId works (S04 can reference by ID)");

  const oldCases: Array<[string, string]> = [
    ["缺月", "topic-four-stores"],
    ["净增是谁", "topic-net-individuals"],
    ["缺首单", "topic-granularity-gap"],
    ["待核", "topic-granularity-gap"],
    ["分母切换", "topic-skill-s02"],
    ["订单两行看起来一样，要删掉吗", "topic-r04-continuation"],
    ["补包和月包重叠", "topic-r04-continuation"],
    ["E01 缺片 权威事实 严格键", "topic-r04-continuation"],
    ["最小建设范围 零建设", "topic-r03-scope-and-formalization"],
    ["分店人数能加成地区人数吗 归店时点 过滤顺序", "topic-r03-scope-and-formalization"],
    ["用户需求与验收 口径 对象消歧", "topic-requirements"],
    ["交接脚本", "topic-handoff"],
    ["企业口径", "topic-external-authority"],
    ["企业正式规则", "topic-external-authority"],
    ["权限撤回后恢复", "topic-r08-delivery-handoff"],
    ["工具改名了", "topic-r02-discovery"],
    ["两个入口消费同一受控返回，初值同值怎么办", "topic-r07-compute-reuse"],
    ["领域资产", "topic-asset-granularity"],
    ["代码跟制度不同怎么办", "topic-r05-knowledge"],
    ["制度没写退货展示列怎么处理", "topic-r05-knowledge"],
    ["刚满24个月归哪一档", "topic-r05-knowledge"],
    ["待核的人算不算分母", "topic-r05-knowledge"],
  ];
  for (const [q, expected] of oldCases) {
    const r = lookup(q, "topic");
    assert.equal(r.matched, true, `old query matched: ${q}`);
    assert.equal(r.matchedTopics[0].topicId, expected, `old query ${q} keeps first choice`);
  }
  const r05 = lookup("代码跟制度不同怎么办", "topic").matchedTopics[0];
  assert.equal(r05.fragments.some((f) => f.fragmentId === R06_FRAGMENT), false, "R06 fragment does not attach to R05");

  const dir = makeTempDir("b03-2d-old-alias-");
  try {
    const without = join(dir, "references");
    cpSync(refsRoot, without, { recursive: true });
    const topicsJson = readJson(join(without, "navigation/topics.json"));
    const oldTopics = topicsJson.topics.filter((t: Row) => t.topicId !== R06_TOPIC);
    topicsJson.topics = oldTopics;
    writeFileSync(join(without, "navigation/topics.json"), JSON.stringify(topicsJson, null, 2));
    const compared: string[] = [];
    for (const topic of oldTopics) {
      for (const alias of topic.aliases) {
        const withNew = lookupReference({ refsRoot, query: alias, depth: "meta" }).matchedTopics.map((m) => m.topicId);
        const withoutNew = lookupReference({ refsRoot: without, query: alias, depth: "meta" }).matchedTopics.map((m) => m.topicId);
        assert.ok(withNew.includes(topic.topicId), `alias "${alias}" still finds its own topic ${topic.topicId}`);
        assert.deepEqual(withNew, withoutNew, `old alias "${alias}" (${topic.topicId}) keeps its full match list`);
        compared.push(`${topic.topicId}\u0000${alias}`);
      }
    }
    assert.equal(new Set(compared).size, compared.length, "no duplicate (topic, alias) pairs");
    const expectedPairs = oldTopics.flatMap((t: Row) => t.aliases.map((a: string) => `${t.topicId}\u0000${a}`)).sort();
    assert.deepEqual([...compared].sort(), expectedPairs, "every old alias compared once, none skipped");
    assert.ok(compared.length > 0, "old aliases exist (non-vacuous)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2D 离开源码目录：复制包的 reference-cli list/lookup 可发现并按 topicId 加载 R06，缺失专题返回 TOPIC_NOT_FOUND", () => {
  const copiedRoot = makeTempDir("b03-2d-outside-");
  const pkgCopy = join(copiedRoot, "plugin", "sfde-assistant");
  cpSync(pkgRoot, pkgCopy, { recursive: true });
  const outsideCwd = makeTempDir("b03-2d-cwd-");
  try {
    const entry = join(pkgCopy, "tools/reference-cli.mjs");
    const list = runSfdeRaw(entry, ["list", "--json"], { cwd: outsideCwd });
    assert.equal(list.exitCode, 0);
    assert.equal(list.parsed.ok, true);
    assert.ok(list.parsed.topics.some((t: Row) => t.topicId === R06_TOPIC), "list includes R06 topic outside source tree");

    const hit = runSfdeRaw(entry, ["lookup", "--query", "两个合法结果为什么互相覆盖", "--depth", "topic", "--json"], { cwd: outsideCwd });
    assert.equal(hit.exitCode, 0);
    assert.equal(hit.parsed.ok, true);
    assert.equal(hit.parsed.matchedTopics[0].topicId, R06_TOPIC);
    assert.ok(hit.parsed.matchedTopics[0].fragments.some((f: Row) => f.fragmentId === R06_FRAGMENT && f.content.includes("互相覆盖")), "package-outside fragment loaded");
    assert.equal(hit.parsed.sources.find((s: Row) => s.sourceId === R06_SOURCE)?.revision, R06_REVISION);

    const byId = runSfdeRaw(entry, ["lookup", "--topic", R06_TOPIC, "--depth", "meta", "--json"], { cwd: outsideCwd });
    assert.equal(byId.exitCode, 0);
    assert.equal(byId.parsed.matchedTopics[0].topicId, R06_TOPIC);

    const miss = runSfdeRaw(entry, ["lookup", "--topic", "topic-r06-not-exist", "--depth", "meta", "--json"], { cwd: outsideCwd });
    assert.equal(miss.exitCode, 3);
    assert.equal(miss.parsed.ok, false);
    assert.equal(miss.parsed.issues[0].code, "TOPIC_NOT_FOUND");
  } finally {
    rmSync(copiedRoot, { recursive: true, force: true });
    rmSync(outsideCwd, { recursive: true, force: true });
  }
});

test("2D 修订漂移、片段损坏、断链、坏锚点与污染分别被拦截，逐项恢复后通过", () => {
  const tmp = copyPackage("b03-2d-recovery-");
  try {
    const srcPath = join(tmp, "references/sources/sfde-b03-r06-v1.md");
    const fragPath = join(tmp, "references/fragments/r06-ontology-identity.md");
    const topicsPath = join(tmp, "references/navigation/topics.json");
    const srcOriginal = readFileSync(srcPath, "utf8");
    const fragOriginal = readFileSync(fragPath, "utf8");
    const topicsOriginal = readFileSync(topicsPath, "utf8");
    const baseline = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(baseline.ok, true, `baseline validation: ${JSON.stringify(baseline.errors)}`);

    writeFileSync(srcPath, srcOriginal.replace(`修订 \`${R06_REVISION}\``, "修订 `B03-R06-2099.99`"));
    let res = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === "PRACTICE_REVISION_MISMATCH" && e.scope === R06_SOURCE), "PRACTICE_REVISION_MISMATCH raised");
    writeFileSync(srcPath, srcOriginal);
    assert.equal(validateReferences({ packageRoot: tmp, authoritativeSources }).ok, true, "recovers after restoring source");

    writeFileSync(fragPath, fragOriginal.replace(`修订 \`${R06_REVISION}\``, "修订 `B03-R06-2099.99`"));
    res = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === "FRAGMENT_REVISION_MISMATCH" && e.scope === R06_FRAGMENT), "FRAGMENT_REVISION_MISMATCH raised");
    assert.ok(res.errors.some((e) => e.code === "STALE_INDEX" && e.scope === R06_FRAGMENT), "STALE_INDEX content hash raised");
    writeFileSync(fragPath, fragOriginal);
    assert.equal(validateReferences({ packageRoot: tmp, authoritativeSources }).ok, true, "recovers after restoring fragment");

    writeFileSync(fragPath, `${fragOriginal}\n[断链](missing-r06-fragment.md)\n`);
    res = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === "BROKEN_INTERNAL_LINK" && e.scope === "references/fragments/r06-ontology-identity.md"), "BROKEN_INTERNAL_LINK raised");
    writeFileSync(fragPath, fragOriginal);
    assert.equal(validateReferences({ packageRoot: tmp, authoritativeSources }).ok, true, "recovers after link restore");

    rmSync(fragPath);
    res = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === "FRAGMENT_MISSING" && e.scope === R06_FRAGMENT), "FRAGMENT_MISSING raised");
    writeFileSync(fragPath, fragOriginal);
    assert.equal(validateReferences({ packageRoot: tmp, authoritativeSources }).ok, true, "recovers after fragment restore");

    const tJson = JSON.parse(topicsOriginal);
    tJson.topics.find((t: Row) => t.topicId === R06_TOPIC).primarySource.anchor = "r06-does-not-exist";
    writeFileSync(topicsPath, JSON.stringify(tJson, null, 2));
    res = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === "BROKEN_ANCHOR" && e.scope.includes(R06_TOPIC)), "BROKEN_ANCHOR raised");
    writeFileSync(topicsPath, topicsOriginal);
    assert.equal(validateReferences({ packageRoot: tmp, authoritativeSources }).ok, true, "recovers after topic restore");

    const marker = "PRIVATE_REVIEW_ANSWER_MARKER_SYNTH_R06";
    writeFileSync(srcPath, `${srcOriginal}\n${marker}\n`);
    const polluted = checkPackage(tmp, { repoRoot, extraForbiddenMarkers: [marker] });
    assert.equal(polluted.ok, false);
    assert.ok(polluted.errors.some((e: Row) => e.code === "POLLUTION_PRIVATE_MARKER"));
    writeFileSync(srcPath, srcOriginal);
    assert.equal(checkPackage(tmp, { repoRoot, extraForbiddenMarkers: [marker] }).ok, true, "package check recovers");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("2D 实践页引用坏定稿锚点时构建即失败，修正锚点后构建成功", () => {
  const original = readFileSync(join(repoRoot, "references/practice/r06-ontology-identity.md"), "utf8");
  const bad = original.replace("#granularity)", "#granularity-not-exist)");
  assert.notEqual(bad, original, "anchor pattern replaced");
  const badDir = makeTempDir("b03-2d-badlink-");
  const badFile = join(badDir, "r06-ontology-identity.md");
  writeFileSync(badFile, bad);
  try {
    assert.throws(
      () => buildReferences({ repoRoot, practiceDocs: { [R06_SOURCE]: badFile }, outDir: join(makeTempDir("b03-2d-badlink-out-"), "references") }),
      /PRACTICE_LINK_ANCHOR_MISSING.*granularity-not-exist/,
    );
    const goodOut = join(makeTempDir("b03-2d-goodlink-out-"), "references");
    assert.doesNotThrow(() => buildReferences({ repoRoot, practiceDocs: { [R06_SOURCE]: join(repoRoot, "references/practice/r06-ontology-identity.md") }, outDir: goodOut }));
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }
});

test("2D S04 单一入口：D 方向按包内 topic-r06-ontology 条件引导，不写死交付状态，不引用实践页路径，包外 lookup 可用", () => {
  const skillPath = join(pkgRoot, "skills/sfde-assets/SKILL.md");
  const s04 = readFileSync(skillPath, "utf8");
  const valid = validateSkillsInPaths([skillPath], {
    existingNames: new Set(["sfde", "sfde-requirements", "sfde-workspace", "sfde-discovery", "sfde-dev-test"]),
    packageRoot: pkgRoot,
  });
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
  assert.equal(valid.results[0].sectionsFound.length, 10);
  for (const required of [
    "D 本体工程",
    "D 方向（08D）按本包是否存在 `topic-r06-ontology`",
    "topic-r06-ontology",
    "本体工程缺口",
    "先问机器必须发现什么错误",
    "同一身份互斥归属拒绝",
    "不信自报标记",
    "同名不等于兼容",
    "结构通过不替代计算与消费验收",
    "TOPIC_NOT_FOUND",
    "修订 `B03-R06-2027.01`",
    "topic-r05-knowledge",
    "知识工程缺口",
  ]) {
    assert.ok(s04.includes(required), `S04 contains: ${required}`);
  }
  for (const forbidden of ["/Users/", "08B 已交付", "08C 已交付", "08D 已交付", "S05 已交付", "S05 尚未交付", "references/practice/r05", "references/practice/r06", "factVersion", "E03", "模拟产品", "D 方向（08D）仍未交付"]) {
    assert.equal(s04.includes(forbidden), false, `S04 must not contain: ${forbidden}`);
  }
  const res = runSfdeRaw(join(pkgRoot, "tools/reference-cli.mjs"), ["lookup", "--topic", R06_TOPIC, "--depth", "topic", "--json"], { cwd: makeTempDir("b03-2d-s04-lookup-") });
  assert.equal(res.exitCode, 0, "S04 指向的 D 专题在包内实际可加载");
  assert.equal(res.parsed.ok, true);
  assert.ok(res.parsed.matchedTopics.some((t: any) => t.topicId === R06_TOPIC));
});

test("2D 场景 C 专用字段、日期与验收材料不入包；行为观察登记 T06/T07 映射 M17～M20 且均为 NOT_PROVED", () => {
  const textFiles: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, name.name);
      if (name.isDirectory()) walk(full);
      else if (/\.(md|json|mjs|ts|txt)$/.test(name.name)) textFiles.push(full);
    }
  };
  walk(refsRoot);
  walk(join(pkgRoot, "skills"));
  assert.ok(textFiles.length > 0, "scanned package reference and skill files (non-vacuous)");
  const forbidden = ["amountMinor", "returnBasis", "netBasis", "originalSaleDate", "ruleVersion", "factVersion", "2026-01-31", "2026-02-01", "tests/b03-2", "semantic-c1", "expected-r1-f1", "r1-confirmed.json"];
  for (const f of textFiles) {
    const content = readFileSync(f, "utf8");
    for (const token of forbidden) {
      assert.equal(content.includes(token), false, `${relative(pkgRoot, f)} must not contain C-specific token ${token}`);
    }
  }

  const rec = readJson(join(repoRoot, "tests/b03-2d/fixtures/b03-2d-behavior-observations.json"));
  assert.equal(rec.task, "SFDE-B03-2D");
  assert.equal(rec.status, "NOT_PROVED");
  assert.deepEqual(rec.hostScope, ["qoder"]);
  assert.equal(rec.synthetic, true);
  assert.equal(rec.cases.length, 2);
  const t06 = rec.cases.find((c: Row) => c.id === "B03-08-T06");
  const t07 = rec.cases.find((c: Row) => c.id === "B03-08-T07");
  assert.equal(t06.requirement, "B03-08-R06");
  assert.equal(t06.ac, "B03-08-AC06");
  assert.deepEqual(t06.methods, ["M17", "M18"]);
  assert.equal(t07.requirement, "B03-08-R07");
  assert.equal(t07.ac, "B03-08-AC07");
  assert.deepEqual(t07.methods, ["M19", "M20"]);
  for (const c of [t06, t07]) {
    assert.equal(c.topicId, R06_TOPIC);
    assert.equal(c.status, "NOT_PROVED");
    assert.equal(c.synthetic, true);
    assert.ok(c.observationPoints.length >= 7);
    assert.ok(c.expectedEvidence.length >= 3);
  }
});
