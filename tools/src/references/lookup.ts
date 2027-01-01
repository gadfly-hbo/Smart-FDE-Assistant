import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveInsideRoot } from "../core/paths.ts";

export type ReferenceDepth = "meta" | "core" | "topic" | "full";

export interface SourceLocator {
  sourceId: string;
  revision: string;
  file: string;
  anchor: string;
  title?: string;
}

export interface TopicEntry {
  topicId: string;
  title: string;
  skillRef?: string;
  aliases: string[];
  primarySource: SourceLocator;
  sections?: SourceLocator[];
  fragmentIds?: string[];
  applicability: string;
  counterexamples: string[];
  teachingScope: "general-method" | "synthetic-teaching" | "enterprise-authority-required" | "mixed";
  externalAuthorityRequired?: boolean;
  excludes?: string[];
}

export interface TopicIndex {
  schemaVersion: number;
  revision: string;
  topics: TopicEntry[];
  builtFrom?: Record<string, { revision: string; originalSha256: string; distributedSha256: string }>;
}

export interface FragmentMeta {
  fragmentId: string;
  file: string;
  anchor: string;
  title: string;
  sourceId: string;
  revision: string;
  section: string;
  originalAnchor?: string;
  lines?: string;
  teachingScope: string;
  keywords?: string[];
  summary: string;
  contentSha256?: string;
  sourceSha256?: string;
}

export interface FragmentManifest {
  schemaVersion: number;
  revision: string;
  fragments: FragmentMeta[];
}

export interface SourceManifestEntry {
  sourceId: string;
  kind?: "authoritative-document" | "practice-synthesis";
  title: string;
  revision: string;
  originalPath: string;
  originalSha256: string;
  distributedPath: string;
  distributedSha256: string;
  anchorIds: string[];
  linkTransform: {
    rule: string;
    rewrittenExternalLinks: number;
    rewrittenInternalLinks: number;
    externalReferences?: string[];
  };
}

export interface SourceManifest {
  schemaVersion: number;
  sources: SourceManifestEntry[];
}

export interface ReferenceBundle {
  refsRoot: string;
  topics: TopicIndex;
  fragments: FragmentManifest;
  sources: SourceManifest;
}

export class LookupError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "LookupError";
    this.code = code;
  }
}

function readJson<T>(refsRoot: string, rel: string, label: string): T {
  const res = resolveInsideRoot(refsRoot, rel, { scope: label });
  return JSON.parse(readFileSync(res.realPath, "utf8")) as T;
}

export function loadReferenceBundle(refsRoot: string): ReferenceBundle {
  if (!existsSync(refsRoot)) {
    throw new LookupError("REFERENCE_INDEX_MISSING", "专业参考目录缺失");
  }
  return {
    refsRoot,
    topics: readJson<TopicIndex>(refsRoot, "navigation/topics.json", "topic-index"),
    fragments: readJson<FragmentManifest>(refsRoot, "fragments/manifest.json", "fragment-manifest"),
    sources: readJson<SourceManifest>(refsRoot, "sources/manifest.json", "source-manifest"),
  };
}

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s，。？！、；：""''（）()【】\[\],.!?;:~～\-_/]/g, "")
    .replace(/上个月/g, "上月")
    .replace(/没有/g, "没")
    .replace(/数据/g, "记录")
    .replace(/把它|将它/g, "")
    .replace(/当零|当作零|当成零|算零|按零算|按零|等于零|等于0|当成0|当作0|按0算|当0|算0/g, "按零")
    .replace(/可以|能|吗|呢|请问|是不是|是否/g, "")
    .trim();
}

export function extractAnchors(markdown: string): Set<string> {
  const ids = new Set<string>();
  const re = /<a\s+id="([^"]+)"\s*><\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) ids.add(m[1]);
  return ids;
}

