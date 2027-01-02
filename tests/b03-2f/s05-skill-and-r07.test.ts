// B03-2F · SFDE-09A: S05 skill, R07 practice source/fragment/topic, distribution registration,
// new/old query routing, zero-disturbance of old aliases, revision drift, broken links, pollution
// and recovery. Distribution expectations derive from independent repo-side declarations, never
// from fixed totals or from the built artifact itself.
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
import { ensureMinimalPackage } from "./ensure-package.ts";

const pkgRoot = ensureMinimalPackage();
const refsRoot = join(pkgRoot, "references");
const R07 = "sfde-b03-r07-v1";
// 09B-1（B03-2G-1）就地修订 R07 后同步的新修订；R07 与 E03 原有反例与断言保持不变。
const R07_REVISION = "B03-R07-2027.02";
const R07_TOPIC = "topic-r07-compute-reuse";
const E03_TOPIC = "topic-e03-reuse-consumption";
const R07_FRAG = "frag-r07-two-ends-one-return";

const DECLARED_SOURCES = [
  ...Object.values(DOCS).map((d) => ({ sourceId: d.sourceId, revision: d.revision, kind: d.kind, repoRel: d.repoRel, distName: d.distName })),
  ...PRACTICE_SOURCES.map((p) => ({ sourceId: p.sourceId, revision: p.revision, kind: p.kind, repoRel: p.repoRel, distName: p.distName })),
];

function lookup(query: string, depth: "meta" | "core" | "topic" | "full" = "topic") {
  return lookupReference({ refsRoot, query, depth });
}

function copyPackage(prefix: string): string {
  const dir = makeTempDir(prefix);
  cpSync(pkgRoot, dir, { recursive: true });
  return dir;
}

test("B03-2F S05 sfde-reuse 通过编写规范：名称唯一、十章齐全、关键判断与工具边界在位，不虚称真实接入", () => {
  const existing = new Set(["sfde", "sfde-requirements", "sfde-workspace", "sfde-dev-test", "sfde-discovery"]);
  const fromSource = validateSkillsInPaths([join(repoRoot, "skills/sfde-reuse/SKILL.md")], {
    existingNames: existing,
    packageRoot: repoRoot,
  });
  assert.equal(fromSource.ok, true, JSON.stringify(fromSource.errors));
  assert.equal(fromSource.results[0].name, "sfde-reuse");
  assert.equal(fromSource.results[0].sectionsFound.length, 10);
  const fromPackage = validateSkillsInPaths([join(pkgRoot, "skills/sfde-reuse/SKILL.md")], {
    existingNames: existing,
    packageRoot: pkgRoot,
  });
  assert.equal(fromPackage.ok, true, JSON.stringify(fromPackage.errors));
  const s05 = readFileSync(join(pkgRoot, "skills/sfde-reuse/SKILL.md"), "utf8");
  for (const needle of [
    "等价范围",
    "自然月",
    "90 天",
    "初值同值",
    "迟到旧缓存",
    "调用后弃用",
    "撤回",
    "字段升级",
    "净变化",
    "E03 隔离教学",
    "无法核实",
    "唯一实现",
    "scope",
    "用途",
    "对象",
    "期间",
    "快照",
    "授权指纹",
    "内容摘要",
    "comparisonDigest",
    "不是重做分层",
    "SFDE-09-T03",
    "B03-09-T03",
  ]) {
    assert.ok(s05.includes(needle), `S05 carries ${needle}`);
  }
  for (const bad of ["真实企业连接", "真实产品入口", "S05 已交付", "已接通真实"]) {
    assert.equal(s05.includes(bad), false, `S05 must not claim ${bad}`);
  }
  assert.ok(/SKILL_DIR|插件根/.test(s05), "S05 locates tools relative to the skill/package root");
  assert.ok(/当前工作目录|PATH/.test(s05), "S05 forbids cwd/PATH tool resolution");
  assert.ok(s05.includes("沿用") && s05.includes("需要新增") && s05.includes("无法核实"), "S05 separates reuse/new/unverifiable");
  const practice = readFileSync(join(repoRoot, "references/practice/r07-compute-reuse.md"), "utf8");
  const fragment = readFileSync(join(repoRoot, "references/fragments/r07-two-ends-one-return.md"), "utf8");
  for (const needle of ["当次许可", "scope", "用途", "对象", "期间", "快照", "授权指纹", "内容摘要", "comparisonDigest", "不是重做分层", "SFDE-09-T03", "B03-09-T03"]) {
    assert.ok(practice.includes(needle), `R07 practice carries ${needle}`);
    assert.ok(fragment.includes(needle), `R07 fragment carries ${needle}`);
  }
});

