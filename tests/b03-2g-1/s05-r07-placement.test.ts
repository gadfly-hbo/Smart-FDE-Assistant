// B03-2G-1 (09B-1) · S05、R07 就地修订（M22/M23、P02/P03）：建设位置选择、维护者与成本、回退与业务系统责任。
// 核对：编写规范、来源/片段/专题/构建声明修订同步、新问法路由与旧问法保持、漂移/断锚点/污染拦截与恢复、
// C1 验收专用材料不随包分发。开放集合一律从独立声明推导，不固定总数。
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lookupReference } from "../../tools/src/references/lookup.ts";
import { validateReferences } from "../../tools/src/references/validate.ts";
import { validateSkillsInPaths } from "../../tools/src/references/skills.ts";
import { buildReferences, DOCS, PRACTICE_SOURCES } from "../../scripts/lib/references-build.mjs";
import { checkPackage } from "../../scripts/check-package.mjs";
import { makeTempDir, readJson, repoRoot, runSfdeRaw } from "../helpers/util.ts";
import { ensureMinimalPackage } from "../b03-2f/ensure-package.ts";

const pkgRoot = ensureMinimalPackage();
const refsRoot = join(pkgRoot, "references");
const R07 = "sfde-b03-r07-v1";
const OLD_R07_REVISION = "B03-R07-2027.01";
const R07_TOPIC = "topic-r07-compute-reuse";
const E03_TOPIC = "topic-e03-reuse-consumption";
const R07_FRAG = "frag-r07-two-ends-one-return";
const declaredR07 = PRACTICE_SOURCES.find((p: any) => p.sourceId === R07);

function lookup(query: string, depth: "meta" | "core" | "topic" | "full" = "topic") {
  return lookupReference({ refsRoot, query, depth });
}

function copyPackage(prefix: string): string {
  const dir = makeTempDir(prefix);
  cpSync(pkgRoot, dir, { recursive: true });
  return dir;
}

test("B03-2G-1 S05 按用途指导建设位置选择：直接复用/临时解释/适配/扩参/补算/业务系统责任，保留原判断与反例", () => {
  const existing = new Set(["sfde", "sfde-requirements", "sfde-workspace", "sfde-dev-test", "sfde-discovery"]);
  const fromSource = validateSkillsInPaths([join(repoRoot, "skills/sfde-reuse/SKILL.md")], { existingNames: existing, packageRoot: repoRoot });
  assert.equal(fromSource.ok, true, JSON.stringify(fromSource.errors));
  assert.equal(fromSource.results[0].sectionsFound.length, 10, "十章齐全，未新增顶层章节");
  const s05 = readFileSync(join(pkgRoot, "skills/sfde-reuse/SKILL.md"), "utf8");
  for (const needle of [
    "直接复用",
    "临时解释",
    "适配",
    "扩参",
    "确需补算",
    "补算",
    "维护者",
    "成本",
    "回退",
    "业务系统",
    "不代执行",
    "代我执行",
    "接入、更新、纠错与重放",
    "没有接手人只交候选",
    "B03-09-T03",
    "B03-09-T04",
    "SFDE-09-T03",
    "SFDE-09-T04",
    "等价范围",
    "初值同值",
    "迟到旧缓存",
    "调用后弃用",
    "字段升级",
    "comparisonDigest",
    "E03 隔离教学",
    "沿用",
    "需要新增",
    "无法核实",
  ]) {
    assert.ok(s05.includes(needle), `S05 carries ${needle}`);
  }
  for (const bad of ["真实企业连接", "真实产品入口", "S05 已交付", "已接通真实"]) {
    assert.equal(s05.includes(bad), false, `S05 must not claim ${bad}`);
  }
  assert.ok(/SKILL_DIR|插件根/.test(s05) && /当前工作目录|PATH/.test(s05), "S05 keeps relative-path and no-cwd rules");
});