export function extractSectionByAnchor(markdown: string, anchor: string, maxChars = 6000): { text: string; anchorFound: boolean; truncated: boolean } | null {
  const marker = `<a id="${anchor}"></a>`;
  const idx = markdown.indexOf(marker);
  if (idx < 0) return { text: "", anchorFound: false, truncated: false };
  const rest = markdown.slice(idx + marker.length);
  const nextAnchor = rest.search(/\n<a id="[^"]+"><\/a>/);
  const section = nextAnchor >= 0 ? rest.slice(0, nextAnchor) : rest;
  const trimmed = section.trim();
  if (trimmed.length > maxChars) {
    return { text: trimmed.slice(0, maxChars), anchorFound: true, truncated: true };
  }
  return { text: trimmed, anchorFound: true, truncated: false };
}

function scoreTopic(topic: TopicEntry, q: string, fragmentKeywords: string[]): number {
  let score = 0;
  for (const alias of topic.aliases) {
    const a = normalize(alias);
    if (!a) continue;
    if (a === q) score = Math.max(score, 100);
    else if (a.length >= 2 && q.includes(a)) score = Math.max(score, 70 + Math.min(a.length, 30));
    else if (q.length >= 2 && a.includes(q)) score = Math.max(score, 50 + Math.min(q.length, 30));
  }
  const title = normalize(topic.title);
  if (title.length >= 2 && (title.includes(q) || q.includes(title))) score = Math.max(score, 60);
  // Lightweight vocabulary coverage: match canonicalized domain terms (>=2 chars) and consume matched spans
  // so overlapping synonyms are not double counted. This supports natural sentences without external models.
  const terms = [...new Set([...topic.aliases, ...fragmentKeywords].map(normalize).filter((t) => t.length >= 2))].sort(
    (a, b) => b.length - a.length || a.localeCompare(b),
  );
  let residual = q;
  let vocab = 0;
  for (const term of terms) {
    if (residual.includes(term)) {
      vocab += term.length * 4;
      residual = residual.replace(term, " ");
    }
  }
  score += Math.min(85, vocab);
  for (const kw of fragmentKeywords) {
    const k = normalize(kw);
    if (!k) continue;
    if (k === q) score += 10;
  }
  return score;
}

function loadSourceText(bundle: ReferenceBundle, sourceId: string): { entry: SourceManifestEntry; text: string; anchors: Set<string> } {
  const entry = bundle.sources.sources.find((s) => s.sourceId === sourceId);
  if (!entry) throw new LookupError("SOURCE_MISSING", `未知来源 ${sourceId}`);
  const res = resolveInsideRoot(bundle.refsRoot, entry.distributedPath, { scope: entry.distributedPath.split("/").pop() ?? sourceId });
  const text = readFileSync(res.realPath, "utf8");
  return { entry, text, anchors: extractAnchors(text) };
}

export interface LookupOptions {
  refsRoot: string;
  query?: string;
  topicId?: string;
  depth?: ReferenceDepth;
  limit?: number;
  maxSectionChars?: number;
}

export interface MatchedTopicOutput {
  topicId: string;
  title: string;
  skillRef?: string;
  score: number;
  aliases: string[];
  applicability: string;
  counterexamples: string[];
  excludes?: string[];
  teachingScope: string;
  externalAuthorityRequired: boolean;
  primarySource: SourceLocator;
  sections: SourceLocator[];
  fragments: Array<{
    fragmentId: string;
    title: string;
    anchor?: string;
    summary: string;
    teachingScope: string;
    sourceId: string;
    revision: string;
    section?: string;
    content?: string;
  }>;
  sourceExcerpts?: Array<{ sourceId: string; revision: string; file: string; anchor: string; text: string; truncated: boolean }>;
}

export interface LookupResult {
  query: string | null;
  depth: ReferenceDepth;
  matched: boolean;
  matchedTopics: MatchedTopicOutput[];
  sources: Array<{
    sourceId: string;
    title: string;
    revision: string;
    distributedPath: string;
    anchors: string[];
    status: "included";
  }>;
  fullText?: Array<{ sourceId: string; revision: string; distributedPath: string; text: string }>;
  fullDocumentsLoaded: boolean;
  unverifiedExternal: Array<{ sourceId: string; status: "not_included_unverified"; reason: string; topics: string[] }>;
  teachingScopes: string[];
  limitations: string[];
  revision: string;
  indexPath: string;
  loadedBytes: number;
}