test("B03-2F R07 实践来源、片段与专题按声明注册：修订、锚点、链接、分发与统计均由独立声明推导", () => {
  const sources = readJson(join(refsRoot, "sources/manifest.json")).sources;
  const declared = DECLARED_SOURCES.find((s) => s.sourceId === R07);
  assert.ok(declared, "R07 declared once in PRACTICE_SOURCES");
  assert.equal(PRACTICE_SOURCES.filter((s) => s.sourceId === R07).length, 1, "R07 declared once");
  const src = sources.find((s: any) => s.sourceId === R07);
  assert.ok(src, "R07 present in distributed source manifest");
  assert.equal(src.kind, "practice-synthesis");
  assert.equal(src.revision, R07_REVISION);
  assert.equal(src.originalPath, "references/practice/r07-compute-reuse.md");
  assert.equal(src.distributedPath, "sources/sfde-b03-r07-v1.md");
  assert.ok(src.anchorIds.length > 10, "R07 keeps more than ten stable anchors");
  for (const anchor of [
    "r07-overview",
    "r07-equivalence",
    "r07-natural-month-vs-90",
    "r07-same-batch",
    "r07-unique-implementation",
    "r07-two-ends-one-return",
    "r07-revocation",
    "r07-upgrade",
    "r07-revocation-upgrade",
    "r07-e03-teaching",
    "r07-handoff",
    "r07-stop",
    "r07-enterprise-boundary",
  ]) {
    assert.ok(src.anchorIds.includes(anchor), `R07 exposes anchor ${anchor}`);
  }
  const page = readFileSync(join(refsRoot, "sources/sfde-b03-r07-v1.md"), "utf8");
  assert.ok(page.includes("实践归纳") && page.includes("合成教学示例"), "R07 labeled practice and synthetic teaching");
  assert.ok(page.includes("](sfde-handbook-v2.md#s03)"), "R07 links handbook #s03");
  assert.ok(page.includes("](fde-methodology-v2.md#part-4)"), "R07 links methodology #part-4");
  assert.ok(page.includes("](fde-methodology-v2.md#cross-product)"), "R07 links methodology #cross-product");
  assert.ok(src.linkTransform.rewrittenInternalLinks >= 3, "R07 internal links resolved to package sources");

  const fragments = readJson(join(refsRoot, "fragments/manifest.json")).fragments;
  const frag = fragments.find((f: any) => f.fragmentId === R07_FRAG);
  assert.ok(frag, "R07 fragment present");
  assert.equal(frag.sourceId, R07);
  assert.equal(frag.revision, R07_REVISION);
  assert.equal(frag.originalAnchor, "r07-two-ends-one-return");
  assert.equal(frag.teachingScope, "synthetic-teaching");
  const fragText = readFileSync(join(refsRoot, "fragments/r07-two-ends-one-return.md"), "utf8");
  assert.ok(fragText.includes(`修订 \`${R07_REVISION}\``), "fragment declares the R07 revision");
  assert.ok(fragText.includes("合成教学示例"), "fragment labeled synthetic teaching");

  const topics = readJson(join(refsRoot, "navigation/topics.json"));
  const r07 = topics.topics.find((t: any) => t.topicId === R07_TOPIC);
  assert.ok(r07, "R07 topic present");
  assert.equal(r07.skillRef, "S05");
  assert.equal(r07.primarySource.sourceId, R07);
  assert.equal(r07.primarySource.anchor, "r07-overview");
  assert.ok(r07.fragmentIds.includes(R07_FRAG));
  const e03 = topics.topics.find((t: any) => t.topicId === E03_TOPIC);
  assert.ok(e03, "E03 topic present");
  assert.equal(e03.teachingScope, "synthetic-teaching");
  assert.equal(e03.primarySource.sourceId, R07);
  assert.ok(e03.primarySource.anchor === "r07-e03-teaching");

  const allow = readJson(join(repoRoot, "distribution/allowlist.json"));
  assert.ok(allow.files.some((f: any) => f.source === "skills/sfde-reuse/SKILL.md" && f.spec === "SFDE-09"), "S05 allowlisted");
  assert.ok(allow.files.some((f: any) => f.source === "references/fragments/r07-two-ends-one-return.md"), "R07 fragment allowlisted");
  assert.ok(
    allow.generated.some(
      (g: any) => g.target === "references/sources/sfde-b03-r07-v1.md" && g.source === "references/practice/r07-compute-reuse.md",
    ),
    "R07 generated source allowlisted",
  );
  assert.equal(JSON.stringify(allow).includes("tests/b03-2f"), false, "test stand-ins never ship");
});

