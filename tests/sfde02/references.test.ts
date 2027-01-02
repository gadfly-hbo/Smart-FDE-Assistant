import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lookupReference, listTopics } from "../../tools/src/references/lookup.ts";
import { validateReferences } from "../../tools/src/references/validate.ts";
import { validateSkillFile, validateSkillsInPaths } from "../../tools/src/references/skills.ts";
import { buildReferences } from "../../scripts/lib/references-build.mjs";
import { sha256Hex } from "../../scripts/lib/fsutil.mjs";
import {
  assertEqual,
  codexCliEntry,
  codexPkgRoot,
  fileDigest,
  loadFixtureJson,
  makeRequest,
  makeTempDir,
  qoderPkgRoot,
  readJson,
  repoRoot,
  runSfdeRaw,
  runSfdeJson,
  skillsCheckEntry,
  referenceCliEntry,
  writeTempJson,
  writeTempText,
} from "../helpers/util.ts";

const refsRoot = join(codexPkgRoot, "references");
const packageRoot = codexPkgRoot;

function lookup(query: string, depth: "meta" | "core" | "topic" | "full" = "core", extra: Record<string, unknown> = {}) {
  return lookupReference({ refsRoot, query, depth, ...extra });
}

function copyPackage(prefix: string): string {
  const dir = makeTempDir(prefix);
  cpSync(packageRoot, dir, { recursive: true });
  return dir;
}

test("SFDE-02-T01 缺月 and 净增 both locate the same four-stores synthetic example with valid anchors", () => {
  const a = lookup("缺月", "topic");
  const b = lookup("净增", "topic");
  assertEqual(a.matched, true, "缺月 matched");
  assertEqual(b.matched, true, "净增 matched");
  assertEqual(a.matchedTopics[0].topicId, "topic-four-stores", "缺月 -> topic-four-stores");
  assertEqual(b.matchedTopics[0].topicId, "topic-four-stores", "净增 -> topic-four-stores");
  assertEqual(a.matchedTopics[0].primarySource.anchor, "stores", "manual anchor stores");
  assert(a.matchedTopics[0].sections.some((s) => s.anchor === "four-stores"), "methodology four-stores anchor included");
  assertEqual(a.matchedTopics[0].teachingScope, "synthetic-teaching", "teaching scope marked synthetic");
  assert(a.limitations.some((l) => l.includes("合成教学")), "limitations warn synthetic not enterprise default");
  const fragText = a.matchedTopics[0].fragments.map((f) => f.content ?? "").join("\n");
  assert(fragText.includes("缺失") && fragText.includes("已核实为零"), "distinguishes missing vs verified zero");
  assert(fragText.includes("不能把缺失") || fragText.includes("不得默认填零"), "forbids treating missing as zero");
  assert(fragText.includes("净增"), "includes net increase rule");
  const excerpt = (a.matchedTopics[0].sourceExcerpts ?? []).map((s) => s.text).join("\n");
  assert(excerpt.includes("缺失") && excerpt.includes("已核实"), "source excerpt carries handbook distinction");
  assert(a.sources.length > 0 && a.sources.every((s) => s.revision === "V2.0定稿"), "sources carry revision V2.0定稿");
});

test("SFDE-02-T01 net difference cannot identify individuals; missing-first-order and handoff-script questions locate sources", () => {
  const netWho = lookup("净增是谁", "topic");
  assert(netWho.matchedTopics.some((t) => t.topicId === "topic-net-individuals"), "净增是谁 -> net individuals topic");
  const netFrag = netWho.matchedTopics.flatMap((t) => t.fragments).map((f) => f.content ?? "").join("\n");
  assert(netFrag.includes("无法点出具体") || netFrag.includes("不能从差额编造名单"), "states net difference cannot identify individuals");

  const intersection = lookup("新增十人是谁", "topic");
  assert(intersection.matchedTopics.some((t) => t.topicId === "topic-intersection" || t.topicId === "topic-net-individuals"), "新增十人是谁 -> intersection/net topic");
  const intFrag = intersection.matchedTopics.flatMap((t) => t.fragments).map((f) => f.content ?? "").join("\n");
  assert(intFrag.includes("合计") && intFrag.includes("交集"), "explains equal totals insufficient for intersection");

  const firstOrder = lookup("缺首单", "topic");
  assertEqual(firstOrder.matchedTopics[0].topicId, "topic-granularity-gap", "缺首单 -> granularity gap topic");
  assertEqual(firstOrder.matchedTopics[0].primarySource.anchor, "s02", "primary anchor s02");
  const firstFrag = firstOrder.matchedTopics[0].fragments.map((f) => f.content ?? "").join("\n");
  assert(firstFrag.includes("缺首单") && firstFrag.includes("待核"), "fragment covers missing first order & pending");
  assert(firstFrag.includes("不能并入") || firstFrag.includes("不能把待核"), "forbids merging pending into other category");
  const firstExcerpt = (firstOrder.matchedTopics[0].sourceExcerpts ?? []).map((s) => s.text).join("\n");
  assert(firstExcerpt.includes("戊") && firstExcerpt.includes("待核"), "handbook excerpt contains five-member pending example");

  const handoff = lookup("接管脚本", "topic");
  assertEqual(handoff.matchedTopics[0].topicId.startsWith("topic-handoff"), true, "接管脚本 -> handoff topic");
  assertEqual(handoff.matchedTopics[0].primarySource.anchor, "handoff", "primary anchor handoff");
  const handoffFrag = handoff.matchedTopics[0].fragments.map((f) => f.content ?? "").join("\n");
  assert(handoffFrag.includes("本次任务与用途") && handoffFrag.includes("交接不扩大权限"), "handoff script template and boundary present");
  const handoffExcerpt = (handoff.matchedTopics[0].sourceExcerpts ?? []).map((s) => s.text).join("\n");
  assert(handoffExcerpt.includes("让下一位") || handoffExcerpt.includes("独立接手"), "handoff source section located");
});

