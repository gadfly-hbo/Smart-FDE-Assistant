import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lookupReference } from "../../tools/src/references/lookup.ts";
import { validateReferences } from "../../tools/src/references/validate.ts";
import { DOCS, PRACTICE_SOURCES, buildReferences } from "../../scripts/lib/references-build.mjs";
import { checkPackage } from "../../scripts/check-package.mjs";
import { codexPkgRoot, qoderPkgRoot, makeTempDir, repoRoot, runSfdeRaw } from "../helpers/util.ts";

if (!existsSync(join(codexPkgRoot, "references/sources/manifest.json"))) {
  throw new Error("B03-1B 测试需要先构建最小包：请先运行 npm run pack:minimal");
}

const refsRoot = join(codexPkgRoot, "references");

function lookup(query: string, depth: "meta" | "core" | "topic" | "full" = "topic") {
  return lookupReference({ refsRoot, query, depth });
}

// 撤权口径（B03-12A-T01 / R08）：只覆盖汇总 ≠ 汇总本身撤回；撤回期间旧值（含汇总）不读、不复显、不传递；不扩权、不擅删；其他独立授权结果继续；新批准按新范围重核。
const REVOCATION_MARKERS = ["只覆盖汇总", "撤回期间", "旧值（含", "不扩权", "不擅删", "仍获独立授权", "新范围"];
const REVOCATION_COUNTEREXAMPLE_MARKERS = ["旧汇总", "扩权", "擅删", "旧值重核"];

type Row = Record<string, any>;
interface Distribution {
  sources: Row[];
  topics: Row[];
  fragments: Row[];
}

// 独立源清单：首单（1A）与本单（1B）已交付、必须随包分发的来源及其稳定修订与路径。
// 手写于测试，不从包产物读取；其他单的合法增量由下方 repoSourceIndex() 的集合等式容纳。
const REQUIRED_SOURCES = [
  { sourceId: "fde-methodology-v2", kind: "authoritative-document", revision: "V2.0定稿", distributedPath: "sources/fde-methodology-v2.md", originalPath: "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md" },
  { sourceId: "sfde-handbook-v2", kind: "authoritative-document", revision: "V2.0定稿", distributedPath: "sources/sfde-handbook-v2.md", originalPath: "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md" },
  { sourceId: "sfde-b03-practice-v1", kind: "practice-synthesis", revision: "B03-R04-2027.02", distributedPath: "sources/sfde-b03-practice-v1.md", originalPath: "references/practice/r04-continuation.md" },
  { sourceId: "sfde-b03-r01-v1", kind: "practice-synthesis", revision: "B03-R01-2027.01", distributedPath: "sources/sfde-b03-r01-v1.md", originalPath: "references/practice/r01-action-to-requirement.md" },
  { sourceId: "sfde-b03-r08-v1", kind: "practice-synthesis", revision: "B03-R08-2027.01", distributedPath: "sources/sfde-b03-r08-v1.md", originalPath: "references/practice/r08-delivery-handoff.md" },
];

// 必需稳定 ID：首单与本单已交付的专题与片段。允许其他单追加，不允许遗漏或重复。
const REQUIRED_TOPIC_IDS = [
  "topic-r01-action-to-requirement",
  "topic-r08-delivery-handoff",
  "topic-requirements",
  "topic-asset-granularity",
  "topic-r04-continuation",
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
];
const REQUIRED_FRAGMENT_IDS = [
  "frag-r01-action-to-requirement",
  "frag-r08-delivery-handoff",
  "frag-r04-resend-vs-independent",
  "frag-external-authority-required",
  "frag-four-stores-missing-vs-zero",
  "frag-four-stores-net-growth",
  "frag-granularity-missing-first-order",
  "frag-handoff-script",
  "frag-intersection-total-insufficient",
  "frag-net-diff-not-individuals",
  "frag-origin-total-consistency",
  "frag-public-self-check",
  "frag-rejection-four-checks",
  "frag-t05-verdicts",
  "frag-verdict-not-overwritten",
];

// 组合预演用的合成增量：标识、文件与修订均为 1B 测试专用，不与包内任何真实来源（含其他单已分发的 R01/R02/R08/R04）同名。
const SYNTHETIC_ANCHOR = "b03-1b-synth-increment";
const SYNTHETIC_FILE = "b03-1b-synth-increment.md";
const SYNTHETIC_TOPIC_ID = "topic-b03-1b-synth-increment";
const SYNTHETIC_FRAGMENT_ID = "frag-b03-1b-synth-increment";
const SYNTHETIC_INCREMENT = {
  sourceId: "sfde-b03-1b-synth-increment-v1",
  kind: "practice-synthesis",
  revision: "B03-1B-SYNTH-2027.01",
  distributedPath: "sources/sfde-b03-1b-synth-increment-v1.md",
  originalPath: "references/practice/b03-1b-synth-increment.md",
};