test("B03-2G-1 R07 正文、片段、片段清单、专题与构建声明修订一致；新锚点、链接与旧修订记录在位", () => {
  assert.ok(declaredR07, "R07 declared in PRACTICE_SOURCES");
  const rev = declaredR07.revision;
  assert.notEqual(rev, OLD_R07_REVISION, "09B-1 就地修订后修订号已前移，不复用 09A 修订号");
  assert.match(rev, /^B03-R07-\d{4}\.\d{2}$/);
  assert.equal(PRACTICE_SOURCES.filter((p: any) => p.sourceId === R07).length, 1, "R07 只声明一次");

  const sources = readJson(join(refsRoot, "sources/manifest.json")).sources;
  const src = sources.find((s: any) => s.sourceId === R07);
  assert.equal(src.revision, rev, "来源清单修订与构建声明一致");
  assert.equal(src.originalPath, "references/practice/r07-compute-reuse.md");
  for (const anchor of [
    "r07-equivalence",
    "r07-purpose-placement",
    "r07-owner-cost-fallback",
    "r07-two-ends-one-return",
    "r07-revocation-upgrade",
    "r07-e03-teaching",
    "r07-handoff",
    "r07-stop",
    "r07-enterprise-boundary",
    "r07-revision-history",
  ]) {
    assert.ok(src.anchorIds.includes(anchor), `R07 exposes anchor ${anchor}`);
  }

  const page = readFileSync(join(refsRoot, "sources/sfde-b03-r07-v1.md"), "utf8");
  assert.ok(page.includes(`修订 \`${rev}\``), "practice header declares current revision");
  assert.ok(page.includes("](sfde-handbook-v2.md#s05)"), "practice links handbook #s05 (先复用什么，再写哪段)");
  assert.ok(page.includes("](sfde-handbook-v2.md#s03)"), "practice keeps handbook #s03 link");
  assert.ok(page.includes("](fde-methodology-v2.md#cross-product)"), "practice keeps methodology cross-product link");
  assert.ok(page.includes("](fde-methodology-v2.md#part-4)"), "practice keeps methodology part-4 link");
  assert.ok(page.includes(`\`${OLD_R07_REVISION}\``) && page.includes("历史") && page.includes("当前"), "修订记录保留 2027.01 历史与当前修订");
  for (const needle of ["直接复用", "临时解释", "适配", "扩参", "确需补算", "维护者", "成本", "回退", "业务系统", "不代执行", "为一次解释新建专用工具", "日报再加问答"]) {
    assert.ok(page.includes(needle), `R07 practice carries ${needle}`);
  }

  const fragments = readJson(join(refsRoot, "fragments/manifest.json")).fragments;
  const frag = fragments.find((f: any) => f.fragmentId === R07_FRAG);
  assert.equal(frag.revision, rev, "fragment manifest revision synced");
  assert.equal(frag.sourceId, R07);
  assert.equal(frag.teachingScope, "synthetic-teaching");
  for (const kw of ["按用途选位置", "直接复用", "临时解释", "扩参", "确需补算", "代我执行"]) {
    assert.ok(frag.keywords.includes(kw), `fragment keywords include ${kw}`);
  }
  assert.ok(frag.summary.includes("临时解释") && frag.summary.includes("不代执行"), "fragment summary covers new placement guidance");
  const fragText = readFileSync(join(refsRoot, "fragments/r07-two-ends-one-return.md"), "utf8");
  assert.ok(fragText.includes(`修订 \`${rev}\``), "fragment body declares current revision");
  for (const needle of ["直接复用", "临时解释", "扩参", "确需补算", "不代执行", "comparisonDigest", "不是重做分层"]) {
    assert.ok(fragText.includes(needle), `R07 fragment carries ${needle}`);
  }

  const topics = readJson(join(refsRoot, "navigation/topics.json")).topics;
  for (const topicId of [R07_TOPIC, E03_TOPIC]) {
    const topic = topics.find((t: any) => t.topicId === topicId);
    assert.ok(topic, `${topicId} present`);
    for (const loc of [topic.primarySource, ...topic.sections]) {
      if (loc.sourceId === R07) assert.equal(loc.revision, rev, `${topicId} locator ${loc.anchor} revision synced`);
    }
    assert.ok(topic.fragmentIds.includes(R07_FRAG));
  }
  const r07 = topics.find((t: any) => t.topicId === R07_TOPIC);
  const sectionAnchors = r07.sections.filter((s: any) => s.sourceId === R07).map((s: any) => s.anchor);
  assert.ok(sectionAnchors.includes("r07-purpose-placement") && sectionAnchors.includes("r07-owner-cost-fallback"), "R07 topic points at new anchors");
  assert.ok(r07.sections.some((s: any) => s.sourceId === "sfde-handbook-v2" && s.anchor === "s05"), "R07 topic references handbook #s05");
});