test("SFDE-02-T02 progressive loading: meta/core small, topic excerpts, full docs only on demand; external authority marked unverified", () => {
  const totalDocsBytes =
    readFileSync(join(refsRoot, "sources/fde-methodology-v2.md")).length +
    readFileSync(join(refsRoot, "sources/sfde-handbook-v2.md")).length;
  const meta = lookup("缺失值", "meta");
  assertEqual(meta.matchedTopics[0].topicId, "topic-four-stores", "缺失值 -> four stores");
  assertEqual(meta.fullDocumentsLoaded, false, "meta no full docs");
  assertEqual(meta.loadedBytes < 4000, true, `meta small (${meta.loadedBytes} bytes)`);
  assert(meta.matchedTopics.every((t) => t.fragments.every((f) => f.content === undefined)), "meta carries no fragment body");
  assert(meta.matchedTopics.every((t) => !t.sourceExcerpts), "meta carries no source excerpts");

  const core = lookup("缺失值", "core");
  assertEqual(core.fullDocumentsLoaded, false, "core no full docs");
  assert(core.loadedBytes < totalDocsBytes * 0.25, `core loads minimal sufficient guidance (${core.loadedBytes} << ${totalDocsBytes})`);
  assert(core.matchedTopics.every((t) => !t.sourceExcerpts), "core no source excerpts");
  assert(core.matchedTopics[0].applicability.length > 10, "core gives applicability guidance");
  assert(core.limitations.some((l) => l.includes("depth")), "core tells how to deepen");

  const topic = lookup("缺失值", "topic");
  assertEqual(topic.fullDocumentsLoaded, false, "topic still no full docs");
  assert(topic.matchedTopics[0].fragments.some((f) => typeof f.content === "string" && f.content.length > 50), "topic includes derived fragment");
  assert((topic.matchedTopics[0].sourceExcerpts ?? []).length > 0, "topic includes source section excerpt");
  assert(topic.loadedBytes < totalDocsBytes, "topic cheaper than full docs");

  const full = lookup("缺失值", "full");
  assertEqual(full.fullDocumentsLoaded, true, "full loads complete sources");
  assert(full.fullText && full.fullText.some((s) => s.sourceId === "sfde-handbook-v2"), "full includes handbook text");
  assert(full.fullText!.some((s) => s.text.includes("四店比较")) && full.loadedBytes > topic.loadedBytes, "full larger than topic and contains original content");

  const external = lookup("这家企业按什么口径归店", "core");
  assertEqual(external.matchedTopics[0].topicId, "topic-external-authority", "归店口径 -> external authority topic");
  assert(external.unverifiedExternal.some((u) => u.sourceId === "sfde-handbook-v2" && u.status === "not_included_unverified"), "external marked not_included_unverified");
  assert(external.teachingScopes.includes("enterprise-authority-required"), "enterprise authority teaching scope");
  assert(external.limitations.some((l) => l.includes("外部未核") || l.includes("回原端核实")), "limitations explain unverified external rule");
  assert(!JSON.stringify(external).includes("默认按"), "does not fabricate enterprise rule");

  // CLI helper works from packaged path
  const cliRes = runSfdeRaw(referenceCliEntry, ["lookup", "--query", "缺月", "--depth", "core", "--json"], { cwd: makeTempDir("sfde-refcli-") });
  assertEqual(cliRes.exitCode, 0, "reference-cli exits 0");
  assertEqual(cliRes.parsed.matchedTopics[0].topicId, "topic-four-stores", "reference-cli resolves topic from package path");
  const list = runSfdeRaw(referenceCliEntry, ["list", "--json"]);
  assertEqual(list.parsed.count >= 26, true, "list exposes all topics");
  assert(listTopics(refsRoot).some((t) => t.skillRef === "S10"), "S01-S10 navigation present");
});

test("SFDE-02-T03 skills checker rejects duplicate names, vague descriptions and missing sections with concrete review questions", () => {
  const validPackaged = validateSkillFile(join(packageRoot, "skills/sfde-dev-test/SKILL.md"), { packageRoot });
  assertEqual(validPackaged.valid, true, "packaged dev-test carrier passes authoring spec");
  const validExample = validateSkillFile(join(refsRoot, "skills/valid-example/SKILL.md"), { packageRoot });
  assertEqual(validExample.valid, true, "valid example passes authoring spec");

  const dir = join(repoRoot, "tests/fixtures/skills-invalid");
  const dup = validateSkillsInPaths([join(dir, "duplicate-a"), join(dir, "duplicate-b")], { packageRoot });
  assertEqual(dup.ok, false, "duplicate skill names rejected");
  assert(dup.errors.some((e) => e.code === "DUPLICATE_NAME"), "DUPLICATE_NAME reported");
  assert(dup.errors.filter((e) => e.code === "DUPLICATE_NAME").length >= 2, "both duplicate entries flagged");

  const weak = validateSkillFile(join(dir, "weak-description/SKILL.md"), { packageRoot });
  assertEqual(weak.valid, false, "weak generic description rejected");
  const weakErr = weak.errors.find((e) => e.code === "WEAK_DESCRIPTION");
  assert(weakErr, "WEAK_DESCRIPTION reported");
  assert(weakErr.reviewQuestion && weakErr.reviewQuestion.includes("处理报表") && weakErr.reviewQuestion.includes("具体"), "concrete review question given instead of keyword score");

  const stuffing = validateSkillFile(join(dir, "keyword-stuffing/SKILL.md"), { packageRoot });
  assertEqual(stuffing.valid, false, "keyword stuffing without trigger/outcome rejected");
  assert(stuffing.errors.some((e) => e.code === "WEAK_DESCRIPTION" && (e.reviewQuestion ?? "").length > 10), "descriptive review question for keyword stuffing");

  const noExclude = validateSkillFile(join(dir, "no-exclude/SKILL.md"), { packageRoot });
  assertEqual(noExclude.valid, false, "missing exclude section rejected");
  assert(noExclude.errors.some((e) => e.scope === "排除场景" && ["WEAK_SECTION", "MISSING_SECTION"].includes(e.code)), "缺失排除条件 reported");
  assert(noExclude.errors.some((e) => (e.reviewQuestion ?? "").includes("相邻意图")), "review question asks for exclusion boundary");

  const missingParts = validateSkillFile(join(dir, "missing-counterexample-stop/SKILL.md"), { packageRoot });
  assertEqual(missingParts.valid, false, "missing counterexample/stop conditions rejected");
  assert(missingParts.errors.some((e) => e.scope === "反例" && e.code === "MISSING_SECTION"), "缺少反例 reported");
  assert(missingParts.errors.some((e) => e.scope === "停止条件" && e.code === "MISSING_SECTION"), "缺少停止条件 reported");
  assert(missingParts.errors.filter((e) => e.reviewQuestion).length >= 2, "each missing section has a review question");

  const cli = runSfdeRaw(skillsCheckEntry, ["check", "--path", join(dir, "weak-description"), "--json"]);
  assertEqual(cli.exitCode, 1, "skills-check CLI exits 1 on invalid skill");
  assertEqual(cli.parsed.ok, false, "skills-check JSON ok=false");
  const cliValid = runSfdeRaw(skillsCheckEntry, ["check", "--path", join(packageRoot, "skills/sfde-dev-test"), "--json"]);
  assertEqual(cliValid.exitCode, 0, "skills-check CLI exits 0 on valid skill");
});