// 仓库侧源索引：两份定稿加构建脚本登记的实践来源。它独立于包产物，其他单追加来源时两边同步增长。
function repoSourceIndex(): Row[] {
  return [
    ...Object.values(DOCS).map((d) => ({ sourceId: d.sourceId, kind: d.kind, revision: d.revision, distributedPath: `sources/${d.distName}`, originalPath: d.repoRel })),
    ...PRACTICE_SOURCES.map((d) => ({ sourceId: d.sourceId, kind: d.kind, revision: d.revision, distributedPath: `sources/${d.distName}`, originalPath: d.repoRel })),
  ];
}

function readDistribution(packageRoot: string): Distribution {
  return {
    sources: JSON.parse(readFileSync(join(packageRoot, "references/sources/manifest.json"), "utf8")).sources,
    topics: JSON.parse(readFileSync(join(packageRoot, "references/navigation/topics.json"), "utf8")).topics,
    fragments: JSON.parse(readFileSync(join(packageRoot, "references/fragments/manifest.json"), "utf8")).fragments,
  };
}

function duplicates(values: string[]): string[] {
  return [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];
}

// 纯核对：分发集合 ⊇ 必需来源且与源索引逐项相等；修订一致；ID/路径唯一；必需稳定 ID 在场；引用闭合；统计等于实际分发集合大小。
function distributionProblems(dist: Distribution, index: Row[], stats?: Row): string[] {
  const problems: string[] = [];
  const srcById = new Map(dist.sources.map((s) => [s.sourceId as string, s]));
  const idxById = new Map(index.map((s) => [s.sourceId as string, s]));
  for (const id of idxById.keys()) if (!srcById.has(id)) problems.push(`source missing: ${id}`);
  for (const id of srcById.keys()) if (!idxById.has(id)) problems.push(`source not in index: ${id}`);
  for (const [id, exp] of idxById) {
    const act = srcById.get(id);
    if (!act) continue;
    for (const k of ["kind", "revision", "distributedPath", "originalPath"]) {
      if (act[k] !== exp[k]) problems.push(`${id} ${k}: ${act[k]} != ${exp[k]}`);
    }
  }
  for (const req of REQUIRED_SOURCES) {
    const act = srcById.get(req.sourceId);
    if (!act) {
      problems.push(`required source missing: ${req.sourceId}`);
      continue;
    }
    for (const k of ["kind", "revision", "distributedPath", "originalPath"]) {
      if (act[k] !== req[k]) problems.push(`required ${req.sourceId} ${k}: ${act[k]} != ${req[k]}`);
    }
  }
  const uniqueColumns: Array<[string, string[]]> = [
    ["sourceId", dist.sources.map((s) => s.sourceId)],
    ["distributedPath", dist.sources.map((s) => s.distributedPath)],
    ["topicId", dist.topics.map((t) => t.topicId)],
    ["fragmentId", dist.fragments.map((f) => f.fragmentId)],
    ["fragment file", dist.fragments.map((f) => f.file)],
  ];
  for (const [label, values] of uniqueColumns) {
    for (const d of duplicates(values)) problems.push(`duplicate ${label}: ${d}`);
  }
  for (const id of REQUIRED_TOPIC_IDS) if (!dist.topics.some((t) => t.topicId === id)) problems.push(`required topic missing: ${id}`);
  for (const id of REQUIRED_FRAGMENT_IDS) if (!dist.fragments.some((f) => f.fragmentId === id)) problems.push(`required fragment missing: ${id}`);
  for (const f of dist.fragments) {
    const src = srcById.get(f.sourceId);
    if (!src) problems.push(`fragment ${f.fragmentId} references unknown source ${f.sourceId}`);
    else if (f.revision !== src.revision) problems.push(`fragment ${f.fragmentId} revision ${f.revision} != source ${src.revision}`);
  }
  for (const t of dist.topics) {
    if (!srcById.has(t.primarySource?.sourceId)) problems.push(`topic ${t.topicId} primarySource unknown: ${t.primarySource?.sourceId}`);
    for (const fid of t.fragmentIds ?? []) {
      if (!dist.fragments.some((f) => f.fragmentId === fid)) problems.push(`topic ${t.topicId} references missing fragment ${fid}`);
    }
  }
  if (stats) {
    for (const k of ["sources", "topics", "fragments"]) {
      if (stats[k] !== dist[k].length) problems.push(`stats.${k} ${stats[k]} != ${dist[k].length}`);
    }
  }
  return problems;
}

test("B03-1B 来源清单：R01/R08 为独立修订的实践归纳，两份 V2.0 定稿保持原修订", () => {
  const manifest = JSON.parse(readFileSync(join(refsRoot, "sources/manifest.json"), "utf8"));
  const dist = readDistribution(codexPkgRoot);
  assert.deepEqual(distributionProblems(dist, repoSourceIndex()), [], "distributed set equals the repo-side source index; required sources exact; ids unique");
  const byId = new Map(manifest.sources.map((s: any) => [s.sourceId, s]));
  for (const [sourceId, revision, path] of [
    ["sfde-b03-r01-v1", "B03-R01-2027.01", "sources/sfde-b03-r01-v1.md"],
    ["sfde-b03-r08-v1", "B03-R08-2027.01", "sources/sfde-b03-r08-v1.md"],
    ["sfde-b03-practice-v1", "B03-R04-2027.02", "sources/sfde-b03-practice-v1.md"],
  ] as const) {
    const src = byId.get(sourceId);
    assert(src, `${sourceId} registered`);
    assert.equal(src.kind, "practice-synthesis", `${sourceId} kind`);
    assert.equal(src.revision, revision, `${sourceId} independent revision`);
    assert.equal(src.distributedPath, path, `${sourceId} distributed path`);
    assert.equal(src.originalPath.startsWith("references/practice/"), true, `${sourceId} original path`);
  }
  assert.equal(byId.get("fde-methodology-v2").revision, "V2.0定稿", "methodology revision unchanged");
  assert.equal(byId.get("sfde-handbook-v2").revision, "V2.0定稿", "handbook revision unchanged");
  assert.equal(byId.get("fde-methodology-v2").kind, "authoritative-document", "methodology kind unchanged");
  assert.equal(byId.get("sfde-handbook-v2").kind, "authoritative-document", "handbook kind unchanged");
});

