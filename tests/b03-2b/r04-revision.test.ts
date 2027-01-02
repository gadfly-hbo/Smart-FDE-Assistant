// SFDE-B03-2B（08B）R04 独立修订一致性、漂移/断链/污染拦截与恢复、lookup 路由。
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lookupReference } from "../../tools/src/references/lookup.ts";
import { validateReferences } from "../../tools/src/references/validate.ts";
import { DOCS, PRACTICE_SOURCES } from "../../scripts/lib/references-build.mjs";
import { checkPackage } from "../../scripts/check-package.mjs";
import { makeTempDir, readJson, repoRoot, runSfdeRaw } from "../helpers/util.ts";
import { ensureMinimalPackage } from "./ensure-package.ts";

const pkgRoot = ensureMinimalPackage();
const refsRoot = join(pkgRoot, "references");
const R04_SOURCE = "sfde-b03-practice-v1";
const R04_REVISION = "B03-R04-2027.02";
const R04_HISTORY_REVISION = "B03-R04-2027.01";
const R04_TOPIC = "topic-r04-continuation";
const R04_FRAGMENT = "frag-r04-resend-vs-independent";

function copyPkg(prefix: string): string {
  const dir = makeTempDir(prefix);
  cpSync(pkgRoot, dir, { recursive: true });
  return dir;
}

test("R04 独立修订：来源、专题、片段、分发正文与修订历史一致，两份定稿修订不变", () => {
  const entry = PRACTICE_SOURCES.find((p) => p.sourceId === R04_SOURCE);
  assert.ok(entry);
  assert.equal(entry.revision, R04_REVISION);
  assert.equal(entry.repoRel, "references/practice/r04-continuation.md");
  assert.equal(entry.distName, "sfde-b03-practice-v1.md");
  assert.equal(PRACTICE_SOURCES.filter((p) => p.sourceId === R04_SOURCE).length, 1);
  const srcText = readFileSync(join(repoRoot, entry.repoRel), "utf8");
  assert.ok(srcText.includes(`修订 \`${R04_REVISION}\``));
  assert.ok(srcText.includes(`| \`${R04_REVISION}\` |`));
  assert.ok(srcText.includes(`| \`${R04_HISTORY_REVISION}\` |`), "修订记录保留历史行");

  const repoTopics = readJson(join(repoRoot, "references/navigation/topics.json"));
  const topic = repoTopics.topics.find((t: any) => t.topicId === R04_TOPIC);
  assert.equal(topic.primarySource.sourceId, R04_SOURCE);
  assert.equal(topic.primarySource.revision, R04_REVISION);
  for (const s of topic.sections.filter((x: any) => x.sourceId === R04_SOURCE)) {
    assert.equal(s.revision, R04_REVISION, `section ${s.anchor} revision`);
  }
  const requiredAnchors = [
    "r04-independent-vs-resend",
    "r04-replace-vs-append",
    "r04-unfamiliar-source",
    "r04-granularity-time-key",
    "r04-master-data",
    "r04-coverage-and-missing",
    "r04-anomaly-isolation",
    "r04-revision-replay",
    "r04-minimal-supply",
    "r04-e01-teaching",
    "r04-enterprise-boundary",
  ];
  for (const a of requiredAnchors) {
    assert.ok(topic.sections.some((s: any) => s.anchor === a), `topic section ${a}`);
    assert.ok(srcText.includes(`<a id="${a}"></a>`), `practice doc anchor ${a}`);
  }
  const repoFrags = readJson(join(repoRoot, "references/fragments/manifest.json"));
  const frag = repoFrags.fragments.find((f: any) => f.fragmentId === R04_FRAGMENT);
  assert.equal(frag.sourceId, R04_SOURCE);
  assert.equal(frag.revision, R04_REVISION);
  assert.ok(frag.keywords.includes("严格键") && frag.keywords.includes("缺片"));

  const sm = readJson(join(refsRoot, "sources/manifest.json"));
  assert.equal(sm.sources.find((s: any) => s.sourceId === R04_SOURCE).revision, R04_REVISION);
  for (const d of Object.values(DOCS) as any[]) {
    assert.equal(sm.sources.find((s: any) => s.sourceId === d.sourceId).revision, "V2.0定稿");
  }
  const distTopic = readJson(join(refsRoot, "navigation/topics.json"));
  assert.equal(distTopic.topics.find((t: any) => t.topicId === R04_TOPIC).primarySource.revision, R04_REVISION);
  const distFrag = readJson(join(refsRoot, "fragments/manifest.json"));
  assert.equal(distFrag.fragments.find((f: any) => f.fragmentId === R04_FRAGMENT).revision, R04_REVISION);
  const distText = readFileSync(join(refsRoot, "sources/sfde-b03-practice-v1.md"), "utf8");
  assert.ok(distText.includes("八、从陌生来源开始调查") && distText.includes("十五、E01 教学例"));

  const refs = validateReferences({ packageRoot: pkgRoot });
  assert.equal(refs.ok, true, JSON.stringify(refs.errors).slice(0, 400));
  const pkgCheck = checkPackage(pkgRoot, { repoRoot });
  assert.equal(pkgCheck.ok, true, JSON.stringify(pkgCheck.errors).slice(0, 400));
});