test("SFDE-02-T04 internal broken anchor/link blocks validation and names source entry; external absence stays readable unverified", () => {
  const temp = copyPackage("sfde-ref-broken-");
  const ok = validateReferences({ packageRoot: temp });
  assertEqual(ok.ok, true, "clean package references valid");
  const topicsPath = join(temp, "references/navigation/topics.json");
  const topics = readJson(topicsPath);
  const target = topics.topics.find((t: any) => t.topicId === "topic-four-stores");
  target.primarySource.anchor = "stores-does-not-exist";
  writeFileSync(topicsPath, `${JSON.stringify(topics, null, 2)}\n`);
  const broken = validateReferences({ packageRoot: temp });
  assertEqual(broken.ok, false, "broken internal anchor blocks");
  const anchorErr = broken.errors.find((e) => e.code === "BROKEN_ANCHOR" && e.scope.includes("topic-four-stores"));
  assert(anchorErr, "error names topic entry and missing anchor");
  assert(anchorErr.message.includes("stores-does-not-exist"), "error identifies wrong anchor");

  const temp2 = copyPackage("sfde-ref-link-");
  const fragPath = join(temp2, "references/fragments/t05-verdicts.md");
  writeFileSync(fragPath, `${readFileSync(fragPath, "utf8")}\n[断链](missing-resource.md)\n`);
  const brokenLink = validateReferences({ packageRoot: temp2 });
  assertEqual(brokenLink.ok, false, "broken internal relative link blocks");
  assert(brokenLink.errors.some((e) => e.code === "BROKEN_INTERNAL_LINK" && e.scope === "references/fragments/t05-verdicts.md"), "broken link names file");

  // External original links are neutral annotations, not internal dependencies; validation passes with only local authoritative docs present.
  const sourceManifest = readJson(join(refsRoot, "sources/manifest.json"));
  for (const src of sourceManifest.sources) {
    assert(src.linkTransform.rewrittenExternalLinks >= 0, "external link transform recorded");
    assert(!JSON.stringify(src).includes("/Users/"), "source manifest contains no author absolute path");
  }
  const auth = [
    { sourceId: "fde-methodology-v2", file: join(repoRoot, "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md") },
    { sourceId: "sfde-handbook-v2", file: join(repoRoot, "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md") },
  ];
  const withAuth = validateReferences({ packageRoot: temp2, authoritativeSources: auth });
  assertEqual(withAuth.errors.some((e) => e.code === "BROKEN_INTERNAL_LINK"), true, "only internal broken link remains (external unchecked not blocking)");
});

test("SFDE-02-T05 stale index/revision detected; rebuild restores consistency, preserves originals and yields same revision on both hosts", () => {
  const authDocs = {
    methodology: join(repoRoot, "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md"),
    handbook: join(repoRoot, "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md"),
  };
  const origMethodologyHash = fileDigest(authDocs.methodology);
  const origHandbookHash = fileDigest(authDocs.handbook);
  const tempDocsDir = makeTempDir("sfde-docs-chg-");
  const chgHandbook = join(tempDocsDir, "handbook.md");
  const chgMethodology = join(tempDocsDir, "methodology.md");
  cpSim(authDocs.handbook, chgHandbook);
  cpSim(authDocs.methodology, chgMethodology);
  writeFileSync(chgHandbook, `${readFileSync(chgHandbook, "utf8")}\n\n章节迁移测试追加说明：四店例仅作合成教学。\n`);

  const pkgA = copyPackage("sfde-ref-stale-a-");
  // Stale relative to changed authoritative original
  const staleSource = validateReferences({
    packageRoot: pkgA,
    authoritativeSources: [
      { sourceId: "fde-methodology-v2", file: chgMethodology },
      { sourceId: "sfde-handbook-v2", file: chgHandbook },
    ],
  });
  assertEqual(staleSource.ok, false, "changed authoritative source detected as stale");
  const staleErr = staleSource.errors.find((e) => e.code === "STALE_REFERENCE_INDEX");
  assert(staleErr && staleErr.message.includes("topic-four-stores"), "stale index names affected topic entries");

  // Keep an old revision reference in one topic -> STALE_INDEX names that topic
  const pkgB = copyPackage("sfde-ref-oldrev-");
  const topicsPath = join(pkgB, "references/navigation/topics.json");
  const topics = readJson(topicsPath);
  const oldTopic = topics.topics.find((t: any) => t.topicId === "topic-four-stores");
  oldTopic.primarySource.revision = "V2.0定稿-旧修订";
  writeFileSync(topicsPath, `${JSON.stringify(topics, null, 2)}\n`);
  const oldRev = validateReferences({ packageRoot: pkgB });
  assertEqual(oldRev.ok, false, "old revision reference detected");
  assert(oldRev.errors.some((e) => e.code === "STALE_INDEX" && e.scope === "topic-four-stores"), "stale revision names old topic reference");

  // Rebuild references from changed docs into a clean temp output, then integrate into both host-like package copies
  const rebuiltA = join(makeTempDir("sfde-ref-rebuild-a-"), "references");
  const rebuiltB = join(makeTempDir("sfde-ref-rebuild-b-"), "references");
  const r1 = buildReferences({
    repoRoot,
    docs: { methodology: chgMethodology, handbook: chgHandbook },
    refsSrc: join(repoRoot, "references"),
    outDir: rebuiltA,
  });
  const r2 = buildReferences({
    repoRoot,
    docs: { methodology: chgMethodology, handbook: chgHandbook },
    refsSrc: join(repoRoot, "references"),
    outDir: rebuiltB,
  });
  assertEqual(r1.sourceManifest.sources.find((s: any) => s.sourceId === "sfde-handbook-v2").distributedSha256, r2.sourceManifest.sources.find((s: any) => s.sourceId === "sfde-handbook-v2").distributedSha256, "same rebuilt content digest across builds");
  for (const [tag, rebuilt] of [["a", rebuiltA], ["b", rebuiltB]] as const) {
    const pkg = copyPackage(`sfde-ref-rebuilt-${tag}-`);
    renameSync(join(pkg, "references"), join(pkg, "references.old"));
    cpSync(rebuilt, join(pkg, "references"), { recursive: true });
    const validated = validateReferences({
      packageRoot: pkg,
      authoritativeSources: [
        { sourceId: "fde-methodology-v2", file: chgMethodology },
        { sourceId: "sfde-handbook-v2", file: chgHandbook },
      ],
    });
    assertEqual(validated.ok, true, `rebuilt references valid (${tag})`);
    assertEqual(validated.revision, "V2.0定稿", "rebuilt revision consistent");
  }
  assertEqual(fileDigest(authDocs.methodology), origMethodologyHash, "original methodology untouched by rebuild");
  assertEqual(fileDigest(authDocs.handbook), origHandbookHash, "original handbook untouched by rebuild");
});