test("B03-06/12A 新增问法：从动作反推、权限撤回、长期供给均能从包内命中实践归纳与两份定稿", () => {
  const action = lookup("从用户动作反推需求", "topic");
  assert.equal(action.matched, true);
  assert.equal(action.matchedTopics[0].topicId, "topic-r01-action-to-requirement");
  assert.equal(action.matchedTopics[0].teachingScope, "mixed");
  assert.equal(action.matchedTopics[0].primarySource.sourceId, "sfde-b03-r01-v1");
  assert.equal(action.matchedTopics[0].primarySource.revision, "B03-R01-2027.01");
  assert.deepEqual(
    action.sources.map((s) => s.sourceId).sort(),
    ["fde-methodology-v2", "sfde-b03-r01-v1", "sfde-handbook-v2"],
  );
  const actionFrag = action.matchedTopics[0].fragments.find((f) => f.fragmentId === "frag-r01-action-to-requirement");
  assert(actionFrag, "R01 fragment attached");
  assert.equal(actionFrag!.sourceId, "sfde-b03-r01-v1");
  assert.equal(actionFrag!.revision, "B03-R01-2027.01");
  assert.equal(actionFrag!.teachingScope, "synthetic-teaching");
  const actionText = actionFrag!.content ?? "";
  for (const marker of ["一次成功操作", "已知可用", "需调查", "需裁决", "无需新增", "一次对照", "反复切换", "按对象圈选", "实际派发", "一次性裁决"]) {
    assert(actionText.includes(marker), `R01 fragment carries ${marker}`);
  }
  const actionExcerptAnchors = (action.matchedTopics[0].sourceExcerpts ?? []).map((s) => `${s.sourceId}#${s.anchor}`);
  for (const expected of ["sfde-handbook-v2#s01", "sfde-handbook-v2#brief", "sfde-handbook-v2#gap", "sfde-handbook-v2#request", "fde-methodology-v2#part-2"]) {
    assert(actionExcerptAnchors.includes(expected), `R01 topic resolves ${expected}`);
  }
  assert(action.limitations.some((l) => l.includes("合成教学")), "R01 flags synthetic teaching");

  const handoff = lookup("权限撤回后恢复", "topic");
  assert.equal(handoff.matchedTopics[0].topicId, "topic-r08-delivery-handoff");
  assert.equal(handoff.matchedTopics[0].primarySource.sourceId, "sfde-b03-r08-v1");
  assert.deepEqual(
    handoff.sources.map((s) => s.sourceId).sort(),
    ["fde-methodology-v2", "sfde-b03-r08-v1", "sfde-handbook-v2"],
  );
  const handoffFrag = handoff.matchedTopics[0].fragments.find((f) => f.fragmentId === "frag-r08-delivery-handoff");
  assert(handoffFrag, "R08 fragment attached");
  const handoffText = handoffFrag!.content ?? "";
  for (const marker of ["按可验收结果组织", "撤回", "权限撤回", "恢复", "长期供给", "最小交接", "无需拆分", "DAPM", "企业授权", "候选", ...REVOCATION_MARKERS]) {
    assert(handoffText.includes(marker), `R08 fragment carries ${marker}`);
  }
  for (const marker of REVOCATION_MARKERS) {
    assert(handoff.matchedTopics[0].applicability.includes(marker), `R08 applicability carries ${marker}`);
  }
  for (const marker of REVOCATION_COUNTEREXAMPLE_MARKERS) {
    assert(handoff.matchedTopics[0].counterexamples[0].includes(marker), `R08 counterexample frames the real violation: ${marker}`);
  }
  assert.equal(/不(恢复|保留)已交付部分/.test(JSON.stringify(handoff.matchedTopics[0])), false, "package no longer returns the misleading 'not restoring delivered part' counterexample");
  const handoffAnchors = (handoff.matchedTopics[0].sourceExcerpts ?? []).map((s) => `${s.sourceId}#${s.anchor}`);
  for (const expected of ["sfde-handbook-v2#request", "sfde-handbook-v2#handoff", "sfde-handbook-v2#receipt", "fde-methodology-v2#part-3", "fde-methodology-v2#part-6"]) {
    assert(handoffAnchors.includes(expected), `R08 topic resolves ${expected}`);
  }
  assert(handoff.limitations.some((l) => l.includes("合成教学")), "R08 flags synthetic teaching");

  const meta = lookup("从用户动作反推需求", "meta");
  assert.equal(meta.fullDocumentsLoaded, false, "meta does not load full documents");
  assert(meta.matchedTopics.every((t) => t.fragments.every((f) => typeof f.content !== "string")), "meta carries no fragment body");
  const core = lookup("权限撤回后恢复", "core");
  assert.equal(core.fullDocumentsLoaded, false, "core does not load full documents");
  assert(core.matchedTopics[0].applicability.includes("可验收结果"), "core carries applicability");
});

