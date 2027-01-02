// B03-1C-01 · SFDE-07A: S03 skill, R02 practice source/fragment/topic, package results,
// old/new query routing, stale detection and recovery, package-outside lookup, and the
// historical Resource specified-revision recovery example through the real S10 path.
//
// Distribution expectations are derived from independent repo-side declarations (DOCS and
// PRACTICE_SOURCES in scripts/lib/references-build.mjs, references/navigation/topics.json,
// references/fragments/manifest.json, distribution/allowlist.json, the C04 registry), never
// from fixed totals and never from the built artifact itself. The same test therefore passes
// alone and with another task's legitimate additions to those declarations, while any missing,
// duplicated, reordered or extra distributed entry still fails.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lookupReference } from "../../tools/src/references/lookup.ts";
import { validateReferences } from "../../tools/src/references/validate.ts";
import { validateSkillsInPaths } from "../../tools/src/references/skills.ts";
import { DOCS, PRACTICE_SOURCES } from "../../scripts/lib/references-build.mjs";
import { checkPackage } from "../../scripts/check-package.mjs";
import { createDefaultRegistry } from "../../tools/src/operations/c04-ops.ts";
import { addPolicy, makeBroker, runNamed } from "../helpers/b02-harness.ts";
import { makeTempDir, readJson, repoRoot, runSfdeRaw } from "../helpers/util.ts";
import { ensureMinimalPackage } from "./ensure-package.ts";

const pkgRoot = ensureMinimalPackage();
const refsRoot = join(pkgRoot, "references");
const R02_SOURCE = "sfde-b03-r02-v1";
const R02_REVISION = "B03-R02-2027.03";
/** A revision that never exists: drift mutations must differ from the declared one (asserted below). */
const R02_DRIFT_REVISION = "B03-R02-2099.99";
const R02_TOPIC = "topic-r02-discovery";
const R02_FRAGMENT = "frag-r02-same-name-built-in-sample";
const R04_PRACTICE_SOURCE = "sfde-b03-practice-v1";
const R04_PRACTICE_REVISION = "B03-R04-2027.02";

// Independent source declarations (repo side).
const DECLARED_SOURCES = [
  ...Object.values(DOCS).map((d) => ({ sourceId: d.sourceId, revision: d.revision, kind: d.kind, repoRel: d.repoRel, distName: d.distName })),
  ...PRACTICE_SOURCES.map((p) => ({ sourceId: p.sourceId, revision: p.revision, kind: p.kind, repoRel: p.repoRel, distName: p.distName })),
];
const repoTopics = readJson(join(repoRoot, "references/navigation/topics.json"));
const repoFrags = readJson(join(repoRoot, "references/fragments/manifest.json"));
const allow = readJson(join(repoRoot, "distribution/allowlist.json"));
const buildProfile = readJson(join(repoRoot, "build/build-record.json")).profile;

/** Exact set, no duplicates, same order. */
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

function tempCopy(prefix: string): string {
  const dir = makeTempDir(prefix);
  cpSync(pkgRoot, dir, { recursive: true });
  return dir;
}

test("07A 集合核对器自检：遗漏、重复、多余、乱序各被拦截，同集合同序通过", () => {
  assert.doesNotThrow(() => assertExactIds(["a", "b"], ["a", "b"], "same"));
  assert.throws(() => assertExactIds(["a"], ["a", "b"], "missing"), /exact id set/);
  assert.throws(() => assertExactIds(["a", "b", "c"], ["a", "b"], "extra"), /exact id set/);
  assert.throws(() => assertExactIds(["a", "b", "b"], ["a", "b"], "duplicate"), /duplicate/);
  assert.throws(() => assertExactIds(["b", "a"], ["a", "b"], "order"), /same order/);
});

