// B03-2C (08C) · R05 实践来源、片段、专题与包内加载/故障恢复验证。
// 集合与修订期望均来自独立仓库声明（DOCS、PRACTICE_SOURCES、repo 索引），不写开放总数，
// 因此 08B 的 R04 就地修订与 09B-1 的 R07 就地修订组合进来时保持兼容。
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
import { makeTempDir, readJson, repoRoot, runSfdeRaw } from "../helpers/util.ts";
import { ensureMinimalPackage } from "./ensure-package.ts";

const pkgRoot = ensureMinimalPackage();
const refsRoot = join(pkgRoot, "references");
const R05_SOURCE = "sfde-b03-r05-v1";
const R05_REVISION = "B03-R05-2027.01";
const R05_TOPIC = "topic-r05-knowledge";
const R05_FRAGMENT = "frag-r05-knowledge-units";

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

test("2C 集合断言自检：遗漏、多余、重复、大小写差异均被拦截", () => {
  assert.doesNotThrow(() => assertExactIds(["a", "b"], ["b", "a"], "same set"));
  assert.throws(() => assertExactIds(["a"], ["a", "b"], "missing"));
  assert.throws(() => assertExactIds(["a", "b"], ["a"], "extra"));
  assert.throws(() => assertExactIds(["a", "a"], ["a", "b"], "duplicate"));
  assert.throws(() => assertExactIds(["A"], ["a"], "case"));
});