test("B03-1B 实际包：权限撤回后恢复在 meta/core/topic/full 四层均返回修正后的撤权口径，不再出现误导反例", () => {
  for (const depth of ["meta", "core", "topic", "full"] as const) {
    const res = lookup("权限撤回后恢复", depth);
    assert.equal(res.matched, true, `${depth} matches`);
    const topic = res.matchedTopics[0];
    assert.equal(topic.topicId, "topic-r08-delivery-handoff", `${depth} hits R08 first`);
    for (const m of REVOCATION_MARKERS) assert(topic.applicability.includes(m), `${depth} applicability carries ${m}`);
    for (const m of REVOCATION_COUNTEREXAMPLE_MARKERS) assert(topic.counterexamples[0].includes(m), `${depth} counterexample carries ${m}`);
    const frag = topic.fragments.find((f) => f.fragmentId === "frag-r08-delivery-handoff");
    assert(frag, `${depth} attaches R08 fragment`);
    for (const m of REVOCATION_MARKERS) assert(frag.summary.includes(m), `${depth} fragment summary carries ${m}`);
    assert.equal(/不(恢复|保留)已交付部分/.test(JSON.stringify(topic)), false, `${depth} drops the misleading counterexample`);
    if (depth === "meta" || depth === "core") {
      assert.equal(topic.fragments.every((f) => typeof f.content !== "string"), true, `${depth} carries no fragment body`);
      assert.equal(res.fullDocumentsLoaded, false, `${depth} does not load full documents`);
      continue;
    }
    for (const m of REVOCATION_MARKERS) assert(frag.content!.includes(m), `${depth} fragment body carries ${m}`);
    if (depth === "full") {
      assert.equal(res.fullDocumentsLoaded, true, "full loads documents");
      const practice = res.fullText!.find((s) => s.sourceId === "sfde-b03-r08-v1");
      assert(practice, "full loads the R08 practice page");
      for (const m of REVOCATION_MARKERS) assert(practice.text.includes(m), `full practice text carries ${m}`);
      assert.equal(/不(恢复|保留)已交付部分/.test(practice.text), false, "full practice text drops the misleading wording");
    }
  }
});

test("B03-1B 旧问法不回归：原专题首选与旧来源修订保持不变", () => {
  const cases: Array<[string, string]> = [
    ["缺月", "topic-four-stores"],
    ["净增是谁", "topic-net-individuals"],
    ["缺首单", "topic-granularity-gap"],
    ["订单两行看起来一样，要删掉吗", "topic-r04-continuation"],
    ["补包和月包重叠", "topic-r04-continuation"],
    ["用户需求与验收 口径 对象消歧", "topic-requirements"],
    ["交接脚本", "topic-handoff"],
    ["企业口径", "topic-external-authority"],
  ];
  for (const [query, expected] of cases) {
    const res = lookup(query, "topic");
    assert.equal(res.matchedTopics[0].topicId, expected, `old query ${query} keeps first choice`);
  }
  const old = lookup("缺月", "topic");
  assert(old.sources.every((s) => s.revision === "V2.0定稿"), "old query keeps old source revisions");
  const r04 = lookup("订单两行看起来一样，要删掉吗", "topic");
  assert.equal(
    r04.sources.map((s) => s.sourceId).sort().join(","),
    "fde-methodology-v2,sfde-b03-practice-v1,sfde-handbook-v2",
    "R04 query does not pull unrelated new practice sources",
  );
});

test("B03-1B 离开源码目录：复制后的 Qoder 包仍能从新旧问法查到对应专题", () => {
  const copiedRoot = makeTempDir("b03-1b-outside-");
  const pkgCopy = join(copiedRoot, "plugin", "sfde-assistant");
  cpSync(qoderPkgRoot, pkgCopy, { recursive: true });
  const outsideCwd = makeTempDir("b03-1b-cwd-");
  const entry = join(pkgCopy, "tools/reference-cli.mjs");

  const action = runSfdeRaw(entry, ["lookup", "--query", "从用户动作反推需求", "--depth", "topic", "--json"], { cwd: outsideCwd });
  assert.equal(action.exitCode, 0, "package-outside R01 lookup exits 0");
  assert.equal(action.parsed.matchedTopics[0].topicId, "topic-r01-action-to-requirement");
  assert(action.parsed.matchedTopics[0].fragments.some((f: any) => f.fragmentId === "frag-r01-action-to-requirement"));

  const handoff = runSfdeRaw(entry, ["lookup", "--query", "权限撤回后恢复", "--depth", "core", "--json"], { cwd: outsideCwd });
  assert.equal(handoff.exitCode, 0, "package-outside R08 lookup exits 0");
  assert.equal(handoff.parsed.matchedTopics[0].topicId, "topic-r08-delivery-handoff");

  const old = runSfdeRaw(entry, ["lookup", "--query", "缺月", "--depth", "core", "--json"], { cwd: outsideCwd });
  assert.equal(old.exitCode, 0, "package-outside old lookup exits 0");
  assert.equal(old.parsed.matchedTopics[0].topicId, "topic-four-stores");
});