export function lookupReference(opts: LookupOptions): LookupResult {
  const bundle = loadReferenceBundle(opts.refsRoot);
  const depth: ReferenceDepth = opts.depth ?? "meta";
  if (!["meta", "core", "topic", "full"].includes(depth)) {
    throw new LookupError("INVALID_DEPTH", "depth 仅支持 meta、core、topic、full");
  }
  const queryRaw = opts.query ?? "";
  const q = normalize(queryRaw);
  if (!opts.topicId && q.length === 0) {
    throw new LookupError("INVALID_INPUT", "需要提供 --query 或 --topic");
  }
  const fragmentById = new Map(bundle.fragments.fragments.map((f) => [f.fragmentId, f]));
  let scored: Array<{ topic: TopicEntry; score: number }> = [];
  if (opts.topicId) {
    const topic = bundle.topics.topics.find((t) => t.topicId === opts.topicId);
    if (!topic) throw new LookupError("TOPIC_NOT_FOUND", `未找到专题 ${opts.topicId}`);
    scored = [{ topic, score: 1 }];
  } else {
    scored = bundle.topics.topics
      .map((topic) => {
        const kws = (topic.fragmentIds ?? []).flatMap((id) => fragmentById.get(id)?.keywords ?? []);
        return { topic, score: scoreTopic(topic, q, kws) };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.topic.topicId.localeCompare(b.topic.topicId));
  }
  const matchedEntries = scored.slice(0, opts.limit ?? 3);
  const matched: MatchedTopicOutput[] = [];
  const usedSourceIds = new Set<string>();
  const unverifiedMap = new Map<string, Set<string>>();
  for (const { topic, score } of matchedEntries) {
    const out: MatchedTopicOutput = {
      topicId: topic.topicId,
      title: topic.title,
      skillRef: topic.skillRef,
      score,
      aliases: topic.aliases,
      applicability: topic.applicability,
      counterexamples: topic.counterexamples,
      excludes: topic.excludes,
      teachingScope: topic.teachingScope,
      externalAuthorityRequired: topic.externalAuthorityRequired === true,
      primarySource: topic.primarySource,
      sections: topic.sections ?? [topic.primarySource],
      fragments: [],
    };
    usedSourceIds.add(topic.primarySource.sourceId);
    for (const s of topic.sections ?? []) usedSourceIds.add(s.sourceId);
    if (topic.externalAuthorityRequired || topic.teachingScope === "enterprise-authority-required") {
      const key = topic.primarySource.sourceId;
      if (!unverifiedMap.has(key)) unverifiedMap.set(key, new Set());
      unverifiedMap.get(key)!.add(topic.topicId);
    }
    for (const fid of topic.fragmentIds ?? []) {
      const meta = fragmentById.get(fid);
      if (!meta) {
        throw new LookupError("FRAGMENT_MISSING", `专题 ${topic.topicId} 引用的片段 ${fid} 不存在`);
      }
      const fragEntry: MatchedTopicOutput["fragments"][number] = {
        fragmentId: meta.fragmentId,
        title: meta.title,
        summary: meta.summary,
        teachingScope: meta.teachingScope,
        sourceId: meta.sourceId,
        revision: meta.revision,
      };
      if (depth === "meta") {
        fragEntry.anchor = meta.anchor;
      } else if (depth === "topic" || depth === "full") {
        const res = resolveInsideRoot(bundle.refsRoot, `fragments/${meta.file}`, { scope: meta.file });
        fragEntry.anchor = meta.anchor;
        fragEntry.section = meta.section;
        fragEntry.content = readFileSync(res.realPath, "utf8");
      }
      out.fragments.push(fragEntry);
    }
    if (depth === "topic" || depth === "full") {
      const excerpts: NonNullable<MatchedTopicOutput["sourceExcerpts"]> = [];
      for (const loc of topic.sections ?? [topic.primarySource]) {
        const src = loadSourceText(bundle, loc.sourceId);
        const sec = extractSectionByAnchor(src.text, loc.anchor, opts.maxSectionChars ?? 4500);
        if (sec && sec.anchorFound) {
          excerpts.push({
            sourceId: loc.sourceId,
            revision: loc.revision,
            file: loc.file,
            anchor: loc.anchor,
            text: sec.text,
            truncated: sec.truncated,
          });
        }
      }
      out.sourceExcerpts = excerpts;
    }
    matched.push(out);
  }
  const matchedSources = bundle.sources.sources.filter((s) => usedSourceIds.has(s.sourceId));
  const fullText: Array<{ sourceId: string; revision: string; distributedPath: string; text: string }> = [];
  if (depth === "full" && matched.length > 0) {
    for (const s of matchedSources) {
      const src = loadSourceText(bundle, s.sourceId);
      fullText.push({
        sourceId: s.sourceId,
        revision: src.entry.revision,
        distributedPath: src.entry.distributedPath,
        text: src.text,
      });
    }
  }
  const unverifiedExternal = [...unverifiedMap.entries()].map(([sourceId, topicSet]) => ({
    sourceId,
    status: "not_included_unverified" as const,
    reason: "企业有效口径、原端规则或外部原件未随包分发，须回到当次授权可核的原产品或责任方核实",
    topics: [...topicSet].sort(),
  }));
  const teachingScopes = [...new Set(matched.map((m) => m.teachingScope))];
  const limitations: string[] = [];
  if (matched.length === 0) {
    limitations.push("未匹配到专题；可列出专题或换用更具体的业务问法");
  }
  if (teachingScopes.some((s) => s === "synthetic-teaching" || s === "mixed")) {
    limitations.push("包含合成教学案例，仅用于方法验算，不是任何企业的默认口径");
  }
  if (unverifiedExternal.length > 0 || teachingScopes.includes("enterprise-authority-required")) {
    limitations.push("企业当前有效口径与外部原件未随包，相关条目已标注外部未核，须回原端核实");
  }
  if (depth === "meta" || depth === "core") {
    limitations.push(`当前深度为 ${depth}，仅提供元信息/核心指导，未加载完整定稿；需要专题章节或全文时再提高 depth`);
  }
  if (unmatchedQueryNote(q, matchedEntries)) {
    limitations.push("部分匹配仅基于别名与片段关键词，不代表唯一业务解释；请结合来源章节核实");
  }
  const result: LookupResult = {
    query: queryRaw || null,
    depth,
    matched: matched.length > 0,
    matchedTopics: matched,
    sources: matchedSources.map((s) => ({
      sourceId: s.sourceId,
      title: s.title,
      revision: s.revision,
      distributedPath: s.distributedPath,
      anchors: [...s.anchorIds],
      status: "included" as const,
    })),
    fullDocumentsLoaded: depth === "full" && fullText.length > 0,
    unverifiedExternal,
    teachingScopes,
    limitations,
    revision: bundle.topics.revision,
    indexPath: "references/navigation/topics.json",
    loadedBytes: 0,
  };
  if (fullText.length > 0) result.fullText = fullText;
  result.loadedBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
  return result;
}

function unmatchedQueryNote(q: string, matched: Array<{ topic: TopicEntry; score: number }>): boolean {
  if (matched.length === 0) return false;
  if (matched.length === 1 && matched[0].score >= 100 && q.length > 0) return false;
  return matched.some((m) => m.score < 100);
}

export function listTopics(refsRoot: string): Array<Pick<TopicEntry, "topicId" | "title" | "aliases" | "skillRef" | "teachingScope" | "primarySource" | "externalAuthorityRequired">> {
  const bundle = loadReferenceBundle(refsRoot);
  return bundle.topics.topics.map((t) => ({
    topicId: t.topicId,
    title: t.title,
    aliases: t.aliases,
    skillRef: t.skillRef,
    teachingScope: t.teachingScope,
    primarySource: t.primarySource,
    externalAuthorityRequired: t.externalAuthorityRequired === true,
  }));
}

export function referenceRootFromPackage(packageRoot: string): string {
  const res = resolveInsideRoot(packageRoot, "references", { scope: "references" });
  return res.realPath;
}

export function sourceFilePath(bundle: ReferenceBundle, entry: SourceManifestEntry): string {
  return join(bundle.refsRoot, entry.distributedPath);
}