test("07A S03 sfde-discovery 通过 Skills 编写规范：名称唯一、十章齐全、引用在包内、工具相对定位且禁止 cwd/PATH", () => {
  const existing = new Set(["sfde", "sfde-requirements", "sfde-workspace", "sfde-dev-test"]);
  const fromSource = validateSkillsInPaths([join(repoRoot, "skills/sfde-discovery/SKILL.md")], { existingNames: existing, packageRoot: repoRoot });
  assert.equal(fromSource.ok, true, JSON.stringify(fromSource.errors));
  assert.equal(fromSource.results[0].name, "sfde-discovery");
  assert.equal(fromSource.results[0].sectionsFound.length, 10);
  const fromPackage = validateSkillsInPaths([join(pkgRoot, "skills/sfde-discovery/SKILL.md")], { existingNames: existing, packageRoot: pkgRoot });
  assert.equal(fromPackage.ok, true, JSON.stringify(fromPackage.errors));
  const s03 = readFileSync(join(pkgRoot, "skills/sfde-discovery/SKILL.md"), "utf8");
  for (const required of ["SKILL_DIR", "PLUGIN_ROOT", "当前工作目录", "PATH", "CAPABILITY_NOT_AVAILABLE", "SCOPE_DENIED", "reference.inspect", "object_find", "不自动包含引用操作", "具体项目", "零查询", "不予交付", "等待确认"]) {
    assert.ok(s03.includes(required), `S03 documents ${required}`);
  }
  // S02 (B03-1C-02-A-FIX): pre-access denial is zero-query; in-flight revocation may already have
  // queried but never delivers. The old blanket "revoked (including in flight) never queries" and the
  // old "without a reliable session one request only" wording must be gone.
  assert.equal(s03.includes("无可靠会话时仅对同一请求一次有效"), false, "S03 no longer claims a claimable process-key approval");
  assert.equal(s03.includes("撤权（含在途）一律 `SCOPE_DENIED` 且不查询原端"), false, "S03 distinguishes pre-access denial from in-flight revocation");
  assert.equal(/\/Users\//.test(s03), false, "no author paths in S03");
  assert.equal(/步骤\s*1[\s\S]*步骤\s*10/.test(s03), false, "no fixed ten-step workflow in S03");
  // B2: S03 must state the B1 state honestly. These are STATIC documentation-consistency checks
  // against the product facts proven in tests/b03-1c-02 (registry, MCP switch, approval scope,
  // return limits); they are not evidence of Skill behaviour (L2/L3 stay NOT_PROVED).
  for (const required of [
    "没有声明未实现的引用操作",
    "reference_inspect",
    "reference_check",
    "reference_verify",
    "reference.inspect",
    "reference.check",
    "reference.verify",
    "32 项",
    "12 项",
    "15 项",
    "32 项已实现不等于均可用",
    "不自动包含引用操作",
    "只有 `reference.inspect` 返回原始版本",
    "check/verify 都不返回原始 version",
    "REFERENCE_SCOPE_CONFLICT",
    "REFERENCE_APPROVAL_AMBIGUOUS",
    "REFERENCE_APPROVAL_NOT_FOUND",
    "NO_RUNNING_INSTANCE",
    "VERSION_CHANGED",
    "REFERENCE_MISSING",
    "30 分钟",
    "60 秒",
    "不跨会话",
    "不推断业务等价性",
    "工具事实不能替代业务适用、计算等价或产品采用证明",
    "不声称真实宿主或企业原端已接通",
    "S04（`sfde-assets`）",
    "S05（`sfde-reuse`）",
    "两项分别核当前包内是否装有对应 Skill 且委托覆盖",
    "保留该缺口",
    "不因一侧缺席停下本技能可完成的调查",
    "有权且有留存需求才交 S10",
  ]) {
    assert.ok(s03.includes(required), `S03 documents ${required}`);
  }
  // The 07A-era sentence hard-coded S04 and S05 as undelivered; the handoff is now conditional on the package,
  // so neither "尚未作为 Skill 交付" nor a hard-coded "已交付" may appear for S04/S05.
  for (const stale of ["仍为声明未实现", "仍声明未实现", "CAPABILITY_NOT_AVAILABLE（退出码 3），MCP 未开放", "唯一目标", "reference_inspect`（输入仅 `ref`、`purpose`）开放", "尚未作为 Skill 交付", "S04 已交付", "S05 已交付"]) {
    assert.equal(s03.includes(stale), false, `S03 drops the 07A-era statement: ${stale}`);
  }
  // Old skills are untouched and still valid alongside the new one.
  const all = validateSkillsInPaths(
    ["sfde/SKILL.md", "sfde-requirements/SKILL.md", "sfde-workspace/SKILL.md", "sfde-discovery/SKILL.md"].map((f) => join(pkgRoot, "skills", f)),
    { existingNames: new Set(["sfde-dev-test"]), packageRoot: pkgRoot },
  );
  assert.equal(all.ok, true, JSON.stringify(all.errors));
  assert.equal(all.results.length, 4);
});

test("07A 实际打包结果：分发集合与独立源清单逐项一致（来源/专题/片段/技能），修订、唯一性与统计由源清单推导，本单必需稳定 ID 在位，检包通过", () => {
  for (const rel of ["skills/sfde-discovery/SKILL.md", `references/sources/${DECLARED_SOURCES.find((s) => s.sourceId === R02_SOURCE)!.distName}`, "references/fragments/r02-same-name-built-in-sample.md"]) {
    assert.equal(existsSync(join(pkgRoot, rel)), true, `package has ${rel}`);
  }
  // Sources: the distributed list must equal the declared list (two authoritative documents + every declared
  // practice source), same order, each with its declared revision/kind/paths, and both files must exist.
  const sources = readJson(join(refsRoot, "sources/manifest.json")).sources;
  assertExactIds(sources.map((s: any) => s.sourceId), DECLARED_SOURCES.map((s) => s.sourceId), "distributed sources");
  for (const [i, s] of sources.entries()) {
    const declared = DECLARED_SOURCES[i];
    assert.equal(s.revision, declared.revision, `${s.sourceId} carries its declared revision`);
    assert.equal(s.kind, declared.kind, `${s.sourceId} carries its declared kind`);
    assert.equal(s.originalPath, declared.repoRel, `${s.sourceId} originalPath`);
    assert.equal(s.distributedPath, `sources/${declared.distName}`, `${s.sourceId} distributedPath`);
    assert.equal(existsSync(join(repoRoot, s.originalPath)), true, `${s.sourceId} original exists in the repo`);
    assert.equal(existsSync(join(refsRoot, s.distributedPath)), true, `${s.sourceId} distributed file exists`);
  }
  // This task's stable IDs and the baseline practice source keep their independent revisions.
  const r02 = sources.find((s: any) => s.sourceId === R02_SOURCE);
  assert.ok(r02, "R02 source present");
  assert.equal(r02.kind, "practice-synthesis");
  assert.equal(r02.revision, R02_REVISION);
  assert.equal(r02.originalPath, "references/practice/r02-reference-discovery.md");
  assert.equal(r02.distributedPath, "sources/sfde-b03-r02-v1.md");
  for (const anchor of ["r02-three-layers", "r02-trace-back-from-result", "r02-same-name-built-in-sample", "r02-status-separation", "r02-reference-verification-order", "r02-two-recovery-paths", "r02-c07-handoff"]) {
    assert.ok(r02.anchorIds.includes(anchor), `R02 source exposes anchor ${anchor}`);
  }
  assert.ok(r02.linkTransform.rewrittenInternalLinks >= 3, "R02 links into the two authoritative docs were rewritten to package links");
  for (const sid of ["fde-methodology-v2", "sfde-handbook-v2"]) {
    assert.equal(sources.filter((s: any) => s.sourceId === sid).length, 1, `${sid} declared once`);
    assert.equal(sources.find((s: any) => s.sourceId === sid).revision, "V2.0定稿", `${sid} revision unchanged`);
  }
  assert.equal(sources.filter((s: any) => s.sourceId === R04_PRACTICE_SOURCE).length, 1, "R04 practice source declared once");
  assert.equal(sources.find((s: any) => s.sourceId === R04_PRACTICE_SOURCE).revision, R04_PRACTICE_REVISION, "R04 practice revision matches independent .02 expectation");
  assert.equal(PRACTICE_SOURCES.filter((s) => s.sourceId === R02_SOURCE).length, 1, "R02 practice source declared once");
  // Topics: the distributed navigation index must equal the repo index entry for entry (ids, order, content);
  // builtFrom is keyed by exactly the declared sources; every section/fragment reference resolves.
  const topics = readJson(join(refsRoot, "navigation/topics.json"));
  assertExactIds(topics.topics.map((t: any) => t.topicId), repoTopics.topics.map((t: any) => t.topicId), "distributed topics");
  assert.deepEqual(topics.topics, repoTopics.topics, "distributed topics equal the repo navigation index entry for entry");
  assertExactIds(Object.keys(topics.builtFrom), DECLARED_SOURCES.map((s) => s.sourceId), "topics.builtFrom");
  for (const s of DECLARED_SOURCES) assert.equal(topics.builtFrom[s.sourceId].revision, s.revision, `builtFrom ${s.sourceId} revision`);
  const frags = readJson(join(refsRoot, "fragments/manifest.json")).fragments;
  for (const t of topics.topics) {
    for (const sec of t.sections) assert.ok(DECLARED_SOURCES.some((s) => s.sourceId === sec.sourceId), `${t.topicId} section ${sec.anchor} names a declared source`);
    for (const fid of t.fragmentIds) assert.ok(frags.some((f: any) => f.fragmentId === fid), `${t.topicId} fragment ${fid} is distributed`);
  }
  const topic = topics.topics.find((t: any) => t.topicId === R02_TOPIC);
  assert.ok(topic, "R02 topic present");
  assert.equal(topic.skillRef, "S03");
  assert.equal(topic.primarySource.sourceId, R02_SOURCE);
  assert.equal(topic.primarySource.anchor, "r02-trace-back-from-result");
  assert.equal(topic.teachingScope, "mixed");
  assert.deepEqual(topic.fragmentIds, [R02_FRAGMENT]);
  for (const s of topic.sections) {
    assert.equal(s.revision, DECLARED_SOURCES.find((d) => d.sourceId === s.sourceId)!.revision, `R02 topic section ${s.anchor} revision follows its source`);
  }
  assert.equal(topics.builtFrom[R02_SOURCE].revision, R02_REVISION);
  // Fragments: the distributed manifest must equal the repo fragment manifest (ids, order, declared fields),
  // each fragment's revision must equal its declared source revision, and digests must match the actual files.
  assertExactIds(frags.map((f: any) => f.fragmentId), repoFrags.fragments.map((f: any) => f.fragmentId), "distributed fragments");
  for (const f of frags) {
    const declared = repoFrags.fragments.find((x: any) => x.fragmentId === f.fragmentId);
    for (const k of ["file", "anchor", "sourceId", "revision", "originalAnchor", "teachingScope"]) assert.equal(f[k], declared[k], `${f.fragmentId}.${k} equals the repo manifest`);
    const src = DECLARED_SOURCES.find((s) => s.sourceId === f.sourceId);
    assert.ok(src, `${f.fragmentId} names a declared source`);
    assert.equal(f.revision, src.revision, `${f.fragmentId} revision equals its source revision`);
    assert.equal(f.contentSha256, sha256File(join(refsRoot, "fragments", f.file)), `${f.fragmentId} contentSha256 matches the distributed file`);
    assert.equal(f.sourceSha256, sources.find((s: any) => s.sourceId === f.sourceId).distributedSha256, `${f.fragmentId} sourceSha256 matches the distributed source`);
  }
  const frag = frags.find((f: any) => f.fragmentId === R02_FRAGMENT);
  assert.equal(frag.sourceId, R02_SOURCE);
  assert.equal(frag.revision, R02_REVISION);
  assert.equal(frag.originalAnchor, "r02-same-name-built-in-sample");
  assert.equal(frag.teachingScope, "synthetic-teaching");
  // Allowlist (distribution set): one static-copy entry per repo fragment file, one generated entry per declared
  // practice source, this task's own entries present, test stand-ins never ship.
  assertExactIds(
    allow.files.filter((f: any) => f.kind === "static-copy" && /^references\/fragments\/.*\.md$/.test(f.source)).map((f: any) => f.source).sort(),
    repoFrags.fragments.map((f: any) => `references/fragments/${f.file}`).sort(),
    "allowlisted fragment files",
  );
  const generatedPractice = allow.generated.filter((g: any) => g.kind === "generated-practice-source");
  assertExactIds(generatedPractice.map((g: any) => g.target).sort(), PRACTICE_SOURCES.map((p) => `references/sources/${p.distName}`).sort(), "allowlisted generated practice sources");
  for (const g of generatedPractice) assert.equal(g.source, PRACTICE_SOURCES.find((p) => `references/sources/${p.distName}` === g.target)!.repoRel, `${g.target} generated from its declared source`);
  assert.ok(allow.files.some((f: any) => f.source === "skills/sfde-discovery/SKILL.md" && f.spec === "SFDE-07"));
  assert.ok(allow.files.some((f: any) => f.source === "references/fragments/r02-same-name-built-in-sample.md"));
  assert.ok(allow.generated.some((g: any) => g.target === "references/sources/sfde-b03-r02-v1.md" && g.source === "references/practice/r02-reference-discovery.md"));
  assert.equal(JSON.stringify(allow).includes("tests/b03-1c-01"), false, "test stand-ins never ship");
  // Skills in the package = allowlisted SKILL.md entries for the built profile.
  const expectedSkills = allow.files.filter((f: any) => /^skills\/[^/]+\/SKILL\.md$/.test(f.source) && f.profiles.includes(buildProfile)).map((f: any) => f.source);
  assert.ok(expectedSkills.includes("skills/sfde-discovery/SKILL.md"), "S03 is allowlisted for the built profile");
  // Package check: clean package passes; its statistics must equal the sizes of the independent declarations.
  const report = checkPackage(pkgRoot, { repoRoot });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.references.stats.sources, DECLARED_SOURCES.length, "stats.sources equals the declared source list");
  assert.equal(report.references.stats.topics, repoTopics.topics.length, "stats.topics equals the repo navigation index");
  assert.equal(report.references.stats.fragments, repoFrags.fragments.length, "stats.fragments equals the repo fragment manifest");
  assert.equal(report.skills.count, expectedSkills.length, "skills.count equals the allowlisted skills for the built profile");
  assert.equal(report.capabilitiesCount, createDefaultRegistry(repoRoot).list().length, "capabilities equal the declared C04 operations");
  const rec = readJson(join(repoRoot, "build/build-record.json"));
  assert.equal(report.sourceRevision, rec.sourceRevision);
  assert.equal(report.packageDigest, rec.sharedContentDigest);
  assert.match(report.sourceRevision, /^[0-9a-f]{40}\+candidate\.[0-9a-f]{16}$/);
});