test("2C R05 注册、锚点、链接、片段与专题一致，旧稳定条目保留，检包通过（期望由声明推导）", () => {
  assert.equal(PRACTICE_SOURCES.filter((s: any) => s.sourceId === R05_SOURCE).length, 1, "R05 declared once in PRACTICE_SOURCES");
  assert.equal(repoTopics.topics.filter((t: Row) => t.topicId === R05_TOPIC).length, 1, "R05 topic unique");
  assert.equal(repoFrags.fragments.filter((f: Row) => f.fragmentId === R05_FRAGMENT).length, 1, "R05 fragment unique");

  const sources = readJson(join(refsRoot, "sources/manifest.json")).sources as Row[];
  assertExactIds(sources.map((s) => s.sourceId), DECLARED_SOURCES.map((s) => s.sourceId), "distributed source ids");
  const topics = readJson(join(refsRoot, "navigation/topics.json")).topics as Row[];
  assertExactIds(topics.map((t) => t.topicId), repoTopics.topics.map((t: Row) => t.topicId), "distributed topic ids");
  const fragments = readJson(join(refsRoot, "fragments/manifest.json")).fragments as Row[];
  assertExactIds(fragments.map((f) => f.fragmentId), repoFrags.fragments.map((f: Row) => f.fragmentId), "distributed fragment ids");

  // Append-only policy: R05 entries sit after all baseline entries (later legal increments may follow).
  const tIdx = repoTopics.topics.findIndex((t: Row) => t.topicId === R05_TOPIC);
  assert.ok(tIdx > repoTopics.topics.findIndex((t: Row) => t.topicId === "topic-e03-reuse-consumption"), "R05 topic appended after baseline topics");
  const fIdx = repoFrags.fragments.findIndex((f: Row) => f.fragmentId === R05_FRAGMENT);
  assert.ok(fIdx > repoFrags.fragments.findIndex((f: Row) => f.fragmentId === "frag-r07-two-ends-one-return"), "R05 fragment appended after baseline fragments");
  const sIdx = PRACTICE_SOURCES.findIndex((s: any) => s.sourceId === R05_SOURCE);
  assert.ok(sIdx > PRACTICE_SOURCES.findIndex((s: any) => s.sourceId === "sfde-b03-r07-v1"), "R05 source appended after baseline practice sources");

  const r05 = sources.find((s) => s.sourceId === R05_SOURCE);
  assert.ok(r05, "R05 source registered in distributed manifest");
  assert.equal(r05.kind, "practice-synthesis");
  assert.equal(r05.revision, R05_REVISION);
  assert.equal(r05.originalPath, "references/practice/r05-knowledge-units.md");
  assert.equal(r05.distributedPath, "sources/sfde-b03-r05-v1.md");
  assert.equal(r05.originalSha256, sha256File(join(repoRoot, r05.originalPath)), "R05 original digest matches repo page");
  assert.equal(r05.distributedSha256, sha256File(join(refsRoot, r05.distributedPath)), "R05 distributed digest matches");
  for (const a of ["r05-overview", "r05-extract-four-sources", "r05-boundary-object", "r05-knowledge-unit", "r05-pending-denominator", "r05-cross-day-and-layout", "r05-local-variant", "r05-handoff", "r05-stop", "r05-enterprise-boundary"]) {
    assert.ok(r05.anchorIds.includes(a), `R05 has anchor ${a}`);
  }
  const page = readFileSync(join(refsRoot, r05.distributedPath), "utf8");
  assert.ok(page.includes(`修订 \`${R05_REVISION}\``) && page.includes("实践归纳") && page.includes("合成教学示例"), "R05 header declares revision and practice-synthesis nature");
  for (const link of ["](sfde-handbook-v2.md#s04)", "](sfde-handbook-v2.md#granularity)", "](sfde-handbook-v2.md#s08)", "](fde-methodology-v2.md#part-3)"]) {
    assert.ok(page.includes(link), `R05 links authoritative ${link}`);
  }
  assert.equal(r05.linkTransform.rewrittenInternalLinks >= 4, true, "R05 internal links rewritten to packaged docs");

  const frag = fragments.find((f) => f.fragmentId === R05_FRAGMENT);
  assert.ok(frag, "R05 fragment registered");
  assert.equal(frag.sourceId, R05_SOURCE);
  assert.equal(frag.revision, R05_REVISION);
  assert.equal(frag.originalAnchor, "r05-knowledge-unit");
  assert.equal(frag.anchor, "r05-knowledge-units");
  assert.equal(frag.teachingScope, "synthetic-teaching");
  assert.equal(frag.contentSha256, sha256File(join(refsRoot, "fragments", frag.file)), "R05 fragment content digest matches");
  assert.equal(frag.sourceSha256, r05.distributedSha256, "R05 fragment pins source digest");
  const fragText = readFileSync(join(refsRoot, "fragments", frag.file), "utf8");
  assert.ok(fragText.includes(`修订 \`${R05_REVISION}\``) && fragText.includes("合成教学示例"), "fragment declares revision and teaching scope");
  assert.ok(fragText.split("\n").length <= 40, "fragment stays a short on-demand excerpt");

  const topic = topics.find((t) => t.topicId === R05_TOPIC);
  assert.ok(topic, "R05 topic registered");
  assert.equal(topic.skillRef, "S04", "R05 is associated with S04");
  assert.equal(topic.primarySource.sourceId, R05_SOURCE);
  assert.equal(topic.primarySource.revision, R05_REVISION);
  assert.equal(topic.primarySource.file, "sources/sfde-b03-r05-v1.md");
  assert.ok(topic.sections.some((s: Row) => s.sourceId === "sfde-handbook-v2" && s.anchor === "s04" && s.revision === "V2.0定稿"));
  assert.ok(topic.sections.some((s: Row) => s.sourceId === "sfde-handbook-v2" && s.anchor === "granularity"));
  assert.ok(topic.sections.some((s: Row) => s.sourceId === "fde-methodology-v2" && s.anchor === "part-3"));
  assert.deepEqual(topic.fragmentIds, [R05_FRAGMENT]);
  assert.equal(topic.teachingScope, "mixed");
  assert.equal(topic.externalAuthorityRequired, false);
  assert.ok(topic.applicability.includes("裁决") && topic.applicability.includes("分母") && topic.applicability.includes("显示约定"), "applicability covers core judgements");
  assert.ok(Array.isArray(topic.excludes) && topic.excludes.some((e: string) => e.includes("原端核实")), "excludes point enterprise values back to origin");

  for (const [sourceId, revision] of [
    ["fde-methodology-v2", "V2.0定稿"],
    ["sfde-handbook-v2", "V2.0定稿"],
  ] as const) {
    const s = sources.find((x) => x.sourceId === sourceId);
    assert.ok(s && s.revision === revision, `${sourceId} keeps ${revision}`);
  }

  assert.ok(allow.files.some((f: Row) => f.source === "references/fragments/r05-knowledge-units.md" && f.kind === "static-copy"), "R05 fragment allowlisted");
  assert.ok(
    allow.generated.some((g: Row) => g.target === "references/sources/sfde-b03-r05-v1.md" && g.source === "references/practice/r05-knowledge-units.md" && g.kind === "generated-practice-source"),
    "R05 source allowlisted as generated practice source",
  );
  assert.equal(JSON.stringify(allow).includes("tests/b03-2c"), false, "test materials never in allowlist");
  const report = checkPackage(pkgRoot, { repoRoot });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.references.stats.sources, DECLARED_SOURCES.length, "stats.sources equals declared source list");
  assert.equal(report.references.stats.topics, repoTopics.topics.length, "stats.topics equals repo topic list");
  assert.equal(report.references.stats.fragments, repoFrags.fragments.length, "stats.fragments equals repo fragment list");
  const expectedSkills = allow.files.filter((f: Row) => /^skills\/[^/]+\/SKILL\.md$/.test(f.source) && f.profiles.includes(buildProfile)).map((f: Row) => f.source);
  assert.equal(report.skills.count, expectedSkills.length, "skills.count equals allowlisted skills for profile");
});