test("B03-1B 反例与恢复：片段修订、原始锚点、实践页修订、跨定稿坏锚点均被拦截，恢复后通过", () => {
  const pkg = makeTempDir("b03-1b-negative-");
  cpSync(codexPkgRoot, pkg, { recursive: true });
  const manifestPath = join(pkg, "references/fragments/manifest.json");
  const manifest0 = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(manifest0);
  const frag = manifest.fragments.find((f: any) => f.fragmentId === "frag-r01-action-to-requirement");
  assert(frag, "R01 fragment present in manifest");

  // 1) 缺 originalAnchor
  const originalAnchor = frag.originalAnchor;
  delete frag.originalAnchor;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  let res = validateReferences({ packageRoot: pkg });
  assert.equal(res.ok, false, "missing originalAnchor blocked");
  assert(res.errors.some((e) => e.code === "FRAGMENT_ORIGINAL_ANCHOR_MISSING" && e.scope.includes("frag-r01-action-to-requirement")), JSON.stringify(res.errors));
  frag.originalAnchor = originalAnchor;
  writeFileSync(manifestPath, manifest0);
  assert.equal(validateReferences({ packageRoot: pkg }).ok, true, "originalAnchor restored");

  // 2) 片段正文修订与清单不一致
  const fragPath = join(pkg, "references/fragments/r01-action-to-requirement.md");
  const fragText0 = readFileSync(fragPath, "utf8");
  const badFrag = fragText0.replace("（修订 `B03-R01-2027.01`）", "（修订 `B03-R01-2027.02`）");
  assert.notEqual(badFrag, fragText0, "fragment declares its revision");
  writeFileSync(fragPath, badFrag);
  res = validateReferences({ packageRoot: pkg });
  assert.equal(res.ok, false, "fragment revision mismatch blocked");
  assert(res.errors.some((e) => e.code === "FRAGMENT_REVISION_MISMATCH" && e.scope.includes("frag-r01-action-to-requirement")), JSON.stringify(res.errors));
  writeFileSync(fragPath, fragText0);
  assert.equal(validateReferences({ packageRoot: pkg }).ok, true, "fragment revision restored");

  // 3) 实践页页头修订与清单不一致
  const srcPath = join(pkg, "references/sources/sfde-b03-r01-v1.md");
  const src0 = readFileSync(srcPath, "utf8");
  const badSrc = src0.replace("修订 `B03-R01-2027.01` ｜ 本页各节锚点可单独引用", "修订 `B03-R01-2027.02` ｜ 本页各节锚点可单独引用");
  assert.notEqual(badSrc, src0, "practice page declares its revision");
  writeFileSync(srcPath, badSrc);
  res = validateReferences({ packageRoot: pkg });
  assert.equal(res.ok, false, "practice page revision mismatch blocked");
  assert(res.errors.some((e) => e.code === "PRACTICE_REVISION_MISMATCH" && e.scope.includes("sfde-b03-r01-v1")), JSON.stringify(res.errors));
  writeFileSync(srcPath, src0);
  assert.equal(validateReferences({ packageRoot: pkg }).ok, true, "practice page revision restored");

  // 4) 构建期：实践页指向不存在的定稿锚点
  const practicePath = join(repoRoot, "references/practice/r01-action-to-requirement.md");
  const practiceText = readFileSync(practicePath, "utf8");
  const badPractice = practiceText.replace("md#s01)", "md#s01-not-exist)");
  assert.notEqual(badPractice, practiceText, "practice page links handbook #s01");
  const badFile = join(makeTempDir("b03-1b-bad-practice-"), "r01-action-to-requirement.md");
  writeFileSync(badFile, badPractice);
  let thrown = "";
  try {
    buildReferences({
      repoRoot,
      practiceDocs: { "sfde-b03-r01-v1": badFile },
      outDir: join(makeTempDir("b03-1b-bad-out-"), "references"),
    });
  } catch (err) {
    thrown = String((err as Error).message);
  }
  assert(thrown.includes("PRACTICE_LINK_ANCHOR_MISSING") && thrown.includes("#s01-not-exist"), `broken anchor blocks build: ${thrown}`);

  // 5) 恢复：用正确实践页重建并替换包内 references 后通过
  const outDir = join(makeTempDir("b03-1b-restored-out-"), "references");
  buildReferences({ repoRoot, outDir });
  const restoredPkg = makeTempDir("b03-1b-restored-pkg-");
  cpSync(codexPkgRoot, restoredPkg, { recursive: true });
  cpSync(outDir, join(restoredPkg, "references"), { recursive: true });
  const restored = validateReferences({ packageRoot: restoredPkg });
  assert.equal(restored.ok, true, `restored references validate: ${JSON.stringify(restored.errors)}`);
  const restoredLookup = lookupReference({ refsRoot: join(restoredPkg, "references"), query: "从用户动作反推需求", depth: "topic" });
  assert.equal(restoredLookup.matchedTopics[0].topicId, "topic-r01-action-to-requirement");
});