test("07A 新增问法落到 R02 专题并按需展开判断；旧问法仍回原专题；企业规则回原端", () => {
  for (const q of ["工具改名了", "旧报告里的查询", "同名工具", "只加载内置样例", "临界人数", "引用核验", "历史记录找回", "没找到", "候选交给下一位"]) {
    const r = lookup(q, "meta");
    assert.equal(r.matched, true, `${q} matched`);
    assert.equal(r.matchedTopics[0].topicId, "topic-r02-discovery", `${q} -> topic-r02-discovery`);
  }
  const core = lookup("工具改名了，旧报告里的沉睡存量查询找不到了", "core");
  assert.equal(core.matchedTopics[0].topicId, "topic-r02-discovery");
  assert.equal(core.fullDocumentsLoaded, false);
  assert.ok(core.matchedTopics[0].applicability.includes("普通材料") && core.matchedTopics[0].applicability.includes("历史记录") && core.matchedTopics[0].applicability.includes("当前受控原端"), "core separates three material layers");
  assert.ok(core.matchedTopics[0].applicability.includes("未查") && core.matchedTopics[0].applicability.includes("版本未知"), "core separates statuses");
  const topic = lookup("同名工具只加载了内置样例，规则能用吗", "topic");
  const text = [
    ...topic.matchedTopics[0].fragments.map((f) => f.content ?? ""),
    ...(topic.matchedTopics[0].sourceExcerpts ?? []).map((s) => s.text),
  ].join("\n");
  for (const needle of ["只加载内置例", "发现候选", "已用", "改名", "内容相似不合并", "未查", "无权", "版本未知", "未批准", "撤回", "重新核验", "指定修订", "已登记仍需重验", "部分完成", "入口、维护方、版本、时点、粒度、身份、范围、证据"]) {
    assert.ok(text.includes(needle), `topic depth carries "${needle}"`);
  }
  const frag = topic.matchedTopics[0].fragments.find((f) => f.fragmentId === "frag-r02-same-name-built-in-sample")!;
  assert.equal(frag.revision, R02_REVISION);
  assert.equal(frag.teachingScope, "synthetic-teaching");
  assert.ok((frag.content ?? "").includes("合成教学示例"), "fragment is labeled synthetic teaching");
  const ids = topic.sources.map((s) => s.sourceId).sort();
  assert.deepEqual(ids, ["fde-methodology-v2", "sfde-b03-r02-v1", "sfde-handbook-v2"]);
  assert.equal(topic.sources.find((s) => s.sourceId === R02_SOURCE)!.revision, R02_REVISION);
  assert.ok(topic.sources.filter((s) => s.sourceId !== R02_SOURCE).every((s) => s.revision === "V2.0定稿"));
  assert.ok(topic.limitations.some((l) => l.includes("合成教学")), "limitations flag synthetic teaching");
  const page = readFileSync(join(refsRoot, "sources/sfde-b03-r02-v1.md"), "utf8");
  assert.ok(page.includes("实践归纳") && page.includes("合成教学示例"), "practice source labeled");
  assert.ok(page.includes("](sfde-handbook-v2.md#s03)") && page.includes("](fde-methodology-v2.md#part-4)"), "practice links resolved to package sources with valid anchors");
  // Old queries keep their destinations.
  assert.equal(lookup("缺月", "meta").matchedTopics[0].topicId, "topic-four-stores");
  assert.equal(lookup("订单两行看起来一样，要删掉吗", "meta").matchedTopics[0].topicId, "topic-r04-continuation");
  assert.equal(lookup("补包和月包重叠", "meta").matchedTopics[0].topicId, "topic-r04-continuation");
  assert.equal(lookup("企业正式规则", "meta").matchedTopics[0].topicId, "topic-external-authority");
  assert.equal(lookup("失效入口", "meta").matchedTopics[0].topicId, "topic-skill-s03", "S03 navigation topic still reachable by its own alias");
  assert.equal(lookup("找原报告", "meta").matchedTopics[0].topicId, "topic-skill-s03");
  assert.equal(lookup("交接", "meta").matchedTopics[0].topicId, "topic-handoff");
});

