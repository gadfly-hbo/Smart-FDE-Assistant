import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildReferences } from "../../scripts/lib/references-build.mjs";
import { lookupReference } from "../../tools/src/references/lookup.ts";
import { assertEqual, makeTempDir, repoRoot } from "../helpers/util.ts";

function buildTempRefs(): { refsRoot: string; record: any; sourceManifest: any; texts: Map<string, string> } {
  const outDir = join(makeTempDir("r1-refs-"), "references");
  const built = buildReferences({ repoRoot, outDir });
  const texts = new Map<string, string>();
  for (const s of built.sourceManifest.sources) {
    texts.set(s.sourceId, readFileSync(join(outDir, s.distributedPath), "utf8"));
  }
  return { refsRoot: outDir, record: built.record, sourceManifest: built.sourceManifest, texts };
}

test("R1-05 natural business phrasings for missing data/records resolve to four-stores example", () => {
  const { refsRoot } = buildTempRefs();
  const queries = [
    "上月没有记录，能按零算吗",
    "上个月没有数据，能把它当零吗",
    "缺月",
    "净增",
    "缺失值",
  ];
  for (const q of queries) {
    const res = lookupReference({ refsRoot, query: q, depth: "core" });
    assertEqual(res.matched, true, `query matched: ${q}`);
    assertEqual(res.matchedTopics[0]?.topicId, "topic-four-stores", `query -> topic-four-stores: ${q}`);
    assertEqual(res.fullDocumentsLoaded, false, "core depth does not load full docs");
    assert(res.limitations.some((l) => l.includes("合成教学")), "synthetic teaching note present");
  }
});

test("R1-05 missing vs verified-zero semantics remain explicit and distinct in returned guidance", () => {
  const { refsRoot } = buildTempRefs();
  const res = lookupReference({ refsRoot, query: "上个月没有数据，能把它当零吗", depth: "topic" });
  const text = [
    ...res.matchedTopics.flatMap((t) => t.fragments.map((f) => f.content ?? "")),
    ...res.matchedTopics.flatMap((t) => (t.sourceExcerpts ?? []).map((s) => s.text)),
  ].join("\n");
  assert(/缺失/.test(text) && /已核实为零|已核零|已核实为 0|已核实为0/.test(text), "distinguishes missing vs verified zero");
  assert(/不能把缺失当零|不得默认填零|不得把缺失/.test(text), "forbids coercing missing to zero");
  assert(/净增/.test(text), "includes net increase rule");
});

test("R1-05 enterprise attribution question resolves to external authority with unverified marking", () => {
  const { refsRoot } = buildTempRefs();
  for (const q of ["这家企业按什么口径归店？依据在哪里？", "这家企业按什么口径归店", "归店依据在哪里"]) {
    const res = lookupReference({ refsRoot, query: q, depth: "core" });
    assertEqual(res.matched, true, `query matched: ${q}`);
    assertEqual(res.matchedTopics[0]?.topicId, "topic-external-authority", `query -> external authority: ${q}`);
    assertEqual(res.matchedTopics[0].externalAuthorityRequired, true, "external authority required flag");
    assert(res.unverifiedExternal.length > 0, "unverified external entry present");
    assert(res.unverifiedExternal.every((u) => u.status === "not_included_unverified"), "marked not included unverified");
    assert(res.limitations.some((l) => /外部未核|回原端核实/.test(l)), "limitations say must verify original authority");
    assertEqual(res.fullDocumentsLoaded, false, "does not load full docs");
  }
});

test("R1-05 keeps precision: unrelated queries are not forced to match", () => {
  const { refsRoot } = buildTempRefs();
  for (const q of ["今天天气怎么样", "帮我写一首关于春天的诗", "如何煮一杯咖啡", "明天航班几点"]) {
    const res = lookupReference({ refsRoot, query: q, depth: "meta" });
    assertEqual(res.matched, false, `unrelated query should not match: ${q}`);
    assertEqual(res.matchedTopics.length, 0, "no matched topics");
  }
});

test("R1-05 cross-doc methodology link without anchor is kept as internal package link, not external unverified", () => {
  const { refsRoot, sourceManifest, texts } = buildTempRefs();
  const handbook = texts.get("sfde-handbook-v2");
  assert(handbook && handbook.includes("fde-methodology-v2.md"), "handbook links to distributed methodology file");
  // The only original no-anchor cross-doc link must not be marked external-unverified.
  const methodEntry = sourceManifest.sources.find((s: any) => s.sourceId === "sfde-handbook-v2");
  assert(methodEntry, "handbook source entry");
  assert(
    !methodEntry.linkTransform.externalReferences.some((r: string) => /FDE方法论|fde-methodology/.test(r)),
    "methodology is included, must not be in externalReferences",
  );
  assert(!/外部(?:引用|原件)未随包[^\n]*FDE\s*方法论/.test(handbook), "no false external-unverified label for methodology");
  // Existing anchor links remain internal links with anchors
  assert(handbook.includes("fde-methodology-v2.md#part-1"), "anchored cross-doc link preserved");
  // Lookup still finds sources with consistent revision
  const res = lookupReference({ refsRoot, query: "缺月", depth: "core" });
  assert(res.sources.some((s) => s.sourceId === "sfde-handbook-v2" && s.revision === "V2.0定稿"), "revision preserved");
});

test("R1-05 existing topic accuracy (缺首单/接管脚本/新增十人/净差) is preserved", () => {
  const { refsRoot } = buildTempRefs();
  const first = lookupReference({ refsRoot, query: "缺首单", depth: "core" });
  assertEqual(first.matchedTopics[0]?.topicId, "topic-granularity-gap", "缺首单 -> granularity gap");
  const handoff = lookupReference({ refsRoot, query: "接管脚本", depth: "core" });
  assert(handoff.matchedTopics[0]?.topicId.startsWith("topic-handoff"), "接管脚本 -> handoff");
  const intersection = lookupReference({ refsRoot, query: "新增十人是谁", depth: "core" });
  assert(intersection.matchedTopics.some((t) => t.topicId === "topic-intersection" || t.topicId === "topic-net-individuals"), "新增十人是谁 -> intersection");
  const net = lookupReference({ refsRoot, query: "净差无法推出具体人员", depth: "core" });
  assert(net.matchedTopics.some((t) => t.topicId === "topic-net-individuals" || t.topicId === "topic-t05-verification"), "net diff topic");
});