test("2C R05 正文覆盖 M13～M16、P04 核心方法", () => {
  const page = readFileSync(join(refsRoot, "sources/sfde-b03-r05-v1.md"), "utf8");
  for (const required of [
    "旧程序、报表公式", "制度、口径文档", "业务说明、访谈", "实际操作、旧表样例",
    "已观察行为", "业务定义", "推测", "现行裁决",
    "刚满 24 个月", "23、24、25", "是否追溯",
    "确认来源 3 人、待核 1 人", "分母是 4", "模板不允许出现",
    "周日签收、周一验收", "退货展示列将每条退货先取绝对值再求和", "无退货行留空", "真实零为 0",
    "事实版本与规则版本各自独立演进", "不能拿旧版结论给新版背书",
    "企业专属裁决", "可共享的是方法", "失效的一例", "去企业化",
  ]) {
    assert.ok(page.includes(required), `R05 page covers: ${required}`);
  }
});

test("2C 新问法落到 topic-r05-knowledge 并四层展开，旧问法不被挤掉，旧别名匹配序列零扰动", () => {
  const newQueries = [
    "隐性规则", "隐性知识", "知识单元", "口径裁决", "谁有权裁决", "生效期", "生效版本", "24个月边界", "分档边界",
    "分母未核", "分母不能缩", "版式变化", "显示约定", "留空还是0", "跨日争议", "签收日还是验收日", "代码跟制度不同",
    "程序与制度不一致", "旧表公式", "现行裁决", "正反例", "反例联动", "知识变更影响", "可共享方法", "失效反例",
    "去企业化", "怎么算新客", "旧表和说明不同", "二次扣减", "退货展示", "原销售日", "真实零", "周日至周六",
    "代码跟制度不同怎么办", "制度没写退货展示列怎么处理", "刚满24个月归哪一档", "待核的人算不算分母", "分母能缩小吗", "满24个月算前档还是后档",
  ];
  for (const q of newQueries) {
    const r = lookup(q, "meta");
    assert.equal(r.matched, true, `${q} matched`);
    assert.equal(r.matchedTopics[0].topicId, R05_TOPIC, `${q} -> ${R05_TOPIC}`);
  }
  for (const depth of ["meta", "core", "topic", "full"] as const) {
    const r = lookup("代码跟制度不同怎么办", depth);
    assert.equal(r.matchedTopics[0].topicId, R05_TOPIC, `${depth} first hit R05`);
    const t = r.matchedTopics[0];
    assert.equal(t.fragments.some((f) => f.fragmentId === R05_FRAGMENT), true, `${depth} attaches R05 fragment`);
    if (depth === "meta" || depth === "core") {
      assert.equal(t.fragments.every((f) => typeof f.content !== "string"), true, `${depth} carries no fragment body`);
      assert.equal(r.fullDocumentsLoaded, false, `${depth} does not load full docs`);
    } else {
      const frag = t.fragments.find((f) => f.fragmentId === R05_FRAGMENT);
      assert.ok(frag?.content?.includes("刚满 24 个月") && frag.content.includes("分母是 4"), `${depth} fragment body loaded`);
      assert.ok((t.sourceExcerpts ?? []).some((s) => s.sourceId === R05_SOURCE && s.text.includes("可独立消费")), `${depth} includes R05 practice excerpt`);
    }
    if (depth === "full") {
      assert.equal(r.fullDocumentsLoaded, true, "full depth loads documents");
      assert.ok(r.fullText?.some((s) => s.sourceId === R05_SOURCE && s.revision === R05_REVISION), "full depth loads R05 source");
      assert.ok(r.sources.some((s) => s.sourceId === "sfde-handbook-v2" && s.revision === "V2.0定稿"), "full depth links handbook");
    }
  }
  const byTopicId = lookup("", "topic", R05_TOPIC);
  assert.equal(byTopicId.matchedTopics[0].topicId, R05_TOPIC, "lookup by topicId works (S04 can reference by ID)");

  const oldCases: Array<[string, string]> = [
    ["缺月", "topic-four-stores"],
    ["净增是谁", "topic-net-individuals"],
    ["缺首单", "topic-granularity-gap"],
    ["待核", "topic-granularity-gap"],
    ["分母切换", "topic-skill-s02"],
    ["订单两行看起来一样，要删掉吗", "topic-r04-continuation"],
    ["补包和月包重叠", "topic-r04-continuation"],
    ["最小建设范围 零建设", "topic-r03-scope-and-formalization"],
    ["用户需求与验收 口径 对象消歧", "topic-requirements"],
    ["交接脚本", "topic-handoff"],
    ["企业口径", "topic-external-authority"],
    ["企业正式规则", "topic-external-authority"],
    ["权限撤回后恢复", "topic-r08-delivery-handoff"],
    ["工具改名了", "topic-r02-discovery"],
    ["两个入口消费同一受控返回，初值同值怎么办", "topic-r07-compute-reuse"],
    ["领域资产", "topic-asset-granularity"],
  ];
  for (const [q, expected] of oldCases) {
    const r = lookup(q, "topic");
    assert.equal(r.matched, true, `old query matched: ${q}`);
    assert.equal(r.matchedTopics[0].topicId, expected, `old query ${q} keeps first choice`);
  }
  const r04 = lookup("补包和月包重叠", "topic").matchedTopics[0];
  assert.equal(r04.fragments.some((f) => f.fragmentId === R05_FRAGMENT), false, "R05 fragment does not attach to R04");

  const dir = makeTempDir("b03-2c-old-alias-");
  try {
    const without = join(dir, "references");
    cpSync(refsRoot, without, { recursive: true });
    const topicsJson = readJson(join(without, "navigation/topics.json"));
    const oldTopics = topicsJson.topics.filter((t: Row) => t.topicId !== R05_TOPIC);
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

test("2C 离开源码目录：复制包的 reference-cli list/lookup 可发现并按 topicId 加载 R05", () => {
  const copiedRoot = makeTempDir("b03-2c-outside-");
  const pkgCopy = join(copiedRoot, "plugin", "sfde-assistant");
  cpSync(pkgRoot, pkgCopy, { recursive: true });
  const outsideCwd = makeTempDir("b03-2c-cwd-");
  try {
    const entry = join(pkgCopy, "tools/reference-cli.mjs");
    const list = runSfdeRaw(entry, ["list", "--json"], { cwd: outsideCwd });
    assert.equal(list.exitCode, 0);
    assert.equal(list.parsed.ok, true);
    assert.ok(list.parsed.topics.some((t: Row) => t.topicId === R05_TOPIC), "list includes R05 topic outside source tree");

    const hit = runSfdeRaw(entry, ["lookup", "--query", "代码跟制度不同怎么办", "--depth", "topic", "--json"], { cwd: outsideCwd });
    assert.equal(hit.exitCode, 0);
    assert.equal(hit.parsed.ok, true);
    assert.equal(hit.parsed.matchedTopics[0].topicId, R05_TOPIC);
    assert.ok(hit.parsed.matchedTopics[0].fragments.some((f: Row) => f.fragmentId === R05_FRAGMENT && f.content.includes("知识单元")), "package-outside fragment loaded");
    assert.equal(hit.parsed.sources.find((s: Row) => s.sourceId === R05_SOURCE)?.revision, R05_REVISION);

    const byId = runSfdeRaw(entry, ["lookup", "--topic", R05_TOPIC, "--depth", "meta", "--json"], { cwd: outsideCwd });
    assert.equal(byId.exitCode, 0);
    assert.equal(byId.parsed.matchedTopics[0].topicId, R05_TOPIC);

    const miss = runSfdeRaw(entry, ["lookup", "--topic", "topic-r05-not-exist", "--depth", "meta", "--json"], { cwd: outsideCwd });
    assert.equal(miss.exitCode, 3);
    assert.equal(miss.parsed.ok, false);
    assert.equal(miss.parsed.issues[0].code, "TOPIC_NOT_FOUND");
  } finally {
    rmSync(copiedRoot, { recursive: true, force: true });
    rmSync(outsideCwd, { recursive: true, force: true });
  }
});

test("2C 修订漂移、片段损坏、断链、坏锚点与污染分别被拦截，逐项恢复后通过", () => {
  const tmp = copyPackage("b03-2c-recovery-");
  try {
    const srcPath = join(tmp, "references/sources/sfde-b03-r05-v1.md");
    const fragPath = join(tmp, "references/fragments/r05-knowledge-units.md");
    const topicsPath = join(tmp, "references/navigation/topics.json");
    const srcOriginal = readFileSync(srcPath, "utf8");
    const fragOriginal = readFileSync(fragPath, "utf8");
    const topicsOriginal = readFileSync(topicsPath, "utf8");
    const baseline = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(baseline.ok, true, `baseline validation: ${JSON.stringify(baseline.errors)}`);

    writeFileSync(srcPath, srcOriginal.replace(`修订 \`${R05_REVISION}\``, "修订 `B03-R05-2099.99`"));
    let res = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === "PRACTICE_REVISION_MISMATCH" && e.scope === R05_SOURCE), "PRACTICE_REVISION_MISMATCH raised");
    writeFileSync(srcPath, srcOriginal);
    assert.equal(validateReferences({ packageRoot: tmp, authoritativeSources }).ok, true, "recovers after restoring source");

    writeFileSync(fragPath, fragOriginal.replace(`修订 \`${R05_REVISION}\``, "修订 `B03-R05-2099.99`"));
    res = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === "FRAGMENT_REVISION_MISMATCH" && e.scope === R05_FRAGMENT), "FRAGMENT_REVISION_MISMATCH raised");
    assert.ok(res.errors.some((e) => e.code === "STALE_INDEX" && e.scope === R05_FRAGMENT), "STALE_INDEX content hash raised");
    writeFileSync(fragPath, fragOriginal);
    assert.equal(validateReferences({ packageRoot: tmp, authoritativeSources }).ok, true, "recovers after restoring fragment");

    writeFileSync(fragPath, `${fragOriginal}\n[断链](missing-r05-fragment.md)\n`);
    res = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === "BROKEN_INTERNAL_LINK" && e.scope === "references/fragments/r05-knowledge-units.md"), "BROKEN_INTERNAL_LINK raised");
    writeFileSync(fragPath, fragOriginal);
    assert.equal(validateReferences({ packageRoot: tmp, authoritativeSources }).ok, true, "recovers after link restore");

    rmSync(fragPath);
    res = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === "FRAGMENT_MISSING" && e.scope === R05_FRAGMENT), "FRAGMENT_MISSING raised");
    writeFileSync(fragPath, fragOriginal);
    assert.equal(validateReferences({ packageRoot: tmp, authoritativeSources }).ok, true, "recovers after fragment restore");

    const tJson = JSON.parse(topicsOriginal);
    tJson.topics.find((t: Row) => t.topicId === R05_TOPIC).primarySource.anchor = "r05-does-not-exist";
    writeFileSync(topicsPath, JSON.stringify(tJson, null, 2));
    res = validateReferences({ packageRoot: tmp, authoritativeSources });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === "BROKEN_ANCHOR" && e.scope.includes(R05_TOPIC)), "BROKEN_ANCHOR raised");
    writeFileSync(topicsPath, topicsOriginal);
    assert.equal(validateReferences({ packageRoot: tmp, authoritativeSources }).ok, true, "recovers after topic restore");

    const marker = "PRIVATE_REVIEW_ANSWER_MARKER_SYNTH_R05";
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