test("B03-2F 新问法落到 R07/E03 专题，旧问法保持原专题；旧别名匹配序列零扰动", (t) => {
  for (const q of ["等价范围", "同一受控返回", "两端消费", "上游改了", "迟到旧缓存", "调用后弃用", "撤回无旧值", "字段升级不兼容", "复用证据", "值流"]) {
    const r = lookup(q, "meta");
    assert.equal(r.matched, true, `${q} matched`);
    assert.equal(r.matchedTopics[0].topicId, R07_TOPIC, `${q} -> R07`);
  }
  for (const q of ["E03", "E03 隔离教学", "隔离教学产品", "两个入口同一返回", "故意错误分支", "E03 离线检查"]) {
    const r = lookup(q, "meta");
    assert.equal(r.matched, true, `${q} matched`);
    assert.equal(r.matchedTopics[0].topicId, E03_TOPIC, `${q} -> E03`);
  }
  const topic = lookup("两个入口消费同一受控返回，初值同值怎么办", "topic");
  assert.equal(topic.matchedTopics[0].topicId, R07_TOPIC);
  const text = [
    ...topic.matchedTopics[0].fragments.map((f) => f.content ?? ""),
    ...(topic.matchedTopics[0].sourceExcerpts ?? []).map((s) => s.text),
  ].join("\n");
  for (const needle of ["同一原端返回", "初值同值", "迟到旧缓存", "撤回", "字段升级", "E03 隔离教学"]) {
    assert.ok(text.includes(needle), `topic depth carries ${needle}`);
  }
  const e03Topic = lookup("E03 隔离教学", "topic");
  assert.equal(e03Topic.matchedTopics[0].topicId, E03_TOPIC);
  assert.ok(e03Topic.matchedTopics[0].applicability.includes("不连接真实企业系统"));
  assert.ok(e03Topic.limitations.some((l) => l.includes("合成教学")));

  for (const [q, expected] of [
    ["缺月", "topic-four-stores"],
    ["净增是谁", "topic-net-individuals"],
    ["缺首单", "topic-granularity-gap"],
    ["补包和月包重叠", "topic-r04-continuation"],
    ["工具改名了", "topic-r02-discovery"],
    ["90天", "topic-capability-reuse"],
    ["计算复用", "topic-capability-reuse"],
    ["跨产品消费", "topic-skill-s05"],
    ["企业正式规则", "topic-external-authority"],
    ["交接脚本", "topic-handoff"],
  ] as const) {
    assert.equal(lookup(q, "meta").matchedTopics[0].topicId, expected, `old query ${q} keeps first choice`);
  }

  // Zero-disturbance: every old alias's top-3 match list is identical with and without this task's topics.
  const dir = makeTempDir("sfde-r07-old-alias-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const without = join(dir, "references");
  cpSync(refsRoot, without, { recursive: true });
  const topics = readJson(join(without, "navigation/topics.json"));
  topics.topics = topics.topics.filter((x: any) => x.topicId !== R07_TOPIC && x.topicId !== E03_TOPIC);
  writeFileSync(join(without, "navigation/topics.json"), JSON.stringify(topics, null, 2));
  const repoTopics = readJson(join(repoRoot, "references/navigation/topics.json"));
  const oldTopics = repoTopics.topics.filter((x: any) => x.topicId !== R07_TOPIC && x.topicId !== E03_TOPIC);
  const expectedPairs = oldTopics.flatMap((topic: any) => topic.aliases.map((alias: string) => `${topic.topicId}\u0000${alias}`)).sort();
  const compared: string[] = [];
  for (const topic of readJson(join(refsRoot, "navigation/topics.json")).topics) {
    if (topic.topicId === R07_TOPIC || topic.topicId === E03_TOPIC) continue;
    for (const alias of topic.aliases) {
      const withNew = lookupReference({ refsRoot, query: alias, depth: "meta" }).matchedTopics.map((m) => m.topicId);
      const withoutNew = lookupReference({ refsRoot: without, query: alias, depth: "meta" }).matchedTopics.map((m) => m.topicId);
      assert.ok(withNew.includes(topic.topicId), `alias "${alias}" still finds its own topic ${topic.topicId}`);
      assert.deepEqual(withNew, withoutNew, `old alias "${alias}" (${topic.topicId}) keeps its match list`);
      compared.push(`${topic.topicId}\u0000${alias}`);
    }
  }
  assert.equal(new Set(compared).size, compared.length, "each (topic, alias) pair compared once");
  assert.deepEqual([...compared].sort(), expectedPairs, "every old alias was compared; none skipped, none extra");
});

test("B03-2F 修订漂移、片段断链、实践页坏链接与污染均被拦截，恢复后通过", (t) => {
  const copy = copyPackage("sfde-r07-drift-");
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  const srcPath = join(copy, "references/sources/sfde-b03-r07-v1.md");
  const srcText = readFileSync(srcPath, "utf8");
  const drifted = srcText.replace(`修订 \`${R07_REVISION}\``, "修订 `B03-R07-2099.99`");
  assert.notEqual(drifted, srcText, "distributed source declares R07 revision");
  writeFileSync(srcPath, drifted);
  const badSource = validateReferences({ packageRoot: copy });
  assert.equal(badSource.ok, false);
  assert.ok(badSource.errors.some((e) => e.code === "PRACTICE_REVISION_MISMATCH" && e.scope === R07));
  writeFileSync(srcPath, srcText);
  assert.equal(validateReferences({ packageRoot: copy }).ok, true, "restored source validates");

  const fragPath = join(copy, "references/fragments/r07-two-ends-one-return.md");
  const fragText = readFileSync(fragPath, "utf8");
  const fragDrift = fragText.replace(`修订 \`${R07_REVISION}\``, "修订 `B03-R07-2099.99`");
  assert.notEqual(fragDrift, fragText, "fragment declares R07 revision");
  writeFileSync(fragPath, fragDrift);
  const badFrag = validateReferences({ packageRoot: copy });
  assert.equal(badFrag.ok, false);
  assert.ok(badFrag.errors.some((e) => e.code === "FRAGMENT_REVISION_MISMATCH" && e.scope === R07_FRAG));
  writeFileSync(fragPath, fragText);
  assert.equal(validateReferences({ packageRoot: copy }).ok, true, "restored fragment validates");

  const practiceText = readFileSync(join(repoRoot, "references/practice/r07-compute-reuse.md"), "utf8");
  const badPractice = join(makeTempDir("sfde-r07-badlink-"), "r07-compute-reuse.md");
  const badText = practiceText.replace("#s03)", "#s03-no-such-anchor)");
  assert.notEqual(badText, practiceText, "practice page links handbook #s03");
  writeFileSync(badPractice, badText);
  let thrown = "";
  try {
    buildReferences({
      repoRoot,
      practiceDocs: { "sfde-b03-r07-v1": badPractice },
      outDir: join(makeTempDir("sfde-r07-badlink-out-"), "references"),
    });
  } catch (e) {
    thrown = String((e as Error).message);
  }
  assert.ok(thrown.includes("PRACTICE_LINK_ANCHOR_MISSING") && thrown.includes("#s03-no-such-anchor"), `broken practice anchor blocks build: ${thrown}`);
  const goodPractice = join(makeTempDir("sfde-r07-goodlink-"), "r07-compute-reuse.md");
  writeFileSync(goodPractice, practiceText);
  const goodOut = join(makeTempDir("sfde-r07-goodlink-out-"), "references");
  assert.doesNotThrow(() => buildReferences({ repoRoot, practiceDocs: { "sfde-b03-r07-v1": goodPractice }, outDir: goodOut }));

  const polluted = copyPackage("sfde-r07-pollution-");
  t.after(() => rmSync(polluted, { recursive: true, force: true }));
  const pollutedPath = join(polluted, "references/sources/sfde-b03-r07-v1.md");
  writeFileSync(pollutedPath, `${readFileSync(pollutedPath, "utf8")}\nPRIVATE_REVIEW_ANSWER_MARKER_SYNTH_R07\n`);
  const pollutedCheck = checkPackage(polluted, { repoRoot, extraForbiddenMarkers: ["PRIVATE_REVIEW_ANSWER_MARKER_SYNTH_R07"] });
  assert.equal(pollutedCheck.ok, false);
  assert.ok(pollutedCheck.errors.some((e) => e.code === "POLLUTION_PRIVATE_MARKER"));
  writeFileSync(pollutedPath, srcText);
  assert.equal(
    checkPackage(polluted, { repoRoot, extraForbiddenMarkers: ["PRIVATE_REVIEW_ANSWER_MARKER_SYNTH_R07"] }).ok,
    true,
    "restoring removes the pollution failure",
  );

  const e03pkg = copyPackage("sfde-e03-mislabel-");
  t.after(() => rmSync(e03pkg, { recursive: true, force: true }));
  const readme = join(e03pkg, "resources/examples/e03/README.md");
  const readmeText = readFileSync(readme, "utf8");
  writeFileSync(readme, `${readmeText}\nE03 真实企业连接已接通。\n`);
  const mislabeled = validateReferences({ packageRoot: e03pkg });
  assert.equal(mislabeled.ok, false);
  assert.ok(mislabeled.errors.some((e) => e.code === "E03_MISLABELED_REAL_CONNECTION" || e.code === "E03_UNLABELED_TEACHING"));
  writeFileSync(readme, readmeText);
  assert.equal(validateReferences({ packageRoot: e03pkg }).ok, true, "restoring E03 labels recovers");
});

test("B03-2F 离开源码目录：复制的包仍能查到 R07/E03 与旧专题，S05 包内校验通过", (t) => {
  const root = makeTempDir("sfde-r07-outside-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkgCopy = join(root, "plugin", "sfde-assistant");
  cpSync(pkgRoot, pkgCopy, { recursive: true });
  const outsideCwd = makeTempDir("sfde-r07-cwd-");
  t.after(() => rmSync(outsideCwd, { recursive: true, force: true }));
  const cli = join(pkgCopy, "tools/reference-cli.mjs");
  const res = runSfdeRaw(cli, ["lookup", "--query", "等价范围", "--depth", "topic", "--json"], { cwd: outsideCwd });
  assert.equal(res.exitCode, 0, `package-outside lookup exits 0: ${res.stdout.slice(0, 200)}`);
  assert.equal(res.parsed.matchedTopics[0].topicId, R07_TOPIC, "package-outside routes to R07");
  assert.ok(
    res.parsed.matchedTopics[0].fragments.some((f: any) => f.fragmentId === R07_FRAG && typeof f.content === "string"),
    "package-outside returns R07 fragment body",
  );
  assert.equal(
    res.parsed.sources.map((s: any) => s.sourceId).sort().join(","),
    "fde-methodology-v2,sfde-b03-r07-v1,sfde-handbook-v2",
    "lookup returns only sources used by the matched topic",
  );
  assert.equal(res.parsed.sources.find((s: any) => s.sourceId === R07).revision, R07_REVISION);
  const e03 = runSfdeRaw(cli, ["lookup", "--query", "E03 隔离教学", "--depth", "topic", "--json"], { cwd: outsideCwd });
  assert.equal(e03.parsed.matchedTopics[0].topicId, E03_TOPIC, "package-outside routes E03");
  const old = runSfdeRaw(cli, ["lookup", "--query", "缺月", "--depth", "core", "--json"], { cwd: outsideCwd });
  assert.equal(old.parsed.matchedTopics[0].topicId, "topic-four-stores", "old query still works outside source tree");
  const skillsCli = join(pkgCopy, "tools/skills-check.mjs");
  const skills = runSfdeRaw(
    skillsCli,
    [
      "check",
      "--path",
      join(pkgCopy, "skills/sfde-reuse/SKILL.md"),
      "--existing",
      "sfde,sfde-requirements,sfde-workspace,sfde-dev-test,sfde-discovery",
      "--json",
    ],
    { cwd: outsideCwd },
  );
  assert.equal(skills.exitCode, 0, `skills-check passes inside copied package: ${skills.stdout.slice(0, 300)}`);
  assert.equal(skills.parsed.ok, true);
});
