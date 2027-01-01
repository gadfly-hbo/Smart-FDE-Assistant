import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { sha256File, sha256Hex, toPosix } from "../core/digest.ts";
import { validateSchema } from "../core/json-schema.ts";
import { PathBoundaryError, resolveInsideRoot } from "../core/paths.ts";
import type { JsonSchema } from "../core/types.ts";
import { extractAnchors, type FragmentManifest, type SourceManifest, type TopicIndex } from "./lookup.ts";
import {
  extractMarkdownLinks,
  scanPathForbidden,
  scanTextForPollution,
  type PollutionFinding,
} from "./pollution.ts";

export const REQUIRED_TOPIC_IDS = [
  "topic-requirements",
  "topic-asset-granularity",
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
];

export interface ReferenceValidationIssue {
  code: string;
  scope: string;
  message: string;
}

export interface ReferenceValidationOptions {
  packageRoot: string;
  scanRoots?: string[];
  authoritativeSources?: Array<{ sourceId: string; file: string }>;
  profile?: "minimal" | "full";
  extraForbiddenMarkers?: string[];
  includeSkillsAndResources?: boolean;
}

export interface ReferenceValidationResult {
  ok: boolean;
  errors: ReferenceValidationIssue[];
  warnings: ReferenceValidationIssue[];
  stats: {
    topics: number;
    sources: number;
    fragments: number;
    markdownFiles: number;
    linksChecked: number;
    externalLinks: number;
    filesScanned: number;
  };
  revision: string | null;
}

function readJsonFile<T>(abs: string): T {
  return JSON.parse(readFileSync(abs, "utf8")) as T;
}

function listTextFiles(root: string, exts = new Set([".md", ".json", ".txt", ".csv"])): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && exts.has(extname(entry.name).toLowerCase())) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

// Practice synthesis declares its current revision in the page header (before the
// first section) as `修订 \`X\``. The revision-history table further down is
// historical text and is deliberately not inspected.
function declaredRevisions(text: string): string[] {
  const out: string[] = [];
  const re = /修订 `([^`]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1]);
  return out;
}