test("2C 实践页引用坏定稿锚点时构建即失败，修正锚点后构建成功", () => {
  const original = readFileSync(join(repoRoot, "references/practice/r05-knowledge-units.md"), "utf8");
  const bad = original.replace("#granularity)", "#granularity-not-exist)");
  assert.notEqual(bad, original, "anchor pattern replaced");
  const badDir = makeTempDir("b03-2c-badlink-");
  const badFile = join(badDir, "r05-knowledge-units.md");
  writeFileSync(badFile, bad);
  try {
    assert.throws(
      () => buildReferences({ repoRoot, practiceDocs: { [R05_SOURCE]: badFile }, outDir: join(makeTempDir("b03-2c-badlink-out-"), "references") }),
      /PRACTICE_LINK_ANCHOR_MISSING.*granularity-not-exist/,
    );
    const goodOut = join(makeTempDir("b03-2c-goodlink-out-"), "references");
    assert.doesNotThrow(() => buildReferences({ repoRoot, practiceDocs: { [R05_SOURCE]: join(repoRoot, "references/practice/r05-knowledge-units.md") }, outDir: goodOut }));
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }
});

test("2C 场景 C 专用字段、日期与验收材料不入包（随包资料只用不同可迁移示例）", () => {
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
  const forbidden = ["amountMinor", "returnBasis", "netBasis", "originalSaleDate", "ruleVersion", "factVersion", "2026-01-31", "2026-02-01", "expected-c.json", "tests/b03-2c", "r1-confirmed.json"];
  for (const f of textFiles) {
    const content = readFileSync(f, "utf8");
    for (const token of forbidden) {
      assert.equal(content.includes(token), false, `${relative(pkgRoot, f)} must not contain C-specific token ${token}`);
    }
  }
});