test("B03-1B 检包：分发集合、修订、唯一性与统计按独立源索引和必需稳定 ID 核对，统计等于实际分发集合而非固定常数", () => {
  const index = repoSourceIndex();
  for (const pkg of [qoderPkgRoot, codexPkgRoot]) {
    const report = checkPackage(pkg) as any;
    assert.equal(report.ok, true, `${pkg}: ${JSON.stringify(report.errors)}`);
    const dist = readDistribution(pkg);
    assert.deepEqual(distributionProblems(dist, index, report.references.stats), [], `${pkg}: distribution set, revisions, uniqueness and stats`);
    assert.equal(
      report.warnings.some((w: any) => w.code === "AUTHORITATIVE_SOURCE_UNAVAILABLE"),
      false,
      `${pkg}: no authoritative-source-count warning`,
    );
    // 两份定稿的原件可在仓库对照（检包不跳过原件新鲜度），实践来源随 PRACTICE_SOURCES 推导
    assert.equal(index.filter((s) => s.kind === "authoritative-document").length, 2, "two authoritative documents in the index");
    assert.equal(index.filter((s) => s.kind === "practice-synthesis").length, PRACTICE_SOURCES.length, "practice sources derive from PRACTICE_SOURCES");
  }
});

test("B03-1B 检包反例：另一单合法增量可通过；遗漏、重复、修订漂移、索引外来源与统计漂移均被拦截", () => {
  const base = readDistribution(codexPkgRoot);
  const index = repoSourceIndex();
  const baseStats = { sources: base.sources.length, topics: base.topics.length, fragments: base.fragments.length };
  assert.deepEqual(distributionProblems(base, index, baseStats), [], "baseline is clean");

  // 合法增量：另一单新增一个实践来源、一个专题、一个片段（稳定 ID 不同、修订一致、引用闭合），索引与产物同步增长。
  // 合成标识与修订专用，不与包内任何真实来源（含已分发的 R02）同名。
  const extra = SYNTHETIC_INCREMENT;
  const grown: Distribution = {
    sources: [...base.sources, { ...extra, anchorIds: [] }],
    topics: [...base.topics, { topicId: SYNTHETIC_TOPIC_ID, primarySource: { sourceId: extra.sourceId, revision: extra.revision }, fragmentIds: [SYNTHETIC_FRAGMENT_ID] }],
    fragments: [...base.fragments, { fragmentId: SYNTHETIC_FRAGMENT_ID, file: SYNTHETIC_FILE, sourceId: extra.sourceId, revision: extra.revision }],
  };
  const grownStats = { sources: grown.sources.length, topics: grown.topics.length, fragments: grown.fragments.length };
  assert.deepEqual(distributionProblems(grown, [...index, extra], grownStats), [], "legal increment from another order passes with matching stats");
  assert(grownStats.sources > baseStats.sources && grownStats.topics > baseStats.topics && grownStats.fragments > baseStats.fragments, "the increment really changes the totals");

  // 遗漏：索引有、包内无（含必需来源与必需稳定 ID）
  const missingIndexed = distributionProblems(base, [...index, extra], baseStats);
  assert(missingIndexed.some((p) => p === `source missing: ${extra.sourceId}`), `index entry not distributed is caught: ${missingIndexed}`);
  const missingR08 = distributionProblems({ ...base, sources: base.sources.filter((s) => s.sourceId !== "sfde-b03-r08-v1") }, index, { ...baseStats, sources: baseStats.sources - 1 });
  assert(missingR08.some((p) => p === "source missing: sfde-b03-r08-v1") && missingR08.some((p) => p === "required source missing: sfde-b03-r08-v1"), `required source omission is caught: ${missingR08}`);
  const missingTopic = distributionProblems({ ...base, topics: base.topics.filter((t) => t.topicId !== "topic-r08-delivery-handoff") }, index, { ...baseStats, topics: baseStats.topics - 1 });
  assert(missingTopic.some((p) => p === "required topic missing: topic-r08-delivery-handoff"), `required topic omission is caught: ${missingTopic}`);
  const missingFragment = distributionProblems({ ...base, fragments: base.fragments.filter((f) => f.fragmentId !== "frag-r08-delivery-handoff") }, index, { ...baseStats, fragments: baseStats.fragments - 1 });
  assert(missingFragment.some((p) => p === "required fragment missing: frag-r08-delivery-handoff"), `required fragment omission is caught: ${missingFragment}`);

  // 重复：来源、专题、片段任一层重复均被拦截（按稳定 ID 取样，不依赖集合首项顺序）
  const dupSource = distributionProblems({ ...base, sources: [...base.sources, { ...base.sources.find((s) => s.sourceId === "fde-methodology-v2")! }] }, index, { ...baseStats, sources: baseStats.sources + 1 });
  assert(dupSource.some((p) => p === "duplicate sourceId: fde-methodology-v2"), `duplicate source is caught: ${dupSource}`);
  const dupTopic = distributionProblems({ ...base, topics: [...base.topics, { ...base.topics.find((t) => t.topicId === "topic-r01-action-to-requirement")! }] }, index, { ...baseStats, topics: baseStats.topics + 1 });
  assert(dupTopic.some((p) => p === "duplicate topicId: topic-r01-action-to-requirement"), `duplicate topic is caught: ${dupTopic}`);
  const dupFragment = distributionProblems({ ...base, fragments: [...base.fragments, { ...base.fragments.find((f) => f.fragmentId === "frag-r01-action-to-requirement")! }] }, index, { ...baseStats, fragments: baseStats.fragments + 1 });
  assert(dupFragment.some((p) => p === "duplicate fragmentId: frag-r01-action-to-requirement"), `duplicate fragment is caught: ${dupFragment}`);

  // 修订漂移：必需来源修订、片段与来源修订不一致
  const drifted = distributionProblems({ ...base, sources: base.sources.map((s) => (s.sourceId === "sfde-b03-r08-v1" ? { ...s, revision: "B03-R08-2027.02" } : s)) }, index, baseStats);
  assert(drifted.some((p) => p === "sfde-b03-r08-v1 revision: B03-R08-2027.02 != B03-R08-2027.01") && drifted.some((p) => p.startsWith("required sfde-b03-r08-v1 revision")), `revision drift is caught: ${drifted}`);
  const fragDrift = distributionProblems({ ...base, fragments: base.fragments.map((f) => (f.fragmentId === "frag-r08-delivery-handoff" ? { ...f, revision: "B03-R08-2027.02" } : f)) }, index, baseStats);
  assert(fragDrift.some((p) => p === "fragment frag-r08-delivery-handoff revision B03-R08-2027.02 != source B03-R08-2027.01"), `fragment revision drift is caught: ${fragDrift}`);

  // 索引外来源：包内多出一个索引未登记的来源（不能用产物自证合法）
  const rogue = distributionProblems({ ...base, sources: [...base.sources, { ...extra }] }, index, { ...baseStats, sources: baseStats.sources + 1 });
  assert(rogue.some((p) => p === `source not in index: ${extra.sourceId}`), `unindexed source is caught: ${rogue}`);

  // 统计漂移：检包统计与实际分发集合不一致；增量前的基数（旧常数）也不再描述合法增长后的集合
  const statsDrift = distributionProblems(base, index, { ...baseStats, fragments: baseStats.fragments + 1 });
  assert(statsDrift.some((p) => p === `stats.fragments ${baseStats.fragments + 1} != ${baseStats.fragments}`), `stats drift is caught: ${statsDrift}`);
  const grownWithBaseStats = distributionProblems(grown, [...index, extra], baseStats);
  assert(grownWithBaseStats.some((p) => p === `stats.sources ${baseStats.sources} != ${baseStats.sources + 1}`) && grownWithBaseStats.some((p) => p === `stats.topics ${baseStats.topics} != ${baseStats.topics + 1}`), `pre-increment totals do not describe a legally grown set: ${grownWithBaseStats}`);
});