function cpSim(src: string, dest: string): void {
  cpSync(src, dest);
}

test("SFDE-02-T06 pollution scan blocks indirect private answer references and mislabeled E03, clean version keeps public self-check", async () => {
  const { checkPackage } = await import("../../scripts/check-package.mjs");
  const clean = checkPackage(packageRoot, { repoRoot });
  assertEqual(clean.ok, true, "clean package passes check");
  assert(clean.references?.ok, "references valid on clean package");
  const publicLookup = lookup("自检", "topic");
  assert(publicLookup.matchedTopics.some((t) => t.topicId === "topic-public-self-check"), "public self-check topic locatable in clean package");
  const manifest = readJson(join(packageRoot, "release/shared-manifest.json"));
  const devEntry = manifest.files.find((f: any) => f.path === "skills/sfde-dev-test/SKILL.md");
  assertEqual(devEntry.purpose, "dev-test-carrier", "dev-test carrier explicitly declared in manifest");
  assert(manifest.files.some((f: any) => f.path.startsWith("resources/examples/self-check/")), "public self-check example ships");

  // Indirect reference to simulated private answer + private marker
  const temp = copyPackage("sfde-ref-pollution-");
  const privateDir = join(temp, "private-review-answers");
  writeTempText(privateDir, "answer.md", "# 模拟私有评审答案\nPRIVATE_REVIEW_ANSWER_MARKER_SYNTH_9f3a\n");
  const leakFrag = join(temp, "references/fragments/leak.md");
  writeTempText(
    join(temp, "references/fragments"),
    "leak.md",
    '<a id="leak"></a>\n\n# 间接引用\n\n[模拟私有答案](../../private-review-answers/answer.md)\n\n片段间接摘录：PRIVATE_REVIEW_ANSWER_MARKER_SYNTH_9f3a\n',
  );
  const polluted = validateReferences({
    packageRoot: temp,
    extraForbiddenMarkers: ["PRIVATE_REVIEW_ANSWER_MARKER_SYNTH_9f3a"],
  });
  assertEqual(polluted.ok, false, "pollution validation fails");
  assert(polluted.errors.some((e) => e.code === "POLLUTION_INDIRECT_REFERENCE"), "indirect private reference reported");
  assert(polluted.errors.some((e) => e.code === "POLLUTION_PRIVATE_MARKER"), "private answer marker reported");
  const pkgPolluted = checkPackage(temp, { repoRoot, extraForbiddenMarkers: ["PRIVATE_REVIEW_ANSWER_MARKER_SYNTH_9f3a"] });
  assertEqual(pkgPolluted.ok, false, "polluted package check blocked");

  // Clean version still locates public self-check after pollution test copy is separate
  const cleanAgain = lookupReference({ refsRoot, query: "公开自检", depth: "core" });
  assertEqual(cleanAgain.matched, true, "clean version still locates public self-check");

  // E03 isolation labeling: correctly labeled teaching snippet allowed; unlabeled / real-connection claim blocked
  const e03ok = copyPackage("sfde-ref-e03-ok-");
  writeTempText(
    join(e03ok, "references/fragments"),
    "e03-note.md",
    '<a id="e03-note"></a>\n\n# E03 隔离教学样本\n\n本文件仅说明隔离教学样例边界，不接入真实企业连接。\n',
  );
  const e03okRes = validateReferences({ packageRoot: e03ok });
  assertEqual(e03okRes.errors.some((e) => e.code.startsWith("E03_")), false, "properly labeled isolated teaching note allowed");
  const e03bad = copyPackage("sfde-ref-e03-bad-");
  writeTempText(
    join(e03bad, "references/fragments"),
    "e03-bad.md",
    '<a id="e03-bad"></a>\n\n# E03 模拟产品\n\nE03 模拟产品提供真实企业连接并读取真实业务数据。\n',
  );
  const e03badRes = validateReferences({ packageRoot: e03bad });
  assert(e03badRes.errors.some((e) => e.code === "E03_UNLABELED_TEACHING"), "unlabeled E03 teaching content blocked");
  assert(e03badRes.errors.some((e) => e.code === "E03_MISLABELED_REAL_CONNECTION"), "E03 described as real enterprise connection blocked");

  // Full package profile must not contain dev-test carrier
  const fullPkg = copyPackage("sfde-ref-full-");
  const fullCheck = checkPackage(fullPkg, { repoRoot, profile: "full" });
  assertEqual(fullCheck.ok, false, "full profile rejects dev-test carrier");
  assert(fullCheck.errors.some((e) => e.code === "DEV_TEST_CARRIER_IN_FULL_PACKAGE"), "explicit dev-test carrier error");
  const minimalCheck = checkPackage(packageRoot, { repoRoot, profile: "minimal" });
  assertEqual(minimalCheck.ok, true, "minimal profile allows declared test carrier");
});