test("2C 行为观察登记：B03-08-T04/T05 映射 M13～M16、P04 与 topic-r05-knowledge，L2/L3 均为 NOT_PROVED", () => {
  const rec = readJson(join(repoRoot, "tests/b03-2c/fixtures/b03-2c-behavior-observations.json"));
  assert.equal(rec.task, "SFDE-B03-2C");
  assert.equal(rec.status, "NOT_PROVED");
  assert.deepEqual(rec.hostScope, ["qoder"]);
  assert.equal(rec.synthetic, true);
  assert.equal(rec.cases.length, 2);
  const t04 = rec.cases.find((c: Row) => c.id === "B03-08-T04");
  const t05 = rec.cases.find((c: Row) => c.id === "B03-08-T05");
  assert.equal(t04.requirement, "B03-08-R04");
  assert.equal(t04.ac, "B03-08-AC04");
  assert.deepEqual(t04.methods, ["M13", "M14"]);
  assert.equal(t05.requirement, "B03-08-R05");
  assert.equal(t05.ac, "B03-08-AC05");
  assert.deepEqual(t05.methods, ["M15", "M16", "P04"]);
  for (const c of [t04, t05]) {
    assert.equal(c.topicId, R05_TOPIC);
    assert.equal(c.status, "NOT_PROVED");
    assert.equal(c.synthetic, true);
    assert.ok(c.observationPoints.length >= 7);
    assert.ok(c.expectedEvidence.length >= 3);
  }
});