function headerRegion(text: string): string {
  const idx = text.search(/\n## /);
  return idx < 0 ? text : text.slice(0, idx);
}

function isPracticeSource(src: SourceManifest["sources"][number] | undefined): boolean {
  return src?.kind === "practice-synthesis";
}

export function validateReferences(opts: ReferenceValidationOptions): ReferenceValidationResult {
  const errors: ReferenceValidationIssue[] = [];
  const warnings: ReferenceValidationIssue[] = [];
  const addError = (code: string, scope: string, message: string): void => {
    errors.push({ code, scope, message });
  };
  let packageRootReal: string;
  try {
    packageRootReal = resolveInsideRoot(opts.packageRoot, ".", { scope: "package-root" }).realPath;
  } catch {
    return {
      ok: false,
      errors: [{ code: "PACKAGE_INVALID", scope: "package-root", message: "包根目录不可用" }],
      warnings,
      stats: { topics: 0, sources: 0, fragments: 0, markdownFiles: 0, linksChecked: 0, externalLinks: 0, filesScanned: 0 },
      revision: null,
    };
  }
  const refsRoot = join(packageRootReal, "references");
  let topics: TopicIndex | null = null;
  let fragments: FragmentManifest | null = null;
  let sources: SourceManifest | null = null;
  try {
    topics = readJsonFile<TopicIndex>(join(refsRoot, "navigation/topics.json"));
  } catch {
    addError("REFERENCE_INDEX_MISSING", "navigation/topics.json", "专题索引缺失或损坏");
  }
  try {
    fragments = readJsonFile<FragmentManifest>(join(refsRoot, "fragments/manifest.json"));
  } catch {
    addError("FRAGMENT_MANIFEST_MISSING", "fragments/manifest.json", "派生片段清单缺失或损坏");
  }
  try {
    sources = readJsonFile<SourceManifest>(join(refsRoot, "sources/manifest.json"));
  } catch {
    addError("SOURCE_MANIFEST_MISSING", "sources/manifest.json", "来源清单缺失或损坏（需先构建参考资料）");
  }
  if (!topics || !fragments || !sources) {
    return {
      ok: false,
      errors,
      warnings,
      stats: { topics: 0, sources: 0, fragments: 0, markdownFiles: 0, linksChecked: 0, externalLinks: 0, filesScanned: 0 },
      revision: topics?.revision ?? null,
    };
  }
  // Schema validation
  try {
    const topicSchema = readJsonFile<JsonSchema>(join(packageRootReal, "schemas/v1/topic-index.schema.json"));
    const check = validateSchema(topicSchema, topics);
    if (!check.valid) {
      for (const e of check.errors.slice(0, 8)) {
        addError("INVALID_TOPIC_INDEX", "navigation/topics.json", `${e.path} ${e.keyword}: ${e.message}`);
      }
    }
  } catch {
    addError("SCHEMA_MISSING", "schemas/v1/topic-index.schema.json", "缺少专题索引 Schema");
  }
  try {
    const sourceSchema = readJsonFile<JsonSchema>(join(packageRootReal, "schemas/v1/source-manifest.schema.json"));
    const check = validateSchema(sourceSchema, sources);
    if (!check.valid) {
      for (const e of check.errors.slice(0, 8)) {
        addError("INVALID_SOURCE_MANIFEST", "sources/manifest.json", `${e.path} ${e.keyword}: ${e.message}`);
      }
    }
  } catch {
    addError("SCHEMA_MISSING", "schemas/v1/source-manifest.schema.json", "缺少来源清单 Schema");
  }

  // Sources existence, hashes, anchors
  const sourceById = new Map<string, SourceManifest["sources"][number]>();
  const sourceText = new Map<string, string>();
  const sourceAnchors = new Map<string, Set<string>>();
  for (const src of sources.sources) {
    sourceById.set(src.sourceId, src);
    try {
      const res = resolveInsideRoot(refsRoot, src.distributedPath, { scope: src.sourceId });
      const text = readFileSync(res.realPath, "utf8");
      sourceText.set(src.sourceId, text);
      const actualSha = sha256Hex(text);
      if (actualSha !== src.distributedSha256) {
        addError(
          "STALE_SOURCE_DIGEST",
          src.sourceId,
          `分发定稿摘要与来源清单不符（期望 ${src.distributedSha256.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`,
        );
      }
      const anchors = extractAnchors(text);
      sourceAnchors.set(src.sourceId, anchors);
      for (const id of src.anchorIds) {
        if (!anchors.has(id)) {
          addError("BROKEN_ANCHOR", `${src.sourceId}#${id}`, `来源清单声明的锚点 ${id} 在分发文件中不存在`);
        }
      }
      if (isPracticeSource(src)) {
        const declared = declaredRevisions(headerRegion(text));
        if (declared.length === 0) {
          addError("PRACTICE_REVISION_UNDECLARED", src.sourceId, "实践来源页头未声明当前修订（需写明 修订 `X` 且与来源清单一致）");
        }
        for (const rev of declared) {
          if (rev !== src.revision) {
            addError("PRACTICE_REVISION_MISMATCH", src.sourceId, `实践来源页头显示修订 ${rev}，与来源清单 ${src.revision} 不一致`);
          }
        }
      }
    } catch (err) {
      if (err instanceof PathBoundaryError) {
        addError("PATH_BOUNDARY_DENIED", src.sourceId, err.issue.message);
      } else {
        addError("SOURCE_FILE_MISSING", src.sourceId, `分发的定稿文件缺失: ${src.distributedPath}`);
      }
    }
  }
  // Authoritative source freshness (detect stale index when originals changed)
  for (const auth of opts.authoritativeSources ?? []) {
    const src = sourceById.get(auth.sourceId);
    if (!src) {
      addError("STALE_REFERENCE_INDEX", auth.sourceId, "权威来源未登记在来源清单中");
      continue;
    }
    if (!existsSync(auth.file)) {
      addError("EXTERNAL_SOURCE_MISSING", auth.sourceId, "待核权威原件不可用");
      continue;
    }
    const actualSha = sha256Hex(readFileSync(auth.file, "utf8"));
    if (actualSha !== src.originalSha256) {
      const affectedTopics = topics.topics
        .filter(
          (t) =>
            t.primarySource.sourceId === auth.sourceId ||
            (t.sections ?? []).some((s) => s.sourceId === auth.sourceId) ||
            (t.fragmentIds ?? []).some((fid) =>
              fragments!.fragments.some((f) => f.fragmentId === fid && f.sourceId === auth.sourceId),
            ),
        )
        .map((t) => t.topicId)
        .join(", ");
      addError(
        "STALE_REFERENCE_INDEX",
        auth.sourceId,
        `权威原件已变化但索引未重建（受影响条目：${affectedTopics || "无直接条目"}）；请运行参考资料构建重建`,
      );
    }
  }
  // builtFrom consistency
  if (!topics.builtFrom) {
    addError("INVALID_TOPIC_INDEX", "navigation/topics.json", "缺少 builtFrom 来源修订与摘要");
  } else {
    for (const [sid, meta] of Object.entries(topics.builtFrom)) {
      const src = sourceById.get(sid);
      if (!src) {
        addError("STALE_INDEX", sid, `builtFrom 引用了未知来源 ${sid}`);
        continue;
      }
      if (
        meta.revision !== src.revision ||
        meta.originalSha256 !== src.originalSha256 ||
        meta.distributedSha256 !== src.distributedSha256
      ) {
        addError("STALE_INDEX", sid, "专题索引 builtFrom 与来源清单修订/摘要不一致");
      }
    }
  }
  if (fragments.revision !== topics.revision) {
    addError("STALE_INDEX", "fragments/manifest.json", "片段清单修订与专题索引修订不一致");
  }
  // Topics
  const topicIds = new Set<string>();
  const fragmentById = new Map(fragments.fragments.map((f) => [f.fragmentId, f]));
  for (const topic of topics.topics) {
    if (topicIds.has(topic.topicId)) {
      addError("DUPLICATE_TOPIC_ID", topic.topicId, "topicId 重复");
    }
    topicIds.add(topic.topicId);
    const locs = [topic.primarySource, ...(topic.sections ?? [])];
    for (const loc of locs) {
      const src = sourceById.get(loc.sourceId);
      if (!src) {
        addError("BROKEN_SOURCE_REFERENCE", topic.topicId, `引用未知来源 ${loc.sourceId}`);
        continue;
      }
      if (loc.revision !== src.revision) {
        addError("STALE_INDEX", topic.topicId, `条目修订 ${loc.revision} 与来源当前修订 ${src.revision} 不一致`);
      }
      const targetFile = toPosix(relative(refsRoot, join(refsRoot, loc.file)));
      let fileExists = false;
      try {
        resolveInsideRoot(refsRoot, loc.file, { scope: topic.topicId });
        fileExists = true;
      } catch {
        fileExists = false;
      }
      if (!fileExists || targetFile !== src.distributedPath) {
        addError(
          "BROKEN_ANCHOR",
          `${topic.topicId}:${loc.file}#${loc.anchor}`,
          `条目目标文件不存在或与来源登记路径不一致`,
        );
        continue;
      }
      const anchors = sourceAnchors.get(loc.sourceId);
      if (!anchors || !anchors.has(loc.anchor)) {
        addError(
          "BROKEN_ANCHOR",
          `${topic.topicId}:${loc.sourceId}#${loc.anchor}`,
          `专题 ${topic.topicId} 指向不存在的锚点 ${loc.anchor}`,
        );
      }
    }
    for (const fid of topic.fragmentIds ?? []) {
      if (!fragmentById.has(fid)) {
        addError("BROKEN_ANCHOR", topic.topicId, `专题 ${topic.topicId} 引用的片段 ${fid} 不存在`);
      }
    }
  }
  for (const requiredId of REQUIRED_TOPIC_IDS) {
    if (!topicIds.has(requiredId)) {
      addError("REQUIRED_TOPIC_MISSING", requiredId, `专题索引缺少必需条目 ${requiredId}`);
    }
  }
  // Fragments
  for (const frag of fragments.fragments) {
    const src = sourceById.get(frag.sourceId);
    if (!src) {
      addError("BROKEN_SOURCE_REFERENCE", frag.fragmentId, `片段引用未知来源 ${frag.sourceId}`);
      continue;
    }
    if (frag.revision !== src.revision) {
      addError("STALE_INDEX", frag.fragmentId, `片段修订 ${frag.revision} 与来源当前修订 ${src.revision} 不一致`);
    }
    if (/private|holdout|review-answer|injector/i.test(frag.file)) {
      addError("POLLUTION_INDIRECT_REFERENCE", frag.fragmentId, "片段文件路径指向被禁止的私有/留出资料");
    }
    let abs: string | null = null;
    try {
      const res = resolveInsideRoot(refsRoot, `fragments/${frag.file}`, { scope: frag.fragmentId });
      abs = res.realPath;
    } catch (err) {
      if (err instanceof PathBoundaryError) {
        addError("POLLUTION_INDIRECT_REFERENCE", frag.fragmentId, "片段路径越出参考资料目录或链接越界");
      } else {
        addError("FRAGMENT_MISSING", frag.fragmentId, `派生片段文件缺失: fragments/${frag.file}`);
      }
    }
    if (abs && existsSync(abs)) {
      const text = readFileSync(abs, "utf8");
      if (!frag.contentSha256) {
        addError("STALE_INDEX", frag.fragmentId, "片段清单缺少 contentSha256（索引过期，需重建）");
      } else if (sha256Hex(text) !== frag.contentSha256) {
        addError("STALE_INDEX", frag.fragmentId, "片段内容摘要与清单不一致（内容已变更但索引未重建）");
      }
      if (!frag.sourceSha256) {
        addError("STALE_INDEX", frag.fragmentId, "片段清单缺少 sourceSha256（索引过期，需重建）");
      } else if (frag.sourceSha256 !== src.distributedSha256) {
        addError("STALE_INDEX", frag.fragmentId, "片段来源摘要与当前分发定稿不一致（源已更新）");
      }
      const anchors = extractAnchors(text);
      if (!anchors.has(frag.anchor)) {
        addError("BROKEN_ANCHOR", `${frag.fragmentId}#${frag.anchor}`, `片段文件缺少声明锚点 ${frag.anchor}`);
      }
      // The fragment must point back at a real anchor of the source it was derived from.
      if (frag.originalAnchor) {
        const sourceAnchorSet = sourceAnchors.get(frag.sourceId);
        if (sourceAnchorSet && !sourceAnchorSet.has(frag.originalAnchor)) {
          addError(
            "FRAGMENT_ORIGINAL_ANCHOR_MISSING",
            `${frag.fragmentId}#${frag.originalAnchor}`,
            `片段 originalAnchor ${frag.originalAnchor} 在来源 ${frag.sourceId} 中不存在`,
          );
        }
      } else if (isPracticeSource(src)) {
        addError("FRAGMENT_ORIGINAL_ANCHOR_MISSING", frag.fragmentId, `实践来源的片段缺少 originalAnchor（应指向 ${frag.sourceId} 中的稳定锚点）`);
      }
      if (isPracticeSource(src)) {
        if (frag.teachingScope !== "synthetic-teaching" && frag.teachingScope !== "mixed") {
          addError(
            "FRAGMENT_TEACHING_SCOPE_INVALID",
            frag.fragmentId,
            `实践来源的合成片段必须声明 synthetic-teaching 或 mixed，实际为 ${frag.teachingScope || "（缺失）"}`,
          );
        }
        const declared = declaredRevisions(text);
        if (declared.length === 0) {
          addError("FRAGMENT_REVISION_UNDECLARED", frag.fragmentId, "实践来源的片段正文未声明当前修订（需写明 修订 `X` 且与片段清单一致）");
        }
        for (const rev of declared) {
          if (rev !== frag.revision) {
            addError("FRAGMENT_REVISION_MISMATCH", frag.fragmentId, `片段正文显示修订 ${rev}，与片段清单 ${frag.revision} 不一致`);
          }
        }
      }
    }
  }
  // Markdown links + pollution scan
  const scanRoots: string[] = opts.scanRoots ?? [];
  if (opts.includeSkillsAndResources !== false && scanRoots.length === 0) {
    scanRoots.push(refsRoot, join(packageRootReal, "skills"), join(packageRootReal, "resources"));
  } else if (scanRoots.length === 0) {
    scanRoots.push(refsRoot);
  }
  const filesToScan: string[] = [];
  for (const root of scanRoots) {
    if (!existsSync(root)) continue;
    try {
      if (statSync(root).isDirectory()) filesToScan.push(...listTextFiles(root));
      else filesToScan.push(root);
    } catch {
      addError("SCAN_ROOT_UNREADABLE", root.split("/").pop() ?? "root", "待扫描目录不可读");
    }
  }
  const uniqueFiles = [...new Set(filesToScan)].sort();
  let linksChecked = 0;
  let externalLinks = 0;
  let markdownFiles = 0;
  const scannedText = new Map<string, string>();
  for (const abs of uniqueFiles) {
    const rel = toPosix(relative(packageRootReal, abs));
    const pathFinding = scanPathForbidden(rel);
    if (pathFinding && !shouldSuppressDevTestCarrier(pathFinding, opts)) {
      errors.push({ code: pathFinding.code, scope: rel, message: pathFinding.message });
    }
    const text = readFileSync(abs, "utf8");
    scannedText.set(abs, text);
    if (extname(abs).toLowerCase() === ".md") markdownFiles += 1;
    const findings = scanTextForPollution(text, rel, {
      extraForbiddenMarkers: opts.extraForbiddenMarkers,
      profile: opts.profile,
      allowDevTestCarrier: true,
    });
    for (const f of findings) {
      errors.push({ code: f.code, scope: rel, message: `${f.message}${f.match ? ` (${f.match})` : ""}` });
    }
  }
  // Markdown link validation with indirect following
  const visitedFollow = new Set<string>();
  const followLimit = 64;
  const checkFileLinks = (abs: string, depth: number): void => {
    if (depth > 3 || visitedFollow.size > followLimit) return;
    if (visitedFollow.has(abs)) return;
    visitedFollow.add(abs);
    const text = scannedText.get(abs) ?? readFileSync(abs, "utf8");
    const currentAnchors = extractAnchors(text);
    const rel = toPosix(relative(packageRootReal, abs));
    for (const link of extractMarkdownLinks(text)) {
      linksChecked += 1;
      const target = link.target;
      if (/^(https?:\/\/|mailto:)/.test(target)) {
        externalLinks += 1;
        continue;
      }
      if (target.startsWith("#")) {
        const anchor = target.slice(1);
        if (!currentAnchors.has(anchor)) {
          addError("BROKEN_INTERNAL_LINK", `${rel}#${anchor}`, `第 ${link.line} 行内部锚点不存在: ${target}`);
        }
        continue;
      }
      if (/^(\/Users\/|\/home\/|[A-Za-z]:\\|file:\/\/)/.test(target)) {
        addError("POLLUTION_ABSOLUTE_PATH", rel, `第 ${link.line} 行链接包含机器绝对路径`);
        continue;
      }
      const [pathPartRaw, anchorPart] = target.split("#");
      let pathPart = pathPartRaw;
      try {
        pathPart = decodeURIComponent(pathPartRaw);
      } catch {
        // keep raw on malformed escape
      }
      const targetAbs = resolve(dirname(abs), pathPart);
      const targetRel = toPosix(relative(packageRootReal, targetAbs));
      if (targetRel.startsWith("..") || targetRel === "" || targetRel.includes("/../")) {
        addError(
          "POLLUTION_INDIRECT_REFERENCE",
          rel,
          `第 ${link.line} 行链接指向包外/越界位置（禁止间接引用外部私有资料）`,
        );
        continue;
      }
      const forbidden = scanPathForbidden(targetRel);
      if (forbidden) {
        addError("POLLUTION_INDIRECT_REFERENCE", rel, `第 ${link.line} 行间接指向禁止资料：${forbidden.message}`);
        continue;
      }
      if (!existsSync(targetAbs)) {
        addError("BROKEN_INTERNAL_LINK", rel, `第 ${link.line} 行链接目标缺失: ${target}`.slice(0, 160));
        continue;
      }
      if (!scannedText.has(targetAbs) && existsSync(targetAbs)) {
        const targetText = readFileSync(targetAbs, "utf8");
        scannedText.set(targetAbs, targetText);
        for (const f of scanTextForPollution(targetText, targetRel, {
          extraForbiddenMarkers: opts.extraForbiddenMarkers,
          profile: opts.profile,
          allowDevTestCarrier: true,
        })) {
          errors.push({
            code: "POLLUTION_INDIRECT_REFERENCE",
            scope: rel,
            message: `通过链接 ${targetRel} 间接引入污染（${f.code}: ${f.message}）`,
          });
        }
      }
      if (anchorPart) {
        const targetText = scannedText.get(targetAbs) ?? "";
        if (extname(targetAbs).toLowerCase() === ".md") {
          const anchors = extractAnchors(targetText);
          if (!anchors.has(anchorPart)) {
            addError("BROKEN_INTERNAL_LINK", `${rel}#${anchorPart}`, `第 ${link.line} 行链接目标锚点不存在: ${target}`);
          }
        }
      }
      if (extname(abs).toLowerCase() === ".md" && extname(targetAbs).toLowerCase() === ".md") {
        checkFileLinks(targetAbs, depth + 1);
      }
    }
  };
  for (const abs of uniqueFiles) {
    if (extname(abs).toLowerCase() === ".md") checkFileLinks(abs, 0);
  }
  if (opts.profile === "full") {
    const devFiles = uniqueFiles.filter((f) => toPosix(relative(packageRootReal, f)).startsWith("skills/sfde-dev-test/"));
    if (devFiles.length > 0) {
      addError("DEV_TEST_CARRIER_IN_FULL_PACKAGE", "skills/sfde-dev-test", "完整包不得包含开发测试载体 Skill");
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      topics: topics.topics.length,
      sources: sources.sources.length,
      fragments: fragments.fragments.length,
      markdownFiles,
      linksChecked,
      externalLinks,
      filesScanned: uniqueFiles.length,
    },
    revision: topics.revision,
  };
}

function shouldSuppressDevTestCarrier(finding: PollutionFinding, opts: ReferenceValidationOptions): boolean {
  if (opts.profile !== "full") return false;
  return finding.code === "DEV_TEST_CARRIER_IN_FULL_PACKAGE";
}

export function pollutionFindingsForText(
  text: string,
  relPath: string,
  opts: PollutionScanOptions = {},
): PollutionFinding[] {
  const out: PollutionFinding[] = [];
  const pathFinding = scanPathForbidden(relPath);
  if (pathFinding) out.push(pathFinding);
  out.push(...scanTextForPollution(text, relPath, opts));
  return out;
}

export type { PollutionScanOptions };