test("B03-1B 组合预演：在包副本中按另一单方式新增 1 来源/1 专题/1 片段后，validateReferences 统计随之增长且集合核对通过", () => {
  const pkg = makeTempDir("b03-1b-grown-");
  cpSync(codexPkgRoot, pkg, { recursive: true });
  const base = readDistribution(codexPkgRoot);
  const extra = SYNTHETIC_INCREMENT;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");

  // 新来源：页头声明修订，含稳定锚点；来源清单登记分发路径与摘要
  const sourceText = [
    `<a id="${SYNTHETIC_ANCHOR}"></a>`,
    "",
    "# 1B 合法增量（组合预演用测试合成）",
    "",
    "> 性质：实践归纳（practice synthesis），仅用于预演另一单合法增量，不是任何企业的默认规则。",
    `> 来源标识 \`${extra.sourceId}\` ｜ 修订 \`${extra.revision}\` ｜ 本页各节锚点可单独引用。`,
    "",
    "## 一、合法增量",
    "",
    "另一单新增来源时，仓库侧索引与包内分发集合同步增长；既有条目位置不变。",
    "",
  ].join("\n");
  writeFileSync(join(pkg, "references", extra.distributedPath), sourceText);
  const sourcesPath = join(pkg, "references/sources/manifest.json");
  const sourcesManifest = JSON.parse(readFileSync(sourcesPath, "utf8"));
  sourcesManifest.sources.push({
    ...extra,
    title: "SFDE B03 实践归纳 1B 合成增量（组合预演用测试合成）",
    originalSha256: sha(sourceText),
    distributedSha256: sha(sourceText),
    anchorIds: [SYNTHETIC_ANCHOR],
    linkTransform: { rule: "test", rewrittenExternalLinks: 0, rewrittenInternalLinks: 0, externalReferences: [] },
  });
  writeFileSync(sourcesPath, JSON.stringify(sourcesManifest, null, 2) + "\n");

  // 新片段：正文声明同一修订，originalAnchor 指向新来源的稳定锚点，清单登记内容摘要
  const fragmentText = [
    `<a id="${SYNTHETIC_ANCHOR}"></a>`,
    "",
    "# 1B 合法增量片段（组合预演用测试合成）",
    "",
    `> 来源：实践归纳 \`${extra.sourceId}\`（修订 \`${extra.revision}\`）的 \`#${SYNTHETIC_ANCHOR}\`。性质：合成教学示例。`,
    "",
    "## 合法增量",
    "",
    "另一单新增片段时，稳定 ID 不与既有条目重复，修订与来源一致。",
    "",
  ].join("\n");
  writeFileSync(join(pkg, "references/fragments", SYNTHETIC_FILE), fragmentText);
  const fragmentsPath = join(pkg, "references/fragments/manifest.json");
  const fragmentsManifest = JSON.parse(readFileSync(fragmentsPath, "utf8"));
  fragmentsManifest.fragments.push({
    fragmentId: SYNTHETIC_FRAGMENT_ID,
    file: SYNTHETIC_FILE,
    anchor: SYNTHETIC_ANCHOR,
    title: "1B 合法增量片段（组合预演用测试合成）",
    sourceId: extra.sourceId,
    revision: extra.revision,
    section: "合法增量",
    originalAnchor: SYNTHETIC_ANCHOR,
    teachingScope: "synthetic-teaching",
    keywords: ["合法增量"],
    summary: "另一单新增片段时，稳定 ID 不与既有条目重复，修订与来源一致。",
    contentSha256: sha(fragmentText),
    sourceSha256: sha(sourceText),
  });
  writeFileSync(fragmentsPath, JSON.stringify(fragmentsManifest, null, 2) + "\n");

  // 新专题：首选来源指向新来源，builtFrom 与来源清单一致，既有专题顺序不动
  const topicsPath = join(pkg, "references/navigation/topics.json");
  const topicsIndex = JSON.parse(readFileSync(topicsPath, "utf8"));
  topicsIndex.topics.push({
    topicId: SYNTHETIC_TOPIC_ID,
    title: "1B 合法增量（组合预演用测试合成）",
    skillRef: "S03",
    aliases: ["合法增量"],
    primarySource: { sourceId: extra.sourceId, revision: extra.revision, file: extra.distributedPath, anchor: SYNTHETIC_ANCHOR, title: "合法增量" },
    sections: [],
    fragmentIds: [SYNTHETIC_FRAGMENT_ID],
    applicability: "仅用于预演另一单合法增量。",
    counterexamples: ["把测试合成当作企业规则"],
    teachingScope: "synthetic-teaching",
    externalAuthorityRequired: false,
    excludes: [],
  });
  topicsIndex.builtFrom[extra.sourceId] = { revision: extra.revision, originalSha256: sha(sourceText), distributedSha256: sha(sourceText) };
  writeFileSync(topicsPath, JSON.stringify(topicsIndex, null, 2) + "\n");

  const res = validateReferences({ packageRoot: pkg });
  assert.equal(res.ok, true, `grown package still validates: ${JSON.stringify(res.errors)}`);
  assert.deepEqual(
    { sources: res.stats.sources, topics: res.stats.topics, fragments: res.stats.fragments },
    { sources: base.sources.length + 1, topics: base.topics.length + 1, fragments: base.fragments.length + 1 },
    "stats follow the real baseline plus the one legal increment",
  );
  const grown = readDistribution(pkg);
  assert.deepEqual(distributionProblems(grown, [...repoSourceIndex(), extra], res.stats), [], "grown set passes with the increment added to the index");
  assert.deepEqual(distributionProblems(grown, repoSourceIndex(), res.stats), [`source not in index: ${extra.sourceId}`], "without the index increment the grown source is reported as unindexed, nothing else is flagged");
  // 既有条目位置不变：首单与本单的来源、专题、片段顺序与基线一致，增量只在尾部
  assert.deepEqual(grown.sources.slice(0, base.sources.length).map((s) => s.sourceId), base.sources.map((s) => s.sourceId));
  assert.deepEqual(grown.topics.slice(0, base.topics.length).map((t) => t.topicId), base.topics.map((t) => t.topicId));
  assert.deepEqual(grown.fragments.slice(0, base.fragments.length).map((f) => f.fragmentId), base.fragments.map((f) => f.fragmentId));
  // 新问法在包内命中新专题，旧问法与 R08 撤权问法不受影响
  const grownRefs = join(pkg, "references");
  assert.equal(lookupReference({ refsRoot: grownRefs, query: "合法增量", depth: "core" }).matchedTopics[0].topicId, SYNTHETIC_TOPIC_ID);
  assert.equal(lookupReference({ refsRoot: grownRefs, query: "权限撤回后恢复", depth: "core" }).matchedTopics[0].topicId, "topic-r08-delivery-handoff");
  assert.equal(lookupReference({ refsRoot: grownRefs, query: "缺月", depth: "core" }).matchedTopics[0].topicId, "topic-four-stores");
});