test("B03-2G-1 新问法路由到 R07 并带出建设位置正文；原 R07/E03 与旧专题问法保持首选", () => {
  const newQueries = [
    "按用途选位置",
    "建设位置",
    "直接复用",
    "临时解释",
    "扩参",
    "确需补算",
    "维护者与成本",
    "基线复跑",
    "代我执行",
    "不代执行",
    "业务系统责任",
    "适配还是扩参",
    "只需展示",
    "无现成计算",
    "要求派单",
    "明细和总量不一样",
    "扩展参数",
  ];
  for (const q of newQueries) {
    const r = lookup(q, "meta");
    assert.equal(r.matched, true, `${q} matched`);
    assert.equal(r.matchedTopics[0].topicId, R07_TOPIC, `${q} -> R07`);
  }
  const topic = lookup("按用途选位置与维护者成本，用户要求代我执行怎么办", "topic");
  assert.equal(topic.matchedTopics[0].topicId, R07_TOPIC);
  const text = [
    ...topic.matchedTopics[0].fragments.map((f) => f.content ?? ""),
    ...(topic.matchedTopics[0].sourceExcerpts ?? []).map((s) => s.text),
  ].join("\n");
  for (const needle of ["直接复用", "临时解释", "扩参", "确需补算", "维护者", "回退", "业务系统", "不代执行"]) {
    assert.ok(text.includes(needle), `topic depth carries ${needle}`);
  }

  for (const [q, expected] of [
    ["等价范围", R07_TOPIC],
    ["同一受控返回", R07_TOPIC],
    ["复用证据", R07_TOPIC],
    ["E03 隔离教学", E03_TOPIC],
    ["计算复用", "topic-capability-reuse"],
    ["跨产品消费", "topic-skill-s05"],
    ["缺月", "topic-four-stores"],
    ["补包和月包重叠", "topic-r04-continuation"],
    ["回退", "topic-continuous-correction"],
    ["维护成本", "topic-handoff-experience"],
    ["建设维护成本", "topic-r03-scope-and-formalization"],
  ] as const) {
    const r = lookup(q, "meta");
    assert.equal(r.matchedTopics[0].topicId, expected, `query ${q} keeps expected first topic`);
  }
});

test("B03-2G-1 修订回退到旧版、新锚点缺失、新链接断链与污染均被拦截，恢复后通过", (t) => {
  const copy = copyPackage("sfde-2g1-drift-");
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  const srcPath = join(copy, "references/sources/sfde-b03-r07-v1.md");
  const srcText = readFileSync(srcPath, "utf8");
  writeFileSync(srcPath, srcText.replace(`修订 \`${declaredR07.revision}\``, `修订 \`${OLD_R07_REVISION}\``));
  const drifted = validateReferences({ packageRoot: copy });
  assert.equal(drifted.ok, false, "回到 09A 旧修订被判不一致");
  assert.ok(drifted.errors.some((e) => e.code === "PRACTICE_REVISION_MISMATCH" && e.scope === R07));
  writeFileSync(srcPath, srcText);

  const fragPath = join(copy, "references/fragments/r07-two-ends-one-return.md");
  const fragText = readFileSync(fragPath, "utf8");
  writeFileSync(fragPath, fragText.replace(`修订 \`${declaredR07.revision}\``, `修订 \`${OLD_R07_REVISION}\``));
  const fragDrift = validateReferences({ packageRoot: copy });
  assert.equal(fragDrift.ok, false);
  assert.ok(fragDrift.errors.some((e) => e.code === "FRAGMENT_REVISION_MISMATCH" && e.scope === R07_FRAG));
  writeFileSync(fragPath, fragText);

  writeFileSync(srcPath, srcText.replace('<a id="r07-purpose-placement"></a>', '<a id="r07-purpose-placement-moved"></a>'));
  const brokenAnchor = validateReferences({ packageRoot: copy });
  assert.equal(brokenAnchor.ok, false);
  assert.ok(brokenAnchor.errors.some((e) => e.code === "BROKEN_ANCHOR" && e.scope.includes("r07-purpose-placement")));
  writeFileSync(srcPath, srcText);
  assert.equal(validateReferences({ packageRoot: copy }).ok, true, "恢复后通过");
  assert.equal(checkPackage(copy, { repoRoot }).ok, true, "恢复后整包检查通过");

  const practiceText = readFileSync(join(repoRoot, "references/practice/r07-compute-reuse.md"), "utf8");
  const badPractice = join(makeTempDir("sfde-2g1-badlink-"), "r07-compute-reuse.md");
  const badText = practiceText.replace("#s05)", "#s05-no-such-anchor)");
  assert.notEqual(badText, practiceText);
  writeFileSync(badPractice, badText);
  assert.throws(
    () =>
      buildReferences({
        repoRoot,
        practiceDocs: { [R07]: badPractice },
        outDir: join(makeTempDir("sfde-2g1-badlink-out-"), "references"),
      }),
    /PRACTICE_LINK_ANCHOR_MISSING/,
  );

  const pollutedMarker = "PRIVATE_REVIEW_ANSWER_C1_SAMPLE_LEAK";
  writeFileSync(fragPath, `${fragText}\n${pollutedMarker}\n`);
  const polluted = checkPackage(copy, { repoRoot, extraForbiddenMarkers: [pollutedMarker] });
  assert.equal(polluted.ok, false);
  assert.ok(polluted.errors.some((e) => e.code === "POLLUTION_PRIVATE_MARKER"));
  writeFileSync(fragPath, fragText);
  assert.equal(checkPackage(copy, { repoRoot, extraForbiddenMarkers: [pollutedMarker] }).ok, true, "清除污染标记后恢复");
});

