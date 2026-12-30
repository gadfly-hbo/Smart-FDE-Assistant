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