test("R04 漂移、回退、断链与污染反例先被拦截，恢复后再验通过", () => {
  {
    const dir = copyPkg("b03-2b-r04-stale-");
    const p = join(dir, "references/navigation/topics.json");
    const orig = readFileSync(p, "utf8");
    const t = JSON.parse(orig);
    t.topics.find((x: any) => x.topicId === R04_TOPIC).primarySource.revision = "B03-R04-2099.99";
    writeFileSync(p, JSON.stringify(t, null, 2));
    const bad = validateReferences({ packageRoot: dir });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e: any) => e.code === "STALE_INDEX" && e.scope === R04_TOPIC));
    writeFileSync(p, orig);
    assert.equal(validateReferences({ packageRoot: dir }).ok, true);
  }
  {
    const dir = copyPkg("b03-2b-r04-revert-");
    const p = join(dir, "references/sources/sfde-b03-practice-v1.md");
    const orig = readFileSync(p, "utf8");
    writeFileSync(p, orig.replace(`修订 \`${R04_REVISION}\``, `修订 \`${R04_HISTORY_REVISION}\``));
    const bad = validateReferences({ packageRoot: dir });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e: any) => e.code === "STALE_SOURCE_DIGEST" || e.code === "STALE_INDEX"), JSON.stringify(bad.errors.map((e: any) => e.code)));
    writeFileSync(p, orig);
    assert.equal(validateReferences({ packageRoot: dir }).ok, true);
  }
  {
    const dir = copyPkg("b03-2b-r04-link-");
    const p = join(dir, "references/fragments/r04-resend-vs-independent.md");
    const orig = readFileSync(p, "utf8");
    writeFileSync(p, `${orig}\n[坏链](not-exist-r04.md)\n`);
    const bad = validateReferences({ packageRoot: dir });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e: any) => e.code === "BROKEN_INTERNAL_LINK"));
    writeFileSync(p, orig);
    assert.equal(validateReferences({ packageRoot: dir }).ok, true);
  }
  {
    const dir = copyPkg("b03-2b-r04-pollute-");
    const marker = "SYNTHETIC_PRIVATE_C1_LEAK_MARKER_2B";
    const target = join(dir, "resources/examples/e01/README.md");
    const orig = readFileSync(target, "utf8");
    writeFileSync(target, `${orig}\n${marker}\n`);
    const report = checkPackage(dir, { repoRoot, extraForbiddenMarkers: [marker] });
    assert.equal(report.ok, false, "私有标记被 checkPackage 拦截");
    assert.ok(report.errors.some((e: any) => e.code === "POLLUTION_PRIVATE_MARKER"));
    writeFileSync(target, orig);
    assert.equal(checkPackage(dir, { repoRoot, extraForbiddenMarkers: [marker] }).ok, true, "恢复后检包通过");
  }
});

test("lookup 路由与包外 CLI：新问法命中 R04 新修订，旧问法与 R03 路由保持", () => {
  for (const [q, topicId] of [
    ["订单两行看起来一样，要删掉吗", R04_TOPIC],
    ["补包和月包重叠", R04_TOPIC],
    ["E01 缺片 权威事实 严格键", R04_TOPIC],
    ["重跑不累积 失败不覆盖", R04_TOPIC],
    ["分店人数能加成地区人数吗", "topic-r03-scope-and-formalization"],
  ] as const) {
    const res = lookupReference({ refsRoot, query: q, depth: "topic" });
    assert.equal(res.matched, true, `matched for ${q}`);
    assert.equal(res.matchedTopics[0].topicId, topicId, `route for ${q}`);
  }
  const topicRes = lookupReference({ refsRoot, query: "E01 缺片 权威事实 严格键", depth: "topic" });
  const t = topicRes.matchedTopics[0] as any;
  assert.equal(t.primarySource.revision, R04_REVISION);
  assert.ok(t.fragments.some((f: any) => f.fragmentId === R04_FRAGMENT && f.revision === R04_REVISION));

  const entry = join(pkgRoot, "tools/reference-cli.mjs");
  const cliRes = runSfdeRaw(entry, ["lookup", "--topic", R04_TOPIC, "--depth", "topic", "--json"], { cwd: makeTempDir("b03-2b-lookup-cwd-") });
  assert.equal(cliRes.exitCode, 0);
  assert.equal(cliRes.parsed.ok, true);
  assert.equal(cliRes.parsed.matchedTopics[0].primarySource.revision, R04_REVISION);
});