test("B03-2G-1 C1 验收专用材料不随包分发；包外 CLI 能按新问法查到 R07 并通过 S05 编写校验", (t) => {
  const allow = readJson(join(repoRoot, "distribution/allowlist.json"));
  assert.equal(JSON.stringify(allow).includes("tests/b03-2g-1"), false, "测试目录与隔离小样不进入允许清单");
  for (const item of [...(allow.files ?? []), ...(allow.generated ?? [])]) {
    assert.equal(String(item.source).includes("tests/b03-2g-1"), false);
    assert.equal(String(item.target).includes("tests/b03-2g-1"), false);
  }

  const cSpecific = ["2026-01-31", "2026-02-01", "originalSaleDate", "returnBasis", "netBasis", "amountMinor", "factVersion", "ruleVersion", "jia-sale", "18300", "12500"];
  const texts = {
    "S05 SKILL": readFileSync(join(pkgRoot, "skills/sfde-reuse/SKILL.md"), "utf8"),
    "R07 practice": readFileSync(join(refsRoot, "sources/sfde-b03-r07-v1.md"), "utf8"),
    "R07 fragment": readFileSync(join(refsRoot, "fragments/r07-two-ends-one-return.md"), "utf8"),
  };
  for (const [label, text] of Object.entries(texts)) {
    assert.equal(text.includes("C1 约定") || text.includes("batch C1") || text.includes("C1 小样"), false, `${label} 不含 C1 验收标记`);
    for (const marker of cSpecific) assert.equal(text.includes(marker), false, `${label} 不含 C1 专用字段/数值 ${marker}`);
  }

  const root = makeTempDir("sfde-2g1-outside-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkgCopy = join(root, "plugin dir", "sfde-assistant");
  cpSync(pkgRoot, pkgCopy, { recursive: true });
  assert.equal(existsSync(join(pkgCopy, "tests")), false, "包内没有 tests 目录");
  const outsideCwd = makeTempDir("sfde-2g1-cwd-");
  t.after(() => rmSync(outsideCwd, { recursive: true, force: true }));
  const cli = join(pkgCopy, "tools/reference-cli.mjs");
  const res = runSfdeRaw(cli, ["lookup", "--query", "临时解释 扩参 代我执行", "--depth", "topic", "--json"], { cwd: outsideCwd });
  assert.equal(res.exitCode, 0, `lookup exits 0 outside source tree: ${res.stdout.slice(0, 200)}`);
  assert.equal(res.parsed.matchedTopics[0].topicId, R07_TOPIC);
  const content = res.parsed.matchedTopics[0].fragments.map((f: any) => f.content ?? "").join("\n");
  assert.ok(content.includes("临时解释") && content.includes("不代执行"));
  assert.equal(res.parsed.sources.find((s: any) => s.sourceId === R07).revision, declaredR07.revision);

  const skills = runSfdeRaw(
    join(pkgCopy, "tools/skills-check.mjs"),
    ["check", "--path", join(pkgCopy, "skills/sfde-reuse/SKILL.md"), "--existing", "sfde,sfde-requirements,sfde-workspace,sfde-dev-test,sfde-discovery", "--json"],
    { cwd: outsideCwd },
  );
  assert.equal(skills.exitCode, 0, `skills-check passes: ${skills.stdout.slice(0, 200)}`);
  assert.equal(skills.parsed.ok, true);
});