test("07A 旧问法零扰动：移除新专题后，源索引中每条旧别名的匹配序列与含新专题时完全一致；比较器能发现真实扰动", (t) => {
  const dir = makeTempDir("sfde-r02-old-alias-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const without = join(dir, "references");
  cpSync(refsRoot, without, { recursive: true });
  const topics = readJson(join(without, "navigation/topics.json"));
  topics.topics = topics.topics.filter((x: any) => x.topicId !== R02_TOPIC);
  writeFileSync(join(without, "navigation/topics.json"), JSON.stringify(topics, null, 2));
  const current = readJson(join(refsRoot, "navigation/topics.json"));
  // Coverage is derived from the repo navigation index: every alias of every topic other than this
  // task's own, whatever other tasks have added there, is compared exactly once.
  const oldTopics = repoTopics.topics.filter((x: any) => x.topicId !== R02_TOPIC);
  const expectedPairs = oldTopics.flatMap((topic: any) => topic.aliases.map((alias: string) => `${topic.topicId}\u0000${alias}`)).sort();
  assert.ok(oldTopics.length > 0 && expectedPairs.length > 0, "old aliases exist in the source index");
  const compared: string[] = [];
  for (const topic of current.topics) {
    if (topic.topicId === R02_TOPIC) continue;
    for (const alias of topic.aliases) {
      const withNew = lookupReference({ refsRoot, query: alias, depth: "meta" }).matchedTopics.map((m) => m.topicId);
      const withoutNew = lookupReference({ refsRoot: without, query: alias, depth: "meta" }).matchedTopics.map((m) => m.topicId);
      assert.ok(withNew.includes(topic.topicId), `alias "${alias}" still finds its own topic ${topic.topicId}`);
      assert.deepEqual(withNew, withoutNew, `old alias "${alias}" (${topic.topicId}) keeps its match list`);
      compared.push(`${topic.topicId}\u0000${alias}`);
    }
  }
  assert.equal(new Set(compared).size, compared.length, "each (topic, alias) pair compared once");
  assert.deepEqual([...compared].sort(), expectedPairs, "every old alias from the source index was compared; none skipped, none extra");
  // Comparator sensitivity: dropping an old topic from the comparison copy must change a match list,
  // proving the zero-disturbance comparison is not vacuous.
  const disturbed = join(makeTempDir("sfde-r02-disturbed-"), "references");
  t.after(() => rmSync(disturbed, { recursive: true, force: true }));
  cpSync(refsRoot, disturbed, { recursive: true });
  const victim = oldTopics[0];
  const disturbedTopics = readJson(join(disturbed, "navigation/topics.json"));
  disturbedTopics.topics = disturbedTopics.topics.filter((x: any) => x.topicId !== victim.topicId);
  writeFileSync(join(disturbed, "navigation/topics.json"), JSON.stringify(disturbedTopics, null, 2));
  const probe = lookupReference({ refsRoot: disturbed, query: victim.aliases[0], depth: "meta" }).matchedTopics.map((m) => m.topicId);
  const full = lookupReference({ refsRoot, query: victim.aliases[0], depth: "meta" }).matchedTopics.map((m) => m.topicId);
  assert.ok(full.includes(victim.topicId));
  assert.equal(probe.includes(victim.topicId), false, "comparator detects a removed old topic");
});

test("07A 失效与恢复：R02 修订漂移、内容漂移、片段断链、合成禁发标记分别拦截，恢复后通过", (t) => {
  const dirs: string[] = [];
  const copy = (p: string): string => {
    const d = tempCopy(p);
    dirs.push(d);
    return d;
  };
  t.after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  // 1. Revision drift in the package source manifest -> STALE_INDEX naming the R02 topic/fragment.
  const stale = copy("sfde-r02-stale-");
  const manifestPath = join(stale, "references/sources/manifest.json");
  const originalManifest = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(originalManifest);
  assert.notEqual(R02_DRIFT_REVISION, R02_REVISION, "drift value differs from the declared revision (keeps this test meaningful)");
  manifest.sources.find((s: any) => s.sourceId === R02_SOURCE).revision = R02_DRIFT_REVISION;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  const staleRes = validateReferences({ packageRoot: stale });
  assert.equal(staleRes.ok, false, "R02 revision drift blocks");
  assert.ok(staleRes.errors.some((e) => e.code === "STALE_INDEX" && (e.scope.includes("topic-r02-discovery") || e.scope.includes("frag-r02-same-name-built-in-sample"))), "stale error names R02 entries");
  writeFileSync(manifestPath, originalManifest);
  assert.equal(validateReferences({ packageRoot: stale }).ok, true, "restoring manifest recovers");
  // 2. Content drift in the R02 source -> STALE_SOURCE_DIGEST naming the source.
  const drift = copy("sfde-r02-digest-");
  const srcPath = join(drift, "references/sources/sfde-b03-r02-v1.md");
  const srcText = readFileSync(srcPath, "utf8");
  writeFileSync(srcPath, `${srcText}\n<!-- synthetic digest drift -->\n`);
  const driftRes = validateReferences({ packageRoot: drift });
  assert.equal(driftRes.ok, false, "R02 content drift blocks");
  assert.ok(driftRes.errors.some((e) => e.code === "STALE_SOURCE_DIGEST" && e.scope === R02_SOURCE));
  writeFileSync(srcPath, srcText);
  assert.equal(validateReferences({ packageRoot: drift }).ok, true, "restoring content recovers");
  // 3. Broken link in the R02 fragment -> BROKEN_INTERNAL_LINK naming the fragment.
  const broken = copy("sfde-r02-link-");
  const fragPath = join(broken, "references/fragments/r02-same-name-built-in-sample.md");
  const fragText = readFileSync(fragPath, "utf8");
  writeFileSync(fragPath, `${fragText}\n[断链](missing-r02.md)\n`);
  const brokenRes = validateReferences({ packageRoot: broken });
  assert.equal(brokenRes.ok, false, "broken link blocks");
  assert.ok(brokenRes.errors.some((e) => e.code === "BROKEN_INTERNAL_LINK" && e.scope === "references/fragments/r02-same-name-built-in-sample.md"));
  writeFileSync(fragPath, fragText);
  assert.equal(validateReferences({ packageRoot: broken }).ok, true, "restoring fragment recovers");
  // 4. Synthetic forbidden marker in the R02 source -> package check blocks with the marker supplied.
  const polluted = copy("sfde-r02-pollution-");
  const pollutedPath = join(polluted, "references/sources/sfde-b03-r02-v1.md");
  writeFileSync(pollutedPath, `${readFileSync(pollutedPath, "utf8")}\nPRIVATE_REVIEW_ANSWER_MARKER_SYNTH_R02\n`);
  const pollutedRes = checkPackage(polluted, { repoRoot, extraForbiddenMarkers: ["PRIVATE_REVIEW_ANSWER_MARKER_SYNTH_R02"] });
  assert.equal(pollutedRes.ok, false, "synthetic forbidden marker blocks");
  assert.ok(pollutedRes.errors.some((e) => e.code === "POLLUTION_PRIVATE_MARKER"));
  writeFileSync(pollutedPath, srcText);
  assert.equal(checkPackage(polluted, { repoRoot, extraForbiddenMarkers: ["PRIVATE_REVIEW_ANSWER_MARKER_SYNTH_R02"] }).ok, true, "restoring recovers package check");
});

test("07A 离开源码目录：复制的 Qoder 包在别处 cwd 仍能查到 R02 与旧专题，返回 R02 及两份定稿来源", (t) => {
  const root = makeTempDir("sfde-r02-outside-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkgCopy = join(root, "plugin", "sfde-assistant");
  cpSync(pkgRoot, pkgCopy, { recursive: true });
  const outsideCwd = makeTempDir("sfde-r02-cwd-");
  t.after(() => rmSync(outsideCwd, { recursive: true, force: true }));
  const cli = join(pkgCopy, "tools/reference-cli.mjs");
  const res = runSfdeRaw(cli, ["lookup", "--query", "工具改名了，旧报告里的沉睡存量查询找不到了", "--depth", "topic", "--json"], { cwd: outsideCwd });
  assert.equal(res.exitCode, 0, "package-outside lookup exits 0");
  assert.equal(res.parsed.matchedTopics[0].topicId, "topic-r02-discovery", "package-outside routes to R02");
  assert.ok(res.parsed.matchedTopics[0].fragments.some((f: any) => f.fragmentId === "frag-r02-same-name-built-in-sample" && typeof f.content === "string"), "package-outside returns R02 fragment body");
  assert.equal(res.parsed.sources.map((s: any) => s.sourceId).sort().join(","), "fde-methodology-v2,sfde-b03-r02-v1,sfde-handbook-v2", "lookup returns only sources used by the matched topic");
  assert.equal(res.parsed.sources.find((s: any) => s.sourceId === "sfde-b03-r02-v1").revision, R02_REVISION);
  const old = runSfdeRaw(cli, ["lookup", "--query", "缺月", "--depth", "core", "--json"], { cwd: outsideCwd });
  assert.equal(old.parsed.matchedTopics[0].topicId, "topic-four-stores", "old query still works outside source tree");
  const oldR04 = runSfdeRaw(cli, ["lookup", "--query", "补包和月包重叠", "--depth", "meta", "--json"], { cwd: outsideCwd });
  assert.equal(oldR04.parsed.matchedTopics[0].topicId, "topic-r04-continuation", "R04 query still works outside source tree");
  const skillsCli = join(pkgCopy, "tools/skills-check.mjs");
  const skills = runSfdeRaw(skillsCli, ["check", "--path", join(pkgCopy, "skills/sfde-discovery/SKILL.md"), "--existing", "sfde,sfde-requirements,sfde-workspace,sfde-dev-test", "--json"], { cwd: outsideCwd });
  assert.equal(skills.exitCode, 0, `skills-check passes inside copied package: ${skills.stdout.slice(0, 200)}`);
  assert.equal(skills.parsed.ok, true);
});

test("07A 历史 Resource 指定修订找回示例（真实 S10 路径）：能找回登记内容与指定修订，只证明记录，不证明原端，候选不记成已用", async (t) => {
  const root = makeTempDir("sfde-r02-history-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const broker = makeBroker();
  const binding = addPolicy(broker, { enterpriseRef: "ent-synth-alpha", projectScope: "proj-synth-01", allowedRoots: [root], actions: ["*"] });
  assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: binding, operationKey: "init-r02" })).status, "ok");
  const res = await runNamed("object.register", {
    projectScope: "proj-synth-01",
    type: "Resource",
    objectKey: "沉睡存量查询",
    sourceRef: "synth-endpoint://internal/queries/0001",
    attributes: { owner: "synth-owner-会员运营组", entryRef: "会员月度活跃", recordedVersion: "v3", recordedAt: "2026-11", granularity: "store-month", status: "candidate" },
  }, broker, { bindingRef: binding, operationKey: "reg-r02-1" });
  assert.equal(res.status, "ok", JSON.stringify(res.issues));
  assert.equal(res.data.revision, 1);
  const rev = await runNamed("revision.record", {
    target: { type: "Resource", id: res.data.id, revision: 1 },
    replacementRef: "synth-endpoint://internal/queries/0001#v4",
    reason: "合成例：登记改名线索与 v4 版本线索",
    attributes: { owner: "synth-owner-会员运营组", entryRef: "会员月度活跃", formerEntryRef: "沉睡存量查询", recordedVersion: "v4", recordedAt: "2026-12", granularity: "store-month", status: "candidate" },
  }, broker, { bindingRef: binding, expectedRevision: 1, operationKey: "rev-r02-2" });
  assert.equal(rev.status, "ok", JSON.stringify(rev.issues));
  assert.equal(rev.data.revision, 2);
  const r1 = await runNamed("object.find", { projectScope: "proj-synth-01", type: "Resource", objectKey: "沉睡存量查询", revision: 1 }, broker, { bindingRef: binding });
  const r2 = await runNamed("object.find", { projectScope: "proj-synth-01", type: "Resource", objectKey: "沉睡存量查询", revision: 2 }, broker, { bindingRef: binding });
  const latest = await runNamed("object.find", { projectScope: "proj-synth-01", type: "Resource", objectKey: "沉睡存量查询" }, broker, { bindingRef: binding });
  assert.equal(r1.data.items[0].revision, 1);
  assert.equal(r1.data.items[0].attributes.recordedVersion, "v3", "revision 1 recovers what was recorded then");
  assert.equal(r1.data.items[0].currentRevision, 2, "historical read still reports current revision");
  assert.equal(r2.data.items[0].revision, 2);
  assert.equal(r2.data.items[0].attributes.recordedVersion, "v4");
  assert.equal(latest.data.items[0].revision, 2, "unspecified revision returns current");
  // Nothing here touched an endpoint: the record only proves what was recorded.
  assert.equal(r2.data.items[0].attributes.status, "candidate");
  const impact = await runNamed("impact.show", { target: { type: "Resource", id: res.data.id, revision: 2 } }, broker, { bindingRef: binding });
  assert.equal(impact.status, "ok");
  assert.equal(impact.data.paths.length, 0, "candidate is not recorded as used: no actual-use downstream");
  // Cross-project read is denied under the project-scoped binding; no restricted details.
  const cross = await runNamed("object.find", { projectScope: "proj-synth-99", type: "Resource", objectKey: "沉睡存量查询", revision: 1 }, broker, { bindingRef: binding });
  assert.equal(cross.status, "blocked");
  assert.equal(cross.issues[0].code, "SCOPE_DENIED");
  assert.equal(cross.data, null);
});