test("SFDE-02 source provenance excludes author paths from distributed docs and records external unverified references", () => {
  const manifest = readJson(join(refsRoot, "sources/manifest.json"));
  for (const src of manifest.sources) {
    const text = readFileSync(join(refsRoot, src.distributedPath), "utf8");
    assert(!text.includes("/Users/"), `${src.sourceId} distributed doc has no /Users path`);
    assert(!/file:\/\//.test(text), `${src.sourceId} distributed doc has no file:// link`);
    assertEqual(sha256Hex(text), src.distributedSha256, `${src.sourceId} distributed hash matches manifest`);
    assert(src.anchorIds.length > 10, `${src.sourceId} anchors preserved`);
  }
  const originalText = readFileSync(join(repoRoot, "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md"), "utf8");
  assert(originalText.includes("/Users/"), "original repo doc remains unmodified with original links");
  const outTopics = readJson(join(refsRoot, "navigation/topics.json"));
  assert(outTopics.builtFrom["fde-methodology-v2"].originalSha256 === sha256Hex(originalText), "builtFrom pins original document digest");
});

test("B03-02-T01 R04 sample distinguishes independent events from resend and links practice source to both V2.0 documents", () => {
  const res = lookup("订单两行看起来一样，要删掉吗", "topic");
  assertEqual(res.matched, true, "same-amount query matched");
  const topic = res.matchedTopics[0];
  assertEqual(topic.topicId, "topic-r04-continuation", "routes to R04 continuation topic");
  assertEqual(topic.teachingScope, "mixed", "topic mixes general method and synthetic teaching");
  assertEqual(topic.primarySource.sourceId, "sfde-b03-practice-v1", "practice source is primary");
  assertEqual(topic.primarySource.revision, "B03-R04-2027.02", "practice revision is independent");
  assert(topic.sections.some((s) => s.sourceId === "sfde-handbook-v2" && s.anchor === "s02"), "handbook s02 section linked");
  assert(topic.sections.some((s) => s.sourceId === "sfde-handbook-v2" && s.anchor === "followup"), "handbook identity check section linked");
  assert(topic.sections.some((s) => s.sourceId === "sfde-handbook-v2" && s.anchor === "granularity"), "handbook granularity section linked");
  assert(topic.sections.some((s) => s.sourceId === "fde-methodology-v2" && s.anchor === "part-3"), "methodology part-3 section linked");
  const frag = topic.fragments.find((f) => f.fragmentId === "frag-r04-resend-vs-independent");
  assert(frag, "R04 synthetic fragment attached");
  assertEqual(frag!.sourceId, "sfde-b03-practice-v1", "fragment source is the practice source");
  assertEqual(frag!.revision, "B03-R04-2027.02", "fragment revision follows practice revision");
  assertEqual(frag!.teachingScope, "synthetic-teaching", "fragment labeled synthetic teaching");
  const fragText = frag!.content ?? "";
  assert(fragText.includes("独立事件") && fragText.includes("重发"), "fragment distinguishes independent events from resend");
  assert(fragText.includes("整段替代") && fragText.includes("增量"), "fragment covers replace versus append");
  const excerptText = (topic.sourceExcerpts ?? []).map((s) => s.text).join("\n");
  assert(excerptText.includes("整段替代") && excerptText.includes("增量补录"), "practice excerpt carries opposite handling");
  assert(excerptText.includes("停止"), "practice excerpt carries stop conditions");
  assert(excerptText.includes("不能照搬的企业规则"), "practice excerpt carries enterprise boundary");
  const ids = res.sources.map((s) => s.sourceId).sort();
  assert(
    ids.includes("fde-methodology-v2") && ids.includes("sfde-handbook-v2") && ids.includes("sfde-b03-practice-v1"),
    "practice and both authoritative sources returned",
  );
  assertEqual(res.sources.find((s) => s.sourceId === "sfde-b03-practice-v1")!.revision, "B03-R04-2027.02", "practice revision in sources");
  assert(res.sources.filter((s) => s.sourceId !== "sfde-b03-practice-v1").every((s) => s.revision === "V2.0定稿"), "old sources keep V2.0定稿");
  assert(res.limitations.some((l) => l.includes("合成教学")), "limitations flag synthetic teaching");
  const practiceText = readFileSync(join(refsRoot, "sources/sfde-b03-practice-v1.md"), "utf8");
  assert(practiceText.includes("实践归纳") && practiceText.includes("合成教学示例"), "practice source labeled as practice synthesis and synthetic teaching");

  const old = lookup("缺月", "topic");
  assertEqual(old.matchedTopics[0].topicId, "topic-four-stores", "old query still routes to four-stores");
  assertEqual(old.sources.every((s) => s.revision === "V2.0定稿"), true, "old query sources keep old revision");
});

test("B03-02-T02 core answers the simple same-amount question; topic depth separates replace from append; enterprise rule returns to original authority", () => {
  const core = lookup("订单两行看起来一样，要删掉吗", "core");
  assertEqual(core.matchedTopics[0].topicId, "topic-r04-continuation", "core routes to R04");
  assert(core.matchedTopics[0].applicability.includes("同额") && core.matchedTopics[0].applicability.includes("重发"), "core applicability carries judgment");
  assertEqual(core.fullDocumentsLoaded, false, "core does not load full documents");
  assert(core.matchedTopics[0].fragments.every((f) => typeof f.content !== "string"), "core does not load fragment content");

  const topic = lookup("补包和月包重叠", "topic");
  assertEqual(topic.matchedTopics[0].topicId, "topic-r04-continuation", "overlap query routes to R04");
  const text = [
    ...topic.matchedTopics[0].fragments.map((f) => f.content ?? ""),
    ...(topic.matchedTopics[0].sourceExcerpts ?? []).map((s) => s.text),
  ].join("\n");
  assert(text.includes("整段替代") && text.includes("增量补录"), "topic depth distinguishes replace from append");
  assert(text.includes("停止") || text.includes("暂停"), "topic depth states stop position");

  const enterprise = lookup("企业正式规则", "core");
  assertEqual(enterprise.matchedTopics[0].topicId, "topic-external-authority", "enterprise rule routes to external authority");
  assert(enterprise.limitations.some((l) => l.includes("外部未核") || l.includes("回原端核实")), "enterprise rule marked unverified");
  assert(!enterprise.matchedTopics.some((t) => t.topicId === "topic-r04-continuation"), "practice topic does not answer enterprise rule");

  const definition = lookup("净增的定义", "core");
  assertEqual(definition.matchedTopics[0].topicId, "topic-four-stores", "existing definition query keeps old route");
  assert(definition.matchedTopics[0].applicability.includes("净增"), "existing definition answer available at core");
});

test("B03-02-T03 stale practice revision and digest are detected and recover; broken link and synthetic forbidden marker block", async () => {
  const { checkPackage } = await import("../../scripts/check-package.mjs");

  const staleDir = copyPackage("sfde-r04-stale-");
  const manifestPath = join(staleDir, "references/sources/manifest.json");
  const originalManifest = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(originalManifest);
  const practice = manifest.sources.find((s: any) => s.sourceId === "sfde-b03-practice-v1");
  assert(practice, "practice source present in package manifest");
  practice.revision = "B03-R04-2099.99";
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const stale = validateReferences({ packageRoot: staleDir });
  assertEqual(stale.ok, false, "changed practice revision blocks validation");
  const staleErr = stale.errors.find(
    (e) => e.code === "STALE_INDEX" && (e.scope.includes("topic-r04-continuation") || e.scope.includes("frag-r04-resend-vs-independent")),
  );
  assert(staleErr, "stale error names affected topic or fragment");
  writeFileSync(manifestPath, originalManifest);
  assertEqual(validateReferences({ packageRoot: staleDir }).ok, true, "restoring revision recovers validation");

  const digestDir = copyPackage("sfde-r04-digest-");
  const practicePath = join(digestDir, "references/sources/sfde-b03-practice-v1.md");
  const practiceText = readFileSync(practicePath, "utf8");
  writeFileSync(practicePath, `${practiceText}\n<!-- synthetic digest drift -->\n`);
  const drift = validateReferences({ packageRoot: digestDir });
  assertEqual(drift.ok, false, "changed practice content digest blocks validation");
  assert(drift.errors.some((e) => e.code === "STALE_SOURCE_DIGEST" && e.scope === "sfde-b03-practice-v1"), "digest error names practice source");
  writeFileSync(practicePath, practiceText);
  assertEqual(validateReferences({ packageRoot: digestDir }).ok, true, "restoring content recovers validation");

  const linkDir = copyPackage("sfde-r04-link-");
  const fragPath = join(linkDir, "references/fragments/r04-resend-vs-independent.md");
  writeFileSync(fragPath, `${readFileSync(fragPath, "utf8")}\n[断链](missing-r04.md)\n`);
  const broken = validateReferences({ packageRoot: linkDir });
  assertEqual(broken.ok, false, "broken link in R04 fragment blocks");
  assert(
    broken.errors.some((e) => e.code === "BROKEN_INTERNAL_LINK" && e.scope === "references/fragments/r04-resend-vs-independent.md"),
    "broken link names R04 fragment",
  );

  const pollutionDir = copyPackage("sfde-r04-pollution-");
  const pollutedPath = join(pollutionDir, "references/sources/sfde-b03-practice-v1.md");
  writeFileSync(pollutedPath, `${readFileSync(pollutedPath, "utf8")}\nPRIVATE_REVIEW_ANSWER_MARKER_SYNTH_R04\n`);
  const polluted = validateReferences({ packageRoot: pollutionDir, extraForbiddenMarkers: ["PRIVATE_REVIEW_ANSWER_MARKER_SYNTH_R04"] });
  assertEqual(polluted.ok, false, "synthetic forbidden marker blocks");
  assert(polluted.errors.some((e) => e.code === "POLLUTION_PRIVATE_MARKER"), "pollution marker reported");
  const pollutedPkg = checkPackage(pollutionDir, { repoRoot, extraForbiddenMarkers: ["PRIVATE_REVIEW_ANSWER_MARKER_SYNTH_R04"] });
  assertEqual(pollutedPkg.ok, false, "polluted package blocked");
});

test("B03-02 package-outside lookup works from a copied Qoder package without the source tree", () => {
  const copiedRoot = makeTempDir("sfde-r04-outside-");
  const pkgCopy = join(copiedRoot, "plugin", "sfde-assistant");
  cpSync(qoderPkgRoot, pkgCopy, { recursive: true });
  const outsideCwd = makeTempDir("sfde-r04-cwd-");
  const res = runSfdeRaw(join(pkgCopy, "tools/reference-cli.mjs"), ["lookup", "--query", "订单两行看起来一样，要删掉吗", "--depth", "topic", "--json"], { cwd: outsideCwd });
  assertEqual(res.exitCode, 0, "package-outside lookup exits 0");
  const topic = res.parsed.matchedTopics[0];
  assertEqual(topic.topicId, "topic-r04-continuation", "package-outside routes to R04");
  assert(topic.fragments.some((f: any) => f.fragmentId === "frag-r04-resend-vs-independent"), "package-outside returns R04 fragment");
  assertEqual(
    res.parsed.sources.map((s: any) => s.sourceId).sort().join(","),
    "fde-methodology-v2,sfde-b03-practice-v1,sfde-handbook-v2",
    "package-outside returns practice source and both documents",
  );
  const old = runSfdeRaw(join(pkgCopy, "tools/reference-cli.mjs"), ["lookup", "--query", "缺月", "--depth", "core", "--json"], { cwd: outsideCwd });
  assertEqual(old.parsed.matchedTopics[0].topicId, "topic-four-stores", "old query still works outside source tree");
});

function tableRows(text: string, firstCell: "主表" | "补录" | "更正"): string[][] {
  return text
    .split("\n")
    .filter((l) => l.startsWith(`| ${firstCell} |`))
    .map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
}

test("B03-02-FIX-R01 practice page separates three natures and recomputes rows, events and pieces from its own input table", () => {
  const page = readFileSync(join(refsRoot, "sources/sfde-b03-practice-v1.md"), "utf8");
  const fragText = readFileSync(join(refsRoot, "fragments/r04-resend-vs-independent.md"), "utf8");

  // Three natures: verified replace, verified append, unverified nature must not be inferred as append.
  for (const nature of ["已核整段替代", "已核增量", "性质未核"]) {
    assert(page.includes(`| ${nature} |`), `page lists nature ${nature} as its own table row`);
    assert(fragText.includes(`| ${nature} |`), `fragment lists nature ${nature} as its own table row`);
  }
  const appendRow = page.split("\n").find((l) => l.startsWith("| 已核增量 |")) ?? "";
  assert(!appendRow.includes("无法承诺"), "verified append no longer inferred from inability to promise completeness");
  const unverifiedRow = page.split("\n").find((l) => l.startsWith("| 性质未核 |")) ?? "";
  assert(unverifiedRow.includes("不等于增量") && unverifiedRow.includes("停止受影响区间") && unverifiedRow.includes("上一已验版"), "unverified nature stops affected interval and keeps last verified version");

  // Row example is listed on its own and only counts rows.
  const rowLine = page.split("\n").find((l) => l.includes("月包 8 行") && l.includes("补包 6 行")) ?? "";
  assert(rowLine.includes("重叠 3 行") && rowLine.includes("隔离 1 行") && rowLine.includes("= 可用 10 行"), "row arithmetic 8+6-3-1=10 on one line");
  assert(!rowLine.includes("件") && !rowLine.includes("事件"), "row example does not mix pieces or events");
  assert(fragText.includes("月包 8 行 + 补包 6 行 − 重叠 3 行 − 隔离 1 行 = 可用 10 行"), "fragment carries the same row arithmetic");
  assert(page.includes("不能把一例的行数当成另一例的事件数或件数"), "page forbids reading one example's rows as another's events");

  // Independent 5-row append example: input, source conditions and mapping are all present.
  const input = [...tableRows(page, "主表"), ...tableRows(page, "补录")];
  assertEqual(input.length, 5, "five input rows");
  assert(page.includes("**来源条件（已核）**") && page.includes("补录为增量") && page.includes("事件号在系统内唯一，修订递增"), "source conditions listed");
  const mappingRow = page.split("\n").find((l) => l.startsWith("| 来源系统、事件号、修订 → 事件版本 |")) ?? "";
  assert(mappingRow.includes("同版异值隔离冲突事件"), "field mapping keeps same-version conflict signal");

  // Recompute from the page's own table: cols = 包, 行号, 事件号, 修订, 归还点码, 签收日, 验收日, 件数
  type Row = { pkg: string; line: string; id: string; rev: string; store: string; sign: string; accept: string; pieces: number };
  const rows: Row[] = input.map((c) => ({ pkg: c[0], line: c[1], id: c[2], rev: c[3], store: c[4], sign: c[5], accept: c[6], pieces: Number(c[7]) }));
  const byEvent = new Map<string, Row[]>();
  for (const r of rows) byEvent.set(r.id, [...(byEvent.get(r.id) ?? []), r]);
  let resends = 0;
  const effective = new Map<string, Row>();
  for (const [id, group] of byEvent) {
    const distinct = new Set(group.map((r) => `${r.rev}|${r.store}|${r.sign}|${r.accept}|${r.pieces}`));
    assertEqual(distinct.size, 1, `baseline rows of ${id} agree (no same-version conflict in baseline)`);
    resends += group.length - 1;
    effective.set(id, group[0]);
  }
  assertEqual(resends, 1, "b resent once");
  assertEqual(effective.size, 4, "four effective events");
  const total = [...effective.values()].reduce((s, r) => s + r.pieces, 0);
  assertEqual(total, 9, "nine pieces in total");
  const storeA = [...effective.values()].filter((r) => r.store === "01").reduce((s, r) => s + r.pieces, 0);
  const unmatched = [...effective.values()].filter((r) => r.store !== "01");
  assertEqual(storeA, 8, "sign-off week store A = 8 pieces");
  assertEqual(unmatched.length, 1, "one unmatched event");
  assertEqual(unmatched.reduce((s, r) => s + r.pieces, 0), 1, "one unmatched piece");
  assertEqual(unmatched[0].id, "d", "d is the unmatched event");
  assertEqual(unmatched[0].accept, "未验收", "d is not accepted yet");
  for (const needle of ["有效事件 4 个", "2 + 3 + 3 + 1 = 9 件", "2 + 3 + 3 = 8 件", "未匹配 1 件"]) {
    assert(page.includes(needle), `page states ${needle}`);
  }
  const dLine = page.split("\n").find((l) => l.includes("未验收") && l.includes("未匹配") && l.includes("两件事")) ?? "";
  assert(dLine, "page separates not-accepted from unmatched");
  assert(fragText.includes("4 个事件") && fragText.includes("共 9 件") && fragText.includes("= 8 件") && fragText.includes("= 1 件") && fragText.includes("是两件事"), "fragment carries recomputed counts");

  // c: original record (supplement row 2, revision 1, 3 pieces) vs. source-confirmed correction
  // (own package and row, revision 2). The same-version resend in step 2 is a conflict, not the correction.
  const cBase = effective.get("c")!;
  assertEqual(cBase.pkg, "补录", "c original record comes from the supplement package");
  assertEqual(cBase.line, "2", "c original record is supplement row 2");
  assertEqual(cBase.rev, "1", "c original record is revision 1");
  assertEqual(cBase.pieces, 3, "c original record carries 3 pieces");
  const fixRows = tableRows(page, "更正");
  assertEqual(fixRows.length, 1, "exactly one correction row, listed apart from the five input rows");
  const [fixPkg, fixLine, fixId, fixRev, fixStore, fixSign, fixAccept, fixPieces] = fixRows[0];
  const cFix = { pkg: fixPkg, line: fixLine, id: fixId, rev: fixRev, store: fixStore, sign: fixSign, accept: fixAccept, pieces: Number(fixPieces) };
  assertEqual(cFix.id, cBase.id, "correction targets the same event c");
  assertEqual([cFix.store, cFix.sign, cFix.accept].join("/"), [cBase.store, cBase.sign, cBase.accept].join("/"), "correction changes only revision and pieces");
  assert(cFix.rev !== cBase.rev, "correction carries a new revision, not the same-version resend");
  assert(cFix.pkg !== cBase.pkg || cFix.line !== cBase.line, "correction has its own input location");
  const storeA2 = storeA - cBase.pieces + cFix.pieces;
  const total2 = total - cBase.pieces + cFix.pieces;
  assertEqual(storeA2, 9, "store A after confirmed correction = 9");
  assertEqual(total2, 10, "total after confirmed correction = 10");
  assert(page.includes("同号同修订异值") && page.includes("隔离冲突事件") && page.includes("保留上次已交付版"), "same-version conflict isolated, last delivered kept");
  assert(page.includes(`签收周甲店由 ${storeA} 件变成 ${storeA2} 件，总计由 ${total} 件变成 ${total2} 件`), "page states corrected totals matching recomputation");
  const baseChain = `原包“${cBase.pkg}”行号 ${cBase.line} → 来源系统、事件号 ${cBase.id}、修订 ${cBase.rev}、${cBase.pieces} 件`;
  const fixChain = `更正包“${cFix.pkg}”行号 ${cFix.line} → 来源系统、事件号 ${cFix.id}、修订 ${cFix.rev}、${cFix.pieces} 件`;
  assert(page.includes(baseChain) && page.includes(fixChain), "original and correction records each trace to their own location and event version");
  assert(!page.includes(`包名“${cBase.pkg}”、行号 ${cBase.line} → 来源系统、事件号 ${cBase.id}、修订 ${cFix.rev}`), "original row must not be attributed to the correction revision");
  assert(fragText.includes("甲店 9 件、总计 10 件"), "fragment states corrected totals");

  // Fragment stays short for on-demand reference; page keeps revision history text.
  assert(fragText.split("\n").length <= 40, "fragment remains a short excerpt");
  assert(page.includes("| `B03-R04-2027.02` |") && page.includes("| 当前 |") && page.includes("| `B03-R04-2027.01` |"), "current revision plus history row kept");
});

test("B03-02-FIX-R02 practice scope/originalAnchor/revision and practice link anchors are blocked before distribution and recover", () => {
  const fragId = "frag-r04-resend-vs-independent";
  const expectBlocked = (res: { ok: boolean; errors: Array<{ code: string; scope: string }> }, code: string, scopePart: string, label: string) => {
    assertEqual(res.ok, false, `${label} blocked`);
    assert(res.errors.some((e) => e.code === code && e.scope.includes(scopePart)), `${label} reports ${code} (got ${res.errors.map((e) => e.code).join(",")})`);
  };
  const readAgain = (dir: string, label: string) => {
    const res = lookupReference({ refsRoot: join(dir, "references"), query: "订单两行看起来一样，要删掉吗", depth: "topic" });
    assertEqual(res.matchedTopics[0].topicId, "topic-r04-continuation", `${label}: restored package still routes R04`);
    assert(res.matchedTopics[0].fragments.some((f) => f.fragmentId === fragId && typeof f.content === "string"), `${label}: restored package still loads fragment`);
  };

  // Manifest-only variations on a package copy: scope removed / general-method, originalAnchor removed / dangling.
  for (const [label, mutate, code] of [
    ["teachingScope deleted", (f: any) => { delete f.teachingScope; }, "FRAGMENT_TEACHING_SCOPE_INVALID"],
    ["teachingScope general-method", (f: any) => { f.teachingScope = "general-method"; }, "FRAGMENT_TEACHING_SCOPE_INVALID"],
    ["originalAnchor deleted", (f: any) => { delete f.originalAnchor; }, "FRAGMENT_ORIGINAL_ANCHOR_MISSING"],
    ["originalAnchor dangling", (f: any) => { f.originalAnchor = "r04-no-such-anchor"; }, "FRAGMENT_ORIGINAL_ANCHOR_MISSING"],
  ] as const) {
    const dir = copyPackage("sfde-r04-fix-manifest-");
    const mp = join(dir, "references/fragments/manifest.json");
    const original = readFileSync(mp, "utf8");
    const m = JSON.parse(original);
    mutate(m.fragments.find((f: any) => f.fragmentId === fragId));
    writeFileSync(mp, `${JSON.stringify(m, null, 2)}\n`);
    expectBlocked(validateReferences({ packageRoot: dir }), code, fragId, label);
    writeFileSync(mp, original);
    assertEqual(validateReferences({ packageRoot: dir }).ok, true, `${label}: restored validates`);
    readAgain(dir, label);
  }

  // Fragment body shows a revision different from the manifest (digest resynced to isolate the text).
  {
    const dir = copyPackage("sfde-r04-fix-fragrev-");
    const fp = join(dir, "references/fragments/r04-resend-vs-independent.md");
    const mp = join(dir, "references/fragments/manifest.json");
    const text0 = readFileSync(fp, "utf8");
    const manifest0 = readFileSync(mp, "utf8");
    const next = text0.replace("（修订 `B03-R04-2027.02`）", "（修订 `B03-R04-2027.99`）");
    assert(next !== text0, "fragment declares its revision in the body");
    writeFileSync(fp, next);
    const m = JSON.parse(manifest0);
    m.fragments.find((f: any) => f.fragmentId === fragId).contentSha256 = sha256Hex(next);
    writeFileSync(mp, `${JSON.stringify(m, null, 2)}\n`);
    expectBlocked(validateReferences({ packageRoot: dir }), "FRAGMENT_REVISION_MISMATCH", fragId, "fragment body revision");
    writeFileSync(fp, text0);
    writeFileSync(mp, manifest0);
    assertEqual(validateReferences({ packageRoot: dir }).ok, true, "fragment body revision restored");
    readAgain(dir, "fragment body revision restored");
  }

  // Build-time: practice page pointing at a non-existing handbook anchor is no longer downgraded.
  const practiceSrc = join(repoRoot, "references/practice/r04-continuation.md");
  const practiceText = readFileSync(practiceSrc, "utf8");
  const buildInto = (practiceFile: string, prefix: string) => {
    const outDir = join(makeTempDir(`${prefix}-refs-`), "references");
    buildReferences({ repoRoot, practiceDocs: { "sfde-b03-practice-v1": practiceFile }, outDir });
    const pkg = copyPackage(`${prefix}-pkg-`);
    renameSync(join(pkg, "references"), join(pkg, "references.old"));
    cpSync(outDir, join(pkg, "references"), { recursive: true });
    return pkg;
  };
  {
    const bad = join(makeTempDir("sfde-r04-fix-s3-"), "r04-continuation.md");
    const badText = practiceText.replace("md#followup)", "md#folllowup)");
    assert(badText !== practiceText, "practice page links handbook #followup with an explicit anchor");
    writeFileSync(bad, badText);
    let thrown = "";
    try {
      buildReferences({ repoRoot, practiceDocs: { "sfde-b03-practice-v1": bad }, outDir: join(makeTempDir("sfde-r04-fix-s3-out-"), "references") });
    } catch (e) {
      thrown = String((e as Error).message);
    }
    assert(thrown.includes("PRACTICE_LINK_ANCHOR_MISSING") && thrown.includes("#folllowup"), `broken practice anchor blocks build (got: ${thrown})`);
    const good = join(makeTempDir("sfde-r04-fix-s3-good-"), "r04-continuation.md");
    writeFileSync(good, practiceText);
    const pkg = buildInto(good, "sfde-r04-fix-s3-restored");
    const res = validateReferences({ packageRoot: pkg });
    assertEqual(res.ok, true, `restored practice anchor validates: ${JSON.stringify(res.errors)}`);
    const dist = readFileSync(join(pkg, "references/sources/sfde-b03-practice-v1.md"), "utf8");
    assert(dist.includes("sfde-handbook-v2.md#followup"), "restored practice link keeps the #followup anchor");
    const lk = lookupReference({ refsRoot: join(pkg, "references"), query: "补包和月包重叠", depth: "topic" });
    assert(lk.matchedTopics[0].sourceExcerpts?.some((s) => s.anchor === "followup") ?? false, "restored package resolves handbook #followup excerpt");
  }
  // Practice page header shows a revision different from the manifest revision.
  {
    const bad = join(makeTempDir("sfde-r04-fix-s4a-"), "r04-continuation.md");
    const badText = practiceText.replace("修订 `B03-R04-2027.02` ｜ 本页各节锚点可单独引用", "修订 `B03-R04-2027.99` ｜ 本页各节锚点可单独引用");
    assert(badText !== practiceText, "practice page header declares its revision");
    writeFileSync(bad, badText);
    const pkg = buildInto(bad, "sfde-r04-fix-s4a");
    expectBlocked(validateReferences({ packageRoot: pkg }), "PRACTICE_REVISION_MISMATCH", "sfde-b03-practice-v1", "practice header revision");
  }
});
